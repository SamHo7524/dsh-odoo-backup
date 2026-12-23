import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COVERAGE, COVERAGE_STATES, NECESSITY_LEVELS, normalizePolicy, auditPathSafety,
  normalizeCandidate, coverageOf, markPhysicalDuplicates, coverageSummary,
} from '../lib/discovery-model.js';

test('V060-MOD-1 覆盖状态八种与必要级别枚举冻结', () => {
  assert.equal(COVERAGE_STATES.length, 8);
  assert.deepEqual(NECESSITY_LEVELS, ['required', 'recommended', 'optional', 'rebuildable', 'excluded']);
  assert.equal(Object.isFrozen(COVERAGE), true);
});

test('V060-MOD-2 安全审核拒绝 /proc /sys /dev /run /tmp 缓存日志与敏感文件', () => {
  for (const p of ['/proc/x', '/sys/a', '/dev/null', '/run/lock', '/tmp/x', '/var/tmp/a', '/root/.hermes/cache/x', '/var/log/odoo.log', '/root/.env']) {
    const r = auditPathSafety(p);
    assert.equal(r.safe, false, p);
    assert.ok(r.reasons.length > 0, p);
  }
  for (const p of ['/root/Documents/Obsidian Vault', '/opt/web_cs', '/opt/1panel/apps/odoo/odoo19/data']) {
    assert.equal(auditPathSafety(p).safe, true, p);
  }
});

test('V060-MOD-3 normalizeCandidate 保留独立维度与未知证据', () => {
  const c = normalizeCandidate({
    path: '/opt/web_cs/', dataType: 'application', necessity: 'required',
    confidence: 'medium', exists: true, readable: true, physicalId: 'dev:1:ino:2',
    evidence: [{ source: 'docker_mount', detail: '/opt/web_cs' }],
  }, { now: '2026-01-01T00:00:00Z', scanId: 'scan-1' });
  assert.equal(c.path, '/opt/web_cs');
  assert.equal(c.necessity, 'required');
  assert.equal(c.confidence, 'medium');
  assert.equal(c.coverage, 'unknown');
  assert.equal(c.origin, 'auto');
  assert.equal(c.scanId, 'scan-1');
  assert.equal(c.firstSeenAt, '2026-01-01T00:00:00Z');
  const risky = normalizeCandidate({ path: '/proc/meminfo', necessity: 'required' });
  assert.equal(risky.coverage, 'risky');
  assert.equal(risky.safe, false);
});

test('V060-MOD-4 覆盖判定 fail-closed：不完整扫描/权限/缺失/重复/风险', () => {
  assert.equal(coverageOf({ scanComplete: false, covered: 'full' }), 'unknown');
  assert.equal(coverageOf({ exists: false, covered: 'full' }), 'missing');
  assert.equal(coverageOf({ accessible: false }), 'permission_denied');
  assert.equal(coverageOf({ duplicateOf: '/a' }), 'duplicate');
  assert.equal(coverageOf({ risky: true, exists: true, covered: 'full' }), 'risky');
  assert.equal(coverageOf({ exists: true, covered: 'full' }), 'covered_full');
  assert.equal(coverageOf({ exists: true, covered: 'partial' }), 'covered_partial');
  assert.equal(coverageOf({ exists: true }), 'uncovered');
});

test('V060-MOD-5 物理重复检测只信物理标识/realpath，不凭父子或同名', () => {
  const list = markPhysicalDuplicates([
    { path: '/a', physicalId: '1:2', coverage: 'covered_full' },
    { path: '/long/a', physicalId: '1:2', coverage: 'uncovered' },
    { path: '/b', physicalId: '1:3', coverage: 'uncovered' },
  ]);
  assert.equal(list[0].duplicateOf, null);
  assert.equal(list[1].duplicateOf, '/a');
  assert.equal(list[1].coverage, 'duplicate');
  assert.equal(list[2].coverage, 'uncovered');
  const counts = coverageSummary(list);
  assert.equal(counts.covered_full, 1);
  assert.equal(counts.duplicate, 1);
});

test('V060-MOD-6 默认策略为保守服务器级配置，不沿用 MAX_EXTRAS=8', () => {
  const p = normalizePolicy({});
  assert.equal(p.maxAutoExtras, 64);
  assert.notEqual(p.maxAutoExtras, 8);
  assert.equal(p.autoFill, true);
  assert.equal(p.allowRebuildable, false);
  assert.equal(normalizePolicy({ maxAutoExtras: -1, autoFill: false }).maxAutoExtras, 64);
  assert.equal(normalizePolicy({ autoFill: false }).autoFill, false);
});
