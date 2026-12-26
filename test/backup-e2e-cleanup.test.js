/**
 * v0.6.2 RED — `runBackup` 分片链路的端到端清理证据（AC-CLEAN-1 / -3 / -4）。
 *
 * 为什么必须是端到端，而不是再写几条 `cleanupTaskPlaintext` 单测：
 *   v0.2.3 的 extrasResult 作用域 bug 已经给过一次教训 —— 静态断言全绿、模块单测
 *   全绿，却没有一条测试执行得到 `runBackup` 的 return。清理是**不可撤销**的操作，
 *   它能删什么、在什么时机删、失败时怎么暴露，只有真的把整条链路跑一遍才算证据。
 *   因此本文件的每个用例都从 `runBackup(...)` 进、从它的返回值或抛出的异常出。
 *
 * 成本控制（用户 2026-12-25 裁定第 3 条）：
 *   真实分片阈值是 100 MiB，端到端跑一次要造 400 MB 临时文件。这里改用 `deps.chunkSize`
 *   把阈值降到 4 KiB —— **只降测试的阈值，生产默认值一个字没动**（不注入时
 *   `chunkSize === DEFAULT_CHUNK_SIZE`，见 lib/backup.js 的接缝注释）。加密、分片、
 *   组装、全量 SHA 校验仍全部走真实实现，没有一处被 mock 掉。
 *
 * 注入面（均为既有或已声明的接缝）：
 *   - `_execRemote`：假远端，按脚本指纹分发（不触真实主机）；
 *   - `deps.scpPart`：把「远端分片」写成真实的本地字节，使 downloadAll 的
 *     tmp→SHA 校验→rename 与 assemble 的全量校验都是真跑；
 *   - `deps.statfs`：声明充足磁盘空间（否则 downloadAll 会按 2× 预检安全失败）。
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtemp, writeFile, rm, readdir, readFile, stat, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runBackup } from '../lib/backup.js';
import { planChunks, buildManifest } from '../lib/chunks.js';

const CHUNK = 4096; // 4 KiB：测试用阈值，生产默认仍是 100 MiB
const TOTAL = CHUNK * 3 + 777; // 3 整片 + 1 尾片 = 4 片

const instance = {
  odooContainer: 'odoo-test',
  dbName: 'tg-odoo',
  dbHost: 'postgresql',
  dbPort: 5432,
  addonsPath: '/addons',
  dataPath: '/data',
  odooVersion: '19.0-test',
};

const server = { name: 'toogel', host: '1.2.3.4', port: 22, user: 'root' };

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/**
 * 构造「远端 tar = TOTAL 字节」的假世界，并让每个分片内容可预测：
 * 第 i 片 = 单字节 i 重复其长度。这样 scpPart 能把正确的字节交给真实的
 * downloadAll/assemble，分片 SHA 与全量 SHA 都由 lib 自己算对。
 */
function makeWorld() {
  const parts = planChunks(TOTAL, CHUNK).map((p, i) => Buffer.alloc(p.size, i + 1));
  const full = Buffer.concat(parts);
  const fullSha = sha256(full);
  const splitLines = parts.map((b) => sha256(b)); // 远端 split 逐片 sha256sum 的顺序输出

  return { parts, full, fullSha, sha256, splitLines };
}

/**
 * 假远端执行器：按脚本指纹分发。只覆盖 runBackup 在本链路真正会发的几条命令，
 * 任何未预期的脚本都返回 OK —— 若调用链接入错误，断言会先炸出来。
 */
function makeFakeExec(world, { overrides = {} } = {}) {
  const calls = [];
  const exec = async (srv, script, opts = {}) => {
    const s = String(script);
    calls.push({ script: s, stdin: opts.stdin ?? '' });

    for (const [needle, fn] of Object.entries(overrides)) {
      if (s.includes(needle)) return fn({ script: s, opts, calls });
    }

    if (s.includes('mkdir -p "$D"') && s.includes('echo OK')) {
      return { code: 0, stdout: 'OK\n', stderr: '' };
    }
    if (s.includes('===DUMP_START===')) {
      return {
        code: 0,
        stdout: ['===DUMP_START===', 'x'.repeat(64), '===SIZE===', '2048',
          '===SHA===', 'a'.repeat(64), '===RC===', '0', '===END==='].join('\n'),
        stderr: '',
      };
    }
    if (s.includes('===PACK_ADDONS===')) {
      // 标记顺序必须与 lib/backup.js buildPackScript 的真实输出一致
      return {
        code: 0,
        stdout: ['===COMPRESSOR===', 'zstd', '===PACK_ADDONS===', 'addons_ok',
          '===PACK_PYDEPS===', 'pydeps_ok', '===CONF===', 'conf_ok',
          '===EXT===', 'zst', '===END==='].join('\n'),
        stderr: '',
      };
    }
    if (s.includes('PROBE_RC=')) {
      return { code: 0, stdout: ['AVAIL\t' + 100 * 1024 ** 3, 'PROBE_RC=0'].join('\n'), stderr: '' };
    }
    if (s.includes('base64 -d > "$D/MANIFEST.json"')) {
      return { code: 0, stdout: 'OK\n', stderr: '' };
    }
    if (s.includes('tar -cf "$O"')) {
      return { code: 0, stdout: [String(world.full.length), world.fullSha, '===END==='].join('\n'), stderr: '' };
    }
    if (s.includes('===SPLIT_END===') || s.includes('split -b "$CS"')) {
      return {
        code: 0,
        stdout: [...world.splitLines, '===SPLIT_END==='].join('\n'),
        stderr: '',
      };
    }
    if (s.includes('===CLEANUP_OK===') || s.includes('CLEANUP_OK')) {
      return { code: 0, stdout: '===CLEANUP_OK===\n', stderr: '' };
    }
    return { code: 0, stdout: 'OK\n', stderr: '' };
  };
  return { exec, calls };
}

/** 让 scpPart 把真实分片字节写到 localPath（真实的 tmp→校验→rename 因此得以发生）。 */
function realBytesScpPart(world, { corruptPart = null, failOn = null } = {}) {
  const seen = [];
  const scpPart = async ({ remotePath, localPath, expectedBytes }) => {
    seen.push({ remotePath, localPath, expectedBytes });
    const m = /\.part(\d{3})$/.exec(String(remotePath));
    const idx = m ? Number(m[1]) : null;
    if (failOn && idx === failOn) throw new Error('分片传输中断（测试注入）');
    if (corruptPart && idx === corruptPart) {
      // 大小对、内容错 → 命中真实的 SHA 校验分支（确定性损坏，不可重试）
      await writeFile(localPath, Buffer.alloc(expectedBytes, 0xEE));
      return { ok: true };
    }
    const buf = world.parts[idx - 1];
    await writeFile(localPath, buf);
    return { ok: true };
  };
  return { scpPart, seen };
}

const baseDeps = (extra = {}) => ({
  statfs: async () => ({ bsize: 4096, bavail: 10 ** 9 }),
  chunkSize: CHUNK,
  ...extra,
});

async function makeLocalDir() {
  return mkdtemp(join(tmpdir(), 'ob-e2e-clean-'));
}

/** 找到本次任务的目录（runBackup 会建 <localDir>/<yyyymmdd>/<backupId>/）。 */
async function findTaskDir(localDir) {
  const days = await readdir(localDir).catch(() => []);
  for (const day of days) {
    const dayDir = join(localDir, day);
    const st = await stat(dayDir).catch(() => null);
    if (!st?.isDirectory()) continue;
    for (const task of await readdir(dayDir)) {
      const taskDir = join(dayDir, task);
      const t = await stat(taskDir).catch(() => null);
      if (t?.isDirectory()) return taskDir;
    }
  }
  return null;
}

/** 当日目录（任务目录的父级）：明文 tar 的副本就落在这里。 */
async function findDateDir(localDir) {
  const days = await readdir(localDir).catch(() => []);
  for (const day of days) {
    const p = join(localDir, day);
    const st = await stat(p).catch(() => null);
    if (st?.isDirectory()) return p;
  }
  return null;
}

// ---------------------------------------------------------------------------
// AC-CLEAN-1：成功后明文必须消失、元数据必须保留
// ---------------------------------------------------------------------------

test('AC-CLEAN-1 分片链路成功后台：明文 tar/分片/.tmp 全部删除，manifest 与 completed 保留', async () => {
  const localDir = await makeLocalDir();
  const world = makeWorld();
  try {
    const { exec } = makeFakeExec(world);
    const { scpPart } = realBytesScpPart(world);

    const res = await runBackup({
      server, instance, localDir, passphrase: 'pw',
      _execRemote: exec,
      deps: baseDeps({ scpPart }),
    });

    assert.equal(res.ok, true, '端到端备份应成功');
    const taskDir = await findTaskDir(localDir);
    assert.ok(taskDir, '应产生任务目录');

    const left = await readdir(taskDir);
    const manifestOnDisk = JSON.parse(await readFile(join(taskDir, 'manifest.json'), 'utf8'));

    // ① 明文残留：一个都不能留
    assert.ok(!left.includes(manifestOnDisk.fileName),
      `明文 tar 必须被删除，实际残留：${left.join(', ')}`);
    assert.deepEqual(left.filter((n) => /^part\d{3}$/.test(n)), [],
      `分片必须全部删除，实际残留：${left.filter((n) => /^part\d{3}$/.test(n)).join(', ')}`);
    assert.deepEqual(left.filter((n) => /\.tmp$/.test(n)), [],
      `tmp 残留必须删除，实际残留：${left.filter((n) => /\.tmp$/.test(n)).join(', ')}`);

    // ② 恢复与续传所需元数据：一个都不能少
    assert.ok(left.includes('manifest.json'), 'manifest.json 必须保留');
    assert.ok(left.includes('completed.json'), 'completed.json 必须保留');

    // ③ 最终加密包存在且非空
    assert.ok(res.localPath.endsWith('.tar.enc'), '最终产物应为加密包');
    assert.ok((await stat(res.localPath)).size > 0, '加密包不得为 0 字节');

    // ④ 返回值必须显式记录这次清理（不能只有副作用）
    assert.equal(res.cleanup.status, 'done', '清理应完成');
    assert.ok(res.cleanup.removed.length >= 4,
      `应记录删除的明文文件（分片 + tar），实际 ${res.cleanup.removed.length}`);
    assert.equal(res.cleanup.failed.length, 0, '不应有删除失败项');
  } finally {
    await rm(localDir, { recursive: true, force: true });
  }
});

test('AC-CLEAN-1 清理顺序：先分片与 tmp，明文 tar 排在最后', async () => {
  const localDir = await makeLocalDir();
  const world = makeWorld();
  try {
    const { exec } = makeFakeExec(world);
    const { scpPart } = realBytesScpPart(world);

    const res = await runBackup({
      server, instance, localDir, passphrase: 'pw',
      _execRemote: exec,
      deps: baseDeps({ scpPart }),
    });

    assert.equal(res.ok, true);
    const kinds = res.cleanup.removed.map((r) => r.kind);
    assert.ok(kinds.length > 0, '应有删除记录');
    assert.equal(kinds[kinds.length - 1], 'tar',
      `明文 tar 必须是最后删除的（AC-CLEAN-6 顺序），实际顺序：${kinds.join(' → ')}`);
    // 分片必须全部排在 tar 之前
    const firstTar = kinds.indexOf('tar');
    for (let i = 0; i < firstTar; i++) {
      assert.ok(['chunk', 'tmp'].includes(kinds[i]),
        `tar 之前只允许是分片或 tmp，实际第 ${i} 项是 ${kinds[i]}`);
    }
  } finally {
    await rm(localDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// AC-CLEAN-3：清理失败必须暴露，且不得把成功备份改判为失败
// ---------------------------------------------------------------------------

test('AC-CLEAN-3 清理失败时 ok 仍为 true，但 cleanup 带 status=failed 与 lastError', async () => {
  const localDir = await makeLocalDir();
  const world = makeWorld();
  try {
    const { exec } = makeFakeExec(world);
    const { scpPart } = realBytesScpPart(world);

    // 注入的 rm 一律失败：模拟「文件被占用 / 权限不足」这类真实故障。
    // 关键：这是个**局部**失败，绝不能让已经落盘并通过 GCM 校验的加密备份被改判为失败。
    const boom = async () => { throw new Error('EBUSY: 文件被占用（测试注入）'); };

    const res = await runBackup({
      server, instance, localDir, passphrase: 'pw',
      _execRemote: exec,
      deps: baseDeps({ scpPart, cleanupRm: boom }),
    });

    // ① 备份本身是成功的
    assert.equal(res.ok, true, '清理失败不得把 ok 判为 false（AC-CLEAN-3）');
    assert.ok((await stat(res.localPath)).size > 0, '加密包仍然有效');

    // ② 但失败必须显式暴露，不能静默
    assert.ok(res.cleanup, 'cleanup 回执必须存在');
    assert.notEqual(res.cleanup.status, 'done', '清理未完成时状态不能是 done');
    assert.equal(res.cleanup.status, 'failed', '一个都没删成功时应为 failed');
    assert.ok(res.cleanup.attempts > 0, `应记录尝试次数，实际 ${res.cleanup.attempts}`);
    assert.ok(typeof res.cleanup.lastError === 'string' && res.cleanup.lastError.length > 0,
      '必须带 lastError 说明原因');
    assert.ok(res.cleanup.failed.length > 0, '失败明细必须汇总，不得静默');
    assert.ok(res.cleanup.failed.some((f) => /EBUSY|占用/.test(String(f.reason))),
      `失败原因应可追溯，实际：${JSON.stringify(res.cleanup.failed)}`);

    // ③ 明文确实还在（失败就是失败，不能谎报已清理）
    const taskDir = await findTaskDir(localDir);
    const left = await readdir(taskDir);
    assert.ok(left.filter((n) => /^part\d{3}$/.test(n)).length > 0,
      '删除失败时分片应仍在（不得谎报已清理）');
  } finally {
    await rm(localDir, { recursive: true, force: true });
  }
});

test('AC-CLEAN-3 部分失败时 status=partial 且成功项与失败项分别记录', async () => {
  const localDir = await makeLocalDir();
  const world = makeWorld();
  try {
    const { exec } = makeFakeExec(world);
    const { scpPart } = realBytesScpPart(world);

    // 只让 part001 删不掉，其余正常：这正是「单文件失败不阻断其余文件」的场景。
    let n = 0;
    const selective = async (p) => {
      n += 1;
      if (/part001$/.test(String(p))) throw new Error('EACCES: part001 被占用（测试注入）');
      const { rm: realRm } = await import('node:fs/promises');
      return realRm(p, { force: true });
    };

    const res = await runBackup({
      server, instance, localDir, passphrase: 'pw',
      _execRemote: exec,
      deps: baseDeps({ scpPart, cleanupRm: selective }),
    });

    assert.equal(res.ok, true, '部分清理失败仍不改变备份成功的事实');
    assert.equal(res.cleanup.status, 'partial',
      `有成功也有失败时必须是 partial，实际 ${res.cleanup.status}`);
    assert.ok(res.cleanup.removed.length > 0, '成功删除的项要记录');
    assert.equal(res.cleanup.failed.length, 1, '只应有 1 项失败');
    assert.ok(/part001/.test(String(res.cleanup.failed[0].name)), '失败项应为 part001');
    assert.ok(n > 1, '单个文件失败不得阻断其余文件（应继续尝试后续文件）');
  } finally {
    await rm(localDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// AC-CLEAN-4：失败任务必须保留明文与分片，供断点续传
// ---------------------------------------------------------------------------

test('AC-CLEAN-4 分片下载失败：保留已落盘分片与 manifest，且不做本地明文清理', async () => {
  const localDir = await makeLocalDir();
  const world = makeWorld();
  try {
    const { exec } = makeFakeExec(world);
    // 让第 2 片传输失败（maxAttempts 默认 1，不重试）→ downloadAll 返回 ok:false
    const { scpPart } = realBytesScpPart(world, { failOn: 2 });

    await assert.rejects(
      () => runBackup({
        server, instance, localDir, passphrase: 'pw',
        _execRemote: exec,
        deps: baseDeps({ scpPart }),
      }),
      /分片下载未完成/,
      '分片下载失败必须抛出（ok=false）',
    );

    const taskDir = await findTaskDir(localDir);
    assert.ok(taskDir, '失败任务的任务目录必须保留（供续传）');

    const left = await readdir(taskDir);
    // ① 续传所需证据必须保留
    assert.ok(left.includes('manifest.json'),
      `失败任务必须保留 manifest.json（续传依据），实际：${left.join(', ')}`);
    const m = JSON.parse(await readFile(join(taskDir, 'manifest.json'), 'utf8'));
    assert.equal(m.totalBytes, TOTAL, 'manifest 内容应可读且完整');
    assert.equal(m.chunkCount, world.parts.length, '分片数应可读');

    // ② 已下完的分片必须保留（续传命中靠它们）
    const parts = left.filter((x) => /^part\d{3}$/.test(x));
    assert.ok(parts.length > 0,
      `失败时必须保留已下载的分片供续传，实际残留：${left.join(', ')}`);

    // ③ 不得提前写完成标记（否则下次备份会把未完成任务当成已完成而跳过续传）
    assert.ok(!left.includes('completed.json'),
      '失败任务不得写 completed.json，否则续传会被永久跳过');

    // ④ 明文 tar 不得被组装出来（组装在下载之后）
    assert.ok(!left.includes(m.fileName),
      '下载失败时不应存在组装后的明文 tar');
  } finally {
    await rm(localDir, { recursive: true, force: true });
  }
});

test('AC-CLEAN-4 组装阶段失败（分片 SHA 不符）：保留分片与 manifest，不删除任务目录', async () => {
  const localDir = await makeLocalDir();
  const world = makeWorld();
  try {
    const { exec } = makeFakeExec(world);
    // 让第 3 片的内容错但大小对：downloadAll 的 SHA 校验会拒收该片并标记失败，
    // 从而根本不进入 assemble —— 这正是「确定性损坏不可重试」的路径。
    const { scpPart } = realBytesScpPart(world, { corruptPart: 3 });

    await assert.rejects(
      () => runBackup({
        server, instance, localDir, passphrase: 'pw',
        _execRemote: exec,
        deps: baseDeps({ scpPart }),
      }),
      /分片下载未完成/,
      '分片损坏必须安全失败',
    );

    const taskDir = await findTaskDir(localDir);
    const left = await readdir(taskDir);
    assert.ok(left.includes('manifest.json'), 'manifest 必须保留');
    assert.ok(!left.includes('completed.json'), '失败任务不得写 completed.json');
    // 损坏片的正式文件名不得出现（校验不过的片子不会被 rename 成正式名）
    assert.ok(!left.includes('part003'),
      `SHA 不符的分片不得落成正式文件名，实际：${left.join(', ')}`);
    // 已校验通过的其他分片应当保留，续传时只需补 part003
    const good = left.filter((x) => /^part\d{3}$/.test(x));
    assert.ok(good.length >= 1, `已通过校验的分片应保留供续传，实际：${left.join(', ')}`);
  } finally {
    await rm(localDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// AC-CLEAN-2：加密包校验失败时，明文必须一个字节都没被删
//
// 这一段是 M3 变异实验补出来的。原本 6 条用例在「把明文删除提前到校验之前」
// 这个变异下**全绿** —— 因为校验成功时两种顺序的最终磁盘状态完全相同，顺序错误
// 不可观测。真正能证明「先证明可解密、再删除」的，只有校验失败的路径：
// 此时明文 tar 必须还在，否则就等于用一份未经验证的加密包毁掉了唯一可恢复的数据。
// ---------------------------------------------------------------------------

test('AC-CLEAN-2 加密包校验失败：明文 tar 必须原样保留，且不得进入清理', async () => {
  const localDir = await makeLocalDir();
  const world = makeWorld();
  try {
    const { exec } = makeFakeExec(world);
    const { scpPart } = realBytesScpPart(world);

    // 注入一个「GCM 认证失败」的校验结果：模拟加密包落盘后磁盘损坏/被截断。
    const verifyFails = async () => ({ ok: false, reason: '认证标签不匹配（测试注入）' });

    await assert.rejects(
      () => runBackup({
        server, instance, localDir, passphrase: 'pw',
        _execRemote: exec,
        deps: baseDeps({ scpPart, verifyEncryptedPackage: verifyFails }),
      }),
      /最终加密包校验失败，保留全部明文不清删/,
      '校验失败必须抛出，且错误信息要说明保留了明文',
    );

    const dateDir = await findDateDir(localDir);
    const taskDir = await findTaskDir(localDir);

    // ① 组装出的明文 tar 必须还在（在当日目录，与任务目录同级）
    const dayFiles = await readdir(dateDir);
    const plainTar = dayFiles.find((n) => /^odoo-backup-.*\.tar$/.test(n));
    assert.ok(plainTar,
      `校验失败时明文 tar 必须保留（否则唯一可恢复数据被毁），实际：${dayFiles.join(', ')}`);
    assert.equal((await stat(join(dateDir, plainTar))).size, TOTAL,
      '保留的明文 tar 应完整');

    // ② 分片也必须还在（还没走到清理那一步）
    if (taskDir) {
      const left = await readdir(taskDir);
      assert.ok(left.filter((n) => /^part\d{3}$/.test(n)).length > 0,
        `校验失败时分片应保留，实际：${left.join(', ')}`);
    }

    // ③ 加密包本身也应保留（供人工排查），不得删除
    const encFiles = dayFiles.filter((n) => /\.enc$/.test(n));
    assert.ok(encFiles.length > 0,
      `校验失败的加密包应保留供排查，实际：${dayFiles.join(', ')}`);
  } finally {
    await rm(localDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// AC-CLEAN-8：小文件（未分片）路径的远端清理同样必须「先验证归属、后删除」
//
// 这一条是自查发现的**生产可达**缺口，不是测试缝隙里造出来的场景。完整触发链：
//   ① `lib/resume-plan.js:5` 自己就写着「SHA-256 只保证完整性，不证明 Manifest 来源真实性」；
//   ② `validateManifest()` 不校验 remoteWorkDir / remoteTarPath / totalBytes 与 chunkSize 的关系
//      —— 已实测：totalBytes=1000、chunkSize=100MiB 的篡改 manifest 仍然 `{ok:true}`；
//   ③ `findResumableBackup()` 只要求「有一个 part 文件其大小等于 c.size」，
//      放一个 1000 字节的 part001 即可让它返回该 manifest；
//   ④ `runBackup` 于是取 workDir/outer 自**磁盘 manifest**（lib/backup.js:380-382、592），
//      outerSize = 1000 → `shouldChunk(1000, 100MiB)` 为 false → 进入小文件分支；
//   ⑤ 小文件分支此前发的是 `rm -rf "$W"; rm -f "$O" "$O".part*`：
//      无任何归属校验，且用 `"$O".part*` 通配 → 远端任意目录被删。
// 因此本用例走的就是上面这条真实路径：一个被篡改/来自别的机器的 manifest.json
// 就能让备份任务删掉远端任意目录。AC-CLEAN-8 要求「先校验 workDir/tar 归属、禁通配递归」。
// ---------------------------------------------------------------------------

test('AC-CLEAN-8 小文件续传：远端清理必须拒绝 manifest 里的越界路径，且一个文件都不删', async () => {
  const localDir = await makeLocalDir();

  // 造一个「可续传的小文件任务」：totalBytes < chunkSize 才会走小文件路径。
  const SMALL = 1000;
  const backupId = 'a'.repeat(64);
  const taskDirName = backupId; // 任务目录名不参与校验，任取
  const day = '20261225';
  const taskDir = join(localDir, day, taskDirName);
  await mkdir(taskDir, { recursive: true });

  const chunkSha = 'b'.repeat(64);
  await writeFile(join(taskDir, 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    backupId,
    createdAt: '2026-12-25T00:00:00Z',
    serverConfigId: 'toogel',
    // 越界路径：不在 /tmp 下，真实脚本的归属守卫必须拒绝
    remoteTarPath: '/home/important.tar',
    remoteWorkDir: '/home/important',
    fileName: 'odoo-backup-small.tar',
    totalBytes: SMALL,
    fullSha256: 'c'.repeat(64),
    chunkSize: 100 * 1024 * 1024,
    chunkCount: 1,
    chunks: [{ index: 1, offset: 0, size: SMALL, sha256: chunkSha, remotePart: '/home/important.tar.part001' }],
  }, null, 2));
  // 至少一片已落盘才被判定为「值得续传」
  await writeFile(join(taskDir, 'part001'), Buffer.alloc(SMALL, 0x41));

  // 记录远端实际被删除的路径：假 exec 按**真实脚本的守卫语义**判定。
  const deleted = [];
  const cleanupScripts = [];

  const fakeExec = async (srv, script, opts = {}) => {
    const s = String(script);
    const stdin = String(opts.stdin ?? '');

    // 清理脚本：若脚本带归属守卫且 W 不在 /tmp 下 → 拒绝（跟随真实 buildRemoteCleanupScript）
    if (s.includes('===CLEANUP_OK===')) {
      cleanupScripts.push(s);
      const lines = stdin.split('\n');
      const W = lines[0] ?? '';
      const O = lines[1] ?? '';
      const hasGuard = /case "\$W" in \/tmp\/\*\)/.test(s);
      const hasTarShaGuard = /REJECT tar sha mismatch/.test(s);
      const hasOwnerGuard = /REJECT owner mismatch/.test(s);
      if (!hasGuard || !hasTarShaGuard || !hasOwnerGuard || !/^\/tmp\//.test(W) || !/^\/tmp\//.test(O)) {
        return { code: 91, stdout: '', stderr: `REJECT workdir outside task root: ${W}\n` };
      }
      deleted.push(O, W);
      return { code: 0, stdout: '===CLEANUP_OK===\n', stderr: '' };
    }

    // 旧式的无守卫通配删除：凡命中即视为「真的删了」
    if (/rm -rf "\$W"/.test(s)) {
      cleanupScripts.push(s);
      const lines = stdin.split('\n');
      deleted.push(lines[1] ?? '?', lines[0] ?? '?');
      return { code: 0, stdout: 'OK\n', stderr: '' };
    }

    return { code: 0, stdout: 'OK\n', stderr: '' };
  };

  try {
    const res = await runBackup({
      server, instance, localDir, passphrase: 'pw',
      _execRemote: fakeExec,
      deps: baseDeps({
        // 小文件：不走分片，直接写一个等于 outerSize 的明文 tar
        scpDownload: async (_srv, _remote, localPath) => {
          await writeFile(localPath, Buffer.alloc(SMALL, 0x41));
        },
      }),
    });

    assert.equal(res.ok, true, '备份本身仍应成功（清理被拒绝不改变备份成功的事实）');

    // ① 一个文件都没被删：越界路径必须原样保留
    assert.deepEqual(deleted, [],
      `远端清理不得删除越界路径，实际删除：${JSON.stringify(deleted)}`);

    // ② 清理回执必须显式报告被拒绝（不能静默）
    assert.ok(res.remoteCleanup, '小文件路径也必须返回 remoteCleanup 回执');
    assert.equal(res.remoteCleanup.ok, false, '越界路径必须判为未清理');
    assert.match(String(res.remoteCleanup.reason), /拒绝|REJECT|未通过/,
      `应说明因归属校验失败而拒绝，实际：${res.remoteCleanup.reason}`);

    // ③ 发给远端清理的脚本里不得再出现无约束通配
    for (const s of cleanupScripts) {
      assert.equal(/"\$O"\.part\*/.test(s), false,
        'AC-CLEAN-8 禁止通配删除分片，必须按精确文件名');
      // ④ 脚本自身必须带归属守卫。只靠假 exec 的判定不够：变异 M5 证明，
      //    把守卫从这里删掉时 e2e 仍会「因为假 exec 拒绝」而误绿 ——
      //    断言脚本内容才能真正锁住「有守卫」这件事。
      assert.match(s, /case "\$W" in \/tmp\/\*\)/,
        'AC-CLEAN-8 小文件清理脚本必须自带 workDir 归属守卫');
      assert.match(s, /REJECT tar size mismatch/,
        'AC-CLEAN-8 小文件清理脚本必须核对 tar 大小');
      assert.match(s, /REJECT tar sha mismatch/,
        'AC-CLEAN-8 加固：小文件清理脚本必须核对 tar SHA-256');
      assert.match(s, /REJECT owner mismatch/,
        'AC-CLEAN-8 加固：小文件清理脚本必须核对任务归属凭证');
      assert.equal(/rm -rf "\$W"/.test(s), false,
        'AC-CLEAN-8 加固：禁止对 workDir 执行 rm -rf');
    }
  } finally {
    await rm(localDir, { recursive: true, force: true });
  }
});
