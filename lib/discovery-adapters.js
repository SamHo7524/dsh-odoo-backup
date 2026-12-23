/**
 * v0.6.0 — 独立发现适配器层（纯函数、可注入 facts，不直接连生产）。
 *
 * 每个适配器声明能力/输入输出 schema/错误码；`runAdapters` 隔离执行：
 *  - 单适配器失败只产生 failed 结果，不阻断其他适配器；
 *  - 任一 failed/partial/permission_denied/unsupported 令整次扫描 `complete=false`；
 *  - 不完整扫描不会覆盖上一次完整快照（由 governance/store 保证）。
 */
import {
  normalizeCandidate, coverageOf, auditPathSafety, markPhysicalDuplicates,
} from './discovery-model.js';
import { validateExtraName } from './extra-paths.js';
import { isDbPhysicalData, isInstallTreePath } from './discovery/paths.js';

export const ADAPTER_PROTOCOL_VERSION = '1.0';
const COVERAGE_UNKNOWN = 'unknown';

function adapterMeta(id, capabilities, extra = {}) {
  return {
    id,
    version: extra.version ?? '1.0.0',
    capabilities: capabilities.slice(),
    inputSchema: {
      type: 'object',
      description: `${id} 适配器消费的 facts 切片`,
      properties: extra.inputProperties ?? {},
    },
    outputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['success', 'partial', 'failed', 'not_applicable', 'permission_denied', 'unsupported'] },
        candidates: { type: 'array' },
        evidence: { type: 'array' },
        errors: { type: 'array' },
      },
    },
    errorCodes: extra.errorCodes ?? ['E_ADAPTER_FAILED', 'E_INPUT_INVALID', 'E_PERMISSION_DENIED'],
  };
}

function cleanPath(value) {
  if (typeof value !== 'string') return '';
  const s = value.trim().replace(/\/+$/, '');
  return s.startsWith('/') ? s : '';
}

function slugName(path, taken = new Set()) {
  const base = cleanPath(path).split('/').filter(Boolean).pop() || 'data';
  let raw = base.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  if (!raw || !/^[a-z0-9]/.test(raw)) raw = `path-${raw || 'data'}`.slice(0, 32);
  let name = raw;
  let n = 2;
  while (taken.has(name.toLowerCase()) || !validateExtraName(name).ok) {
    const suffix = `-${n}`;
    name = `${raw.slice(0, 32 - suffix.length)}${suffix}`;
    n += 1;
  }
  return name;
}

function probeFor(facts, path) {
  const probes = facts?.probes;
  if (!probes) return {};
  if (probes instanceof Map) return probes.get(path) ?? {};
  if (Array.isArray(probes)) return probes.find((p) => p?.path === path) ?? {};
  return probes[path] ?? {};
}

function coverageFor(facts, path) {
  const cm = facts?.coverageMap;
  if (!cm) return null;
  return (cm instanceof Map ? cm.get(path) : cm[path]) ?? null;
}

function baseCandidate(facts, raw) {
  const rawPath = typeof raw.path === 'string' ? raw.path.trim() : '';
  const isLogicalDatabase = raw.dataType === 'database' && /^database:[^/:]+$/.test(rawPath);
  const path = isLogicalDatabase ? rawPath : cleanPath(rawPath);
  if (!path) return null;
  const probe = probeFor(facts, path);
  const merged = {
    ...raw,
    path,
    exists: raw.exists ?? probe.exists ?? null,
    readable: raw.readable ?? probe.readable ?? null,
    accessible: raw.accessible ?? probe.accessible ?? null,
    permissionDenied: raw.permissionDenied ?? probe.permissionDenied === true,
    errorCode: raw.errorCode ?? probe.errorCode,
    symlink: raw.symlink ?? probe.symlink ?? null,
    symlinkTarget: raw.symlinkTarget ?? probe.symlinkTarget ?? '',
    realPath: raw.realPath ?? probe.realPath ?? '',
    mountpoint: raw.mountpoint ?? probe.mountpoint ?? '',
    physicalId: raw.physicalId ?? probe.physicalId ?? '',
    sizeBytes: raw.sizeBytes ?? probe.sizeBytes ?? null,
  };
  const cov = isLogicalDatabase ? null : coverageFor(facts, path);
  if (cov && (merged.coverage === undefined || merged.coverage === 'unknown')) {
    merged.coverage = coverageOf({
      exists: merged.exists, readable: merged.readable, accessible: merged.accessible,
      risky: !auditPathSafety(path).safe, duplicateOf: merged.duplicateOf ?? null,
      covered: cov.level ?? cov.covered ?? null, scanComplete: cov.scanComplete !== false,
    });
    merged.coverageEvidence = Array.isArray(cov.evidence) ? cov.evidence.slice() : [];
  }
  return merged;
}

function envFilesOf(unit) {
  const list = [
    ...(Array.isArray(unit?.environmentFiles) ? unit.environmentFiles : []),
    ...(typeof unit?.environmentFile === 'string' ? [unit.environmentFile] : []),
  ].map((p) => cleanPath(p)).filter(Boolean);
  return [...new Set(list)];
}

/**
 * v0.6.0：从真实事实推导“与当前 Odoo 及其自建模块相关”的通用范围。
 *
 * 依据（均为可解释证据，不按主机名/业务目录名硬编码）：
 *  - 自建模块源码 URL 的 host 与 OpenResty server_name 匹配；
 *  - URL 路径首段（如 /<service>/...）与服务单元短名匹配；
 *  - Odoo 实例名/数据库名令牌匹配单元名（如 *odoo* 代理单元）；
 *  - 相关单元 WorkingDirectory、EnvironmentFile（向上取已知主机根）为关联目录；
 *  - Odoo 与 PostgreSQL 容器为相关容器（OpenResty/其他业务容器不整体备份）。
 */
export function deriveDiscoveryScope(facts = {}) {
  const instance = facts?.odoo?.instance ?? {};
  const units = Array.isArray(facts?.systemd?.units) ? facts.systemd.units : [];
  const hostPaths = (Array.isArray(facts?.hostPaths) ? facts.hostPaths : [])
    .map((e) => cleanPath(typeof e === 'string' ? e : e?.path)).filter(Boolean);

  const addonSignals = [];
  for (const item of Array.isArray(facts?.addonUrls) ? facts.addonUrls : []) {
    const raw = typeof item === 'string' ? item : item?.url;
    if (!raw) continue;
    try {
      const u = new URL(raw);
      if (!/^https?:$/.test(u.protocol)) continue;
      const segs = u.pathname.split('/').filter(Boolean)
        .map((s) => s.toLowerCase())
        .filter((s) => /^[a-z][a-z0-9_-]{2,}$/.test(s));
      addonSignals.push({ host: u.hostname.toLowerCase(), segs });
    } catch { /* 非标准 URL 忽略 */ }
  }
  const addonHosts = new Set(addonSignals.map((s) => s.host));
  const genericSegs = new Set(['api', 'chat', 'static', 'public', 'assets', 'health', 'index', 'www', 'web', 'app', 'admin', 'login', 'oauth', 'docs']);
  const addonSegments = new Set(addonSignals.flatMap((s) => s.segs).filter((s) => !genericSegs.has(s)));

  const tokens = new Set(['odoo']);
  const dbName = String(instance?.dbName ?? '').toLowerCase();
  if (dbName.length >= 3) tokens.add(dbName);
  for (const part of `${instance?.odooContainer ?? ''} ${instance?.dbName ?? ''}`.toLowerCase().split(/[^a-z0-9]+/)) {
    if (part.length >= 4 && part !== 'panel' && part !== 'odoo') tokens.add(part);
  }

  const relatedUnitNames = new Set();
  for (const u of units) {
    const name = String(u?.name ?? '').toLowerCase();
    if (!name) continue;
    const short = name.replace(/\.service$/, '');
    const byToken = [...tokens].some((t) => name.includes(t));
    const bySegment = [...addonSegments].some((s) => short.includes(s));
    if (byToken || bySegment) relatedUnitNames.add(name);
  }

  const linkedRoots = new Set();
  for (const u of units) {
    if (!relatedUnitNames.has(String(u?.name ?? '').toLowerCase())) continue;
    const wd = cleanPath(u?.workingDirectory);
    if (wd) linkedRoots.add(wd);
    for (const env of envFilesOf(u)) {
      const roots = hostPaths
        .filter((r) => env === r || env.startsWith(`${r}/`))
        .sort((a, b) => b.length - a.length);
      if (roots.length) linkedRoots.add(roots[0]);
    }
  }

  const relatedDomains = new Set();
  for (const site of Array.isArray(facts?.openresty) ? facts.openresty : []) {
    const names = Array.isArray(site?.domains) && site.domains.length
      ? site.domains : [site?.domain];
    for (const rawName of names) {
      const domainRaw = String(rawName ?? '').toLowerCase().trim();
      if (!domainRaw) continue;
      const host = domainRaw.split(/\s+/)[0].replace(/:\d+$/, '');
      const matchesHost = addonHosts.has(host);
      const matchesDb = dbName.length >= 4 && domainRaw.includes(dbName);
      if (matchesHost || matchesDb) relatedDomains.add(domainRaw);
    }
  }

  const relatedContainers = new Set();
  if (instance?.odooContainer) relatedContainers.add(String(instance.odooContainer));
  for (const c of Array.isArray(facts?.runtime?.containers) ? facts.runtime.containers : []) {
    if (/odoo|postgres|postgis/i.test(`${c?.name ?? ''} ${c?.image ?? ''}`)) relatedContainers.add(String(c.name));
  }
  for (const pg of Array.isArray(facts?.postgres) ? facts.postgres : []) {
    if (pg?.container) relatedContainers.add(String(pg.container));
  }

  const coreRoots = [instance?.addonsPath, instance?.dataPath, instance?.pydepsPath]
    .map((p) => cleanPath(p)).filter(Boolean);
  const relatedRoots = new Set([...linkedRoots, ...coreRoots]);
  // 旧 facts（不含 addonUrls 证据字段）保持完全兼容，不做猜测性剔除；
  // 采集层 v0.6 起总会返回 addonUrls 数组（可为空），此时才启用范围判定。
  const hasEvidence = Boolean(instance?.odooContainer || instance?.dbName) && Array.isArray(facts?.addonUrls);
  return {
    hasEvidence,
    addonHosts,
    addonSegments,
    tokens,
    relatedUnitNames,
    linkedRoots,
    coreRoots,
    relatedRoots,
    relatedDomains,
    relatedContainers,
  };
}

function isUnderAny(path, roots) {
  const p = cleanPath(path);
  if (!p) return false;
  for (const r of roots) if (p === r || p.startsWith(`${r}/`)) return true;
  return false;
}

/**
 * 对单条适配器候选做范围判定。返回 { include, reason, necessity?, confidence?, evidence[] }。
 * 只有存在足够事实证据时才排除；旧/简化的 facts 不做猜测性剔除。
 */
function scopedCandidate(raw, scope) {
  if (!scope?.hasEvidence) return { include: true };
  const path = cleanPath(raw?.path);
  const source = String(raw?.source ?? raw?.discoverySource ?? '');
  const service = String(raw?.service ?? '');
  const module = String(raw?.module ?? '');
  const lower = (s) => String(s ?? '').toLowerCase();

  if (isDbPhysicalData(path)) {
    return { include: false, reason: 'db_physical_redundant_logical_dump', necessity: 'excluded' };
  }
  if (source === 'odoo_configuration' || source === 'odoo_database' || source === 'postgres_inventory') {
    return { include: true };
  }
  if (source === 'postgres_configuration') {
    return { include: false, reason: 'db_physical_redundant_logical_dump', necessity: 'excluded' };
  }
  if (source === 'docker_mount') {
    if (scope.relatedContainers.has(service)) return { include: true };
    return { include: false, reason: 'unrelated_container_mount', necessity: 'excluded' };
  }
  if (source === 'systemd_working_directory' || source === 'systemd_environment_file') {
    if (scope.relatedUnitNames.has(lower(service))) return { include: true };
    return { include: false, reason: 'unrelated_systemd_service', necessity: 'excluded' };
  }
  if (source === 'host_inventory') {
    if (isUnderAny(path, scope.linkedRoots)) return { include: true };
    return { include: false, reason: 'unrelated_host_process_root', necessity: 'excluded' };
  }
  if (source === 'openresty_active_config') {
    if (isInstallTreePath(path)) return { include: false, reason: 'rebuildable_openresty_install_tree', necessity: 'excluded' };
    if (scope.relatedDomains.has(lower(module))) return { include: true };
    return { include: false, reason: 'unrelated_openresty_site', necessity: 'excluded' };
  }
  if (source === 'sqlite_discovery') {
    if (isUnderAny(path, scope.relatedRoots)) return { include: true };
    return { include: false, reason: 'unrelated_sqlite_root', necessity: 'excluded' };
  }
  if (source === 'config_reference') {
    const ev = Array.isArray(raw?.evidence) ? raw.evidence : [];
    const files = ev.map((e) => cleanPath(e?.file)).filter(Boolean);
    if (files.some((f) => isUnderAny(f, scope.relatedRoots))) return { include: true };
    return { include: false, reason: 'unrelated_config_reference', necessity: 'excluded' };
  }
  if (source === 'docker_compose') {
    const refs = [path, ...((Array.isArray(raw?.evidence) ? raw.evidence : []).map((e) => e?.file))];
    if (refs.some((p) => isUnderAny(p, scope.relatedRoots))) return { include: true };
    if ([...scope.tokens].some((t) => `${lower(service)} ${lower(module)}`.includes(t))) return { include: true };
    return { include: false, reason: 'unrelated_compose_project', necessity: 'excluded' };
  }
  if (source === 'code_reference' || source === 'openresty' || source === 'odoo') return { include: true };
  return { include: true };
}

function applyScope(raw, scope) {
  const decision = scopedCandidate(raw, scope);
  if (decision.include) return raw;
  return {
    ...raw,
    excluded: true,
    exclusionReason: decision.reason,
    necessity: decision.necessity ?? 'excluded',
    recommendedAction: 'exclude',
    evidence: [
      ...(Array.isArray(raw?.evidence) ? raw.evidence : []),
      { type: 'scope_decision', included: false, reason: decision.reason },
    ],
  };
}

function normalizeResult(adapter, rawResult, facts, { now, scanId, scope = null }) {
  const r = rawResult && typeof rawResult === 'object' ? rawResult : {};
  const candidates = (Array.isArray(r.candidates) ? r.candidates : [])
    .map((raw) => baseCandidate(facts, raw))
    .filter(Boolean)
    .map((raw) => applyScope(raw, scope))
    .map((raw) => normalizeCandidate({
      ...raw, adapterId: adapter.id, adapterVersion: adapter.version,
      source: raw.source ?? raw.discoverySource ?? adapter.id,
      discoverySource: raw.discoverySource ?? raw.source ?? adapter.id,
    }, { now, scanId }));
  return {
    adapterId: adapter.id,
    adapterVersion: adapter.version,
    status: r.status ?? 'success',
    candidates,
    evidence: Array.isArray(r.evidence) ? r.evidence.slice() : [],
    errors: Array.isArray(r.errors) ? r.errors.slice() : [],
    coverage: r.coverage ?? null,
  };
}

export function createAdapterRegistry(adapters = []) {
  const map = new Map();
  for (const adapter of adapters) {
    if (!adapter || typeof adapter.id !== 'string' || typeof adapter.run !== 'function') {
      throw new Error('适配器必须包含 id 与 run(facts, ctx)');
    }
    map.set(adapter.id, adapter);
  }
  return {
    list() { return [...map.values()]; },
    get(id) { return map.get(id) ?? null; },
    register(adapter) { map.set(adapter.id, adapter); return adapter; },
    has(id) { return map.has(id); },
  };
}

export function runAdapters(facts = {}, { adapters = BUILTIN_ADAPTERS, registry = null, now = new Date().toISOString(), scanId = '' } = {}) {
  const reg = registry ?? createAdapterRegistry(adapters);
  const results = [];
  const allCandidates = [];
  for (const adapter of reg.list()) {
    let applicable = true;
    try {
      applicable = typeof adapter.applicable === 'function' ? adapter.applicable(facts) : true;
    } catch (err) {
      results.push({
        adapterId: adapter.id, adapterVersion: adapter.version, status: 'failed',
        candidates: [], evidence: [], errors: [{ code: 'E_INPUT_INVALID', message: err?.message ?? String(err) }], coverage: null,
      });
      continue;
    }
    if (!applicable) {
      results.push({
        adapterId: adapter.id, adapterVersion: adapter.version, status: 'not_applicable',
        candidates: [], evidence: [], errors: [], coverage: null,
      });
      continue;
    }
    try {
      const raw = adapter.run(facts, { now, scanId });
      const scope = deriveDiscoveryScope(facts);
      const normalized = normalizeResult(adapter, raw, facts, { now, scanId, scope });
      results.push(normalized);
      allCandidates.push(...normalized.candidates);
    } catch (err) {
      results.push({
        adapterId: adapter.id, adapterVersion: adapter.version,
        status: err?.code === 'EACCES' || err?.code === 'EPERM' || err?.permissionDenied ? 'permission_denied' : 'failed',
        candidates: [], evidence: [],
        errors: [{ code: err?.code === 'EACCES' ? 'E_PERMISSION_DENIED' : 'E_ADAPTER_FAILED', message: err?.message ?? String(err) }],
        coverage: null,
      });
    }
  }
  const complete = results.every((r) => ['success', 'not_applicable'].includes(r.status));
  const candidates = markPhysicalDuplicates(allCandidates);
  return {
    ok: true,
    protocolVersion: ADAPTER_PROTOCOL_VERSION,
    scanId,
    startedAt: now,
    complete,
    status: complete ? 'complete' : 'partial',
    adapters: results,
    candidates,
    evidence: results.flatMap((r) => r.evidence.map((e) => ({ adapterId: r.adapterId, ...e }))),
    errors: results.flatMap((r) => r.errors.map((e) => ({ adapterId: r.adapterId, ...e }))),
  };
}

function mountCandidates(facts) {
  const out = [];
  const containers = facts?.runtime?.containers ?? [];
  for (const c of Array.isArray(containers) ? containers : []) {
    const name = c?.name ?? '';
    const image = String(c?.image ?? '');
    for (const m of Array.isArray(c?.mounts) ? c.mounts : []) {
      const source = cleanPath(m?.source);
      if (!source) continue;
      const destination = cleanPath(m?.destination);
      const isDb = /postgres|postgis|mysql|mariadb/i.test(`${name} ${image}`);
      const dataType = isDb ? 'database_directory'
        : (/odoo/i.test(`${name} ${image}`) && /addons/i.test(destination) ? 'addons'
          : (/odoo/i.test(`${name} ${image}`) && /(data|filestore)/i.test(destination) ? 'filestore' : 'runtime_data'));
      out.push({
        path: source, dataType, necessity: isDb ? 'required' : 'recommended',
        confidence: 'high', service: name, module: image,
        source: 'docker_mount', recommendedAction: 'review-and-backup',
        evidence: [{ type: 'docker_mount', service: name, image, destination, source }],
      });
    }
  }
  return out;
}

export const hostFsAdapter = {
  ...adapterMeta('host-fs', ['path-inventory', 'existence-evidence'], { inputProperties: { hostPaths: { type: 'array' } } }),
  applicable: (facts) => Array.isArray(facts?.hostPaths) && facts.hostPaths.length > 0,
  run: (facts) => ({
    status: 'success',
    candidates: facts.hostPaths.map((entry) => ({
      path: typeof entry === 'string' ? entry : entry?.path,
      dataType: entry?.dataType ?? 'directory',
      necessity: entry?.necessity ?? 'optional',
      confidence: entry?.confidence ?? 'medium',
      service: entry?.service ?? '', module: entry?.module ?? '',
      source: entry?.source ?? 'host_inventory',
      recommendedAction: entry?.recommendedAction ?? 'review-and-backup',
      evidence: [{ type: 'host_path_inventory', detail: entry?.reason ?? 'listed by host inventory' }],
    })).filter((c) => cleanPath(c.path)),
  }),
};

export const dockerAdapter = {
  ...adapterMeta('docker', ['containers', 'mounts', 'persistent-data'], { inputProperties: { runtime: { type: 'object' } } }),
  applicable: (facts) => Array.isArray(facts?.runtime?.containers),
  run: (facts) => ({ status: 'success', candidates: mountCandidates(facts) }),
};

export const dockerComposeAdapter = {
  ...adapterMeta('docker-compose', ['compose-files', 'project-volumes'], { inputProperties: { compose: { type: 'array' } } }),
  applicable: (facts) => Array.isArray(facts?.compose),
  run: (facts) => ({
    status: 'success',
    candidates: facts.compose.flatMap((project) => {
      const out = [];
      for (const f of project?.files ?? []) {
        const p = cleanPath(typeof f === 'string' ? f : f?.path);
        if (p && !/\.bak/i.test(p)) out.push({
          path: p, dataType: 'config', necessity: 'recommended', confidence: 'high',
          service: project?.name ?? 'compose', module: project?.project ?? '',
          source: 'docker_compose', recommendedAction: 'review-and-backup',
          evidence: [{ type: 'compose_file', project: project?.name ?? '', file: p }],
        });
      }
      for (const d of project?.dataPaths ?? []) {
        const p = cleanPath(typeof d === 'string' ? d : d?.path);
        if (p) out.push({
          path: p, dataType: d?.dataType ?? 'application', necessity: d?.necessity ?? 'recommended',
          confidence: 'high', service: project?.name ?? 'compose', module: project?.project ?? '',
          source: 'docker_compose', recommendedAction: 'review-and-backup',
          evidence: [{ type: 'compose_data_path', project: project?.name ?? '', path: p }],
        });
      }
      return out;
    }),
  }),
};

export const systemdAdapter = {
  ...adapterMeta('systemd', ['units', 'working-directory', 'environment-files'], { inputProperties: { systemd: { type: 'object' } } }),
  applicable: (facts) => Array.isArray(facts?.systemd?.units),
  run: (facts) => {
    const out = [];
    for (const u of facts.systemd.units) {
      const wd = cleanPath(u?.workingDirectory);
      if (wd) out.push({
        path: wd, dataType: 'application', necessity: 'recommended', confidence: 'medium',
        service: u?.name ?? '', module: '',
        source: 'systemd_working_directory', recommendedAction: 'review-and-backup',
        evidence: [{ type: 'systemd_unit', unit: u?.name ?? '', field: 'WorkingDirectory', value: wd }],
      });
      for (const env of envFilesOf(u)) {
        const p = env;
        if (p) out.push({
          path: p, dataType: 'config', necessity: 'required', confidence: 'medium',
          service: u?.name ?? '', module: '',
          source: 'systemd_environment_file', recommendedAction: 'protect-as-sensitive-config',
          evidence: [{ type: 'systemd_unit', unit: u?.name ?? '', field: 'EnvironmentFile', value: p }],
        });
      }
    }
    return { status: 'success', candidates: out };
  },
};

export const odooAdapter = {
  ...adapterMeta('odoo', ['instance-paths', 'database-name', 'filestore'], { inputProperties: { odoo: { type: 'object' } } }),
  applicable: (facts) => Boolean(facts?.odoo?.instance),
  run: (facts) => {
    const i = facts.odoo.instance;
    const out = [];
    const add = (path, dataType, necessity, field, action = 'review-and-backup') => {
      const p = cleanPath(path);
      if (!p) return;
      out.push({
        path: p, dataType, necessity, confidence: 'high',
        service: i.odooContainer ?? 'odoo', module: i.dbName ?? '',
        source: 'odoo_configuration', recommendedAction: action,
        consistency: dataType === 'database' ? 'pg_dump_logical' : '',
        evidence: [{ type: 'odoo_instance', field, container: i.odooContainer ?? '', dbName: i.dbName ?? '' }],
      });
    };
    add(i.addonsPath, 'addons', 'required', 'addonsPath');
    add(i.dataPath, 'database_directory', 'required', 'dataPath');
    if (i.dataPath && i.dbName) add(`${cleanPath(i.dataPath).replace(/\/$/, '')}/filestore/${i.dbName}`, 'filestore', 'required', 'filestorePath');
    add(i.confPath, 'config', 'required', 'confPath');
    add(i.pydepsPath, 'runtime_dependency', 'required', 'pydepsPath');
    if (i.dbName) out.push({
      path: `database:${i.dbName}`, dataType: 'database', necessity: 'required', confidence: 'high',
      service: i.odooContainer ?? 'odoo', module: i.dbName,
      source: 'odoo_database', recommendedAction: 'logical-pg-dump',
      consistency: 'pg_dump_logical', evidence: [{ type: 'odoo_db', dbName: i.dbName, host: i.dbHost ?? i.pgContainer ?? '' }],
    });
    return { status: 'success', candidates: out };
  },
};

export const postgresqlAdapter = {
  ...adapterMeta('postgresql', ['databases', 'data-directory', 'connection-config'], { inputProperties: { postgres: { type: 'array' }, odoo: { type: 'object' } } }),
  applicable: (facts) => Array.isArray(facts?.postgres) || Boolean(facts?.odoo?.instance?.dbName),
  run: (facts) => {
    const out = [];
    for (const pg of Array.isArray(facts.postgres) ? facts.postgres : []) {
      const dp = cleanPath(pg?.dataPath);
      if (dp) out.push({
        path: dp, dataType: 'database_directory', necessity: 'required', confidence: 'high',
        service: pg?.service ?? pg?.container ?? 'postgresql', module: '',
        source: 'postgres_configuration', recommendedAction: 'protect-plus-logical-dump',
        consistency: 'pg_dump_logical',
        evidence: [{ type: 'postgres_data_dir', service: pg?.service ?? '', container: pg?.container ?? '' }],
      });
      for (const db of Array.isArray(pg?.databases) ? pg.databases : []) {
        if (db?.name) out.push({
          path: `database:${db.name}`, dataType: 'database', necessity: db.required === false ? 'recommended' : 'required',
          confidence: 'high', service: pg?.service ?? pg?.container ?? 'postgresql', module: db.name,
          source: 'postgres_inventory', recommendedAction: 'logical-pg-dump',
          consistency: 'pg_dump_logical',
          evidence: [{ type: 'postgres_database', name: db.name, service: pg?.service ?? '' }],
        });
      }
    }
    return { status: 'success', candidates: out };
  },
};

export const sqliteAdapter = {
  ...adapterMeta('sqlite', ['active-db-files', 'consistency-requirements'], { inputProperties: { sqlite: { type: 'array' } } }),
  applicable: (facts) => Array.isArray(facts?.sqlite),
  run: (facts) => ({
    status: 'success',
    candidates: facts.sqlite.map((db) => {
      const p = cleanPath(typeof db === 'string' ? db : db?.path);
      if (!p) return null;
      const obj = typeof db === 'string' ? {} : db;
      return {
        path: p, dataType: 'sqlite_db',
        necessity: obj.necessity ?? 'required',
        confidence: 'high',
        service: obj.service ?? '', module: obj.module ?? '',
        source: 'sqlite_discovery', recommendedAction: 'sqlite-online-backup',
        consistency: 'sqlite_online_backup_api',
        coverage: COVERAGE_UNKNOWN,
        evidence: [{
          type: 'sqlite_database', active: obj.active !== false,
          wal: Boolean(obj.wal), shm: Boolean(obj.shm),
          method: 'sqlite_online_backup_api',
          detail: '直接复制活动 db/wal/shm 可能不一致；必须使用 SQLite Online Backup API 生成一致性快照',
        }],
      };
    }).filter(Boolean),
  }),
};
export const openrestyAdapter = {
  ...adapterMeta('openresty', ['active-configs', 'certs', 'static-roots'], { inputProperties: { openresty: { type: 'array' } } }),
  applicable: (facts) => Array.isArray(facts?.openresty),
  run: (facts) => {
    const out = [];
    const isBackup = (p) => /(\.bak(\.|$)|\.old$|\.orig$|\.swp$|~)$/i.test(p);
    for (const site of facts.openresty) {
      const add = (path, dataType, necessity) => {
        const p = cleanPath(typeof path === 'string' ? path : path?.path);
        if (!p || isBackup(p)) return;
        out.push({
          path: p, dataType, necessity, confidence: 'high',
          service: site?.service ?? 'openresty', module: site?.domain ?? '',
          source: 'openresty_active_config', recommendedAction: 'review-and-backup',
          evidence: [{ type: 'openresty_active', domain: site?.domain ?? '', field: dataType }],
        });
      };
      for (const c of site?.activeConfigs ?? []) add(c, 'config', 'required');
      for (const c of site?.certs ?? []) add(c, 'config', 'required');
      for (const s of site?.staticRoots ?? []) {
        if (isInstallTreePath(s)) continue;
        add(s, 'application', 'recommended');
      }
    }
    return { status: 'success', candidates: out };
  },
};

export const fileDependenciesAdapter = {
  ...adapterMeta('file-dependencies', ['source-code-references', 'external-dirs'], { inputProperties: { fileDeps: { type: 'array' } } }),
  applicable: (facts) => Array.isArray(facts?.fileDeps),
  run: (facts) => ({
    status: 'success',
    candidates: facts.fileDeps.map((d) => {
      const p = cleanPath(typeof d === 'string' ? d : d?.path);
      if (!p) return null;
      const obj = typeof d === 'string' ? {} : d;
      return {
        path: p, dataType: obj.dataType ?? 'directory',
        necessity: obj.necessity ?? 'required',
        confidence: obj.confidence ?? 'high',
        service: obj.service ?? '', module: obj.module ?? '',
        source: obj.source ?? 'code_reference',
        recommendedAction: obj.recommendedAction ?? 'review-and-backup',
        evidence: [{ type: 'file_dependency_reference', detail: obj.reason ?? obj.reference ?? '' }],
      };
    }).filter(Boolean),
  }),
};

export const configReferenceAdapter = {
  ...adapterMeta('config-reference', ['path-literals', 'env-config'], { inputProperties: { config: { type: 'object' } } }),
  applicable: (facts) => Array.isArray(facts?.config?.pathLiterals) || Array.isArray(facts?.configRefs),
  run: (facts) => {
    const refs = [...(Array.isArray(facts?.config?.pathLiterals) ? facts.config.pathLiterals : []), ...(Array.isArray(facts?.configRefs) ? facts.configRefs : [])];
    const seen = new Set();
    const out = [];
    for (const ref of refs) {
      const p = cleanPath(typeof ref === 'string' ? ref : ref?.value ?? ref?.path);
      if (!p || seen.has(p)) continue;
      seen.add(p);
      out.push({
        path: p, dataType: 'config', necessity: 'optional', confidence: 'low',
        service: '', module: '',
        source: 'config_reference',
        recommendedAction: 'manual-review-only',
        evidence: [{ type: 'config_path_literal', file: ref?.file ?? '', key: ref?.key ?? '' }],
      });
    }
    return { status: 'success', candidates: out, evidence: [{ type: 'low_confidence_config_refs', count: out.length }] };
  },
};

export const BUILTIN_ADAPTERS = Object.freeze([
  hostFsAdapter, dockerAdapter, dockerComposeAdapter, systemdAdapter, odooAdapter,
  postgresqlAdapter, sqliteAdapter, openrestyAdapter, fileDependenciesAdapter, configReferenceAdapter,
]);

export function getBuiltinAdapterMetadata() {
  return BUILTIN_ADAPTERS.map(({ id, version, capabilities, inputSchema, outputSchema, errorCodes }) => ({
    id, version, capabilities, inputSchema, outputSchema, errorCodes,
  }));
}
