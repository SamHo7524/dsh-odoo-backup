#!/usr/bin/env node
/**
 * v0.6.1 Linux 专项验收执行器。
 *
 * 仅在本机 Linux 临时目录、真实 POSIX 进程/特殊文件/内核错误上运行；不读取
 * Odoo 配置、不连接 SSH、不部署插件、不写生产路径。要求故障场景全部实际通过，
 * 跳过、待办、失败或缺少指定场景都判为未通过。
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { release } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const LINUX_TEST_FILES = Object.freeze([
  'test/v060-extras-restore.test.js',
  'test/v061-extras-safety.test.js',
  'test/linux-v061-extras-safety.test.mjs',
]);
export const REQUIRED_LINUX_CASES = Object.freeze([
  'prepare copy failure preserves original and removes only owned partial incoming',
  'install rename failure compensates current item using protected original',
  'rollback never deletes a foreign destination that appeared after install intent was journaled',
  'rollback remove failure reports manual intervention and retains original backup',
  'journal failure after protecting original retains backup and unfinished evidence',
  'EXDEV protecting rename is refused without copy-delete fallback',
  'SIGKILL leaves recognizable unresolved journal and blocks a fresh restore',
  'digestTree rejects actual special files instead of silently recording them',
  'actual kernel EXDEV on protected target rename leaves original intact',
  'digestTree rejects an actual UNIX domain socket as a special file',
]);

/** Parse top-level Node TAP output; keep directives separate from the test name. */
export function parseTapReport(tap) {
  const summary = {};
  const results = [];
  for (const line of String(tap ?? '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const count = /^# (tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) (\d+(?:\.\d+)?)$/.exec(line);
    if (count) { summary[count[1]] = Number(count[2]); continue; }
    const item = /^(not ok|ok) (\d+) - (.*)$/.exec(line);
    if (!item) continue;
    let name = item[3];
    let directive = null;
    const marker = / # (SKIP|TODO)(?: .*)?$/i.exec(name);
    if (marker) { directive = marker[1].toUpperCase(); name = name.slice(0, marker.index); }
    results.push({ ok: item[1] === 'ok', number: Number(item[2]), name, directive });
  }
  return { summary, results };
}

/** Zero failures/skips alone is insufficient: every required fault scenario must pass by name. */
export function evaluateLinuxTap(tap) {
  const { summary, results } = parseTapReport(tap);
  const errors = [];
  for (const key of ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo']) {
    if (!Number.isInteger(summary[key]) || summary[key] < 0) errors.push(`TAP summary missing or invalid: ${key}`);
  }
  if (!(summary.tests > 0)) errors.push('No tests were executed');
  if (summary.fail !== 0) errors.push(`Unexpected test failures: ${summary.fail ?? 'missing'}`);
  if (summary.cancelled !== 0) errors.push(`Unexpected cancelled tests: ${summary.cancelled ?? 'missing'}`);
  if (summary.skipped !== 0) errors.push(`Linux verification forbids skips: ${summary.skipped ?? 'missing'}`);
  if (summary.todo !== 0) errors.push(`Linux verification forbids TODO tests: ${summary.todo ?? 'missing'}`);
  if (Number.isInteger(summary.tests) && results.length !== summary.tests) {
    errors.push(`TAP result count ${results.length} != summary ${summary.tests}`);
  }
  const passed = results.filter((result) => result.ok && !result.directive);
  if (Number.isInteger(summary.pass) && passed.length !== summary.pass) {
    errors.push(`TAP passed count ${passed.length} != summary ${summary.pass}`);
  }
  const notOk = results.filter((result) => !result.ok);
  if (notOk.length) errors.push(`TAP contains ${notOk.length} not-ok result(s)`);
  const directives = results.filter((result) => result.directive);
  if (directives.length) {
    errors.push(`TAP contains directed results: ${directives.map((result) => `${result.name} [${result.directive}]`).join('; ')}`);
  }
  const passedNames = new Set(passed.map((result) => result.name));
  const missing = REQUIRED_LINUX_CASES.filter((name) => !passedNames.has(name));
  if (missing.length) errors.push(`Required Linux scenarios did not pass: ${missing.join(' | ')}`);
  return { ok: errors.length === 0, errors, summary, missing, notOk: notOk.map((result) => result.name) };
}

function parseCli(argv) {
  const options = { proofDir: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--proof-dir') {
      if (!argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error('--proof-dir requires a path');
      options.proofDir = resolve(process.cwd(), argv[++i]);
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function usage() {
  return [
    'Usage: node scripts/verify-linux.mjs [--proof-dir <directory>]',
    '',
    'Runs the v0.6.1 extras fault-injection suite on Linux and requires:',
    '  - real POSIX SIGKILL, mkfifo and UNIX domain socket coverage;',
    '  - real kernel EXDEV across filesystems;',
    '  - injected target/rollback failures;',
    '  - zero failed, skipped, cancelled or TODO tests;',
    '  - every REQUIRED_LINUX_CASES entry passed.',
    '',
    'Exit codes: 0 verified, 1 verification failed/unavailable, 2 usage error.',
  ].join('\n');
}

async function main() {
  let options;
  try { options = parseCli(process.argv.slice(2)); } catch (error) {
    console.error(error.message);
    console.error(usage());
    return 2;
  }
  if (options.help) { console.log(usage()); return 0; }
  if (process.platform !== 'linux') {
    console.error(`Linux verification requires process.platform === 'linux'; this host reports ${process.platform}.`);
    console.error('Use a Linux runner (the repository workflow is .github/workflows/v061-linux-safety.yml); Windows runs are not Linux evidence.');
    return 1;
  }
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  if (!(nodeMajor >= 22)) {
    console.error(`Linux verification requires Node.js >=22; this process reports ${process.version}.`);
    return 1;
  }
  if (!existsSync('/dev/shm')) {
    console.error('/dev/shm is required to obtain a real kernel EXDEV against the temporary-directory filesystem.');
    return 1;
  }
  const fifoProbe = spawnSync('mkfifo', ['--version'], { encoding: 'utf8' });
  if (fifoProbe.status !== 0) {
    console.error(`mkfifo is required for real POSIX special-file coverage: ${fifoProbe.error?.message ?? fifoProbe.stderr}`);
    return 1;
  }

  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const child = spawnSync(process.execPath, [
    '--test', '--test-reporter=tap', '--test-concurrency=1', ...LINUX_TEST_FILES,
  ], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout: 180_000,
    killSignal: 'SIGKILL',
    env: { ...process.env, TZ: process.env.TZ ?? 'UTC' },
  });
  const stdout = typeof child.stdout === 'string' ? child.stdout : '';
  const stderr = typeof child.stderr === 'string' ? child.stderr : '';
  const evaluation = evaluateLinuxTap(stdout);
  const checks = {
    spawnedWithoutError: !child.error,
    exitCodeZero: child.status === 0,
    tapAccepted: evaluation.ok,
  };
  const ok = Object.values(checks).every(Boolean);
  const proof = {
    schemaVersion: 1,
    kind: 'v061-linux-extras-safety-verification',
    ok,
    platform: process.platform,
    kernel: release(),
    arch: process.arch,
    node: process.version,
    uid: typeof process.getuid === 'function' ? process.getuid() : null,
    startedAt,
    durationMs: Date.now() - startedMs,
    command: [process.execPath, '--test', '--test-reporter=tap', '--test-concurrency=1', ...LINUX_TEST_FILES],
    testFiles: [...LINUX_TEST_FILES],
    requiredCases: [...REQUIRED_LINUX_CASES],
    checks,
    exitCode: child.status,
    signal: child.signal,
    error: child.error ? { code: child.error.code ?? null, message: child.error.message } : null,
    tap: evaluation.summary,
    missingRequiredCases: evaluation.missing,
    notOk: evaluation.notOk,
    errors: evaluation.errors,
  };
  if (options.proofDir) {
    await mkdir(options.proofDir, { recursive: true });
    await writeFile(resolve(options.proofDir, 'v061-linux.tap'), stdout, 'utf8');
    await writeFile(resolve(options.proofDir, 'v061-linux.stderr.log'), stderr, 'utf8');
    await writeFile(resolve(options.proofDir, 'v061-linux-proof.json'), `${JSON.stringify(proof, null, 2)}\n`, 'utf8');
  }
  console.log(`Linux: ${release()} (${process.arch}); Node ${process.version}; tests ${evaluation.summary.tests ?? '?'}; pass ${evaluation.summary.pass ?? '?'}; fail ${evaluation.summary.fail ?? '?'}; skipped ${evaluation.summary.skipped ?? '?'}; required ${REQUIRED_LINUX_CASES.length}`);
  if (options.proofDir) console.log(`Proof: ${options.proofDir}`);
  if (!ok) {
    for (const error of evaluation.errors) console.error(`- ${error}`);
    if (child.error) console.error(`- Runner error: ${child.error.message}`);
    if (child.status !== null) console.error(`- Test process exit code: ${child.status}`);
    if (stderr.trim()) console.error(`--- stderr ---\n${stderr.slice(-4000)}`);
    if (!evaluation.ok) console.error(`--- TAP tail ---\n${stdout.slice(-6000)}`);
    return 1;
  }
  console.log('PASS: Linux dynamic verification completed with zero skips and all required fault scenarios passed.');
  return 0;
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
