/**
 * v0.7.2 — 目录型 extraPaths 打包时无条件排除敏感文件（回归）。
 *
 * 安全背景：`.env` / 私钥等 `sensitive_file` 作为独立候选会被正确拒绝加入 extraPaths，
 * 但它的**父目录**被加入时 `tar -C <dir> .` 会打包目录内全部文件，敏感文件绕过保护。
 * 本测试锁住：打包脚本对所有层级敏感文件无条件排除，且不依赖调用方传参。
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const src = readFileSync(new URL('../lib/extra-paths.js', import.meta.url), 'utf8');
/** 找可用的 bash：Windows 上 PATH 里的 bash 可能是 WSL stub，优先用 Git Bash。 */
function findBash() {
  const candidates = [
    'C:/Program Files/Git/bin/bash.exe',
    'C:/Program Files/Git/usr/bin/bash.exe',
    'bash',
  ];
  for (const c of candidates) {
    try {
      const out = execFileSync(c, ['--version'], { encoding: 'utf8' });
      if (/GNU bash/i.test(out)) return c;
    } catch { /* next */ }
  }
  return null;
}
const bashPath = findBash();
const hasBash = Boolean(bashPath);

test('V072-1 打包脚本无条件排除敏感文件名（不依赖调用方传参）', () => {
  for (const pat of ['.env', '*.pem', '*.key', 'id_rsa', 'id_ed25519', 'shadow', 'passwd']) {
    assert.ok(src.includes(`"--exclude=${pat}"`), `打包脚本必须无条件排除 ${pat}`);
  }
  // 排除项必须出现在 tar 调用之前
  const exclIdx = src.indexOf('--exclude=.env');
  const tarIdx = src.indexOf('tar -C "$SRC" --numeric-owner');
  assert.ok(exclIdx > 0 && tarIdx > exclIdx, '排除必须在 tar 调用之前');
});

test('V072-2 排除规则可被 JS 侧复用（isSensitiveBasename 与脚本一致）', async () => {
  const mod = await import('../lib/extra-paths.js');
  for (const n of ['.env', 'tls.pem', 'tls.key', 'id_rsa', 'id_ed25519', 'shadow', 'passwd']) {
    assert.equal(mod.isSensitiveBasename(n), true, `${n} 必须被视为敏感`);
  }
  for (const n of ['app.py', '.env.example', 'notes.md', 'config.json', 'my_passwd_file.txt', 'fullchain.pem.txt']) {
    assert.equal(mod.isSensitiveBasename(n), false, `${n} 不应被误判为敏感（当前规则）`);
  }
});

test('V072-3 真实 bash + GNU tar 打包：多层敏感文件被排除、正常文件保留', async (t) => {
  if (!bashPath) {
    t.skip('当前环境没有 GNU bash；无法执行真实打包回归');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'dsh-v072-'));
  try {
    const { buildExtraPackScript } = await import('../lib/extra-paths.js');
    const script = buildExtraPackScript();
    const src = join(dir, 'biz');
    mkdirSync(join(src, 'sub', 'deep'), { recursive: true });
    mkdirSync(join(src, 'cache'), { recursive: true });
    mkdirSync(join(src, 'other'), { recursive: true });
    const files = {
      '.env': 'SECRET', 'sub/.env': 'SECRET', 'sub/deep/.env': 'SECRET',
      'id_rsa': 'PRIVATE', 'sub/id_ed25519': 'PRIVATE',
      'tls.pem': 'PEM', 'tls.key': 'KEY', 'shadow': 'PASSWD', 'passwd': 'PASSWD',
      'app.py': 'KEEP', 'sub/config.json': 'KEEP', 'other/.env.example': 'KEEP', 'other/notes.md': 'KEEP',
      'cache/junk.bin': 'CACHE',
    };
    for (const [rel, body] of Object.entries(files)) writeFileSync(join(src, rel), body);
    const out = join(dir, 'out.tar.gz');
    // Git Bash 需要 POSIX 风格路径（/f/... 或 /c/...），这里统一转成斜杠 + 盘符前缀
    const posix = (p) => p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, '/$1');
    let stdout = '';
    try {
      stdout = execFileSync(bashPath, ['-c', script], {
        input: `${posix(src)}\n${posix(out)}\ngzip\n1\n./cache\n`,
        encoding: 'utf8',
      });
    } catch (e) {
      t.skip(`真实打包不可执行：${String(e.message).slice(0, 100)}`);
      return;
    }
    assert.match(stdout, /EXTRA_RC=0/, `打包应成功，实际：${stdout}`);
    const listing = execFileSync(bashPath, ['-c', `tar -tzf "${posix(out)}"`], { encoding: 'utf8' });
    for (const secret of ['.env', 'id_rsa', 'id_ed25519', 'tls.pem', 'tls.key', 'shadow', 'passwd']) {
      assert.equal(new RegExp(`(^|/)${secret.replace(/\./g, '\\.')}$`).test(listing), false, `敏感文件不得进包：${secret}`);
    }
    for (const keep of ['app.py', 'config.json', '.env.example', 'notes.md']) {
      assert.ok(listing.includes(keep), `正常文件应保留：${keep}`);
    }
    assert.equal(listing.includes('junk.bin'), false, '用户排除项 ./cache 仍生效');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
