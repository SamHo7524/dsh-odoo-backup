import { execRemote, buildScpArgs, parseScpProgress, computeTransferPercent } from './ssh.js';
import { shouldChunk, planChunks, buildManifest, DEFAULT_CHUNK_SIZE } from './chunks.js';
import { downloadAll, assemble, realScp, remoteSplitScript, normalizeChunkRetry } from './chunk-transfer.js';
import {
  cleanupTaskPlaintext,
  cleanupRemoteTaskFiles,
  cleanupRemoteSingleFile,
  OWNER_FILE,
} from './backup-cleanup.js';
import { findResumableBackup } from './resume-plan.js';
import { packExtras } from './extras-runner.js';
import { packExtraFiles } from './extra-files-runner.js';
import { packDepsLocks } from './deps-lock-runner.js';
import { buildManifestDiscovery, decorateExtrasWithDiscovery } from './discovery-manifest.js';
import { ensureLocalSpace } from './local-space.js';
import { createHash, randomBytes } from 'node:crypto';
import { encryptFile, detectFormat, isEncrypted, verifyEncryptedPackage } from './crypto.js';
import { mkdir, stat, rm, writeFile, copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

/**
 * 远程备份脚本。
 *
 * 关键实测结论（2026-11-04，staging 1Panel-odoo-5td9）：
 *  1. `odoo db dump --format=zip` 默认**已包含 filestore**（1887 条 filestore/ 前缀条目），
 *     不需要单独打包 filestore 目录，也不需要拼装 zip。
 *  2. 连接参数必须写在 `db` 子命令**之后**且用 `-r/-w/--db_host/--db_port` 长参数形式：
 *     `odoo db -r U -w P --db_host H --db_port 5432 dump --format=zip DB PATH`
 *     放在 `db` 之前会被当作 server 参数，报 "no such option: --format"。
 *  3. odoo.conf 通常不含 db_host/db_user（1Panel 靠容器 env 注入），
 *     因此必须显式传参，否则会去连本地 socket 并失败。
 *
 * 参数全部经 stdin 传入，脚本内不拼接任何用户输入。
 */
function buildDumpScript() {
  return `
set -uo pipefail
read -r OC
read -r DB
read -r DB_HOST
read -r DB_PORT
read -r HOST_WD

# 数据库口令从容器自身的环境变量读取，绝不写进插件配置或备份包
DB_USER=$(docker exec "$OC" printenv USER 2>/dev/null)
DB_PASS=$(docker exec "$OC" printenv PASSWORD 2>/dev/null)
if [ -z "$DB_USER" ] || [ -z "$DB_PASS" ]; then
  echo "===ERR==="
  echo "无法从容器 $OC 读取数据库凭据（USER/PASSWORD 环境变量缺失）"
  echo "===END==="
  exit 3
fi

# 关键：odoo db dump 在容器内执行，产物必须落在容器自己的文件系统里。
# 宿主机 /tmp 对容器不可见（实测：直接 dump 到宿主机路径会 FileNotFoundError）。
# 先容器内建目录 → dump 到容器内 → docker cp 拷出到宿主机工作目录。
CINT="/tmp/odoo-dump-int-$$"
docker exec "$OC" mkdir -p "$CINT" || {
  echo "===ERR==="
  echo "容器内建临时目录失败：$CINT"
  echo "===END==="
  exit 4
}

echo "===DUMP_START==="
docker exec "$OC" odoo db \\
  -r "$DB_USER" -w "$DB_PASS" \\
  --db_host "$DB_HOST" --db_port "$DB_PORT" \\
  dump --format=zip "$DB" "$CINT/dump.zip" 2>&1 | tail -5
RC=\${PIPESTATUS[0]}

if [ "$RC" -ne 0 ]; then
  docker exec "$OC" rm -rf "$CINT" 2>/dev/null || true
  echo "===RC==="
  echo "$RC"
  echo "===END==="
  exit 0
fi

echo "===COPY==="
docker cp "$OC:$CINT/dump.zip" "$HOST_WD/dump.zip" 2>&1 | tail -3
CPRC=\${PIPESTATUS[0]}
if [ "$CPRC" -ne 0 ]; then
  docker exec "$OC" rm -rf "$CINT" 2>/dev/null || true
  echo "===ERR==="
  echo "docker cp 将 dump 拷出到宿主机失败"
  echo "===END==="
  exit 5
fi

echo "===SIZE==="
stat -c %s "$HOST_WD/dump.zip" 2>/dev/null || echo 0

echo "===SHA==="
sha256sum "$HOST_WD/dump.zip" 2>/dev/null | awk '{print $1}'

# 清理容器内临时目录（静默，不产出任何标记行）
docker exec "$OC" rm -rf "$CINT" 2>/dev/null || true

echo "===RC==="
echo "0"
echo "===END==="
`;
}

/**
 * 生成「定位真正生效的 odoo.conf」的远端 shell 片段，结果写入变量 CONF。
 *
 * 真机缺陷（2026-11-24 恢复演练，生产 47.121.205.143 与测试 134.175.51.9 都中）：
 * 原实现只找两个硬编码路径，其中一个是
 *   /opt/1panel/apps/odoo/odoo/data/conf/odoo.conf
 * 但真机路径是 `<app>/<version>` 两级：
 *   /opt/1panel/apps/odoo/odoo19/data/conf/odoo.conf   ← 生产
 *   /opt/1panel/apps/odoo/odoo/data/conf/odoo-hardening.conf ← 测试
 * 于是 MANIFEST.conf.present 恒为 false，恢复侧也就永远没有 odoo.conf 可恢复。
 *
 * 查找顺序（从最可信到最猜）：
 *   1. 容器 ODOO_RC 指向的文件，经 docker inspect 的挂载表反查宿主机源；
 *   2. `<addons>/../conf/odoo.conf`（1Panel 固定布局的推断）；
 *   3. `apps/odoo/<any>/data/conf/odoo.conf` 与 `odoo-<any>.conf` 通配（覆盖两级层级）；
 *   4. 旧版单级路径（向后兼容）。
 */
export function buildConfCandidateShell() {
  return `
CONF=""
# 1) 跟随容器 ODOO_RC：容器内路径 → 宿主机挂载源（最可信）
if [ -n "\${OC:-}" ]; then
  _rc="$(docker exec "$OC" printenv ODOO_RC 2>/dev/null || true)"
  if [ -n "$_rc" ]; then
    # 注意：awk 的 -F 是正则，单独的 | 会变成空分支；用字符类 [|] 才是字面竖线。
    _host="$(docker inspect "$OC" --format '{{range .Mounts}}{{println .Destination "|" .Source}}{{end}}' 2>/dev/null \\
      | awk -F'[|]' -v d="$_rc" '$1==d{print $2; exit}' || true)"
    if [ -n "$_host" ] && [ -f "$_host" ]; then CONF="$_host"; fi
  fi
fi
# 2) 由 addons 路径推断同级 conf 目录
if [ -z "$CONF" ] && [ -n "\${ADDONS:-}" ]; then
  _c="$(dirname "$ADDONS")/conf/odoo.conf"
  if [ -f "$_c" ]; then CONF="$_c"; fi
fi
# 3) 通配 <app>/<version>/data/conf/*（覆盖 odoo19 / odoo 等任意版本目录名）
if [ -z "$CONF" ]; then
  for _c in /opt/1panel/apps/odoo/*/data/conf/odoo.conf /opt/1panel/apps/odoo/*/data/conf/odoo-*.conf; do
    if [ -f "$_c" ]; then CONF="$_c"; break; fi
  done
fi
# 4) 旧版单级路径（向后兼容）
if [ -z "$CONF" ] && [ -f /opt/1panel/apps/odoo/odoo/data/conf/odoo.conf ]; then
  CONF=/opt/1panel/apps/odoo/odoo/data/conf/odoo.conf
fi
if [ -z "$CONF" ] && [ -f "$OUTDIR/../../conf/odoo.conf" ]; then
  CONF="$OUTDIR/../../conf/odoo.conf"
fi
`.trim();
}

/**
 * 测试用：导出打包脚本原文，用于锁住 stdin 协议（DCP-11）。
 * 生产代码路径仍走内部的 buildPackScript()。
 */
export function buildPackScriptForTest() {
  return buildPackScript();
}

/**
 * 打包 addons 与 pydeps 的远程脚本。
 * 用 tar + zstd（有则用），输出到宿主机路径（不在容器内）。
 */
function buildPackScript() {
  return `
set -uo pipefail
read -r ADDONS
read -r PYDATA
read -r OUTDIR
read -r TS
read -r OC

mkdir -p "$OUTDIR"

COMP=zstd
if ! command -v zstd >/dev/null 2>&1; then COMP=gzip; fi
EXT=zst; [ "$COMP" = gzip ] && EXT=gz

echo "===COMPRESSOR==="
echo "$COMP"

echo "===PACK_ADDONS==="
if [ -d "$ADDONS" ]; then
  if [ "$COMP" = zstd ]; then
    tar -C "$ADDONS" -cf - . 2>/dev/null | zstd -3 -T0 -q -o "$OUTDIR/addons-$TS.tar.zst"
  else
    tar -C "$ADDONS" -cf - . 2>/dev/null | gzip -6 -c > "$OUTDIR/addons-$TS.tar.gz"
  fi
  echo "addons_ok"
else
  echo "addons_missing"
fi

echo "===PACK_PYDEPS==="
if [ -d "$PYDATA/.local" ]; then
  if [ "$COMP" = zstd ]; then
    tar -C "$PYDATA" --numeric-owner -cf - .local 2>/dev/null | zstd -3 -T0 -q -o "$OUTDIR/pydeps-$TS.tar.zst"
  else
    tar -C "$PYDATA" --numeric-owner -cf - .local 2>/dev/null | gzip -6 -c > "$OUTDIR/pydeps-$TS.tar.gz"
  fi
  echo "pydeps_ok"
else
  echo "pydeps_missing"
fi

echo "===CONF==="
${buildConfCandidateShell()}
if [ -n "$CONF" ]; then
  sed -E 's/^([[:space:]]*admin_passwd[[:space:]]*=).*/\\1 <REDACTED>/' "$CONF" \\
    > "$OUTDIR/odoo.conf"
  echo "conf_ok"
else
  echo "conf_missing"
fi

echo "===EXT==="
echo "$EXT"
echo "===END==="
`;
}

/**
 * 把远程文件下载到本地。用 scp 的 stdout 流式写入，避免中间临时文件。
 */
function scpDownload(server, remotePath, localPath, timeoutMs, onProgress = () => {}, expectedBytes = 0) {
  // 与 buildSshArgs 共用别名逻辑：sshConfigAlias 机型用 <alias>:<path>，
  // 不再手工拼 user@host（真机缺陷：别名机型 scp 阶段 Permission denied）。
  const args = buildScpArgs(server, { direction: 'download', remotePath, localPath });

  return new Promise((resolve, reject) => {
    const child = spawn('scp', args, { windowsHide: true });
    let stderr = '';
    let lastPercent = -1;
    const report = (pct) => {
      if (pct !== null && pct !== lastPercent) { lastPercent = pct; onProgress(pct); }
    };
    // 主进度源：本地文件增长轮询（scp 的 tty 进度条在 pipe stderr 下不输出）。
    const poll = expectedBytes > 0
      ? setInterval(() => {
          stat(localPath).then((s) => report(computeTransferPercent(s.size, expectedBytes))).catch(() => {});
        }, 2000)
      : null;
    poll?.unref?.();
    child.stderr.on('data', (c) => {
      const chunk = c.toString('utf8');
      if (stderr.length < 65536) stderr += chunk;
      // 增强：若 scp 恰好输出了经典进度行，也上报（与文件轮询取较新值）。
      report(parseScpProgress(chunk));
    });
    const stopPoll = () => { if (poll) clearInterval(poll); };
    const timer = timeoutMs
      ? setTimeout(() => {
          stopPoll();
          try {
            child.kill('SIGKILL');
          } catch {
            /* ignore */
          }
          reject(new Error(`下载超时（${timeoutMs} ms）`));
        }, timeoutMs)
      : null;
    timer?.unref?.();

    child.on('error', (e) => {
      stopPoll();
      if (timer) clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      stopPoll();
      if (timer) clearTimeout(timer);
      if (code === 0) { report(100); resolve({ ok: true }); }
      else reject(new Error(`scp 失败（退出码 ${code}）：${stderr.slice(-400)}`));
    });
  });
}

function section(text, name, next) {
  const re = new RegExp(`===${name}===\\n([\\s\\S]*?)(?====${next}===|$)`);
  const m = String(text).match(re);
  return m ? m[1].trim() : '';
}

function tsStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  );
}

/**
 * 执行完整备份：dump（含 filestore）→ 打包 addons/pydeps/conf → 下载 → 校验 → 加密。
 *
 * @param {object}   args
 * @param {object}   args.server      SSH 连接配置
 * @param {object}   args.instance    discover() 产出的实例
 * @param {string}   args.localDir    本机备份根目录
 * @param {string}   [args.passphrase] 加密口令（**必需**；R10 fail-closed）
 * @param {function} [args.onProgress]
 */
export async function runBackup({
  server,
  instance,
  localDir,
  passphrase,
  transferTimeoutMs = 3600000,
  onProgress = () => {},
  /** 额外路径配置（已归一化：{name,path,exclude,maxBytes}）；由 service 侧校验后传入。 */
  extraPaths = [],
  /**
   * 加密单文件配置（已归一化：{path}[]）。
   *
   * 与 extraPaths 分开的两个理由：① extraPaths 的远端脚本只接受目录；
   * ② extraPaths 名额（MAX_EXTRAS=8）用来装整棵业务目录，不该被几个散落文件占掉。
   * 按用户 2026-11-24 裁决：这类文件只进加密主包，绝不进 L2 的未加密包。
   */
  extraFiles = [],
  /**
   * 依赖快照配置（已归一化：{name, venvPath}[]）。
   *
   * v0.3.1，用户 2026-11-24 裁决第 2 项。与 extraFiles 的区别：extraFiles 打的是
   * **已经存在的文件**，这里打的是**现场跑 `pip freeze` 生成的锁文件**。
   * 起因是 `/opt/web_cs` 有 65 个已装包却没有任何依赖声明文件，恢复后服务起不来。
   */
  depsLocks = [],
  /** v0.6.0 可选：发现治理状态与身份（仅追加 MANIFEST 元数据，不改变打包内容）。 */
  discoveryState = null,
  /**
   * v0.7.1：已验证的三通道产物清单（脱敏）。
   * 用于把 sqlite_snapshots / secrets_bundle 登记进 MANIFEST，使换机恢复可校验。
   */
  threeChannelManifest = null,
  /**
   * v0.6.2（P2）：分片重试参数，由 `service.backup` 从配置构造后透传。
   * 未传时沿用 downloadAll 的安全默认 `maxAttempts: 1`（= 不重试，保持 v0.6.1 行为）。
   */
  chunkRetry = undefined,
  /** 远端执行注入点（测试用）；缺省走真实 execRemote。 */
  _execRemote,
  /**
   * 可注入依赖（测试用）：execRemote / statfs / scpDownload / downloadAll / assemble /
   * scpPart / chunkSize / verifyEncryptedPackage / cleanupRm。
   *
   * `scpPart` 与 `chunkSize` 是 v0.6.2 新增的两个接缝，唯一目的仍是「让测试真的跑到
   * 分片链路」：真实 downloadAll 内部固定调用 realScp（spawn scp），而分片阈值写死
   * 100 MiB，端到端跑一次要造 400 MB 临时文件。两者都必须**缺省即生产行为**——
   * 不注入时 chunkSize === DEFAULT_CHUNK_SIZE、scpPart === realScp，逐字节与旧版一致。
   */
  deps = {},
}) {
  // 统一远端执行入口：优先显式注入点，其次 deps.execRemote，最后真实实现。
  const exec = _execRemote ?? deps?.execRemote ?? execRemote;
  // 下载层注入点：小文件走 scpDownload、大文件走 downloadAll+assemble。
  // 存在的意义不是「方便测试」，而是让集成测试能**真的跑到函数末尾的 return**——
  // v0.2.3 的 extrasResult 作用域 bug 就是任何现有测试都跑不到 return 才漏出去的。
  const doScpDownload = deps?.scpDownload ?? scpDownload;
  const doDownloadAll = deps?.downloadAll ?? downloadAll;
  const doAssemble = deps?.assemble ?? assemble;
  // 分片 scp 与分片大小的注入点（测试专用）：缺省值即生产值，行为零变化。
  const doScpPart = deps?.scpPart ?? realScp;
  const chunkSize = deps?.chunkSize ?? DEFAULT_CHUNK_SIZE;
  // 加密包校验注入点（测试专用）：缺省即真实 GCM 校验。
  // 存在的理由：AC-CLEAN-2 的顺序只有在**校验失败**时才可被观测——校验成功时
  // 「先删明文再校验」与「先校验再删明文」的最终磁盘状态完全一样，任何成功路径的
  // 断言都抓不到顺序错误（M3 变异实验已确认：改坏顺序，6 条用例全绿）。
  const doVerifyEncrypted = deps?.verifyEncryptedPackage ?? verifyEncryptedPackage;
  // R10 强制加密（U4 决策：fail-closed）。
  // 门禁必须在任何远程操作之前——否则会先下载数百 MB 才失败，且留下残留文件。
  // 未配置 / 空 / 全空白 / 非字符串口令一律拒绝，绝不降级为明文。
  if (typeof passphrase !== 'string' || passphrase.trim() === '') {
    throw new Error(
      '未配置加密口令，拒绝备份（R10 强制加密）。' +
        '请先在插件设置页填写 passphrase 后重试；本插件不会生成明文备份包。',
    );
  }

  const ts = tsStamp();
  // v0.1.13 §3.5 / §10：重启后重新发起备份时，若磁盘已有可续传任务，
  // 复用其 manifest/分片目录，跳过远端「打包 + 切片」，只补下载缺失片后组装。
  // SHA-256 只保证完整性；manifest 由 Host 生成并存本机（非来源认证）。
  const resumePlan = await findResumableBackup(localDir);
  const workDir = resumePlan?.manifest?.remoteWorkDir ?? `/tmp/odoo-backup-${ts}`;

  let outer = resumePlan?.manifest?.remoteTarPath ?? `/tmp/odoo-backup-${ts}.tar`;
  let outerSize = 0;
  let outerSha = '';
  let chunkManifest = null;
  let manifestMeta = null; // 备份内容元数据（远端 tar 内的 MANIFEST.json），仅新建任务生成
  // 额外路径回执必须在函数作用域持有：extrasResult 声明在 `if (!resumePlan)` 块内，
  // 而返回值在函数末尾，块内 const 到这里已出作用域（v0.2.3 曾因此在下载完 600MB 后
  // 抛 ReferenceError: extrasResult is not defined）。续传路径没有本次打包结果，保持空数组。
  let extrasRecords = [];
  // 加密单文件回执同理必须在函数作用域：续传路径没有本次结果，保持 null。
  let extraFilesRecord = null;
  // 依赖快照回执（v0.3.1）。续传路径没有本次生成结果，保持空数组——
  // 注意这与「本次生成但为空」是两件事，后一种会在 runner 里抛错。
  let depsLocksRecords = [];
  // v0.6.2（AC-CLEAN-8 加固）：任务归属凭证。
  // 新建任务时在远端 workDir 里写下随机 nonce；清理时必须核对得上。
  // 用途是区分「本任务」与「另一个同样合法的备份任务」——只靠路径/大小/SHA
  // 无法区分二者（真实 Linux 验收已实测复现该越界删除）。
  // 续传时凭证必须沿用**磁盘 manifest 里的那个**，不能新生成：新 nonce 必然
  // 与远端已有文件不匹配，清理会被拒（宁可不删，也不能删错）。
  let taskNonce = resumePlan?.manifest?.taskNonce ?? randomBytes(16).toString('hex');

  try {
    if (!resumePlan) {
    // 1) 建宿主机工作目录（dump 产物拷出后的落点）
    onProgress({ phase: 'dumping', percent: 5, message: '正在导出数据库与 filestore' });
    const mk = await exec(server, 'read -r D; mkdir -p "$D"; echo OK', {
      stdin: `${workDir}\n`,
      timeoutMs: 30000,
    });
    if (!mk.stdout.includes('OK')) {
      throw new Error(`无法创建远程工作目录：${(mk.stderr || mk.stdout).slice(-300)}`);
    }

    // 2) dump（容器内执行 → docker cp 拷出到宿主机工作目录）
    const dumpScript = buildDumpScript();
    const dumpRes = await exec(server, dumpScript, {
      stdin: [
        instance.odooContainer,
        instance.dbName,
        instance.dbHost,
        String(instance.dbPort ?? 5432),
        workDir,
      ].join('\n') + '\n',
      timeoutMs: 3600000,
    });

    if (!dumpRes.stdout.includes('===END===')) {
      throw new Error(`dump 脚本未完成：${(dumpRes.stderr || dumpRes.stdout).slice(-500)}`);
    }

    if (dumpRes.stdout.includes('===ERR===')) {
      throw new Error(section(dumpRes.stdout, 'ERR', 'END'));
    }

    const dumpRc = Number(section(dumpRes.stdout, 'RC', 'END')) || 0;
    const dumpSize = Number(section(dumpRes.stdout, 'SIZE', 'SHA')) || 0;
    const dumpSha = section(dumpRes.stdout, 'SHA', 'RC');

    if (dumpRc !== 0) {
      throw new Error(
        `odoo db dump 失败（退出码 ${dumpRc}）：` +
          `${section(dumpRes.stdout, 'DUMP_START', 'SIZE').slice(-400)}`,
      );
    }
    if (dumpSize === 0) {
      throw new Error('dump 产物为 0 字节，备份失败');
    }

    // 3) 打包 addons / pydeps / conf
    onProgress({ phase: 'packing-addons', percent: 25, message: '正在打包 addons 与运行时依赖' });
    const packRes = await exec(server, buildPackScript(), {
      stdin: [
        instance.addonsPath,
        instance.dataPath,
        workDir,
        ts,
        // v0.3.0：把容器名也传下去，让 conf 定位能跟随容器 ODOO_RC（见 buildConfCandidateShell）。
        instance.odooContainer ?? '',
      ].join('\n') + '\n',
      timeoutMs: 3600000,
    });

    if (!packRes.stdout.includes('===END===')) {
      throw new Error(`打包脚本未完成：${(packRes.stderr || packRes.stdout).slice(-500)}`);
    }

    const compressor = section(packRes.stdout, 'COMPRESSOR', 'PACK_ADDONS') || 'gzip';
    const ext = section(packRes.stdout, 'EXT', 'END') || 'gz';
    const addonsStatus = section(packRes.stdout, 'PACK_ADDONS', 'PACK_PYDEPS');
    const pydepsStatus = section(packRes.stdout, 'PACK_PYDEPS', 'CONF');
    const confStatus = section(packRes.stdout, 'CONF', 'EXT');

    // 3b) 额外路径（v0.2.2）：预检 → 空间预算 → 逐条远端打包
    const extrasResult = await packExtras({
      server,
      workDir,
      ts,
      compressor,
      extras: extraPaths,
      dumpBytes: dumpSize,
      exec: exec,
      onProgress,
    });

    // 把块内结果提升到函数作用域，供末尾 return 使用（见 extrasRecords 声明处注释）。
    extrasRecords = extrasResult.extras;

    // 3c) 加密单文件（v0.2.9）：容器 .env / 启动脚本这类「散落的关键配置」。
    // 必须在写 MANIFEST 与打外层 tar **之前**——外层 tar 打的是整个工作目录，
    // 晚一步这个包就不在包里，而 MANIFEST 却会声称有它。
    const extraFilesResult = await packExtraFiles({
      server,
      workDir,
      ts,
      files: extraFiles,
      exec: exec,
      onProgress,
    });
    extraFilesRecord = extraFilesResult.file
      ? {
          present: true,
          file: extraFilesResult.file,
          bytes: extraFilesResult.bytes,
          sha256: extraFilesResult.sha256,
          // 只记元数据，绝不记内容（用户裁决第 5 条）。
          files: extraFilesResult.files,
        }
      : null;

    // 3d) 依赖快照（v0.3.1）：在运行中的 venv 上跑 pip freeze，锁文件落在 workDir。
    // 同样必须在写 MANIFEST 与打外层 tar **之前**——晚一步锁文件就不在包里。
    // 放在 extraFiles 之后：先把「已有的关键文件」收好，再生成「需要现场产出的依据」。
    const depsResult = await packDepsLocks({
      server,
      workDir,
      locks: depsLocks,
      exec: exec,
      onProgress,
    });
    depsLocksRecords = depsResult.locks;

    // 4) 写 MANIFEST
    onProgress({ phase: 'compressing', percent: 40, message: '正在生成清单' });
    manifestMeta = {
      // v0.2.2 增加 extras 字段，提升 manifest 版本；读取方只认自己认识的字段，老包不受影响。
      // v0.7.1：升 2.3，增加三通道登记（sqliteSnapshots / secretsBundle）。
      formatVersion: '2.3',
      createdAt: new Date().toISOString(),
      source: {
        server: server.name ?? server.host,
        odooContainer: instance.odooContainer,
        odooVersion: instance.odooVersion,
        imageId: instance.imageId,
        dbName: instance.dbName,
        dbHost: instance.dbHost,
        addonsPath: instance.addonsPath,
        dataPath: instance.dataPath,
      },
      dump: { file: 'dump.zip', bytes: dumpSize, sha256: dumpSha, includesFilestore: true },
      addons: { present: addonsStatus === 'addons_ok', file: `addons-${ts}.tar.${ext}` },
      pydeps: { present: pydepsStatus === 'pydeps_ok', file: `pydeps-${ts}.tar.${ext}` },
      conf: { present: confStatus === 'conf_ok', file: 'odoo.conf' },
      // v0.2.2：额外路径（知识库 / hermes 等）与数据库同包，随外层 tar 一起下载并加密。
      // 必须在打包外层 tar **之前**落盘，并逐条记进 MANIFEST，否则包内多出内容却无从校验。
      extras: extrasResult.extras,
      // v0.2.9：加密单文件（容器 .env / 启动脚本）。
      // 只记路径、字节、权限、uid/gid、sha256 —— 绝不记文件内容。
      extraFiles: extraFilesRecord,
      // v0.3.1：依赖快照（venv 的 pip freeze）。只记 name / 文件 / 字节 / sha256 /
      // python 版本 / 包数；锁文件本体在加密主包内，不进 L2 明文包。
      depsLocks: depsLocksRecords,
      // v0.7.1：三通道产物登记（脱敏）。敏感配置只登记路径/摘要/权限，绝不记内容；
      // SQLite 快照登记路径/摘要/完整性结果与所在包内成员名。
      sqliteSnapshots: threeChannelManifest?.sqliteSnapshots ?? [],
      secretsBundle: threeChannelManifest?.secretsBundle ?? [],
      compressor,
    };
    if (discoveryState?.state) {
      const discoveryMeta = buildManifestDiscovery({
        state: discoveryState.state,
        serverId: discoveryState.serverId ?? '',
        now: manifestMeta.createdAt,
        preflight: discoveryState.preflight ?? null,
      });
      if (discoveryMeta) {
        manifestMeta.discovery = discoveryMeta;
        manifestMeta.extras = decorateExtrasWithDiscovery(manifestMeta.extras, discoveryState.state);
      }
    }

    const manifestB64 = Buffer.from(JSON.stringify(manifestMeta, null, 2), 'utf8').toString('base64');
    const writeManifest = await exec(
      server,
      'read -r D; read -r B; echo "$B" | base64 -d > "$D/MANIFEST.json"; echo OK',
      { stdin: `${workDir}\n${manifestB64}\n`, timeoutMs: 30000 },
    );
    if (!writeManifest.stdout.includes('OK')) {
      throw new Error('写入 MANIFEST 失败');
    }

    // 5) 外层打包（把工作目录整体打成一个 tar）
    onProgress({ phase: 'compressing', percent: 50, message: '正在打包备份单元' });
    outer = `/tmp/odoo-backup-${ts}.tar`;
    const outerRes = await exec(
      server,
      `read -r W; read -r O; tar -cf "$O" -C "$W" . && chmod 600 "$O" && stat -c %s "$O" && sha256sum "$O" | awk '{print $1}'; echo "===END==="`,
      { stdin: `${workDir}\n${outer}\n`, timeoutMs: 3600000 },
    );
    if (!outerRes.stdout.includes('===END===')) {
      throw new Error(`外层打包失败：${(outerRes.stderr || outerRes.stdout).slice(-400)}`);
    }
    const outerLines = outerRes.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
    outerSize = Number(outerLines.find((l) => /^\d+$/.test(l))) || 0;
    outerSha = outerLines.find((l) => /^[0-9a-f]{64}$/.test(l)) ?? '';
    if (outerSize === 0) throw new Error('备份单元为 0 字节');

    // 5b) 写下任务归属凭证（在**打包之后**，所以它不会进入用户的备份包）。
    // 清理脚本会核对它，用以证明「要删的就是本任务创建的目录」。
    // 续传路径不重写：凭证必须与磁盘 manifest 里那个一致，否则清理会被拒。
    const ownerWrite = await exec(
      server,
      `read -r D; read -r N; printf '%s' "$N" > "$D/${OWNER_FILE}" && chmod 600 "$D/${OWNER_FILE}" && echo OK`,
      { stdin: `${workDir}\n${taskNonce}\n`, timeoutMs: 30000 },
    );
    if (!ownerWrite.stdout.includes('OK')) {
      throw new Error(`写入任务归属凭证失败：${(ownerWrite.stderr || ownerWrite.stdout).slice(-300)}`);
    }
    } // end if (!resumePlan)：远端「建目录→dump→MANIFEST→打包」仅在新建任务时执行

    // 续传时从磁盘 manifest 恢复大小/哈希；新建任务时上面已算好
    if (resumePlan) {
      outerSize = resumePlan.manifest.totalBytes;
      outerSha = resumePlan.manifest.fullSha256;
      outer = resumePlan.manifest.remoteTarPath;
    }

    // 6) 下载：<100 MiB 走原单文件 SCP；≥100 MiB 走分片/断点续传（v0.1.13 §2.2）。
    // 两条路径最终都得到「完整明文 tar」，后续 encryptFile 时机/格式/恢复入口零改动。
    onProgress({ phase: 'transferring', percent: 60, message: '正在下载备份单元' });
    const dateDir = join(
      localDir,
      new Date().toISOString().slice(0, 10).replace(/-/g, ''),
    );
    await mkdir(dateDir, { recursive: true });

    const localTar = join(dateDir, `odoo-backup-${ts}.tar`);

    // v0.2.2 §16：下载前做本地磁盘空间预检（statfs 不可用则跳过，不阻断）。
    // 额外路径把包推到 1.5+ GiB 后，缺预检会在「组装到一半磁盘满」时才炸。
    const spaceCheck = await ensureLocalSpace(dateDir, outerSize, { statfs: deps?.statfs });
    if (!spaceCheck.ok) {
      throw new Error(spaceCheck.message);
    }

    if (shouldChunk(outerSize, chunkSize)) {
      // ---- 大文件：远端切片 → 分片 SCP → 单片校验 → 断点续传 → 组装 → 全量 SHA ----
      const backupId = resumePlan?.backupId ?? createHash('sha256')
        .update(`${server.name ?? server.host}\u0000${outer}\u0000${outerSize}\u0000${outerSha}\u0000${ts}`)
        .digest('hex');
      const taskDir = resumePlan?.taskDir ?? join(dateDir, backupId);
      await mkdir(taskDir, { recursive: true });

      if (!resumePlan) {
      // 6a) 远端切片并取回每片 SHA（stdin 传固定路径，不拼 shell 字符串）
      const splitRes = await exec(server, remoteSplitScript(), {
        stdin: `${outer}\n${chunkSize}\n`, timeoutMs: 3600000,
      });
      if (!splitRes.stdout.includes('===SPLIT_END===')) {
        throw new Error(`远端切片失败：${(splitRes.stderr || splitRes.stdout).slice(-400)}`);
      }
      const partShas = splitRes.stdout.split('\n').map((s) => s.trim())
        .filter((l) => /^[0-9a-f]{64}$/.test(l));
      const plan = planChunks(outerSize, chunkSize);
      if (partShas.length !== plan.length) {
        throw new Error(`分片数不符：远端 ${partShas.length} / 计划 ${plan.length}`);
      }
      chunkManifest = buildManifest({
        backupId, createdAt: new Date().toISOString(),
        serverConfigId: server.name ?? server.host,
        remoteTarPath: outer, remoteWorkDir: workDir,
        fileName: `odoo-backup-${ts}.tar`, totalBytes: outerSize,
        fullSha256: outerSha, chunkSize,
        chunks: plan.map((p, i) => ({ ...p, sha256: partShas[i] })),
      });
      // 任务归属凭证随 manifest 落盘：续传时必须沿用同一个 nonce，
      // 否则远端目录里已有的凭证文件对不上，清理会被安全地拒绝。
      chunkManifest.taskNonce = taskNonce;
      await writeFile(join(taskDir, 'manifest.json'), JSON.stringify(chunkManifest, null, 2));
      } else {
        // 续传：复用磁盘 manifest（结构已由 findResumableBackup 校验），不重新切片
        chunkManifest = resumePlan.manifest;
        onProgress({ phase: 'transferring', percent: 60, message: '检测到未完成任务，续传缺失分片' });
      }
      chunkManifest.__server = server;
      chunkManifest.taskDirResolved = taskDir;

      const dl = await doDownloadAll({
        dir: taskDir,
        manifest: chunkManifest,
        scp: (a) => doScpPart({ ...a, server }),
        resume: true, // 逐片重新 stat+SHA 重验，只下缺失/损坏片（重启续传的关键）
        // v0.1.27：接通 transferTimeoutMs——此前该配置全插件无消费者，
        // 分片 scp 挂死永不超时，任务永久停在 running（2026-11-12 真机事故）。
        timeoutMs: transferTimeoutMs,
        // v0.6.2（P2）：重试参数透传；未配置时 downloadAll 回落到 maxAttempts=1。
        chunkRetry: normalizeChunkRetry(chunkRetry),
        onProgress: (state) => onProgress({
          phase: 'transferring',
          percent: 60 + Math.round((state.percent ?? 0) * 0.2),
          message: `正在下载分片 ${state.chunks.filter((c) => c.status === 'verified').length}/${chunkManifest.chunkCount}`,
          chunks: state.chunks,
          downloadedBytes: state.downloadedBytes,
        }),
      });
      if (!dl.ok) throw new Error(`分片下载未完成：${dl.reason}`);
      const asm = await doAssemble({ dir: taskDir, manifest: chunkManifest, expectedBackupId: backupId });
      if (!asm.ok) throw new Error(`分片组装/全量校验失败，禁止进入恢复：${asm.reason}`);
      await copyFile(asm.path, localTar);
    } else {
      // ---- 小文件：原单文件 SCP（零改动） ----
      await doScpDownload(server, outer, localTar, 7200000, (pct) => {
        // scp 的 0–100% 映射到任务的 transferring 阶段 60–80%，
        // 不覆盖后续 encrypting(85)/cleaning(95)/done(100)。
        onProgress({
          phase: 'transferring',
          percent: 60 + Math.round(pct * 0.2),
          message: `正在下载备份单元 ${pct}%`,
        });
      }, outerSize);
    }

    const st = await stat(localTar);
    if (st.size === 0) throw new Error('下载的备份单元为空');
    if (st.size !== outerSize) {
      throw new Error(
        `下载大小不一致：本地 ${st.size} / 远程 ${outerSize}（传输可能中断）`,
      );
    }

    // 7) 加密（R10 强制；入口门禁已保证 passphrase 有效）
    let finalPath = localTar;
    let encrypted = false;
    let finalFormat = 'plain';

    onProgress({ phase: 'encrypting', percent: 85, message: '正在加密备份单元' });
    const encPath = `${localTar}.enc`;
    await encryptFile(localTar, encPath, passphrase);

    if (!(await isEncrypted(encPath))) {
      throw new Error('加密产物格式校验失败');
    }
    finalFormat = await detectFormat(encPath);

    // v0.6.2（P1，AC-CLEAN-2）：删除明文不可撤销，所以**先证明加密包真的可解密**，
    // 再动任何删除。只看魔数不够——魔数对而内容被截断/损坏同样能通过，那时删掉
    // 明文就等于毁掉唯一可恢复的数据。verifyEncryptedPackage 跑完整 GCM 认证，
    // 且不落任何明文（明文只在内存缓冲区里流过）。
    const verify = await doVerifyEncrypted(encPath, passphrase);
    if (!verify.ok) {
      throw new Error(`最终加密包校验失败，保留全部明文不清删：${verify.reason}`);
    }

    // 删除明文，避免明文残留
    await rm(localTar, { force: true });
    finalPath = encPath;
    encrypted = true;

    // 8) 清理远程（§13：download→校验→组装→全量 SHA→encryptFile→最终验证 全通过后）
    onProgress({ phase: 'cleaning', percent: 95, message: '清理远程临时文件' });
    // v0.6.2（P1，AC-CLEAN-8）：远端清理改为**先验证归属、后删除**。
    // 旧实现 `rm -rf "$W"; rm -f "$O" "$O".part*` 直接照 manifest 里的路径删除，
    // 不核对 tar 大小与分片 SHA，也不防符号链接 —— 一旦 manifest 被污染或路径
    // 被替换，就会删掉不属于本任务的文件。新脚本任一项验证不过即中止且不删任何文件。
    let remoteCleanup = null;
    if (chunkManifest?.taskDirResolved) {
      remoteCleanup = await cleanupRemoteTaskFiles({
        server,
        workDir,
        tarPath: outer,
        chunkCount: chunkManifest.chunkCount,
        chunkShas: chunkManifest.chunks.map((c) => c.sha256),
        expectedBytes: outerSize,
        // tar 的 SHA-256 是「这份 tar 就是本任务那份」的**唯一**证据：大小相同
        // 的无关用户文件不是本任务产物（真实 Linux 验收已实测复现该越界删除）。
        tarSha256: chunkManifest.fullSha256,
        // 任务归属凭证：区分「本任务」与「另一个同样合法的备份任务」。
        nonce: taskNonce,
        exec,
      });
    } else {
      // 小文件路径：无分片 manifest，但 workDir/outer 同样来自磁盘 manifest
      // （findResumableBackup），必须走**同等的归属校验**后再删。
      // 旧实现 `rm -rf "$W"; rm -f "$O" "$O".part*` 既不校验归属、又用通配（AC-CLEAN-8）。
      remoteCleanup = await cleanupRemoteSingleFile({
        server,
        workDir,
        tarPath: outer,
        expectedBytes: outerSize,
        // 小文件路径同样需要 tar 的 SHA-256：manifest 的 fullSha256 就是它。
        tarSha256: outerSha,
        nonce: taskNonce,
        exec,
      });
    }
    if (!remoteCleanup.ok) {
      // 远端清理失败不改变备份已成功的事实（加密包已在本地落盘并验证），
      // 但必须显式暴露，不能静默（AC-CLEAN-3 同理适用于远端）。
      onProgress({
        phase: 'cleaning', percent: 96,
        message: `远程清理未完成（已保留文件）：${remoteCleanup.reason}`,
      });
    }

    const finalSt = await stat(finalPath);

    // v0.1.13：分片任务成功后写完成标记，避免下次备份把已完成目录误当续传目标。
    // 仅在最终 .tar.enc 验证通过之后写入（§13 六项条件）。
    if (chunkManifest?.taskDirResolved) {
      await writeFile(join(chunkManifest.taskDirResolved, 'completed.json'), JSON.stringify({
        completed: true, backupId: chunkManifest.backupId, localPath: finalPath,
        finishedAt: new Date().toISOString(),
      })).catch(() => {});
    }

    // 9) v0.6.2（P1）：本地明文清理。此时 encryptFile / isEncrypted / detectFormat /
    // verifyEncryptedPackage 全部已通过（AC-CLEAN-2），completed.json 也已写好，
    // 因此清理不会破坏续传所需的最小证据。
    // 清理失败**不**把 ok 判为 false（加密包本身是成功的），但必须显式写进返回值。
    let cleanup = null;
    if (chunkManifest?.taskDirResolved) {
      cleanup = await cleanupTaskPlaintext({
        dir: chunkManifest.taskDirResolved,
        manifest: chunkManifest,
        ...(deps?.cleanupRm ? { rm: deps.cleanupRm } : {}),
      });
      if (cleanup.status !== 'done') {
        onProgress({
          phase: 'cleaning', percent: 99,
          message: `本地明文清理未完全成功（${cleanup.failed.length} 项保留）：${cleanup.lastError ?? '未知原因'}`,
        });
      }
    }

    onProgress({ phase: 'done', percent: 100, message: '备份完成' });

    return {
      ok: true,
      localPath: finalPath,
      bytes: finalSt.size,
      sha256Remote: outerSha,
      encrypted,
      format: finalFormat,
      manifest: manifestMeta,
      // v0.6.2（P1）：明文清理回执（status/attempts/lastError + 明细），供工具与 UI 透出。
      cleanup,
      // v0.6.2（P1）：远端清理回执（含验证结果与中止原因），失败时 ok=false 但不影响备份结果。
      remoteCleanup,
      // v0.2.2：额外路径（知识库 / hermes）的打包回执，供 Agent 工具与 UI 透出。
      // 用函数作用域的 extrasRecords（而非块内 extrasResult），续传路径为空数组。
      extras: extrasRecords,
      // v0.2.9：加密单文件的打包回执；续传路径为 null（没有本次收集结果）。
      extraFiles: extraFilesRecord,
      // v0.3.1：依赖快照回执；续传路径为空数组（同上）。
      depsLocks: depsLocksRecords,
    };
  } catch (err) {
    // v0.1.13 §13（最小调整，记录原因）：失败/异常/重启时**保留远端 tar 与分片**
    // 供断点续传，不再提前删除；仅清理工作目录中的中间产物目录（不影响续传数据）。
    // 旧行为在 catch 里删 "$O" 会毁掉未下载完的分片来源，与数据安全约束冲突。
    try {
      await exec(server, 'read -r W; rm -rf "$W"/tmp 2>/dev/null; echo OK', {
        stdin: `${workDir}\n`,
        timeoutMs: 60000,
      });
    } catch {
      /* 清理失败不掩盖原始错误 */
    }
    onProgress({ phase: 'failed', percent: 100, message: `备份失败：${err.message}` });
    throw err;
  }
}
