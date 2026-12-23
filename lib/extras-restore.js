/** v0.6.1 local extras compensating transaction (not a remote executor).
 * WAL and protected originals survive interruptions. Recovery is manual, never replayed.
 * The root must be trusted and quiescent: portable Node paths are not an openat sandbox
 * against a hostile same-UID process. File fsync is mandatory; directory fsync has explicit
 * platform limitations. Committed originals are retained for operator-controlled cleanup.
 */
import { constants } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { detectFormat, decryptFile } from './crypto.js';
import { validateExtraName, validateExtraPath } from './extra-paths.js';
import { extractSafeTar, readTarMember, safeArchivePath } from './extras-archive.js';
import { checkRestoreIdentity, normalizeServerId } from './server-identity.js';

export const EXTRAS_RESTORE_VERSION = '1.1';
const TX_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const TERMINAL = new Set(['committed', 'rolled_back', 'preflight_failed', 'refused']);
const STATES = new Set([...TERMINAL, 'prepared', 'applying', 'rolling_back', 'manual_intervention_required']);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const key = (path) => resolve(path).normalize('NFC').toLowerCase();
function failure(code, message) { return Object.assign(new Error(`${code}: ${message}`), { code }); }
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((name) => `${JSON.stringify(name)}:${canonicalJson(value[name])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
function contained(root, path, strict = false) {
  const rel = relative(key(root), key(path));
  return (!strict || !!rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
function overlap(a, b) { return contained(a, b) || contained(b, a); }
function rootCheck(root) {
  if (typeof root !== 'string' || !root || root !== root.trim() || !isAbsolute(root)) throw failure('E_TARGET_ROOT_REQUIRED', '绝对非根 targetRoot 必须显式提供');
  const path = resolve(root);
  if (path === parse(path).root) throw failure('E_TARGET_ROOT_INVALID', '拒绝文件系统根/卷根作为 targetRoot');
  safeArchivePath(relative(parse(path).root, path).split(sep).join('/'));
  if (root.replace(/\\/g, '/').split('/').includes('..')) throw failure('E_TARGET_TRAVERSAL', 'targetRoot 不允许 ..');
  return path;
}

export function defaultExtrasJournalDir() { return join(homedir(), '.dsh-odoo-backup', 'extras-journal'); }

/** Map a POSIX manifest path under root exactly once; never infer root from a manifest. */
export function validateRestoreDestination(dest, { root = null } = {}) {
  try {
    const checkedRoot = rootCheck(root);
    if (typeof dest !== 'string' || !dest || dest !== dest.trim()) throw failure('E_TARGET_INVALID', '恢复目标路径无效');
    if (dest.replace(/\\/g, '/').split('/').includes('..')) throw failure('E_TARGET_TRAVERSAL', '恢复目标路径不允许 ..');
    let path;
    // A caller may supply an already absolute *native* path within its explicit root.
    if (isAbsolute(dest) && contained(checkedRoot, resolve(dest), true)) path = resolve(dest);
    else {
      if (/^[A-Za-z]:|^\\|\\/.test(dest)) throw failure('E_TARGET_INVALID', '拒绝 Windows 驱动器/设备路径映射');
      const portable = safeArchivePath(dest.replace(/^\/+/, ''));
      path = resolve(checkedRoot, ...portable.split('/'));
    }
    safeArchivePath(relative(checkedRoot, path).split(sep).join('/'));
    if (!contained(checkedRoot, path, true)) throw failure('E_TARGET_ESCAPE', '恢复目标逃逸出 targetRoot');
    return { ok: true, path };
  } catch (error) { return { ok: false, code: error.code ?? 'E_TARGET_INVALID', reason: error.message }; }
}

/** Pure planning remains independently usable by the Host's pre-core identity checks. */
export function planExtrasRestoreTargets({ manifest, targets = {}, targetRoot = null, selected = null,
  sourceServerId = '', targetServerId = '', allowCrossServer = false, mappingApproved = false } = {}) {
  const errors = []; const wanted = [];
  const source = String(sourceServerId ?? ''); const target = String(targetServerId ?? '');
  if (!source || !target) errors.push({ code: 'E_IDENTITY_UNVERIFIED', message: '缺少源或目标 serverId' });
  else if (source !== target && !allowCrossServer) errors.push({ code: 'E_CROSS_SERVER_RESTORE', message: '跨服务器 extras 默认禁止恢复' });
  try { rootCheck(targetRoot); } catch (error) { errors.push({ code: error.code, message: error.message }); }
  if (!manifest || !Array.isArray(manifest.extras ?? [])) errors.push({ code: 'E_MANIFEST_INVALID', message: 'MANIFEST extras 必须为数组' });
  if (selected !== null && (!Array.isArray(selected) || selected.some((name) => typeof name !== 'string'))) errors.push({ code: 'E_SELECTION_INVALID', message: 'selected 必须为名称数组' });
  const extras = Array.isArray(manifest?.extras) ? manifest.extras : [];
  const picked = Array.isArray(selected) ? extras.filter((entry) => selected.includes(entry?.name)) : extras;
  const names = new Set(); const files = new Set(); const paths = new Set();
  for (const entry of picked) {
    try {
      const checkedName = validateExtraName(entry?.name); const checkedPath = validateExtraPath(entry?.path);
      if (!checkedName.ok || !checkedPath.ok) throw failure('E_MANIFEST_INVALID', checkedName.reason ?? checkedPath.reason);
      safeArchivePath(checkedName.name);
      const file = typeof entry.file === 'string' ? entry.file : '';
      if (safeArchivePath(file) !== file || file.includes('/') || file.includes('..') || !/^[A-Za-z0-9][A-Za-z0-9_.-]*\.tar(?:\.(?:gz|zst))?$/.test(file)) {
        throw failure('E_MANIFEST_INVALID', 'extras 文件名不是安全的归档 basename');
      }
      const sourcePath = `/${safeArchivePath(checkedPath.path.replace(/^\/+/, ''))}`;
      if (names.has(checkedName.name.toLowerCase()) || files.has(file.toLowerCase()) || paths.has(sourcePath.toLowerCase())) throw failure('E_DUPLICATE_TARGET', '重复的 extras 名称、归档或源路径');
      names.add(checkedName.name.toLowerCase()); files.add(file.toLowerCase()); paths.add(sourcePath.toLowerCase());
      const explicit = Object.prototype.hasOwnProperty.call(targets ?? {}, checkedPath.path);
      const mapped = explicit ? targets[checkedPath.path] : checkedPath.path;
      const crossServer = !!source && !!target && source !== target;
      // 跨 UUID 时，逐路径显式映射是强制项，即使源、目标绝对路径相同也必须
      // 在可信规划中列出；仅凭两个布尔值不能替代逐项确认。
      if (crossServer && (!allowCrossServer || !mappingApproved || !explicit)) {
        throw failure('E_MAPPING_NOT_APPROVED', '跨服务器恢复必须逐项显式映射，并要求 allowCrossServer 和 mappingApproved');
      }
      if (explicit && mapped !== checkedPath.path && !(allowCrossServer && mappingApproved)) throw failure('E_MAPPING_NOT_APPROVED', '映射需要 allowCrossServer 和 mappingApproved');
      const dest = validateRestoreDestination(mapped, { root: targetRoot });
      if (!dest.ok) throw failure(dest.code, dest.reason);
      if (wanted.some((previous) => overlap(previous.path, dest.path))) throw failure('E_DUPLICATE_TARGET', '映射目标重复或相互嵌套');
      if (entry.sha256 != null && entry.sha256 !== '' && !/^[a-f0-9]{64}$/i.test(entry.sha256)) throw failure('E_MANIFEST_INVALID', '归档 SHA-256 非法');
      if (entry.bytes != null && (!Number.isSafeInteger(entry.bytes) || entry.bytes < 0)) throw failure('E_MANIFEST_INVALID', '归档 bytes 非法');
      wanted.push({ name: checkedName.name, originalPath: checkedPath.path, path: dest.path, file,
        bytes: entry.bytes ?? null, sha256: entry.sha256?.toLowerCase() ?? '',
        manifestFiles: Array.isArray(entry.files) ? entry.files.slice() : null,
        treeSha256: typeof entry.treeSha256 === 'string' ? entry.treeSha256 : '',
        exclude: Array.isArray(entry.exclude) ? entry.exclude.slice() : [] });
    } catch (error) { errors.push({ code: error.code?.startsWith('E_ARCHIVE') ? 'E_MANIFEST_INVALID' : error.code ?? 'E_MANIFEST_INVALID', message: error.message }); }
  }
  if (Array.isArray(selected) && selected.some((name) => !extras.some((entry) => entry?.name === name))) errors.push({ code: 'E_NOTHING_SELECTED', message: 'selected 含包内不存在的条目' });
  return { ok: errors.length === 0, errors, targets: wanted, sourceServerId: source, targetServerId: target };
}

async function optionalStat(path) { try { return await lstat(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } }
function sameNode(a, b) { return a.dev === b.dev && a.ino === b.ino; }
function ordinaryDirectory(st, path) {
  if (st.isSymbolicLink()) throw failure('E_SYMLINK_REJECTED', `拒绝 symlink/junction：${path}`);
  if (!st.isDirectory()) throw failure('E_TARGET_TYPE', `目录路径不是普通目录：${path}`);
}

/** Check every absolute ancestor; pins do not claim protection against hostile same-UID races. */
async function directoryChain(path, { create = false, allowMissing = false } = {}) {
  path = resolve(path); const volume = parse(path).root;
  const pieces = relative(volume, path).split(sep).filter(Boolean); let current = volume;
  const pins = [];
  for (const piece of [null, ...pieces]) {
    if (piece !== null) current = join(current, piece);
    let st = await optionalStat(current);
    if (!st && create) { await mkdir(current, { mode: 0o700 }); st = await lstat(current); }
    if (!st) { if (allowMissing) break; throw failure('ENOENT', `目录不存在：${current}`); }
    ordinaryDirectory(st, current);
    const actual = await realpath(current);
    if (key(actual) !== key(current)) throw failure('E_PATH_ALIAS', `目录真实路径与计划不符：${current}`);
    pins.push({ path: current, real: actual, dev: st.dev, ino: st.ino });
  }
  return pins;
}
async function recheck(pins) {
  for (const pin of pins) {
    const st = await lstat(pin.path); ordinaryDirectory(st, pin.path);
    if (!sameNode(pin, st) || key(await realpath(pin.path)) !== key(pin.real)) throw failure('E_PATH_CHANGED', `祖先目录被替换：${pin.path}`);
  }
}

async function hashFile(path, { sync = false } = {}) {
  const before = await lstat(path);
  if (before.isSymbolicLink()) throw failure('E_SYMLINK_REJECTED', `拒绝符号链接：${path}`);
  if (!before.isFile()) throw failure('E_SPECIAL_REJECTED', `拒绝特殊文件：${path}`);
  const file = await open(path, (sync ? constants.O_RDWR : constants.O_RDONLY) | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await file.stat();
    if (!sameNode(before, opened)) throw failure('E_PATH_CHANGED', `文件被替换：${path}`);
    const hash = createHash('sha256');
    for await (const bytes of file.createReadStream({ autoClose: false })) hash.update(bytes);
    const after = await file.stat();
    if (!sameNode(before, await lstat(path)) || before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw failure('E_PATH_CHANGED', `读取期间文件改变：${path}`);
    if (sync) await file.sync();
    return { sha256: hash.digest('hex'), stat: after };
  } finally { await file.close(); }
}

export async function digestTree(root, { allowSymlinks = false, sync = false } = {}) {
  if (allowSymlinks) throw failure('E_SYMLINK_REJECTED', 'v0.6.1 不支持 allowSymlinks');
  await directoryChain(root);
  const files = []; const dirs = [];
  async function walk(dir, base) {
    const before = await lstat(dir); ordinaryDirectory(before, dir);
    const entries = await readdir(dir, { withFileTypes: true }); entries.sort((a, b) => a.name.localeCompare(b.name));
    const aliases = new Set();
    for (const entry of entries) {
      safeArchivePath(entry.name);
      const alias = entry.name.normalize('NFC').toLowerCase();
      if (aliases.has(alias)) throw failure('E_PATH_ALIAS', `重复规范文件名：${entry.name}`);
      aliases.add(alias);
      const path = base ? `${base}/${entry.name}` : entry.name; const full = join(dir, entry.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) throw failure('E_SYMLINK_REJECTED', `拒绝符号链接：${path}`);
      if (st.isDirectory()) { dirs.push(path); await walk(full, path); continue; }
      if (!st.isFile()) throw failure('E_SPECIAL_REJECTED', `拒绝特殊文件：${path}`);
      const hashed = await hashFile(full, { sync });
      files.push({ path, type: 'file', bytes: hashed.stat.size, mode: hashed.stat.mode & 0o7777, sha256: hashed.sha256 });
    }
    if (!sameNode(before, await lstat(dir))) throw failure('E_PATH_CHANGED', `目录被替换：${dir}`);
  }
  await walk(root, '');
  return { files, dirs, treeSha256: sha(JSON.stringify({ files, dirs })) };
}

export function verifyRestoredTree(digest, entry) {
  const errors = [];
  if (entry.treeSha256 && entry.treeSha256 !== digest.treeSha256) errors.push({ code: 'E_TREE_SHA_MISMATCH', message: '恢复目录树摘要不匹配' });
  if (entry.manifestFiles) {
    const byPath = new Map(entry.manifestFiles.map((file) => [String(file?.path ?? ''), file]));
    for (const file of digest.files) {
      const expected = byPath.get(file.path);
      if (!expected) { errors.push({ code: 'E_FILE_NOT_IN_MANIFEST', message: `恢复文件未在 MANIFEST 声明：${file.path}` }); continue; }
      if (expected.sha256 && expected.sha256 !== file.sha256) errors.push({ code: 'E_FILE_SHA_MISMATCH', message: `文件 SHA-256 不匹配：${file.path}` });
      if (Number.isFinite(expected.bytes) && expected.bytes !== file.bytes) errors.push({ code: 'E_FILE_BYTES_MISMATCH', message: `文件字节数不匹配：${file.path}` });
    }
    for (const file of entry.manifestFiles) if (!digest.files.some((actual) => actual.path === String(file?.path ?? ''))) errors.push({ code: 'E_MANIFEST_FILE_MISSING', message: `MANIFEST 文件缺失：${file?.path}` });
  }
  return { ok: errors.length === 0, errors };
}

async function preparePackage(packagePath, passphrase) {
  let tempDir = null;
  try {
    const format = await detectFormat(packagePath); let tarPath = packagePath;
    if (format === 'dsh-odoo') {
      if (!passphrase) throw failure('E_PASSPHRASE_REQUIRED', '加密包需要口令');
      tempDir = await mkdtemp(join(tmpdir(), 'dsh-odoo-extras-'));
      tarPath = join(tempDir, 'package.tar'); await decryptFile(packagePath, tarPath, passphrase);
    } else if (format !== 'plain') throw failure('E_FORMAT_UNSUPPORTED', `不支持的备份格式：${format}`);
    const member = await readTarMember(tarPath, 'MANIFEST.json', { maxBytes: 4 * 1024 * 1024 });
    if (!member.found) throw failure('E_MANIFEST_MISSING', '包内没有 MANIFEST.json');
    let manifest;
    try { manifest = JSON.parse(member.data.toString('utf8')); }
    catch { throw failure('E_MANIFEST_INVALID', 'MANIFEST JSON 无效'); }
    return { ok: true, manifest, tarPath, tempDir, packageSha256: (await hashFile(tarPath)).sha256 };
  } catch (error) {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
    return { ok: false, code: error.code ?? 'E_PACKAGE_PREPARE_FAILED', reason: error.message };
  }
}

async function extractArchive(tarPath, entry, stageDir) {
  try {
    const inner = join(stageDir, 'archive');
    const extracted = await readTarMember(tarPath, entry.file, { outputPath: inner });
    if (!extracted.found) throw failure('E_ARCHIVE_MISSING', `归档不存在：${entry.file}`);
    if (entry.sha256 && entry.sha256 !== extracted.sha256) throw failure('E_ARCHIVE_SHA_MISMATCH', '归档 SHA-256 不匹配');
    if (entry.bytes != null && entry.bytes !== extracted.bytes) throw failure('E_ARCHIVE_BYTES_MISMATCH', '归档 bytes 不匹配');
    const contentDir = join(stageDir, 'content');
    await extractSafeTar(inner, contentDir, { compression: /\.gz$/i.test(entry.file) ? 'gzip' : /\.zst$/i.test(entry.file) ? 'zstd' : null });
    return { ok: true, contentDir, archiveSha256: extracted.sha256 };
  } catch (error) { return { ok: false, code: error.code ?? 'E_EXTRACT_FAILED', reason: error.message }; }
}

const RECORD_STATES = new Set([...STATES].filter((state) => state !== 'refused'));
const STEP_STATES = new Set(['preparing', 'prepared', 'protecting', 'target_protected', 'installing',
  'applied', 'verified', 'rolling_back', 'rolled_back', 'rolled_back_removed', 'rollback_failed']);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value) => typeof value === 'string' && value.length > 0;
const sha256Hex = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const stringList = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string');
const optionalTimestamp = (value) => value === undefined || nonEmpty(value);

// Inspection is deliberately positive: an unfamiliar/partial shape is never treated as terminal.
// Keep this pure and versioned: schema changes require an explicit new WAL version, not guessing.
function validRecord(record, id, journalDir) {
  if (!isObject(record) || record.journalVersion !== EXTRAS_RESTORE_VERSION || record.transactionId !== id
      || !TX_ID.test(id) || !RECORD_STATES.has(record.state) || record.ok !== (record.state === 'committed')
      || !sha256Hex(record.fingerprint) || record.journalPath !== join(journalDir, `${id}.json`)
      || typeof record.ok !== 'boolean') return false;
  let canonicalRoot;
  try { canonicalRoot = rootCheck(record.targetRoot); } catch { return false; }
  if (record.targetRoot !== canonicalRoot || !nonEmpty(record.sourceServerId) || !nonEmpty(record.targetServerId)
      || !nonEmpty(record.createdAt) || !optionalTimestamp(record.recordedAt) || !optionalTimestamp(record.committedAt)
      || !Array.isArray(record.targets) || !record.targets.length || !Array.isArray(record.steps)
      || !Array.isArray(record.errors) || !stringList(record.retainedPaths) || !stringList(record.durabilityWarnings)) return false;
  if (!record.targets.every((target) => isObject(target)
    && nonEmpty(target.name) && typeof target.originalPath === 'string' && target.originalPath.startsWith('/')
    && typeof target.path === 'string' && isAbsolute(target.path) && contained(canonicalRoot, target.path, true)
    && typeof target.originalPath === 'string' && nonEmpty(target.file)
    && (target.bytes === null || (Number.isSafeInteger(target.bytes) && target.bytes >= 0))
    && (target.sha256 === '' || sha256Hex(target.sha256))
    && (target.manifestFiles === null || (Array.isArray(target.manifestFiles)
      && target.manifestFiles.every((file) => isObject(file) && typeof file.path === 'string')))
    && typeof target.treeSha256 === 'string' && (target.treeSha256 === '' || sha256Hex(target.treeSha256.toLowerCase()))
    && stringList(target.exclude))) return false;
  if (!record.errors.every((error) => isObject(error) && nonEmpty(error.code) && typeof error.message === 'string')) return false;
  for (let index = 0; index < record.steps.length; index += 1) {
    const step = record.steps[index]; const target = record.targets[index];
    if (!isObject(step) || !target || step.index !== index || !Number.isInteger(step.index)
        || step.name !== target.name || step.originalPath !== target.originalPath || step.path !== target.path
        || typeof step.existed !== 'boolean' || !sha256Hex(step.treeSha256) || !STEP_STATES.has(step.state)
        || typeof step.incomingOwned !== 'boolean' || typeof step.protectionIntent !== 'boolean' || typeof step.installIntent !== 'boolean'
        || step.incomingPath !== join(dirname(target.path), `.dsh-extras-${id}-${index}.tmp`)
        || step.backupPath !== join(dirname(target.path), `.dsh-extras-${id}-${index}.bak`)
        || !optionalTimestamp(step.appliedAt) || !optionalTimestamp(step.verifiedAt) || !optionalTimestamp(step.rolledBackAt)
        || (step.rollbackError !== undefined && typeof step.rollbackError !== 'string')) return false;
    if (step.existed) {
      if (!isObject(step.originalIdentity) || !Number.isFinite(step.originalIdentity.dev) || !Number.isFinite(step.originalIdentity.ino)
          || !sha256Hex(step.originalDigest)) return false;
    } else if (step.originalIdentity !== null || step.originalDigest !== null) return false;
  }
  if (record.state === 'committed') {
    return record.committedAt !== undefined && nonEmpty(record.committedAt) && record.errors.length === 0
      && record.steps.length === record.targets.length && record.steps.every((step) => step.state === 'verified')
      && record.retainedPaths.length === record.steps.filter((step) => step.existed).length
      && record.retainedPaths.every((path, index) => path === record.steps.filter((step) => step.existed)[index].backupPath);
  }
  if (['manual_intervention_required', 'rolled_back', 'preflight_failed'].includes(record.state)) {
    if (!nonEmpty(record.code) || typeof record.message !== 'string' || record.errors.length === 0) return false;
  }
  if (record.state === 'rolled_back') {
    return record.steps.every((step) => step.state === 'rolled_back' || step.state === 'rolled_back_removed') && record.retainedPaths.length === 0;
  }
  if (record.state === 'preflight_failed') return record.steps.length === 0 && record.retainedPaths.length === 0;
  if (record.state === 'manual_intervention_required' && record.errors.length === 0) return false;
  return true;
}

async function inspectJournals(journalDir, ownLock = false) {
  const errors = []; const incomplete = []; const records = [];
  try {
    if (!isAbsolute(journalDir)) throw failure('E_JOURNAL_INVALID', 'journalDir 必须为绝对路径');
    const exists = await optionalStat(journalDir);
    if (!exists) { await directoryChain(dirname(journalDir), { allowMissing: true }); return { ok: true, incomplete, errors, records }; }
    await directoryChain(journalDir);
    const entries = await readdir(journalDir, { withFileTypes: true }); const reserved = new Set();
    for (const entry of entries) {
      const path = join(journalDir, entry.name);
      if (entry.isSymbolicLink()) throw failure('E_JOURNAL_INVALID', 'journal 中包含符号链接');
      if (entry.name === '.restore.lock' && entry.isDirectory()) {
        if (!ownLock) incomplete.push({ path, state: 'lock_present', code: 'E_TRANSACTION_BUSY' });
      } else if (entry.isDirectory() && entry.name.endsWith('.tx') && TX_ID.test(entry.name.slice(0, -3))) reserved.add(entry.name.slice(0, -3));
      else if (entry.isFile() && entry.name.endsWith('.json') && TX_ID.test(entry.name.slice(0, -5))) {
        if ((await lstat(path)).size > 16 * 1024 * 1024) throw failure('E_JOURNAL_INVALID', 'journal 过大');
        let record;
        try { record = JSON.parse(await readFile(path, 'utf8')); } catch { throw failure('E_JOURNAL_CORRUPT', `无法解析 journal：${path}`); }
        if (!validRecord(record, entry.name.slice(0, -5), journalDir)) throw failure('E_JOURNAL_CORRUPT', `journal schema/边界无效：${path}`);
        records.push(record);
        if (!TERMINAL.has(record.state)) incomplete.push({ transactionId: record.transactionId, path, state: record.state, retainedPaths: record.retainedPaths ?? [] });
      } else throw failure('E_JOURNAL_ORPHAN', `未识别的 journal 文件：${entry.name}`);
    }
    for (const id of reserved) {
      const path = join(journalDir, `${id}.tx`);
      const contents = await readdir(path);
      if (!records.some((record) => record.transactionId === id) || contents.length) incomplete.push({ transactionId: id, path, state: 'orphan_reservation' });
    }
    for (const record of records) if (!reserved.has(record.transactionId)) errors.push({ code: 'E_JOURNAL_ORPHAN', message: `journal 缺少独占 reservation：${record.transactionId}` });
  } catch (error) { errors.push({ code: error.code ?? 'E_JOURNAL_INVALID', message: error.message }); }
  return { ok: !errors.length && !incomplete.length, incomplete, errors, records };
}

/** Read-only startup inspection. It never acquires/removes locks or repairs/replays data. */
export async function inspectExtrasTransactions({ journalDir = defaultExtrasJournalDir() } = {}) {
  return inspectJournals(journalDir);
}

async function syncDirectory(path, warnings) {
  let handle;
  try { handle = await open(path, constants.O_RDONLY); await handle.sync(); }
  catch (error) {
    if (['EINVAL', 'ENOTSUP', 'EISDIR'].includes(error.code) || (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code))) {
      const warning = `Directory fsync unavailable (${process.platform}/${error.code}); file fsync performed, no power-loss guarantee.`;
      if (!warnings.includes(warning)) warnings.push(warning);
    } else throw error;
  } finally { await handle?.close(); }
}

async function persistRecord(record, txDir, deps, now, pins) {
  await recheck(pins);
  const temporary = join(txDir, `${randomUUID()}.json.tmp`);
  record.recordedAt = now();
  let owned = false;
  try {
    await (deps.writeFile ?? writeFile)(temporary, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' }); owned = true;
    const handle = await open(temporary, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
    try { await handle.sync(); } finally { await handle.close(); }
    await recheck(pins);
    await (deps.rename ?? rename)(temporary, record.journalPath); owned = false;
    await syncDirectory(dirname(record.journalPath), record.durabilityWarnings);
    await syncDirectory(txDir, record.durabilityWarnings);
  } catch (error) { error.journalFailure = true; throw error; }
  finally { if (owned) await rm(temporary, { force: true }); }
}

function outcomeError(error) { return { code: error.code ?? 'E_RESTORE_FAILED', message: error.message }; }
// An install intent is not ownership: the destination may have appeared between
// the emptiness check and the atomic rename. Only the exact incoming directory
// node observed before the move, with the verified incoming digest, is ours.
function ownsInstalledDestination(step, destination, incomingIdentity) {
  return !!(destination && incomingIdentity && step.installIntent && !step.incomingOwned
    && sameNode(destination, incomingIdentity));
}
function refused(txId, error, extra = {}) {
  const detail = outcomeError(error);
  return { ok: false, state: 'refused', transactionId: txId, code: detail.code, message: detail.message, errors: [detail], ...extra };
}

export async function restoreExtrasTransaction({ packagePath = '', passphrase = '', manifest = null, tarPath = null,
  targetRoot = null, targets = {}, selected = null, sourceServerId = '', targetServerId = '',
  sourceIdentity = null, targetIdentity = null,
  allowCrossServer = false, mappingApproved = false, confirm = false, overwrite = false,
  journalDir = defaultExtrasJournalDir(), transactionId = null, allowSymlinks = false,
  now = () => new Date().toISOString(), deps = {} } = {}) {
  const txId = transactionId ?? deps.transactionId ?? randomUUID();
  if (confirm !== true) return refused(txId, failure('E_CONFIRM_REQUIRED', '恢复必须显式 confirm: true'));
  if (typeof txId !== 'string' || !TX_ID.test(txId)) return refused(txId, failure('E_TRANSACTION_ID', '非法 transactionId'));
  if (allowSymlinks) return refused(txId, failure('E_SYMLINK_REJECTED', 'v0.6.1 不支持恢复链接'));
  const copy = deps.cp ?? cp; const move = deps.rename ?? rename; const remove = deps.rm ?? rm;
  let prepared; let stageRoot; let lockOwned = false; let record; let result; let txDir; let journalPins;
  let staged = []; let stagedAll = false; let journalBroken = false;
  const stagePins = new Map(); const incomingIdentities = new Map();
  const persist = async () => {
    try { await persistRecord(record, txDir, deps, now, journalPins); }
    catch (error) { journalBroken = true; throw error; }
  };
  const lockPath = typeof journalDir === 'string' ? join(journalDir, '.restore.lock') : '';
  try {
    targetRoot = rootCheck(targetRoot);
    if (typeof journalDir !== 'string' || !isAbsolute(journalDir)) throw failure('E_JOURNAL_INVALID', '稳定绝对 journalDir 必须可用');
    journalDir = resolve(journalDir);
    await directoryChain(targetRoot);
    prepared = manifest && tarPath ? { ok: true, manifest, tarPath, tempDir: null } : await (deps.preparePackage ?? preparePackage)(packagePath, passphrase);
    if (!prepared?.ok) throw failure(prepared?.code ?? 'E_PACKAGE_PREPARE_FAILED', prepared?.reason ?? '无法读取备份包');
    if (manifest !== null && canonicalJson(prepared.manifest) !== canonicalJson(manifest)) {
      throw failure('E_MANIFEST_CHANGED', '打开恢复包得到的 MANIFEST 与已确认的快照不一致');
    }
    const plan = planExtrasRestoreTargets({ manifest: prepared.manifest, targets, targetRoot, selected,
      sourceServerId, targetServerId, allowCrossServer, mappingApproved });
    if (!plan.ok) { result = refused(txId, failure(plan.errors[0].code, plan.errors[0].message), { errors: plan.errors }); return result; }
    // 执行器自己再核验一次，不依赖调用方曾经执行过 003/004 预检，也不接受自报的 serverId。
    const srcId = normalizeServerId(sourceIdentity?.serverId);
    const tgtId = normalizeServerId(targetIdentity?.serverId);
    if (!srcId || !tgtId) { result = refused(txId, failure('E_IDENTITY_UNVERIFIED', 'extras 执行缺少规范化的源或目标身份')); return result; }
    if (normalizeServerId(plan.sourceServerId) !== srcId || normalizeServerId(plan.targetServerId) !== tgtId) {
      result = refused(txId, failure('E_IDENTITY_CONFLICT', '身份记录与事务规划中的 serverId 不一致')); return result;
    }
    const identity = checkRestoreIdentity({ source: sourceIdentity, target: targetIdentity,
      explicitMapping: allowCrossServer && mappingApproved, allowDifferentServer: allowCrossServer });
    if (!identity.ok) {
      const code = identity.reason === 'cross_server_requires_explicit_mapping' || identity.reason === 'cross_server_restore_not_allowed'
        ? 'E_CROSS_SERVER_RESTORE'
        : ['server_identity_unknown', 'strong_identity_evidence_missing'].includes(identity.reason)
          ? 'E_IDENTITY_UNVERIFIED' : 'E_IDENTITY_CONFLICT';
      result = refused(txId, failure(code, `extras 身份校验未通过：${identity.reason}`)); return result;
    }
    if (!plan.targets.length) { result = { ok: true, state: 'noop', transactionId: txId, targets: [], steps: [] }; return result; }
    if (plan.targets.some((entry) => overlap(entry.path, journalDir))) throw failure('E_JOURNAL_OVERLAP', 'journal 与恢复目标相交');
    journalPins = await directoryChain(journalDir, { create: true });
    try { await mkdir(lockPath, { mode: 0o700 }); lockOwned = true; }
    catch (error) { if (error.code === 'EEXIST') throw failure('E_TRANSACTION_BUSY', 'journal 中有活动或中断的事务锁；需人工核对'); throw error; }
    const inspection = await inspectJournals(journalDir, true);
    if (!inspection.ok) throw failure('E_TRANSACTION_PENDING', 'journal 存在未完成、损坏或孤立事务；不自动重放');
    let packageSha256 = prepared.packageSha256 ?? null;
    if (!packageSha256 && !deps.extractExtra) packageSha256 = (await hashFile(prepared.tarPath)).sha256;
    const fingerprint = sha(JSON.stringify({ packageSha256, packagePath: packagePath ? resolve(packagePath) : null,
      tarPath: packageSha256 ? null : prepared.tarPath, manifest: prepared.manifest, targets: plan.targets,
      targetRoot, sourceServerId, targetServerId, allowCrossServer, mappingApproved, overwrite }));
    const previous = inspection.records.find((entry) => entry.transactionId === txId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw failure('E_TRANSACTION_CONFLICT', 'transactionId 已绑定不同输入');
      if (previous.state !== 'committed') throw failure('E_TRANSACTION_EXISTS', '该 transactionId 已执行，不允许重试');
      result = { ...previous, idempotent: true }; return result;
    }
    txDir = join(journalDir, `${txId}.tx`);
    await mkdir(txDir, { mode: 0o700 });
    record = { ok: false, state: 'prepared', journalVersion: EXTRAS_RESTORE_VERSION, transactionId: txId,
      fingerprint, targetRoot, journalPath: join(journalDir, `${txId}.json`), sourceServerId, targetServerId,
      targets: plan.targets, steps: [], errors: [], retainedPaths: [], durabilityWarnings: [], createdAt: now() };
    await syncDirectory(journalDir, record.durabilityWarnings);
    await persist();
    stageRoot = await (deps.mkdtemp ?? mkdtemp)(join(tmpdir(), 'dsh-extras-restore-'));
    const privateStagePins = await directoryChain(stageRoot);
    if (plan.targets.some((entry) => overlap(entry.path, stageRoot))) throw failure('E_TARGET_OVERLAP', '暂存目录与目标相交');
    for (let index = 0; index < plan.targets.length; index += 1) {
      await recheck(privateStagePins);
      const entry = plan.targets[index]; const stage = join(stageRoot, `stage-${index}`);
      await mkdir(stage, { mode: 0o700 });
      const extracted = await (deps.extractExtra ?? extractArchive)(prepared.tarPath, entry, stage);
      if (!extracted?.ok) throw failure(extracted?.code ?? 'E_EXTRACT_FAILED', extracted?.reason ?? '归档解压失败');
      const contentDir = extracted.contentDir ?? join(stage, 'content');
      if (!contained(stage, contentDir, true)) throw failure('E_STAGE_ESCAPE', '解压器返回的目录不在私有 stage 内');
      let digest;
      try { digest = await digestTree(contentDir); } catch (error) { throw failure('E_DIGEST_FAILED', error.message); }
      const verified = verifyRestoredTree(digest, entry);
      if (!verified.ok) throw failure(verified.errors[0].code, verified.errors[0].message);
      staged.push({ entry, contentDir, digest });
    }
    stagedAll = true;
    if (packageSha256 && (await hashFile(prepared.tarPath)).sha256 !== packageSha256) throw failure('E_ARCHIVE_CHANGED', '暂存期间源包发生改变');
    record.state = 'applying'; await persist();
    for (let index = 0; index < staged.length; index += 1) {
      const { entry, contentDir, digest } = staged[index];
      const pins = await directoryChain(dirname(entry.path), { create: true }); stagePins.set(index, pins);
      const original = await optionalStat(entry.path);
      if (original) ordinaryDirectory(original, entry.path);
      if (original && !overwrite) throw failure('E_TARGET_EXISTS', `目标已存在：${entry.path}（需要 overwrite:true）`);
      const originalDigest = original ? (await digestTree(entry.path)).treeSha256 : null;
      const step = { index, name: entry.name, originalPath: entry.originalPath, path: entry.path, existed: !!original,
        originalIdentity: original ? { dev: original.dev, ino: original.ino } : null, originalDigest,
        incomingPath: join(dirname(entry.path), `.dsh-extras-${txId}-${index}.tmp`),
        backupPath: join(dirname(entry.path), `.dsh-extras-${txId}-${index}.bak`),
        treeSha256: digest.treeSha256, state: 'preparing', incomingOwned: false, protectionIntent: false, installIntent: false };
      record.steps.push(step); await persist();
      if (await optionalStat(step.incomingPath) || await optionalStat(step.backupPath)) throw failure('E_TARGET_COLLISION', '事务旁路路径已存在');
      await recheck(pins); await mkdir(step.incomingPath, { mode: 0o700 }); step.incomingOwned = true;
      await persist();
      // The exclusively created root already exists; only its initially empty contents
      // are populated. A complete digest comparison below rejects skipped/tampered files.
      await copy(contentDir, step.incomingPath, { recursive: true, force: false, errorOnExist: false });
      await recheck(pins);
      const incoming = await digestTree(step.incomingPath, { sync: true });
      if (incoming.treeSha256 !== digest.treeSha256 || (await digestTree(contentDir)).treeSha256 !== digest.treeSha256) throw failure('E_TREE_SHA_MISMATCH', '旁路复制与暂存摘要不符');
      step.state = 'prepared'; await persist();
      const latest = await optionalStat(entry.path);
      if (!!latest !== step.existed || (latest && (!sameNode(latest, step.originalIdentity) || (await digestTree(entry.path)).treeSha256 !== originalDigest))) throw failure('E_PATH_CHANGED', '原目标在准备期间改变');
      if (latest) ordinaryDirectory(latest, entry.path);
      if (step.existed) {
        step.state = 'protecting'; step.protectionIntent = true; await persist();
        await recheck(pins);
        if (await optionalStat(step.backupPath)) throw failure('E_TARGET_COLLISION', '原件保护路径已存在');
        await move(entry.path, step.backupPath);
        step.state = 'target_protected'; await syncDirectory(dirname(entry.path), record.durabilityWarnings); await persist();
      }
      step.state = 'installing'; step.installIntent = true; await persist();
      await recheck(pins);
      if (await optionalStat(entry.path)) throw failure('E_PATH_CHANGED', '安装目标不再为空');
      const incomingIdentity = await lstat(step.incomingPath);
      ordinaryDirectory(incomingIdentity, step.incomingPath);
      incomingIdentities.set(index, { dev: incomingIdentity.dev, ino: incomingIdentity.ino });
      await move(step.incomingPath, entry.path); step.incomingOwned = false;
      step.state = 'applied'; step.appliedAt = now(); await syncDirectory(dirname(entry.path), record.durabilityWarnings); await persist();
      await recheck(pins);
      if ((await digestTree(entry.path)).treeSha256 !== digest.treeSha256) throw failure('E_TREE_SHA_MISMATCH', '安装后目录与暂存摘要不符');
      step.state = 'verified'; step.verifiedAt = now(); await persist();
    }
    for (const step of record.steps) {
      await recheck(stagePins.get(step.index));
      if ((await digestTree(step.path)).treeSha256 !== step.treeSha256) throw failure('E_TREE_SHA_MISMATCH', '最终多目标校验失败');
    }
    record.ok = true; record.state = 'committed'; record.committedAt = now();
    record.retainedPaths = record.steps.filter((step) => step.existed).map((step) => step.backupPath);
    await persist(); result = record;
  } catch (error) {
    if (!record) { result = refused(txId, error); }
    else {
      record.ok = false; record.code = error.code ?? 'E_APPLY_FAILED'; record.message = error.message;
      record.errors.push(outcomeError(error));
      let manual = journalBroken || !!error.journalFailure;
      if (!manual) {
        record.state = 'rolling_back';
        try {
          await persist();
          for (const step of [...record.steps].reverse()) {
            try {
              const pins = stagePins.get(step.index); await recheck(pins);
              const backup = await optionalStat(step.backupPath); const destination = await optionalStat(step.path);
              if (backup) {
                ordinaryDirectory(backup, step.backupPath);
                if (!step.existed || !step.protectionIntent || !sameNode(backup, step.originalIdentity)
                    || (await digestTree(step.backupPath)).treeSha256 !== step.originalDigest) throw failure('E_BACKUP_CHANGED', '保护原件证据不匹配');
                step.state = 'rolling_back'; await persist(); await recheck(pins);
                if (destination) {
                  if (!ownsInstalledDestination(step, destination, incomingIdentities.get(step.index))
                      || (await digestTree(step.path)).treeSha256 !== step.treeSha256) {
                    throw failure('E_ROLLBACK_FAILED', '目标不是本事务已安装的节点，保留保护原件与现目标，需人工核对');
                  }
                  ordinaryDirectory(destination, step.path); await remove(step.path, { recursive: true, force: true });
                }
                await recheck(pins);
                if (await optionalStat(step.path)) throw failure('E_ROLLBACK_FAILED', '目标删除后仍存在');
                await move(step.backupPath, step.path); await syncDirectory(dirname(step.path), record.durabilityWarnings);
                if ((await digestTree(step.path)).treeSha256 !== step.originalDigest) throw failure('E_ROLLBACK_FAILED', '还原后的原件摘要不匹配');
                step.state = 'rolled_back';
              } else if (step.existed) {
                if (!destination || !sameNode(destination, step.originalIdentity) || (await digestTree(step.path)).treeSha256 !== step.originalDigest) throw failure('E_ROLLBACK_FAILED', '原目标/保护原件缺失或改变');
                step.state = 'rolled_back';
              } else {
                if (destination) {
                  if (!ownsInstalledDestination(step, destination, incomingIdentities.get(step.index))
                      || await optionalStat(step.incomingPath)
                      || (await digestTree(step.path)).treeSha256 !== step.treeSha256) {
                    throw failure('E_PATH_CHANGED', '目标不是本事务已安装的节点，拒绝删除未知数据');
                  }
                  ordinaryDirectory(destination, step.path); step.state = 'rolling_back'; await persist();
                  await recheck(pins); await remove(step.path, { recursive: true, force: true });
                }
                if (await optionalStat(step.path)) throw failure('E_ROLLBACK_FAILED', '新目标未被移除');
                step.state = 'rolled_back_removed';
              }
              if (step.incomingOwned && await optionalStat(step.incomingPath)) {
                await recheck(pins); ordinaryDirectory(await lstat(step.incomingPath), step.incomingPath);
                await remove(step.incomingPath, { recursive: true, force: true }); step.incomingOwned = false;
              }
              step.rolledBackAt = now(); await persist();
            } catch (rollbackError) {
              step.state = 'rollback_failed'; step.rollbackError = rollbackError.message;
              record.errors.push(outcomeError(rollbackError)); manual = true;
              if (journalBroken) break;
            }
          }
        } catch (rollbackError) { manual = true; record.errors.push(outcomeError(rollbackError)); }
      }
      record.state = manual ? 'manual_intervention_required' : stagedAll ? 'rolled_back' : 'preflight_failed';
      record.retainedPaths = [];
      for (const step of record.steps) {
        for (const path of [step.backupPath, step.incomingPath]) {
          try { if (await optionalStat(path)) record.retainedPaths.push(path); }
          catch (inspectionError) { record.errors.push(outcomeError(inspectionError)); record.state = 'manual_intervention_required'; }
        }
      }
      try { await persist(); } catch (journalError) {
        record.state = 'manual_intervention_required'; record.errors.push(outcomeError(journalError));
      }
      result = record;
    }
  } finally {
    for (const path of [stageRoot, prepared?.tempDir].filter(Boolean)) {
      try { await remove(path, { recursive: true, force: true }); }
      catch (error) { if (result) (result.cleanupErrors ??= []).push(outcomeError(error)); }
    }
    if (lockOwned) {
      try { await recheck(journalPins); await rm(lockPath, { recursive: true }); }
      catch (error) { if (result) { result.ok = false; result.state = 'manual_intervention_required'; (result.errors ??= []).push(outcomeError(error)); } }
    }
  }
  return result;
}
