import { stat } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join, dirname } from 'node:path';
import { testConnection, guardHostKey } from './ssh.js';
import { discover as discoverInstance } from './discover.js';
import { runBackup } from './backup.js';
import { runRestore } from './restore.js';
import { detectFormat } from './crypto.js';
import { scanHostKey, pinHostKey } from './knownhosts.js';
import { serverConnection } from './tools.js';
import { normalizeRestorePath } from './restore-path.js';
import { readPackageMeta } from './package-meta.js';
import { explainFailure } from './diagnose.js';
import { versionGate, sourceVersionOf } from './version-gate.js';
import { createState, writeState, readState, patchState, canComplete, serverStateDir, readStateCompat } from './task-state.js';
import { acquireLock, releaseLock, readLock } from './server-lock.js';
import { serverIdOf } from './server-id.js';
import { execRemote } from './ssh.js';
import { buildStatusScript, parseStatus, buildApplyScript, parseApplyResult } from './neutralize.js';
import { guardDbName } from './dbguard.js';
import { normalizeExtras } from './extra-paths.js';
import { normalizeExtraFiles } from './extra-files.js';
import { normalizeDepsLocks } from './deps-lock.js';
import { scanExternalDeps as scanExternalDepsImpl } from './discovery/index.js';
import { assertBackupServer, assertRestoreTarget } from './server-role.js';
import { resolveBackupDirectory, validateDirectory } from './backup-directory.js';
import { createDiscoveryStore } from './discovery-store.js';
import { runAdapters } from './discovery-adapters.js';
import {
  mergeDiscoveryScan, recordHumanAction, applyGovernance, summarizeState,
  analyzeCoverage, dedupeCandidates,
  DISCOVERY_STATE_VERSION,
} from './discovery-governance.js';
import { normalizeCandidate, normalizePolicy, COVERAGE, normalizePathKey } from './discovery-model.js';
import { evaluatePreflight, formatPreflightReport } from './discovery-preflight.js';
import { validateManifestDiscovery } from './discovery-manifest.js';
import { restoreExtrasTransaction } from './extras-restore.js';
import {
  ExtrasRestorePreflightError, normalizePublicExtrasRequest, prepareTrustedExtrasRestore,
} from './extras-restore-preflight.js';
import { mapContainerPathToHost } from './discovery/paths.js';
import { snapshotSqliteLocal } from './sqlite-snapshot.js';
import { packSecretsBundle, packSecretBuffer } from './secrets-bundle.js';
import { planControlledRestore, executeControlledRestore } from './controlled-restore.js';
import { snapshotSqliteRemote, fetchSecretsRemote } from './three-channel-remote.js';

/**
 * 操作服务：UI 与 Agent 工具共用的唯一实现（user-actions.md「一个操作，两个调用者」）。
 *
 * 依赖通过 `deps` 注入，便于单测在无网络/无 SSH 的情况下验证真实分支逻辑。
 *
 * @param {object} args
 * @param {object} args.config 插件 Config
 * @param {object} [args.deps] 依赖覆盖（测试用）
 * @param {boolean} [args.allowUnencrypted] 是否允许未加密包
 * @param {function} [args.onProgress]
 */
export function createService({ config, deps = {}, allowUnencrypted, onProgress, stateDir } = {}) {
  const d = {
    testConnection,
    guardHostKey,
    discover: discoverInstance,
    runBackup,
    runRestore,
    detectFormat,
    stat,
    scanHostKey,
    pinHostKey,
    readPackageMeta,
    credentials: undefined,
    execRemote,
    scanExternalDeps: scanExternalDepsImpl,
    // v0.5.0：目录验证可注入，便于单测不碰真实用户目录
    validateDirectory,
    ...deps,
  };

  // v0.1.21：deps 上的 getter 必须在展开后原样装回。
  // `{...deps}` 会**当场求值** getter，把「活引用」变成快照——index.js 正是用
  // `get credentials() { return credsRef.current; }` 延迟透传凭证服务的，一旦快照，
  // ctx.inject(['credentials']) 之后注入的服务就读不到（Agent 工具路径直接报「凭证服务不可用」）。
  for (const key of Object.keys(deps)) {
    const desc = Object.getOwnPropertyDescriptor(deps, key);
    if (!desc || (!desc.get && !desc.set)) continue;
    if (desc.get && !desc.set) {
      // v0.1.22：只读 getter 不能直接赋值——attachCredentials() 的 `d.credentials = …`
      // 在严格模式（ESM）下会抛 "Cannot set property credentials of #<Object> which has only a getter"。
      // 补一个写影子槽的 setter：getter 优先返回活引用，活引用为空时回落到影子值。
      let shadow;
      const liveGet = desc.get;
      Object.defineProperty(d, key, {
        configurable: true,
        enumerable: true,
        get() { const live = liveGet.call(deps); return live ?? shadow; },
        set(v) { shadow = v; },
      });
    } else {
      Object.defineProperty(d, key, { ...desc, enumerable: true, configurable: true });
    }
  }

  /** 备份加密口令的官方凭证引用（v0.1.11 起口令只存 DSH Credentials，不进插件配置）。 */
  const PASSPHRASE_REF = 'ODOO_BACKUP_PASSPHRASE';

  /**
   * v0.7.2：三通道敏感配置受控加密（secrets_bundle）的主密钥。
   * 与备份额外口令一样只存 DSH Credentials，不写入插件配置、不回显。
   * 每次执行动态 resolve，不缓存；未配置时 fail-closed。
   */
  const MASTER_KEY_REF = 'ODOO_BACKUP_SECRETS_MASTER_KEY';
  async function resolveMasterKey(explicit) {
    if (typeof explicit === 'string' && explicit.length >= 16) return explicit;
    const cred = d.credentials;
    if (!cred || typeof cred.resolve !== 'function') return null;
    let resolved = null;
    try { resolved = await cred.resolve(MASTER_KEY_REF); } catch { resolved = null; }
    const value = resolved?.value;
    return typeof value === 'string' && value.length >= 16 ? value : null;
  }

  /**
   * 每次执行时动态 resolve（用户修正 1：不缓存）。未配置时 fail-closed，
   * 报错可操作；任何路径都不把口令写进日志或异常消息。
   */
  async function requirePassphrase(action) {
    const cred = d.credentials;
    if (!cred || typeof cred.resolve !== 'function') {
      throw new Error(
        '凭证服务不可用（ctx.credentials 未注入），无法读取备份加密口令。' +
          `请确认 DSH 已启用官方 Credentials 服务后重试（引用 ${PASSPHRASE_REF}）。`,
      );
    }
    const resolved = await cred.resolve(PASSPHRASE_REF);
    const passphrase = resolved?.value;
    if (typeof passphrase !== 'string' || passphrase.length === 0) {
      throw new Error(
        `未配置加密口令，拒绝${action}（R10 强制加密）。` +
          '请在插件设置卡片的「备份加密口令」中设置（保存到 DSH 凭证库，不写入插件配置文件）；' +
          '本插件不会生成明文备份包。',
      );
    }
    return passphrase;
  }

  /** 供 web handler 在请求时补挂凭证服务（inject 时序的自愈通道，CRED-16）。 */
  function attachCredentials(credentials) {
    if (credentials && typeof credentials.resolve === 'function') d.credentials = credentials;
  }

  /**
   * v0.1.17：读备份包 MANIFEST 里的源 Odoo 版本。
   * 读不到就返回空串 —— 由 versionGate 按 fail-closed 拒绝，绝不猜。
   */
  async function resolvePackageSourceVersion(pkg, passphrase) {
    try {
      const meta = await d.readPackageMeta(pkg, {}, { passphrase });
      return meta?.ok ? sourceVersionOf(meta) : '';
    } catch {
      return '';
    }
  }

  /**
   * v0.1.14：恢复目标域名。配置项是 volatile 活引用，读取时解包；
   * 空/未配置 → undefined（由 restore 侧按服务器名自动推断）。
   */
  function resolveWebsiteDomain() {
    const raw = config?.restoreDomain;
    const value = raw !== null && typeof raw === 'object' && typeof raw.get === 'function'
      ? raw.get()
      : raw;
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  }

  /** 最近一次任务（供 status 查询）。 */
  let task = null;

  function findServer(name) {
    if (!name) throw new Error('缺少 server 参数');
    const server = (config?.servers ?? []).find((s) => s.name === name);
    if (!server) throw new Error(`未找到服务器: ${name}`);
    return server;
  }

  function conn(name) {
    return serverConnection(findServer(name));
  }

  /**
   * v0.4.0 用途闸门（纯本地）：取得配置并断言用途。
   *
   * 为什么是纯本地、为什么放在口令校验与指纹闸门之前：
   *  - 纯本地 → 放在最前面不会推迟任何既有错误的暴露时机，也不会引入新的失败路径；
   *  - 在口令之前 → spec §6.3 要求拒绝时 credentials.resolve 次数为 0；
   *  - 在指纹闸门之前 → 用途不符时连 ssh-keyscan 都不该发生。
   * 既有顺序（backup 的「口令先于指纹」）保持不动：那是 R10 fail-closed 的设计，
   * 缺口令时不该先碰远端。
   */
  function requireBackupSource(name) {
    const server = findServer(name);
    assertBackupServer(server);
    return server;
  }

  function requireRestoreTarget(name) {
    const server = findServer(name);
    assertRestoreTarget(server);
    return server;
  }

  /**
   * 指纹闸门（fail-closed）：任何触达远端的操作都必须先过这一关。
   * 未固定指纹且非 ssh config 别名时一律拒绝，绝不放行。
   */
  async function requireTrusted(name) {
    const full = findServer(name);
    const server = serverConnection(full);
    const gate = await d.guardHostKey(server);
    if (!gate?.ok) {
      const msg = gate?.error?.message ?? '主机指纹未通过校验，拒绝连接';
      throw new Error(msg);
    }
    // v0.1.24：闸门用「连接字段」，但调用方需要**完整配置**——
    // 之前直接返回 serverConnection(full) 把 dbName / odooContainer / addonsPath 一起剥掉了，
    // 导致 discover 读不到配置的库名（dbfilter 被注释时目标库名必为空，恢复被拒）。
    return full;
  }

  /** 终态前回查磁盘状态仍属本任务且未被取消（防旧任务覆盖，§6.2）。 */
  async function finalStateOk(dir, id) {
    const s = await readState(dir);
    return Boolean(s && s.taskId === id && s.status !== 'cancelled');
  }

  /**
   * v0.5.0：生效的备份根目录。
   * 统一走 resolveBackupDirectory（单一解析源，含 volatile 解包与空串回落）——
   * 旧实现 `stateDir ?? config.localBackupDir` 既不解包 volatile，也没有默认目录回落，
   * 全新安装（空配置）会拿到 undefined。
   */
  function effectiveStateDir() {
    return stateDir ?? resolveBackupDirectory(config);
  }

  /**
   * v0.1.17：服务器的状态目录与锁键。锁键改用稳定 serverConfigId（规格 §5.1），
   * 服务器显示名改名后任务归属与互斥不受影响；状态文件写入
   * `<stateDir>/<serverId>/transfer-state.json`（按服务器隔离）。
   */
  function serverKeys(name) {
    const server = findServer(name);
    const id = serverIdOf(server);
    const root = effectiveStateDir();
    return { server, id, dir: root ? serverStateDir(root, id) : null };
  }

  /**
   * v0.1.13 统一状态源（§6.3）：progressReporter 在写内存指针的同时原子写回磁盘；
   * 磁盘 transfer-state.json 是唯一真相源，内存 task 降级为指针/缓存。
   * v0.1.17：磁盘写入落到该服务器自己的隔离目录。
   */
  function progressReporter(kind, taskId, serverDir) {
    return (p) => {
      if (task) task.phase = p;
      onProgress?.({ kind, ...p });
      if (serverDir && taskId) {
        const percent = typeof p?.percent === 'number' ? p.percent : undefined;
        const patch = {
          phase: p?.phase ?? null,
          ...(percent === undefined ? {} : { percent }),
          phaseMessage: p?.message ?? '',
          ...(Array.isArray(p?.chunks) ? { chunks: p.chunks, downloadedBytes: p.downloadedBytes ?? 0 } : {}),
        };
        void patchState(serverDir, taskId, patch).catch(() => {});
      }
    };
  }

  /**
   * v0.1.13 P0 互斥 + 生命周期（§17.1 / §6.1）：所有备份/恢复执行入口统一经过此处。
   * 检查与锁获取原子化；终态由后端确认后写入；任何退出路径都释放锁（校验 taskId）。
   */
  async function runGuarded(kind, name, fn) {
    if (!stateDir) {
      // 未注入 stateDir（旧调用/纯单测）：不启用磁盘状态与锁，但保留内存 task 以兼容 status()。
      task = { kind, server: name, running: true, startedAt: Date.now(), phase: null, result: null };
      try {
        const result = await fn(progressReporter(kind, null, null));
        task.running = false;
        task.result = result;
        return result;
      } catch (err) {
        task.running = false;
        const rawMessage = String(err?.message ?? err);
        const explained = explainFailure(rawMessage, { where: kind === 'backup' ? '备份' : '恢复' });
        task.error = explained;
        if (explained !== rawMessage) {
          const e = new Error(explained);
          e.cause = err;
          throw e;
        }
        throw err;
      }
    }
    // v0.1.17：锁键与状态目录均用稳定 serverConfigId（§5.1），显示名改名不影响归属。
    const { id, dir } = serverKeys(name);
    const lock = await acquireLock(stateDir, id, { taskId: 'pending', kind, status: 'running' });
    if (!lock.ok) throw new Error(lock.reason);
    const state = createState({
      backupId: name,
      kind,
      backupDirectory: effectiveStateDir(),
      taskDir: dir,
      extra: { serverConfigId: id },
    });
    // 用真实 taskId 重写锁记录（创建时占位）
    await releaseLock(stateDir, id, 'pending');
    const lock2 = await acquireLock(stateDir, id, { taskId: state.taskId, kind, status: 'running' });
    if (!lock2.ok) throw new Error(lock2.reason);
    state.status = 'running';
    await writeState(dir, state);
    task = { kind, server: name, running: true, startedAt: Date.now(), phase: null, result: null, taskId: state.taskId };
    try {
      const result = await fn(progressReporter(kind, state.taskId, dir));
      // completed 硬约束（§6.1）：只有后端执行成功（result.ok===true）才置位。
      // 规格原要求 integrity 六项证据；现有 runBackup 的 result.ok 即后端成功确认，
      // 分片/加密证据由后续 T4 的 chunk-transfer 写入 integrity 后再收紧（最小调整，记录原因）。
      const stillOurs = await finalStateOk(dir, state.taskId);
      const completed = result?.ok === true && stillOurs;
      await patchState(dir, state.taskId, {
        status: completed ? 'completed' : 'failed',
        percent: completed ? 100 : (await readState(dir))?.percent ?? 0,
        ...(completed ? {} : { error: '任务结束但未满足 completed 条件' }),
      });
      task.running = false;
      task.result = result;
      return result;
    } catch (err) {
      // v0.1.17：失败必须先给提示再失败（原始错误 + 诊断 + 建议），绝不只甩黑盒错误。
      const rawMessage = String(err?.message ?? err);
      const explainedText = explainFailure(rawMessage, { where: kind === 'backup' ? '备份' : '恢复' });
      await patchState(dir, state.taskId, { status: 'failed', error: explainedText }).catch(() => {});
      task.running = false;
      task.error = explainedText;
      if (explainedText !== rawMessage) {
        const e = new Error(explainedText);
        e.cause = err;
        throw e;
      }
      throw err;
    } finally {
      await releaseLock(stateDir, id, state.taskId).catch(() => {});
    }
  }

  /** v0.6.0：发现治理状态存储上下文（按本机 stateDir + 稳定 serverId 隔离）。 */
  function discoveryServerKey(server) {
    const uuid = String(server?.serverId ?? '').trim().toLowerCase();
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(uuid)) return uuid;
    // 旧配置没有 UUID：回退到旧的稳定摘要键，等价于 serverId 隔离且不含路径分隔符。
    return serverIdOf(server);
  }

  function discoveryContext(server) {
    const root = effectiveStateDir();
    if (typeof root !== 'string' || !root.trim()) {
      throw new Error('本地备份目录未配置，无法保存发现治理状态');
    }
    return { root, store: createDiscoveryStore({ root }), serverId: discoveryServerKey(server) };
  }

  /** v0.7.0：三通道已验证清单的本地持久化路径（按稳定 serverId 隔离）。 */
  function threeChannelFile(server) {
    const ctx = discoveryContext(server);
    return join(ctx.root, 'three-channel', `${ctx.serverId}.json`);
  }

  async function readThreeChannelManifest(server) {
    try {
      const raw = await import('node:fs/promises').then((m) => m.readFile(threeChannelFile(server), 'utf8'));
      const doc = JSON.parse(raw);
      return {
        sqliteSnapshots: Array.isArray(doc?.sqliteSnapshots) ? doc.sqliteSnapshots : [],
        secretsBundle: Array.isArray(doc?.secretsBundle) ? doc.secretsBundle : [],
      };
    } catch {
      return { sqliteSnapshots: [], secretsBundle: [] };
    }
  }

  async function writeThreeChannelManifest(server, manifest) {
    const fsPromises = await import('node:fs/promises');
    const file = threeChannelFile(server);
    await fsPromises.mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${randomBytes(4).toString('hex')}`;
    await fsPromises.writeFile(tmp, JSON.stringify(manifest, null, 2), { mode: 0o600 });
    await fsPromises.rename(tmp, file);
    return file;
  }

  function probeMapOf(scan) {
    const map = new Map();
    for (const e of Array.isArray(scan?.probeEntries) ? scan.probeEntries : []) {
      const k = normalizePathKey(e?.path);
      if (k) map.set(k, e);
    }
    return map;
  }

  /**
   * 把既有只读对账结果转换成发现治理候选（保留覆盖证据/背包风险/分类）。
   * 同时适配器结果也会进入同一合并，按路径去重。
   */
  function legacyTierCandidates(scan, { now, scanId } = {}) {
    const instance = scan?.instance ?? scan?.odoo?.instance ?? null;
    const corePaths = new Set();
    const dataPath = normalizePathKey(instance?.dataPath ?? '');
    if (instance) {
      for (const p of [
        instance.addonsPath,
        instance.dataPath,
        instance.pydepsPath,
        instance.confPath,
        instance.dbName && dataPath ? `${dataPath.replace(/\/+$/, '')}/filestore/${instance.dbName}` : '',
      ]) {
        const k = normalizePathKey(p);
        if (k) corePaths.add(k);
      }
    }
    const probes = probeMapOf(scan);
    const complete = scan?.legacyComplete === true;
    const out = [];
    const tiers = [
      ['covered', scan?.covered],
      ['suggest', scan?.suggest],
      ['confirm', scan?.confirm],
      ['overflow', scan?.overflow],
      ['inventory', scan?.inventory],
    ];
    for (const [tier, items] of tiers) {
      for (const item of Array.isArray(items) ? items : []) {
        const path = normalizePathKey(item?.path);
        if (!path) continue;
        const probe = probes.get(path);
        const exists = typeof probe?.exists === 'boolean' ? probe.exists : null;
        const readable = typeof probe?.readable === 'boolean' ? probe.readable : null;
        const accessible = typeof probe?.readable === 'boolean' ? probe.readable : null;
        const sizeBytes = Number.isInteger(probe?.bytes) && probe.bytes >= 0
          ? probe.bytes : (Number.isInteger(item?.bytes) && item.bytes >= 0 ? item.bytes : null);

        let coverage = COVERAGE.UNKNOWN;
        if (tier === 'covered' && item?.coverage && item.coverage !== 'none') {
          coverage = item.coverage === 'partial' ? COVERAGE.COVERED_PARTIAL : COVERAGE.COVERED_FULL;
        } else if (complete && tier !== 'inventory') {
          if (exists === false) coverage = COVERAGE.MISSING;
          else if (readable === false || accessible === false) coverage = COVERAGE.PERMISSION_DENIED;
          else coverage = COVERAGE.UNCOVERED;
        }

        const disposition = String(item?.disposition ?? '');
        let necessity = 'recommended';
        if (disposition === 'REBUILDABLE_DEPENDENCY') necessity = 'rebuildable';
        else if (disposition === 'PREINSTALLED_RUNTIME' || disposition === 'EXCLUDED') necessity = 'excluded';
        else if (corePaths.has(path)) necessity = 'required';
        else if (path.startsWith('database:')) necessity = 'required';

        const dataType = inferLegacyDataType(instance, path) || (path.startsWith('database:') ? 'database' : 'directory');

        const sources = Array.isArray(item?.sources) ? item.sources : [];
        out.push(normalizeCandidate({
          path,
          dataType,
          necessity,
          confidence: item?.confidence ?? 'medium',
          service: String(instance?.odooContainer ?? ''),
          module: String(instance?.dbName ?? ''),
          source: sources.join('+') || 'legacy_discovery_scan',
          discoverySource: 'legacy_discovery_scan',
          origin: 'auto',
          exists, readable, accessible,
          permissionDenied: readable === false || accessible === false,
          sizeBytes,
          coverage,
          coverageEvidence: item?.coverageReason
            ? [{ type: 'legacy_coverage', coverage: item.coverage, reason: String(item.coverageReason) }]
            : [],
          evidence: [{
            type: 'legacy_discovery_item',
            tier,
            sources,
            category: item?.category ?? '',
            disposition,
            dispositionReason: item?.dispositionReason ?? '',
            reasons: Array.isArray(item?.reasons) ? item.reasons : [],
            recoveryRisk: Array.isArray(item?.recoveryRisk) ? item.recoveryRisk : [],
          }],
          recommendedAction: tier === 'suggest' ? 'review-and-backup' : '',
        }, { now, scanId }));
      }
    }
    return out;
  }

  function inferLegacyDataType(instance, path) {
    if (!instance) return '';
    const addons = normalizePathKey(instance.addonsPath);
    const data = normalizePathKey(instance.dataPath);
    const pydeps = normalizePathKey(instance.pydepsPath);
    const conf = normalizePathKey(instance.confPath);
    if (path.startsWith('database:')) return 'database';
    if (addons && path === addons) return 'addons';
    if (data && path === data) return 'database_directory';
    if (data && path.startsWith(`${data.replace(/\/+$/, '')}/filestore`)) return 'filestore';
    if (pydeps && path === pydeps) return 'runtime_dependency';
    if (conf && path === conf) return 'config';
    return '';
  }

  /**
   * 主备份固定覆盖范围（DB/filestore/addons/pydeps/conf），用于发现治理的覆盖分析。
   * addons/conf 在 discover() 中可能是容器内路径，必须同时映射回宿主机路径，
   * 否则同一目录会因写法不同被误判为未覆盖。
   */
  function discoveryCoreScopes(scan) {
    const instance = scan?.instance ?? scan?.odoo?.instance ?? null;
    if (!instance) return [];
    const containers = scan?.runtime?.containers ?? [];
    const cores = [];
    const seen = new Set();
    const add = (rawPath, kind) => {
      const raw = normalizePathKey(rawPath);
      if (!raw) return;
      for (const p of [raw, normalizePathKey(mapContainerPathToHost(rawPath, containers))]) {
        if (!p || seen.has(`${kind}:${p}`)) continue;
        seen.add(`${kind}:${p}`);
        cores.push({ path: p, kind, type: 'core_main' });
      }
    };
    add(instance.addonsPath, 'addons');
    add(instance.dataPath, 'database_directory');
    add(instance.pydepsPath, 'runtime_dependency');
    add(instance.confPath, 'config');
    if (instance.dataPath && instance.dbName) {
      const data = normalizePathKey(instance.dataPath);
      for (const base of new Set([data, normalizePathKey(mapContainerPathToHost(instance.dataPath, containers))])) {
        if (base) add(`${base.replace(/\/+$/, '')}/filestore/${instance.dbName}`, 'filestore');
      }
    }
    return cores;
  }

  function buildDiscoveryScan(scan, { extraPaths = [], policy = null, now, scanId } = {}) {
    const legacyComplete = scan?.ok !== false
      && !(Array.isArray(scan?.discoveryWarnings) && scan.discoveryWarnings.some((w) => /失败|未发现|探针/.test(String(w))));
    const f = scan?.facts ?? {};
    const facts = {
      runtime: scan?.runtime ?? null,
      systemd: scan?.systemd ?? null,
      odoo: scan?.odoo ?? (scan?.instance ? { instance: scan.instance } : null),
      config: scan?.config ?? null,
      probes: Array.isArray(scan?.probeEntries) ? scan.probeEntries : [],
      hostPaths: Array.isArray(f.hostPaths) ? f.hostPaths : (Array.isArray(scan?.hostPaths) ? scan.hostPaths : []),
      compose: Array.isArray(f.compose) ? f.compose : (Array.isArray(scan?.compose) ? scan.compose : []),
      postgres: Array.isArray(f.postgres) ? f.postgres : (Array.isArray(scan?.postgres) ? scan.postgres : undefined),
      sqlite: Array.isArray(f.sqlite) ? f.sqlite : (Array.isArray(scan?.sqlite) ? scan.sqlite : undefined),
      openresty: Array.isArray(f.openresty) ? f.openresty : (Array.isArray(scan?.openresty) ? scan.openresty : undefined),
      fileDeps: Array.isArray(f.fileDeps) ? f.fileDeps : (Array.isArray(scan?.fileDeps) ? scan.fileDeps : undefined),
      addonUrls: Array.isArray(f.addonUrls) ? f.addonUrls : (Array.isArray(scan?.addonUrls) ? scan.addonUrls : []),
      configRefs: Array.isArray(scan?.configRefs) ? scan.configRefs : undefined,
    };
    let adapterResult;
    try {
      adapterResult = runAdapters(facts, { now, scanId });
    } catch (err) {
      adapterResult = {
        complete: false, status: 'partial', adapters: [], candidates: [],
        evidence: [], errors: [{ adapterId: 'registry', code: 'E_ADAPTER_RUN_FAILED', message: err?.message ?? String(err) }],
      };
    }
    const complete = legacyComplete && adapterResult.complete === true && scan?.factsComplete !== false;
    const legacy = legacyTierCandidates(scan, { now, scanId }).map((c) => (
      complete ? c : { ...c, coverage: COVERAGE.UNKNOWN, coverageEvidence: [] }
    ));
    // v0.6.0：代码/配置引用可能写成 Odoo 容器内路径（如 /mnt/extra-addons/...）。
    // 在去重与覆盖分析之前映射到实际宿主机挂载源，否则同一目录会因容器别名被误判为未覆盖。
    const odooContainer = scan?.instance?.odooContainer ?? scan?.odoo?.instance?.odooContainer;
    const odooMounts = (odooContainer
      ? (scan?.runtime?.containers ?? []).filter((c) => c?.name === odooContainer)
      : []);
    const mappedAdapter = odooMounts.length
      ? adapterResult.candidates.map((c) => {
        const rawPath = normalizePathKey(c?.path);
        if (!rawPath.startsWith('/')) return c;
        const hostPath = normalizePathKey(mapContainerPathToHost(rawPath, odooMounts));
        if (!hostPath || hostPath === rawPath) return c;
        return {
          ...c,
          path: hostPath,
          // 适配器归一化时的探针结果针对容器内路径；宿主机路径可能不存在该字面路径。
          // 清除这些探针派生字段，交给覆盖分析按核心/extraPaths 重新判定（否则会被误判为 missing）。
          exists: null,
          readable: null,
          accessible: null,
          permissionDenied: false,
          errorCode: '',
          symlink: null,
          symlinkTarget: '',
          realPath: '',
          mountpoint: '',
          physicalId: '',
          sizeBytes: null,
          duplicateOf: null,
          coverage: COVERAGE.UNKNOWN,
          coverageEvidence: [],
          evidence: [
            ...(Array.isArray(c.evidence) ? c.evidence : []),
            { type: 'container_path_mapping', container: odooContainer, containerPath: rawPath, hostPath },
          ],
        };
      })
      : adapterResult.candidates;
    // 适配器候选默认 coverage=unknown；若旧对账已证明其覆盖，则沿用旧证据（合并时高 rank 覆盖 unknown）
    const mergedCandidates = [...mappedAdapter, ...legacy];
    // 统一做覆盖分析：主备份核心 + 已配置 extraPaths + 扫描证据。
    // 无法证明完整覆盖的路径保持 unknown / partial / uncovered，绝不默认为已覆盖。
    const analyzed = analyzeCoverage(
      dedupeCandidates(mergedCandidates, { now, scanId }),
      { extraPaths, coreScopes: discoveryCoreScopes(scan), scanComplete: complete },
    );
    return {
      complete,
      status: complete ? 'complete' : 'partial',
      scanId,
      candidates: analyzed.candidates,
      coverageSummary: analyzed.summary,
      adapters: adapterResult.adapters,
      evidence: adapterResult.evidence,
      errors: [
        ...(Array.isArray(adapterResult.errors) ? adapterResult.errors : []),
        ...(legacyComplete ? [] : [{ adapterId: 'legacy-scan', code: 'E_LEGACY_SCAN_INCOMPLETE', message: (scan?.discoveryWarnings ?? [])[0] ?? '旧扫描不完整' }]),
      ],
    };
  }

  async function localDiscoveryPreflight(server) {
    let ctx;
    try {
      ctx = discoveryContext(server);
    } catch (err) {
      return {
        ok: false, blocked: true, skipped: false,
        errors: [{ severity: 'error', code: 'E_DISCOVERY_STATE_DIR', message: err?.message ?? String(err) }],
        warnings: [], infos: [], issues: [],
        summary: { errors: 1, warnings: 0, infos: 0, total: 1 },
      };
    }
    let state;
    try {
      state = await ctx.store.loadState(ctx.serverId);
    } catch (err) {
      const message = `发现治理状态损坏/不可读：${err?.message ?? String(err)}`;
      return {
        ok: false, blocked: true, skipped: false,
        errors: [{ severity: 'error', code: 'E_DISCOVERY_STATE_CORRUPT', message }],
        warnings: [], infos: [], issues: [],
        summary: { errors: 1, warnings: 0, infos: 0, total: 1 },
      };
    }
    return evaluatePreflight({
      scan: state,
      extraPaths: Array.isArray(server.extraPaths) ? server.extraPaths : [],
      policy: state?.policy ?? null,
      ...(await readThreeChannelManifest(server)),
    });
  }

  return {
    attachCredentials,
    async test(name) {
      const server = await requireTrusted(name);
      return d.testConnection(server);
    },

    async discover(name) {
      const server = await requireTrusted(name);
      return d.discover(server);
    },

    /**
     * v0.2.6：外部依赖灾备覆盖对账（只读，Phase 1）。
     * 走同一条 requireTrusted 闸门——扫描要连远端，不能绕过主机指纹校验。
     * 不给 extraPaths 时回落到配置里的那台服务器自己的 extraPaths。
     */
    async scanExternalDeps(name, extraPaths) {
      const server = await requireTrusted(name);
      const list = Array.isArray(extraPaths) ? extraPaths : (server.extraPaths ?? []);
      return d.scanExternalDeps({ server, extraPaths: list });
    },

    // ---------------- v0.6.0 发现治理（所有状态本地持久化；正式 extraPaths 只在人工确认后写入） ----------------

    /** 读取当前服务器的发现治理状态与预检结论（只读）。 */
    async getDiscovery(name) {
      const server = findServer(name);
      const ctx = discoveryContext(server);
      const state = await ctx.store.loadState(ctx.serverId);
      if (!state) {
        return {
          ok: true, readOnly: true, state: null, summary: null,
          preflight: { ok: true, skipped: true, blocked: false, message: '尚未执行发现治理扫描' },
        };
      }
      const preflight = evaluatePreflight({
        scan: state,
        extraPaths: Array.isArray(server.extraPaths) ? server.extraPaths : [],
        policy: state.policy ?? null,
        ...(await readThreeChannelManifest(server)),
      });
      const summary = summarizeState(state);
      summary.blockedCount = preflight.summary?.errors ?? 0;
      return {
        ok: true, readOnly: true, state,
        summary,
        preflight,
          preflightReport: formatPreflightReport(preflight),
          threeChannel: await readThreeChannelManifest(server),
      };
    },

    /** 读取状态 + 最近审计 + 历史尝试（只读，供 UI/工具）。 */
    async listDiscovery(name, { auditLimit = 100 } = {}) {
      const server = findServer(name);
      const ctx = discoveryContext(server);
      const state = await ctx.store.loadState(ctx.serverId);
      const audit = await ctx.store.readAudit(ctx.serverId, { limit: Number(auditLimit) > 0 ? Number(auditLimit) : 100 });
      const attempts = await ctx.store.listAttempts(ctx.serverId, { limit: 10 });
      if (!state) {
        return {
          ok: true, readOnly: true, state: null, summary: null, audit, attempts,
          preflight: { ok: true, skipped: true, blocked: false, message: '尚未执行发现治理扫描' },
        };
      }
      const preflight = evaluatePreflight({
        scan: state,
        extraPaths: Array.isArray(server.extraPaths) ? server.extraPaths : [],
        policy: state.policy ?? null,
        ...(await readThreeChannelManifest(server)),
      });
      const summary = summarizeState(state);
      summary.blockedCount = preflight.summary?.errors ?? 0;
      return {
        ok: true, readOnly: true, state, summary, audit, attempts,
          preflight, preflightReport: formatPreflightReport(preflight),
          threeChannel: await readThreeChannelManifest(server),
      };
    },

    /** 仅本地预检（不扫描、不写状态）；备份前也会调用。 */
    async preflightDiscovery(name) {
      const server = findServer(name);
      const preflight = await localDiscoveryPreflight(server);
      return { ok: preflight.ok !== false, ...preflight, report: formatPreflightReport(preflight) };
    },

    /**
     * 只读扫描（由 requireTrusted 过指纹闸门）+ 本地治理合并。
     * 扫描结果只写入本机 discovery 状态与完整快照；绝不自动写入正式 extraPaths。
     */
    async scanDiscovery(name, { extraPaths, policy = null, legacy: injectedLegacy = null } = {}) {
      const server = await requireTrusted(name);
      const ctx = discoveryContext(server);
      const now = new Date().toISOString();
      const scanId = `scan-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
      const configured = Array.isArray(extraPaths) ? extraPaths : (server.extraPaths ?? []);
      const effectivePolicy = policy ?? server.discoveryPolicy ?? null;
      const previous = await ctx.store.loadState(ctx.serverId);

      let legacy = injectedLegacy;
      if (!legacy) {
        try {
          legacy = await d.scanExternalDeps({ server, extraPaths: configured });
        } catch (err) {
          legacy = {
            ok: false,
            discoveryWarnings: [`扫描失败：${err?.message ?? String(err)}`],
            report: `扫描失败：${err?.message ?? String(err)}`,
          };
        }
      }
      const scan = buildDiscoveryScan(legacy, { extraPaths: configured, policy, now, scanId });
      // 发现适配器本身已做候选归一化；这里仍由治理层统一去重/合并/覆盖重算。
      let merged = mergeDiscoveryScan(previous, scan, {
        serverId: ctx.serverId,
        legacyExtraPaths: configured,
        now,
      });
      if (effectivePolicy && typeof effectivePolicy === 'object') {
        merged = { ...merged, policy: normalizePolicy({ ...merged.policy, ...effectivePolicy }) };
      }
      const governed = applyGovernance(merged, {
        policy: merged.policy,
        currentExtraPaths: configured,
        now,
      });
      if (!governed.ok) {
        return {
          ok: false, code: 'E_GOVERNANCE_PLAN_INVALID',
          reason: governed.reason ?? '发现治理计划校验失败',
          errors: governed.errors ?? [],
        };
      }
      const nextState = { ...governed.state, complete: scan.complete, status: scan.status };
      await ctx.store.saveAttempt(ctx.serverId, merged, { now });
      if (scan.complete) {
        await ctx.store.saveSnapshot(ctx.serverId, merged, { now });
      }
      const saved = await ctx.store.saveState(ctx.serverId, nextState);
      const preflight = evaluatePreflight({
        scan: saved,
        extraPaths: configured,
        policy: saved.policy ?? null,
        ...(await readThreeChannelManifest(server)),
      });
      return {
        ok: true,
        readOnly: true,
        scanId,
        complete: scan.complete,
        status: scan.status,
        state: saved,
        plan: governed.plan,
        summary: summarizeState(saved),
        preflight,
        preflightReport: formatPreflightReport(preflight),
        legacy: {
          ok: legacy?.ok !== false,
          report: legacy?.report ?? '',
          discoveryWarnings: Array.isArray(legacy?.discoveryWarnings) ? legacy.discoveryWarnings : [],
          counts: legacy?.counts ?? null,
        },
      };
    },

    /**
     * 人工治理动作（加/改/删/排除/恢复自动…）。只改本机治理状态与审计，不改正式配置。
     */
    async governanceAction(name, actionOrOpts = {}, maybePayload = {}, maybeOpts = {}) {
      const opts = typeof actionOrOpts === 'string'
        ? { action: actionOrOpts, payload: maybePayload ?? {}, confirm: maybeOpts?.confirm === true, actor: maybeOpts?.actor ?? 'human' }
        : (actionOrOpts ?? {});
      const { action, payload = {}, confirm = false, actor = 'human' } = opts;
      if (confirm !== true) {
        return {
          ok: false, code: 'E_CONFIRM_REQUIRED',
          reason: '人工治理动作会改变后续备份建议，必须显式 confirm=true',
        };
      }
      const server = findServer(name);
      const ctx = discoveryContext(server);
      const previous = await ctx.store.loadState(ctx.serverId);
      const base = previous ?? {
        schemaVersion: DISCOVERY_STATE_VERSION,
        serverId: ctx.serverId,
        policy: normalizePolicy({}),
        candidates: [],
        complete: false,
        status: 'never-scanned',
        scanId: '',
      };
      const res = recordHumanAction(base, action, payload, {
        now: new Date().toISOString(),
        actor: typeof actor === 'string' && actor ? actor : 'human',
      });
      if (!res?.ok) return res;
      const saved = await ctx.store.saveState(ctx.serverId, res.state);
      if (res.audit) await ctx.store.appendAudit(ctx.serverId, res.audit);
      return {
        ok: true, action: res.action, state: saved,
        candidate: res.candidate ?? null,
        summary: summarizeState(saved),
      };
    },

    /**
     * 预览/应用自动填充计划：
     *  - confirm=false：只返回计划与差异（不落盘、不改配置）；
     *  - confirm=true：写入治理状态；仅当 applyToServer=true 且注入 updateServerExtras 时才改正式 extraPaths，
     *    并重新读取配置校验持久化。
     */
    async applyDiscoveryAutoFill(name, {
      confirm = false, applyToServer = false, policy = null, actor = 'human',
    } = {}) {
      const server = findServer(name);
      const ctx = discoveryContext(server);
      const currentExtras = Array.isArray(server.extraPaths) ? server.extraPaths : [];
      const previous = await ctx.store.loadState(ctx.serverId);
      if (!previous) {
        return { ok: false, code: 'E_NO_DISCOVERY_STATE', reason: '尚未执行发现扫描，不能生成自动填充计划' };
      }
      const now = new Date().toISOString();
      const governed = applyGovernance(previous, {
        policy: policy ?? server.discoveryPolicy ?? previous.policy ?? null,
        currentExtraPaths: currentExtras,
        now,
      });
      if (!governed.ok) {
        return { ok: false, code: 'E_GOVERNANCE_PLAN_INVALID', reason: governed.reason, errors: governed.errors ?? [] };
      }
      const plan = governed.plan;
      if (confirm !== true) {
        return {
          ok: true, preview: true, applied: false,
          requiresConfirm: true,
          plan,
          extras: plan.extras,
          diff: plan.diff,
          capacity: plan.capacity,
        };
      }
      const nextState = {
        ...governed.state,
        lastPlanAppliedAt: now,
        lastPlanAppliedBy: typeof actor === 'string' && actor ? actor : 'human',
      };
      const saved = await ctx.store.saveState(ctx.serverId, nextState);
      await ctx.store.appendAudit(ctx.serverId, {
        at: now, action: 'apply-auto', actor: typeof actor === 'string' && actor ? actor : 'human',
        paths: plan.extras.map((e) => e.path), diff: plan.diff,
      });

      let serverUpdated = false;
      let verified = false;
      if (applyToServer === true) {
        if (typeof d.updateServerExtras !== 'function') {
          return {
            ok: false, code: 'E_UPDATE_SERVER_EXTRAS_UNAVAILABLE',
            reason: '当前运行环境未注入配置写入器，无法保存 extraPaths；已仅保存治理计划',
            state: saved, plan,
          };
        }
        const update = await d.updateServerExtras(name, plan.extras);
        if (!update?.ok) {
          return {
            ok: false, code: update?.code ?? 'E_UPDATE_SERVER_EXTRAS_FAILED',
            reason: update?.reason ?? '写入服务器 extraPaths 失败',
            state: saved, plan,
          };
        }
        serverUpdated = true;
        const fresh = findServer(name);
        const freshExtras = Array.isArray(fresh.extraPaths) ? fresh.extraPaths : [];
        const expected = plan.extras.map((e) => `${e.name}\u0000${normalizePathKey(e.path)}`).sort();
        const actual = freshExtras.map((e) => `${e?.name}\u0000${normalizePathKey(e?.path)}`).sort();
        verified = expected.length === actual.length && expected.every((v, i) => v === actual[i]);
        if (!verified) {
          return {
            ok: false, code: 'E_EXTRA_PATHS_VERIFY_FAILED',
            reason: '写入后重新读取配置与计划不一致，请检查服务器配置',
            state: saved, plan, extras: freshExtras,
          };
        }
      }
      return {
        ok: true, preview: false, applied: true,
        serverUpdated, verified,
        state: saved, plan,
        extras: plan.extras, diff: plan.diff, capacity: plan.capacity,
      };
    },

    /**
     * 恢复预检用：源库名（备份包）与目标库名（目标机）分开返回。
     * 源库名只说明备份来自哪里，绝不作为覆盖目标。
     */
    async inspectRestore(name, packagePath) {
      requireRestoreTarget(name);
      const server = await requireTrusted(name);
      const found = await d.discover(server);
      const inst = found?.instances?.[0] ?? null;
      const discovery = inst?.dbNameDiscovery ?? null;
      const targetDbName = discovery?.ok ? discovery.dbName : (inst?.dbName || null);
      let targetReason = null;
      if (!inst) {
        targetReason = '未发现 Odoo 实例，无法确定目标数据库';
      } else if (!discovery?.ok) {
        targetReason = discovery?.reason === 'ambiguous'
          ? `有多个候选库（${(discovery.candidates ?? []).join('、')}），请手工填写数据库名`
          : '未能从 dbfilter、db_name 或数据库列表确定唯一目标库，请手工填写数据库名';
      }

      let sourceDbName = null;
      let sourceReason = null;
      let sourceVersion = '';
      let manifestDiscovery = null;
      let extrasInPackage = [];
      try {
        const passphrase = await requirePassphrase('读取备份元数据');
        const meta = await d.readPackageMeta(packagePath, {}, { passphrase });
        if (meta?.ok && meta.sourceDbName) sourceDbName = meta.sourceDbName;
        else sourceReason = meta?.reason ?? '无法读取备份元数据';
        sourceVersion = sourceVersionOf(meta);
        if (meta?.manifest) {
          manifestDiscovery = validateManifestDiscovery(meta.manifest);
          extrasInPackage = (Array.isArray(meta.manifest.extras) ? meta.manifest.extras : []).map((e) => ({
            name: String(e?.name ?? ''),
            path: String(e?.path ?? ''),
            bytes: Number.isFinite(e?.bytes) ? e.bytes : null,
            sha256: String(e?.sha256 ?? ''),
            origin: String(e?.origin ?? ''),
            status: String(e?.status ?? ''),
          }));
        }
      } catch (err) {
        sourceReason = err?.message ?? String(err);
      }

      // v0.1.17：版本闸门（预检阶段就给结论，绝不等到 load 才炸）
      const targetVersion = inst?.odooVersion ?? '';
      const gate = versionGate({ sourceVersion, targetVersion });

      return {
        sourceDbName,
        sourceReason,
        targetDbName: targetDbName || null,
        targetReason,
        conflict: sourceDbName && targetDbName && sourceDbName === targetDbName ? 'same-name' : null,
        sourceVersion,
        targetVersion,
        versionGate: gate,
        discovery,
        manifestDiscovery,
        extrasInPackage,
      };
    },

    async backup(name) {
      // v0.4.0：用途闸门必须早于口令校验——对恢复目标备份没有任何正当语义，
      // 而且它不该在拒绝之前先把口令取出来。
      requireBackupSource(name);
      // R10 fail-closed：在指纹闸门与任何远端发现之前先校验口令，
      // 让 UI / Agent 都拿到明确可操作的错误，且绝不触达远端。
      // v0.1.11：口令来自官方 Credentials 服务（动态 resolve，不缓存）。
      const passphrase = await requirePassphrase('备份');

      // v0.5.0：备份目录预检必须在**触达远端之前**完成。
      // 真机事故（2026-12-21 tugenix）：目录不可用时失败发生在 task-state 的 mkdir，
      // 原始错误是 `ENOENT: mkdir '\\?'`——Windows 把 `\\?\K:\...` 截断成 `\\?\`，
      // 真实路径被吞掉。这里提前验证并给出含真实路径的可操作错误，绝不静默回退。
      const localDir = effectiveStateDir();
      const dirCheck = await d.validateDirectory(localDir, { create: true });
      if (!dirCheck.ok) {
        throw new Error(
          `备份目录不可用：${dirCheck.reason}。`
          + '请在插件设置页「本地备份目录」改为一个可写目录后重试。',
        );
      }

      const server = await requireTrusted(name);
      const found = await d.discover(server);
      if (!found?.instances?.length) {
        throw new Error('未发现 Odoo 实例，无法备份');
      }
      const instance = found.instances[0];

      // v0.2.2：额外路径（知识库 / hermes）配置在进入远端操作之前先严格校验，
      // 非法配置直接拒绝，避免跑到一半才因路径不存在失败、或留下半包。
      const extrasCheck = normalizeExtras(server.extraPaths);
      if (!extrasCheck.ok) {
        throw new Error(`服务器「${name}」的额外路径配置非法：${extrasCheck.reason}`);
      }
      // v0.2.9：加密单文件（容器 .env / 启动脚本）。与 extraPaths 分开校验：
      // 它只进加密主包，不进 L2 的未加密包，条数上限也不同。
      const extraFilesCheck = normalizeExtraFiles(server.extraFiles);
      if (!extraFilesCheck.ok) {
        throw new Error(`服务器「${name}」的加密单文件配置非法：${extraFilesCheck.reason}`);
      }
      // v0.3.1：依赖快照（venv 的 pip freeze）。同样在触达远端之前校验——
      // 一个拼错的 venvPath 若跑到远端才发现，前面几百 MB 的 dump 已经白做了。
      const depsLocksCheck = normalizeDepsLocks(server.depsLocks);
      if (!depsLocksCheck.ok) {
        throw new Error(`服务器「${name}」的依赖快照配置非法：${depsLocksCheck.reason}`);
      }

      // v0.6.0：若该服务器已有发现治理状态，则在真正执行/加锁前本地预检；
      // 未扫描过（state=null）保持旧行为（skipped，不改变既有备份路径）。
      const discoveryPreflight = await localDiscoveryPreflight(server);
      if (discoveryPreflight.blocked) {
        const detail = (discoveryPreflight.errors ?? []).map((i) => i.message).join('；');
        throw new Error(`发现治理预检阻断：${detail || '存在未解决的必需依赖覆盖/配置问题'}`);
      }
      let discoveryStateBundle = null;
      try {
        const ctx = discoveryContext(server);
        const state = await ctx.store.loadState(ctx.serverId);
        if (state) {
          discoveryStateBundle = { state, serverId: ctx.serverId, preflight: discoveryPreflight };
        }
      } catch { /* 状态读取失败已由上面的预检处理；不改变旧备份路径 */ }

      return runGuarded('backup', name, async (report) => d.runBackup({
        server,
        instance,
        localDir,
        passphrase,
        // v0.1.27：`transferTimeoutMs` 此前是死配置（schema 有定义、无消费者），
        // 分片 scp 挂死永不超时 → 任务永久 running。此处接通，未配置时回退 1 小时。
        transferTimeoutMs: Number(config.transferTimeoutMs) > 0
          ? Number(config.transferTimeoutMs)
          : 3600000,
        // v0.6.2（P2，AC-RETRY-6）：分片重试参数。未配置时三字段的 schema 默认值
        // 就是 1/0/0，与 v0.6.1 行为一致；只有显式配置 >1 才启用重试。
        chunkRetry: {
          maxAttempts: Number(config.chunkRetryMaxAttempts) >= 1
            ? Number(config.chunkRetryMaxAttempts)
            : 1,
          baseDelayMs: Number(config.chunkRetryBaseDelayMs) >= 0
            ? Number(config.chunkRetryBaseDelayMs)
            : 0,
          maxDelayMs: Number(config.chunkRetryMaxDelayMs) >= 0
            ? Number(config.chunkRetryMaxDelayMs)
            : 0,
        },
        // v0.2.2：已严格校验的额外路径（知识库 / hermes）随包一起远端打包、加密。
        extraPaths: extrasCheck.extras,
        // v0.2.9：加密单文件，同样在进远端之前已严格校验。
        extraFiles: extraFilesCheck.files,
        // v0.3.1：依赖快照（pip freeze），同样已在校验之后。
        depsLocks: depsLocksCheck.locks,
        // v0.6.0：可选 MANIFEST.discovery + extras 治理元数据（旧 MANIFEST 不变）。
        discoveryState: discoveryStateBundle,
        // v0.7.1：已验证的三通道产物清单登记进 MANIFEST（脱敏），使换机恢复可校验。
        threeChannelManifest: await readThreeChannelManifest(server),
        onProgress: report,
      }));
    },

    /**
     * v0.7.1：为发现治理中的 sqlite_db / sensitive_file 候选生成三通道受控产物。
     *
     * 关键：候选路径是**远端**路径（生产服务器上），因此必须走远端执行链：
     *  - SQLite：远端 python3 调 Online Backup API 生成一致性快照 → 拉回本机暂存；
     *  - 敏感配置：远端 base64 回传到**内存** → 直接进 AEAD 通道，明文不落盘。
     * 产物清单写入本机三通道状态，并回喂预检，使「备份真正完成后预检转绿」建立在证据上。
     */
    async prepareThreeChannels(name, { stagingDir, masterKey, confirm = false } = {}) {
      const server = findServer(name);
      const ctx = discoveryContext(server);
      const state = await ctx.store.loadState(ctx.serverId);
      if (!state) return { ok: false, code: 'E_NO_DISCOVERY_STATE', reason: '尚未执行发现治理扫描' };
      if (confirm !== true) {
        return { ok: false, code: 'E_CONFIRM_REQUIRED', reason: '生成三通道受控产物会读取远端敏感文件与活动数据库，必须显式 confirm=true' };
      }
      const candidates = Array.isArray(state.candidates) ? state.candidates : [];
      const sqliteCandidates = candidates.filter((c) => c.channel === 'sqlite_snapshots' || (!c.channel && c.dataType === 'sqlite_db'));
      const secretCandidates = candidates.filter((c) => c.channel === 'secrets_bundle' || (!c.channel && Array.isArray(c.riskReasons) && c.riskReasons.includes('sensitive_file')));
      const stage = stagingDir ?? join(effectiveStateDir(), 'three-channel', 'staging', ctx.serverId);
      await mkdir(stage, { recursive: true });

      const sqliteSnapshots = [];
      const secretPaths = [];
      for (const c of sqliteCandidates) {
        if (!c?.path || typeof c.path !== 'string' || !c.path.startsWith('/')) continue;
        const localPath = join(stage, `${c.path.replace(/^\//, '').replace(/[/\\]/g, '__')}.snapshot.db`);
        try {
          const snap = await snapshotSqliteRemote({
            server,
            remotePath: c.path,
            localPath,
            execRemote: d.execRemote,
            timeoutMs: 600000,
          });
          sqliteSnapshots.push({
            path: c.path, snapshotPath: snap.path, sha256: snap.sha256,
            integrityCheck: snap.integrityCheck, sizeBytes: snap.sizeBytes,
          });
        } catch (err) {
          return { ok: false, code: 'E_SQLITE_SNAPSHOT_FAILED', reason: String(err?.message ?? err), path: c.path };
        }
      }
      for (const c of secretCandidates) {
        if (!c?.path || typeof c.path !== 'string' || !c.path.startsWith('/')) continue;
        secretPaths.push(c.path);
      }

        let secretsBundle = [];
        if (secretPaths.length > 0) {
          // v0.7.2：主密钥优先用显式传入；否则从 DSH Credentials 解析（ODOO_BACKUP_SECRETS_MASTER_KEY）。
          if (!masterKey) masterKey = await resolveMasterKey(null);
          if (!masterKey) {
            return { ok: false, code: 'E_MASTER_KEY_REQUIRED', reason: 'secrets_bundle 需要受控主密钥：请在设置页「敏感配置主密钥」中配置（保存到 DSH 凭证库），或通过工具参数传入' };
          }
        let fetched = [];
        try {
          fetched = await fetchSecretsRemote({
            server, paths: secretPaths, execRemote: d.execRemote, timeoutMs: 300000,
          });
          secretsBundle = fetched.map((e) => {
            const entry = packSecretBuffer({
              plaintext: e.buffer, logicalPath: e.path, mode: Number(e.mode ?? 0o600), masterKey,
            });
            e.buffer.fill(0);
            return entry;
          });
        } catch (err) {
          for (const e of fetched) e.buffer?.fill(0);
          return { ok: false, code: 'E_SECRETS_FETCH_FAILED', reason: String(err?.message ?? err) };
        }
      }

      const manifest = {
        generatedAt: new Date().toISOString(),
        sqliteSnapshots,
        secretsBundle,
      };
      await writeThreeChannelManifest(server, manifest);
      return {
        ok: true,
        manifest,
        summary: {
          sqliteSnapshots: sqliteSnapshots.length,
          secretsBundle: secretsBundle.length,
        },
      };
    },

    /** v0.7.0：受控三通道事务恢复（预览 → 显式确认 → journal 回滚）。 */
    async previewControlledRestore(name, { targetRoot, extraFiles = [], sqliteSnapshots = [], secretsBundle = [] } = {}) {
      const server = findServer(name);
      return planControlledRestore({ server, targetRoot, extraFiles, sqliteSnapshots, secretsBundle });
    },
    async executeControlledRestore(name, { targetRoot, confirmed = false, previewPlan, journalPath, masterKey = null } = {}) {
      const server = findServer(name);
      return executeControlledRestore({ server, targetRoot, confirmed, previewPlan, journalPath, masterKey });
    },

    async restore(name, _unused, packagePath, opts = {}) {
      const safeOpts = opts && typeof opts === 'object' ? opts : {};
      const rawExtras = safeOpts.extrasRestore;
      const extrasRequested = rawExtras !== undefined && rawExtras !== null && rawExtras !== false;
      requireRestoreTarget(name);
      const server = await requireTrusted(name);
      const pkg = normalizeRestorePath(packagePath);
      if (!pkg) throw new Error('缺少 packagePath 参数');

      // 备份包必须真实存在（路径已规范化：去首尾空白与一对双引号，Windows 斜杠统一）
      try {
        await d.stat(pkg);
      } catch {
        throw new Error(`备份包不存在：${pkg}`);
      }

      // 加密策略：未加密包默认拒绝，除非配置/调用方显式允许
      const format = await d.detectFormat(pkg);
      const allowedPlain = allowUnencrypted ?? config.allowUnencryptedPackage ?? false;
      if (format === 'plain' && !allowedPlain) {
        throw new Error(
          '备份包未加密。默认拒绝恢复未加密包；若确认来源可信，请显式开启 allowUnencryptedPackage。',
        );
      }

      // v0.6.1：extras 请求必须在任何核心恢复/远端写入之前完成可信预检。
      // 标准安装没有“远端主机本地执行端”，因此默认明确拒绝，绝不把控制端
      // 当作目标主机写入，也不把公开 opts 里的 UUID/证据/依赖当成事实。
      let extrasRequest = null;
      if (extrasRequested) {
        if (typeof d.resolveExtrasRestoreContext !== 'function') {
          throw new ExtrasRestorePreflightError(
            'E_EXTRAS_REMOTE_UNSUPPORTED',
            'v0.6.1 暂不提供远端 extraPaths 恢复：当前未注入经真实主机身份验证的本地恢复执行端。未执行核心恢复，也未写入任何额外路径；如不需额外路径，请不要传 extrasRestore。',
          );
        }
        extrasRequest = normalizePublicExtrasRequest(rawExtras);
      }

      const found = await d.discover(server);
      if (!found?.instances?.length) {
        throw new Error('未发现 Odoo 实例，无法恢复');
      }
      const instance = found.instances[0];

      // v0.1.11（用户修正 2）：恢复统一使用 Credentials 凭证，调用方传值不再静默覆盖。
      const passphrase = await requirePassphrase('恢复');

      // v0.1.17 版本闸门：在任何远端写操作之前拒绝跨大版本恢复。
      // 实证故障：19 备份 → 20 目标机，跑到 odoo db load -n 才崩在 Odoo 20 的 neutralize SQL。
      let sourceVersion = '';
      let extrasPreflight = null;
      if (extrasRequest) {
        let meta = null;
        try {
          meta = await d.readPackageMeta(pkg, {}, { passphrase });
        } catch { /* 下面统一按无法验证 MANIFEST 拒绝，不启动核心恢复。 */ }
        if (!meta?.ok || !meta?.manifest) {
          throw new ExtrasRestorePreflightError(
            'E_EXTRAS_MANIFEST_UNVERIFIED',
            '无法读取或验证备份包 MANIFEST，不能证明 extras 来源身份或冻结恢复映射；未执行核心恢复。',
          );
        }
        sourceVersion = sourceVersionOf(meta);
        extrasPreflight = await prepareTrustedExtrasRestore({
          server,
          servers: config?.servers ?? [],
          manifest: meta.manifest,
          packagePath: pkg,
          stateRoot: effectiveStateDir(),
          request: extrasRequest,
          resolveContext: d.resolveExtrasRestoreContext,
        });
        extrasPreflight = Object.freeze({ ...extrasPreflight, manifest: meta.manifest });
      } else {
        sourceVersion = await resolvePackageSourceVersion(pkg, passphrase);
      }
      const gate = versionGate({ sourceVersion, targetVersion: instance.odooVersion ?? '' });
      if (!gate.ok) {
        throw new Error(gate.message);
      }

      return runGuarded('restore', name, async (report) => {
        const result = await d.runRestore({
          server,
          instance,
          packagePath: pkg,
          options: {
            passphrase,
            allowUnencrypted: allowedPlain,
            baseline: safeOpts.baseline,
            websiteDomain: safeOpts.websiteDomain ?? resolveWebsiteDomain(),
            // v0.1.14：默认开启；仅当调用方显式传 false 才保留备份原密钥。
            rotateSecret: safeOpts.rotateSecret !== false,
            // v0.1.27：中立化必须显式选择。此前这里丢掉了 opts.neutralize，
            // 而 restore.js 把 load -n 写死——恢复「成功」但 cron 全禁、SMTP 凭据被销毁。
            neutralize: safeOpts.neutralize === true,
          },
          onProgress: report,
        });
        if (!result?.ok || !extrasPreflight) return result;
        // v0.6.1：核心恢复成功后才使用已冻结的可信规划与构造器注入的事务执行端；
        // 公开 opts 的映射/ID/依赖/tarPath/journalDir 不直接进入事务。
        const frozen = extrasPreflight;
        const plan = frozen.plan;
        const restoreFn = d.restoreExtras ?? restoreExtrasTransaction;
        let extrasResult;
        try {
          extrasResult = await restoreFn({
            packagePath: pkg,
            passphrase,
            manifest: frozen.manifest,
            tarPath: null,
            targetRoot: plan.targetRoot,
            targets: plan.targets,
            selected: plan.selected,
            sourceServerId: frozen.sourceServerId,
            targetServerId: frozen.targetServerId,
            allowCrossServer: plan.allowCrossServer,
            mappingApproved: plan.mappingApproved,
            confirm: true,
            overwrite: plan.overwrite,
            journalDir: frozen.journalDir,
            sourceIdentity: frozen.sourceIdentity,
            targetIdentity: frozen.targetIdentity,
            deps: d.extrasRestoreDeps ?? {},
          });
        } catch (err) {
          extrasResult = {
            ok: false,
            state: 'failed',
            code: 'E_EXTRAS_RESTORE_FAILED',
            message: String(err?.message ?? err),
          };
        }
        const coreRestored = result.ok !== false;
        return {
          ...result,
          coreRestored,
          extrasRestore: extrasResult,
          ok: coreRestored && extrasResult?.ok !== false,
          ...(extrasResult?.ok === false ? { extrasError: extrasResult.code ?? 'E_EXTRAS_RESTORE_FAILED' } : {}),
        };
      });
    },

    async fingerprint(name) {
      // 只读扫描：不经过 requireTrusted（连接类操作才需要已确认指纹）。
      const server = conn(name);
      return d.scanHostKey(server);
    },

    async pin(name, expectedFingerprint) {
      const fp = String(expectedFingerprint ?? '').trim();
      if (!fp) throw new Error('缺少待固化的指纹：请先扫描并人工核对');
      const server = conn(name);
      return d.pinHostKey(server, fp);
    },

    async status(serverName) {
      // v0.1.13 §6.3：以磁盘 transfer-state.json 为准；无 stateDir 时回退内存指针（兼容旧路径）。
      // v0.1.17：状态按服务器隔离（<stateDir>/<serverId>/transfer-state.json）。
      //   - 带 serverName：读该服务器目录（旧全局文件只作同归属兼容来源）；
      //   - 不带 serverName：优先跟随内存活动任务的服务器；否则扫所有服务器
      //     目录 + 旧全局文件，取 updatedAt 最新的**活动**状态（running/paused）。
      let disk = null;
      let serverId = null;
      if (stateDir) {
        if (serverName) {
          const k = serverKeys(serverName);
          serverId = k.id;
          disk = await readStateCompat(stateDir, serverId);
        } else if (task?.server) {
          try {
            const k = serverKeys(task.server);
            serverId = k.id;
            disk = await readStateCompat(stateDir, serverId);
          } catch { /* 配置里已删除该服务器：走扫描兜底 */ }
        }
        if (!disk) {
          const ids = new Set((config?.servers ?? []).map((s) => serverIdOf(s)));
          const candidates = [...ids].map((id) => serverStateDir(stateDir, id));
          candidates.push(stateDir); // 旧全局文件（迁移兼容来源）
          let bestActive = null;
          let bestTerminal = null;
          for (const d of candidates) {
            const s = await readState(d);
            if (!s || !s.status) continue;
            if (d === stateDir && s.serverConfigId && !ids.has(s.serverConfigId)) continue;
            const active = ['running', 'paused'].includes(s.status);
            if (active) {
              if (!bestActive || String(s.updatedAt ?? '') > String(bestActive.updatedAt ?? '')) bestActive = s;
            } else if (!bestTerminal || String(s.updatedAt ?? '') > String(bestTerminal.updatedAt ?? '')) {
              bestTerminal = s;
            }
          }
          // 活动任务优先（避免刚完成的旧终态盖住正在跑的任务）；
          // 无活动任务时回落到最近一次终态 —— 规格 §6.1 要求刷新后 UI
          // 仍能从磁盘恢复 completed/failed/cancelled，不回退成「无任务」。
          disk = bestActive ?? bestTerminal;
        }
      }
      const activeTaskId = task?.taskId ?? null;
      const src = disk ?? task;
      return {
        running: disk ? disk.status === 'running' : Boolean(task?.running),
        taskId: disk?.taskId ?? activeTaskId,
        kind: disk?.kind ?? task?.kind ?? null,
        status: disk?.status ?? (task?.running ? 'running' : null),
        phase: disk?.phase ?? task?.phase ?? null,
        percent: disk?.percent ?? null,
        phaseMessage: disk?.phaseMessage ?? '',
        updatedAt: disk?.updatedAt ?? null,
        server: serverName ?? task?.server ?? disk?.serverConfigId ?? null,
        // 兼容旧 UI 字段
        lastTask: src
          ? {
            kind: src.kind ?? task?.kind ?? null,
            server: src.serverConfigId ?? task?.server ?? null,
            running: disk ? disk.status === 'running' : Boolean(task?.running),
            startedAt: src.createdAt ?? task?.startedAt ?? null,
            phase: disk?.phase ?? task?.phase ?? null,
            error: src.error ?? task?.error ?? null,
            ok: src.result?.ok ?? (src.status === 'completed' ? true : null),
          }
          : null,
      };
    },

    /**
     * v0.1.14 收尾：查询目标库的中立化状态（只读）。
     * 只对 instance.dbName 指向的单一目标库执行，绝不跨库。
     */
    async neutralizeStatus(name) {
      requireRestoreTarget(name);
      const server = await requireTrusted(name);
      const found = await d.discover(server);
      const inst = found?.instances?.[0] ?? null;
      if (!inst) throw new Error('未发现 Odoo 实例，无法查询中立化状态');
      const dbName = guardDbName(inst.dbName);
      const r = await d.execRemote(server, buildStatusScript(), {
        stdin: [inst.pgContainer, inst.pgSuperUser, dbName].join('\n') + '\n',
        timeoutMs: 120000,
      });
      const parsed = parseStatus(r?.stdout ?? '');
      return { ...parsed, dbName };
    },

    /**
     * v0.1.14 收尾：保持 / 解除中立化。
     *
     * - keep：不写库、不触达远端（仅返回说明），无需 confirmToken。
     * - release：破坏性且不可逆（会启用 cron、恢复邮件服务器、清未发邮件、
     *   可选启用支付）。必须已过调用方 confirmToken 闸门。
     *   支付提供商默认全部保持 disabled —— 只有显式 enablePaymentCodes 才启用，绝不猜。
     */
    async applyNeutralize(name, action, opts = {}) {
      // v0.4.0：必须早于 keep 早退——否则同一方法出现「keep 成功、release 被拒」，
      // 且「在备份服务器上保持中立化」语义上不成立。
      requireRestoreTarget(name);
      if (action !== 'keep' && action !== 'release') {
        throw new Error(`action 必须是 keep 或 release，收到：${String(action)}`);
      }
      if (action === 'keep') {
        return {
          ok: true,
          applied: false,
          action: 'keep',
          reason: '已保持中立化，未对目标数据库做任何改动。',
        };
      }

      const server = await requireTrusted(name);
      const found = await d.discover(server);
      const inst = found?.instances?.[0] ?? null;
      if (!inst) throw new Error('未发现 Odoo 实例，无法解除中立化');
      const dbName = guardDbName(inst.dbName);

      const script = buildApplyScript({ enablePaymentCodes: opts.enablePaymentCodes });
      const r = await d.execRemote(server, script, {
        stdin: [inst.pgContainer, inst.pgSuperUser, dbName, inst.odooContainer].join('\n') + '\n',
        timeoutMs: 600000,
      });
      const parsed = parseApplyResult(r?.stdout ?? '');
      return { ...parsed, action: 'release', dbName };
    },
  };
}
