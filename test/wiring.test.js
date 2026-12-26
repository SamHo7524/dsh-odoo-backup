/**
 * v0.6.2 — 接线（wiring）静态断言（规格 AC-CLEAN-2 / AC-RETRY-6）。
 *
 * 为什么用源码静态断言而不是集成测试：这两条 AC 本质是**顺序与透传**约束
 * （「清理必须发生在加密校验通过之后」「配置必须真的传到 downloadAll」），
 * 集成测试要么需要真实 SSH/大文件（CI 跑不了），要么断言不出顺序。
 * 静态断言是这里唯一能真正锁死约束的手段，但它必须**基于结构而非脆弱字符串**：
 * 所以先定位起点索引，再断言相对位置，而不是匹配整行文本。
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFile(join(ROOT, p), 'utf8');

const idxOf = (src, needle, label = needle) => {
  const i = src.indexOf(needle);
  assert.notEqual(i, -1, `源码中找不到：${label}`);
  return i;
};

/**
 * 去掉行注释与块注释后再做「源码里是否出现 X」的断言。
 *
 * 这不是洁癖：v0.6.2 的注释里**故意**引用了旧实现（`rm -f "$O" "$O".part*`）
 * 和缺陷写法（`[0-9a-f]{6}`）作为来龙去脉说明。直接用 indexOf 会命中注释，
 * 把「已修好的代码 + 解释性注释」误判成「代码里还有旧实现」。
 */
const stripComments = (src) => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/[^\n]*/g, '$1');

test('AC-CLEAN-2 本地清理调用点必须晚于 encryptFile 且晚于 verifyEncryptedPackage 的判定', async () => {
  const src = await read('lib/backup.js');
  const encrypt = idxOf(src, 'await encryptFile(localTar, encPath, passphrase)');
  // 校验经测试接缝调用（deps.verifyEncryptedPackage ?? verifyEncryptedPackage）。
  // 接缝的**缺省值必须是真实实现**，否则「可注入」就变成了「可绕过」——
  // 这正是下一行断言在守的东西。
  const verify = idxOf(src, 'await doVerifyEncrypted(encPath, passphrase)');
  const verifyGate = idxOf(src, 'if (!verify.ok)');
  const cleanup = idxOf(src, 'await cleanupTaskPlaintext({');

  assert.ok(
    src.includes('const doVerifyEncrypted = deps?.verifyEncryptedPackage ?? verifyEncryptedPackage'),
    '校验接缝的缺省值必须是真实 verifyEncryptedPackage（不得默认跳过校验）',
  );
  assert.ok(encrypt < verify, 'verify 必须在 encrypt 之后');
  assert.ok(verify < verifyGate, '校验结果必须就地判定');
  assert.ok(verifyGate < cleanup, '清理必须晚于「加密包可用」的判定');
  assert.ok(
    src.includes('保留全部明文不清删'),
    '校验失败时必须明确说明保留明文（否则删除语义会被误读）',
  );
});

test('AC-CLEAN-2 verify 失败分支必须在删除明文之前抛错（否则会先删后校验）', async () => {
  const src = await read('lib/backup.js');
  const verifyGate = idxOf(src, 'if (!verify.ok)');
  const rmPlain = idxOf(src, 'await rm(localTar, { force: true });');
  assert.ok(verifyGate < rmPlain, '明文删除必须排在 verify 门禁之后');
  // 门禁块内必须是 throw，不能只是 onProgress 后继续
  const gateBlock = src.slice(verifyGate, rmPlain);
  assert.match(gateBlock, /throw new Error/, 'verify 失败必须中止流程，不得继续删除');
});

test('AC-CLEAN-2 远端清理必须使用带归属校验的实现，不得回退到通配删除', async () => {
  const src = await read('lib/backup.js');
  const code = stripComments(src); // 注释里引用了旧实现，只看真实代码
  assert.ok(code.includes('await cleanupRemoteTaskFiles({'), '主路径必须走 cleanupRemoteTaskFiles');

  const cleanupCall = idxOf(code, 'await cleanupRemoteTaskFiles({');
  const wildcard = code.indexOf('rm -f "$O" "$O".part*');
  if (wildcard !== -1) {
    // 小文件分支仍可保留（无 manifest 时没有 SHA 可校验），但必须位于 else 分支内，
    // 且不得出现在分片清理路径上。
    const elseBranch = code.indexOf('} else {', cleanupCall);
    assert.ok(elseBranch !== -1, '应存在小文件 else 分支');
    assert.ok(wildcard > elseBranch, '通配删除必须位于小文件 else 分支内，不得用于分片路径');
  }
});

test('AC-RETRY-6 chunkRetry 必须从 runBackup 透传到 downloadAll', async () => {
  const src = await read('lib/backup.js');
  assert.match(src, /chunkRetry\s*=\s*undefined/, 'runBackup 参数必须接受 chunkRetry');

  // 实际调用点是「注入点变量」doDownloadAll（测试可替换），不是裸 downloadAll。
  // chunkRetry 是作为**内联实参**传进去的，所以断言「出现在该调用的实参块内」，
  // 而不是「出现在调用之前」——后者是把内联实参误解成前置语句。
  const dl = idxOf(src, 'await doDownloadAll(');
  const closeParen = src.indexOf('\n      });', dl);
  assert.notEqual(closeParen, -1, '未能定位 doDownloadAll 调用的结束');
  const callBlock = src.slice(dl, closeParen);
  assert.match(callBlock, /chunkRetry:\s*normalizeChunkRetry\(chunkRetry\)/,
    'doDownloadAll 调用必须以归一化后的 chunkRetry 作为实参');
});

test('AC-RETRY-6 配置字段在 index.js schema 中存在且默认值保持兼容（maxAttempts=1）', async () => {
  const src = await read('index.js');
  for (const key of ['chunkRetryMaxAttempts', 'chunkRetryBaseDelayMs', 'chunkRetryMaxDelayMs']) {
    assert.ok(src.includes(key), `schema 缺少配置字段：${key}`);
  }
  // 本项目 schema 用 zod 的 .default(n) 写法（不是 { default: n }）
  const at = idxOf(src, 'chunkRetryMaxAttempts');
  const seg = src.slice(at, at + 900);
  assert.match(seg, /\.default\(1\)/, 'chunkRetryMaxAttempts 默认必须为 1（兼容 v0.6.1）');
  // 延迟类默认必须为 0（不引入任何等待）
  const delaySeg = seg.slice(idxOf(seg, 'chunkRetryBaseDelayMs'));
  assert.match(delaySeg, /\.default\(0\)/, '退避默认必须为 0');
  assert.match(delaySeg.slice(idxOf(delaySeg, 'chunkRetryMaxDelayMs')), /\.default\(0\)/, '上限默认必须为 0');
});

test('AC-RETRY-6 service.js 把配置映射进 chunkRetry', async () => {
  const src = await read('lib/service.js');
  assert.match(src, /chunkRetry:/, 'service 必须传 chunkRetry');
  for (const key of ['chunkRetryMaxAttempts', 'chunkRetryBaseDelayMs', 'chunkRetryMaxDelayMs']) {
    assert.ok(src.includes(key), `service 未读取配置：${key}`);
  }
});

test('AC-CLEAN-2 crypto.js 的 verify 实现不写任何文件（不得出现写流/写文件调用）', async () => {
  const src = await read('lib/crypto.js');
  // 截取 verifyEncryptedPackage 函数体
  const start = idxOf(src, 'export async function verifyEncryptedPackage');
  const body = src.slice(start);
  assert.equal(body.includes('createWriteStream'), false, 'verify 不得创建写流（明文不能落盘）');
  assert.equal(/writeFile\s*\(/.test(body), false, 'verify 不得调用 writeFile');
  assert.ok(body.includes('plaintextBytes'), 'verify 必须统计明文字节数（证明真的解开了）');
});

test('AC-CLEAN-8 backup-cleanup.js 的 TMP_RE 与 chunk-transfer 的生成器同源（不重复定义位数）', async () => {
  const cleanup = await read('lib/backup-cleanup.js');
  const transfer = await read('lib/chunk-transfer.js');
  const cleanupCode = stripComments(cleanup); // 注释里写有缺陷正则作为反面教材
  assert.match(cleanupCode, /TMP_NAME_RE/, 'cleanup 必须 import 生产规则');

  // 精确针对「分片 tmp 名规则」：不得出现 partNNN.<hex> 形态的硬编码，
  // 也不能放宽成 partNNN.<字符类> 之类的自家变体。
  // 注意 `[0-9a-f]{64}` 是 SHA-256 十六进制校验（另一件事），不在此列 ——
  // 用 part 前缀锚定，避免把合法的 SHA 校验误判成重复定义。
  assert.equal(
    /part\d{3}[^\n]{0,40}\[0-9a-f\]\{\d+/.test(cleanupCode)
      || /\/\^part\(\\d\{3\}\)[^\n]*\[0-9a-f\]/.test(cleanupCode),
    false,
    'cleanup 不得自己硬编码分片 tmp 的十六进制位数（v0.6.2 初版缺陷正是如此）',
  );

  const transferCode = stripComments(transfer);
  assert.match(transferCode, /TMP_RANDOM_BYTES/, '生成器必须有显式字节数常量');
  assert.match(transferCode, /TMP_RANDOM_BYTES\s*\*\s*2/, '正则位数必须由字节数派生');
});

test('AC-CLEAN-8 远端清理脚本包含「先验证后删除」的结构（验证块在删除块之前）', async () => {
  const src = await read('lib/backup-cleanup.js');
  const start = idxOf(src, 'function buildRemoteCleanupScript');
  const body = src.slice(start, start + 6000);
  const verifyPart = body.indexOf('sha256sum');
  const deletePart = body.indexOf('rm -f');
  assert.ok(verifyPart !== -1, '脚本必须逐片校验 SHA');
  assert.ok(deletePart !== -1, '脚本最终要删除');
  assert.ok(verifyPart < deletePart, '校验必须排在删除之前，否则校验形同虚设');
  assert.ok(body.includes('set -e'), '脚本必须 fail-fast，避免校验失败后继续删');
  assert.ok(body.includes('CLEANUP_OK'), '成功必须有明确标记，避免把静默中止当成功');
});
