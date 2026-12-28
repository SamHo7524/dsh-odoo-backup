/**
 * v0.6.0 — 备份前发现治理预检（纯函数，不写任何配置/生产）。
 *
 * 判定边界（与实施计划一致）：
 *  - 硬门（阻断）：配置非法；已配置 extraPaths 的路径不安全/缺失/不可读/权限不足；
 *    扫描不完整导致必需依赖无法验证；两个备份必需依赖缺失/未覆盖/部分覆盖/无法判断；
 *    当策略 requiredBlocking=false 时，仅"扫描发现的 required 依赖"降级为告警；
 *  - 已配置 extraPaths 缺失/配置非法属于安全失败，不受 requiredBlocking 开关放宽；
 *  - recommended 覆盖缺口告警；optional 按策略提示；rebuildable 提供重建依据；
 *  - excluded 记审计说明；tombstone/excluded 不进入必需依赖集合；
 *  - 覆盖判定先经 analyzeCoverage（已配置 extraPaths + 主备份核心 + 证据）。
 */
import { validateExtraPath, validateExtraName } from './extra-paths.js';
import { normalizePolicy, auditPathSafety, normalizePathKey } from './discovery-model.js';
import { analyzeCoverage } from './discovery-governance.js';

const SEVERITY = Object.freeze({ error: 'error', warning: 'warning', info: 'info' });

function issue(severity, code, message, extra = {}) {
  return { severity, code, message, ...extra };
}

function summarize(issues) {
  return {
    errors: issues.filter((i) => i.severity === SEVERITY.error).length,
    warnings: issues.filter((i) => i.severity === SEVERITY.warning).length,
    infos: issues.filter((i) => i.severity === SEVERITY.info).length,
    total: issues.length,
  };
}

function safeAudit(path) {
  return auditPathSafety(path);
}

/**
 * @param {object} input
 * @param {object|null} input.scan 发现状态（mergeDiscoveryScan/applyGovernance 后的 state）
 * @param {Array} [input.extraPaths] 当前服务器实际 extraPaths 配置（权威）
 * @param {object} [input.policy] 服务器级策略覆盖
 * @param {Array} [input.coreScopes] 主备份核心覆盖范围 [{path, kind}]
 * @param {Array} [input.pathChecks] 可选注入校验 [{path, exists?, readable?, accessible?}]
 */
export function evaluatePreflight({
  scan = null, extraPaths = [], policy = null, coreScopes = [], pathChecks = [],
  sqliteSnapshots = [], secretsBundle = [],
  now = new Date().toISOString(),
} = {}) {
  if (!scan || typeof scan !== 'object') {
    return {
      ok: true, skipped: true, blocked: false, generatedAt: now,
      policy: normalizePolicy(policy ?? {}),
      issues: [], errors: [], warnings: [], infos: [],
      summary: { errors: 0, warnings: 0, infos: 0, total: 0 },
      coverage: null,
      message: '未执行发现治理扫描，跳过发现预检（不改变旧备份行为）',
    };
  }

  const p = normalizePolicy(policy ?? scan.policy ?? {});
  const issues = [];
  const rawExtras = Array.isArray(extraPaths) ? extraPaths : [];
  const configured = [];
  const seenExtraPaths = new Set();

  // 1) 实际 extraPaths 配置校验（硬门）
  for (let i = 0; i < rawExtras.length; i += 1) {
    const item = rawExtras[i];
    const at = `extraPaths 第 ${i + 1} 条`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      issues.push(issue(SEVERITY.error, 'E_CONFIG_INVALID_EXTRA_PATHS', `${at} 不是合法条目`, { index: i }));
      continue;
    }
    const n = validateExtraName(item.name);
    if (!n.ok) {
      issues.push(issue(SEVERITY.error, 'E_CONFIG_INVALID_EXTRA_PATHS', `${at}：${n.reason}`, { index: i, name: item.name }));
      continue;
    }
    const pc = validateExtraPath(item.path);
    if (!pc.ok) {
      issues.push(issue(SEVERITY.error, 'E_CONFIG_INVALID_EXTRA_PATHS', `${at}（${n.name}）：${pc.reason}`, { index: i, name: n.name, path: item.path }));
      continue;
    }
    if (seenExtraPaths.has(n.name.toLowerCase())) {
      issues.push(issue(SEVERITY.error, 'E_CONFIG_INVALID_EXTRA_PATHS', `${at}与前面条目重名（名称不区分大小写）：${n.name}`, { index: i, name: n.name, path: pc.path }));
      continue;
    }
    seenExtraPaths.add(n.name.toLowerCase());
    const safety = safeAudit(pc.path);
    if (!safety.safe) {
      issues.push(issue(SEVERITY.error, 'E_EXTRA_PATH_UNSAFE', `已配置额外路径 ${n.name} 位于不安全位置（${safety.reasons.join(', ')}），拒绝继续备份`, { path: pc.path, name: n.name, risk: safety.level, reasons: safety.reasons }));
    }
    configured.push({ name: n.name, path: pc.path });
  }
  const configuredPathSet = new Set(configured.map((e) => e.path));

  // 2) 合并注入的本地/远端路径校验事实（不覆盖已有事实字段，只补 missing 值）
  const baseCandidates = Array.isArray(scan.candidates) ? scan.candidates : [];
  const checksByPath = new Map();
  for (const c of Array.isArray(pathChecks) ? pathChecks : []) {
    const k = normalizePathKey(c?.path);
    if (k) checksByPath.set(k, { ...(checksByPath.get(k) ?? {}), ...c });
  }
  const candidates = baseCandidates.map((c) => {
    const chk = checksByPath.get(normalizePathKey(c.path));
    if (!chk) return c;
    const next = { ...c };
    for (const f of ['exists', 'readable', 'accessible', 'sizeBytes']) {
      if (typeof chk[f] === 'boolean' || chk[f] === null) next[f] = chk[f];
    }
    if (!next.permissionDenied && (chk.permissionDenied === true || next.accessible === false)) next.permissionDenied = true;
    return next;
  });
  const scanComplete = scan.complete !== false && scan.status !== 'partial';
  const extraForCoverage = configured.map((e) => ({ name: e.name, path: e.path }));
  const coverage = analyzeCoverage(candidates, {
    extraPaths: extraCoveragePaths(extraForCoverage),
    coreScopes,
    sqliteSnapshots,
    secretsBundle,
    scanComplete,
  });
  const byPath = new Map(coverage.candidates.map((c) => [normalizePathKey(c.path), c]));
  const checkFor = (path) => checksByPath.get(normalizePathKey(path)) ?? null;

  // 3) 扫描不完整：必需依赖/已配置额外路径存在时，不能验证，硬门阻断
  const requiredCandidates = coverage.candidates.filter((c) => c.necessity === 'required'
    && !c.tombstone && !c.excluded && c.origin !== 'manual' && c.origin !== 'manual_legacy'
    && c.dataType !== 'database');
  const hasRequired = requiredCandidates.length > 0 || configured.length > 0;
  if (!scanComplete) {
    if (hasRequired && p.requiredBlocking) {
      issues.push(issue(SEVERITY.error, 'E_SCAN_INCOMPLETE',
        `最近一次发现扫描不完整（${scan.status ?? 'partial'}），无法验证必需的额外依赖；保留上次完整快照未用于自动填充。请重新扫描或修复失败适配器后再备份`,
        { status: scan.status ?? 'partial', errors: Array.isArray(scan.errors) ? scan.errors : [] }));
    } else {
      issues.push(issue(SEVERITY.warning, 'W_SCAN_INCOMPLETE',
        '最近一次发现扫描不完整，本次预检不会把未证明的路径视为已覆盖，也不进行自动填充',
        { status: scan.status ?? 'partial' }));
    }
  }

  // 4) 已配置 extraPaths（无论人工/自动）：实际备份必需项，缺失/权限/风险必须阻断
  for (const e of configured) {
    const c = byPath.get(e.path);
    const chk = checkFor(e.path);
    const exists = c?.exists ?? chk?.exists ?? null;
    const accessible = c?.accessible ?? chk?.accessible ?? null;
    const readable = c?.readable ?? chk?.readable ?? null;
    if (exists === false) {
      issues.push(issue(SEVERITY.error, 'E_EXTRA_PATH_MISSING', `已配置额外路径 ${e.name} 不存在（或检查无法通过）：${e.path}。请恢复路径，或由人工确认后从服务器 extraPaths 移除`, { path: e.path, name: e.name }));
      continue;
    }
    if (accessible === false || readable === false || c?.permissionDenied) {
      issues.push(issue(SEVERITY.error, 'E_EXTRA_PATH_PERMISSION_DENIED', `已配置额外路径 ${e.name} 不可读/权限不足：${e.path}。请检查权限或远端备份用户，不会跳过该路径`, { path: e.path, name: e.name }));
      continue;
    }
    if (c && (c.safe === false || c.risk === 'high' || c.coverage === 'risky')) {
      issues.push(issue(SEVERITY.error, 'E_EXTRA_PATH_UNSAFE', `已配置额外路径 ${e.name} 命中风险规则（${(c.riskReasons ?? []).join(', ') || 'risky'}），拒绝继续备份`, { path: e.path, name: e.name, risk: c.risk ?? 'high' }));
      continue;
    }
    if (!c) {
      issues.push(issue(SEVERITY.warning, 'W_EXTRA_PATH_UNVERIFIED', `已配置额外路径 ${e.name} 不在最近发现结果中，无法确认真实存在性/可读性：${e.path}`, { path: e.path, name: e.name }));
    } else if (!scanComplete || c.coverage === 'unknown') {
      issues.push(issue(SEVERITY.warning, 'W_EXTRA_PATH_UNVERIFIED', `已配置额外路径 ${e.name} 的覆盖证据不完整（${e.path}），备份将在远端再次校验`, { path: e.path, name: e.name }));
    }
  }

  // 5) 扫描发现的依赖按 necessity 分类
  for (const c of coverage.candidates) {
    if (configuredPathSet.has(c.path)) continue;
    if (c.tombstone || c.excluded) {
      if (c.necessity === 'required' || c.origin === 'manual' || c.origin === 'manual_legacy') {
        issues.push(issue(SEVERITY.info, 'I_EXCLUDED_BY_GOVERNANCE', `依赖 ${c.path} 已由人工排除/删除（${c.exclusionReason || 'excluded'}），不纳入本次备份`, { path: c.path, origin: c.origin, reason: c.exclusionReason || '' }));
      }
      continue;
    }
    if (c.origin === 'manual' || c.origin === 'manual_legacy') continue; // 已在 extraPaths 配置项检查
    const cov = c.coverage;
    const label = c.name || c.path;
    if (c.necessity === 'excluded') {
      issues.push(issue(SEVERITY.info, 'I_EXCLUDED_BY_GOVERNANCE', `依赖 ${label} 标记为 excluded，不备份`, { path: c.path }));
      continue;
    }
    if (c.necessity === 'rebuildable') {
      if (p.rebuildableWarn) {
        issues.push(issue(SEVERITY.warning, 'W_REBUILDABLE_SKIPPED', `依赖 ${label}（${c.path}）可重建，默认不纳入持久化备份${p.allowRebuildable ? '；策略允许后可在自动填充中出现' : ''}`, { path: c.path, evidence: c.evidence ?? [] }));
      } else {
        issues.push(issue(SEVERITY.info, 'I_REBUILDABLE_SKIPPED', `依赖 ${label}（${c.path}）可按证据重建，本次不要求备份`, { path: c.path }));
      }
      continue;
    }
    if (c.necessity === 'optional') {
      if (cov !== 'covered_full' && p.optionalWarn) {
        issues.push(issue(SEVERITY.warning, 'W_OPTIONAL_UNCOVERED', `可选依赖 ${label}（${c.path}）未覆盖：${cov}`, { path: c.path, coverage: cov }));
      }
      continue;
    }
    if (c.necessity === 'recommended') {
      if (cov === 'covered_full') continue;
      if (p.recommendedWarn) {
        issues.push(issue(SEVERITY.warning, 'W_RECOMMENDED_UNCOVERED', `推荐依赖 ${label}（${c.path}）尚未完整覆盖（${cov}）；建议经人工确认后加入 extraPaths`, { path: c.path, coverage: cov, confidence: c.confidence }));
      }
      continue;
    }
    // required
    if (cov === 'covered_full') continue;
    const hard = p.requiredBlocking;
    const sev = hard ? SEVERITY.error : SEVERITY.warning;
    const prefix = hard ? 'E' : 'W';
    if (cov === 'covered_partial') {
      issues.push(issue(sev, `${prefix}_REQUIRED_PARTIAL`, `必需依赖 ${label}（${c.path}）只有部分覆盖，不能视为完整备份；请加入包含整个目录的额外路径或调整备份范围`, { path: c.path, coverage: cov, evidence: c.coverageEvidence ?? [] }));
    } else if (cov === 'unknown') {
      issues.push(issue(sev, `${prefix}_REQUIRED_UNVERIFIED`, `必需依赖 ${label}（${c.path}）证据不足/无法判断是否覆盖；请重新扫描并用证据确认`, { path: c.path, coverage: cov }));
    } else if (cov === 'missing') {
      issues.push(issue(sev, `${prefix}_REQUIRED_PATH_MISSING`, `必需依赖 ${label} 路径不存在：${c.path}`, { path: c.path }));
    } else if (cov === 'permission_denied') {
      issues.push(issue(sev, `${prefix}_REQUIRED_PERMISSION_DENIED`, `必需依赖 ${label} 权限不足/不可读：${c.path}`, { path: c.path }));
    } else if (cov === 'risky' && Array.isArray(c.riskReasons) && c.riskReasons.includes('sensitive_file')) {
      issues.push(issue(sev, `${prefix}_SECRETS_BUNDLE_REQUIRED`, `敏感配置 ${label}（${c.path}）禁止加入普通 extraPaths；请通过受控加密通道 secrets_bundle 备份并校验摘要`, { path: c.path, channel: 'secrets_bundle', risk: c.risk ?? 'high' }));
    } else if (cov === 'risky') {
      issues.push(issue(sev, `${prefix}_REQUIRED_RISKY`, `必需依赖 ${label} 命中安全风险，不能加入备份：${c.path}（${(c.riskReasons ?? []).join(', ') || 'risky'}）`, { path: c.path, risk: c.risk ?? 'high' }));
    } else if (cov === 'duplicate') {
      issues.push(issue(SEVERITY.info, 'I_REQUIRED_DUPLICATE', `必需依赖 ${label} 与其他路径物理重复（${c.duplicateOf}），由主路径负责覆盖`, { path: c.path, duplicateOf: c.duplicateOf }));
    } else if (c.dataType === 'sqlite_db') {
      issues.push(issue(sev, `${prefix}_SQLITE_SNAPSHOT_REQUIRED`, `活动 SQLite 数据库 ${label}（${c.path}）禁止裸拷贝进 extraPaths；请通过 sqlite_snapshots（Online Backup API）生成一致性快照并校验完整性`, { path: c.path, coverage: cov, channel: 'sqlite_snapshots', dataType: c.dataType }));
    } else {
      issues.push(issue(sev, `${prefix}_REQUIRED_NOT_COVERED`, `必需依赖 ${label}（${c.path}）未纳入备份范围（${cov}）；请通过治理确认加入 extraPaths 后再备份`, { path: c.path, coverage: cov }));
    }
  }

  const errors = issues.filter((i) => i.severity === SEVERITY.error);
  const warnings = issues.filter((i) => i.severity === SEVERITY.warning);
  const infos = issues.filter((i) => i.severity === SEVERITY.info);
  const summary = summarize(issues);
  return {
    ok: errors.length === 0,
    skipped: false,
    blocked: errors.length > 0,
    generatedAt: now,
    policy: p,
    issues, errors, warnings, infos, summary,
    coverage: {
      summary: coverage.summary,
      uncoveredPaths: coverage.uncoveredPaths,
      partialPaths: coverage.partialPaths,
      unknownPaths: coverage.unknownPaths,
      coveredFullPaths: coverage.coveredFullPaths,
      candidates: coverage.candidates.map((c) => ({
        path: c.path, name: c.name, necessity: c.necessity, confidence: c.confidence,
        coverage: c.coverage, dataType: c.dataType, origin: c.origin,
        safe: c.safe,
      })),
    },
    scanComplete,
    scanId: scan.scanId ?? '',
  };
}

function extraCoveragePaths(configured) {
  return configured.map((e) => ({ name: e.name, path: e.path }));
}

export function formatPreflightReport(result) {
  if (!result) return '';
  if (result.skipped) return result.message || '未执行发现预检';
  const lines = [];
  lines.push(`发现预检：${result.blocked ? '阻断' : '通过'}（错误 ${result.summary.errors}，警告 ${result.summary.warnings}，提示 ${result.summary.infos}）`);
  for (const i of result.issues) {
    const tag = i.severity === 'error' ? '❌' : (i.severity === 'warning' ? '⚠️' : 'ℹ️');
    lines.push(`${tag} [${i.code}] ${i.message}`);
  }
  return lines.join('\n');
}
