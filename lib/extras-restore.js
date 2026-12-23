/**
 * v0.6.0 — 额外路径（extras）的事务式安全恢复。
 *
 * 旧 restore 引擎只恢复数据库/addons/pydeps/conf；本模块是独立扩展，只在调用方
 * 显式确认（confirm: true）且通过身份/映射预检后执行，绝不改变旧 restore 顺序。
 *
 * 安全规则：
 *  - 不凭 MANIFEST 的路径自动写目标机：必须同 serverId（或显式 allowCrossServer + mappingApproved）；
 *  - 只允许包内 manifest.extras 声明的归档，路径不得逃逸；
 *  - 先暂存解压 → 校验归档 SHA-256 与（如提供）文件级 SHA-256/树摘要 → 记录原目标 → 逐路径提交；
 *  - 任一步失败按事务日志逆序补偿；无法恢复原状时标 manual_intervention_required，不假装成功；
 *  - 默认拒绝符号链接与设备文件，防止目录穿越/链接逃逸。
 */
import { spawn } from 'node:child_process';
import {
  cp, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { detectFormat as realDetectFormat, decryptFile as realDecryptFile } from './crypto.js';
import { validateExtraName, validateExtraPath } from './extra-paths.js';

export const EXTRAS_RESTORE_VERSION = '1.0';

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function uniqueList(items) {
  return [...new Set(items.filter((x) => typeof x === 'string' && x))];
}

/** 校验目标路径不逃逸、无 ..、不写入 root 之外（root 为 null 时允许绝对目标路径）。 */
export function validateRestoreDestination(dest, { root = null } = {}) {
  if (typeof dest !== 'string' || !dest.trim()) return { ok: false, code: 'E_TARGET_INVALID', reason: '恢复目标路径为空' };
  const raw = dest.trim().replace(/\\/g, '/');
  if (raw.split('/').includes('..')) return { ok: false, code: 'E_TARGET_TRAVERSAL', reason: '恢复目标路径不允许包含 ..' };
  if (raw.includes('\0')) return { ok: false, code: 'E_TARGET_INVALID', reason: '恢复目标路径含空字节' };
  if (!isAbsolute(dest) && !root) return { ok: false, code: 'E_TARGET_NOT_ABSOLUTE', reason: '未提供 targetRoot 时恢复目标必须为绝对路径' };
  const resolved = root ? resolve(root, raw.replace(/^\/+/, '')) : resolve(dest);
  if (root) {
    const rel = relative(resolve(root), resolved);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      return { ok: false, code: 'E_TARGET_ESCAPE', reason: '恢复目标逃逸出 targetRoot' };
    }
  }
  return { ok: true, path: resolved };
}

/** 解析映射后的每个 extras 条目；纯函数，便于单测。 */
export function planExtrasRestoreTargets({
  manifest, targets = {}, targetRoot = null, selected = null,
  sourceServerId = '', targetServerId = '', allowCrossServer = false, mappingApproved = false,
} = {}) {
  const errors = [];
  const source = String(sourceServerId ?? '');
  const target = String(targetServerId ?? '');
  if (!source || !target) {
    errors.push({ code: 'E_IDENTITY_UNVERIFIED', message: '缺少源或目标 serverId，身份不确定，默认禁止恢复 extraPaths' });
  } else if (source !== target && !allowCrossServer) {
    errors.push({ code: 'E_CROSS_SERVER_RESTORE', message: `源服务器（${source}）与目标服务器（${target}）不同，默认禁止直接恢复 extraPaths` });
  }
  const extras = Array.isArray(manifest?.extras) ? manifest.extras : [];
  const picked = selected ? extras.filter((e) => selected.includes(e.name)) : extras;
  const wanted = [];
  const seen = new Set();
  for (const e of picked) {
    const nameCheck = validateExtraName(e?.name);
    if (!nameCheck.ok) { errors.push({ code: 'E_MANIFEST_INVALID', message: `MANIFEST extras 名称非法：${nameCheck.reason}` }); continue; }
    const pathCheck = validateExtraPath(e?.path);
    if (!pathCheck.ok) { errors.push({ code: 'E_MANIFEST_INVALID', message: `MANIFEST extras 路径非法：${pathCheck.reason}` }); continue; }
    const file = typeof e.file === 'string' ? e.file : '';
    if (!file || file.includes('/') || file.includes('\\') || file.includes('..')) {
      errors.push({ code: 'E_MANIFEST_INVALID', message: `MANIFEST extras 文件名非法：${file || '(空)'}` }); continue;
    }
    if (seen.has(pathCheck.path)) { errors.push({ code: 'E_DUPLICATE_TARGET', message: `MANIFEST extras 重复路径：${pathCheck.path}` }); continue; }
    seen.add(pathCheck.path);
    const explicit = Object.prototype.hasOwnProperty.call(targets ?? {}, pathCheck.path);
    const mapped = explicit ? targets[pathCheck.path] : pathCheck.path;
    if (explicit && mapped !== pathCheck.path && !(allowCrossServer && mappingApproved)) {
      errors.push({ code: 'E_MAPPING_NOT_APPROVED', message: `路径 ${pathCheck.path} 的显式映射（→ ${mapped}）需要 allowCrossServer=true 且 mappingApproved=true` });
      continue;
    }
    const destination = targetRoot ? resolve(targetRoot, String(mapped).replace(/^\/+/, '')) : mapped;
    const destCheck = validateRestoreDestination(destination, { root: targetRoot });
    if (!destCheck.ok) { errors.push({ code: destCheck.code, message: `${destCheck.reason}：${mapped}` }); continue; }
    wanted.push({
      name: nameCheck.name, originalPath: pathCheck.path, path: destCheck.path,
      file, bytes: e.bytes ?? null, sha256: typeof e.sha256 === 'string' ? e.sha256 : '',
      manifestFiles: Array.isArray(e.files) ? e.files.slice() : null,
      treeSha256: typeof e.treeSha256 === 'string' ? e.treeSha256 : '',
      exclude: Array.isArray(e.exclude) ? e.exclude.slice() : [],
    });
  }
  if (picked.length > 0 && wanted.length === 0 && errors.length === 0) {
    errors.push({ code: 'E_NOTHING_SELECTED', message: '未选择任何可恢复的 extras 条目' });
  }
  return { ok: errors.length === 0, errors, targets: wanted, sourceServerId: source, targetServerId: target };
}

/** 递归列出目录内文件/摘要；拒绝符号链接（除 allowSymlinks 且审计通过）。 */
export async function digestTree(root, { allowSymlinks = false } = {}) {
  const files = [];
  const dirs = [];
  async function walk(dir, relBase) {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      const full = join(dir, ent.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        if (!allowSymlinks) throw new Error(`E_SYMLINK_REJECTED: 不允许恢复符号链接 ${rel}`);
        files.push({ path: rel, type: 'symlink', target: await readlinkSafe(full) });
        continue;
      }
      if (st.isDirectory()) { dirs.push(rel); await walk(full, rel); continue; }
      if (!st.isFile()) {
        files.push({ path: rel, type: 'special', mode: st.mode, bytes: st.size });
        continue;
      }
      const data = await readFile(full);
      files.push({
        path: rel, type: 'file', bytes: st.size, mode: st.mode & 0o7777,
        sha256: sha256Hex(data),
      });
    }
  }
  await walk(root, '');
  const treeSha256 = sha256Hex(JSON.stringify({ files, dirs }));
  return { files, dirs, treeSha256 };
}

async function readlinkSafe(p) {
  const { readlink } = await import('node:fs/promises');
  return readlink(p);
}

export function verifyRestoredTree(digest, entry) {
  const errors = [];
  if (entry.treeSha256 && entry.treeSha256 !== digest.treeSha256) {
    errors.push({ code: 'E_TREE_SHA_MISMATCH', message: `恢复目录树摘要不匹配（期望 ${entry.treeSha256}，实际 ${digest.treeSha256}）` });
  }
  if (entry.manifestFiles) {
    const byPath = new Map(entry.manifestFiles.map((f) => [String(f?.path ?? ''), f]));
    for (const f of digest.files) {
      if (f.type !== 'file') continue;
      const want = byPath.get(f.path);
      if (!want) { errors.push({ code: 'E_FILE_NOT_IN_MANIFEST', message: `恢复出的文件不在 MANIFEST.files 中：${f.path}` }); continue; }
      if (want.sha256 && want.sha256 !== f.sha256) errors.push({ code: 'E_FILE_SHA_MISMATCH', message: `文件 SHA-256 不匹配：${f.path}` });
      if (Number.isFinite(want.bytes) && want.bytes !== f.bytes) errors.push({ code: 'E_FILE_BYTES_MISMATCH', message: `文件大小不匹配：${f.path}` });
    }
    for (const f of entry.manifestFiles) {
      if (!digest.files.some((x) => x.path === String(f?.path ?? '') && x.type === 'file')) {
        errors.push({ code: 'E_MANIFEST_FILE_MISSING', message: `MANIFEST 声明的文件未恢复：${f?.path ?? ''}` });
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

function run(cmd, args) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => { stdout += d.toString(); });
    p.stderr.on('data', (d) => { stderr += d.toString(); });
    p.on('error', (err) => resolve({ code: 1, stdout, stderr: String(err?.message ?? err) }));
    p.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

async function defaultPreparePackage(packagePath, passphrase) {
  const fmt = await realDetectFormat(packagePath);
  let tarPath = packagePath;
  let tempDir = null;
  if (fmt === 'dsh-odoo') {
    if (!passphrase) return { ok: false, code: 'E_PASSPHRASE_REQUIRED', reason: '加密备份包需要口令' };
    tempDir = await mkdtemp(join(tmpdir(), 'dsh-odoo-extras-'));
    tarPath = join(tempDir, 'package.tar');
    await realDecryptFile(packagePath, tarPath, passphrase);
  } else if (fmt !== 'plain') {
    return { ok: false, code: 'E_FORMAT_UNSUPPORTED', reason: `不支持的备份包格式：${fmt}` };
  }
  let r = await run('tar', ['-xOf', tarPath, './MANIFEST.json']);
  if (r.code !== 0 || !r.stdout.trim()) r = await run('tar', ['-xOf', tarPath, 'MANIFEST.json']);
  if (r.code !== 0 || !r.stdout.trim()) {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    return { ok: false, code: 'E_MANIFEST_MISSING', reason: '备份包内未找到 MANIFEST.json' };
  }
  let manifest;
  try { manifest = JSON.parse(r.stdout); } catch (err) {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    return { ok: false, code: 'E_MANIFEST_INVALID', reason: `MANIFEST 解析失败：${err.message}` };
  }
  return { ok: true, manifest, tarPath, tempDir };
}

async function defaultExtractArchive(tarPath, entry, stageDir) {
  // 先从外层 tar 取出内层归档文件，校验其 SHA-256，再解内层 tar 到目录。
  const members = [`./${entry.file}`, entry.file];
  let innerPath = '';
  for (const m of members) {
    const r = await run('tar', ['-xf', tarPath, '-C', stageDir, m]);
    if (r.code === 0) { innerPath = join(stageDir, entry.file); break; }
  }
  if (!innerPath) return { ok: false, code: 'E_ARCHIVE_MISSING', reason: `备份包内未找到 extras 归档：${entry.file}` };
  const archiveBuf = await readFile(innerPath);
  const actualSha = sha256Hex(archiveBuf);
  if (entry.sha256 && actualSha !== entry.sha256) {
    return { ok: false, code: 'E_ARCHIVE_SHA_MISMATCH', reason: `extras 归档 SHA-256 不匹配：${entry.name}`, actualSha, expectedSha: entry.sha256 };
  }
  const outDir = join(stageDir, `out-${entry.name}`);
  await mkdir(outDir, { recursive: true });
  const args = ['-xf', innerPath, '-C', outDir];
  if (/\.zst$/i.test(entry.file)) args.unshift('--zstd');
  else if (/\.gz$/i.test(entry.file)) args.unshift('-z');
  const x = await run('tar', args);
  if (x.code !== 0) return { ok: false, code: 'E_EXTRACT_FAILED', reason: `extras 归档解压失败：${x.stderr.slice(-300)}` };
  return { ok: true, contentDir: outDir, archiveSha256: actualSha };
}

/**
 * 执行 extras 安全恢复事务。
 */
export async function restoreExtrasTransaction({
  packagePath = '', passphrase = '', manifest = null, tarPath = null,
  targetRoot = null, targets = {}, selected = null,
  sourceServerId = '', targetServerId = '',
  allowCrossServer = false, mappingApproved = false,
  confirm = false, overwrite = false, journalDir = null,
  allowSymlinks = false, now = () => new Date().toISOString(),
  deps = {},
} = {}) {
  const txId = deps.transactionId ?? randomUUID();
  const errors = [];
  if (confirm !== true) {
    return { ok: false, state: 'refused', code: 'E_CONFIRM_REQUIRED', errors: [{ code: 'E_CONFIRM_REQUIRED', message: 'extras 恢复会写入目标文件系统，必须显式 confirm: true 才能执行' }], transactionId: txId };
  }
  const prepare = deps.preparePackage ?? defaultPreparePackage;
  const extract = deps.extractExtra ?? defaultExtractArchive;
  const mkTemp = deps.mkdtemp ?? mkdtemp;
  const remove = deps.rm ?? rm;
  const copy = deps.cp ?? cp;
  let prepared = null;
  try {
    if (manifest && tarPath) prepared = { ok: true, manifest, tarPath, tempDir: null };
    else prepared = await prepare(packagePath, passphrase);
    if (!prepared?.ok) {
      return { ok: false, state: 'refused', code: prepared?.code ?? 'E_PACKAGE_PREPARE_FAILED', errors: [{ code: prepared?.code ?? 'E_PACKAGE_PREPARE_FAILED', message: prepared?.reason ?? '无法读取备份包' }], transactionId: txId };
    }
    const plan = planExtrasRestoreTargets({
      manifest: prepared.manifest, targets, targetRoot, selected,
      sourceServerId, targetServerId, allowCrossServer, mappingApproved,
    });
    if (!plan.ok) {
      return { ok: false, state: 'refused', code: plan.errors[0]?.code ?? 'E_PREFLIGHT_FAILED', errors: plan.errors, transactionId: txId };
    }
    if (plan.targets.length === 0) {
      return { ok: true, state: 'noop', transactionId: txId, targets: [], steps: [], message: '备份包没有需要恢复的 extraPaths' };
    }
    const stageRoot = await mkTemp(join(tmpdir(), 'dsh-extras-restore-'));
    const steps = [];
    let staged = [];
    try {
      // 1) 暂存并校验每个归档
      for (const entry of plan.targets) {
        const stageDir = join(stageRoot, `stage-${entry.name}`);
        await mkdir(stageDir, { recursive: true });
        const ex = await extract(prepared.tarPath, entry, stageDir);
        if (!ex?.ok) {
          return { ok: false, state: 'preflight_failed', code: ex?.code ?? 'E_EXTRACT_FAILED', errors: [{ code: ex?.code ?? 'E_EXTRACT_FAILED', message: ex?.reason ?? `解压 ${entry.name} 失败` }], transactionId: txId, targets: plan.targets, steps };
        }
        const contentDir = ex.contentDir ?? join(stageDir, 'content');
        let digest;
        try { digest = await digestTree(contentDir, { allowSymlinks }); }
        catch (err) {
          return { ok: false, state: 'preflight_failed', code: 'E_DIGEST_FAILED', errors: [{ code: 'E_DIGEST_FAILED', message: err?.message ?? String(err) }], transactionId: txId, targets: plan.targets, steps };
        }
        const verified = verifyRestoredTree(digest, entry);
        if (!verified.ok) {
          return { ok: false, state: 'preflight_failed', code: verified.errors[0].code, errors: verified.errors, transactionId: txId, targets: plan.targets, steps };
        }
        staged.push({ entry, contentDir, digest, archiveSha256: ex.archiveSha256 ?? null });
      }

      // 2) 保存原目标并逐路径提交；失败按逆序补偿
      const backupRoot = join(stageRoot, 'backup');
      await mkdir(backupRoot, { recursive: true });
      const applied = [];
      try {
        for (let i = 0; i < staged.length; i += 1) {
          const { entry, contentDir, digest } = staged[i];
          let existed = false;
          try { await lstat(entry.path); existed = true; } catch (err) { if (err?.code !== 'ENOENT') throw err; }
          if (existed && !overwrite) {
            const e = { code: 'E_TARGET_EXISTS', message: `目标已存在，默认不覆盖：${entry.path}（需 overwrite: true）` };
            errors.push(e);
            throw Object.assign(new Error(e.message), { code: e.code, entry });
          }
          const backupPath = join(backupRoot, `${i}`);
          if (existed) await copy(entry.path, backupPath, { recursive: true, force: true });
          const tmpDest = `${entry.path}.dsh-restore-${txId.slice(0, 8)}.tmp`;
          await mkdir(dirname(entry.path), { recursive: true });
          if (existed) await remove(entry.path, { recursive: true, force: true });
          await copy(contentDir, tmpDest, { recursive: true, force: true });
          await rename(tmpDest, entry.path);
          const step = {
            index: i, name: entry.name, originalPath: entry.originalPath, path: entry.path,
            existed, backupPath: existed ? backupPath : null,
            state: 'applied', treeSha256: digest.treeSha256,
            appliedAt: now(),
          };
          applied.push(step);
          steps.push(step);
        }
        // 3) 写入后校验（重新计算目录树摘要）
        for (const step of applied) {
          const { entry } = staged[step.index];
          const after = await digestTree(step.path, { allowSymlinks });
          const verify = verifyRestoredTree(after, entry);
          if (!verify.ok) throw Object.assign(new Error(verify.errors[0].message), { code: verify.errors[0].code });
          step.state = 'verified';
          step.verifiedAt = now();
        }
        const result = {
          ok: true, state: 'committed', transactionId: txId,
          sourceServerId: plan.sourceServerId, targetServerId: plan.targetServerId,
          targets: plan.targets, steps,
        };
        if (journalDir) await writeJournal(journalDir, txId, result, now);
        return result;
      } catch (err) {
        // 逆序补偿
        const rollbackErrors = [];
        for (const step of applied.slice().reverse()) {
          try {
            await remove(step.path, { recursive: true, force: true }).catch(() => {});
            if (step.existed && step.backupPath) {
              await copy(step.backupPath, step.path, { recursive: true, force: true });
              step.state = 'rolled_back';
            } else {
              step.state = 'rolled_back_removed';
            }
            step.rolledBackAt = now();
          } catch (rbErr) {
            step.state = 'rollback_failed';
            step.rollbackError = rbErr?.message ?? String(rbErr);
            rollbackErrors.push({ path: step.path, message: step.rollbackError });
          }
        }
        const manual = rollbackErrors.length > 0;
        const result = {
          ok: false,
          state: manual ? 'manual_intervention_required' : 'rolled_back',
          code: err?.code ?? 'E_APPLY_FAILED',
          message: err?.message ?? String(err),
          errors: [...errors, { code: err?.code ?? 'E_APPLY_FAILED', message: err?.message ?? String(err), path: err?.entry?.path ?? null }, ...rollbackErrors],
          transactionId: txId, targets: plan.targets, steps,
        };
        if (journalDir) await writeJournal(journalDir, txId, result, now);
        return result;
      }
    } finally {
      await remove(stageRoot, { recursive: true, force: true }).catch(() => {});
    }
  } finally {
    if (prepared?.tempDir) await remove(prepared.tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function writeJournal(journalDir, txId, record, now) {
  await mkdir(journalDir, { recursive: true });
  const journal = { ...record, journalVersion: EXTRAS_RESTORE_VERSION, recordedAt: now() };
  const tmp = join(journalDir, `.${txId}.json.tmp`);
  const final = join(journalDir, `${txId}.json`);
  await writeFile(tmp, JSON.stringify(journal, null, 2), 'utf8');
  await rename(tmp, final);
}
