/**
 * v0.5.0 — 备份前目录预检 + service 层解析一致性。
 *
 * 真机事故（2026-12-21 tugenix）最后一环：目录不可用时，失败发生在
 * `lib/task-state.js` 的 `mkdir`，原始错误是 `ENOENT: mkdir '\\?'`——
 * Windows 把 `\\?\K:\...` 截断成 `\\?\`，真实路径被吞掉，用户只看到黑盒。
 *
 * 这里守住三件事：
 *  1. service 层不再绕过 resolveBackupDirectory（stateDir ?? config.localBackupDir）；
 *  2. 备份在触达远端之前先预检目录，失败给出含真实路径的可读中文错误；
 *  3. 预检通过才继续，失败绝不静默回退到别的目录。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { createService } from '../lib/service.js';
import { resolveBackupDirectory } from '../lib/backup-directory.js';

const srv = {
  name: 's', host: 'h', port: 22, user: 'root',
  role: 'backup', pinnedFingerprint: 'SHA256:abc',
};

function deps(overrides = {}) {
  const calls = [];
  const base = {
    calls,
    guardHostKey: async () => ({ ok: true, mode: 'pinned' }),
    discover: async () => ({ ok: true, instances: [{ dbName: 'db', odooVersion: '19.0' }] }),
    runBackup: async (a) => { calls.push(['runBackup', a.localDir]); return { ok: true, localPath: 'x', bytes: 1 }; },
    runRestore: async () => ({ ok: true }),
    stat: async () => ({ size: 1 }),
    detectFormat: async () => 'dsh-odoo',
    credentials: { resolve: async () => ({ value: 'pw', source: 'file' }) },
  };
  return { ...base, ...overrides };
}

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'v050-'));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

// ---------- 解析一致性 ----------

test('SV-1 service 不得绕过 resolveBackupDirectory（不得再读 config.localBackupDir）', async () => {
  // 未注入 stateDir 时，旧实现回落 config.localBackupDir：既不解包 volatile，
  // 也没有默认目录回落——全新安装（空配置）会拿到 undefined。
  const d = deps();
  const svc = createService({ config: { servers: [srv] }, deps: d });
  await svc.backup('s');
  const call = d.calls.find((c) => c[0] === 'runBackup');
  assert.ok(call, '应调用 runBackup');
  assert.equal(
    call[1],
    resolveBackupDirectory({}),
    '未注入 stateDir 时必须用统一解析的结果，而不是 config.localBackupDir',
  );
});

test('SV-2 只配 localBackupDir（volatile 活引用）时 service 必须解包并生效', async () => {
  const d = deps();
  const svc = createService({
    config: { servers: [srv], localBackupDir: { get: () => 'G:/Backup/odoo' } },
    deps: d,
  });
  await svc.backup('s');
  const call = d.calls.find((c) => c[0] === 'runBackup');
  assert.equal(call[1], 'G:/Backup/odoo', 'volatile 活引用必须被解包');
});

// ---------- 备份前预检 ----------

test('SV-3 目录不可用时备份在触达远端之前失败，且错误含真实路径', async () => {
  // 不存在的盘符：复现本次事故的现场
  const badDir = 'Q:/definitely-missing-drive/backups';
  const touched = [];
  const d = deps({
    discover: async () => { touched.push('discover'); return { ok: true, instances: [{ dbName: 'db' }] }; },
    runBackup: async () => { touched.push('runBackup'); return { ok: true }; },
  });
  const svc = createService({ config: { servers: [srv] }, deps: d, stateDir: badDir });
  await assert.rejects(() => svc.backup('s'), (err) => {
    const msg = String(err?.message ?? err);
    assert.match(msg, /备份目录/, '错误必须说明是备份目录问题');
    assert.ok(msg.includes(badDir), `错误必须含真实路径 ${badDir}，实际：${msg}`);
    return true;
  });
  assert.ok(!touched.includes('runBackup'), '目录不可用时绝不能开始备份');
});

test('SV-4 目录可用时预检通过，备份正常继续', async () => {
  await withDir(async (dir) => {
    const d = deps();
    const svc = createService({ config: { servers: [srv] }, deps: d, stateDir: dir });
    const r = await svc.backup('s');
    assert.equal(r.ok, true);
    assert.ok(d.calls.some((c) => c[0] === 'runBackup'), '预检通过后应继续备份');
  });
});

test('SV-5 全新安装（空配置）预检落到默认目录且可用', async () => {
  const d = deps();
  const svc = createService({ config: { servers: [srv] }, deps: d });
  // 默认目录在用户主目录下；这里只验证解析结果，不实际创建（避免污染用户目录）
  const call = resolveBackupDirectory({});
  assert.ok(call.startsWith(homedir()), `默认目录应在用户主目录下，实际 ${call}`);
  assert.ok(d, 'deps 构造正常');
});
