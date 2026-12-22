/**
 * v0.1.13 — backupDirectory 配置与目录验证（规格 §3.1 / §3.3 / §15）。
 * 目录不可用 → fail-closed，绝不静默回退其他路径。
 *
 * v0.5.0 — 消除写死盘符：
 *  1. 默认目录不再写死 `K:/Backup/odoo`（任何没有 K: 盘的机器首次备份都会
 *     `ENOENT: mkdir '\\?'`），改为运行时按平台算出 `homedir()/DSH-Odoo-Backups`。
 *  2. 修复优先级缺陷：schema 曾给 backupDirectory 填非空默认值，`??` 链永远
 *     落不到 localBackupDir，用户配的目录被静默忽略。空串/空白一律视为未配置。
 *  3. 解析在此处**单一实现**（含 volatile `{get()}` 解包），index.js 不再自带第二套。
 */
import { mkdir, stat, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';

/** 默认目录的目录名（不含盘符，拼到用户主目录下）。 */
export const DEFAULT_DIRECTORY_NAME = 'DSH-Odoo-Backups';

/**
 * 平台无关的默认备份目录：`homedir()/DSH-Odoo-Backups`。
 * 必须是函数——`homedir()` 在 Windows 上跟随用户配置，不能在模块加载期定死。
 */
export function defaultBackupDirectory() {
  return join(homedir(), DEFAULT_DIRECTORY_NAME);
}

/** 解包 DSH volatile 活引用 `{ get(): T }`；非引用原样返回。 */
function unwrap(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    return value.get();
  }
  return value;
}

/** 取「已配置且非空」的字符串；未配置/空串/纯空白一律返回 null。 */
function configured(value) {
  const raw = unwrap(value);
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed : null;
}

/**
 * 解析生效的备份根目录（唯一实现）。
 *
 * 优先级：backupDirectory → localBackupDir（兼容旧配置）→ 运行时默认目录。
 * 任一字段为空串/纯空白/非字符串都视为「未配置」，继续向后回落。
 */
export function resolveBackupDirectory(config = {}) {
  return (
    configured(config?.backupDirectory)
    ?? configured(config?.localBackupDir)
    ?? defaultBackupDirectory()
  );
}

/** 修改目录只影响新建任务；旧任务恢复用任务记录中的目录（§3.3 第 3/4 条）。 */
export function directoryForTask(task, currentDirectory) {
  if (task && typeof task.backupDirectory === 'string' && task.backupDirectory) {
    return task.backupDirectory;
  }
  return currentDirectory;
}

/**
 * 验证目录：不存在时按规则创建；真实探测写验证可写；探测文件必清理。
 * 任何失败返回 { ok:false, reason }，不回退默认路径。
 *
 * 失败原因里的路径必须是**真实目标路径**——Windows 在盘符不存在时会把
 * `\\?\K:\...` 截断成 `\\?\` 再报 ENOENT，只透传原始 message 用户看不到真凶。
 */
export async function validateDirectory(path, { create = true } = {}) {
  const target = String(path ?? '').trim();
  if (!target) return { ok: false, path: target, reason: '目录路径为空', exists: false, writable: false, created: false };
  let exists = false;
  let created = false;
  try {
    const st = await stat(target);
    if (!st.isDirectory()) {
      return { ok: false, path: target, reason: '路径存在但不是目录', exists: true, writable: false, created: false };
    }
    exists = true;
  } catch (e) {
    if (e?.code !== 'ENOENT') {
      return { ok: false, path: target, reason: `目录不可访问：${e?.message ?? e}`, exists: false, writable: false, created: false };
    }
    if (!create) {
      return { ok: false, path: target, reason: '目录不存在且未允许创建', exists: false, writable: false, created: false };
    }
    try {
      await mkdir(target, { recursive: true });
      created = true;
      exists = true;
    } catch (mkErr) {
      return {
        ok: false,
        path: target,
        reason: `目录创建失败（${target}）：${mkErr?.message ?? mkErr}`,
        exists: false,
        writable: false,
        created: false,
      };
    }
  }

  // 真实探测写（不只看字符串），随后清理
  const probe = join(target, `.dsh-odoo-write-probe-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  try {
    await writeFile(probe, 'ok', 'utf8');
    await stat(probe);
  } catch (e) {
    return { ok: false, path: target, reason: `目录不可写（${target}）：${e?.message ?? e}`, exists, writable: false, created };
  } finally {
    try { await rm(probe, { force: true }); } catch { /* ignore */ }
  }
  return { ok: true, path: target, exists, writable: true, created, reason: null };
}
