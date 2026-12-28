/**
 * v0.7.0 M3 — 受控加密敏感配置通道（secrets_bundle）。
 * 零外部依赖，零主机/业务名硬编码：
 *  - HKDF-SHA256 独立密钥派生（与主备份域分离）
 *  - AES-256-GCM AEAD 加密，AAD 绑定逻辑路径，防跨路径密文调包
 *  - 保留权限位，临时文件严格 0600，失败必清理，清单/日志零明文
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateRemoteLogicalPath, validateLocalPath } from './three-channel-remote.js';

export const SECRETS_BUNDLE_VERSION = 1;
const HKDF_INFO = Buffer.from('dsh-odoo-backup:secrets-bundle:v1', 'utf8');

/**
 * 远端逻辑路径：仅 POSIX 绝对路径（远端是 Linux）。
 * 拒绝盘符/UNC/反斜杠，避免本地路径语义混入远端。
 */
export const validateRemotePath = validateRemoteLogicalPath;

/** 本地落地路径：按本机平台语义。 */
export const validateLocalRestorePath = validateLocalPath;

/**
 * @deprecated 保留旧名作为本地落地路径别名；远端逻辑路径请用 validateRemotePath。
 */
export function validateAbsPath(rawPath, label = 'path') {
  return validateLocalPath(rawPath, label);
}

function normalizeMasterKey(masterKey) {
  if (Buffer.isBuffer(masterKey) && masterKey.length >= 16) return masterKey;
  if (typeof masterKey === 'string' && masterKey.length >= 16) return Buffer.from(masterKey, 'utf8');
  throw new Error('E_INVALID_MASTER_KEY: masterKey 长度至少 16 字节');
}

function deriveEntryKey(masterKey, salt) {
  return Buffer.from(crypto.hkdfSync('sha256', normalizeMasterKey(masterKey), salt, HKDF_INFO, 32));
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function aadForPath(logicalPath) {
  return Buffer.from(`v${SECRETS_BUNDLE_VERSION}:${logicalPath}`, 'utf8');
}

export function packSecretFile({ filePath, logicalPath = null, masterKey }) {
  const abs = validateLocalPath(filePath, 'filePath');
  const logical = validateRemotePath(logicalPath ?? abs, 'logicalPath');
  const st = fs.lstatSync(abs);
  if (st.isSymbolicLink()) throw new Error(`E_SYMLINK_REJECTED: 拒绝打包符号链接 ${abs}`);
  if (!st.isFile()) throw new Error(`E_NOT_REGULAR_FILE: 目标不是普通文件 ${abs}`);
  const plaintext = fs.readFileSync(abs);
  try {
    return packSecretBuffer({ plaintext, logicalPath: logical, mode: st.mode & 0o777, masterKey });
  } finally {
    plaintext.fill(0);
  }
}

/**
 * v0.7.1：内存明文直进 AEAD 通道（远端取回的敏感文件用此路径，明文绝不落盘）。
 */
export function packSecretBuffer({ plaintext, logicalPath, masterKey, mode = 0o600 }) {
  if (!Buffer.isBuffer(plaintext)) throw new Error('E_INVALID_INPUT: plaintext 必须是 Buffer');
  const logical = validateRemotePath(logicalPath, 'logicalPath');
  const salt = crypto.randomBytes(16);
  const nonce = crypto.randomBytes(12);
  const key = deriveEntryKey(masterKey, salt);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aadForPath(logical));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const entry = {
    version: SECRETS_BUNDLE_VERSION,
    path: logical,
    encrypted: true,
    algorithm: 'aes-256-gcm',
    kdf: 'hkdf-sha256',
    mode: mode & 0o777,
    sizeBytes: plaintext.length,
    sha256: sha256Hex(plaintext),
    saltHex: salt.toString('hex'),
    nonceHex: nonce.toString('hex'),
    tagHex: tag.toString('hex'),
    ciphertextBase64: ciphertext.toString('base64'),
  };
  key.fill(0);
  return entry;
}

export function packSecretsBundle({ paths = [], masterKey }) {
  if (!Array.isArray(paths)) throw new Error('E_INVALID_INPUT: paths 必须是数组');
  const entries = paths.map((p) => packSecretFile(
    typeof p === 'string' ? { filePath: p, masterKey } : { ...p, masterKey },
  ));
  const manifestEntries = entries.map((e) => redactSecretMeta(e));
  return {
    bundle: { version: SECRETS_BUNDLE_VERSION, entries },
    manifestEntries,
  };
}

export function redactSecretMeta(entry = {}) {
  return {
    path: entry.path ?? '',
    encrypted: entry.encrypted === true,
    algorithm: entry.algorithm ?? 'aes-256-gcm',
    mode: typeof entry.mode === 'number' ? entry.mode : 0o600,
    sizeBytes: entry.sizeBytes ?? 0,
    sha256: entry.sha256 ?? '',
  };
}

export function restoreSecretEntry({ entry, masterKey, targetPath = entry?.path, tmpDir = null }) {
  if (!entry || entry.encrypted !== true) throw new Error('E_NOT_ENCRYPTED: 拒绝恢复未加密凭据条目');
  const logicalPath = validateRemotePath(entry.path, 'entry.path');
  const destPath = validateLocalPath(targetPath, 'targetPath');
  const salt = Buffer.from(String(entry.saltHex ?? ''), 'hex');
  const nonce = Buffer.from(String(entry.nonceHex ?? ''), 'hex');
  const tag = Buffer.from(String(entry.tagHex ?? ''), 'hex');
  const ciphertext = Buffer.from(String(entry.ciphertextBase64 ?? ''), 'base64');
  if (salt.length !== 16 || nonce.length !== 12 || tag.length !== 16) {
    throw new Error('E_CORRUPT_SECRET_ENTRY: 加密元数据长度非法');
  }
  const key = deriveEntryKey(masterKey, salt);
  let plaintext;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(aadForPath(logicalPath));
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } finally {
    key.fill(0);
  }
  const actualSha = sha256Hex(plaintext);
  if (actualSha !== String(entry.sha256 ?? '').toLowerCase()) {
    plaintext.fill(0);
    throw new Error('E_SECRET_SHA_MISMATCH: 解密后摘要不匹配');
  }
  const dir = path.dirname(destPath);
  fs.mkdirSync(dir, { recursive: true });
  const stageDir = tmpDir || dir;
  fs.mkdirSync(stageDir, { recursive: true });
  const tmpFile = path.join(stageDir, `.secret-tmp-${crypto.randomBytes(8).toString('hex')}`);
  const finalMode = typeof entry.mode === 'number' ? (entry.mode & 0o777) : 0o600;
  try {
    fs.writeFileSync(tmpFile, plaintext, { mode: 0o600 });
    fs.renameSync(tmpFile, destPath);
    fs.chmodSync(destPath, finalMode);
    return { ok: true, path: destPath, sha256: actualSha, mode: finalMode, sizeBytes: plaintext.length };
  } catch (err) {
    try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch {}
    throw err;
  } finally {
    plaintext.fill(0);
  }
}

export function mkTempSecretDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-restore-'));
  fs.chmodSync(d, 0o700);
  return d;
}
