import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDiscoveryStore, DiscoveryStoreError } from '../lib/discovery-store.js';

const SID_A = '11111111-2222-4333-8444-555555555555';
const SID_B = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

async function withRoot(fn) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-v060-discovery-store-'));
  try { return await fn(root); } finally { await rm(root, { recursive: true, force: true }); }
}

function stateFor(serverId, over = {}) {
  return {
    serverId, schemaVersion: '1.0', scanId: 's1', complete: true,
    candidates: [{ path: '/opt/data', name: 'data', coverage: 'uncovered' }],
    policy: { maxAutoExtras: 64 }, updatedAt: '2026-12-24T00:00:00.000Z', ...over,
  };
}

test('V06-STORE-1 按 serverId 隔离保存/读取；非法 serverId 拒绝路径穿越', async () => {
  await withRoot(async (root) => {
    const store = createDiscoveryStore({ root });
    await store.saveState(SID_A, stateFor(SID_A, { candidates: [{ path: '/a' }] }));
    await store.saveState(SID_B, stateFor(SID_B, { candidates: [{ path: '/b' }] }));
    assert.equal((await store.loadState(SID_A)).candidates[0].path, '/a');
    assert.equal((await store.loadState(SID_B)).candidates[0].path, '/b');
    assert.equal(await store.loadState('33333333-4444-4555-8666-777777777777'), null);
    assert.notEqual(store.pathsFor(SID_A).dir, store.pathsFor(SID_B).dir);
    for (const bad of ['../escape', 'a/b', 'a\\b', '', '.', '..', 'x'.repeat(129), 'has space']) {
      assert.throws(() => store.pathsFor(bad), (e) => e instanceof DiscoveryStoreError && e.code === 'E_INVALID_SERVER_ID');
    }
    assert.equal(await store.saveState(SID_A, stateFor(SID_B)).then(() => 'nope', (e) => e.code), 'E_STATE_SERVER_MISMATCH');
    assert.equal(await store.loadState(SID_A).then((s) => s.serverId), SID_A);
  });
});

test('V06-STORE-2 原子写：无残留 .tmp，损坏 state 应 fail-closed，而 inquiry 返回错误不静默当空', async () => {
  await withRoot(async (root) => {
    const store = createDiscoveryStore({ root });
    await store.saveState(SID_A, stateFor(SID_A));
    const dir = store.pathsFor(SID_A).dir;
    assert.deepEqual((await readdir(dir)).filter((n) => n.endsWith('.tmp')), []);
    await store.saveState(SID_A, stateFor(SID_A, { scanId: 's2', candidates: [] }));
    assert.equal((await store.loadState(SID_A)).scanId, 's2');
    await writeFile(store.pathsFor(SID_A).stateFile, '{broken', 'utf8');
    await assert.rejects(store.loadState(SID_A), (e) => e instanceof DiscoveryStoreError && e.code === 'E_STATE_CORRUPT');
    assert.deepEqual((await readdir(dir)).filter((n) => n.endsWith('.tmp')), []);
  });
});

test('V06-STORE-3 每次扫描尝试都保留（含失败/不完整），snapshot 只接受完整扫描', async () => {
  await withRoot(async (root) => {
    const store = createDiscoveryStore({ root });
    const okScan = { scanId: 's-ok', complete: true, candidates: [], adapters: [] };
    const badScan = { scanId: 's-bad', complete: false, candidates: [], errors: [{ code: 'E_ADAPTER_FAILED' }] };
    await store.saveAttempt(SID_A, okScan, { now: '2026-12-24T00:00:01.000Z' });
    await store.saveAttempt(SID_A, badScan, { now: '2026-12-24T00:00:02.000Z' });
    const attempts = await store.listAttempts(SID_A);
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].scanId, 's-bad');
    assert.equal(attempts[0].complete, false);
    assert.equal(attempts[1].scanId, 's-ok');
    await store.saveSnapshot(SID_A, okScan, { now: '2026-12-24T00:00:03.000Z' });
    assert.equal((await store.listSnapshots(SID_A)).length, 1);
    await assert.rejects(
      store.saveSnapshot(SID_A, badScan, { now: '2026-12-24T00:00:04.000Z' }),
      (e) => e instanceof DiscoveryStoreError && e.code === 'E_INCOMPLETE_SNAPSHOT',
    );
    assert.equal((await store.listSnapshots(SID_A)).length, 1);
    // 新完整快照写新文件，不覆盖旧完整快照
    await store.saveSnapshot(SID_A, { scanId: 's-ok2', complete: true, candidates: [] });
    assert.deepEqual(await store.listSnapshots(SID_A), ['s-ok.json', 's-ok2.json']);
    // 其他 serverId 看不到
    assert.equal((await store.listSnapshots(SID_B)).length, 0);
    assert.equal((await store.listAttempts(SID_B)).length, 0);
  });
});

test('V06-STORE-4 scanId 清洗防止路径逃逸；snapshot 读取校验 serverId', async () => {
  await withRoot(async (root) => {
    const store = createDiscoveryStore({ root });
    const files = await readdir(root, { recursive: true });
    assert.ok(Array.isArray(files));
    await store.saveSnapshot(SID_A, { scanId: '../../evil', complete: true, candidates: [] });
    const names = await store.listSnapshots(SID_A);
    assert.equal(names.length, 1);
    assert.equal(names[0].includes('..'), false);
    assert.equal(names[0].includes('/'), false);
    const snap = await store.loadSnapshot(SID_A);
    assert.equal(snap.scanId, '../../evil');
    assert.equal(snap.serverId, SID_A);
    assert.equal(await store.loadSnapshot(SID_B), null);
    await assert.rejects(store.saveSnapshot(SID_A, { scanId: '', complete: true }), (e) => e.code === 'E_INVALID_SCAN_ID');
  });
});

test('V06-STORE-5 审计追加日志保序、按 serverId 隔离、损坏行不阻断有效记录', async () => {
  await withRoot(async (root) => {
    const store = createDiscoveryStore({ root });
    await store.appendAudit(SID_A, { action: 'add', path: '/opt/a', at: '2026-12-24T00:00:01.000Z' });
    await store.appendAudit(SID_A, { action: 'exclude', path: '/opt/b', reason: 'test' });
    await store.appendAudit(SID_B, { action: 'add', path: '/opt/b' });
    const a = await store.readAudit(SID_A);
    assert.deepEqual(a.map((x) => x.action), ['add', 'exclude']);
    assert.equal(a[0].serverId, SID_A);
    assert.equal((await store.readAudit(SID_B)).length, 1);
    await writeFile(store.pathsFor(SID_A).auditFile, `${JSON.stringify({ action: 'add', serverId: SID_A })}\nnot-json\n`, 'utf8');
    const lines = await store.readAudit(SID_A);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].action, 'add');
  });
});

test('V06-STORE-6 并拍写入串行化：同一 server 并发 saveState 不产生损坏/残留 tmp', async () => {
  await withRoot(async (root) => {
    const store = createDiscoveryStore({ root });
    await Promise.all(Array.from({ length: 8 }, (_, i) => store.saveState(SID_A, stateFor(SID_A, { scanId: `s${i}`, candidates: [{ path: `/p${i}` }] }))));
    const loaded = await store.loadState(SID_A);
    assert.ok(['s0', 's1', 's2', 's3', 's4', 's5', 's6', 's7'].includes(loaded.scanId));
    const raw = await readFile(store.pathsFor(SID_A).stateFile, 'utf8');
    assert.doesNotThrow(() => JSON.parse(raw));
    assert.deepEqual((await readdir(store.pathsFor(SID_A).dir)).filter((n) => n.endsWith('.tmp')), []);
  });
});
