/**
 * v0.6.0：MANIFEST 中的可选发现治理摘要。
 *
 * 设计约束：
 *  - 只追加可选字段，旧 MANIFEST（formatVersion 2.1/2.2、无 discovery）仍可读；
 *  - 不写入凭据值、环境变量值、文件内容或完整证据正文，只写分类/计数/路径元数据；
 *  - 旧 extras 条目字段顺序和语义不变，仅按路径命中时追加可选治理字段。
 */
import { normalizePathKey } from './discovery-model.js';
import { summarizeState } from './discovery-governance.js';

const MAX_EVIDENCE = 16;

function asArray(x) { return Array.isArray(x) ? x : []; }

function preflightSummary(preflight) {
  if (!preflight || typeof preflight !== 'object') return null;
  return {
    ok: preflight.ok !== false,
    blocked: preflight.blocked === true,
    skipped: preflight.skipped === true,
    summary: preflight.summary ?? null,
    errorCodes: asArray(preflight.errors).map((x) => String(x?.code ?? '')).filter(Boolean).slice(0, 50),
    warningCodes: asArray(preflight.warnings).map((x) => String(x?.code ?? '')).filter(Boolean).slice(0, 50),
  };
}

/** 构造 MANIFEST.discovery（可选）。 */
export function buildManifestDiscovery({ state, serverId = '', now = new Date().toISOString(), preflight = null } = {}) {
  if (!state || typeof state !== 'object') return null;
  let summary = null;
  try { summary = summarizeState(state); } catch { summary = null; }
  const candidates = asArray(state.candidates);
  return {
    schemaVersion: '1.0',
    serverId: String(serverId || state.serverId || ''),
    scanId: String(state.scanId || ''),
    generatedAt: now,
    complete: state.complete === true,
    status: String(state.status || ''),
    governance: {
      version: state.schemaVersion ?? null,
      candidateCount: candidates.length,
      summary: summary ? {
        total: summary.total ?? null,
        byStatus: summary.byStatus ?? null,
        byRisk: summary.byRisk ?? null,
        byCoverage: summary.byCoverage ?? null,
      } : null,
      autoFillEnabled: state.policy?.autoFill !== false,
    },
    preflight: preflightSummary(preflight),
  };
}

/** 把候选治理元数据按路径追加到 extras 条目（不改旧字段）。 */
export function decorateExtrasWithDiscovery(extras, state) {
  const list = asArray(extras);
  const candidates = asArray(state?.candidates);
  if (!candidates.length) return list;
  const byPath = new Map();
  for (const c of candidates) {
    const key = normalizePathKey(c?.path);
    if (key && !byPath.has(key)) byPath.set(key, c);
  }
  return list.map((entry) => {
    const key = normalizePathKey(entry?.path);
    const c = key ? byPath.get(key) : null;
    if (!c) return entry;
    const out = {
      ...entry,
      origin: String(c.origin || entry.origin || ''),
      dataType: String(c.dataType || ''),
      service: String(c.service || ''),
      physicalId: String(c.physicalId || ''),
      status: String(c.status || ''),
    };
    if (Array.isArray(c.lockedFields) && c.lockedFields.length) out.lockedFields = c.lockedFields.slice();
    if (Array.isArray(c.evidence)) {
      out.evidence = c.evidence.slice(0, MAX_EVIDENCE).map((e) => ({
        type: String(e?.type ?? ''),
        source: String(e?.source ?? e?.discoverySource ?? ''),
      }));
    }
    return out;
  });
}

/** 读包校验：旧包无 discovery 合法；有 discovery 时要求最小结构。 */
export function validateManifestDiscovery(manifest) {
  const d = manifest?.discovery;
  if (d === undefined || d === null) return { ok: true, present: false, warnings: [] };
  if (typeof d !== 'object' || Array.isArray(d)) {
    return { ok: false, present: true, code: 'E_DISCOVERY_MANIFEST_INVALID', warnings: ['MANIFEST.discovery 不是对象'] };
  }
  const warnings = [];
  if (!d.schemaVersion) warnings.push('MANIFEST.discovery 缺少 schemaVersion');
  if (!d.serverId) warnings.push('MANIFEST.discovery 缺少 serverId，恢复时无法校验同机身份');
  if (d.complete !== true) warnings.push('MANIFEST.discovery 标记扫描不完整，恢复时应保守处理覆盖结论');
  return { ok: true, present: true, warnings };
}
