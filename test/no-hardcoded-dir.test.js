/**
 * v0.5.0 — 消除写死备份目录的回归门禁。
 *
 * 真机事故（2026-12-21 tugenix）：用户只配了 `localBackupDir: G:/Backup/odoo`，
 * 备份却报 `ENOENT: no such file or directory, mkdir '\\?'`。根因有两层：
 *  1. 插件**自带的安装补丁**把 `localBackupDir: 'K:/Backup/odoo'` 写进每个用户的配置；
 *  2. schema 给 `backupDirectory` 填了非空默认值，`??` 链永远落不到 localBackupDir。
 * 任何没有 K: 盘的机器，装上插件后第一次备份必然失败。
 *
 * 本文件守住「源码/安装包里不残留写死盘符」与「配置优先级正确」两条不变式。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync, symlinkSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const PLUGIN_INDEX = join(ROOT, 'index.js');
const PLUGIN_NODE_MODULES = join(ROOT, 'node_modules');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

/**
 * 真实加载 index.js 需要 `@deepseek-ai/schemastery`（peerDependency）。
 * 做法与 config-loads-and-parses.test.js 一致：把 DSH profile 的依赖树挂成目录联接。
 * 绝不能 skip——「静默跳过」正是 v0.2.2 发布即挂的原因。
 */
function ensureResolvable() {
  if (existsSync(join(PLUGIN_NODE_MODULES, '@deepseek-ai', 'schemastery', 'package.json'))) return;
  const profilesDir = join(homedir(), '.dsh', 'profiles');
  if (!existsSync(profilesDir)) throw new Error('找不到 DSH profiles，无法挂载 schemastery');
  for (const p of readdirSync(profilesDir)) {
    const host = join(profilesDir, p, 'node_modules');
    if (existsSync(join(host, '@deepseek-ai', 'schemastery', 'package.json'))) {
      if (!existsSync(PLUGIN_NODE_MODULES)) symlinkSync(host, PLUGIN_NODE_MODULES, 'junction');
      return;
    }
  }
  throw new Error('找不到真实 @deepseek-ai/schemastery，无法执行加载门禁');
}

async function loadPlugin() {
  ensureResolvable();
  return import(pathToFileURL(PLUGIN_INDEX).href);
}

const indexSrc = read('index.js');
const clientSrc = read('client.js');
const patchSrc = read('cordis.patch.yml');
const dirSrc = read('lib/backup-directory.js');

/** 去掉整行注释（双斜杠行与块注释行），只留可执行代码——注释里引用历史路径是允许的。 */
function codeOnly(src) {
  return src
    .split('\n')
    .filter((line) => {
      const t = line.trim();
      if (t.startsWith('//')) return false;
      if (t.startsWith('*') || t.startsWith('/*')) return false;
      return true;
    })
    .join('\n');
}

// ---------- 源码与安装包不得残留写死盘符 ----------

test('NH-1 安装补丁不得写死任何备份目录', () => {
  assert.doesNotMatch(
    patchSrc,
    /^\s*(localBackupDir|backupDirectory)\s*:/m,
    '自带 cordis.patch.yml 不得插入目录配置——那是用户的配置，不是插件的默认值',
  );
});

test('NH-2 index.js 不得残留写死的 K: 盘字面量', () => {
  assert.doesNotMatch(codeOnly(indexSrc), /K:\/Backup/i, 'index.js 可执行代码不得再出现 K:/Backup');
});

test('NH-3 client.js 不得用 K: 盘做 placeholder', () => {
  // client.js 源码里是转义后的 `K:\\Backup`（两个反斜杠字面量），正则要同时覆盖 / 与 \
  assert.doesNotMatch(clientSrc, /K:(\\\\|\\|\/)Backup/i, 'UI 提示不得暗示 K: 盘');
});

test('NH-4 解析层不得残留写死盘符常量', () => {
  assert.doesNotMatch(codeOnly(dirSrc), /K:\/Backup/i, 'backup-directory.js 可执行代码不得再出现 K:/Backup');
  // 默认目录必须是运行时计算，不能是模块级字面量常量
  assert.doesNotMatch(
    codeOnly(dirSrc),
    /export const DEFAULT_BACKUP_DIRECTORY\s*=/,
    '不得再导出写死的默认目录常量',
  );
});

// ---------- schema 默认值必须为空 ----------

test('NH-5 backupDirectory / localBackupDir 的 schema 默认值必须是空串', () => {
  // 默认值非空会让 `??` 链永远不落到 localBackupDir（本次事故的第二层根因）
  assert.match(
    indexSrc,
    /backupDirectory:\s*z\.string\(\)\.default\(''\)/,
    'backupDirectory 默认值必须是空串',
  );
  assert.match(
    indexSrc,
    /localBackupDir:\s*z\.string\(\)\.default\(''\)/,
    'localBackupDir 默认值必须是空串',
  );
});

// ---------- 解析必须只有一处实现 ----------

test('NH-6 stateDirOf 必须委托 lib/backup-directory.js，不得自带第二套解析', () => {
  assert.match(indexSrc, /stateDirOf[\s\S]{0,400}?resolveBackupDirectory/,
    'stateDirOf 必须调用 resolveBackupDirectory（单一解析源）');
  // 旧实现是 `backupDirectory ?? localBackupDir ?? DEFAULT`；不得复活
  assert.doesNotMatch(
    indexSrc,
    /unwrapVolatile\(config\?\.backupDirectory\)\s*\?\?\s*unwrapVolatile\(config\?\.localBackupDir\)/,
    '不得保留旧的 ?? 解析链（空串不会被 ?? 跳过）',
  );
});

// ---------- 真实加载后的行为（真 schema + 真解析） ----------

test('NH-7 全新安装（空配置）落到用户主目录，不是任何写死盘符', async () => {
  const { Config } = await loadPlugin();
  const { resolveBackupDirectory } = await import('../lib/backup-directory.js');
  const parsed = Config({});
  const dir = resolveBackupDirectory(parsed);
  assert.ok(dir.startsWith(homedir()), `全新安装必须落在用户主目录下，实际 ${dir}`);
  assert.doesNotMatch(dir, /K:/i, `全新安装不得落到 K: 盘，实际 ${dir}`);
});

test('NH-8 只配 localBackupDir 时它必须真正生效（本次事故的直接回归）', async () => {
  const { Config } = await loadPlugin();
  const { resolveBackupDirectory } = await import('../lib/backup-directory.js');
  const parsed = Config({ localBackupDir: 'G:/Backup/odoo' });
  assert.equal(
    resolveBackupDirectory(parsed),
    'G:/Backup/odoo',
    '用户配的 localBackupDir 必须生效，不能被 schema 默认值顶掉',
  );
});

test('NH-9 两个字段都配时 backupDirectory 优先', async () => {
  const { Config } = await loadPlugin();
  const { resolveBackupDirectory } = await import('../lib/backup-directory.js');
  const parsed = Config({ backupDirectory: 'X:/new', localBackupDir: 'G:/old' });
  assert.equal(resolveBackupDirectory(parsed), 'X:/new');
});
