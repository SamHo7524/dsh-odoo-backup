import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeDiscoveryScan } from '../lib/discovery-governance.js';
import { evaluatePreflight, formatPreflightReport } from '../lib/discovery-preflight.js';
import { normalizeCandidate } from '../lib/discovery-model.js';

const NOW = '2026-12-24T03:00:00.000Z';

function cand(over = {}) {
  return normalizeCandidate({
    path: '/opt/app/data', name: 'app-data', dataType: 'directory', necessity: 'required',
    confidence: 'high', source: 'docker_mount', coverage: 'uncovered',
    exists: true, readable: true, accessible: true,
    evidence: [{ type: 'docker_mount' }], ...over,
  }, { now: NOW, scanId: 's1' });
}

function makeState(candidates, over = {}) {
  return mergeDiscoveryScan(null, {
    scanId: 's1', complete: over.complete ?? true, candidates,
    adapters: over.adapters ?? [{ adapterId: 'docker', status: 'success', errors: [] }],
    errors: over.errors ?? [],
  }, { serverId: 'sid-1', legacyExtraPaths: over.legacyExtraPaths ?? [], now: NOW });
}

test('V06-PRE-1 无发现状态时跳过，不改变旧备份行为', () => {
  const r = evaluatePreflight({ scan: null, extraPaths: [{ name: 'a', path: '/opt/a' }], now: NOW });
  assert.equal(r.ok, true);
  assert.equal(r.skipped, true);
  assert.equal(r.blocked, false);
  assert.equal(formatPreflightReport(r), r.message);
});

test('V06-PRE-2 所有必需依赖已被 extraPaths/主备份核心覆盖 → 通过', () => {
  const state = makeState([
    cand({ path: '/opt/addons', dataType: 'addons', necessity: 'required', coverage: 'uncovered' }),
    cand({ path: '/opt/extra', name: 'extra', necessity: 'required', coverage: 'uncovered' }),
  ]);
  const r = evaluatePreflight({
    scan: state, now: NOW,
    extraPaths: [{ name: 'extra', path: '/opt/extra' }],
    coreScopes: [{ path: '/opt/addons', kind: 'addons' }],
  });
  assert.equal(r.ok, true);
  assert.equal(r.blocked, false);
  assert.equal(r.summary.errors, 0);
  assert.equal(r.coverage.candidates.find((c) => c.path === '/opt/extra').coverage, 'covered_full');
  assert.equal(r.coverage.candidates.find((c) => c.path === '/opt/addons').coverage, 'covered_full');
});

test('V06-PRE-3 已配置 extraPaths 缺失/权限/不安全/配置非法一律硬阻断（不受 requiredBlocking=false 放宽）', () => {
  const state = makeState([
    cand({ path: '/opt/missing', name: 'missing', exists: false }),
    cand({ path: '/opt/denied', name: 'denied', exists: true, readable: false, accessible: false }),
  ]);
  const missing = evaluatePreflight({ scan: state, policy: { requiredBlocking: false }, now: NOW, extraPaths: [{ name: 'missing', path: '/opt/missing' }] });
  assert.equal(missing.blocked, true);
  assert.ok(missing.errors.some((i) => i.code === 'E_EXTRA_PATH_MISSING' && i.path === '/opt/missing'));
  const denied = evaluatePreflight({ scan: state, policy: { requiredBlocking: false }, now: NOW, extraPaths: [{ name: 'denied', path: '/opt/denied' }] });
  assert.equal(denied.blocked, true);
  assert.ok(denied.errors.some((i) => i.code === 'E_EXTRA_PATH_PERMISSION_DENIED'));
  const unsafe = evaluatePreflight({ scan: state, now: NOW, extraPaths: [{ name: 'proc', path: '/proc/self' }] });
  assert.equal(unsafe.blocked, true);
  assert.ok(unsafe.errors.some((i) => i.code === 'E_EXTRA_PATH_UNSAFE'));
  const invalid = evaluatePreflight({ scan: state, now: NOW, extraPaths: [{ name: 'bad name!', path: 'relative' }] });
  assert.equal(invalid.blocked, true);
  assert.ok(invalid.errors.some((i) => i.code === 'E_CONFIG_INVALID_EXTRA_PATHS'));
  const dupName = evaluatePreflight({ scan: state, now: NOW, extraPaths: [{ name: 'x', path: '/opt/x' }, { name: 'X', path: '/opt/y' }] });
  assert.ok(dupName.errors.some((i) => i.code === 'E_CONFIG_INVALID_EXTRA_PATHS'));
});

test('V06-PRE-4 已配置 extraPaths 无扫描事实仅告警不误阻断；pathChecks 可提供存在性/权限事实', () => {
  const state = makeState([cand({ path: '/opt/other', name: 'other', necessity: 'optional' })]);
  const unknown = evaluatePreflight({ scan: state, now: NOW, extraPaths: [{ name: 'external', path: '/opt/external' }] });
  assert.equal(unknown.blocked, false, '未知事实不得声称缺失或已覆盖');
  assert.ok(unknown.warnings.some((i) => i.code === 'W_EXTRA_PATH_UNVERIFIED'));
  const checked = evaluatePreflight({
    scan: state, now: NOW, extraPaths: [{ name: 'external', path: '/opt/external' }],
    pathChecks: [{ path: '/opt/external', exists: false }],
  });
  assert.equal(checked.blocked, true);
  assert.ok(checked.errors.some((i) => i.code === 'E_EXTRA_PATH_MISSING'));
  const ok = evaluatePreflight({
    scan: state, now: NOW, extraPaths: [{ name: 'external', path: '/opt/external' }],
    pathChecks: [{ path: '/opt/external', exists: true, readable: true, accessible: true }],
  });
  assert.equal(ok.blocked, false);
  assert.equal(ok.warnings.some((i) => i.code === 'W_EXTRA_PATH_UNVERIFIED' && i.name === 'external'), true, '甚至无扫描记录仍提示未验证，不声称已覆盖');
});

test('V06-PRE-5 必需依赖未覆盖/部分/无法判断硬阻断；requiredBlocking=false 降级为告警', () => {
  const state = makeState([
    cand({ path: '/opt/req-uncovered', name: 'u', necessity: 'required', coverage: 'uncovered' }),
    cand({ path: '/opt/req-partial', name: 'p', necessity: 'required', coverage: 'covered_partial' }),
    cand({ path: '/opt/req-unknown', name: 'k', necessity: 'required', coverage: 'unknown', confidence: 'unknown', exists: null, readable: null, accessible: null }),
  ]);
  const r = evaluatePreflight({ scan: state, now: NOW, extraPaths: [] });
  assert.equal(r.blocked, true);
  assert.ok(r.errors.some((i) => i.code === 'E_REQUIRED_NOT_COVERED' && i.path === '/opt/req-uncovered'));
  assert.ok(r.errors.some((i) => i.code === 'E_REQUIRED_PARTIAL' && i.path === '/opt/req-partial'));
  assert.ok(r.errors.some((i) => i.code === 'E_REQUIRED_UNVERIFIED' && i.path === '/opt/req-unknown'));
  const relaxed = evaluatePreflight({ scan: state, policy: { requiredBlocking: false }, now: NOW, extraPaths: [] });
  assert.equal(relaxed.blocked, false);
  assert.ok(relaxed.warnings.some((i) => i.code === 'W_REQUIRED_NOT_COVERED'));
  assert.ok(relaxed.warnings.some((i) => i.code === 'W_REQUIRED_PARTIAL'));
});

test('V06-PRE-6 不完整扫描无法验证必需项 → E_SCAN_INCOMPLETE 阻断；无必需项时只告警', () => {
  const partialState = makeState([cand({ path: '/opt/req', name: 'req' })], {
    complete: false, adapters: [{ adapterId: 'docker', status: 'partial', errors: [{ code: 'E_ADAPTER_FAILED' }] }],
    errors: [{ code: 'E_ADAPTER_FAILED' }],
  });
  const blocked = evaluatePreflight({ scan: partialState, now: NOW, extraPaths: [] });
  assert.equal(blocked.blocked, true);
  assert.ok(blocked.errors.some((i) => i.code === 'E_SCAN_INCOMPLETE'));
  const onlyRecommended = makeState([cand({ path: '/opt/rec', name: 'rec', necessity: 'recommended' })], { complete: false });
  const warning = evaluatePreflight({ scan: onlyRecommended, now: NOW, extraPaths: [] });
  assert.ok(warning.warnings.some((i) => i.code === 'W_SCAN_INCOMPLETE'));
  assert.equal(warning.errors.some((i) => i.code === 'E_SCAN_INCOMPLETE'), false);
  // 配置 extraPaths 时必然算必需项
  const withExtra = evaluatePreflight({ scan: onlyRecommended, now: NOW, extraPaths: [{ name: 'extra', path: '/opt/x' }] });
  assert.ok(withExtra.errors.some((i) => i.code === 'E_SCAN_INCOMPLETE'));
});

test('V06-PRE-7 recommended/optional/rebuildable/excluded 仅在适当时机告警或提示，不误阻断', () => {
  const state = makeState([
    cand({ path: '/opt/rec', name: 'rec', necessity: 'recommended', coverage: 'uncovered' }),
    cand({ path: '/opt/opt', name: 'opt', necessity: 'optional', coverage: 'uncovered' }),
    cand({ path: '/opt/rebuild', name: 'rebuild', necessity: 'rebuildable', coverage: 'uncovered' }),
    cand({ path: '/opt/excl', name: 'excl', necessity: 'excluded', coverage: 'uncovered' }),
    cand({ path: '/opt/dupe', name: 'dupe', necessity: 'required', coverage: 'duplicate', duplicateOf: '/opt/req' }),
  ]);
  const r = evaluatePreflight({
    scan: state, now: NOW, extraPaths: [{ name: 'req', path: '/opt/req' }],
    policy: { optionalWarn: true, rebuildableWarn: true },
  });
  assert.equal(r.errors.length, 0);
  assert.ok(r.warnings.some((i) => i.code === 'W_RECOMMENDED_UNCOVERED' && i.path === '/opt/rec'));
  assert.ok(r.warnings.some((i) => i.code === 'W_OPTIONAL_UNCOVERED' && i.path === '/opt/opt'));
  assert.ok(r.warnings.some((i) => i.code === 'W_REBUILDABLE_SKIPPED' && i.path === '/opt/rebuild'));
  assert.ok(r.infos.some((i) => i.code === 'I_EXCLUDED_BY_GOVERNANCE' && i.path === '/opt/excl'));
  assert.ok(r.infos.some((i) => i.code === 'I_REQUIRED_DUPLICATE' && i.path === '/opt/dupe'));
  const quiet = evaluatePreflight({ scan: state, now: NOW, extraPaths: [{ name: 'req', path: '/opt/req' }] });
  assert.equal(quiet.warnings.some((i) => i.path === '/opt/opt'), false);
});

test('V06-PRE-8 人工新增/legacy 路径由 extraPaths 检查；tombstone 依赖不阻塞；报告可读', () => {
  const state = makeState([
    cand({ path: '/opt/manual', name: 'manual', origin: 'manual_legacy', lockedFields: ['name', 'path'], necessity: 'required' }),
    cand({ path: '/opt/gone', name: 'gone', necessity: 'required', tombstone: true, excluded: true, exclusionReason: '人工确认不需要' }),
  ], { legacyExtraPaths: [{ name: 'manual', path: '/opt/manual' }] });
  // manual_legacy 路径并未在 server 实际 extraPaths 中 -> 不视为已配置；但保留人工记录本身不作为 req 自动扫描处理? 这里应视为旧配置项不阻断(尚未实际写入)
  const r = evaluatePreflight({ scan: state, now: NOW, extraPaths: [{ name: 'manual', path: '/opt/manual' }] });
  assert.equal(r.blocked, false);
  const text = formatPreflightReport(r);
  assert.match(text, /发现预检：通过/);
  const tombstone = evaluatePreflight({ scan: state, now: NOW, extraPaths: [] });
  assert.ok(tombstone.infos.some((i) => i.code === 'I_EXCLUDED_BY_GOVERNANCE' && i.path === '/opt/gone'));
  assert.equal(tombstone.errors.some((i) => i.path === '/opt/gone'), false);
});

test('V06-PRE-9 SQLite 活动库不因存在路径而声称已覆盖；低置信 config 引用未覆盖仅按必要级处理', () => {
  const state = makeState([
    cand({ path: '/opt/app/query.db', name: 'query', dataType: 'sqlite_db', necessity: 'required', consistency: 'sqlite_online_backup_api', coverage: 'uncovered' }),
    cand({ path: '/opt/cfg-cache', name: 'cache', dataType: 'cache', necessity: 'optional', confidence: 'low', coverage: 'uncovered' }),
  ]);
  const r = evaluatePreflight({ scan: state, now: NOW, extraPaths: [] });
  assert.ok(r.coverage.candidates.find((c) => c.path === '/opt/app/query.db').coverage === 'uncovered');
  assert.ok(r.errors.some((i) => i.code === 'E_SQLITE_SNAPSHOT_REQUIRED' && i.path === '/opt/app/query.db'));
});
