/**
 * v0.6.1 — service-side, fail-closed preflight for extraPaths restoration.
 *
 * The v0.6.0 engine writes on the control host. A configured SSH target therefore
 * cannot be treated as the filesystem being restored. Only a constructor-injected
 * host extension may describe a verified local execution context; the stock plugin
 * refuses every requested extras restore before the core restore starts.
 */
import { join } from 'node:path';
import {
  normalizeServerId, normalizeIdentityEvidence, checkRestoreIdentity,
} from './server-identity.js';
import {
  planExtrasRestoreTargets, inspectExtrasTransactions,
} from './extras-restore.js';

const PUBLIC_REQUEST_KEYS = Object.freeze(new Set([
  'confirm', 'selected', 'targetRoot', 'targets', 'overwrite', 'allowCrossServer', 'mappingApproved',
]));

export class ExtrasRestorePreflightError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'ExtrasRestorePreflightError';
    this.code = code;
    if (details) this.details = details;
  }
}

function fail(code, message, details) {
  throw new ExtrasRestorePreflightError(code, message, details);
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Copy only the documented user choices from public restore opts. Identity,
 * evidence, transaction dependencies, archive overrides and journal paths are
 * never accepted from the request; explicitly supplying them is an error.
 */
export function normalizePublicExtrasRequest(raw) {
  if (raw === true) raw = {};
  if (!isPlainObject(raw)) {
    fail('E_EXTRAS_OPTIONS_INVALID', 'extrasRestore 必须是对象；未执行核心恢复，也未写入任何额外路径。');
  }
  for (const key of Object.keys(raw)) {
    if (!PUBLIC_REQUEST_KEYS.has(key)) {
      fail(
        'E_EXTRAS_OPTION_FORBIDDEN',
        `extrasRestore.${key} 不是受支持的公开选项；身份证据、执行范围、依赖与 journal 只能由构造器注入的可信执行端提供。`,
      );
    }
  }
  if (raw.confirm !== true) {
    fail('E_CONFIRM_REQUIRED', '恢复 extraPaths 需要 extrasRestore.confirm=true；未执行核心恢复，也未写入任何额外路径。');
  }
  let selected = null;
  if (raw.selected !== undefined && raw.selected !== null) {
    if (!Array.isArray(raw.selected) || raw.selected.some((x) => typeof x !== 'string')) {
      fail('E_EXTRAS_OPTIONS_INVALID', 'extrasRestore.selected 必须是字符串数组。');
    }
    selected = Object.freeze([...new Set(raw.selected)]);
  }
  let targetRoot = null;
  if (raw.targetRoot !== undefined && raw.targetRoot !== null) {
    if (typeof raw.targetRoot !== 'string') {
      fail('E_EXTRAS_OPTIONS_INVALID', 'extrasRestore.targetRoot 必须是字符串或 null。');
    }
    targetRoot = raw.targetRoot.trim() || null;
  }
  let targets = {};
  if (raw.targets !== undefined && raw.targets !== null) {
    if (!isPlainObject(raw.targets)) fail('E_EXTRAS_OPTIONS_INVALID', 'extrasRestore.targets 必须是路径映射对象。');
    const entries = [];
    for (const [k, v] of Object.entries(raw.targets)) {
      if (typeof v !== 'string') fail('E_EXTRAS_OPTIONS_INVALID', `extrasRestore.targets[${JSON.stringify(k)}] 必须是字符串路径。`);
      entries.push([k, v]);
    }
    targets = Object.fromEntries(entries);
  }
  const bool = (key) => {
    if (raw[key] !== undefined && typeof raw[key] !== 'boolean') {
      fail('E_EXTRAS_OPTIONS_INVALID', `extrasRestore.${key} 必须是布尔值。`);
    }
    return raw[key] === true;
  };
  return Object.freeze({
    confirm: true,
    selected,
    requestedTargetRoot: targetRoot,
    targets: Object.freeze(targets),
    overwrite: bool('overwrite'),
    allowCrossServer: bool('allowCrossServer'),
    mappingApproved: bool('mappingApproved'),
  });
}

/**
 * Validate the persisted target UUID and refuse ambiguous configuration where
 * one UUID is attached to different SSH endpoints or fingerprints.
 */
export function configuredExtrasTargetId(server, servers = []) {
  const targetServerId = normalizeServerId(server?.serverId ?? server?.server_id);
  if (!targetServerId) {
    fail('E_IDENTITY_UNVERIFIED', '目标服务器没有持久化的稳定 serverId UUID，无法验证恢复目标身份；未执行核心恢复。');
  }
  const signature = (s) => JSON.stringify([
    String(s?.host ?? '').trim().toLowerCase(),
    Number(s?.port ?? 22),
    String(s?.user ?? 'root').trim(),
    String(s?.keyPath ?? '').trim(),
    String(s?.sshConfigAlias ?? '').trim(),
    String(s?.pinnedFingerprint ?? '').trim().toLowerCase(),
  ]);
  const own = signature(server);
  const conflicting = (Array.isArray(servers) ? servers : []).find((s) => (
    normalizeServerId(s?.serverId ?? s?.server_id) === targetServerId && signature(s) !== own
  ));
  if (conflicting) {
    fail(
      'E_IDENTITY_CONFIG_CONFLICT',
      '配置冲突：多个不同 SSH 端点/指纹共用同一个 serverId UUID，可能复制了服务器标识；未执行核心恢复。',
    );
  }
  return targetServerId;
}

/** Target-specific journal kept beside the existing local state, never in a public option. */
export function extrasJournalDirFor(targetServerId, stateRoot) {
  const sid = normalizeServerId(targetServerId);
  if (!sid) fail('E_IDENTITY_UNVERIFIED', '派生 extras journal 需要已验证的目标 UUID。');
  if (typeof stateRoot !== 'string' || !stateRoot.trim()) {
    fail('E_EXTRAS_JOURNAL_UNAVAILABLE', '本地状态目录不可用，无法检查未完成的 extras 事务；未执行核心恢复。');
  }
  return join(stateRoot.trim(), 'extras-restore', sid);
}

function identityCode(reason) {
  const r = String(reason ?? '');
  if (/conflict|mismatch|clone|rotated|unconfirmed/.test(r)) return 'E_IDENTITY_CONFLICT';
  if (/cross_server/.test(r)) return 'E_CROSS_SERVER_RESTORE';
  return 'E_IDENTITY_UNVERIFIED';
}

/**
 * Resolve and freeze an execution plan before runGuarded/core restore starts.
 * `resolveContext` is a trusted constructor dependency, never public request data.
 */
export async function prepareTrustedExtrasRestore({
  server, servers, manifest, packagePath, stateRoot, request, resolveContext,
  planTargets = planExtrasRestoreTargets,
  inspectTransactions = inspectExtrasTransactions,
}) {
  const sourceServerId = normalizeServerId(manifest?.discovery?.serverId);
  if (!sourceServerId) {
    fail('E_IDENTITY_UNVERIFIED', '备份包 MANIFEST 缺少合法 discovery.serverId UUID，无法证明来源身份；未执行核心恢复。');
  }
  const targetServerId = configuredExtrasTargetId(server, servers);

  let trusted;
  try {
    trusted = await resolveContext(Object.freeze({
      server,
      request,
      manifest,
      packagePath,
      sourceServerId,
      targetServerId,
      stateRoot: stateRoot ?? null,
    }));
  } catch (err) {
    if (err instanceof ExtrasRestorePreflightError) throw err;
    fail('E_EXTRAS_CONTEXT_UNAVAILABLE', `可信恢复执行端解析失败：${String(err?.message ?? err)}；未执行核心恢复。`);
  }
  if (!isPlainObject(trusted) || trusted.ok !== true) {
    fail('E_EXTRAS_CONTEXT_INVALID', '可信恢复执行端未返回 ok:true 的执行上下文；未执行核心恢复。');
  }
  if (trusted.executionScope !== 'local') {
    fail('E_EXTRAS_REMOTE_UNSUPPORTED', '仅支持经真实主机身份验证的本地暂存恢复；远端 SSH 目标上的 extraPaths 恢复在 v0.6.1 暂不可用。未执行核心恢复。');
  }
  if (!isPlainObject(trusted.sourceIdentity) || !isPlainObject(trusted.targetIdentity)) {
    fail('E_IDENTITY_UNVERIFIED', '可信执行端没有同时提供来源绑定与目标当次证据；未执行核心恢复。');
  }
  if (!isPlainObject(trusted.sourceIdentity.binding) || !isPlainObject(trusted.targetIdentity.evidence)) {
    fail('E_IDENTITY_UNVERIFIED', '来源必须提供已登记的 binding，目标必须提供当次 evidence；未执行核心恢复。');
  }
  if (trusted.sourceIdentity.quarantined === true || trusted.sourceIdentity.status === 'conflict'
      || trusted.sourceIdentity.status === 'host_key_rotated' || trusted.sourceIdentity.hostKeyRotated === true) {
    fail('E_IDENTITY_CONFLICT', '来源身份记录处于冲突/隔离/主机密钥轮换未确认状态；未执行核心恢复。');
  }
  if (trusted.targetIdentity.quarantined === true || trusted.targetIdentity.status === 'conflict'
      || trusted.targetIdentity.status === 'host_key_rotated' || trusted.targetIdentity.hostKeyRotated === true) {
    fail('E_IDENTITY_CONFLICT', '目标身份记录处于冲突/隔离/主机密钥轮换未确认状态；未执行核心恢复。');
  }
  const srcSid = normalizeServerId(trusted.sourceIdentity.serverId);
  const tgtSid = normalizeServerId(trusted.targetIdentity.serverId);
  if (srcSid !== sourceServerId || tgtSid !== targetServerId) {
    fail('E_IDENTITY_CONFLICT', '执行端返回的源/目标 UUID 与不可变 MANIFEST/配置身份不一致；未执行核心恢复。');
  }
  const sourceIdentity = Object.freeze({
    serverId: srcSid,
    binding: Object.freeze(normalizeIdentityEvidence(trusted.sourceIdentity.binding)),
  });
  const hasTargetBinding = trusted.targetIdentity.binding !== undefined && trusted.targetIdentity.binding !== null;
  if (hasTargetBinding && !isPlainObject(trusted.targetIdentity.binding)) {
    fail('E_IDENTITY_UNVERIFIED', '目标身份 binding 格式非法；未执行核心恢复。');
  }
  const targetIdentity = Object.freeze({
    serverId: tgtSid,
    evidence: Object.freeze(normalizeIdentityEvidence(trusted.targetIdentity.evidence)),
    ...(hasTargetBinding
      ? { binding: Object.freeze(normalizeIdentityEvidence(trusted.targetIdentity.binding)) }
      : {}),
  });

  if (typeof trusted.targetRoot !== 'string' || !trusted.targetRoot.trim()) {
    fail('E_TARGET_ROOT_REQUIRED', '可信执行端必须为本地恢复指定非空 targetRoot；未执行核心恢复。');
  }
  const targetRoot = trusted.targetRoot.trim();
  if (trusted.plan !== undefined && !isPlainObject(trusted.plan)) {
    fail('E_EXTRAS_CONTEXT_INVALID', '可信执行端返回的冻结规划格式非法；未执行核心恢复。');
  }
  const tp = trusted.plan ?? {};
  if (tp.targets !== undefined && !isPlainObject(tp.targets)) {
    fail('E_EXTRAS_CONTEXT_INVALID', '可信执行端返回的 targets 映射格式非法；未执行核心恢复。');
  }
  const targetEntries = [];
  for (const [k, v] of Object.entries(tp.targets ?? {})) {
    if (typeof v !== 'string') fail('E_EXTRAS_CONTEXT_INVALID', '可信执行端返回的 targets 映射值必须为字符串。');
    targetEntries.push([k, v]);
  }
  const targets = Object.freeze(Object.fromEntries(targetEntries));
  for (const key of ['allowCrossServer', 'mappingApproved', 'overwrite']) {
    if (tp[key] !== undefined && typeof tp[key] !== 'boolean') {
      fail('E_EXTRAS_CONTEXT_INVALID', `可信执行端返回的 plan.${key} 必须为布尔值。`);
    }
  }
  const allowCrossServer = tp.allowCrossServer === true;
  const mappingApproved = tp.mappingApproved === true;
  const overwrite = tp.overwrite === true;
  const selected = request.selected;

  const mapped = planTargets({
    manifest, targets, targetRoot, selected, sourceServerId, targetServerId,
    allowCrossServer, mappingApproved,
  });
  if (!mapped?.ok) {
    const first = mapped?.errors?.[0];
    fail(first?.code ?? 'E_EXTRAS_PLAN_INVALID', first?.message ?? '额外路径恢复规划校验失败；未执行核心恢复。');
  }

  const identity = checkRestoreIdentity({
    source: sourceIdentity,
    target: targetIdentity,
    explicitMapping: allowCrossServer && mappingApproved,
    allowDifferentServer: allowCrossServer,
  });
  if (!identity.ok) {
    fail(
      identityCode(identity.reason),
      `恢复目标身份校验未通过（${identity.reason}）；未执行核心恢复。需要可信来源绑定、目标当次强机器证据；主机密钥轮换必须先完成可信重新确认。`,
    );
  }

  const journalDir = extrasJournalDirFor(targetServerId, stateRoot);
  let inspection;
  try {
    inspection = await inspectTransactions({ journalDir });
  } catch (err) {
    fail('E_EXTRAS_JOURNAL_UNAVAILABLE', `无法安全检查 extras 事务日志：${String(err?.message ?? err)}；未执行核心恢复。`);
  }
  if (inspection?.ok !== true || inspection?.incomplete > 0 || (Array.isArray(inspection?.errors) && inspection.errors.length > 0)) {
    fail(
      'E_EXTRAS_PENDING_TRANSACTION',
      '目标存在未完成或无法确认的 extras 恢复事务；请先人工处理/完成恢复，当前未执行核心恢复。',
      { incomplete: inspection?.incomplete ?? null, errors: inspection?.errors ?? [] },
    );
  }

  return Object.freeze({
    sourceServerId,
    targetServerId,
    sourceIdentity,
    targetIdentity,
    journalDir,
    plan: Object.freeze({ targetRoot, targets, selected, allowCrossServer, mappingApproved, overwrite }),
    mappedTargets: Object.freeze(mapped.targets.map((t) => Object.freeze({ ...t }))),
    identity: Object.freeze({ ...identity }),
  });
}
