/**
 * v0.1.13 T5 RED — backupDirectory 配置与目录验证（规格 §3.1 / §15）。
 *
 * v0.5.0 修订（硬编码消除）：
 *  - 默认目录不再写死任何盘符，改为运行时按平台算出 `homedir()/DSH-Odoo-Backups`；
 *  - `backupDirectory` 未配置（空串）时必须回落 `localBackupDir`，
 *    修复「schema 非空默认值让 localBackupDir 永远被忽略」的优先级缺陷。
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';

const D = await import('../lib/backup-directory.js');

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'v0113-dir-'));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test('DIR-1 默认目录不含任何写死盘符，落在用户主目录下', () => {
  assert.equal(typeof D.defaultBackupDirectory, 'function', '默认目录必须是运行时计算的函数');
  const def = D.defaultBackupDirectory();
  assert.equal(def, join(homedir(), 'DSH-Odoo-Backups'));
  // 关键不变式：默认值由 homedir() 派生，而非源码里的字面量盘符。
  // 任何机器都没有 K: 盘，写死盘符会让首次备份直接 ENOENT。
  assert.ok(def.startsWith(homedir()), `默认目录必须位于用户主目录下，实际 ${def}`);
  assert.doesNotMatch(def, /K:/i, '默认目录不得再指向 K: 盘');
  // 目录名本身不得带盘符或绝对路径前缀
  assert.doesNotMatch(D.DEFAULT_DIRECTORY_NAME, /[:\\/]/, '默认目录名必须是纯目录名');
});

test('DIR-1b DEFAULT_BACKUP_DIRECTORY 常量已移除写死路径（防回归）', () => {
  // 常量若仍存在，必须不再是硬编码盘符；实现应改用 defaultBackupDirectory()
  if (D.DEFAULT_BACKUP_DIRECTORY !== undefined) {
    assert.doesNotMatch(String(D.DEFAULT_BACKUP_DIRECTORY), /K:/i, '不得保留写死的 K: 盘默认值');
  }
});

test('DIR-2 存在的可写目录 → ok:true 且返回规范路径', async () => {
  await withDir(async (dir) => {
    const r = await D.validateDirectory(dir);
    assert.equal(r.ok, true);
    assert.equal(r.exists, true);
    assert.equal(r.writable, true);
    assert.ok(r.path);
  });
});

test('DIR-3 不存在的目录 → 按规则创建并验证可写', async () => {
  await withDir(async (dir) => {
    const target = join(dir, 'nested', 'backups');
    const r = await D.validateDirectory(target, { create: true });
    assert.equal(r.ok, true);
    assert.equal(r.created, true);
    assert.equal(r.writable, true);
  });
});

test('DIR-4 不可写/无效路径 → fail-closed，不静默回退默认路径', async () => {
  const r = await D.validateDirectory('', { create: false });
  assert.equal(r.ok, false);
  assert.match(r.reason, /路径|目录|空/);
  assert.notEqual(r.path, D.defaultBackupDirectory(), '不得回退默认路径');
});

test('DIR-5 目录探测写不留残留文件', async () => {
  await withDir(async (dir) => {
    await D.validateDirectory(dir);
    const { readdir } = await import('node:fs/promises');
    const files = await readdir(dir);
    assert.deepEqual(files, [], '探测写必须清理');
  });
});

test('DIR-6 resolveBackupDirectory：backupDirectory 优先于 localBackupDir（兼容读取）', () => {
  assert.equal(D.resolveBackupDirectory({ backupDirectory: 'X:/new', localBackupDir: 'K:/old' }), 'X:/new');
  assert.equal(D.resolveBackupDirectory({ localBackupDir: 'K:/old' }), 'K:/old');
  // 全空 → 平台无关的运行时默认目录（不含盘符）
  assert.equal(D.resolveBackupDirectory({}), D.defaultBackupDirectory());
});

test('DIR-6b 只配 localBackupDir 时它必须生效（修复优先级缺陷）', () => {
  // 真机事故（2026-12-21 tugenix）：schema 给 backupDirectory 填了非空默认值，
  // `??` 链永远不落到 localBackupDir，用户配的目录被静默忽略 → mkdir 到不存在的 K: 盘。
  assert.equal(
    D.resolveBackupDirectory({ backupDirectory: '', localBackupDir: 'G:/Backup/odoo' }),
    'G:/Backup/odoo',
    'backupDirectory 为空串时必须回落 localBackupDir',
  );
  // 纯空白同样视为未配置
  assert.equal(
    D.resolveBackupDirectory({ backupDirectory: '   ', localBackupDir: 'G:/Backup/odoo' }),
    'G:/Backup/odoo',
    'backupDirectory 为纯空白时必须回落 localBackupDir',
  );
  // 两者都空 → 默认目录
  assert.equal(
    D.resolveBackupDirectory({ backupDirectory: '', localBackupDir: '' }),
    D.defaultBackupDirectory(),
  );
});

test('DIR-6c resolveBackupDirectory 解包 volatile 活引用（{get()}）', () => {
  // DSH 把 volatile 字段解析成 { get(): T }，直接当字符串用会拿到对象
  const vol = { get: () => 'G:/from-volatile' };
  assert.equal(D.resolveBackupDirectory({ backupDirectory: vol }), 'G:/from-volatile');
  assert.equal(
    D.resolveBackupDirectory({ backupDirectory: { get: () => '' }, localBackupDir: vol }),
    'G:/from-volatile',
    'volatile 空串同样要回落',
  );
});

test('DIR-7 修改目录只影响新建任务：旧任务绑定任务记录中的目录', () => {
  const task = { backupDirectory: 'K:/old', taskId: 't1' };
  const current = 'X:/new';
  assert.equal(D.directoryForTask(task, current), 'K:/old', '恢复旧任务用记录目录');
  assert.equal(D.directoryForTask(null, current), current, '新任务用当前配置');
});
