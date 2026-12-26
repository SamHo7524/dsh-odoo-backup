/**
 * v0.6.2 — 备份任务明文残留安全清理（P1，规格 AC-CLEAN-1..8）。
 *
 * 为什么要单独一个模块，而不是在 backup.js 里写几行 rm：
 * 删除是**不可撤销**的操作，一旦路径推导写错（例如拿目录做通配递归），
 * 用户磁盘上的其他文件就没了。所以这里把「能删什么」变成一份**由 manifest 推导
 * 的白名单**，并且每个候选文件在删除前都要通过归属校验（路径在任务目录内、是普通
 * 文件、不是符号链接、大小/SHA 与本任务记录一致）。任何一条不满足就保留。
 *
 * 三条硬规则（用户 2026-12-25 裁决，spec Constraints）：
 *   ① 无法证明「本任务生成」的文件一律不删；
 *   ② 不递归删除任务目录，只逐个删除白名单文件；
 *   ③ 单文件删除失败不阻断其余文件，失败明细必须汇总暴露，不得静默。
 */
import { readdir, lstat, realpath, rm as fsRm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { TMP_NAME_RE } from './chunk-transfer.js';

/** 分片正式文件名（与 lib/chunk-transfer.js:14 的 partName 同一规则：3 位补零）。 */
const partName = (i) => `part${String(i).padStart(3, '0')}`;

/**
 * 分片下载临时名规则：**直接复用 lib/chunk-transfer.js 导出的 TMP_NAME_RE**。
 * 绝不在这里重写一份正则 —— v0.6.2 初版正是复制了一份 `[0-9a-f]{6}`，
 * 而 tmpPathFor 用 randomBytes(6).toString('hex') 生成 12 个字符，
 * 于是真实残留 tmp 全部匹配失败、被静默跳过（漏删且无告警）。
 * 规则归一后再出现同类问题，只需改一处。
 */
const TMP_RE = TMP_NAME_RE;

/** assemble() 产生的固定组装临时名（lib/chunk-transfer.js:253）。 */
const ASSEMBLED_TMP = 'assembled.tar.tmp';

/**
 * 受保护文件：即使因 manifest 字段被污染而出现在候选里，也绝不删除。
 * 这些是恢复与续传所需的元数据（AC-CLEAN-1 / AC-CLEAN-5）。
 */
const PROTECTED = new Set([
  'manifest.json',
  'completed.json',
  'transfer-state.json',
]);

/** 加密包后缀：最终产物，永不属于明文清理范围。 */
const isEncryptedName = (name) => /\.enc$/i.test(name);

const defaultRm = (p) => fsRm(p, { force: true });

/** 流式 SHA-256：读 1.1 GB 也不把文件读进内存。 */
export async function sha256File(path) {
  const hash = createHash('sha256');
  await new Promise((res, rej) => {
    const s = createReadStream(path);
    s.on('error', rej);
    s.on('data', (c) => hash.update(c));
    s.on('end', res);
  });
  return hash.digest('hex');
}

/** target 是否**严格位于** dir 之内（不含 dir 自身）。基于 resolve 后的规范路径比较。 */
function isStrictlyInside(dirAbs, targetAbs) {
  if (targetAbs === dirAbs) return false;
  const prefix = dirAbs.endsWith(sep) ? dirAbs : dirAbs + sep;
  return targetAbs.startsWith(prefix);
}

/**
 * 逐文件归属校验（删除前执行，不是仅凭「在任务目录里」）。
 * 返回 { ok:true, path, bytes } 或 { ok:false, reason, missing? }。
 */
async function verifyOwned(dirAbs, dirReal, name, expected) {
  // 名称必须是单段文件名：拒绝任何带分隔符或 .. 的候选（防路径拼接越界）。
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    return { ok: false, reason: `非法文件名：${String(name)}` };
  }
  if (PROTECTED.has(name)) return { ok: false, reason: '受保护元数据文件，不删除' };
  if (isEncryptedName(name)) return { ok: false, reason: '加密产物，不属于明文清理范围' };

  const abs = resolve(join(dirAbs, name));
  if (!isStrictlyInside(dirAbs, abs)) {
    return { ok: false, reason: `路径越界（不在任务目录内）：${abs}` };
  }

  let st;
  try {
    st = await lstat(abs);
  } catch {
    return { ok: false, missing: true, reason: '文件不存在' };
  }

  if (st.isSymbolicLink()) {
    // 符号链接一律不删除：删除链接本身虽不触及目标，但链接指向何处不应由清理逻辑
    // 猜测。按「无法证明属于本任务」处理，保留并记录（AC-CLEAN-8）。
    let real = null;
    try { real = await realpath(abs); } catch { real = null; }
    return {
      ok: false,
      reason: real && !isStrictlyInside(dirReal, real)
        ? `符号链接指向任务目录外（${real}），保留`
        : '符号链接不予删除（无法证明为本任务生成的普通文件），保留',
    };
  }
  if (!st.isFile()) {
    return { ok: false, reason: '不是普通文件（目录/设备/FIFO/socket），保留' };
  }

  if (expected?.size != null && st.size !== expected.size) {
    return {
      ok: false,
      reason: `大小不符（实际 ${st.size}，本任务记录 ${expected.size}），非本任务产物，保留`,
    };
  }
  if (expected?.sha) {
    const got = await sha256File(abs);
    if (got !== String(expected.sha).toLowerCase()) {
      return { ok: false, reason: 'SHA-256 与本任务记录不符，非本任务产物，保留' };
    }
  }
  return { ok: true, path: abs, bytes: st.size };
}

/**
 * 推导清理候选集（全部由 manifest 决定，不使用任何全目录通配）。
 *
 * 候选分四类，顺序即删除顺序的前三类（先分片与 .tmp，再明文 tar，AC-CLEAN-6）：
 *   1. 分片下载临时文件（本任务命名规则命中才收）
 *   2. 分片正式文件
 *   3. 组装临时文件 assembled.tar.tmp
 *   4. 本次组装的明文 tar
 */
async function collectCandidates(dirAbs, manifest) {
  const chunks = Array.isArray(manifest?.chunks) ? manifest.chunks : [];
  const validIndex = new Set(chunks.map((c) => c?.index).filter(Number.isInteger));

  let entries = [];
  try {
    entries = await readdir(dirAbs);
  } catch {
    entries = [];
  }

  const tmpFiles = [];
  const assembledTmp = [];
  for (const name of entries) {
    const m = TMP_RE.exec(name);
    if (m) {
      // 只接受分片索引落在本 manifest 范围内的 tmp；索引不认识即非本任务产物。
      const idx = Number(m[1]);
      if (validIndex.has(idx)) tmpFiles.push({ name, kind: 'tmp', index: idx });
      continue;
    }
    if (name === ASSEMBLED_TMP) assembledTmp.push({ name, kind: 'assembled-tmp' });
  }

  const chunkFiles = chunks
    .filter((c) => Number.isInteger(c?.index))
    .map((c) => ({ name: partName(c.index), kind: 'chunk', index: c.index, size: c.size, sha: c.sha256 }));

  const tarName = typeof manifest?.fileName === 'string' && manifest.fileName.trim() !== ''
    ? manifest.fileName
    : 'odoo-backup.tar';
  const tarFiles = [{ name: tarName, kind: 'tar', size: manifest?.totalBytes, sha: manifest?.fullSha256 }];

  return [...tmpFiles, ...chunkFiles, ...assembledTmp, ...tarFiles];
}

/**
 * 清理某个备份任务目录中的明文残留。
 *
 * @param dir       任务目录（仅删除其内部由本任务生成的白名单文件，不递归删除目录本身）
 * @param manifest  本任务的 chunk manifest（`manifest.json` 的内容）
 * @param rm        注入的删除实现（默认 fs.rm force），单测用它断言「删了哪些路径」
 * @param sha       注入的 SHA-256 实现（默认流式），单测可替换
 * @param verifySha 是否核对分片/明文 tar 的 SHA-256（默认 true；false 时仅按大小 + 命名规则）
 * @returns {{ ok:boolean, removed:Array, failed:Array, skipped:Array,
 *             status:'done'|'partial'|'failed', attempts:number, lastError:string|null }}
 */
export async function cleanupTaskPlaintext({
  dir,
  manifest,
  rm = defaultRm,
  sha = sha256File,
  verifySha = true,
} = {}) {
  const removed = [];
  const failed = [];
  const skipped = [];
  let attempts = 0;
  let lastError = null;

  if (!dir || typeof dir !== 'string') {
    return {
      ok: false, removed, failed: [{ name: null, reason: '缺少任务目录' }], skipped,
      status: 'failed', attempts, lastError: '缺少任务目录',
    };
  }
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.chunks)) {
    return {
      ok: false, removed, failed: [{ name: null, reason: '缺少有效 manifest，拒绝清理' }], skipped,
      status: 'failed', attempts, lastError: '缺少有效 manifest，拒绝清理',
    };
  }

  const dirAbs = resolve(dir);
  let dirReal = dirAbs;
  try { dirReal = await realpath(dirAbs); } catch { dirReal = dirAbs; }

  const candidates = await collectCandidates(dirAbs, manifest);

  for (const cand of candidates) {
    const expected = cand.kind === 'tar' || cand.kind === 'chunk'
      ? { size: cand.size, ...(verifySha && cand.sha ? { sha: cand.sha } : {}) }
      : { size: null };

    const owned = await verifyOwned(dirAbs, dirReal, cand.name, expected);
    if (!owned.ok) {
      if (owned.missing) continue; // 本来就不存在：不是失败，也不必记录噪音
      const rec = { name: cand.name, kind: cand.kind, reason: owned.reason };
      // 白名单内但归属校验不通过 = 该删却没删成的「失败」；
      // 命名规则以外的文件根本不会进候选，故这里统一记 failed 以便告警。
      failed.push(rec);
      lastError = owned.reason;
      continue;
    }

    attempts += 1;
    try {
      await rm(owned.path, { force: true });
      // 删除后再确认一次确实消失：rm force 对已消失文件也返回成功，
      // 但若被并发重建则应如实反映，避免谎报已清理。
      const stillThere = await lstat(owned.path).then(() => true).catch(() => false);
      if (stillThere) {
        failed.push({ name: cand.name, kind: cand.kind, reason: '删除后文件仍然存在' });
        lastError = '删除后文件仍然存在';
        continue;
      }
      removed.push({ name: cand.name, kind: cand.kind, bytes: owned.bytes });
    } catch (e) {
      const reason = String(e?.message ?? e);
      failed.push({ name: cand.name, kind: cand.kind, reason });
      lastError = reason;
      // 不 return、不 throw：单个文件失败不得阻断其余文件（AC-CLEAN-6）。
    }
  }

  const status = failed.length === 0
    ? 'done'
    : (removed.length > 0 ? 'partial' : 'failed');

  return {
    ok: failed.length === 0,
    removed,
    failed,
    skipped,
    status,
    attempts,
    lastError,
  };
}

/**
 * 生产者（lib/backup.js 的 tsStamp()）产出的任务目录名形态：odoo-backup-YYYYMMDD-HHMMSS。
 *
 * 这是「本插件自己创建」的**唯一可判定形态**。守卫只认它，而不是「名字里带
 * odoo-backup- 就归我管」——后者会让 `/tmp/odoo-backup-meta;touch PWNED #…`
 * 这类目录也被当成任务目录整棵删除（真实 Linux 验收中已实测复现）。
 *
 * 与 SH_TASK_NAME_PATTERN 保持等价；test/backup-cleanup.test.js 里有一条断言
 * 锁住两者一致，改一处必须改另一处。
 */
export const TASK_NAME_RE = /^odoo-backup-\d{8}-\d{6}$/;

/** 与 TASK_NAME_RE 等价的 POSIX shell `case` 模式（shell 模式支持 [0-9] 字符类）。 */
const SH_TASK_NAME_PATTERN =
  'odoo-backup-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9]';

/**
 * 远端任务目录内的「归属凭证」文件名。
 *
 * 存在它是因为一条**无法靠路径或名称判定**的缺口：把另一个真实备份任务的
 * 全部合法参数（目录名、大小、tar SHA、每片 SHA）原样喂给清理脚本，远端看到的
 * 状态与「清理这个任务自己」完全一样 —— 脚本无从区分。于是需要一枚**只有本任务
 * 知道**的凭证：插件建任务时在 workDir 里写下随机 nonce，清理时必须核对得上。
 *
 * 凭证**不进 tar**：tar 是用户的备份包，不该多出一个所有者标记文件。所以它写在外层
 * tar 打好之后、且封闭范围核对时作为唯一豁免项单独处理。
 */
export const OWNER_FILE = '.dsh-task-owner';

/** 任务归属凭证的形态：32 位十六进制（randomBytes(16)）。 */
export const NONCE_RE = /^[0-9a-f]{32}$/;

/**
 * 归属凭证的远端校验行：workDir 里的凭证文件必须存在、必须是普通文件（不是符号
 * 链接）、内容必须与本次调用传入的 nonce 完全一致。
 */
function ownerFileLines(nonceVar = 'NONCE') {
  return [
    `__OW="$W/${OWNER_FILE}";`,
    '[ -L "$__OW" ] && { echo "REJECT symlink owner file: $__OW" >&2; exit 97; };',
    '[ -f "$__OW" ] || { echo "REJECT owner file missing: $__OW" >&2; exit 97; };',
    `[ "$(cat "$__OW")" = "$${nonceVar}" ] || { echo "REJECT owner mismatch: $__OW" >&2; exit 97; };`,
  ];
}

/**
 * workDir 内容的「封闭删除范围」守卫：任务目录里只允许存在**已认证 tar 的成员**。
 *
 * 为什么必须查这一层：workDir 由本插件 `mkdir -p` 创建，但目录里出现什么并不是
 * 本插件说了算 —— 别的进程、别的任务、或一次失败回滚，都可能往里留下文件。
 * 旧实现直接 `rm -rf "$W"`，于是任务目录里的用户文件、私有目录、外部符号链接
 * 全被一并清除（真实 Linux 验收已实测复现）。
 *
 * 判据用**已认证 tar 的成员清单**而不是文件名白名单：
 *   - tar 的 SHA-256 已在本任务内核对过（fullSha256），它就是「本任务备份单元」本身；
 *   - tar 是对 workDir 打的包（`tar -cf "$O" -C "$W" .`），所以它的成员清单 =
 *     本任务工作目录的真实内容；
 *   - 因此「workDir 的内容 == tar 的成员」这条等式成立，就等于证明
 *     workDir 里的每个文件都是本任务打进备份包的那些文件。
 * 不成立（有多余条目、有子目录、有符号链接、tar 读不出来）即拒绝整个清理，
 * 一个文件都不删 —— 宁可留下临时文件，也不能误删用户数据。
 */
function workDirInventoryLines() {
  return [
    '__T0=$(mktemp) && __T1=$(mktemp) && __T2=$(mktemp) || { echo "REJECT cannot create temp files" >&2; exit 96; };',
    "trap 'rm -f \"$__T0\" \"$__T1\" \"$__T2\"' EXIT;",
    // tar 成员清单（tar 不可读 = 拒绝，绝不退化成「跳过这项检查」）
    'tar -tf "$O" > "$__T0" 2>/dev/null || { echo "REJECT tar unreadable: $O" >&2; exit 96; };',
    `sed -e 's!^\\./!!' -e 's!/$!!' "$__T0" | grep -v '^$' | grep -v '^${OWNER_FILE}$' | LC_ALL=C sort -u > "$__T1" || true;`,
    // 任务目录实际内容（顶层条目）；归属凭证是唯一豁免项（它不在 tar 里）
    `( cd "$W" && find . -mindepth 1 -maxdepth 1 ! -name '${OWNER_FILE}' -print ) | sed 's!^\\./!!' | LC_ALL=C sort > "$__T2" || true;`,
    // 顶层条目必须全是普通文件：符号链接、子目录、FIFO、设备一律拒绝
    `[ -z "$( cd "$W" && find . -mindepth 1 -maxdepth 1 ! -name '${OWNER_FILE}' ! -type f -print | head -n 1 )" ] || { echo "REJECT workdir contains non-regular entries: $W" >&2; exit 96; };`,
    // 两者必须逐项相等
    'cmp -s "$__T1" "$__T2" || { echo "REJECT workdir contents not owned by this task: $W" >&2; exit 96; };',
  ];
}

/**
 * 按封闭范围删除任务目录：逐个精确删除已认证的成员，最后用 rmdir 收口。
 *
 * 绝不再用 `rm -rf "$W"`：rmdir 只在目录为空时才删得掉，所以即使有意外条目
 * 混进来，也只会「删不掉目录」，不会「连目录带用户文件一起删」。
 * `cd "$W"` 把后续删除锚定在已解析的目录 inode 上，避免路径被替换（TOCTOU）。
 */
function workDirDeleteLines() {
  return [
    'cd "$W" || exit 95;',
    `rm -f "./${OWNER_FILE}" || exit 95;`,
    'while IFS= read -r __n; do [ -n "$__n" ] || continue; rm -f "./$__n" || exit 95; done < "$__T2";',
    'cd /tmp || exit 95;',
    'rmdir "$W" || exit 95;',
  ];
}

/**
 * 远端「归属守卫」脚本行：workDir / tar / 分片 / workDir 内容的完整边界校验
 * （AC-CLEAN-8 的唯一事实源）。
 *
 * 抽成函数的原因是一条真实缺口：小文件（未分片）路径曾用另一条旧命令
 * `rm -rf "$W"; rm -f "$O" "$O".part*` 清理，完全没有这里任何一条守卫，
 * 于是磁盘上的 manifest 一旦被污染/来自别的机器，备份任务就会删掉远端任意目录。
 * 守卫只写一处，两条清理路径都从这里取，避免再出现「一条路径有守卫、另一条没有」。
 *
 * 2026-12-26 真实 Linux（Ubuntu 24.04 / dash）验收又查出三处**实测可复现**的越界删除，
 * 全部在这里补齐（详见 test/backup-cleanup.test.js 与验收报告）：
 *   ① 换行注入：workDir 里塞一个 LF，stdin 的字段就整体错位，O 变成受害文件；
 *      → 守卫尾部检查「stdin 没有多余行」，并在 JS 侧先拒绝含控制字符的路径。
 *   ② tar 只校验了「在 /tmp 下 + 大小对」，同尺寸的无关用户文件会被删；
 *      → tar 必须与 workDir 同名成套，且 SHA-256 必须等于本任务记录的 fullSha256。
 *   ③ `rm -rf "$W"` 把任务目录里的用户文件/子目录/外部符号链接一并清除；
 *      → 改为按已认证 tar 的成员清单逐项精确删除 + rmdir 收口。
 *
 * @param {string} ebVar 期望的 tar 大小变量名
 * @param {string} fsVar 期望的 tar SHA-256 变量名
 */
function ownershipGuardLines({ ebVar = 'EB', fsVar = 'FS' } = {}) {
  return [
    // --- stdin 完整性：脚本期望恰好若干行，多余的一律拒绝（换行注入防线）---
    'if read -r __dsh_extra; then echo "REJECT extra stdin data" >&2; exit 89; fi;',
    // --- workDir 边界 ---
    'case "$W" in "") echo "REJECT empty workdir" >&2; exit 90;; esac;',
    'case "$W" in /|.|..|"$HOME") echo "REJECT unsafe workdir: $W" >&2; exit 90;; esac;',
    'case "$W" in /tmp/*) ;; *) echo "REJECT workdir outside task root: $W" >&2; exit 91;; esac;',
    '[ -L "$W" ] && { echo "REJECT symlink workdir: $W" >&2; exit 92; };',
    '[ -d "$W" ] || { echo "REJECT workdir missing: $W" >&2; exit 92; };',
    'case "$(dirname "$W")" in /tmp) ;; *) echo "REJECT workdir parent not task root: $W" >&2; exit 91;; esac;',
    `case "$(basename "$W")" in ${SH_TASK_NAME_PATTERN}) ;; *) echo "REJECT workdir not task-owned: $W" >&2; exit 91;; esac;`,
    // --- tar 边界 ---
    'case "$O" in /tmp/*) ;; *) echo "REJECT tar outside task root: $O" >&2; exit 91;; esac;',
    '[ -L "$O" ] && { echo "REJECT symlink tar: $O" >&2; exit 92; };',
    '[ -f "$O" ] || { echo "REJECT tar missing: $O" >&2; exit 92; };',
    'case "$(dirname "$O")" in /tmp) ;; *) echo "REJECT tar parent not task root: $O" >&2; exit 91;; esac;',
    // tar 必须与 workDir 成套：同一个任务就是「同名目录 + 同名 .tar」
    '[ "$(basename "$O")" = "$(basename "$W").tar" ] || { echo "REJECT tar not paired with workdir: $O" >&2; exit 91; };',
    `[ "$(stat -c %s "$O")" = "$${ebVar}" ] || { echo "REJECT tar size mismatch: $O" >&2; exit 93; };`,
    // tar 身份：大小相同不代表是本任务的文件，SHA-256 才代表
    `[ "$(sha256sum "$O" | cut -d" " -f1)" = "$${fsVar}" ] || { echo "REJECT tar sha mismatch: $O" >&2; exit 94; };`,
    // --- 任务身份凭证：这是「本任务」与「另一个合法任务」的唯一区分依据 ---
    ...ownerFileLines(),
    // --- workDir 内容归属（封闭删除范围）---
    ...workDirInventoryLines(),
  ];
}

/**
 * 小文件（未分片）远端清理脚本：与分片脚本**共用同一份归属守卫**，
 * 但不需要逐片 SHA 核对（没有分片 manifest），也绝不用 `"$O".part*` 通配。
 *
 * stdin：W、O、EB（tar 期望字节数）、FS（tar 期望 SHA-256）、NONCE（任务归属凭证）五行。
 */
export function buildRemoteSingleFileCleanupScript() {
  return [
    'set -e;',
    'read -r W; read -r O; read -r EB; read -r FS; read -r NONCE;',
    ...ownershipGuardLines(),
    'rm -f "$O" || exit 95;',
    ...workDirDeleteLines(),
    'echo "===CLEANUP_OK==="',
  ].join(' ');
}

/**
 * 远端清理脚本（P2 安全边界，AC-CLEAN-8）。
 *
 * 设计要点：
 *   - 只用 read -r 从 stdin 取值，不拼 shell 字符串；
 *   - **先验证、后删除**：守卫见 ownershipGuardLines()（workDir/tar 归属与大小），
 *     再逐片核对 SHA-256；
 *   - 分片按**精确文件名** part001/part002… 删除，不使用任何通配；
 *   - rm -rf 只作用于经上述验证的 workDir 这一个条目。
 * 任一步不通过即以非零码退出，且**不删除任何文件**。
 */
export function buildRemoteCleanupScript() {
  return [
    'set -e;',
    'read -r W; read -r O; read -r EB; read -r EC; read -r SHAS; read -r FS; read -r NONCE;',
    ...ownershipGuardLines(),
    // --- 分片逐片身份核对（先全部验证，任一失败即中止，不删除任何文件）---
    'i=1; while [ "$i" -le "$EC" ]; do',
    'P=$(printf "%s.part%03d" "$O" "$i");',
    '[ -L "$P" ] && { echo "REJECT symlink part: $P" >&2; exit 92; };',
    '[ -f "$P" ] || { echo "REJECT part missing: $P" >&2; exit 93; };',
    'A=$(sha256sum "$P" | cut -d" " -f1);',
    'E=$(printf "%s" "$SHAS" | cut -d" " -f"$i");',
    '[ "$A" = "$E" ] || { echo "REJECT part sha mismatch: $P" >&2; exit 94; };',
    'i=$((i+1)); done;',
    // --- 验证全部通过，只删这些已确认的文件 ---
    'i=1; while [ "$i" -le "$EC" ]; do',
    'P=$(printf "%s.part%03d" "$O" "$i"); rm -f "$P" || exit 95;',
    'i=$((i+1)); done;',
    'rm -f "$O" || exit 95;',
    ...workDirDeleteLines(),
    'echo "===CLEANUP_OK==="',
  ].join(' ');
}

/**
 * 远端清理：只删**本任务确认生成**的 workDir、tar 与其分片。
 *
 * @param workDir    必须来自本任务内存中的 chunkManifest.remoteWorkDir
 * @param tarPath    必须来自本任务内存中的 chunkManifest.remoteTarPath
 * @param chunkCount 必须来自本任务内存中的 chunkManifest.chunkCount
 * @param chunkShas  必须来自本任务内存中的 manifest.chunks[].sha256（顺序即分片序）
 * @param expectedBytes 必须等于 manifest.totalBytes
 * @param exec       远端执行函数（注入，便于单测不触达真实主机）
 * @returns {{ ok:boolean, reason?:string, verified?:object, attempted?:string[] }}
 */
export async function cleanupRemoteTaskFiles({
  server,
  workDir,
  tarPath,
  chunkCount,
  chunkShas,
  expectedBytes,
  tarSha256,
  nonce,
  exec,
} = {}) {
  const attempted = [];
  const verified = {
    workDir: String(workDir ?? ''),
    tarPath: String(tarPath ?? ''),
    chunkCount: Number(chunkCount),
    expectedBytes: Number(expectedBytes),
    shaCount: Array.isArray(chunkShas) ? chunkShas.length : 0,
  };

  // 来源可信校验：这些值必须由调用方从本任务 manifest 直接取来（AC-CLEAN-8）。
  if (typeof workDir !== 'string' || workDir.trim() === '') {
    return { ok: false, reason: '远端清理拒绝：缺少 workDir（无法确认归属）', verified, attempted };
  }
  if (typeof tarPath !== 'string' || tarPath.trim() === '') {
    return { ok: false, reason: '远端清理拒绝：缺少 tarPath（无法确认归属）', verified, attempted };
  }
  if (!Number.isInteger(chunkCount) || chunkCount <= 0) {
    return { ok: false, reason: '远端清理拒绝：chunkCount 非法', verified, attempted };
  }
  if (!Array.isArray(chunkShas) || chunkShas.length !== chunkCount) {
    return { ok: false, reason: '远端清理拒绝：分片 SHA 列表与 chunkCount 不一致', verified, attempted };
  }
  if (chunkShas.some((s) => !/^[0-9a-f]{64}$/i.test(String(s)))) {
    return { ok: false, reason: '远端清理拒绝：存在格式非法的分片 SHA', verified, attempted };
  }
  if (!Number.isFinite(expectedBytes) || expectedBytes <= 0) {
    return { ok: false, reason: '远端清理拒绝：expectedBytes 非法', verified, attempted };
  }
  if (typeof tarSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(tarSha256)) {
    return { ok: false, reason: '远端清理拒绝：缺少 tar 的 SHA-256（无法确认归属）', verified, attempted };
  }
  if (typeof nonce !== 'string' || !NONCE_RE.test(nonce)) {
    return { ok: false, reason: '远端清理拒绝：缺少任务归属凭证（无法确认是本任务）', verified, attempted };
  }
  if (typeof exec !== 'function') {
    return { ok: false, reason: '远端清理拒绝：缺少 exec 执行函数', verified, attempted };
  }

  // 路径里不得含换行/制表符/回车/NUL：stdin 是按行传参的，含换行的路径会
  // 让后续字段整体错位，O 会变成另一个文件。真实 Linux 验收已实测复现该注入。
  for (const [label, value] of [['workDir', workDir], ['tarPath', tarPath]]) {
    if (/[\0\n\r\t]/.test(value)) {
      return { ok: false, reason: `远端清理拒绝：${label} 含控制字符`, verified, attempted };
    }
  }

  attempted.push('verify:workdir', 'verify:tar', 'verify:parts');
  const stdin = [
    workDir,
    tarPath,
    String(expectedBytes),
    String(chunkCount),
    chunkShas.map((s) => String(s).toLowerCase()).join(' '),
    String(tarSha256).toLowerCase(),
    String(nonce).toLowerCase(),
  ].join('\n') + '\n';

  let res;
  try {
    res = await exec(server, buildRemoteCleanupScript(), { stdin, timeoutMs: 300000 });
  } catch (e) {
    return {
      ok: false,
      reason: `远端清理执行失败：${String(e?.message ?? e).slice(0, 300)}`,
      verified,
      attempted,
    };
  }

  const stdout = String(res?.stdout ?? '');
  if (!stdout.includes('===CLEANUP_OK===')) {
    const detail = (String(res?.stderr ?? '') || stdout).trim().slice(-400);
    return {
      ok: false,
      reason: `远端清理中止（未通过归属/身份验证，未删除任何文件）：${detail || '无输出'}`,
      verified,
      attempted,
    };
  }

  attempted.push('delete:parts', 'delete:tar', 'delete:workdir');
  return { ok: true, verified, attempted };
}

/**
 * 小文件（未分片）远端清理：与分片路径**同等的归属校验**后再删除。
 *
 * 这条路径此前是缺口：它没有分片 manifest，于是沿用了旧命令
 * `rm -rf "$W"; rm -f "$O" "$O".part*` —— 既不核对 workDir/tar 归属，
 * 又用通配删分片。workDir/tarPath 同样来自磁盘 manifest（findResumableBackup），
 * 而 manifest 的 SHA 只证明完整性、不证明来源（lib/resume-plan.js:5），
 * validateManifest 也不校验这两个字段。因此必须以**远端实时状态**校验归属：
 * tar 必须在 /tmp、非符号链接、大小等于本任务记录的 totalBytes；
 * workDir 必须在 /tmp、父目录为 /tmp、名字形如 odoo-backup-*。
 * 任一项不过即拒绝，且不删除任何文件。
 *
 * @param tarPath      必须来自本任务 manifest.remoteTarPath
 * @param workDir      必须来自本任务 manifest.remoteWorkDir
 * @param expectedBytes 必须等于 manifest.totalBytes
 * @param exec         远端执行函数（注入，便于单测）
 */
export async function cleanupRemoteSingleFile({
  server,
  workDir,
  tarPath,
  expectedBytes,
  tarSha256,
  nonce,
  exec,
} = {}) {
  const attempted = [];
  const verified = {
    workDir: String(workDir ?? ''),
    tarPath: String(tarPath ?? ''),
    expectedBytes: Number(expectedBytes),
  };

  if (typeof workDir !== 'string' || workDir.trim() === '') {
    return { ok: false, reason: '远端清理拒绝：缺少 workDir（无法确认归属）', verified, attempted };
  }
  if (typeof tarPath !== 'string' || tarPath.trim() === '') {
    return { ok: false, reason: '远端清理拒绝：缺少 tarPath（无法确认归属）', verified, attempted };
  }
  if (!Number.isFinite(expectedBytes) || expectedBytes <= 0) {
    return { ok: false, reason: '远端清理拒绝：expectedBytes 非法', verified, attempted };
  }
  if (typeof tarSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(tarSha256)) {
    return { ok: false, reason: '远端清理拒绝：缺少 tar 的 SHA-256（无法确认归属）', verified, attempted };
  }
  if (typeof nonce !== 'string' || !NONCE_RE.test(nonce)) {
    return { ok: false, reason: '远端清理拒绝：缺少任务归属凭证（无法确认是本任务）', verified, attempted };
  }
  if (typeof exec !== 'function') {
    return { ok: false, reason: '远端清理拒绝：缺少 exec 执行函数', verified, attempted };
  }

  // 路径里不得含换行/制表符/回车/NUL：stdin 按行传参，含换行的路径会让后续字段
  // 整体错位，O 会变成另一个文件。真实 Linux 验收已实测复现该注入。
  for (const [label, value] of [['workDir', workDir], ['tarPath', tarPath]]) {
    if (/[\0\n\r\t]/.test(value)) {
      return { ok: false, reason: `远端清理拒绝：${label} 含控制字符`, verified, attempted };
    }
  }

  attempted.push('verify:workdir', 'verify:tar');
  const stdin = `${workDir}\n${tarPath}\n${String(expectedBytes)}\n${String(tarSha256).toLowerCase()}\n${String(nonce).toLowerCase()}\n`;

  let res;
  try {
    res = await exec(server, buildRemoteSingleFileCleanupScript(), { stdin, timeoutMs: 120000 });
  } catch (e) {
    return {
      ok: false,
      reason: `远端清理执行失败：${String(e?.message ?? e).slice(0, 300)}`,
      verified,
      attempted,
    };
  }

  const stdout = String(res?.stdout ?? '');
  if (!stdout.includes('===CLEANUP_OK===')) {
    const detail = (String(res?.stderr ?? '') || stdout).trim().slice(-400);
    return {
      ok: false,
      reason: `远端清理中止（未通过归属验证，未删除任何文件）：${detail || '无输出'}`,
      verified,
      attempted,
    };
  }

  attempted.push('delete:tar', 'delete:workdir');
  return { ok: true, verified, attempted };
}
