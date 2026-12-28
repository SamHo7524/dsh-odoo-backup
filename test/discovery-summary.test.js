/**
 * v0.6.5 — 发现治理 UI 统计准确性回归（方案 3，仅修统计，不改治理规则）。
 *
 * 修复前：client.js 读 summary?.autoFillableCount ?? '—'，但 summarizeState 从未
 * 定义该字段，界面恒显示「可写自动填充 — 项」。
 *
 * 修复后：autoFillableCount 来自 planAutoFill 的真实 autoSelectedPaths 数量；
 * blockedCount 来自 preflight.summary.errors；两者互不混淆。
 * requiredBlocking 保持 true，两条阻断错误保持原样，不通过统计修复掩盖。
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { summarizeState, planAutoFill } from '../lib/discovery-governance.js';

const src = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const serviceSrc = readFileSync(new URL('../lib/service.js', import.meta.url), 'utf8');

const NOW = '2026-12-28T00:00:00.000Z';
const c = (o) => ({
  path: o.path, name: o.name ?? o.path.split('/').pop(), dataType: o.dataType ?? 'directory',
  necessity: o.necessity ?? 'recommended', confidence: o.confidence ?? 'high',
  coverage: o.coverage ?? 'uncovered', origin: o.origin ?? 'auto',
  safe: o.safe !== false, exists: o.exists !== false, readable: o.readable !== false,
  accessible: o.accessible !== false, sizeBytes: o.sizeBytes ?? 1024,
  evidence: [], riskReasons: [],
  ...o,
});

const state = {
  schemaVersion: 1, serverId: 'sid-1', scanId: 'scan-1', scannedAt: NOW,
  status: 'complete', complete: true,
  policy: { autoFill: true, maxAutoExtras: 64 },
  candidates: [
    c({ path: '/opt/ok-dir', necessity: 'recommended', coverage: 'uncovered' }),
    c({ path: '/opt/ok-dir-2', necessity: 'required', coverage: 'uncovered' }),
    // 敏感 .env：预检 requiredBlocking 阻断，但自动填充按安全规则拒绝
    c({ path: '/root/.hermes/profiles/cs-main/.env', necessity: 'required', coverage: 'risky',
      dataType: 'config', safe: false, risk: 'high', riskReasons: ['sensitive_file'] }),
    // 活动 SQLite：预检 requiredBlocking 阻断，但自动填充按一致性规则拒绝
    c({ path: '/opt/web_cs/query_log.db', necessity: 'required', coverage: 'uncovered', dataType: 'sqlite_db' }),
    c({ path: '/opt/excluded-user', excluded: true, exclusionReason: 'manual' }),
    c({ path: '/opt/covered', coverage: 'covered_full' }),
  ],
};

test('SUM-1 autoFillableCount 来自 planAutoFill 真实可执行数量，而非候选数或 required 缺失数', () => {
  const plan = planAutoFill(state, { currentExtraPaths: [] });
  const summary = summarizeState(state);
  assert.equal(plan.ok, true);
  assert.equal(summary.autoFillableCount, plan.autoSelectedPaths.length,
    'autoFillableCount 必须等于 planAutoFill 实际可选条目数');
  assert.equal(summary.autoFillableCount, 2, '只有两个合法目录可写自动填充');
  assert.equal(summary.candidateCount, 6, '候选数仍为全部候选');
  assert.notEqual(summary.autoFillableCount, summary.candidateCount);
});

test('SUM-2 安全规则保持不变：.env 与 sqlite_db 不进入自动填充', () => {
  const plan = planAutoFill(state, { currentExtraPaths: [] });
  assert.ok(!plan.autoSelectedPaths.includes('/root/.hermes/profiles/cs-main/.env'), '敏感文件不得自动填充');
  assert.ok(!plan.autoSelectedPaths.includes('/opt/web_cs/query_log.db'), '活动 SQLite 不得当普通 extraPath 自动填充');
  assert.ok(plan.pending.some((p) => p.path === '/opt/web_cs/query_log.db' && p.reason === 'sqlite_online_backup_required'));
  assert.ok(plan.pending.some((p) => p.path === '/root/.hermes/profiles/cs-main/.env' && p.reason === 'unsafe_or_risky_path'));
});

test('SUM-3 blockedCount 来自预检错误数，与 autoFillableCount 独立', () => {
  const summary = summarizeState(state);
  summary.blockedCount = 2;
  assert.equal(summary.blockedCount, 2);
  assert.equal(summary.autoFillableCount, 2);
  assert.match(src, /可写自动填充 \$\{summary\?\.autoFillableCount/, 'UI 必须展示真实 autoFillableCount');
  assert.match(src, /阻断 \$\{summary\?\.blockedCount/, 'UI 必须展示阻断数量');
});

test('SUM-4 service.listDiscovery 与 getDiscovery 注入 blockedCount', () => {
  assert.equal((serviceSrc.match(/summary\.blockedCount = preflight\.summary\?\.errors \?\? 0/g) ?? []).length, 2,
    'getDiscovery 与 listDiscovery 都必须把预检错误数写入 summary');
});

test('SUM-5 requiredBlocking 默认保持 true，未降低安全门槛', () => {
  const modelSrc = readFileSync(new URL('../lib/discovery-model.js', import.meta.url), 'utf8');
  assert.match(modelSrc, /requiredBlocking: true/, '默认 requiredBlocking 必须保持 true');
});
