/**
 * v0.6.0 — 依赖发现治理（纯函数，不触网络/不直接写生产）。
 *
 * 职责：
 *  - mergeDiscoveryScan：把扫描结果合并进服务器级候选记录，保留人工治理；
 *  - planAutoFill / applyGovernance：依据服务器级策略生成 extraPaths 差异方案；
 *  - recordHumanAction：add/edit/delete/exclude/unexclude/restore-auto，锁定人工字段；
 *  - analyzeCoverage：主备份核心 + 已配置 extraPaths + 扫描证据的覆盖判定；
 *  - compareExtraPaths：配置写入前 diff，供 UI 预览与事务化提交。
 */
import {
  COVERAGE, COVERAGE_STATES, DATA_TYPES, ORIGINS, POLICY_DEFAULTS,
  normalizePolicy, normalizeCandidate, normalizePathKey, normalizeNecessity,
  normalizeConfidence, auditPathSafety, markPhysicalDuplicates, coverageSummary,
  physicalKeyOf,
} from './discovery-model.js';
import { validateExtraName, validateExtraPath } from './extra-paths.js';

export const DISCOVERY_STATE_VERSION = '1.0';

const CONF_RANK = { high: 4, medium: 3, low: 2, unknown: 1 };
const NEC_RANK = { required: 5, recommended: 4, optional: 3, rebuildable: 2, excluded: 1 };
const COV_RANK = {
  risky: 8, covered_full: 7, covered_partial: 6, duplicate: 5,
  permission_denied: 4, missing: 3, uncovered: 2, unknown: 1,
};

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function evidenceKey(e) {
  try { return JSON.stringify(e); } catch { return String(e); }
}

function mergeEvidence(a, b) {
  const out = [];
  const seen = new Set();
  for (const item of [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]) {
    const k = evidenceKey(item);
    if (!seen.has(k)) { seen.add(k); out.push(item); }
  }
  return out;
}

function chooseBool(...values) {
  const known = values.filter((v) => typeof v === 'boolean');
  if (known.length === 0) return null;
  return known.includes(false) ? false : true;
}

function firstNonEmpty(...values) {
  return values.find((v) => typeof v === 'string' && v.length > 0) ?? '';
}

function combineSamePath(a, b) {
  const primary = (CONF_RANK[b.confidence] ?? 0) > (CONF_RANK[a.confidence] ?? 0)
    || ((CONF_RANK[b.confidence] ?? 0) === (CONF_RANK[a.confidence] ?? 0)
      && (NEC_RANK[b.necessity] ?? 0) > (NEC_RANK[a.necessity] ?? 0))
    ? b : a;
  const secondary = primary === a ? b : a;
  const covA = COV_RANK[a.coverage] ?? 0;
  const covB = COV_RANK[b.coverage] ?? 0;
  const coverage = covB > covA ? b.coverage : a.coverage;
  const covSource = covB > covA ? b : a;
  const merged = {
    ...primary,
    service: firstNonEmpty(primary.service, secondary.service),
    module: firstNonEmpty(primary.module, secondary.module),
    name: firstNonEmpty(primary.name, secondary.name),
    evidence: mergeEvidence(a.evidence, b.evidence),
    coverage,
    coverageEvidence: mergeEvidence(a.coverageEvidence, b.coverageEvidence),
    duplicateOf: primary.duplicateOf ?? secondary.duplicateOf ?? null,
    safe: a.safe !== false && b.safe !== false,
    risk: (COV_RANK[a.coverage] ?? 0) >= (COV_RANK[b.coverage] ?? 0) ? (a.risk ?? b.risk ?? null) : (b.risk ?? a.risk ?? null),
    riskReasons: [...new Set([...(a.riskReasons ?? []), ...(b.riskReasons ?? [])])],
    exists: chooseBool(a.exists, b.exists),
    readable: chooseBool(a.readable, b.readable),
    accessible: chooseBool(a.accessible, b.accessible),
    permissionDenied: a.permissionDenied === true || b.permissionDenied === true,
    symlink: a.symlink ?? b.symlink ?? null,
    symlinkTarget: firstNonEmpty(a.symlinkTarget, b.symlinkTarget),
    realPath: firstNonEmpty(a.realPath, b.realPath),
    mountpoint: firstNonEmpty(a.mountpoint, b.mountpoint),
    physicalId: firstNonEmpty(a.physicalId, b.physicalId),
    sizeBytes: Number.isInteger(a.sizeBytes) && Number.isInteger(b.sizeBytes)
      ? Math.max(a.sizeBytes, b.sizeBytes)
      : (a.sizeBytes ?? b.sizeBytes ?? null),
  };
  if (covSource.coverage === coverage && covSource.coverageEvidence?.length) {
    merged.coverageEvidence = mergeEvidence(covSource.coverageEvidence, merged.coverageEvidence);
  }
  return merged;
}

/** 同一路径可能被多个适配器/来源发现：合并证据，避免重复候选。 */
export function dedupeCandidates(candidates = [], { now, scanId } = {}) {
  const map = new Map();
  for (const raw of Array.isArray(candidates) ? candidates : []) {
    const c = normalizeCandidate(raw, { now, scanId });
    if (!c.path) continue;
    const existing = map.get(c.path);
    map.set(c.path, existing ? combineSamePath(existing, c) : c);
  }
  return [...map.values()];
}

function validLegacyExtras(raw) {
  const out = [];
  const warnings = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!item || typeof item !== 'object') { warnings.push('legacy_extra_invalid_item'); continue; }
    const n = validateExtraName(item.name);
    const p = validateExtraPath(item.path);
    if (!n.ok || !p.ok) {
      warnings.push(`legacy_extra_invalid:${item.name ?? ''}:${item.path ?? ''}`);
      continue;
    }
    out.push({ name: n.name, path: p.path, exclude: Array.isArray(item.exclude) ? item.exclude.slice() : undefined, maxBytes: item.maxBytes });
  }
  return { extras: out, warnings };
}

function candidateFromLegacy(extra, now, scanId) {
  return normalizeCandidate({
    path: extra.path, name: extra.name, dataType: 'directory', necessity: 'required',
    confidence: 'high', source: 'legacy_extra_path', origin: 'manual_legacy',
    lockedFields: ['name', 'path'], coverage: COVERAGE.UNKNOWN,
    exists: null, readable: null, accessible: null, sizeBytes: null,
    recommendedAction: 'keep',
    evidence: [{ type: 'legacy_extra_path', name: extra.name, path: extra.path }],
  }, { now, scanId });
}

const FACT_FIELDS = [
  'exists', 'readable', 'accessible', 'permissionDenied', 'errorCode',
  'symlink', 'symlinkTarget', 'realPath', 'mountpoint', 'physicalId',
  'sizeBytes', 'coverage', 'coverageEvidence', 'duplicateOf', 'risk', 'riskReasons',
  'safe', 'recommendedAction', 'consistency', 'evidence', 'scannedAt', 'lastSeenAt', 'scanId',
];
const DESCRIPTIVE_FIELDS = ['service', 'module', 'dataType', 'necessity', 'confidence', 'source', 'discoverySource', 'adapterId', 'adapterVersion'];

function applyIncoming(existing, incoming) {
  const locked = new Set(Array.isArray(existing.lockedFields) ? existing.lockedFields : []);
  const merged = { ...existing };
  for (const f of [...FACT_FIELDS, ...DESCRIPTIVE_FIELDS]) {
    if (locked.has(f)) continue;
    if (incoming[f] === undefined) continue;
    if (f === 'evidence' || f === 'coverageEvidence') {
      merged[f] = mergeEvidence(existing[f], incoming[f]);
    } else if ((f === 'service' || f === 'module' || f === 'source' || f === 'discoverySource' || f === 'adapterId' || f === 'adapterVersion') && !incoming[f] && existing[f]) {
      continue;
    } else {
      merged[f] = incoming[f];
    }
  }
  merged.firstSeenAt = existing.firstSeenAt ?? incoming.firstSeenAt;
  merged.origin = existing.origin;
  merged.lockedFields = existing.lockedFields ? existing.lockedFields.slice() : [];
  merged.tombstone = existing.tombstone === true;
  merged.excluded = existing.excluded === true;
  merged.exclusionReason = existing.exclusionReason ?? '';
  if (!locked.has('name') && incoming.name) merged.name = incoming.name;
  return merged;
}

/**
 * 合并扫描结果。previous 可为空或上一版治理状态；不修改入参。
 */
export function mergeDiscoveryScan(previous = null, scan = {}, {
  serverId = '', legacyExtraPaths = [], now = new Date().toISOString(), neverDelete = true,
} = {}) {
  const prev = previous && typeof previous === 'object' ? clone(previous) : {};
  const prevCandidates = Array.isArray(prev.candidates) ? prev.candidates : (Array.isArray(previous) ? clone(previous) : []);
  const complete = scan?.complete === true;
  const scanId = typeof scan?.scanId === 'string' && scan.scanId ? scan.scanId : `scan-${now}`;
  const incoming = dedupeCandidates(scan?.candidates ?? [], { now, scanId });
  const incomingMap = new Map(incoming.map((c) => [c.path, c]));
  const previousMap = new Map(prevCandidates.filter((c) => c?.path).map((c) => [c.path, c]));
  const legacy = validLegacyExtras(legacyExtraPaths);
  const next = [];

  for (const old of previousMap.values()) {
    const found = incomingMap.get(old.path);
    if (found) {
      if (complete) next.push({ ...applyIncoming(old, found), scannedAt: now, lastSeenAt: now, scanId });
      else next.push(old);
    } else if (!complete) {
      // 不完整扫描：保留上一次完整状态，缺失证据不降级、不删除。
      next.push(old);
    } else if (old.origin === 'auto') {
      next.push({
        ...old,
        coverage: COVERAGE.UNKNOWN,
        coverageEvidence: [],
        pendingReason: 'not_seen_in_latest_complete_scan',
        duplicateOf: old.duplicateOf ?? null,
      });
    } else {
      next.push(old);
    }
  }

  const nextMap = new Map(next.map((c) => [c.path, c]));
  for (const c of incoming) {
    if (previousMap.has(c.path)) continue;
    let fresh = { ...c, scannedAt: now, lastSeenAt: now, scanId };
    if (!complete) {
      fresh = {
        ...c, coverage: COVERAGE.UNKNOWN, coverageEvidence: [],
        pendingReason: c.pendingReason || 'incomplete_scan',
      };
    }
    next.push(fresh);
    nextMap.set(fresh.path, fresh);
  }

  for (const extra of legacy.extras) {
    const existing = nextMap.get(extra.path);
    if (!existing) {
      const legacyCandidate = candidateFromLegacy(extra, now, scanId);
      next.push(legacyCandidate);
      nextMap.set(legacyCandidate.path, legacyCandidate);
    } else if (existing.origin === 'auto') {
      const locked = new Set([...(existing.lockedFields ?? []), 'name', 'path']);
      const upgraded = {
        ...existing,
        name: extra.name,
        origin: 'manual_legacy',
        lockedFields: [...locked],
        evidence: mergeEvidence(existing.evidence, [{ type: 'legacy_extra_path', name: extra.name, path: extra.path }]),
      };
      nextMap.set(upgraded.path, upgraded);
      const idx = next.findIndex((c) => c.path === upgraded.path);
      if (idx >= 0) next[idx] = upgraded;
    } else if (!existing.name) {
      existing.name = extra.name;
    }
  }

  const dedupedPhysical = markPhysicalDuplicates(next);
  const lastAttempt = {
    scanId, scannedAt: now, status: complete ? 'complete' : 'partial', complete,
    errorCount: Array.isArray(scan?.errors) ? scan.errors.length : 0,
    adapterStatuses: (Array.isArray(scan?.adapters) ? scan.adapters : []).map((a) => ({
      adapterId: a.adapterId, status: a.status, errorCount: (a.errors ?? []).length,
    })),
  };
  const lastCompleteScan = complete
    ? {
      scanId, scannedAt: now, complete: true,
      adapterCount: Array.isArray(scan?.adapters) ? scan.adapters.length : 0,
      errorCount: Array.isArray(scan?.errors) ? scan.errors.length : 0,
    }
    : (prev.lastCompleteScan ?? null);

  return {
    schemaVersion: DISCOVERY_STATE_VERSION,
    serverId: serverId || prev.serverId || '',
    policy: normalizePolicy(prev.policy),
    scanId,
    scannedAt: now,
    complete,
    status: complete ? 'complete' : 'partial',
    candidates: dedupedPhysical,
    adapters: Array.isArray(scan?.adapters) ? clone(scan.adapters) : [],
    errors: Array.isArray(scan?.errors) ? clone(scan.errors) : [],
    evidence: Array.isArray(scan?.evidence) ? clone(scan.evidence) : [],
    lastAttempt,
    lastCompleteScan,
    legacyWarnings: legacy.warnings,
    legacyExtraPaths: legacy.extras.map((e) => ({ name: e.name, path: e.path })),
    updatedAt: now,
  };
}

function validateGeneratedName(name, taken) {
  let candidate = name;
  let n = 2;
  while (!validateExtraName(candidate).ok || taken.has(candidate.toLowerCase())) {
    const suffix = `-${n}`;
    const base = String(name).slice(0, Math.max(1, 32 - suffix.length)).replace(/[-_]+$/g, '');
    candidate = `${base}${suffix}`;
    n += 1;
    if (n > 1000) break;
  }
  return candidate;
}

export function suggestNameForPath(path, taken = new Set()) {
  const base = String(path ?? '').split('/').filter(Boolean).pop() || 'data';
  let raw = base.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+|[-_]+$/g, '').slice(0, 32);
  if (!raw || !/^[a-z0-9]/.test(raw)) raw = `path-${raw || 'data'}`.slice(0, 32);
  return validateGeneratedName(raw, taken);
}

function extraEntryKey(extra) {
  return normalizePathKey(extra?.path);
}

function findCurrentByPath(currentExtras = []) {
  const map = new Map();
  for (const e of Array.isArray(currentExtras) ? currentExtras : []) {
    const p = extraEntryKey(e);
    if (p) map.set(p, e);
  }
  return map;
}

function makeExtraEntry(candidate, name, currentEntry) {
  const entry = { name, path: candidate.path };
  if (currentEntry && Array.isArray(currentEntry.exclude)) entry.exclude = currentEntry.exclude.slice();
  if (currentEntry && Number.isInteger(currentEntry.maxBytes) && currentEntry.maxBytes > 0) entry.maxBytes = currentEntry.maxBytes;
  return entry;
}

function canonicalExtra(e) {
  return {
    name: e?.name ?? '', path: e?.path ?? '',
    exclude: Array.isArray(e?.exclude) ? e.exclude.slice() : [],
    maxBytes: Number.isInteger(e?.maxBytes) && e.maxBytes > 0 ? e.maxBytes : null,
  };
}

/** extraPaths 配置差异（名称/路径/选项变化都进入 diff）。 */
export function compareExtraPaths(before = [], after = []) {
  const b = Array.isArray(before) ? before.map(canonicalExtra) : [];
  const a = Array.isArray(after) ? after.map(canonicalExtra) : [];
  const bByPath = new Map(b.map((e) => [e.path, e]));
  const aByPath = new Map(a.map((e) => [e.path, e]));
  const added = a.filter((e) => !bByPath.has(e.path));
  const removed = b.filter((e) => !aByPath.has(e.path));
  const changed = [];
  for (const e of a) {
    const old = bByPath.get(e.path);
    if (!old) continue;
    const fields = [];
    if (old.name !== e.name) fields.push('name');
    if (old.maxBytes !== e.maxBytes) fields.push('maxBytes');
    if (JSON.stringify(old.exclude) !== JSON.stringify(e.exclude)) fields.push('exclude');
    if (fields.length) changed.push({ path: e.path, fields, from: old, to: e });
  }
  return {
    added, removed, changed, hasChanges: added.length > 0 || removed.length > 0 || changed.length > 0,
    unchangedCount: a.length - added.length - changed.length,
    beforeCount: b.length, afterCount: a.length,
  };
}

function isPathEntryCandidate(c) {
  return c && typeof c.path === 'string' && c.path.startsWith('/') && c.dataType !== 'database';
}

/**
 * 计算自动填充方案（不写配置/不改 state）。保留人工项与当前配置中未受治理的旧额外项。
 */
export function planAutoFill(state = {}, { policy = null, currentExtraPaths = [], now = new Date().toISOString() } = {}) {
  const p = normalizePolicy(policy ?? state?.policy ?? {});
  const candidates = Array.isArray(state?.candidates) ? state.candidates : [];
  const currentMap = findCurrentByPath(currentExtraPaths);
  const current = Array.isArray(currentExtraPaths) ? currentExtraPaths : [];

  const selected = new Map(); // path -> {candidate, name, originKind}
  const pending = [];
  const covered = [];
  const excluded = [];
  const takenNames = new Set();

  // 人工/旧配置项优先，绝不静默删除
  const manualCandidates = candidates.filter((c) => c.origin === 'manual' || c.origin === 'manual_legacy');
  for (const c of manualCandidates) {
    if (c.tombstone || c.excluded) {
      excluded.push({ path: c.path, name: c.name, reason: c.exclusionReason || 'excluded' });
      continue;
    }
    if (!isPathEntryCandidate(c)) {
      excluded.push({ path: c.path, name: c.name, reason: 'not_file_path' });
      continue;
    }
    const existing = currentMap.get(c.path);
    let name = c.name || existing?.name || suggestNameForPath(c.path, takenNames);
    if (!validateExtraName(name).ok) name = suggestNameForPath(c.path, takenNames);
    if (takenNames.has(name.toLowerCase())) name = validateGeneratedName(name, takenNames);
    takenNames.add(name.toLowerCase());
    selected.set(c.path, { candidate: c, name, originKind: c.origin });
  }

  // 当前配置里存在、但治理状态完全未知的项：视为旧人工项保留（防止覆盖以前维护的内容）
  for (const e of current) {
    const path = extraEntryKey(e);
    if (!path || selected.has(path)) continue;
    const known = candidates.find((c) => c.path === path);
    if (known) continue;
    const nameCheck = validateExtraName(e.name);
    if (!nameCheck.ok) continue;
    const pCheck = validateExtraPath(path);
    if (!pCheck.ok) continue;
    const candidate = candidateFromLegacy({ name: nameCheck.name, path: pCheck.path }, now, state.scanId ?? '');
    if (takenNames.has(nameCheck.name.toLowerCase())) continue;
    takenNames.add(nameCheck.name.toLowerCase());
    selected.set(path, { candidate, name: nameCheck.name, originKind: 'manual_legacy' });
  }

  let autoCount = 0;
  const autoCandidates = candidates
    .filter((c) => c.origin === 'auto')
    .slice()
    .sort((a, b) => String(a.path).localeCompare(String(b.path)));

  for (const c of autoCandidates) {
    if (c.tombstone || c.excluded) {
      excluded.push({ path: c.path, name: c.name, reason: c.exclusionReason || 'excluded' });
      continue;
    }
    if (!isPathEntryCandidate(c)) {
      // 逻辑数据库不是 extraPath，由主备份的数据库 dump 覆盖
      if (c.dataType === 'database') covered.push({ path: c.path, reason: 'main_database_dump' });
      else pending.push({ path: c.path, name: c.name, reason: 'not_file_path' });
      continue;
    }
    const safety = auditPathSafety(c.path, { risky: c.risk, risk: c.risk === 'high' ? 'high' : undefined, reasons: c.riskReasons });
    if (c.safe === false || !safety.safe || c.coverage === COVERAGE.RISKY) {
      pending.push({ path: c.path, name: c.name, reason: 'unsafe_or_risky_path', risk: c.risk ?? safety.level });
      continue;
    }
    if (!validateExtraPath(c.path).ok) {
      pending.push({ path: c.path, name: c.name, reason: 'invalid_extra_path' });
      continue;
    }
    if (c.coverage === COVERAGE.COVERED_FULL) {
      covered.push({ path: c.path, reason: 'already_covered_full' });
      continue;
    }
    if (c.coverage === COVERAGE.DUPLICATE) {
      pending.push({ path: c.path, name: c.name, reason: 'duplicate_path', duplicateOf: c.duplicateOf ?? '' });
      continue;
    }
    if (c.coverage === COVERAGE.COVERED_PARTIAL) {
      pending.push({ path: c.path, name: c.name, reason: 'needs_review_partial_coverage' });
      continue;
    }
    if (c.coverage === COVERAGE.MISSING) {
      pending.push({ path: c.path, name: c.name, reason: 'path_missing' });
      continue;
    }
    if (c.coverage === COVERAGE.PERMISSION_DENIED) {
      pending.push({ path: c.path, name: c.name, reason: 'permission_denied' });
      continue;
    }
    if (c.coverage === COVERAGE.UNKNOWN) {
      pending.push({ path: c.path, name: c.name, reason: 'coverage_unknown_needs_verification' });
      continue;
    }
    if (c.exists === false) {
      pending.push({ path: c.path, name: c.name, reason: 'path_missing' });
      continue;
    }
    // 活动 SQLite 数据库必须由在线备份 API 生成一致性快照，不能把 db/wal/shm 当普通 extraPath 直接打包。
    if (c.dataType === 'sqlite_db') {
      pending.push({ path: c.path, name: c.name, reason: 'sqlite_online_backup_required' });
      continue;
    }
    if (c.accessible === false || c.readable === false || c.permissionDenied) {
      pending.push({ path: c.path, name: c.name, reason: 'permission_denied' });
      continue;
    }
    if (!['required', 'recommended', 'optional', 'rebuildable'].includes(c.necessity)) {
      pending.push({ path: c.path, name: c.name, reason: 'excluded_necessity' });
      continue;
    }
    if (c.necessity === 'rebuildable' && !p.allowRebuildable) {
      pending.push({ path: c.path, name: c.name, reason: 'rebuildable_not_allowed' });
      continue;
    }
    if (c.necessity === 'optional' && p.autoFillOptional !== true) {
      pending.push({ path: c.path, name: c.name, reason: 'optional_not_auto_filled' });
      continue;
    }
    if (c.necessity === 'required' && p.requiredAutoFill === false) {
      pending.push({ path: c.path, name: c.name, reason: 'required_auto_fill_disabled' });
      continue;
    }
    if (!['high', 'medium'].includes(c.confidence)) {
      pending.push({ path: c.path, name: c.name, reason: 'low_confidence_needs_review' });
      continue;
    }
    if (Array.isArray(p.allowedDataTypes) && p.allowedDataTypes.length > 0 && !p.allowedDataTypes.includes(c.dataType)) {
      pending.push({ path: c.path, name: c.name, reason: 'data_type_not_allowed' });
      continue;
    }
    if (p.maxBytes !== null) {
      if (!Number.isInteger(c.sizeBytes)) {
        pending.push({ path: c.path, name: c.name, reason: 'size_unknown' });
        continue;
      }
      if (c.sizeBytes > p.maxBytes) {
        pending.push({ path: c.path, name: c.name, reason: 'exceeds_max_bytes', sizeBytes: c.sizeBytes });
        continue;
      }
    }
    if (!p.autoFill) {
      pending.push({ path: c.path, name: c.name, reason: 'auto_fill_disabled' });
      continue;
    }
    if (autoCount >= p.maxAutoExtras) {
      pending.push({ path: c.path, name: c.name, reason: 'auto_limit_reached', limit: p.maxAutoExtras });
      continue;
    }
    let name = c.name;
    if (!validateExtraName(name).ok || takenNames.has(name.toLowerCase())) {
      name = suggestNameForPath(c.path, takenNames);
    }
    takenNames.add(name.toLowerCase());
    selected.set(c.path, { candidate: c, name, originKind: 'auto' });
    autoCount += 1;
  }

  // 输出顺序：当前配置中仍保留的条目按原顺序 → 其余人工项按路径 → 自动项按路径
  const ordered = [];
  const emitted = new Set();
  const pushSelected = (path) => {
    if (emitted.has(path)) return;
    const s = selected.get(path);
    if (!s) return;
    emitted.add(path);
    ordered.push(makeExtraEntry(s.candidate, s.name, currentMap.get(path)));
  };
  for (const e of current) pushSelected(extraEntryKey(e));
  for (const path of [...selected.keys()].sort()) {
    if (selected.get(path).originKind !== 'auto') pushSelected(path);
  }
  for (const path of [...selected.keys()].sort()) {
    if (selected.get(path).originKind === 'auto') pushSelected(path);
  }

  // 自检：生成的 extras 必须全部通过既有名称/路径校验
  const names = new Set();
  const paths = new Set();
  const validationErrors = [];
  for (const e of ordered) {
    const n = validateExtraName(e.name);
    const pa = validateExtraPath(e.path);
    if (!n.ok) validationErrors.push(n.reason);
    if (!pa.ok) validationErrors.push(pa.reason);
    if (names.has(e.name.toLowerCase())) validationErrors.push(`duplicate extra name: ${e.name}`);
    if (paths.has(e.path)) validationErrors.push(`duplicate extra path: ${e.path}`);
    names.add(e.name.toLowerCase());
    paths.add(e.path);
  }

  const maxConfigured = Math.max(p.maxAutoExtras, 0);
  const diff = compareExtraPaths(current, ordered);
  return {
    ok: validationErrors.length === 0,
    errors: validationErrors,
    policy: p,
    generatedAt: now,
    extras: ordered,
    selected: ordered.map((e) => ({
      name: e.name, path: e.path,
      origin: selected.get(e.path)?.originKind ?? 'manual_legacy',
    })),
    autoSelectedPaths: ordered
      .filter((e) => selected.get(e.path)?.originKind === 'auto')
      .map((e) => e.path),
    manualPaths: ordered
      .filter((e) => selected.get(e.path)?.originKind !== 'auto')
      .map((e) => e.path),
    pending,
    covered,
    excluded,
    diff,
    capacity: { autoCount, maxAutoExtras: p.maxAutoExtras, remaining: Math.max(0, p.maxAutoExtras - autoCount) },
    autoFill: p.autoFill,
    maxAutoExtras: maxConfigured,
  };
}

function auditEntry(now, action, path, before, after, extra = {}) {
  return {
    at: now, action, path: path ?? '',
    before: before ? {
      name: before.name, origin: before.origin, tombstone: before.tombstone === true,
      excluded: before.excluded === true, lockedFields: before.lockedFields ?? [],
      necessity: before.necessity, dataType: before.dataType,
    } : null,
    after: after ? {
      name: after.name, origin: after.origin, tombstone: after.tombstone === true,
      excluded: after.excluded === true, lockedFields: after.lockedFields ?? [],
      necessity: after.necessity, dataType: after.dataType,
    } : null,
    ...extra,
  };
}

function normalizeState(state = {}) {
  const s = clone(state) ?? {};
  s.candidates = Array.isArray(s.candidates) ? s.candidates : [];
  s.policy = normalizePolicy(s.policy);
  s.schemaVersion = s.schemaVersion ?? DISCOVERY_STATE_VERSION;
  return s;
}

export const HUMAN_ACTIONS = Object.freeze(['add', 'edit', 'delete', 'remove', 'exclude', 'unexclude', 'restore-auto']);

/**
 * 记录一次人工治理动作；返回新 state + 审计条目（不修改入参）。
 */
export function recordHumanAction(state = {}, action, payload = {}, { now = new Date().toISOString(), actor = 'human' } = {}) {
  const s = normalizeState(state);
  const a = String(action ?? '');
  const path = normalizePathKey(payload?.path);
  if (!HUMAN_ACTIONS.includes(a)) return { ok: false, code: 'E_UNKNOWN_ACTION', reason: `未知治理动作：${action}` };
  if (a === 'add') {
    const pCheck = validateExtraPath(payload?.path);
    if (!pCheck.ok) return { ok: false, code: 'E_INVALID_PATH', reason: pCheck.reason };
    const safety = auditPathSafety(pCheck.path);
    if (!safety.safe) return { ok: false, code: 'E_UNSAFE_PATH', reason: `路径不安全，禁止加入备份：${safety.reasons.join(', ')}` };
    let name = typeof payload?.name === 'string' && payload.name.trim() ? payload.name.trim() : suggestNameForPath(pCheck.path, new Set(s.candidates.map((c) => c.name.toLowerCase())));
    const nCheck = validateExtraName(name);
    if (!nCheck.ok) return { ok: false, code: 'E_INVALID_NAME', reason: nCheck.reason };
    name = nCheck.name;
    const existingIdx = s.candidates.findIndex((c) => c.path === pCheck.path);
    const nameTaken = s.candidates.some((c, i) => i !== existingIdx && c.name?.toLowerCase() === name.toLowerCase() && !c.tombstone && !c.excluded);
    if (nameTaken) return { ok: false, code: 'E_DUPLICATE_NAME', reason: `额外路径名称已存在：${name}` };
    const nowCandidate = existingIdx >= 0 ? s.candidates[existingIdx] : null;
    const normalizeFields = (raw) => normalizeCandidate(raw, { now, scanId: s.scanId ?? '' });
    if (nowCandidate && !nowCandidate.tombstone && !nowCandidate.excluded && nowCandidate.origin === 'manual') {
      return { ok: false, code: 'E_PATH_EXISTS', reason: `路径已在治理记录中：${pCheck.path}` };
    }
    const locked = ['name', 'path', ...(Array.isArray(payload?.lockedFields) ? payload.lockedFields : [])];
    const fields = {
      path: pCheck.path, name, origin: 'manual', lockedFields: [...new Set(locked)],
      dataType: typeof payload?.dataType === 'string' ? payload.dataType : (nowCandidate?.dataType ?? 'directory'),
      necessity: normalizeNecessity(payload?.necessity ?? (nowCandidate?.necessity ?? 'required')),
      confidence: 'high', source: 'human_action',
      service: typeof payload?.service === 'string' ? payload.service : (nowCandidate?.service ?? ''),
      module: typeof payload?.module === 'string' ? payload.module : (nowCandidate?.module ?? ''),
      tombstone: false, excluded: false, exclusionReason: '', pendingReason: '',
      exists: typeof payload?.exists === 'boolean' ? payload.exists : (nowCandidate?.exists ?? null),
      readable: typeof payload?.readable === 'boolean' ? payload.readable : (nowCandidate?.readable ?? null),
      accessible: typeof payload?.accessible === 'boolean' ? payload.accessible : (nowCandidate?.accessible ?? null),
      evidence: mergeEvidence(nowCandidate?.evidence, [{ type: 'human_action', action: 'add', at: now }]),
      firstSeenAt: nowCandidate?.firstSeenAt ?? now, lastSeenAt: now, scannedAt: now,
      coverage: COVERAGE.UNKNOWN, coverageEvidence: [],
    };
    const next = normalizeFields({ ...(nowCandidate ?? {}), ...fields });
    if (existingIdx >= 0) s.candidates[existingIdx] = next;
    else s.candidates.push(next);
    s.updatedAt = now;
    return { ok: true, action: 'add', state: s, candidate: clone(next), audit: auditEntry(now, 'add', pCheck.path, nowCandidate, next, { actor }) };
  }

  if (!path) return { ok: false, code: 'E_INVALID_PATH', reason: '必须提供路径' };
  const idx = s.candidates.findIndex((c) => c.path === path);
  if (idx < 0) return { ok: false, code: 'E_NOT_FOUND', reason: `未找到候选路径：${path}` };
  const before = s.candidates[idx];

  if (a === 'edit') {
    let newPath = before.path;
    if (payload?.newPath !== undefined || payload?.targetPath !== undefined) {
      const pCheck = validateExtraPath(payload.newPath ?? payload.targetPath);
      if (!pCheck.ok) return { ok: false, code: 'E_INVALID_PATH', reason: pCheck.reason };
      const safety = auditPathSafety(pCheck.path);
      if (!safety.safe) return { ok: false, code: 'E_UNSAFE_PATH', reason: `路径不安全：${safety.reasons.join(', ')}` };
      newPath = pCheck.path;
      if (newPath !== before.path && s.candidates.some((c, i) => i !== idx && c.path === newPath)) {
        return { ok: false, code: 'E_DUPLICATE_PATH', reason: `目标路径已存在：${newPath}` };
      }
    }
    const locked = new Set([...(before.lockedFields ?? []), 'name', 'path']);
    const next = { ...before, origin: before.origin === 'manual_legacy' ? 'manual' : 'manual' };
    let name = before.name;
    if (payload?.name !== undefined) {
      const n = validateExtraName(payload.name);
      if (!n.ok) return { ok: false, code: 'E_INVALID_NAME', reason: n.reason };
      name = n.name;
      if (s.candidates.some((c, i) => i !== idx && c.name?.toLowerCase() === name.toLowerCase() && !c.tombstone && !c.excluded)) {
        return { ok: false, code: 'E_DUPLICATE_NAME', reason: `额外路径名称已存在：${name}` };
      }
      locked.add('name');
      next.name = name;
    }
    const fields = ['dataType', 'necessity', 'service', 'module', 'confidence', 'exists', 'readable', 'accessible', 'recommendedAction'];
    for (const f of fields) {
      if (payload?.[f] !== undefined) {
        next[f] = f === 'necessity' ? normalizeNecessity(payload[f]) : (f === 'confidence' ? normalizeConfidence(payload[f]) : payload[f]);
        locked.add(f);
      }
    }
    if (newPath !== before.path) {
      next.path = newPath;
      locked.add('path');
      next.coverage = COVERAGE.UNKNOWN;
      next.coverageEvidence = [];
    }
    next.lockedFields = [...locked];
    next.tombstone = false;
    next.excluded = false;
    next.exclusionReason = '';
    next.pendingReason = '';
    next.evidence = mergeEvidence(before.evidence, [{ type: 'human_action', action: 'edit', at: now, fields: [...locked] }]);
    next.lastSeenAt = now;
    s.candidates[idx] = next;
    s.updatedAt = now;
    return { ok: true, action: 'edit', state: s, candidate: clone(next), audit: auditEntry(now, 'edit', next.path, before, next, { actor, oldPath: before.path }) };
  }

  if (a === 'delete' || a === 'remove' || a === 'exclude') {
    const reason = typeof payload?.reason === 'string' && payload.reason.trim()
      ? payload.reason.trim()
      : (a === 'exclude' ? 'excluded_by_user' : 'deleted_by_user');
    const next = {
      ...before, tombstone: true, excluded: true, exclusionReason: reason, pendingReason: '',
      lockedFields: [...new Set([...(before.lockedFields ?? []), 'path'])],
      evidence: mergeEvidence(before.evidence, [{ type: 'human_action', action: a, at: now, reason }]),
    };
    s.candidates[idx] = next;
    s.updatedAt = now;
    return { ok: true, action: a, state: s, candidate: clone(next), audit: auditEntry(now, a, path, before, next, { actor, reason }) };
  }

  if (a === 'unexclude') {
    const next = {
      ...before, tombstone: false, excluded: false, exclusionReason: '', pendingReason: '',
      evidence: mergeEvidence(before.evidence, [{ type: 'human_action', action: 'unexclude', at: now }]),
    };
    s.candidates[idx] = next;
    s.updatedAt = now;
    return { ok: true, action: a, state: s, candidate: clone(next), audit: auditEntry(now, a, path, before, next, { actor }) };
  }

  if (a === 'restore-auto') {
    const next = {
      ...before, origin: 'auto', tombstone: false, excluded: false, exclusionReason: '', pendingReason: '',
      lockedFields: [],
      evidence: mergeEvidence(before.evidence, [{ type: 'human_action', action: 'restore-auto', at: now }]),
    };
    s.candidates[idx] = next;
    s.updatedAt = now;
    return { ok: true, action: a, state: s, candidate: clone(next), audit: auditEntry(now, a, path, before, next, { actor }) };
  }

  return { ok: false, code: 'E_UNKNOWN_ACTION', reason: `未知治理动作：${action}` };
}

/**
 * 把计划结果兑现到治理状态（给自动选中项命名、写入 pendingReason，不写 extraPaths）。
 */
export function applyGovernance(state = {}, { policy = null, currentExtraPaths = [], now = new Date().toISOString() } = {}) {
  const s = normalizeState(state);
  if (policy) s.policy = normalizePolicy({ ...s.policy, ...policy });
  const plan = planAutoFill(s, { policy: s.policy, currentExtraPaths, now });
  if (!plan.ok) return { ok: false, code: 'E_PLAN_INVALID', reason: plan.errors.join('; '), state: s, plan };
  const selectedName = new Map(plan.selected.map((e) => [e.path, e]));
  const pendingByPath = new Map(plan.pending.map((e) => [e.path, e.reason]));
  s.candidates = s.candidates.map((c) => {
    const sel = selectedName.get(c.path);
    const pending = pendingByPath.get(c.path);
    if (sel && sel.origin === 'auto') {
      return { ...c, name: sel.name, pendingReason: '' };
    }
    if (pending) return { ...c, pendingReason: pending };
    if (c.pendingReason && (sel || plan.covered.some((x) => x.path === c.path) || plan.excluded.some((x) => x.path === c.path))) {
      return { ...c, pendingReason: '' };
    }
    return c;
  });
  s.plan = {
    generatedAt: now, extras: plan.extras, selected: plan.selected,
    pending: plan.pending, covered: plan.covered, excluded: plan.excluded,
    diff: plan.diff, capacity: plan.capacity,
  };
  s.updatedAt = now;
  return { ok: true, state: s, plan };
}

/**
 * 覆盖分析：主备份核心 + 已配置 extraPaths + 扫描证据。
 * 无法证明完整覆盖时最多只能给 covered_partial / unknown。
 */
export function analyzeCoverage(candidates = [], {
  extraPaths = [], coreScopes = [], sqliteSnapshots = [], secretsBundle = [], scanComplete = true,
} = {}) {
  const extras = validLegacyExtras(Array.isArray(extraPaths) ? extraPaths : []).extras;
  const cores = (Array.isArray(coreScopes) ? coreScopes : [])
    .map((s) => typeof s === 'string' ? { path: s, type: 'core_main' } : s)
    .filter((s) => s && s.path);
  const SHA64 = /^[0-9a-f]{64}$/i;
  const verifiedSnapshots = new Map();
  for (const snap of Array.isArray(sqliteSnapshots) ? sqliteSnapshots : []) {
    const sp = normalizePathKey(snap?.path ?? '');
    if (sp && snap?.integrityCheck === 'ok' && SHA64.test(String(snap?.sha256 ?? ''))) {
      verifiedSnapshots.set(sp, snap);
    }
  }
  const verifiedSecrets = new Map();
  for (const sec of Array.isArray(secretsBundle) ? secretsBundle : []) {
    const sp = normalizePathKey(sec?.path ?? '');
    if (sp && sec?.encrypted === true && SHA64.test(String(sec?.sha256 ?? ''))) {
      verifiedSecrets.set(sp, sec);
    }
  }
  const updated = clone(Array.isArray(candidates) ? candidates : []).map((c) => {
    if (!c || typeof c !== 'object') return c;
    const path = normalizePathKey(c.path);
    if (!path) return c;
    const secHit = verifiedSecrets.get(path);
    if (secHit && Array.isArray(c.riskReasons) && c.riskReasons.includes('sensitive_file')) {
      return {
        ...c, channel: 'secrets_bundle', coverage: COVERAGE.COVERED_FULL,
        coverageEvidence: mergeEvidence(c.coverageEvidence, [{ type: 'secrets_bundle_encrypted', sha256: secHit.sha256 }]),
      };
    }
    if (c.safe === false || c.risk === 'high' || c.coverage === COVERAGE.RISKY) {
      return { ...c, coverage: COVERAGE.RISKY };
    }
    const snapHit = verifiedSnapshots.get(path);
    if (snapHit && c.dataType === 'sqlite_db') {
      return {
        ...c, channel: 'sqlite_snapshots', coverage: COVERAGE.COVERED_FULL,
        coverageEvidence: mergeEvidence(c.coverageEvidence, [{ type: 'sqlite_online_backup_snapshot', integrityCheck: snapHit.integrityCheck, sha256: snapHit.sha256 }]),
      };
    }
    if (scanComplete === false) {
      return { ...c, coverage: COVERAGE.UNKNOWN, coverageEvidence: [], pendingReason: c.pendingReason || 'incomplete_scan' };
    }
    if (c.dataType === 'database' && path.startsWith('database:')) {
      return {
        ...c, coverage: COVERAGE.COVERED_FULL,
        coverageEvidence: mergeEvidence(c.coverageEvidence, [{ type: 'main_backup_database', detail: '主备份数据库 dump' }]),
      };
    }
    if (c.dataType === 'database') return c;
    if (c.exists === false) return { ...c, coverage: COVERAGE.MISSING };
    if (c.accessible === false || c.readable === false || c.permissionDenied) {
      return { ...c, coverage: COVERAGE.PERMISSION_DENIED };
    }
    if (c.duplicateOf) return { ...c, coverage: COVERAGE.DUPLICATE };
    // 已有扫描/备份明确证据优先
    if (c.coverage === COVERAGE.COVERED_FULL || c.coverage === COVERAGE.COVERED_PARTIAL) {
      return c;
    }
    // extraPaths 已配置：被其覆盖的路径判完整覆盖；其父目录只能算部分覆盖
    const coveredByExtra = extras.find((e) => path === e.path || path.startsWith(`${e.path}/`));
    if (coveredByExtra) {
      return {
        ...c, coverage: COVERAGE.COVERED_FULL,
        coverageEvidence: mergeEvidence(c.coverageEvidence, [{ type: 'extra_path', name: coveredByExtra.name, root: coveredByExtra.path }]),
      };
    }
    const partialExtra = extras.find((e) => e.path.startsWith(`${path}/`));
    if (partialExtra) {
      return {
        ...c, coverage: COVERAGE.COVERED_PARTIAL,
        coverageEvidence: mergeEvidence(c.coverageEvidence, [{ type: 'extra_path_partial', root: partialExtra.path, detail: '只有子路径被额外路径覆盖' }]),
      };
    }
    // 主备份核心（DB/filestore/addons/.local/conf）覆盖
    const coveredByCore = cores.find((s) => path === s.path || path.startsWith(`${s.path}/`));
    if (coveredByCore) {
      return {
        ...c, coverage: COVERAGE.COVERED_FULL,
        coverageEvidence: mergeEvidence(c.coverageEvidence, [{ type: 'main_backup_core', root: coveredByCore.path, kind: coveredByCore.kind ?? 'core' }]),
      };
    }
    const partialCore = cores.find((s) => s.path.startsWith(`${path}/`));
    if (partialCore) {
      return {
        ...c, coverage: COVERAGE.COVERED_PARTIAL,
        coverageEvidence: mergeEvidence(c.coverageEvidence, [{ type: 'main_backup_core_partial', root: partialCore.path }]),
      };
    }
    // 存在性未验证：无法判断是否真实存在，不能声称已覆盖，也不能当作未覆盖/缺失。
    // 放在 extraPaths/主备份核心判定之后：容器内路径映射到已覆盖核心时无需探针也能证明覆盖。
    if (typeof c.exists !== 'boolean') {
      return { ...c, coverage: COVERAGE.UNKNOWN };
    }
    // 无任何覆盖证据
    if (c.dataType === 'sqlite_db' && c.consistency === 'sqlite_online_backup_api') {
      return {
        ...c, coverage: COVERAGE.UNCOVERED,
        coverageEvidence: mergeEvidence(c.coverageEvidence, [{ type: 'consistency_requirement', method: 'sqlite_online_backup_api', detail: '活动 SQLite 库必须在线备份 API 生成一致性快照，禁止裸拷贝 db/wal/shm' }]),
      };
    }
    return { ...c, coverage: COVERAGE.UNCOVERED };
  });
  const summary = coverageSummary(updated);
  const byState = Object.fromEntries(COVERAGE_STATES.map((s) => [s, updated.filter((c) => c.coverage === s).map((c) => c.path)]));
  const duplicates = updated
    .filter((c) => c.duplicateOf)
    .map((c) => ({ path: c.path, duplicateOf: c.duplicateOf, physicalKey: physicalKeyOf(c) }));
  return {
    ok: true,
    candidates: updated,
    summary,
    byState,
    coveredFullPaths: byState.covered_full,
    uncoveredPaths: byState.uncovered,
    partialPaths: byState.covered_partial,
    unknownPaths: byState.unknown,
    duplicates,
    safe: updated.every((c) => c.safe !== false),
  };
}

export function summarizeState(state = {}) {
  const candidates = Array.isArray(state.candidates) ? state.candidates : [];
  // v0.6.5：可写自动填充数量必须来自真正的自动填充规划结果，而不是候选数量或写死的字段。
  // 直接调用 planAutoFill（默认空 currentExtraPaths；真实写入前 UI 仍需二次预览确认），
  // 统计当前策略下实际会被选入 extraPaths 的自动条目数。
  let autoFillableCount = 0;
  try {
    const plan = planAutoFill(state, { currentExtraPaths: [] });
    if (plan?.ok) {
      autoFillableCount = Array.isArray(plan.autoSelectedPaths) ? plan.autoSelectedPaths.length : 0;
    }
  } catch { autoFillableCount = 0; }
  // 阻断数量由预检模块计算（service.listDiscovery 会传入）；此处默认 0 以保持纯函数无依赖。
  return {
    serverId: state.serverId ?? '',
    scanId: state.scanId ?? '',
    scannedAt: state.scannedAt ?? null,
    status: state.status ?? 'never',
    complete: state.complete === true,
    candidateCount: candidates.length,
    coverage: coverageSummary(candidates),
    manualCount: candidates.filter((c) => c.origin === 'manual' || c.origin === 'manual_legacy').length,
    autoCount: candidates.filter((c) => c.origin === 'auto').length,
    excludedCount: candidates.filter((c) => c.tombstone || c.excluded).length,
    autoFillableCount,
    blockedCount: Number.isInteger(state.blockedCount) ? state.blockedCount : 0,
    lastCompleteScan: state.lastCompleteScan ?? null,
    lastAttempt: state.lastAttempt ?? null,
  };
}
