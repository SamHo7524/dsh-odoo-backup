/**
 * v0.6.2 P2 — 分片传输自动重试单测（规格 AC-RETRY-1..7）。
 *
 * 重点两件事：
 *   ① 默认 maxAttempts=1 必须与 v0.6.1 逐字节一致（兼容性是硬约束，不是「差不多」）；
 *   ② SHA 校验失败属于确定性损坏，**不得**重试 —— 否则真实数据损坏会被伪装成
 *      「网络抖了一下」，多花一次完整下载还掩盖问题。
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CT = await import('../lib/chunk-transfer.js');
const C = await import('../lib/chunks.js');

const MiB = 1024 * 1024;

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'v062-rt-'));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

function fixture(total = 2 * MiB) {
  const plan = C.planChunks(total, MiB);
  const data = Buffer.alloc(total, 0x55);
  const chunks = plan.map((p) => ({
    ...p,
    sha256: C.sha256Hex(data.subarray(p.offset, p.offset + p.size)),
    remotePart: `/tmp/a.tar.part${String(p.index).padStart(3, '0')}`,
  }));
  const manifest = C.buildManifest({
    backupId: 'bid-rt', createdAt: '2026-12-25T00:00:00Z',
    serverConfigId: 'srv', remoteTarPath: '/tmp/a.tar', remoteWorkDir: '/tmp/w',
    fileName: 'a.tar', totalBytes: total, fullSha256: C.sha256Hex(data),
    chunkSize: MiB, chunks,
  });
  return { manifest, data, plan };
}

/**
 * 可控 fake scp：failPlan 描述每个 remotePart 前 N 次调用如何失败。
 * 返回 { scp, calls }，calls 记录每次调用的 localPath（用于断言 tmp 名唯一）。
 */
function controlledScp({ data, manifest, failCount = {}, corruptIndex = null, interruptIndex = null } = {}) {
  const calls = [];
  const seen = new Map();
  const scp = async ({ localPath, remotePath }) => {
    calls.push({ localPath, remotePath, at: calls.length });
    const part = manifest.chunks.find((c) => c.remotePart === remotePath);
    if (!part) throw new Error(`未知分片 ${remotePath}`);
    const n = (seen.get(remotePath) ?? 0) + 1;
    seen.set(remotePath, n);
    const budget = failCount[remotePath] ?? failCount[part.index] ?? 0;
    if (n <= budget) throw new Error(`模拟网络中断（第 ${n} 次）`);
    if (corruptIndex === part.index) {
      // 内容损坏：尺寸对、SHA 错 → 确定性故障，不得重试
      const bad = Buffer.alloc(part.size, 0x00);
      await writeFile(localPath, bad);
      return { ok: true };
    }
    if (interruptIndex === part.index && n === 1) {
      await writeFile(localPath, Buffer.from('partial'));
      return { ok: false };
    }
    await writeFile(localPath, data.subarray(part.offset, part.offset + part.size));
    return { ok: true };
  };
  return { scp, calls };
}

test('RT-1 默认配置（maxAttempts=1）与 v0.6.1 一致：一次失败即失败，不 sleep', async () => {
  await withDir(async (dir) => {
    const { manifest, data } = fixture();
    const f = controlledScp({ data, manifest, failCount: { 2: 1 } });
    const sleeps = [];
    const r = await CT.downloadAll({
      dir, manifest, scp: f.scp,
      sleep: async (ms) => { sleeps.push(ms); },
    });
    assert.equal(r.ok, false, '默认不重试，有失败片即 ok=false');
    assert.equal(r.state.chunks[1].status, 'failed');
    assert.equal(r.state.chunks[1].attempts, 1, '默认只尝试一次');
    assert.deepEqual(sleeps, [], '默认配置绝不调用 sleep');
  });
});

test('AC-RETRY-4 重试到成功：attempts 累加，最终状态 verified', async () => {
  await withDir(async (dir) => {
    const { manifest, data } = fixture();
    const f = controlledScp({ data, manifest, failCount: { 2: 2 } });
    const sleeps = [];
    const r = await CT.downloadAll({
      dir, manifest, scp: f.scp,
      chunkRetry: { maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 1000 },
      sleep: async (ms) => { sleeps.push(ms); },
    });
    assert.equal(r.ok, true, '重试 2 次后应成功');
    const c2 = r.state.chunks[1];
    assert.equal(c2.status, 'verified');
    assert.equal(c2.attempts, 3, 'attempts 应等于最后一次成功的尝试号');
    assert.equal(c2.lastError, null, '成功后 lastError 应清空');
    assert.equal(sleeps.length, 2, '两次重试前各等待一次');
  });
});

test('AC-RETRY-2 达到上限后标记 failed，ok=false，attempts==maxAttempts', async () => {
  await withDir(async (dir) => {
    const { manifest, data } = fixture();
    const f = controlledScp({ data, manifest, failCount: { 2: 99 } });
    const sleeps = [];
    const r = await CT.downloadAll({
      dir, manifest, scp: f.scp,
      chunkRetry: { maxAttempts: 4, baseDelayMs: 5, maxDelayMs: 1000 },
      sleep: async (ms) => { sleeps.push(ms); },
    });
    assert.equal(r.ok, false);
    const c2 = r.state.chunks[1];
    assert.equal(c2.status, 'failed');
    assert.equal(c2.attempts, 4, '应尝试满 maxAttempts 次');
    assert.ok(c2.lastError, '必须保留最后一次错误');
    assert.equal(sleeps.length, 3, '4 次尝试之间等待 3 次');
  });
});

test('AC-RETRY-1 指数退避序列且受 maxDelayMs 上限约束', async () => {
  await withDir(async (dir) => {
    const { manifest, data } = fixture();
    const f = controlledScp({ data, manifest, failCount: { 1: 99 } });
    const sleeps = [];
    await CT.downloadAll({
      dir, manifest, scp: f.scp,
      chunkRetry: { maxAttempts: 6, baseDelayMs: 100, maxDelayMs: 300 },
      sleep: async (ms) => { sleeps.push(ms); },
    });
    // 100, 200, 300(封顶), 300, 300 —— 第 3 次起被 maxDelayMs 截断
    assert.deepEqual(sleeps, [100, 200, 300, 300, 300], `退避序列不符：${sleeps}`);
  });
});

test('AC-RETRY-1 backoffDelay 纯函数：基数 0 时恒为 0，不受 attempt 影响', () => {
  assert.equal(CT.backoffDelay(1, { baseDelayMs: 0 }), 0);
  assert.equal(CT.backoffDelay(10, { baseDelayMs: 0 }), 0);
  assert.equal(CT.backoffDelay(1, { baseDelayMs: 50 }), 50);
  assert.equal(CT.backoffDelay(2, { baseDelayMs: 50 }), 100);
  assert.equal(CT.backoffDelay(3, { baseDelayMs: 50 }), 200);
  assert.equal(CT.backoffDelay(5, { baseDelayMs: 50, maxDelayMs: 120 }), 120);
});

test('AC-RETRY-1/2 SHA-256 校验失败不重试（确定性损坏，重试会掩盖真实问题）', async () => {
  await withDir(async (dir) => {
    const { manifest, data } = fixture();
    const f = controlledScp({ data, manifest, corruptIndex: 2 });
    const sleeps = [];
    const r = await CT.downloadAll({
      dir, manifest, scp: f.scp,
      chunkRetry: { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 10 },
      sleep: async (ms) => { sleeps.push(ms); },
    });
    assert.equal(r.ok, false);
    const c2 = r.state.chunks[1];
    assert.equal(c2.status, 'failed');
    assert.equal(c2.attempts, 1, '校验失败必须立即判死，只尝试 1 次');
    assert.match(String(c2.lastError), /SHA|大小/);
    assert.deepEqual(sleeps, [], '确定性故障不进入退避循环');
  });
});

test('AC-RETRY-3 每次重试使用新的唯一 tmp 名，且失败片 tmp 被清理', async () => {
  await withDir(async (dir) => {
    const { manifest, data } = fixture();
    const f = controlledScp({ data, manifest, failCount: { 2: 2 } });
    await CT.downloadAll({
      dir, manifest, scp: f.scp,
      chunkRetry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 10 },
      sleep: async () => {},
    });
    const part2Calls = f.calls.filter((c) => c.remotePath === manifest.chunks[1].remotePart);
    assert.equal(part2Calls.length, 3);
    const paths = new Set(part2Calls.map((c) => c.localPath));
    assert.equal(paths.size, 3, '每次尝试的 tmp 路径必须互不相同（避免 EBUSY）');
    for (const p of paths) {
      // 用生产的 TMP_NAME_RE 断言，而不是测试里另写一份 —— 否则规则漂移测不出来。
      const base = p.split(/[\\/]/).pop();
      assert.equal(CT.TMP_NAME_RE.test(base), true, `tmp 名不符合生产规则：${base}`);
      assert.match(base, /^part002\./, '必须是第 2 片的 tmp');
    }

    // 正式片已落盘，遗留 tmp 不应残留
    const { readdir } = await import('node:fs/promises');
    const left = (await readdir(dir)).filter((n) => n.endsWith('.tmp'));
    assert.deepEqual(left, [], `不应残留 tmp：${left}`);
  });
});

test('AC-RETRY-3 续传命中的已校验片不重下、attempts 保持 0', async () => {
  await withDir(async (dir) => {
    const { manifest, data } = fixture();
    // 先正常下完
    await CT.downloadAll({ dir, manifest, scp: controlledScp({ data, manifest }).scp });
    // 再以重试配置 resume：全部命中，一次 scp 都不该发生
    const f = controlledScp({ data, manifest });
    const sleeps = [];
    const r = await CT.downloadAll({
      dir, manifest, scp: f.scp, resume: true,
      chunkRetry: { maxAttempts: 5, baseDelayMs: 5, maxDelayMs: 10 },
      sleep: async (ms) => { sleeps.push(ms); },
    });
    assert.equal(r.ok, true);
    assert.equal(f.calls.length, 0, '已校验片不得重新下载');
    assert.deepEqual(r.state.chunks.map((c) => c.attempts), [0, 0], '续传命中片 attempts 应为 0');
    assert.deepEqual(sleeps, []);
  });
});

test('AC-RETRY-7 退避等待完全经注入的 sleep 发生：测试用真实计时器也不会等待', async () => {
  await withDir(async (dir) => {
    const { manifest, data } = fixture();
    // 关键：这里故意把退避基数设得很大（baseDelayMs=3000，两次等待共 9 秒）。
    // 若实现绕过注入点、直接 await 真实计时器，本用例就会慢 9 秒以上；
    // 注入的 sleep 立刻返回但仍计数，用来证明等待确实经由注入点发生。
    const waits = [];
    const started = Date.now();
    const f = controlledScp({ data, manifest, failCount: { 2: 2 } });
    const r = await CT.downloadAll({
      dir, manifest, scp: f.scp,
      chunkRetry: { maxAttempts: 3, baseDelayMs: 3000, maxDelayMs: 8000 },
      sleep: async (ms) => { waits.push(ms); }, // 注入 → 不真实等待
    });
    const elapsed = Date.now() - started;

    assert.equal(r.ok, true, '重试后应成功');
    assert.equal(waits.length, 2, '两次重试前各发生一次等待');
    assert.deepEqual(waits, [3000, 6000], `退避序列应经注入点：${waits}`);

    // 若真实 sleep 了 9 秒，elapsed 会远超阈值。给足余量但足以区分。
    assert.ok(elapsed < 2000,
      `退避必须经注入的 sleep（不得真实等待），实际耗时 ${elapsed}ms`);
  });
});

test('AC-RETRY-2 只有失败片重试，成功片不受影响（每片独立计数）', async () => {  await withDir(async (dir) => {
    const { manifest, data } = fixture();
    const f = controlledScp({ data, manifest, failCount: { 2: 1 } });
    const r = await CT.downloadAll({
      dir, manifest, scp: f.scp,
      chunkRetry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 10 },
      sleep: async () => {},
    });
    assert.equal(r.ok, true);
    assert.equal(r.state.chunks[0].attempts, 1, '第 1 片一次成功');
    assert.equal(r.state.chunks[1].attempts, 2, '第 2 片重试一次后成功');
  });
});

test('AC-RETRY-5 downloadAll 返回结构不变（{ ok, reason?, state }）', async () => {
  await withDir(async (dir) => {
    const { manifest, data } = fixture();
    const okRes = await CT.downloadAll({ dir, manifest, scp: controlledScp({ data, manifest }).scp });
    assert.deepEqual(Object.keys(okRes).sort(), ['ok', 'state']);
    assert.equal(okRes.ok, true);

    const dir2 = await mkdtemp(join(tmpdir(), 'v062-rt2-'));
    try {
      const badRes = await CT.downloadAll({
        dir: dir2, manifest, scp: controlledScp({ data, manifest, failCount: { 1: 99 } }).scp,
        chunkRetry: { maxAttempts: 2, baseDelayMs: 0 },
      });
      assert.deepEqual(Object.keys(badRes).sort(), ['ok', 'reason', 'state']);
      assert.equal(typeof badRes.reason, 'string');
    } finally { await rm(dir2, { recursive: true, force: true }); }
  });
});

test('AC-RETRY-6 normalizeChunkRetry：非法配置一律回落到安全默认（不因写错而无限重试）', () => {
  assert.deepEqual(CT.normalizeChunkRetry(undefined), { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 });
  assert.deepEqual(CT.normalizeChunkRetry(null), { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 });
  assert.deepEqual(CT.normalizeChunkRetry({}), { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 });
  assert.deepEqual(CT.normalizeChunkRetry({ maxAttempts: 0 }), { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 });
  assert.deepEqual(CT.normalizeChunkRetry({ maxAttempts: -5 }), { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 });
  assert.deepEqual(CT.normalizeChunkRetry({ maxAttempts: NaN }), { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 });
  assert.equal(CT.normalizeChunkRetry({ maxAttempts: 3 }).maxAttempts, 3);
  assert.equal(CT.normalizeChunkRetry({ maxAttempts: 2.7 }).maxAttempts, 2, '应向下取整');
  assert.equal(CT.normalizeChunkRetry({ maxAttempts: 100000 }).maxAttempts, 100, '上限保护');
  assert.equal(CT.normalizeChunkRetry({ baseDelayMs: -1 }).baseDelayMs, 0);
  assert.equal(CT.normalizeChunkRetry({ baseDelayMs: 250 }).baseDelayMs, 250);
});

test('AC-RETRY-5 默认参数常量稳定（导出值本身就是兼容性契约）', () => {
  assert.equal(CT.DEFAULT_CHUNK_RETRY.maxAttempts, 1);
  assert.equal(CT.DEFAULT_CHUNK_RETRY.baseDelayMs, 0);
  assert.equal(CT.DEFAULT_CHUNK_RETRY.maxDelayMs, 0);
  assert.equal(Object.isFrozen(CT.DEFAULT_CHUNK_RETRY), true, '默认值不得被运行时改写');
});

test('AC-RETRY-1 classifyChunkError：permanent 标记决定是否可重试', () => {
  assert.equal(CT.classifyChunkError(new Error('网络中断')).retryable, true);
  assert.equal(CT.classifyChunkError(new Error('网络中断')).permanent, false);
  const perm = new Error('分片 SHA-256 不符');
  perm.permanent = true;
  assert.equal(CT.classifyChunkError(perm).retryable, false);
  assert.equal(CT.classifyChunkError(perm).permanent, true);
});

test('AC-RETRY-6 传输中断返回 ok:false 也算可重试（r.ok === false 分支）', async () => {
  await withDir(async (dir) => {
    const { manifest, data } = fixture();
    const f = controlledScp({ data, manifest, interruptIndex: 1 });
    const sleeps = [];
    const r = await CT.downloadAll({
      dir, manifest, scp: f.scp,
      chunkRetry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 10 },
      sleep: async (ms) => { sleeps.push(ms); },
    });
    assert.equal(r.ok, true, '传输中断后可重试成功');
    assert.equal(r.state.chunks[0].attempts, 2);
    assert.equal(sleeps.length, 1);
  });
});
