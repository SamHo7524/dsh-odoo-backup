/**
 * v0.6.0 — 通用依赖发现数据模型（纯函数）。
 *
 * 核心原则：必要性、证据置信度、覆盖状态是三个独立维度，绝不互相推导。
 */
import { normalizePath } from './discovery/paths.js';

export const COVERAGE = Object.freeze({
  COVERED_FULL: 'covered_full',
  COVERED_PARTIAL: 'covered_partial',
  UNCOVERED: 'uncovered',
  DUPLICATE: 'duplicate',
  MISSING: 'missing',
  PERMISSION_DENIED: 'permission_denied',
  UNKNOWN: 'unknown',
  RISKY: 'risky',
});

export const COVERAGE_STATES = Object.freeze(Object.values(COVERAGE));
export const NECESSITY_LEVELS = Object.freeze(['required', 'recommended', 'optional', 'rebuildable', 'excluded']);
export const CONFIDENCE_LEVELS = Object.freeze(['high', 'medium', 'low', 'unknown']);
export const ADAPTER_STATES = Object.freeze(['success', 'partial', 'failed', 'not_applicable', 'permission_denied', 'unsupported']);
export const ORIGINS = Object.freeze(['auto', 'manual', 'manual_legacy']);
export const CHANNELS = Object.freeze(['extra_paths', 'sqlite_snapshots', 'secrets_bundle']);

/** 通用证据驱动通道分类：无主机/业务名硬编码。 */
export function channelForCandidate(candidate = {}) {
  if (candidate?.dataType === 'sqlite_db') return 'sqlite_snapshots';
  const reasons = Array.isArray(candidate?.riskReasons) ? candidate.riskReasons : [];
  if (reasons.includes('sensitive_file')) return 'secrets_bundle';
  return 'extra_paths';
}
export const DATA_TYPES = Object.freeze([
  'directory', 'file', 'database', 'database_config', 'database_directory',
  'filestore', 'addons', 'runtime_dependency', 'runtime_data', 'config',
  'sqlite_db', 'knowledge_base', 'application', 'logs', 'cache', 'unknown',
]);

export const POLICY_DEFAULTS = Object.freeze({
  autoFill: true,
  maxAutoExtras: 64,
  maxBytes: null,
  allowRebuildable: false,
  allowedDataTypes: null,
  requiredBlocking: true,
  recommendedWarn: true,
  optionalWarn: false,
  rebuildableWarn: false,
  includeLegacyManual: true,
});

export function normalizePolicy(policy = {}) {
  const p = policy && typeof policy === 'object' ? policy : {};
  const n = (v, d) => (Number.isInteger(v) && v >= 0 ? v : d);
  return {
    ...POLICY_DEFAULTS,
    ...p,
    autoFill: p.autoFill !== false,
    maxAutoExtras: n(p.maxAutoExtras, POLICY_DEFAULTS.maxAutoExtras),
    maxBytes: p.maxBytes === null || (Number.isInteger(p.maxBytes) && p.maxBytes > 0) ? (p.maxBytes ?? null) : null,
    allowRebuildable: p.allowRebuildable === true,
    allowedDataTypes: Array.isArray(p.allowedDataTypes) ? p.allowedDataTypes.slice() : null,
    requiredBlocking: p.requiredBlocking !== false,
    recommendedWarn: p.recommendedWarn !== false,
    optionalWarn: p.optionalWarn === true,
    rebuildableWarn: p.rebuildableWarn === true,
  };
}

export function normalizePathKey(value) {
  if (typeof value !== 'string') return '';
  const s = value.trim();
  if (!s || /[\0\r\n]/.test(s)) return '';
  return normalizePath(s);
}

/**
 * 静态安全审核。绝不把运行时/虚拟/缓存目录或明显敏感文件推荐为持久化备份路径。
 */
export function auditPathSafety(path, extra = {}) {
  const p = normalizePathKey(path);
  const reasons = [];
  if (!p || !p.startsWith('/')) reasons.push('not_absolute');
  if (p === '/') reasons.push('root_directory');
  if (p === '/proc' || p.startsWith('/proc/')) reasons.push('virtual_procfs');
  if (p === '/sys' || p.startsWith('/sys/')) reasons.push('virtual_sysfs');
  if (p === '/dev' || p.startsWith('/dev/')) reasons.push('device_filesystem');
  if (p === '/run' || p.startsWith('/run/')) reasons.push('volatile_runtime');
  if (p === '/tmp' || p.startsWith('/tmp/') || p === '/var/tmp' || p.startsWith('/var/tmp/')) reasons.push('temporary_directory');
  if (/(^|\/)(\.cache|cache|__pycache__|node_modules|\.npm|\.pnpm-store|logs?)(\/|$)/i.test(p)) reasons.push('regenerable_or_log_directory');
  if (/(^|\/)(\.env|id_rsa|id_ed25519|shadow|passwd|\.pem|\.key)$/i.test(p)) reasons.push('sensitive_file');
  if (extra.risk === 'high' || extra.risky === true) reasons.push(...(Array.isArray(extra.reasons) ? extra.reasons : ['marked_risky']));
  const unique = [...new Set(reasons)];
  const high = ['root_directory', 'virtual_procfs', 'virtual_sysfs', 'device_filesystem', 'volatile_runtime', 'sensitive_file', 'marked_risky'];
  const level = unique.length === 0 ? null : (unique.some((r) => high.includes(r)) ? 'high' : 'medium');
  return { safe: unique.length === 0, level, reasons: unique };
}

export function normalizeNecessity(value) {
  return NECESSITY_LEVELS.includes(value) ? value : 'optional';
}

export function normalizeConfidence(value) {
  return CONFIDENCE_LEVELS.includes(value) ? value : 'unknown';
}

function safeName(value) {
  return typeof value === 'string' ? value.trim().slice(0, 200) : '';
}

function boolOrNull(value) {
  return typeof value === 'boolean' ? value : null;
}

/**
 * 把适配器原始发现归一化为完整候选记录（缺失证据保留 null/unknown，不乐观填充）。
 */
export function normalizeCandidate(raw = {}, { now = new Date().toISOString(), scanId = '' } = {}) {
  const path = normalizePathKey(raw.path);
  // 逻辑数据库（database:<dbName>）不是文件系统路径，不走文件系统安全审核，也绝不能当作 extraPath。
  const logicalDatabase = raw.dataType === 'database' && /^database:[^/:]+$/.test(path);
  const safety = logicalDatabase
    ? { safe: true, level: null, reasons: [] }
    : auditPathSafety(path, { risky: raw.risky, risk: raw.risk, reasons: raw.riskReasons });
  const exists = boolOrNull(raw.exists);
  const readable = boolOrNull(raw.readable);
  const accessible = raw.accessible === undefined ? (readable === false ? false : boolOrNull(raw.accessible)) : boolOrNull(raw.accessible);
  const permissionDenied = raw.permissionDenied === true || raw.errorCode === 'EACCES' || raw.errorCode === 'EPERM' || accessible === false;
  const duplicateOf = safeName(raw.duplicateOf);
  const coverage = raw.coverage && COVERAGE_STATES.includes(raw.coverage)
    ? raw.coverage
    : (safety.safe ? COVERAGE.UNKNOWN : COVERAGE.RISKY);
  return {
    path,
    name: safeName(raw.name),
    service: safeName(raw.service ?? raw.serviceId),
    module: safeName(raw.module),
    source: safeName(raw.source ?? raw.discoverySource),
    discoverySource: safeName(raw.discoverySource ?? raw.source),
    adapterId: safeName(raw.adapterId),
    adapterVersion: safeName(raw.adapterVersion),
    dataType: DATA_TYPES.includes(raw.dataType) ? raw.dataType : 'unknown',
    necessity: normalizeNecessity(raw.necessity),
    confidence: normalizeConfidence(raw.confidence),
    exists,
    readable,
    accessible,
    permissionDenied,
    symlink: boolOrNull(raw.symlink),
    symlinkTarget: safeName(raw.symlinkTarget),
    realPath: normalizePathKey(raw.realPath ?? ''),
    mountpoint: normalizePathKey(raw.mountpoint ?? ''),
    physicalId: safeName(raw.physicalId),
    sizeBytes: Number.isInteger(raw.sizeBytes) && raw.sizeBytes >= 0 ? raw.sizeBytes : null,
    coverage,
    coverageEvidence: Array.isArray(raw.coverageEvidence) ? raw.coverageEvidence.slice() : [],
    duplicateOf: duplicateOf || null,
    risk: raw.risk ?? (safety.safe ? null : safety.level),
    riskReasons: safety.reasons,
    safe: safety.safe,
    channel: CHANNELS.includes(raw.channel)
      ? raw.channel
      : channelForCandidate({ dataType: DATA_TYPES.includes(raw.dataType) ? raw.dataType : 'unknown', riskReasons: safety.reasons }),
    recommendedAction: safeName(raw.recommendedAction),
    consistency: safeName(raw.consistency),
    origin: ORIGINS.includes(raw.origin) ? raw.origin : 'auto',
    lockedFields: Array.isArray(raw.lockedFields) ? [...new Set(raw.lockedFields)] : [],
    tombstone: raw.tombstone === true,
    excluded: raw.excluded === true,
    exclusionReason: safeName(raw.exclusionReason),
    pendingReason: safeName(raw.pendingReason),
    evidence: Array.isArray(raw.evidence) ? raw.evidence.slice() : [],
    scannedAt: raw.scannedAt ?? now,
    firstSeenAt: raw.firstSeenAt ?? now,
    lastSeenAt: raw.lastSeenAt ?? now,
    scanId: raw.scanId ?? scanId,
  };
}

/**
 * 覆盖状态判定。无法证明完整覆盖时只能返回 partial/unknown，扫描失败绝不返回 covered。
 */
export function coverageOf({
  exists = null,
  readable = null,
  accessible = null,
  risky = false,
  covered = null,
  duplicateOf = null,
  scanComplete = true,
} = {}) {
  if (risky) return COVERAGE.RISKY;
  if (scanComplete === false) return COVERAGE.UNKNOWN;
  if (exists === false) return COVERAGE.MISSING;
  if (accessible === false || readable === false) return COVERAGE.PERMISSION_DENIED;
  if (duplicateOf) return COVERAGE.DUPLICATE;
  if (covered === 'full') return COVERAGE.COVERED_FULL;
  if (covered === 'partial') return COVERAGE.COVERED_PARTIAL;
  if (covered === 'covered') return COVERAGE.COVERED_FULL;
  return COVERAGE.UNCOVERED;
}

/**
 * 物理重复检测：有 dev/ino 或 realpath+mountpoint 证据才判定重复，不凭同名或字符串前缀。
 */
export function physicalKeyOf(candidate) {
  if (!candidate || typeof candidate !== 'object') return '';
  if (candidate.physicalId) return `phys:${candidate.physicalId}`;
  if (candidate.realPath) return `real:${candidate.realPath}`;
  return '';
}

export function markPhysicalDuplicates(candidates = []) {
  const list = Array.isArray(candidates)
    ? candidates.map((c) => ({ ...c, duplicateOf: c?.duplicateOf ?? null }))
    : [];
  const groups = new Map();
  for (const c of list) {
    const key = physicalKeyOf(c);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    // 选择最短路径（稳定排序）为主；其他标记 duplicate。
    group.sort((a, b) => String(a.path).length - String(b.path).length || String(a.path).localeCompare(String(b.path)));
    const primary = group[0];
    for (let i = 1; i < group.length; i += 1) {
      group[i].duplicateOf = primary.path;
      group[i].coverage = COVERAGE.DUPLICATE;
      group[i].coverageEvidence = [...(group[i].coverageEvidence ?? []), { type: 'physical_duplicate', primary: primary.path, key: physicalKeyOf(group[i]) }];
    }
  }
  return list;
}

export function coverageSummary(candidates = []) {
  const counts = Object.fromEntries(COVERAGE_STATES.map((s) => [s, 0]));
  for (const c of Array.isArray(candidates) ? candidates : []) {
    const s = COVERAGE_STATES.includes(c?.coverage) ? c.coverage : COVERAGE.UNKNOWN;
    counts[s] += 1;
  }
  return counts;
}
