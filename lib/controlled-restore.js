/**
 * v0.7.0 M4 — 受控三通道事务自动恢复（extra_paths + sqlite_snapshots + secrets_bundle）。
 * 保留全部 v0.6.1 安全门禁：
 *  - 服务层角色断言（只允许 role === 'restore'）
 *  - 显式非根 targetRoot 与严格边界校验（禁 .. 逃逸）
 *  - 预览 → 显式二次确认（confirmed === true）
 *  - 事务 journal（未完成/损坏即阻断）+ 自动回滚 + 临时文件清理
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { restoreSecretEntry } from './secrets-bundle.js';

function errWithCode(code, message) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  return err;
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function assertRestoreRole(server) {
  if (!server || server.role !== 'restore') {
    throw errWithCode('E_ROLE_NOT_RESTORE', '仅允许向 role=restore 的恢复目标执行受控恢复');
  }
}

export function resolveUnderTargetRoot(targetRoot, rawDest) {
  if (typeof targetRoot !== 'string' || !targetRoot.startsWith('/') || targetRoot === '/' || targetRoot.split('/').includes('..')) {
    throw errWithCode('E_TARGET_ROOT_REQUIRED', '必须显式提供非根绝对路径 targetRoot');
  }
  const root = path.resolve(targetRoot);
  if (typeof rawDest !== 'string' || !rawDest.startsWith('/') || rawDest.split('/').includes('..')) {
    throw errWithCode('E_DEST_OUTSIDE_ROOT', `非法目标路径: ${rawDest}`);
  }
  const resolved = path.resolve(root, '.' + rawDest);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw errWithCode('E_DEST_OUTSIDE_ROOT', `目标路径越界: ${rawDest}`);
  }
  return resolved;
}

export function planControlledRestore({
  server, targetRoot, extraFiles = [], sqliteSnapshots = [], secretsBundle = [],
} = {}) {
  assertRestoreRole(server);
  if (typeof targetRoot !== 'string' || !targetRoot.startsWith('/') || targetRoot === '/' || targetRoot.split('/').includes('..')) {
    throw errWithCode('E_TARGET_ROOT_REQUIRED', '必须显式提供非根绝对路径 targetRoot');
  }
  const actions = [];
  for (const e of extraFiles) {
    actions.push({ channel: 'extra_paths', sourcePath: e.sourcePath, logicalPath: e.path, destPath: resolveUnderTargetRoot(targetRoot, e.path), sha256: e.sha256 });
  }
  for (const s of sqliteSnapshots) {
    actions.push({ channel: 'sqlite_snapshots', sourcePath: s.snapshotPath, logicalPath: s.path, destPath: resolveUnderTargetRoot(targetRoot, s.path), sha256: s.sha256, integrityCheck: s.integrityCheck });
  }
  for (const sec of secretsBundle) {
    actions.push({ channel: 'secrets_bundle', entry: sec, logicalPath: sec.path, destPath: resolveUnderTargetRoot(targetRoot, sec.path), sha256: sec.sha256 });
  }
  return {
    ok: true,
    serverName: server.name ?? '',
    targetRoot: path.resolve(targetRoot),
    previewToken: crypto.randomBytes(12).toString('hex'),
    actions,
    summary: {
      total: actions.length,
      extraPaths: extraFiles.length,
      sqliteSnapshots: sqliteSnapshots.length,
      secretsBundle: secretsBundle.length,
    },
  };
}

function writeJournal(journalPath, data) {
  const tmp = `${journalPath}.tmp-${process.pid}`;
  fs.mkdirSync(path.dirname(journalPath), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, journalPath);
}

function checkExistingJournal(journalPath) {
  if (!journalPath || !fs.existsSync(journalPath)) return;
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(journalPath, 'utf8')); } catch {
    throw errWithCode('E_EXTRAS_PENDING_TRANSACTION', '恢复事务 journal 已损坏，阻断继续恢复');
  }
  if (parsed?.status && !['committed', 'rolled_back'].includes(parsed.status)) {
    throw errWithCode('E_EXTRAS_PENDING_TRANSACTION', `存在未完成恢复事务 (${parsed.status})，阻断继续恢复`);
  }
}

export function executeControlledRestore({
  server, targetRoot, confirmed = false, previewPlan, journalPath, masterKey = null, failAfterIndex = null,
} = {}) {
  assertRestoreRole(server);
  if (confirmed !== true) {
    throw errWithCode('E_RESTORE_NOT_CONFIRMED', '必须经过预览并显式二次确认（confirmed=true）');
  }
  if (!previewPlan || !Array.isArray(previewPlan.actions)) {
    throw errWithCode('E_INVALID_PLAN', '缺少合法的 previewPlan');
  }
  if (typeof targetRoot !== 'string' || !targetRoot.startsWith('/') || targetRoot === '/' || targetRoot.split('/').includes('..')) {
    throw errWithCode('E_TARGET_ROOT_REQUIRED', '必须显式提供非根绝对路径 targetRoot');
  }
  if (!journalPath || typeof journalPath !== 'string') {
    throw errWithCode('E_JOURNAL_REQUIRED', '必须提供 journalPath');
  }
  checkExistingJournal(journalPath);
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctrl-restore-stage-'));
  const journal = {
    txId: crypto.randomBytes(8).toString('hex'),
    targetRoot: path.resolve(targetRoot),
    status: 'in_progress',
    applied: [],
    startedAt: new Date().toISOString(),
  };
  writeJournal(journalPath, journal);

  const rollbackRecords = [];
  const appliedReceipts = [];
  try {
    for (let i = 0; i < previewPlan.actions.length; i += 1) {
      if (typeof failAfterIndex === 'number' && i === failAfterIndex) {
        throw errWithCode('E_INJECTED_FAILURE', `模拟第 ${i} 项失败触发事务回滚`);
      }
      const act = previewPlan.actions[i];
      const dest = resolveUnderTargetRoot(targetRoot, act.logicalPath);
      const existed = fs.existsSync(dest);
      let backupPath = null;
      if (existed) {
        backupPath = path.join(stageDir, `bak-${i}`);
        fs.copyFileSync(dest, backupPath);
      }
      rollbackRecords.push({ dest, existed, backupPath });

      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (act.channel === 'extra_paths') {
        const actual = sha256File(act.sourcePath);
        if (act.sha256 && actual !== act.sha256) throw errWithCode('E_EXTRA_SHA_MISMATCH', dest);
        const tmp = path.join(path.dirname(dest), `.ext-${crypto.randomBytes(6).toString('hex')}`);
        fs.copyFileSync(act.sourcePath, tmp);
        fs.renameSync(tmp, dest);
        appliedReceipts.push({ channel: 'extra_paths', path: act.logicalPath, sha256: actual });
      } else if (act.channel === 'sqlite_snapshots') {
        if (act.integrityCheck !== 'ok') throw errWithCode('E_SQLITE_INTEGRITY', dest);
        const actual = sha256File(act.sourcePath);
        if (act.sha256 && actual !== act.sha256) throw errWithCode('E_SQLITE_SHA_MISMATCH', dest);
        const chk = execFileSync('python3', ['-c', 'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); print(c.execute("PRAGMA integrity_check").fetchone()[0]); c.close()', act.sourcePath], { encoding: 'utf8' }).trim();
        if (chk !== 'ok') throw errWithCode('E_SQLITE_INTEGRITY', chk);
        const tmp = path.join(path.dirname(dest), `.sq-${crypto.randomBytes(6).toString('hex')}`);
        fs.copyFileSync(act.sourcePath, tmp);
        fs.renameSync(tmp, dest);
        for (const suf of ['-wal', '-shm']) {
          try { if (fs.existsSync(dest + suf)) fs.unlinkSync(dest + suf); } catch {}
        }
        appliedReceipts.push({ channel: 'sqlite_snapshots', path: act.logicalPath, sha256: actual, integrityCheck: 'ok' });
      } else if (act.channel === 'secrets_bundle') {
        const r = restoreSecretEntry({ entry: act.entry, masterKey, targetPath: dest });
        appliedReceipts.push({ channel: 'secrets_bundle', path: act.logicalPath, sha256: r.sha256, mode: r.mode });
      } else {
        throw errWithCode('E_UNKNOWN_CHANNEL', act.channel);
      }
      journal.applied.push({ channel: act.channel, path: act.logicalPath });
      writeJournal(journalPath, journal);
    }
    journal.status = 'committed';
    journal.finishedAt = new Date().toISOString();
    writeJournal(journalPath, journal);
    return { ok: true, status: 'committed', txId: journal.txId, receipts: appliedReceipts };
  } catch (err) {
    for (let j = rollbackRecords.length - 1; j >= 0; j -= 1) {
      const rec = rollbackRecords[j];
      try {
        if (rec.existed && rec.backupPath && fs.existsSync(rec.backupPath)) {
          fs.copyFileSync(rec.backupPath, rec.dest);
        } else if (!rec.existed && fs.existsSync(rec.dest)) {
          fs.unlinkSync(rec.dest);
        }
      } catch {}
    }
    journal.status = 'rolled_back';
    journal.error = err?.message ?? String(err);
    journal.finishedAt = new Date().toISOString();
    writeJournal(journalPath, journal);
    throw err;
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}
