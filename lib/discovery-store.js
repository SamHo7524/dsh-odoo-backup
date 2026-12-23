/**
 * v0.6.0 — 服务器级发现治理状态存储（本地 stateDir 下，按 serverId 隔离）。
 *
 * 目录布局（root = stateDir）：
 *   <root>/discovery/<serverId>/state.json         最新治理状态（含完整/尝试元数据）
 *   <root>/discovery/<serverId>/snapshots/<scan>.json  仅完整扫描快照（不完整结果不得写入此处）
 *   <root>/discovery/<serverId>/attempts/<...>.json    每次扫描尝试（含失败/不完整）
 *   <root>/discovery/<serverId>/audit.jsonl            人工治理审计追加日志
 *
 * 所有 JSON 写入使用「本次唯一 .tmp + rename」原子落盘；同一目录写操作串行。
 * 损坏的 state.json 一律 fail-closed 抛 E_STATE_CORRUPT，绝不静默当空状态覆盖。
 */
import { appendFile, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { DISCOVERY_STATE_VERSION } from './discovery-governance.js';

const SERVER_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const SAFE_SEG_RE = /[^A-Za-z0-9_-]+/g;

export class DiscoveryStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DiscoveryStoreError';
    this.code = code;
  }
}

const writeChains = new Map();

function safeServerKey(serverId) {
  const key = String(serverId ?? '').trim();
  if (!SERVER_KEY_RE.test(key) || key === '.' || key === '..') {
    throw new DiscoveryStoreError('E_INVALID_SERVER_ID', `非法的 serverId（不允许路径分隔或空值）：${serverId}`);
  }
  return key;
}

function safeSegment(value, fallback = 'scan') {
  const raw = String(value ?? '').trim();
  const cleaned = raw.replace(SAFE_SEG_RE, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  return cleaned || fallback;
}

function serialize(key, fn) {
  const prev = writeChains.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  writeChains.set(key, next.then(() => undefined, () => undefined));
  return next;
}

async function atomicWriteJson(path, value) {
  const body = JSON.stringify(value, null, 2);
  const tmp = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, body, 'utf8');
    await rename(tmp, path);
  } finally {
    try { await rm(tmp, { force: true }); } catch { /* ignore */ }
  }
}

async function readJson(path, { corruptCode = 'E_STATE_CORRUPT' } = {}) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new DiscoveryStoreError(corruptCode, `状态文件不是合法对象：${path}`);
    }
    return parsed;
  } catch (err) {
    if (err instanceof DiscoveryStoreError) throw err;
    throw new DiscoveryStoreError(corruptCode, `状态文件损坏，拒绝当作空状态处理：${path}`);
  }
}

export function createDiscoveryStore({ root } = {}) {
  if (typeof root !== 'string' || !root.trim()) {
    throw new DiscoveryStoreError('E_INVALID_ROOT', 'createDiscoveryStore 需要本地状态根目录 root');
  }
  const baseRoot = join(root, 'discovery');

  function pathsFor(serverId) {
    const key = safeServerKey(serverId);
    const dir = join(baseRoot, key);
    return {
      key,
      dir,
      stateFile: join(dir, 'state.json'),
      snapshotsDir: join(dir, 'snapshots'),
      attemptsDir: join(dir, 'attempts'),
      auditFile: join(dir, 'audit.jsonl'),
    };
  }

  async function ensureDir(dir) {
    await mkdir(dir, { recursive: true });
  }

  async function loadState(serverId) {
    const p = pathsFor(serverId);
    const state = await readJson(p.stateFile);
    if (!state) return null;
    if (state.serverId && state.serverId !== p.key) {
      throw new DiscoveryStoreError('E_STATE_SERVER_MISMATCH', `状态文件 serverId=${state.serverId} 与请求 ${p.key} 不匹配，拒绝跨服务器读取`);
    }
    return state;
  }

  async function saveState(serverId, state) {
    const p = pathsFor(serverId);
    if (!state || typeof state !== 'object' || Array.isArray(state)) {
      throw new DiscoveryStoreError('E_INVALID_STATE', 'state 必须是对象');
    }
    if (state.serverId && state.serverId !== p.key) {
      throw new DiscoveryStoreError('E_STATE_SERVER_MISMATCH', `拒绝把 serverId=${state.serverId} 的状态写入 ${p.key}`);
    }
    const body = { ...state, serverId: p.key, schemaVersion: state.schemaVersion ?? DISCOVERY_STATE_VERSION };
    return serialize(p.dir, async () => {
      await ensureDir(p.dir);
      await atomicWriteJson(p.stateFile, body);
      return body;
    });
  }

  async function saveAttempt(serverId, scan, { now = new Date().toISOString() } = {}) {
    const p = pathsFor(serverId);
    const scanId = safeSegment(scan?.scanId, 'scan');
    const file = join(p.attemptsDir, `${now.replace(/[:.]/g, '-')}-${scanId}-${randomBytes(3).toString('hex')}.json`);
    const attempt = {
      serverId: p.key, scanId: String(scan?.scanId ?? ''),
      complete: scan?.complete === true, status: scan?.complete === true ? 'complete' : 'partial',
      recordedAt: now, scan,
    };
    await serialize(p.dir, async () => {
      await ensureDir(p.attemptsDir);
      await atomicWriteJson(file, attempt);
    });
    return { file, attempt };
  }

  async function listAttempts(serverId, { limit = 20 } = {}) {
    const p = pathsFor(serverId);
    let names;
    try { names = await readdir(p.attemptsDir); } catch (err) { if (err?.code === 'ENOENT') return []; throw err; }
    const files = names.filter((n) => n.endsWith('.json')).sort().reverse().slice(0, Math.max(0, limit));
    const out = [];
    for (const name of files) {
      const data = await readJson(join(p.attemptsDir, name), { corruptCode: 'E_ATTEMPT_CORRUPT' });
      if (data) out.push(data);
    }
    return out;
  }

  async function saveSnapshot(serverId, scan, { now = new Date().toISOString() } = {}) {
    const p = pathsFor(serverId);
    if (scan?.complete !== true) {
      throw new DiscoveryStoreError('E_INCOMPLETE_SNAPSHOT', '不完整扫描不得写入完整快照，也不得覆盖上一次完整快照');
    }
    const scanId = safeSegment(scan?.scanId, 'scan');
    if (!scanId || scanId === 'scan') {
      throw new DiscoveryStoreError('E_INVALID_SCAN_ID', '完整快照必须携带合法 scanId');
    }
    const file = join(p.snapshotsDir, `${scanId}.json`);
    const snapshot = {
      serverId: p.key, scanId: String(scan.scanId), complete: true,
      snapshotAt: now, scan,
    };
    await serialize(p.dir, async () => {
      await ensureDir(p.snapshotsDir);
      await atomicWriteJson(file, snapshot);
    });
    return { file, snapshot };
  }

  async function listSnapshots(serverId) {
    const p = pathsFor(serverId);
    let names;
    try { names = await readdir(p.snapshotsDir); } catch (err) { if (err?.code === 'ENOENT') return []; throw err; }
    return names.filter((n) => n.endsWith('.json')).sort();
  }

  async function loadSnapshot(serverId, scanId) {
    const p = pathsFor(serverId);
    if (scanId === undefined || scanId === null) {
      const names = await listSnapshots(serverId);
      if (names.length === 0) return null;
      return readJson(join(p.snapshotsDir, names[names.length - 1]), { corruptCode: 'E_SNAPSHOT_CORRUPT' });
    }
    const key = safeSegment(scanId, '');
    if (!key) throw new DiscoveryStoreError('E_INVALID_SCAN_ID', 'scanId 非法');
    const snap = await readJson(join(p.snapshotsDir, `${key}.json`), { corruptCode: 'E_SNAPSHOT_CORRUPT' });
    if (snap && snap.serverId && snap.serverId !== p.key) {
      throw new DiscoveryStoreError('E_STATE_SERVER_MISMATCH', `快照 serverId=${snap.serverId} 与请求 ${p.key} 不匹配`);
    }
    return snap;
  }

  async function appendAudit(serverId, entry) {
    const p = pathsFor(serverId);
    const line = JSON.stringify({
      ...(entry && typeof entry === 'object' ? entry : { entry }),
      serverId: p.key,
      recordedAt: entry?.recordedAt ?? entry?.at ?? new Date().toISOString(),
    });
    await serialize(p.dir, async () => {
      await ensureDir(p.dir);
      await appendFile(p.auditFile, `${line}\n`, 'utf8');
    });
    return JSON.parse(line);
  }

  async function readAudit(serverId, { limit = 100 } = {}) {
    const p = pathsFor(serverId);
    let text;
    try { text = await readFile(p.auditFile, 'utf8'); } catch (err) { if (err?.code === 'ENOENT') return []; throw err; }
    const out = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object') out.push(parsed);
      } catch { /* 跳过损坏的末尾/历史行，不阻断已验证审计项 */ }
    }
    return limit > 0 ? out.slice(-limit) : out;
  }

  return {
    root: baseRoot,
    pathsFor,
    loadState,
    saveState,
    saveAttempt,
    listAttempts,
    saveSnapshot,
    listSnapshots,
    loadSnapshot,
    appendAudit,
    readAudit,
  };
}
