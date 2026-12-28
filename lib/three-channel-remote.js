/**
 * v0.7.1 — 三通道产物的**远端取回执行链**。
 *
 * v0.7.0 只交付了「通道模型 + 产物格式 + 预检接入」，但没有把远端文件真正取回本机：
 * prepareThreeChannels 把候选路径当本机路径直接读，而敏感配置与 SQLite 库都在
 * 远端服务器上。本模块补齐这条链：
 *
 *  - snapshotSqliteRemote：远端用 python3 调 SQLite Online Backup API 生成一致性快照，
 *    再把快照拉回本机暂存；**全程不裸拷贝活动 .db/.db-wal/.db-shm**。
 *  - fetchSecretsRemote：远端 base64 回传敏感文件内容到内存（不落盘），本机直接进 AEAD 通道。
 *  - downloadRemoteFile：scp 下载（ssh.js 未导出 scpDownload，此处按 buildScpArgs 实现）。
 *
 * 零主机名/业务名硬编码：所有路径都由调用方以「远端 POSIX 逻辑路径」传入。
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, unlinkSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { buildScpArgs } from './ssh.js';
import { parseSqliteSnapshotResult } from './sqlite-snapshot.js';

/**
 * 远端逻辑路径校验：只接受 POSIX 绝对路径。
 * 远端是 Linux，拒绝盘符/UNC/反斜杠，避免把本地路径语义混进远端。
 */
export function validateRemoteLogicalPath(rawPath, label = 'remotePath') {
  if (typeof rawPath !== 'string') throw new Error(`E_INVALID_REMOTE_PATH: ${label} 必须是字符串`);
  const p = rawPath.trim();
  if (!p || /[\0\r\n\t]/.test(p) || !p.startsWith('/') || p === '/' || p.split('/').includes('..')) {
    throw new Error(`E_INVALID_REMOTE_PATH: ${label} 非法`);
  }
  return p;
}

/** 本地落地路径校验：按本机平台语义（Windows 允许盘符/UNC）。 */
export function validateLocalPath(rawPath, label = 'localPath') {
  if (typeof rawPath !== 'string') throw new Error(`E_INVALID_LOCAL_PATH: ${label} 必须是字符串`);
  const p = rawPath.trim();
  const isAbsolute = p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\');
  const isRoot = p === '/' || /^[A-Za-z]:[\\/]$/.test(p) || p === '\\\\';
  const hasDotDot = p.split(/[\\/]/).includes('..');
  if (!p || /[\0\r\n\t]/.test(p) || !isAbsolute || isRoot || hasDotDot) {
    throw new Error(`E_INVALID_LOCAL_PATH: ${label} 非法`);
  }
  return p;
}

/** 远端 SQLite 快照脚本：Online Backup API + integrity_check + sha256。 */
export function buildRemoteSnapshotScript() {
  return [
    'set -e',
    'read -r SRC',
    'read -r DST',
    'test -f "$SRC" || { echo "E_SQLITE_SRC_MISSING"; exit 92; }',
    'command -v python3 >/dev/null 2>&1 || { echo "E_NO_PYTHON3"; exit 93; }',
    'python3 - "$SRC" "$DST" <<\'PYEOF\'',
    'import hashlib, os, sqlite3, sys',
    'src, dst = sys.argv[1], sys.argv[2]',
    's = sqlite3.connect(src)',
    'd = sqlite3.connect(dst)',
    's.backup(d)',
    'chk = d.execute("PRAGMA integrity_check").fetchone()[0]',
    'd.close()',
    's.close()',
    'if chk != "ok":',
    '    raise SystemExit("E_INTEGRITY: " + str(chk))',
    'os.chmod(dst, 0o600)',
    'h = hashlib.sha256()',
    'with open(dst, "rb") as f:',
    '    for c in iter(lambda: f.read(65536), b""):',
    '        h.update(c)',
    'print("===DSH_SQLITE_SNAPSHOT_BEGIN===")',
    'print("integrity_check=ok")',
    'print("sha256=" + h.hexdigest())',
    'print("size_bytes=" + str(os.path.getsize(dst)))',
    'print("mode=" + str(os.stat(dst).st_mode & 0o777))',
    'print("===DSH_SQLITE_SNAPSHOT_END===")',
    'PYEOF',
  ].join('\n');
}

/** 远端敏感文件 base64 回传脚本：路径集合与顺序双重核对。 */
export function buildRemoteFetchSecretsScript(paths = []) {
  const list = paths.map((p) => validateRemoteLogicalPath(p, 'path')).join('\\n');
  return [
    'set -e',
    'read -r COUNT',
    'i=0',
    'while [ "$i" -lt "$COUNT" ]; do',
    '  read -r P',
    '  if [ ! -f "$P" ]; then echo "E_SECRET_MISSING $P"; exit 92; fi',
    '  echo "===DSH_SECRET_BEGIN==="',
    '  echo "path=$P"',
    '  echo "sha256=$(sha256sum "$P" | cut -d" " -f1)"',
    '  echo "mode=$(stat -c %a "$P")"',
    '  echo "size_bytes=$(stat -c %s "$P")"',
    '  echo "base64=$(base64 -w0 "$P" 2>/dev/null || base64 "$P" | tr -d "\\n")"',
    '  echo "===DSH_SECRET_END==="',
    '  i=$((i+1))',
    'done',
  ].join('\n');
}

/** 解析远端敏感文件回执：路径集合与顺序必须与请求完全一致，否则整体失败。 */
export function parseRemoteSecrets(stdout, expectedPaths = []) {
  const text = String(stdout ?? '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const entries = [];
  let cur = null;
  for (const line of lines) {
    if (line === '===DSH_SECRET_BEGIN===') { cur = {}; continue; }
    if (line === '===DSH_SECRET_END===') { if (cur) entries.push(cur); cur = null; continue; }
    if (!cur) continue;
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    cur[line.slice(0, idx)] = line.slice(idx + 1);
  }
  if (entries.length !== expectedPaths.length) {
    throw new Error(`E_SECRET_COUNT_MISMATCH: 期望 ${expectedPaths.length} 项，实得 ${entries.length} 项`);
  }
  for (let i = 0; i < entries.length; i += 1) {
    const want = validateRemoteLogicalPath(expectedPaths[i], 'path');
    if (entries[i].path !== want) {
      throw new Error(`E_SECRET_PATH_MISMATCH: 第 ${i + 1} 项期望 ${want}，实得 ${entries[i].path ?? ''}`);
    }
    const b64 = String(entries[i].base64 ?? '');
    if (!b64) throw new Error(`E_SECRET_EMPTY: ${want} 内容为空`);
    const buf = Buffer.from(b64, 'base64');
    const sha = createHash('sha256').update(buf).digest('hex');
    if (sha !== String(entries[i].sha256 ?? '').toLowerCase()) {
      buf.fill(0);
      throw new Error(`E_SECRET_SHA_MISMATCH: ${want} 摘要不一致`);
    }
    entries[i].buffer = buf;
  }
  return entries;
}

/** 用 scp 下载远端文件到本机（ssh.js 未导出 scpDownload，此处按 buildScpArgs 实现）。 */
export function downloadRemoteFile({
  server, remotePath, localPath, exec = spawn, timeoutMs = 600000,
} = {}) {
  const remote = validateRemoteLogicalPath(remotePath, 'remotePath');
  const local = validateLocalPath(localPath, 'localPath');
  mkdirSync(dirname(local), { recursive: true });
  const args = buildScpArgs(server, { direction: 'download', remotePath: remote, localPath: local });
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = exec('scp', args, { windowsHide: true });
    } catch (e) {
      reject(new Error(`E_SCP_SPAWN: ${String(e?.message ?? e)}`));
      return;
    }
    const errChunks = [];
    child.stderr?.on('data', (c) => errChunks.push(c));
    const timer = timeoutMs > 0 ? setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error('E_SCP_TIMEOUT'));
    }, timeoutMs) : null;
    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      reject(new Error(`E_SCP_ERROR: ${String(e?.message ?? e)}`));
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (code === 0) {
        try { chmodSync(local, 0o600); } catch { /* ignore */ }
        resolve({ ok: true, path: local });
      } else {
        reject(new Error(`E_SCP_FAILED: 退出码 ${code} ${Buffer.concat(errChunks).toString('utf8').slice(0, 300)}`));
      }
    });
  });
}

/**
 * 远端 SQLite 一致性快照：远端生成 → 拉回本机暂存 → 校验摘要与完整性。
 */
export async function snapshotSqliteRemote({
  server, remotePath, localPath, execRemote, exec = spawn, timeoutMs = 600000,
} = {}) {
  const remote = validateRemoteLogicalPath(remotePath, 'remotePath');
  const local = validateLocalPath(localPath, 'localPath');
  const remoteTmp = `/tmp/.dsh-sqlite-snap-${randomBytes(8).toString('hex')}.db`;
  const script = buildRemoteSnapshotScript();
  const res = await execRemote(server, script, {
    stdin: `${remote}\n${remoteTmp}\n`,
    timeoutMs,
  });
  if (res?.code !== 0) {
    throw new Error(`E_REMOTE_SNAPSHOT_FAILED: ${String(res?.stderr ?? res?.stdout ?? '').slice(0, 300)}`);
  }
  const parsed = parseSqliteSnapshotResult(res.stdout);
  if (!parsed.ok) throw new Error(`E_REMOTE_SNAPSHOT_INVALID: ${parsed.reason}`);
  try {
    await downloadRemoteFile({ server, remotePath: remoteTmp, localPath: local, exec, timeoutMs });
  } finally {
    // 远端临时快照用完即删（不留明文活动库副本）
    await execRemote(server, `read -r P; rm -f "$P"; echo OK`, { stdin: `${remoteTmp}\n`, timeoutMs: 60000 })
      .catch(() => {});
  }
  const buf = readFileSync(local);
  const actual = createHash('sha256').update(buf).digest('hex');
  buf.fill(0);
  if (actual !== parsed.sha256) {
    try { unlinkSync(local); } catch { /* ignore */ }
    throw new Error('E_SNAPSHOT_SHA_MISMATCH: 拉回的快照与远端摘要不一致');
  }
  return {
    ok: true, path: local, sha256: actual, integrityCheck: 'ok', sizeBytes: parsed.sizeBytes,
  };
}

/**
 * 远端敏感文件取回：内容只在内存中，绝不落盘。
 * 返回 { path, buffer, sha256, mode, sizeBytes }[]，调用方负责把 buffer 送进 AEAD 通道并清零。
 */
export async function fetchSecretsRemote({
  server, paths = [], execRemote, timeoutMs = 300000,
} = {}) {
  const list = paths.map((p) => validateRemoteLogicalPath(p, 'path'));
  if (list.length === 0) return [];
  const script = buildRemoteFetchSecretsScript(list);
  const res = await execRemote(server, script, {
    stdin: `${list.length}\n${list.join('\n')}\n`,
    timeoutMs,
  });
  if (res?.code !== 0) {
    const entries = parseRemoteSecrets(res?.stdout ?? '', list);
    for (const e of entries) e.buffer?.fill(0);
    throw new Error(`E_REMOTE_FETCH_FAILED: ${String(res?.stderr ?? '').slice(0, 300)}`);
  }
  return parseRemoteSecrets(res?.stdout ?? '', list);
}

export { join as joinPath, existsSync, statSync, writeFileSync };
