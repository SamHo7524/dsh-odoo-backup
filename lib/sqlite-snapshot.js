/**
 * v0.7.0 M2 — SQLite Online Backup API 一致性快照（纯本地，零主机/业务名硬编码）。
 *
 * 禁止把活动 .db / .db-wal / .db-shm 裸拷贝进 extraPaths；
 * 通过 python3 sqlite3.Connection.backup() 生成一致性快照，
 * 校验 PRAGMA integrity_check、SHA-256、权限 0o600，失败必清理半成品。
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, chmodSync, existsSync, unlinkSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const SQLITE_SNAPSHOT_BEGIN = '===DSH_SQLITE_SNAPSHOT_BEGIN===';
export const SQLITE_SNAPSHOT_END = '===DSH_SQLITE_SNAPSHOT_END===';

export function validateSnapshotPath(rawPath, label = 'path') {
  if (typeof rawPath !== 'string') throw new Error(`E_INVALID_PATH: ${label} 必须是字符串`);
  const p = rawPath.trim();
  if (!p || /[\0\r\n\t]/.test(p) || !p.startsWith('/') || p === '/' || p.split('/').includes('..')) {
    throw new Error(`E_INVALID_PATH: ${label} 非法`);
  }
  return p;
}

/** 生成 Python 源码；参数全部经 sys.argv 传入，绝不拼接 shell 字符串。 */
export function buildSqliteSnapshotPythonCode() {
  return [
    'import hashlib, os, sqlite3, sys',
    'src, dst = sys.argv[1], sys.argv[2]',
    'if not os.path.isfile(src):',
    '    raise SystemExit("E_SRC_MISSING: source not a regular file")',
    'try:',
    '    s = sqlite3.connect(src)',
    '    d = sqlite3.connect(dst)',
    // Online Backup API 的方向：源连接调用 backup(目标连接)。
    // 写成 d.backup(s) 或把源设为 mode=ro 都会得到空快照/只读错误。
    '    s.backup(d)',
    '    chk = d.execute("PRAGMA integrity_check").fetchone()[0]',
    '    d.close()',
    '    s.close()',
    '    if chk != "ok":',
    '        raise SystemExit("E_INTEGRITY: " + str(chk))',
    '    os.chmod(dst, 0o600)',
    '    h = hashlib.sha256()',
    '    with open(dst, "rb") as f:',
    '        for c in iter(lambda: f.read(65536), b""):',
    '            h.update(c)',
    '    print("===DSH_SQLITE_SNAPSHOT_BEGIN===")',
    '    print("integrity_check=ok")',
    '    print("sha256=" + h.hexdigest())',
    '    print("size_bytes=" + str(os.path.getsize(dst)))',
    '    print("mode=" + str(os.stat(dst).st_mode & 0o777))',
    '    print("===DSH_SQLITE_SNAPSHOT_END===")',
    'except Exception as e:',
    '    try:',
    '        if os.path.exists(dst):',
    '            os.unlink(dst)',
    '    except Exception:',
    '        pass',
    '    raise SystemExit("E_SQLITE_SNAPSHOT_FAILED: " + str(e))',
  ].join('\n');
}

/** 解析器容错 CRLF / 孤立 CR，任何缺标记/损坏/非 ok/无效 SHA 均 fail-closed。 */
export function parseSqliteSnapshotResult(output, { requireIntegrityOk = true } = {}) {
  const text = String(output ?? '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const begin = lines.indexOf(SQLITE_SNAPSHOT_BEGIN);
  const end = lines.indexOf(SQLITE_SNAPSHOT_END);
  if (begin < 0 || end <= begin) return { ok: false, reason: 'missing snapshot markers' };
  const fields = {};
  for (const line of lines.slice(begin + 1, end)) {
    const idx = line.indexOf('=');
    if (idx > 0) fields[line.slice(0, idx)] = line.slice(idx + 1);
  }
  if (requireIntegrityOk && fields.integrity_check !== 'ok') return { ok: false, reason: 'integrity_check not ok' };
  if (!/^[0-9a-f]{64}$/i.test(String(fields.sha256 ?? ''))) return { ok: false, reason: 'invalid sha256' };
  const sizeBytes = Number(fields.size_bytes);
  if (!Number.isInteger(sizeBytes) || sizeBytes < 0) return { ok: false, reason: 'invalid size_bytes' };
  return {
    ok: true,
    integrityCheck: fields.integrity_check ?? 'ok',
    sha256: fields.sha256.toLowerCase(),
    sizeBytes,
    mode: Number(fields.mode ?? 0o600),
  };
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function snapshotSqliteLocal({
  srcPath, dstPath, python = 'python3', code = buildSqliteSnapshotPythonCode(),
} = {}) {
  const src = validateSnapshotPath(srcPath, 'srcPath');
  const dst = validateSnapshotPath(dstPath, 'dstPath');
  if (src === dst) throw new Error('E_INVALID_PATH: srcPath 与 dstPath 不能相同');
  mkdirSync(dirname(dst), { recursive: true });
  if (existsSync(dst)) unlinkSync(dst);
  let output;
  try {
    output = execFileSync(python, ['-c', code, src, dst], { encoding: 'utf8', timeout: 600000 });
  } catch (err) {
    if (existsSync(dst)) { try { unlinkSync(dst); } catch {} }
    throw new Error(`E_SQLITE_SNAPSHOT_FAILED: ${String(err?.message ?? err).slice(0, 300)}`);
  }
  const parsed = parseSqliteSnapshotResult(output);
  if (!parsed.ok) {
    if (existsSync(dst)) { try { unlinkSync(dst); } catch {} }
    throw new Error(`E_SQLITE_SNAPSHOT_FAILED: ${parsed.reason}`);
  }
  let actual;
  try {
    actual = sha256Hex(readFileSync(dst));
    chmodSync(dst, 0o600);
  } catch (err) {
    if (existsSync(dst)) { try { unlinkSync(dst); } catch {} }
    throw err;
  }
  if (actual !== parsed.sha256) {
    if (existsSync(dst)) { try { unlinkSync(dst); } catch {} }
    throw new Error('E_SQLITE_SHA_MISMATCH: 快照摘要与 Python 输出不一致');
  }
  return { ok: true, path: dst, sha256: actual, integrityCheck: 'ok', sizeBytes: parsed.sizeBytes, mode: 0o600 };
}

export function verifySnapshotManifest(entries = []) {
  const results = [];
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || typeof e !== 'object' || !/^[0-9a-f]{64}$/i.test(String(e.sha256 ?? ''))) {
      results.push({ path: e?.path ?? '', ok: false, reason: 'invalid_sha256' });
      continue;
    }
    try {
      const p = validateSnapshotPath(e.path, 'path');
      const actual = sha256Hex(readFileSync(p));
      results.push({ path: p, ok: actual === e.sha256.toLowerCase(), sha256: actual });
    } catch (err) {
      results.push({ path: e?.path ?? '', ok: false, reason: String(err?.message ?? err) });
    }
  }
  return { ok: results.length > 0 && results.every((r) => r.ok), results };
}

export function tempSnapshotName(prefix = 'sqlite-snap') {
  return `${prefix}-${randomBytes(8).toString('hex')}.db`;
}
