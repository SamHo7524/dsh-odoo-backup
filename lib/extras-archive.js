/** Narrow, streaming tar reader for extras only. Never delegates filesystem writes to tar.
 * Supported: regular files/directories, ustar/GNU longname, local PAX path/size,
 * gzip and (when supplied by this Node runtime) zstd. Links, sparse files and
 * unknown extensions fail closed. Ownership, ACLs and special mode bits are not restored.
 */
import { constants } from 'node:fs';
import { lstat, mkdir, open, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import * as zlib from 'node:zlib';

const LIMITS = Object.freeze({
  maxEntries: 100000, maxPathBytes: 4096, maxMetadataBytes: 1024 * 1024,
  maxFileBytes: 16 * 1024 ** 3, maxTotalBytes: 32 * 1024 ** 3,
});
const utf8 = new TextDecoder('utf-8', { fatal: true });
function fail(code, message) { throw Object.assign(new Error(`${code}: ${message}`), { code }); }

/** Portable names deliberately reject Windows aliases even when running on POSIX. */
export function safeArchivePath(raw, { directory = false } = {}) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > LIMITS.maxPathBytes
      || /[\x00-\x1f\x7f\\:]/.test(raw) || raw.startsWith('/')) {
    fail('E_ARCHIVE_PATH', 'absolute, control, backslash or device path');
  }
  const parts = raw.split('/').filter((p) => p !== '' && p !== '.');
  for (const part of parts) {
    if (part === '..' || /[. ]$/.test(part) || /^[<>"|?*]/.test(part) || /[<>"|?*]/.test(part)
        || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)) {
      fail('E_ARCHIVE_PATH', `unsafe path component: ${part}`);
    }
  }
  const path = parts.join('/');
  if ((!path && !directory) || path.startsWith('-')) fail('E_ARCHIVE_PATH', 'empty or option-like member');
  return path;
}

function text(bytes) {
  const end = bytes.indexOf(0);
  return utf8.decode(end < 0 ? bytes : bytes.subarray(0, end));
}

function number(bytes, label) {
  if (bytes[0] & 0x80) {
    if (bytes[0] & 0x40) fail('E_TAR_HEADER', `negative ${label}`);
    let n = BigInt(bytes[0] & 0x7f);
    for (let i = 1; i < bytes.length; i += 1) n = (n << 8n) | BigInt(bytes[i]);
    if (n > BigInt(Number.MAX_SAFE_INTEGER)) fail('E_TAR_LIMIT', `${label} exceeds safe integer`);
    return Number(n);
  }
  const value = text(bytes).trim();
  if (!/^[0-7]*$/.test(value)) fail('E_TAR_HEADER', `invalid octal ${label}`);
  const n = Number.parseInt(value || '0', 8);
  if (!Number.isSafeInteger(n)) fail('E_TAR_LIMIT', `${label} exceeds safe integer`);
  return n;
}

class Reader {
  constructor(stream, maxBytes) {
    this.iterator = stream[Symbol.asyncIterator](); this.buffer = Buffer.alloc(0);
    this.position = 0; this.total = 0; this.maxBytes = maxBytes;
  }
  async take(n, eof = false) {
    const chunks = []; let got = 0;
    while (got < n) {
      if (this.position === this.buffer.length) {
        const next = await this.iterator.next();
        if (next.done) {
          if (!got && eof) return null;
          fail('E_TAR_TRUNCATED', 'archive ended inside header or member');
        }
        this.buffer = next.value; this.position = 0; this.total += this.buffer.length;
        if (this.total > this.maxBytes) fail('E_TAR_LIMIT', 'expanded archive is too large');
      }
      const size = Math.min(n - got, this.buffer.length - this.position);
      chunks.push(this.buffer.subarray(this.position, this.position + size));
      this.position += size; got += size;
    }
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, n);
  }
  async consume(size, sink) {
    while (size > 0) {
      const chunk = await this.take(Math.min(size, 64 * 1024));
      if (sink) await sink(chunk);
      size -= chunk.length;
    }
  }
}

function parsePax(body) {
  const values = new Map(); let pos = 0;
  while (pos < body.length) {
    const space = body.indexOf(32, pos);
    if (space < pos || space - pos > 10) fail('E_TAR_PAX', 'invalid PAX length');
    const raw = body.subarray(pos, space).toString('ascii');
    const len = Number(raw);
    if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(len) || pos + len > body.length || len <= space - pos + 2
        || body[pos + len - 1] !== 10) fail('E_TAR_PAX', 'truncated PAX record');
    const record = utf8.decode(body.subarray(space + 1, pos + len - 1));
    const eq = record.indexOf('=');
    if (eq < 1) fail('E_TAR_PAX', 'missing PAX key');
    const key = record.slice(0, eq); const value = record.slice(eq + 1);
    if (values.has(key)) fail('E_TAR_PAX', `duplicate PAX key ${key}`);
    if (!['path', 'size', 'mtime', 'atime', 'ctime', 'uid', 'gid', 'uname', 'gname', 'charset', 'comment'].includes(key)) {
      fail('E_TAR_UNSUPPORTED', `unsupported PAX key ${key}`);
    }
    if (key === 'size' && (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value)))) fail('E_TAR_PAX', 'invalid PAX size');
    values.set(key, value); pos += len;
  }
  return values;
}

function register(seen, path, directory) {
  const parts = path ? path.split('/') : [];
  for (let i = 1; i < parts.length; i += 1) {
    const parent = parts.slice(0, i).join('/'); const key = parent.normalize('NFC').toLowerCase();
    const previous = seen.get(key);
    if (previous && (!previous.directory || previous.path !== parent)) fail('E_TAR_DUPLICATE', `file/alias ancestor ${parent}`);
    if (!previous) seen.set(key, { path: parent, directory: true, implicit: true });
  }
  const key = path.normalize('NFC').toLowerCase(); const previous = seen.get(key);
  if (previous && (!previous.implicit || !directory || previous.path !== path)) fail('E_TAR_DUPLICATE', `duplicate or conflicting member ${path}`);
  seen.set(key, { path, directory, implicit: false });
}

async function writeAll(file, bytes) {
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await file.write(bytes, offset, bytes.length - offset);
    if (!bytesWritten) fail('E_ARCHIVE_WRITE', 'short file write');
    offset += bytesWritten;
  }
}

async function traverse(filePath, { compression = null, limits = {}, onEntry } = {}) {
  const cap = { ...LIMITS, ...limits };
  const before = await lstat(filePath);
  if (!before.isFile() || before.isSymbolicLink()) fail('E_ARCHIVE_TYPE', 'archive must be a regular file');
  const file = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let input; let stream;
  try {
    const opened = await file.stat();
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) fail('E_ARCHIVE_CHANGED', 'archive changed while opening');
    input = file.createReadStream({ autoClose: false }); stream = input;
    if (compression === 'gzip') stream = input.pipe(zlib.createGunzip());
    else if (compression === 'zstd') {
      if (typeof zlib.createZstdDecompress !== 'function') fail('E_ZSTD_UNSUPPORTED', 'Node runtime has no zstd decoder');
      stream = input.pipe(zlib.createZstdDecompress());
    } else if (compression !== null) fail('E_TAR_UNSUPPORTED', 'unsupported compression');
    if (stream !== input) input.on('error', (error) => stream.destroy(error));
    const reader = new Reader(stream, cap.maxTotalBytes);
    const seen = new Map(); let pending = new Map(); let longName = null; let entries = 0;
    for (;;) {
      const block = await reader.take(512);
      if (block.every((b) => b === 0)) {
        if (!(await reader.take(512)).every((b) => b === 0)) fail('E_TAR_HEADER', 'single tar terminator block');
        if (pending.size || longName !== null) fail('E_TAR_HEADER', 'orphan extension header');
        let trailing;
        while ((trailing = await reader.take(512, true))) {
          if (!trailing.every((b) => b === 0)) fail('E_TAR_HEADER', 'data after tar terminator');
        }
        break;
      }
      if (++entries > cap.maxEntries) fail('E_TAR_LIMIT', 'too many tar entries');
      const expected = number(block.subarray(148, 156), 'checksum');
      let actual = 0;
      for (let i = 0; i < 512; i += 1) actual += i >= 148 && i < 156 ? 32 : block[i];
      if (expected !== actual) fail('E_TAR_CHECKSUM', 'tar header checksum mismatch');
      const magic = block.subarray(257, 263).toString('ascii');
      if (magic !== 'ustar\0' && magic !== 'ustar ' && !block.subarray(257, 263).every((b) => b === 0)) fail('E_TAR_HEADER', 'unknown tar format');
      const type = String.fromCharCode(block[156]);
      const size = number(block.subarray(124, 136), 'size');
      const mode = number(block.subarray(100, 108), 'mode');
      let rawName = text(block.subarray(0, 100));
      if (magic === 'ustar\0') { const prefix = text(block.subarray(345, 500)); if (prefix) rawName = `${prefix}/${rawName}`; }
      if (['x', 'g', 'L'].includes(type)) {
        if (size > cap.maxMetadataBytes) fail('E_TAR_LIMIT', 'extension header too large');
        const body = await reader.take(size);
        await reader.consume((512 - size % 512) % 512);
        if (type === 'L') {
          if (longName !== null) fail('E_TAR_HEADER', 'duplicate GNU longname');
          longName = text(body);
          if (!longName) fail('E_TAR_HEADER', 'empty GNU longname');
        } else {
          const values = parsePax(body);
          if (type === 'g') {
            if (values.has('path') || values.has('size')) fail('E_TAR_UNSUPPORTED', 'global PAX path/size');
          } else {
            for (const [key, value] of values) {
              if (pending.has(key)) fail('E_TAR_PAX', `repeated extended key ${key}`);
              pending.set(key, value);
            }
          }
        }
        continue;
      }
      if (!['0', '\0', '5'].includes(type)) fail('E_TAR_TYPE', `links/special/unknown tar type ${JSON.stringify(type)}`);
      if (pending.has('path') && longName !== null && pending.get('path') !== longName) fail('E_TAR_HEADER', 'conflicting PAX/GNU paths');
      rawName = pending.get('path') ?? longName ?? rawName;
      const effectiveSize = pending.has('size') ? Number(pending.get('size')) : size;
      const directory = type === '5';
      if (effectiveSize > cap.maxFileBytes) fail('E_TAR_LIMIT', 'tar member too large');
      if (directory && effectiveSize !== 0) fail('E_TAR_HEADER', 'directory has a data payload');
      const path = safeArchivePath(rawName, { directory });
      register(seen, path, directory); pending = new Map(); longName = null;
      const handler = await onEntry?.({ path, directory, size: effectiveSize, mode: mode & 0o777 });
      try { await reader.consume(effectiveSize, handler?.write); }
      finally { await handler?.close?.(); }
      await reader.consume((512 - effectiveSize % 512) % 512);
    }
    const after = await file.stat();
    if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs) fail('E_ARCHIVE_CHANGED', 'archive changed while reading');
  } finally {
    stream?.destroy(); input?.destroy(); await file.close();
  }
}

/** Read one regular outer member. All headers (including unrelated members) are checked. */
export async function readTarMember(filePath, member, { outputPath = null, maxBytes = LIMITS.maxFileBytes } = {}) {
  const wanted = safeArchivePath(member); let found = false; let bytes = 0; let owned = false;
  const chunks = []; const hash = createHash('sha256');
  try {
    await traverse(filePath, { onEntry: async (entry) => {
      if (entry.path !== wanted) return null;
      if (entry.directory) fail('E_ARCHIVE_TYPE', 'requested member is a directory');
      if (entry.size > maxBytes) fail('E_TAR_LIMIT', 'requested member exceeds limit');
      found = true;
      const out = outputPath ? await open(outputPath, 'wx', 0o600) : null;
      owned = !!out;
      return {
        write: async (chunk) => { bytes += chunk.length; hash.update(chunk); if (out) await writeAll(out, chunk); else chunks.push(Buffer.from(chunk)); },
        close: async () => { if (out) { try { await out.sync(); } finally { await out.close(); } } },
      };
    } });
    return { found, bytes, sha256: hash.digest('hex'), data: outputPath ? null : Buffer.concat(chunks) };
  } catch (error) {
    if (owned) await rm(outputPath, { force: true });
    throw error;
  }
}

/** Materialize only safe regular files/directories inside a new private staging tree. */
export async function extractSafeTar(filePath, outDir, { compression = null, limits } = {}) {
  await mkdir(outDir, { mode: 0o700 });
  await traverse(filePath, { compression, limits, onEntry: async (entry) => {
    if (!entry.path) return null;
    const target = join(outDir, ...entry.path.split('/'));
    if (entry.directory) { await mkdir(target, { recursive: true, mode: 0o700 }); return null; }
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    const file = await open(target, 'wx', (entry.mode & 0o777) | 0o600);
    return { write: (chunk) => writeAll(file, chunk), close: async () => { try { await file.sync(); } finally { await file.close(); } } };
  } });
}
