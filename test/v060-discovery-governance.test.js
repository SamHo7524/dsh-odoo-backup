import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeDiscoveryScan, planAutoFill, recordHumanAction, applyGovernance,
  analyzeCoverage, compareExtraPaths, dedupeCandidates, summarizeState,
} from '../lib/discovery-governance.js';
import { normalizeCandidate, markPhysicalDuplicates } from '../lib/discovery-model.js';

const T1 = '2026-12-24T01:00:00.000Z';
const T2 = '2026-12-24T02:00:00.000Z';

function cand(over = {}) {
  return normalizeCandidate({
    path: '/opt/app/data', name: 'app-data', dataType: 'runtime_data', necessity: 'required',
    confidence: 'high', source: 'docker_mount', coverage: 'uncovered',
    exists: true, readable: true, accessible: true,
    evidence: [{ type: 'docker_mount', destination: '/data' }],
    ...over,
  }, { now: over.scannedAt ?? T1, scanId: over.scanId ?? 'scan1' });
}

function scan(candidates, over = {}) {
  return {
    scanId: 'scan1', complete: true, candidates,
    adapters: [{ adapterId: 'docker', status: 'success', errors: [] }],
    evidence: [], errors: [], ...over,
  };
}

test('V06-GOV-1 完整扫描合并：保留 firstSeenAt、去重多来源证据、缺失旧 auto 不删除只降为 unknown', () => {
  const first = cand({ path: '/opt/a', name: 'a', coverage: 'uncovered' });
  const prev = mergeDiscoveryScan(null, scan([first, cand({ path: '/opt/old', name: 'old', coverage: 'uncovered' })]), { serverId: 'sid-1', now: T1 });
  assert.equal(prev.candidates.length, 2);
  assert.equal(prev.firstSeenAt, undefined);
  const updated = mergeDiscoveryScan(prev, scan([
    cand({ path: '/opt/a', name: 'a2', coverage: 'uncovered', source: 'odoo', evidence: [{ type: 'odoo_instance' }] }),
    cand({ path: '/opt/new', name: 'new', coverage: 'uncovered' }),
  ]), { serverId: 'sid-1', now: T2 });
  const a = updated.candidates.find((c) => c.path === '/opt/a');
  assert.equal(a.firstSeenAt, T1);
  assert.equal(a.lastSeenAt, T2);
  assert.equal(a.evidence.length, 2, '多来源证据应合并');
  const old = updated.candidates.find((c) => c.path === '/opt/old');
  assert.ok(old, '未消失路径不得删除');
  assert.equal(old.coverage, 'unknown');
  assert.equal(old.pendingReason, 'not_seen_in_latest_complete_scan');
  assert.equal(updated.complete, true);
  assert.equal(updated.lastCompleteScan.scanId, 'scan1');
});

test('V06-GOV-2 不完整扫描：保留上次完整状态与原覆盖结论；新候选覆盖标 unknown 且不覆盖 lastCompleteScan', () => {
  const prev = mergeDiscoveryScan(null, scan([cand({ path: '/opt/a', coverage: 'uncovered' })]), { serverId: 'sid-1', now: T1 });
  const partial = mergeDiscoveryScan(prev, {
    scanId: 'scan2', complete: false,
    adapters: [{ adapterId: 'docker', status: 'partial', errors: [{ code: 'E_ADAPTER_FAILED' }] }],
    errors: [{ code: 'E_ADAPTER_FAILED' }],
    candidates: [cand({ path: '/opt/a', name: 'changed', coverage: 'covered_full', scanId: 'scan2' }), cand({ path: '/opt/b', name: 'b', coverage: 'covered_full', scanId: 'scan2' })],
  }, { serverId: 'sid-1', now: T2 });
  const a = partial.candidates.find((c) => c.path === '/opt/a');
  assert.equal(a.name, 'app-data', '不完整扫描不应改写原记录');
  assert.equal(a.coverage, 'uncovered', '不完整扫描不得把旧记录降级或改写');
  const b = partial.candidates.find((c) => c.path === '/opt/b');
  assert.equal(b.coverage, 'unknown');
  assert.equal(b.pendingReason, 'incomplete_scan');
  assert.equal(partial.lastCompleteScan.scanId, 'scan1');
  assert.equal(partial.lastAttempt.scanId, 'scan2');
  assert.equal(partial.complete, false);
  assert.equal(partial.status, 'partial');
});

test('V06-GOV-3 旧 extraPaths 保留为 manual_legacy 并锁定；扫描不得覆盖人工字段，tombstone 不复活', () => {
  const legacy = [{ name: 'old-data', path: '/opt/a' }, { name: 'old-b', path: '/opt/b' }];
  let state = mergeDiscoveryScan(null, scan([
    cand({ path: '/opt/a', name: 'auto-name' }), cand({ path: '/opt/b', name: 'auto-b' }),
  ]), { serverId: 'sid-1', legacyExtraPaths: legacy, now: T1 });
  const a = state.candidates.find((c) => c.path === '/opt/a');
  assert.equal(a.origin, 'manual_legacy');
  assert.equal(a.name, 'old-data');
  assert.ok(a.lockedFields.includes('name'));
  assert.ok(a.lockedFields.includes('path'));
  // 人工排除 b 后再扫描，不能复活
  let res = recordHumanAction(state, 'exclude', { path: '/opt/b', reason: '不备份测试数据' }, { now: T2 });
  assert.equal(res.ok, true);
  state = res.state;
  state = mergeDiscoveryScan(state, scan([
    cand({ path: '/opt/a', name: 'hacked', service: 'evil' }),
    cand({ path: '/opt/b', name: 'auto-b' }),
  ]), { serverId: 'sid-1', legacyExtraPaths: legacy, now: T2 });
  const a2 = state.candidates.find((c) => c.path === '/opt/a');
  assert.equal(a2.name, 'old-data');
  const b2 = state.candidates.find((c) => c.path === '/opt/b');
  assert.equal(b2.tombstone, true);
  assert.equal(b2.excluded, true);
  assert.equal(b2.exclusionReason, '不备份测试数据');
  const plan = planAutoFill(state, { currentExtraPaths: legacy, now: T2 });
  assert.deepEqual(plan.extras.map((e) => e.path), ['/opt/a']);
  assert.equal(plan.diff.removed.some((e) => e.path === '/opt/b'), true);
});

test('V06-GOV-4 自动填充只纳入证据充分且未覆盖的必要项；低置信/未知/重复/风险/可选均待处理或有理由跳过', () => {
  const candidates = [
    cand({ path: '/opt/yes', name: '', necessity: 'required', coverage: 'uncovered' }),
    cand({ path: '/opt/covered', name: 'covered', coverage: 'covered_full' }),
    cand({ path: '/opt/unknown', name: 'unknown', coverage: 'unknown' }),
    cand({ path: '/opt/low', name: 'low', confidence: 'low', coverage: 'uncovered' }),
    cand({ path: '/opt/optional', name: 'optional', necessity: 'optional', coverage: 'uncovered' }),
    cand({ path: '/opt/risky', name: 'risky', coverage: 'risky', safe: false, risk: 'high', riskReasons: ['temporary_directory'] }),
    cand({ path: '/opt/dup', name: 'dup', coverage: 'duplicate', duplicateOf: '/opt/yes' }),
    cand({ path: '/opt/partial', name: 'partial', coverage: 'covered_partial' }),
    cand({ path: 'database:tg-odoo', name: '', dataType: 'database', coverage: 'uncovered', source: 'odoo_database' }),
  ];
  const state = mergeDiscoveryScan(null, scan(candidates), { serverId: 'sid-1', now: T1 });
  const plan = planAutoFill(state, { currentExtraPaths: [], now: T1 });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.extras.map((e) => e.path), ['/opt/yes']);
  assert.equal(plan.autoSelectedPaths.includes('/opt/yes'), true);
  assert.equal(plan.covered.some((c) => c.path === '/opt/covered'), true);
  assert.equal(plan.covered.some((c) => c.path === 'database:tg-odoo'), true, '数据库由主备份 dump 覆盖，不是 extraPath');
  const pendingPaths = new Map(plan.pending.map((x) => [x.path, x.reason]));
  assert.equal(pendingPaths.get('/opt/unknown'), 'coverage_unknown_needs_verification');
  assert.equal(pendingPaths.get('/opt/low'), 'low_confidence_needs_review');
  assert.equal(pendingPaths.get('/opt/optional'), 'optional_not_auto_filled');
  assert.equal(pendingPaths.get('/opt/risky'), 'unsafe_or_risky_path');
  assert.equal(pendingPaths.get('/opt/dup'), 'duplicate_path');
  assert.equal(pendingPaths.get('/opt/partial'), 'needs_review_partial_coverage');
  assert.equal(plan.extras.some((e) => e.path === '/opt/covered' || e.path === '/opt/risky'), false);
});

test('V06-GOV-5 自动填充不沿用固定 MAX_EXTRAS=8 截断；超过策略上限的项保留待处理', () => {
  const many = Array.from({ length: 15 }, (_, i) => cand({
    path: `/opt/data${String(i + 1).padStart(2, '0')}`, name: '', dataType: 'directory',
    coverage: 'uncovered', evidence: [{ type: 'host_inventory', i }],
  }));
  const state = mergeDiscoveryScan(null, scan(many), { serverId: 'sid-1', now: T1 });
  const unlimited = planAutoFill(state, { currentExtraPaths: [], now: T1 });
  assert.equal(unlimited.ok, true);
  assert.equal(unlimited.extras.length, 15, '不得被 MAX_EXTRAS=8 截断');
  const limited = planAutoFill(state, { policy: { maxAutoExtras: 10 }, currentExtraPaths: [], now: T1 });
  assert.equal(limited.extras.length, 10);
  const limitedPending = limited.pending.filter((p) => p.reason === 'auto_limit_reached');
  assert.equal(limitedPending.length, 5);
  assert.equal(limited.capacity.remaining, 0);
});

test('V06-GOV-6 自动填充保留当前配置中未受治理的旧项与顺序，并给出新增/变更/移除 diff', () => {
  const legacy = [{ name: 'legacy-a', path: '/opt/legacy-a', exclude: ['*.log'] }, { name: 'legacy-b', path: '/opt/legacy-b' }];
  const state = mergeDiscoveryScan(null, scan([
    cand({ path: '/opt/auto', name: '', coverage: 'uncovered' }),
    cand({ path: '/opt/legacy-b', name: 'auto-b', coverage: 'uncovered' }),
  ]), { serverId: 'sid-1', legacyExtraPaths: legacy, now: T1 });
  const current = [...legacy, { name: 'external-old', path: '/opt/external-old' }];
  const plan = planAutoFill(state, { currentExtraPaths: current, now: T1 });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.extras.map((e) => e.path), ['/opt/legacy-a', '/opt/legacy-b', '/opt/external-old', '/opt/auto']);
  assert.deepEqual(plan.extras.find((e) => e.path === '/opt/legacy-a').exclude, ['*.log']);
  assert.equal(plan.externalPaths?.length, undefined);
  assert.equal(plan.selected.find((e) => e.path === '/opt/external-old').origin, 'manual_legacy');
  const diff = compareExtraPaths(current, plan.extras);
  assert.deepEqual(diff.added.map((e) => e.path), ['/opt/auto']);
  assert.equal(diff.hasChanges, true);
  assert.equal(compareExtraPaths(plan.extras, plan.extras).hasChanges, false);
});

test('V06-GOV-7 recordHumanAction：add/edit/delete/unexclude/restore-auto 的校验、锁定与不可变性', () => {
  const base = mergeDiscoveryScan(null, scan([cand({ path: '/opt/a', name: 'a', coverage: 'uncovered' })]), { serverId: 'sid-1', now: T1 });
  const beforeJson = JSON.stringify(base);
  const add = recordHumanAction(base, 'add', { path: '/opt/manual', name: 'manual-one', necessity: 'required' }, { now: T2 });
  assert.equal(add.ok, true);
  assert.equal(add.candidate.origin, 'manual');
  assert.equal(add.candidate.lockedFields.includes('name'), true);
  assert.equal(JSON.stringify(base), beforeJson, '不得修改入参 state');
  assert.equal(recordHumanAction(base, 'add', { path: '/proc/self', name: 'bad' }, { now: T2 }).ok, false);
  const dupName = recordHumanAction(add.state, 'add', { path: '/opt/manual2', name: 'manual-one' }, { now: T2 });
  assert.equal(dupName.code, 'E_DUPLICATE_NAME');
  // edit auto path -> 转为人工并锁定修改字段
  const edit = recordHumanAction(base, 'edit', { path: '/opt/a', name: 'renamed', necessity: 'recommended' }, { now: T2 });
  assert.equal(edit.ok, true);
  assert.equal(edit.candidate.origin, 'manual');
  assert.equal(edit.candidate.name, 'renamed');
  assert.ok(edit.candidate.lockedFields.includes('necessity'));
  assert.equal(recordHumanAction(edit.state, 'add', { path: '/opt/a', name: 'again' }, { now: T2 }).code, 'E_PATH_EXISTS');
  // 后续扫描不能覆盖人工字段
  const merged = mergeDiscoveryScan(edit.state, scan([cand({ path: '/opt/a', name: 'a', necessity: 'required' })]), { now: T2 });
  const a = merged.candidates.find((c) => c.path === '/opt/a');
  assert.equal(a.name, 'renamed');
  assert.equal(a.necessity, 'recommended');
  // delete -> 从 extraPaths 移除且不自动回来
  const del = recordHumanAction(merged, 'delete', { path: '/opt/a' }, { now: T2 });
  assert.equal(del.ok, true);
  assert.equal(del.candidate.tombstone, true);
  assert.equal(del.candidate.excluded, true);
  const planAfterDel = planAutoFill(del.state, { currentExtraPaths: [{ name: 'renamed', path: '/opt/a' }], now: T2 });
  assert.equal(planAfterDel.extras.length, 0);
  // unexclude 保留人工
  const unex = recordHumanAction(del.state, 'unexclude', { path: '/opt/a' }, { now: T2 });
  assert.equal(unex.ok, true);
  assert.equal(unex.candidate.origin, 'manual');
  assert.equal(unex.candidate.tombstone, false);
  // restore-auto 交还自动治理，可被自动填充重新纳入
  const restored = recordHumanAction(unex.state, 'restore-auto', { path: '/opt/a' }, { now: T2 });
  assert.equal(restored.candidate.origin, 'auto');
  assert.deepEqual(restored.candidate.lockedFields, []);
  const planRestored = planAutoFill(restored.state, { currentExtraPaths: [], now: T2 });
  assert.equal(planRestored.extras.some((e) => e.path === '/opt/a'), true);
  assert.equal(recordHumanAction(restored.state, 'edit', { path: '/opt/missing', name: 'x' }, { now: T2 }).code, 'E_NOT_FOUND');
});

test('V06-GOV-8 applyGovernance 写回自动命名与 pendingReason，并返回可预览 diff', () => {
  const state = mergeDiscoveryScan(null, scan([
    cand({ path: '/opt/data', name: '', coverage: 'uncovered' }),
    cand({ path: '/opt/unknown', name: 'u', coverage: 'unknown' }),
  ]), { serverId: 'sid-1', now: T1 });
  const res = applyGovernance(state, { currentExtraPaths: [], now: T2 });
  assert.equal(res.ok, true);
  const auto = res.state.candidates.find((c) => c.path === '/opt/data');
  assert.equal(auto.name, 'data');
  assert.equal(res.plan.extras[0].name, 'data');
  const unknown = res.state.candidates.find((c) => c.path === '/opt/unknown');
  assert.equal(unknown.pendingReason, 'coverage_unknown_needs_verification');
  assert.equal(res.plan.diff.added.length, 1);
  assert.equal(JSON.stringify(state).includes('"name":"data"'), false, '输入 state 不应被修改');
});

test('V06-GOV-9 analyzeCoverage：已配置 extraPaths/主备份核心/父目录部分覆盖/缺失/风险/不完整扫描', () => {
  const candidates = [
    cand({ path: '/opt/extra', coverage: 'unknown' }),
    cand({ path: '/opt/extra/sub', coverage: 'unknown' }),
    cand({ path: '/opt', coverage: 'unknown' }),
    cand({ path: '/opt/odoo/addons', coverage: 'unknown' }),
    cand({ path: '/opt/missing', coverage: 'uncovered', exists: false }),
    cand({ path: '/proc/x', coverage: 'risky', safe: false, risk: 'high', riskReasons: ['virtual_procfs'] }),
    cand({ path: '/opt/dup', coverage: 'duplicate', duplicateOf: '/opt/extra' }),
    cand({ path: '/opt/perm', coverage: 'uncovered', accessible: false }),
  ];
  const res = analyzeCoverage(candidates, {
    extraPaths: [{ name: 'extra', path: '/opt/extra' }],
    coreScopes: [{ path: '/opt/odoo/addons', kind: 'addons' }],
    scanComplete: true,
  });
  const by = new Map(res.candidates.map((c) => [c.path, c]));
  assert.equal(by.get('/opt/extra').coverage, 'covered_full');
  assert.equal(by.get('/opt/extra/sub').coverage, 'covered_full');
  assert.equal(by.get('/opt').coverage, 'covered_partial', '父目录只有子路径覆盖 → 部分覆盖');
  assert.equal(by.get('/opt/odoo/addons').coverage, 'covered_full');
  assert.ok(by.get('/opt/odoo/addons').coverageEvidence.some((e) => e.type === 'main_backup_core'));
  assert.equal(by.get('/opt/missing').coverage, 'missing');
  assert.equal(by.get('/proc/x').coverage, 'risky');
  assert.equal(by.get('/opt/dup').coverage, 'duplicate');
  assert.equal(by.get('/opt/perm').coverage, 'permission_denied');
  const incomplete = analyzeCoverage(candidates, { extraPaths: [{ name: 'extra', path: '/opt/extra' }], scanComplete: false });
  const extraInc = incomplete.candidates.find((c) => c.path === '/opt/extra');
  assert.equal(extraInc.coverage, 'unknown', '不完整扫描不得判 covered');
  assert.equal(extraInc.pendingReason, 'incomplete_scan');
  const riskyInc = incomplete.candidates.find((c) => c.path === '/proc/x');
  assert.equal(riskyInc.coverage, 'risky');
});

test('V06-GOV-10 SQLite 覆盖证据明确要求一致性方法，不标完整覆盖', () => {
  const candidates = [cand({
    path: '/opt/app/query_log.db', dataType: 'sqlite_db', consistency: 'sqlite_online_backup_api',
    coverage: 'uncovered', evidence: [{ type: 'sqlite_database', wal: true, shm: true, method: 'sqlite_online_backup_api' }],
  })];
  const res = analyzeCoverage(candidates, { extraPaths: [], scanComplete: true });
  const db = res.candidates[0];
  assert.equal(db.coverage, 'uncovered');
  assert.ok(db.coverageEvidence.some((e) => e.type === 'consistency_requirement' && e.method === 'sqlite_online_backup_api'));
});

test('V06-GOV-13 主备份核心路径无需存在性探针即可判完整覆盖；核心之外未探针的仍为无法判断', () => {
  const candidates = [
    cand({ path: '/opt/odoo/data/filestore', coverage: 'unknown', exists: null }),
    cand({ path: '/opt/odoo/data/.local', coverage: 'unknown', exists: null }),
    cand({ path: '/etc/odoo/odoo.conf', coverage: 'unknown', exists: null }),
    cand({ path: '/opt/unknown-service', coverage: 'unknown', exists: null }),
  ];
  const res = analyzeCoverage(candidates, {
    extraPaths: [],
    coreScopes: [
      { path: '/opt/odoo/data', kind: 'data' },
      { path: '/etc/odoo/odoo.conf', kind: 'conf' },
    ],
    scanComplete: true,
  });
  const by = new Map(res.candidates.map((c) => [c.path, c]));
  assert.equal(by.get('/opt/odoo/data/filestore').coverage, 'covered_full');
  assert.equal(by.get('/opt/odoo/data/.local').coverage, 'covered_full');
  assert.equal(by.get('/etc/odoo/odoo.conf').coverage, 'covered_full');
  assert.equal(by.get('/opt/unknown-service').coverage, 'unknown');
  assert.ok(by.get('/opt/odoo/data/.local').coverageEvidence.some((e) => e.type === 'main_backup_core'));
});

test('V06-GOV-11 dedupeCandidates 合并同路径证据并按覆盖优先级收敛；summarizeState 统计完整', () => {
  const merged = dedupeCandidates([
    cand({ path: '/opt/x', source: 'docker', confidence: 'medium', coverage: 'unknown', evidence: [{ type: 'docker_mount' }] }),
    cand({ path: '/opt/x', source: 'odoo', confidence: 'high', coverage: 'uncovered', evidence: [{ type: 'odoo_instance' }] }),
  ], { now: T1, scanId: 'scan1' });
  assert.equal(merged.length, 1);
  assert.equal(merged[0].source, 'odoo');
  assert.equal(merged[0].coverage, 'uncovered');
  assert.equal(merged[0].evidence.length, 2);
  const state = mergeDiscoveryScan(null, scan([merged[0]]), { serverId: 'sid-1', now: T1 });
  const summary = summarizeState(state);
  assert.equal(summary.candidateCount, 1);
  assert.equal(summary.coverage.uncovered, 1);
  assert.equal(summary.manualCount, 0);
});

test('V06-GOV-12 物理重复与状态合并不产生重复候选', () => {
  const dup = markPhysicalDuplicates([
    cand({ path: '/mnt/data', physicalId: '8:42', coverage: 'uncovered' }),
    cand({ path: '/data', physicalId: '8:42', coverage: 'uncovered' }),
  ]);
  assert.equal(dup.find((c) => c.path === '/mnt/data').duplicateOf, '/data');
  const state = mergeDiscoveryScan(null, scan(dup), { serverId: 'sid-1', now: T1 });
  const plan = planAutoFill(state, { currentExtraPaths: [], now: T1 });
  assert.deepEqual(plan.extras.map((e) => e.path), ['/data']);
  assert.ok(plan.pending.some((p) => p.path === '/mnt/data' && p.reason === 'duplicate_path'));
});
