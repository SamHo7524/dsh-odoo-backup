/**
 * v0.6.2 P1 — 明文残留安全清理单测（规格 AC-CLEAN-1..8）。
 *
 * 这个模块做的是**不可撤销的删除**，所以测试的重点不是「删掉了没有」，
 * 而是「有没有删掉不该删的东西」。注入 rm 让每个用例都能断言完整的删除清单，
 * 而不是只看最终目录长什么样。
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtemp, mkdir, writeFile, rm, stat, symlink, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const CL = await import('../lib/backup-cleanup.js');
const C = await import('../lib/chunks.js');
const CT = await import('../lib/chunk-transfer.js');

const MiB = 1024 * 1024;

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'v062-cl-'));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

const sha = (b) => createHash('sha256').update(b).digest('hex');

/** 造一个 2 片的 manifest（总 2 MiB），并返回各片真实内容。 */
function fixture(total = 2 * MiB) {
  const plan = C.planChunks(total, MiB);
  const data = Buffer.alloc(total, 0x42);
  const chunks = plan.map((p) => ({
    ...p,
    sha256: sha(data.subarray(p.offset, p.offset + p.size)),
    remotePart: `/tmp/a.tar.part${String(p.index).padStart(3, '0')}`,
  }));
  const manifest = C.buildManifest({
    backupId: 'bid-clean', createdAt: '2026-12-25T00:00:00Z',
    serverConfigId: 'srv', remoteTarPath: '/tmp/a.tar', remoteWorkDir: '/tmp/w',
    fileName: 'odoo-backup-x.tar', totalBytes: total, fullSha256: sha(data),
    chunkSize: MiB, chunks,
  });
  return { manifest, data, plan };
}

/**
 * 在任务目录写入「一次成功任务」的完整残留集。
 * tmp 名**由生产生成器 tmpPathFor 产出**，不手写常量 —— 手写的
 * `part001.a1b2c3.tmp` 只有 6 位十六进制，即使 TMP_RE 写错也能匹配上，
 * 正是这种假阳性让 v0.6.2 初版的「随机部分位数写死」缺陷溜过了一轮测试。
 */
async function seedTaskDir(dir, manifest, data) {
  const { tmpPathFor } = await import('../lib/chunk-transfer.js');
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest));
  await writeFile(join(dir, 'completed.json'), JSON.stringify({ completed: true }));
  await writeFile(join(dir, 'transfer-state.json'), JSON.stringify({ status: 'downloaded' }));
  for (const c of manifest.chunks) {
    const buf = data.subarray(c.offset, c.offset + c.size);
    await writeFile(join(dir, `part${String(c.index).padStart(3, '0')}`), buf);
  }
  await writeFile(tmpPathFor(dir, 1), Buffer.from('half')); // 真实位数的残留 tmp
  await writeFile(join(dir, 'assembled.tar.tmp'), Buffer.from('assembly'));
  await writeFile(join(dir, 'odoo-backup-x.tar'), data);
  // 最终加密包与恢复所需文件
  await writeFile(join(dir, 'odoo-backup-x.tar.enc'), Buffer.from('ENCRYPTED-CONTENT'));
}

const recorder = () => {
  const calls = [];
  return {
    calls,
    rm: async (p) => { calls.push(p); await rm(p, { force: true }); },
    names: () => calls.map((p) => p.split(/[\\/]/).pop()),
  };
};

test('TC-CL-1/TC-CL-4 成功清理：分片 + .tmp + 明文 tar 被删，元数据与 .enc 保留', async () => {
  await withDir(async (dir) => {
    const { manifest, data } = fixture();
    await seedTaskDir(dir, manifest, data);
    const rec = recorder();

    const r = await CL.cleanupTaskPlaintext({ dir, manifest, rm: rec.rm });

    assert.equal(r.ok, true, `清理应成功：${JSON.stringify(r.failed)}`);
    assert.equal(r.status, 'done');
    assert.deepEqual(r.failed, []);

    // 被删的正是白名单三类（tmp 名用生产规则识别，不写死具体随机串）
    const names = rec.names();
    const tmpDeleted = names.filter((n) => /^part001\..+\.tmp$/.test(n));
    assert.equal(tmpDeleted.length, 1, `第 1 片残留 tmp 必须被删：${names}`);
    assert.deepEqual(
      names.filter((n) => !/\.tmp$/.test(n) || n === 'assembled.tar.tmp').sort(),
      ['assembled.tar.tmp', 'odoo-backup-x.tar', 'part001', 'part002'].sort(),
      `删除清单不符：${names}`,
    );

    // 该保留的确实还在
    for (const keep of ['manifest.json', 'completed.json', 'transfer-state.json', 'odoo-backup-x.tar.enc']) {
      await stat(join(dir, keep)); // 不存在会抛错
    }
    // 该删的确实没了
    for (const gone of ['part001', 'part002', 'odoo-backup-x.tar', 'assembled.tar.tmp']) {
      await assert.rejects(() => stat(join(dir, gone)), `应已删除：${gone}`);
    }
    // 任务目录本身必须还在（AC-CLEAN-7：不递归删除任务根）
    assert.equal((await stat(dir)).isDirectory(), true);
  });
});

test('TC-CL-5 清理不删除 .tar.enc（AC-CLEAN-5，即使 manifest 被污染也不碰加密产物）', async () => {
  await withDir(async (dir) => {
    const { manifest, data } = fixture();
    // 恶意/损坏的 manifest：把 fileName 指向加密包
    const polluted = { ...manifest, fileName: 'odoo-backup-x.tar.enc' };
    await seedTaskDir(dir, manifest, data);
    const rec = recorder();

    const r = await CL.cleanupTaskPlaintext({ dir, manifest: polluted, rm: rec.rm });

    assert.equal(rec.names().includes('odoo-backup-x.tar.enc'), false,
      '加密产物绝不能出现在删除清单里');
    await stat(join(dir, 'odoo-backup-x.tar.enc'));
    // 被拒绝的候选要如实记录，不能静默当作成功
    assert.equal(r.ok, false);
    assert.ok(r.failed.some((f) => f.name === 'odoo-backup-x.tar.enc'));
  });
});

test('TC-CL-7b 白名单外文件一律保留（AC-CLEAN-8 核心安全边界）', async () => {
  await withDir(async (dir) => {
    const { manifest, data } = fixture();
    await seedTaskDir(dir, manifest, data);
    // 用户自己放进任务目录的文件 / 历史产物 / 未知 .tmp
    // 注意 out-of-range 的 tmp 用**真实位数**（12 位十六进制），否则它可能因为
    // 格式本身就不匹配而被保留，让「索引越界」这条边界被假阳性掩盖。
    const outsiders = [
      'notes.txt',
      'odoo-backup-OLD.tar',
      'part003',                 // 不在本 manifest 的分片索引
      'part009.deadbeefcafe.tmp', // 索引越界：格式合法但非本任务分片
      'random.tmp',              // 不符合分片 tmp 命名规则
      'important.dat',
    ];
    for (const n of outsiders) await writeFile(join(dir, n), Buffer.from('KEEP-ME'));
    const rec = recorder();

    await CL.cleanupTaskPlaintext({ dir, manifest, rm: rec.rm });

    for (const n of outsiders) {
      assert.equal(rec.names().includes(n), false, `不得删除白名单外文件：${n}`);
      const st = await stat(join(dir, n));
      assert.equal(st.isFile(), true, `文件应仍存在：${n}`);
      assert.equal(await readFile(join(dir, n), 'utf8'), 'KEEP-ME');
    }
  });
});

test('TC-CL-7d 非 hex 的 tmp 变体不被识别为本任务产物（规则只认纯十六进制随机段）', async () => {
  await withDir(async (dir) => {
    const { manifest, data } = fixture();
    await seedTaskDir(dir, manifest, data);
    // 形似但不是生产生成器产出的名字：大写 hex、夹带非 hex 字符、下划线
    const lookalikes = [
      'part001.ABCDEF123456.tmp',
      'part001.zzzzzzzzzzzz.tmp',
      'part001.123456_abcdef.tmp',
      'part001.tmp',
      'part001.0123456789abcdef01234.tmp', // 超长随机段（>64）
    ];
    for (const n of lookalikes) await writeFile(join(dir, n), Buffer.from('KEEP-ME'));
    const rec = recorder();

    await CL.cleanupTaskPlaintext({ dir, manifest, rm: rec.rm });

    for (const n of lookalikes) {
      assert.equal(rec.names().includes(n), false, `形似 tmp 的文件不得删除：${n}`);
    }
    // 反向确认：合法位数的 tmp 仍然会被识别（否则本节只是证明了「什么都不删」）
    assert.equal(CT.TMP_NAME_RE.test('part001.0123456789ab.tmp'), true, '合法 tmp 名必须被识别');
    assert.equal(CT.TMP_NAME_RE.test('part001.0123456789abcdef01234.tmp'), false, '超长随机段不属于本任务产物');
  });
});

test('TC-CL-3/TC-CL-6 单文件删除失败不阻断其余，失败明细汇总（顺序：分片/tmp 先于 tar）', async () => {
  await withDir(async (dir) => {
    const { manifest, data } = fixture();
    await seedTaskDir(dir, manifest, data);

    const order = [];
    const rmFailsOn2 = async (p) => {
      const name = p.split(/[\\/]/).pop();
      order.push(name);
      if (name === 'part002') throw new Error('模拟 EBUSY：文件被占用');
      await rm(p, { force: true });
    };

    const r = await CL.cleanupTaskPlaintext({ dir, manifest, rm: rmFailsOn2 });

    assert.equal(r.ok, false, '有失败项时不得自称 ok');
    assert.equal(r.status, 'partial', '部分成功应为 partial');
    assert.equal(r.failed.length, 1);
    assert.equal(r.failed[0].name, 'part002');
    assert.match(r.failed[0].reason, /EBUSY/);
    assert.match(String(r.lastError), /EBUSY/);

    // 失败项没被删，其余照常删除（不阻断）
    await stat(join(dir, 'part002'));
    await assert.rejects(() => stat(join(dir, 'part001')));
    await assert.rejects(() => stat(join(dir, 'odoo-backup-x.tar')));

    // 顺序：明文 tar 必须排在所有分片与 .tmp 之后（AC-CLEAN-6）
    const tarIdx = order.indexOf('odoo-backup-x.tar');
    const chunkIdxs = order.map((n, i) => (/^part\d{3}$/.test(n) ? i : -1)).filter((i) => i >= 0);
    const tmpIdxs = order.map((n, i) => (/\.tmp$/.test(n) ? i : -1)).filter((i) => i >= 0);
    assert.ok(tarIdx > Math.max(...chunkIdxs), '明文 tar 应在分片之后删除');
    if (tmpIdxs.length) assert.ok(tarIdx > Math.max(...tmpIdxs), '明文 tar 应在 .tmp 之后删除');
  });
});

test('TC-CL-7 只删任务目录内构造路径，不递归删除任务根（注入 rm 断言全部路径）', async () => {
  await withDir(async (dir) => {
    const { manifest, data } = fixture();
    await seedTaskDir(dir, manifest, data);
    const rec = recorder();

    await CL.cleanupTaskPlaintext({ dir, manifest, rm: rec.rm });

    const { resolve } = await import('node:path');
    const root = resolve(dir);
    for (const p of rec.calls) {
      const abs = resolve(p);
      assert.notEqual(abs, root, '绝不允许删除任务目录本身');
      assert.ok(abs.startsWith(root), `删除路径必须位于任务目录内：${abs}`);
    }
  });
});

test('AC-CLEAN-8 大小不符的文件被视为非本任务产物，保留并记录', async () => {
  await withDir(async (dir) => {
    const { manifest, data } = fixture();
    await seedTaskDir(dir, manifest, data);
    // 同名但内容不同（更短）→ 不是本任务产物
    await writeFile(join(dir, 'part002'), Buffer.from('not-the-real-chunk'));
    const rec = recorder();

    const r = await CL.cleanupTaskPlaintext({ dir, manifest, rm: rec.rm });

    assert.equal(rec.names().includes('part002'), false, '大小不符的分片不得删除');
    assert.ok(r.failed.some((f) => f.name === 'part002' && /大小不符/.test(f.reason)));
    await stat(join(dir, 'part002'));
  });
});

test('AC-CLEAN-8 大小相同但 SHA 不符的分片被视为非本任务产物，保留', async () => {
  await withDir(async (dir) => {
    const { manifest, data } = fixture();
    await seedTaskDir(dir, manifest, data);
    // 同尺寸、不同内容：只有 SHA 能识别
    const wrong = Buffer.alloc(manifest.chunks[1].size, 0x43);
    assert.equal(wrong.length, manifest.chunks[1].size);
    await writeFile(join(dir, 'part002'), wrong);
    const rec = recorder();

    const r = await CL.cleanupTaskPlaintext({ dir, manifest, rm: rec.rm });

    assert.equal(rec.names().includes('part002'), false, 'SHA 不符的分片不得删除');
    assert.ok(r.failed.some((f) => f.name === 'part002' && /SHA-256/.test(f.reason)));
  });
});

test('AC-CLEAN-8 符号链接一律保留（不猜测链接目标归属）', async (t) => {
  await withDir(async (dir) => {
    const { manifest, data } = fixture();
    await seedTaskDir(dir, manifest, data);
    // 把 part002 换成指向外部文件的符号链接（大小/SHA 都可能碰巧一致）
    const outside = join(dir, '..', `outside-${Date.now()}.bin`);
    await writeFile(outside, data.subarray(manifest.chunks[1].offset, manifest.chunks[1].offset + manifest.chunks[1].size));
    try {
      await rm(join(dir, 'part002'), { force: true });
      try {
        await symlink(outside, join(dir, 'part002'));
      } catch (e) {
        // Windows 创建符号链接需要 SeCreateSymbolicLinkPrivilege 或开发者模式。
        // 环境不支持时明确跳过，不把「测不了」伪装成「测过了」。
        if (e?.code === 'EPERM' || e?.code === 'EACCES') {
          t.skip(`当前环境不允许创建符号链接（${e.code}），跳过该用例`);
          return;
        }
        throw e;
      }
      const rec = recorder();

      const r = await CL.cleanupTaskPlaintext({ dir, manifest, rm: rec.rm });

      assert.equal(rec.names().includes('part002'), false, '符号链接不得删除');
      assert.ok(r.failed.some((f) => f.name === 'part002' && /符号链接/.test(f.reason)));
      // 链接目标更不能被删
      await stat(outside);
    } finally {
      await rm(outside, { force: true });
    }
  });
});

test('AC-CLEAN-7 缺少 manifest 时拒绝清理（fail-closed，不猜）', async () => {
  await withDir(async (dir) => {
    const { data } = fixture();
    await writeFile(join(dir, 'odoo-backup-x.tar'), data);
    const rec = recorder();

    const r = await CL.cleanupTaskPlaintext({ dir, manifest: null, rm: rec.rm });
    assert.equal(r.ok, false);
    assert.equal(r.status, 'failed');
    assert.equal(rec.calls.length, 0, '没有可信 manifest 就一个文件都不许删');
    await stat(join(dir, 'odoo-backup-x.tar'));
  });
});

test('AC-CLEAN-7 幂等：重复清理不报错（第二次无候选可删）', async () => {
  await withDir(async (dir) => {
    const { manifest, data } = fixture();
    await seedTaskDir(dir, manifest, data);

    const r1 = await CL.cleanupTaskPlaintext({ dir, manifest });
    assert.equal(r1.status, 'done');
    const r2 = await CL.cleanupTaskPlaintext({ dir, manifest });
    assert.equal(r2.status, 'done', '已清理干净后再跑一次应当仍成功');
    assert.deepEqual(r2.removed, []);
  });
});

test('TC-CL-7c 远端清理脚本只按精确文件名删除，不含无约束通配递归', () => {
  const script = CL.buildRemoteCleanupScript();
  // 不允许 "$O".part* / "$W"* 这类通配删除
  assert.ok(!/\$O"\.part\*/.test(script), '禁止对分片使用通配符删除');
  assert.ok(!/rm\s+-rf\s+"\$[A-Z]"?\*/.test(script), '禁止无约束通配递归删除');
  // 必须逐片验证 SHA 后按精确名删除
  assert.match(script, /sha256sum/);
  assert.match(script, /printf "%s\.part%03d"/);
  // 必须先验证后删除：sha 校验出现在第一次 rm 之前
  assert.ok(script.indexOf('sha256sum') < script.indexOf('rm -f'), '必须先验证后删除');
});

test('AC-CLEAN-8 远端清理在归属校验缺失时拒绝执行（一个文件都不删）', async () => {
  const calls = [];
  const exec = async () => { calls.push('exec'); return { stdout: '===CLEANUP_OK===', stderr: '' }; };

  for (const bad of [
    { workDir: '', tarPath: '/tmp/a.tar', chunkCount: 1, chunkShas: ['a'.repeat(64)], expectedBytes: 1 },
    { workDir: '/tmp/w', tarPath: '', chunkCount: 1, chunkShas: ['a'.repeat(64)], expectedBytes: 1 },
    { workDir: '/tmp/w', tarPath: '/tmp/a.tar', chunkCount: 0, chunkShas: [], expectedBytes: 1 },
    { workDir: '/tmp/w', tarPath: '/tmp/a.tar', chunkCount: 2, chunkShas: ['a'.repeat(64)], expectedBytes: 1 },
    { workDir: '/tmp/w', tarPath: '/tmp/a.tar', chunkCount: 1, chunkShas: ['nope'], expectedBytes: 1 },
    { workDir: '/tmp/w', tarPath: '/tmp/a.tar', chunkCount: 1, chunkShas: ['a'.repeat(64)], expectedBytes: 0 },
    // v0.6.2 加固：缺 tar SHA 或缺任务归属凭证、路径含换行一律拒绝
    { workDir: '/tmp/odoo-backup-20261226-120000', tarPath: '/tmp/odoo-backup-20261226-120000.tar', chunkCount: 1, chunkShas: ['a'.repeat(64)], expectedBytes: 1 },
    { workDir: '/tmp/odoo-backup-20261226-120000', tarPath: '/tmp/odoo-backup-20261226-120000.tar', chunkCount: 1, chunkShas: ['a'.repeat(64)], expectedBytes: 1, tarSha256: 'b'.repeat(64) },
    { workDir: '/tmp/odoo-backup-20261226-120000\n/tmp/evil', tarPath: '/tmp/odoo-backup-20261226-120000.tar', chunkCount: 1, chunkShas: ['a'.repeat(64)], expectedBytes: 1, tarSha256: 'b'.repeat(64), nonce: 'c'.repeat(32) },
  ]) {
    const r = await CL.cleanupRemoteTaskFiles({ ...bad, exec });
    assert.equal(r.ok, false, `应拒绝：${JSON.stringify(bad)}`);
    assert.ok(r.reason);
  }
  assert.equal(calls.length, 0, '校验不通过时不得发出任何远端命令');
});

test('AC-CLEAN-8 远端清理在脚本中止（验证失败）时不报成功', async () => {
  const exec = async () => ({ stdout: '', stderr: 'REJECT part sha mismatch: /tmp/a.tar.part001' });
  const r = await CL.cleanupRemoteTaskFiles({
    workDir: '/tmp/odoo-backup-1', tarPath: '/tmp/odoo-backup-1.tar',
    chunkCount: 1, chunkShas: ['a'.repeat(64)], expectedBytes: 1024,
    tarSha256: 'b'.repeat(64), nonce: 'c'.repeat(32), exec,
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /sha mismatch|中止/);
});

test('AC-CLEAN-8 远端清理通过时返回验证与尝试记录', async () => {
  let stdinSeen = '';
  const exec = async (_server, _script, opts) => {
    stdinSeen = opts.stdin;
    return { stdout: '===CLEANUP_OK===\n', stderr: '' };
  };
  const r = await CL.cleanupRemoteTaskFiles({
    workDir: '/tmp/odoo-backup-1', tarPath: '/tmp/odoo-backup-1.tar',
    chunkCount: 2, chunkShas: ['a'.repeat(64), 'b'.repeat(64)], expectedBytes: 2048,
    tarSha256: 'd'.repeat(64), nonce: 'e'.repeat(32), exec,
  });
  assert.equal(r.ok, true);
  assert.equal(r.verified.chunkCount, 2);
  assert.deepEqual(r.attempted, ['verify:workdir', 'verify:tar', 'verify:parts', 'delete:parts', 'delete:tar', 'delete:workdir']);
  // stdin 里必须带上每片 SHA，供远端逐片比对
  assert.ok(stdinSeen.includes('a'.repeat(64)));
  assert.ok(stdinSeen.includes('b'.repeat(64)));
  // stdin 里必须带上 tar SHA 与任务归属凭证
  assert.ok(stdinSeen.includes('d'.repeat(64)));
  assert.ok(stdinSeen.includes('e'.repeat(32)));
});

// ---------------------------------------------------------------------------
// 小文件（未分片）远端清理：AC-CLEAN-8 要求的同等归属守卫。
// 这一组守的是「一条路径有守卫、另一条没有」的回归 —— 该缺口真实存在过：
// 小文件路径曾用 `rm -rf "$W"; rm -f "$O" "$O".part*`，无任何归属校验。
// ---------------------------------------------------------------------------

test('AC-CLEAN-8 小文件清理脚本与分片脚本共用同一份归属守卫，且不含通配删除', () => {
  const small = CL.buildRemoteSingleFileCleanupScript();
  const chunked = CL.buildRemoteCleanupScript();

  // 守卫必须一致：小文件路径不得比切片路径弱
  for (const guard of [
    /case "\$W" in \/tmp\/\*\)/,
    /REJECT workdir parent not task root/,
    /REJECT workdir not task-owned/,
    /REJECT symlink workdir/,
    /REJECT symlink tar/,
    /REJECT tar size mismatch/,
    /REJECT tar outside task root/,
  ]) {
    assert.match(small, guard, `小文件脚本缺少守卫 ${guard}`);
    assert.match(chunked, guard, `分片脚本缺少守卫 ${guard}`);
  }

  // 禁止通配删除分片（旧命令的 `"$O".part*`）
  assert.ok(!/"\$O"\.part\*/.test(small), '禁止对分片使用通配符删除');
  assert.ok(!/part\*/.test(small), '小文件脚本不应出现任何 part* 通配');
  // 必须先验证后删除
  assert.ok(small.indexOf('REJECT') < small.indexOf('rm -f'), '必须先验证后删除');
  assert.match(small, /===CLEANUP_OK===/);
});

test('AC-CLEAN-8 小文件清理：入参缺归属信息时拒绝，且不发出远端命令', async () => {
  const calls = [];
  const exec = async () => { calls.push('exec'); return { stdout: '===CLEANUP_OK===' }; };
  for (const bad of [
    { workDir: '', tarPath: '/tmp/a.tar', expectedBytes: 1 },
    { workDir: '/tmp/w', tarPath: '', expectedBytes: 1 },
    { workDir: '/tmp/w', tarPath: '/tmp/a.tar', expectedBytes: 0 },
    { workDir: '/tmp/w', tarPath: '/tmp/a.tar', expectedBytes: NaN },
    { workDir: '/tmp/odoo-backup-1', tarPath: '/tmp/odoo-backup-1.tar', expectedBytes: 1 },
    { workDir: '/tmp/odoo-backup-1', tarPath: '/tmp/odoo-backup-1.tar', expectedBytes: 1, tarSha256: 'a'.repeat(64) },
    { workDir: '/tmp/odoo-backup-1\n/tmp/evil', tarPath: '/tmp/odoo-backup-1.tar', expectedBytes: 1, tarSha256: 'a'.repeat(64), nonce: 'b'.repeat(32) },
  ]) {
    const r = await CL.cleanupRemoteSingleFile({ ...bad, exec });
    assert.equal(r.ok, false, `应拒绝：${JSON.stringify(bad)}`);
    assert.ok(r.reason);
  }
  assert.equal(calls.length, 0, '校验不通过时不得发出任何远端命令');
});

test('AC-CLEAN-8 小文件清理：远端守卫拒绝时不得报成功', async () => {
  const exec = async () => ({
    stdout: '', stderr: 'REJECT workdir outside task root: /home/important\n',
  });
  const r = await CL.cleanupRemoteSingleFile({
    workDir: '/home/important', tarPath: '/home/important.tar', expectedBytes: 1000,
    tarSha256: 'a'.repeat(64), nonce: 'b'.repeat(32), exec,
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /未通过归属验证|中止/);
});

test('AC-CLEAN-8 小文件清理：通过时 stdin 传 W/O/EB 且记录尝试步骤', async () => {
  let stdinSeen = '';
  let scriptSeen = '';
  const exec = async (_s, script, opts) => {
    stdinSeen = opts.stdin; scriptSeen = script;
    return { stdout: '===CLEANUP_OK===\n', stderr: '' };
  };
  const r = await CL.cleanupRemoteSingleFile({
    workDir: '/tmp/odoo-backup-9', tarPath: '/tmp/odoo-backup-9.tar',
    expectedBytes: 4096, tarSha256: 'c'.repeat(64), nonce: 'd'.repeat(32), exec,
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.attempted, ['verify:workdir', 'verify:tar', 'delete:tar', 'delete:workdir']);
  // stdin 五行：W、O、EB、FS（tar SHA）、NONCE（任务归属凭证）
  assert.deepEqual(stdinSeen.split('\n').slice(0, 5),
    ['/tmp/odoo-backup-9', '/tmp/odoo-backup-9.tar', '4096', 'c'.repeat(64), 'd'.repeat(32)]);
  assert.ok(!/part\*/.test(scriptSeen), '不得使用通配删除');
});

// ---------------------------------------------------------------------------
// v0.6.2 真实 Linux 验收发现并修复的四类越界删除（每类一条锁死回归）。
// ---------------------------------------------------------------------------

test('AC-CLEAN-8 加固：远端脚本拒绝含换行/控制字符的路径（F1 换行注入）', () => {
  for (const script of [CL.buildRemoteCleanupScript(), CL.buildRemoteSingleFileCleanupScript()]) {
    assert.match(script, /REJECT extra stdin data/, '脚本必须检查 stdin 无多余行');
    assert.match(script, /odoo-backup-\[0-9\]/, 'workDir 命名必须严格匹配生产者时间戳形态');
  }
});

test('AC-CLEAN-8 加固：远端脚本核对 tar SHA 与 workDir 名成套，并核对任务归属凭证', () => {
  for (const script of [CL.buildRemoteCleanupScript(), CL.buildRemoteSingleFileCleanupScript()]) {
    assert.match(script, /REJECT tar sha mismatch/, '必须核对 tar SHA-256');
    assert.match(script, /REJECT tar not paired with workdir/, 'tar 必须与 workDir 成套');
    assert.match(script, /REJECT owner mismatch/, '必须核对任务归属凭证');
    assert.match(script, /REJECT workdir contents not owned by this task/, '必须核对 workDir 内容封闭范围');
    assert.equal(/rm -rf "\$W"/.test(script), false, '禁止对 workDir 执行 rm -rf');
    assert.match(script, /rmdir "\$W"/, '必须用 rmdir 收口，防止连带删除意外条目');
  }
});

test('AC-CLEAN-8 加固：TASK_NAME_RE 与 shell 模式等价，拒绝非生产者命名', () => {
  assert.equal(CL.TASK_NAME_RE.test('odoo-backup-20261226-120002'), true);
  for (const bad of [
    'odoo-backup-meta;touch PWNED #20261226-120070',
    'odoo-backup-20261226-120002-extra',
    'odoo-backup-',
    '/tmp/odoo-backup-20261226-120002',
  ]) {
    assert.equal(CL.TASK_NAME_RE.test(bad), false, `必须拒绝：${bad}`);
  }
  assert.equal(CL.OWNER_FILE, '.dsh-task-owner');
  assert.equal(CL.NONCE_RE.test('a'.repeat(32)), true);
  assert.equal(CL.NONCE_RE.test('short'), false);
});
