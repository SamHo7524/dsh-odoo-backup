/**
 * v0.6.2 P1 — 加密包可用性校验单测（规格 AC-CLEAN-2）。
 *
 * 这个函数的唯一职责是「在删除明文之前，证明加密包真的能解出原始数据」。
 * 所以测试重点：
 *   ① 只有**真正可解密**才返回 ok（魔数对但内容坏 → 必须 false）；
 *   ② 校验过程**不产生任何明文落盘**（否则等于把刚删的明文又写回来一份）。
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtemp, writeFile, rm, readdir, readFile, stat, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

const CR = await import('../lib/crypto.js');

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'v062-cr-'));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

const PASS = 'correct horse battery staple';

/** 造一个真实加密包，返回 { enc, plain, plaintext }。 */
async function makePackage(dir, size = 256 * 1024) {
  const plaintext = randomBytes(size);
  const plain = join(dir, 'payload.tar');
  const enc = join(dir, 'payload.tar.enc');
  await writeFile(plain, plaintext);
  const r = await CR.encryptFile(plain, enc, PASS);
  return { enc, plain, plaintext, encrypted: r };
}

test('AC-CLEAN-2 正确口令：ok=true，返回明文字节数与密文大小', async () => {
  await withDir(async (dir) => {
    const { enc, plaintext } = await makePackage(dir);
    const v = await CR.verifyEncryptedPackage(enc, PASS);
    assert.equal(v.ok, true, `应校验通过：${v.reason}`);
    assert.equal(v.format, 'dsh-odoo');
    assert.equal(v.plaintextBytes, plaintext.length, '明文长度必须与原文一致');
    assert.equal(v.bytes, (await stat(enc)).size, 'bytes 应为密文文件大小');
  });
});

test('AC-CLEAN-2 错误口令：ok=false，不得误判为可用', async () => {
  await withDir(async (dir) => {
    const { enc } = await makePackage(dir);
    const v = await CR.verifyEncryptedPackage(enc, 'wrong passphrase');
    assert.equal(v.ok, false, '错口令必须判失败 —— 否则明文会被误删');
    assert.equal(typeof v.reason, 'string');
    assert.ok(v.reason.length > 0);
  });
});

test('AC-CLEAN-2 缺口令：ok=false（fail-closed，不猜「大概能解」）', async () => {
  await withDir(async (dir) => {
    const { enc } = await makePackage(dir);
    for (const bad of [undefined, null, '']) {
      const v = await CR.verifyEncryptedPackage(enc, bad);
      assert.equal(v.ok, false, `口令 ${JSON.stringify(bad)} 应判失败`);
    }
  });
});

test('AC-CLEAN-2 密文中部被篡改：GCM 认证失败 → ok=false', async () => {
  await withDir(async (dir) => {
    const { enc } = await makePackage(dir);
    const buf = await readFile(enc);
    const mid = 64 + Math.floor((buf.length - 64) / 2);
    buf[mid] ^= 0xff; // 翻转一个字节
    await writeFile(enc, buf);
    const v = await CR.verifyEncryptedPackage(enc, PASS);
    assert.equal(v.ok, false, '内容被篡改必须判失败');
    assert.match(String(v.reason), /校验失败|损坏|口令错误/);
  });
});

test('AC-CLEAN-2 尾部 GCM tag 被篡改：ok=false（魔数完好也不放过）', async () => {
  await withDir(async (dir) => {
    const { enc } = await makePackage(dir);
    const buf = await readFile(enc);
    buf[buf.length - 1] ^= 0x01; // 只改 tag 最后一字节，头部魔数完好
    await writeFile(enc, buf);
    const v = await CR.verifyEncryptedPackage(enc, PASS);
    assert.equal(v.ok, false, 'tag 被改必须判失败');
  });
});

test('AC-CLEAN-2 文件被截断：ok=false（不能因「看起来像加密包」就通过）', async () => {
  await withDir(async (dir) => {
    const { enc } = await makePackage(dir);
    const full = (await stat(enc)).size;
    await truncate(enc, Math.floor(full / 2));
    const v = await CR.verifyEncryptedPackage(enc, PASS);
    assert.equal(v.ok, false, '截断文件必须判失败');
  });
});

test('AC-CLEAN-2 截断到只剩头部（小于 HEADER+TAG）：ok=false 且给出明确原因', async () => {
  await withDir(async (dir) => {
    const { enc } = await makePackage(dir);
    await truncate(enc, 20);
    const v = await CR.verifyEncryptedPackage(enc, PASS);
    assert.equal(v.ok, false);
    assert.match(String(v.reason), /过小|不完整|截断/);
  });
});

test('AC-CLEAN-2 非本插件格式（明文 tar）：ok=false，理由指向魔数不符', async () => {
  await withDir(async (dir) => {
    const p = join(dir, 'plain.tar');
    await writeFile(p, randomBytes(4096));
    const v = await CR.verifyEncryptedPackage(p, PASS);
    assert.equal(v.ok, false);
    assert.match(String(v.reason), /魔数|不是本插件/);
  });
});

test('AC-CLEAN-2 空文件：ok=false', async () => {
  await withDir(async (dir) => {
    const p = join(dir, 'empty.enc');
    await writeFile(p, Buffer.alloc(0));
    const v = await CR.verifyEncryptedPackage(p, PASS);
    assert.equal(v.ok, false);
  });
});

test('AC-CLEAN-2 文件不存在：ok=false 而不是抛异常（调用方不该被异常打断清理判断）', async () => {
  await withDir(async (dir) => {
    const v = await CR.verifyEncryptedPackage(join(dir, 'nope.enc'), PASS);
    assert.equal(v.ok, false);
    assert.equal(typeof v.reason, 'string');
  });
});

test('AC-CLEAN-2 校验过程不产生任何新文件（明文绝不落盘）', async () => {
  await withDir(async (dir) => {
    const { enc } = await makePackage(dir);
    const before = (await readdir(dir)).sort();
    const v = await CR.verifyEncryptedPackage(enc, PASS);
    assert.equal(v.ok, true);
    const after = (await readdir(dir)).sort();
    assert.deepEqual(after, before, `校验不得产生文件，实际新增：${after.filter((n) => !before.includes(n))}`);
    // 加密包本身也不得被改写
    assert.equal(CR.detectFormat ? await CR.detectFormat(enc) : 'dsh-odoo', 'dsh-odoo');
  });
});

test('AC-CLEAN-2 大小不同的原文都能正确校验（覆盖分块边界）', async () => {
  await withDir(async (dir) => {
    // 1 字节 / 跨 stream 高水位 / 恰好整块，验证流式计数在边界处仍准确
    for (const size of [1, 64 * 1024, 64 * 1024 + 1, 200 * 1024]) {
      const sub = await mkdtemp(join(dir, `sz-${size}-`));
      const plaintext = randomBytes(size);
      const plain = join(sub, 'p.bin');
      const enc = join(sub, 'p.bin.enc');
      await writeFile(plain, plaintext);
      await CR.encryptFile(plain, enc, PASS);
      const v = await CR.verifyEncryptedPackage(enc, PASS);
      assert.equal(v.ok, true, `size=${size} 应通过：${v.reason}`);
      assert.equal(v.plaintextBytes, size, `size=${size} 明文长度应为 ${size}`);
    }
  });
});

test('AC-CLEAN-2 与 decryptFile 判定一致：能把 verify 通过的包真正解回来', async () => {
  await withDir(async (dir) => {
    const { enc, plaintext } = await makePackage(dir);
    assert.equal((await CR.verifyEncryptedPackage(enc, PASS)).ok, true);
    const out = join(dir, 'restored.tar');
    await CR.decryptFile(enc, out, PASS);
    const restored = await readFile(out);
    assert.equal(Buffer.compare(restored, plaintext), 0, '解密结果必须与原文逐字节一致');
  });
});

test('AC-CLEAN-2 与 decryptFile 判定一致：verify 拒绝的包 decrypt 也必须失败', async () => {
  await withDir(async (dir) => {
    const { enc } = await makePackage(dir);
    const buf = await readFile(enc);
    buf[buf.length - 1] ^= 0x01;
    await writeFile(enc, buf);

    assert.equal((await CR.verifyEncryptedPackage(enc, PASS)).ok, false);
    await assert.rejects(
      () => CR.decryptFile(enc, join(dir, 'x.tar'), PASS),
      /解密失败/,
      'verify 判死的包，decrypt 不得成功 —— 否则两者判定标准不一致',
    );
  });
});

test('AC-CLEAN-2 校验不修改密文内容（只读打开）', async () => {
  await withDir(async (dir) => {
    const { enc } = await makePackage(dir);
    const before = await readFile(enc);
    await CR.verifyEncryptedPackage(enc, PASS);
    const after = await readFile(enc);
    assert.equal(Buffer.compare(before, after), 0, '校验必须只读，不得改动密文');
  });
});
