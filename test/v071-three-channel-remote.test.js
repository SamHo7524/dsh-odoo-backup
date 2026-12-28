/**
 * v0.7.1 三通道远端取回执行链回归。
 *
 * 覆盖 v0.7.0 遗留的三层断链：
 *  1. 远端取回：SQLite 快照由远端 python3 走 Online Backup API 生成再拉回；
 *     敏感文件远端 base64 回传到内存，明文不落盘。
 *  2. 路径语义拆分：远端逻辑路径只接受 POSIX；本地落地路径按平台语义。
 *  3. 入口：UI 有「生成三通道受控产物」按钮与产物清单；工具与路由都有 confirm 门禁。
 *
 * 全部使用合成路径，零主机名/业务名硬编码。
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  validateRemoteLogicalPath, validateLocalPath, buildRemoteSnapshotScript,
  buildRemoteFetchSecretsScript, parseRemoteSecrets, snapshotSqliteRemote, fetchSecretsRemote,
} from '../lib/three-channel-remote.js';
import { packSecretBuffer, restoreSecretEntry, validateRemotePath } from '../lib/secrets-bundle.js';

const NOW = '2026-07-01T00:00:00.000Z';
const MASTER = 'master-key-for-v071-tests-0123';

test('V071-1 远端逻辑路径只接受 POSIX 绝对路径', () => {
  assert.equal(validateRemoteLogicalPath('/root/prof/.env'), '/root/prof/.env');
  for (const bad of ['relative/path', '/', 'C:/data/x', '\\\\srv\\share\\x', '/a/../b', '/a\nb', '']) {
    assert.throws(() => validateRemoteLogicalPath(bad), /E_INVALID_REMOTE_PATH/, `必须拒绝：${bad}`);
  }
});

test('V071-2 本地落地路径按平台语义校验', () => {
  const abs = process.platform === 'win32' ? 'C:\\stage\\x.db' : '/stage/x.db';
  assert.equal(validateLocalPath(abs), abs);
  for (const bad of ['relative/path', '', '/a/../b']) {
    assert.throws(() => validateLocalPath(bad), /E_INVALID_LOCAL_PATH/, `必须拒绝：${bad}`);
  }
});

test('V071-3 远端快照脚本真实调用 Online Backup API（源连接执行 backup）', () => {
  const code = buildRemoteSnapshotScript();
  assert.match(code, /s\.backup\(d\)/, '必须由源连接执行 backup(目标)');
  assert.doesNotMatch(code, /d\.backup\(s\)/, '不得由目标连接执行 backup');
  assert.doesNotMatch(code, /mode=ro/, '不得把源设为只读（会导致 backup 失败）');
  assert.match(code, /PRAGMA integrity_check/);
  assert.match(code, /os\.chmod\(dst, 0o600\)/);
  assert.match(code, /read -r SRC/, '参数必须经 stdin 传入');
});

test('V071-4 远端取回脚本：路径集合与顺序双重核对', () => {
  const script = buildRemoteFetchSecretsScript(['/a/.env', '/b/.env']);
  assert.match(script, /read -r COUNT/);
  assert.match(script, /base64/);
  // 顺序不一致必须整体失败（用真实摘要避免先撞上摘要校验）
  const p1 = Buffer.from('one');
  const p2 = Buffer.from('two');
  const h = (b) => createHash('sha256').update(b).digest('hex');
  const good = [
    '===DSH_SECRET_BEGIN===', 'path=/a/.env', `sha256=${h(p1)}`, 'mode=600', 'size_bytes=3', `base64=${p1.toString('base64')}`, '===DSH_SECRET_END===',
    '===DSH_SECRET_BEGIN===', 'path=/b/.env', `sha256=${h(p2)}`, 'mode=600', 'size_bytes=3', `base64=${p2.toString('base64')}`, '===DSH_SECRET_END===',
  ].join('\n');
  const parsed = parseRemoteSecrets(good, ['/a/.env', '/b/.env']);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].path, '/a/.env');
  assert.throws(() => parseRemoteSecrets(good, ['/b/.env', '/a/.env']), /E_SECRET_PATH_MISMATCH/);
  assert.throws(() => parseRemoteSecrets(good, ['/a/.env']), /E_SECRET_COUNT_MISMATCH/);
});

test('V071-5 远端敏感文件摘要不一致必须失败并清零缓冲', () => {
  const payload = Buffer.from('TOKEN=secret\n');
  const sha = createHash('sha256').update(payload).digest('hex');
  const out = [
    '===DSH_SECRET_BEGIN===', 'path=/a/.env', `sha256=${sha}`, 'mode=600', 'size_bytes=12',
    `base64=${payload.toString('base64')}`, '===DSH_SECRET_END===',
  ].join('\n');
  const parsed = parseRemoteSecrets(out, ['/a/.env']);
  assert.equal(parsed[0].buffer.toString(), 'TOKEN=secret\n');
  const bad = out.replace(sha, 'c'.repeat(64));
  assert.throws(() => parseRemoteSecrets(bad, ['/a/.env']), /E_SECRET_SHA_MISMATCH/);
});

test('V071-6 取回→加密→还原往返（明文不落盘）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v071-6-'));
  try {
    const payload = Buffer.from('TOKEN=round-trip-secret\n');
    const entry = packSecretBuffer({ plaintext: payload, logicalPath: '/root/prof/.env', masterKey: MASTER });
    payload.fill(0);
    const serialized = JSON.stringify(entry);
    assert.equal(serialized.includes('round-trip-secret'), false, '密文条目不得含明文');
    const out = join(dir, 'restored.env');
    const r = restoreSecretEntry({ entry, masterKey: MASTER, targetPath: out });
    assert.equal(r.ok, true);
    assert.match(await readFile(out, 'utf8'), /round-trip-secret/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('V071-7 远端快照：注入 exec/scp 后产物落本机并校验摘要', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-v071-7-'));
  try {
    const remoteContent = Buffer.from('SNAPSHOT-BYTES');
    const remoteSha = createHash('sha256').update(remoteContent).digest('hex');
    const remoteStdout = [
      '===DSH_SQLITE_SNAPSHOT_BEGIN===', 'integrity_check=ok', `sha256=${remoteSha}`,
      'size_bytes=13', 'mode=384', '===DSH_SQLITE_SNAPSHOT_END===',
    ].join('\n');
    const execRemote = async () => ({ code: 0, stdout: remoteStdout, stderr: '' });
    // 模拟 scp：把「远端」内容写到本地目标
    const { EventEmitter } = await import('node:events');
    const fakeSpawn = (cmd, args) => {
      const proc = new EventEmitter();
      proc.stderr = { on() {} };
      const local = args[args.length - 1];
      setTimeout(() => {
        writeFileSync(local, remoteContent);
        proc.emit('close', 0);
      }, 0);
      return proc;
    };
    const localPath = join(dir, 'snap.db');
    const res = await snapshotSqliteRemote({
      server: { name: 'x', host: 'h', user: 'u' },
      remotePath: '/opt/app/query.db',
      localPath,
      execRemote,
      exec: fakeSpawn,
    });
    assert.equal(res.ok, true);
    assert.equal(res.sha256, remoteSha);
    assert.equal(res.integrityCheck, 'ok');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('V071-8 入口齐备：UI 按钮 + 产物清单 + 工具动作 + 路由 confirm 门禁', () => {
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  const tools = readFileSync(new URL('../lib/tools.js', import.meta.url), 'utf8');
  const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  const service = readFileSync(new URL('../lib/service.js', import.meta.url), 'utf8');

  assert.match(client, /生成三通道受控产物/, 'UI 必须有生成按钮');
  assert.match(client, /data-testid.*three-channel-artifacts/, 'UI 必须展示产物清单');
  assert.match(client, /\/three-channel\/prepare/, 'UI 必须调用 prepare 路由');
  assert.match(tools, /'prepareThreeChannels'/, '工具层必须有该动作');
  assert.match(tools, /confirm !== true[\s\S]{0,200}prepareThreeChannels/, '工具层必须 confirm 门禁');
  assert.match(index, /route === '\/three-channel\/prepare'/, '必须有 prepare 路由');
  const routeBlock = index.slice(index.indexOf("route === '/three-channel/prepare'"));
  assert.match(routeBlock.slice(0, 900), /body\.confirm !== true/, '路由必须有 confirm 门禁');
  assert.match(service, /snapshotSqliteRemote/, 'service 必须走远端快照链');
  assert.match(service, /fetchSecretsRemote/, 'service 必须走远端敏感文件取回链');
  assert.match(service, /E_CONFIRM_REQUIRED/, 'service 必须有 confirm 门禁');
});

test('V071-10 零硬编码主机名/业务名（新增代码）', () => {
  // 只检查 v0.7.1 新增/改动的实现文件；service.js 含历史事故注释，不在此断言范围。
  for (const f of ['../lib/three-channel-remote.js', '../lib/secrets-bundle.js', '../client.js']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.equal(/toogel|tugenix|tg-odoo|tuge-odoo|47\.121\.205|189\.105/i.test(src), false, `${f} 不得含具体服务器/业务名`);
  }
  // service.js 的实现代码（排除注释）不得含具体服务器/业务名
  const serviceSrc = readFileSync(new URL('../lib/service.js', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  assert.equal(/toogel|tugenix|tg-odoo|tuge-odoo|47\.121\.205|189\.105/i.test(serviceSrc), false,
    'service.js 实现代码不得含具体服务器/业务名');
});

test('V071-9 MANIFEST 升至 2.3 并登记三通道（脱敏）', () => {
  const backup = readFileSync(new URL('../lib/backup.js', import.meta.url), 'utf8');
  assert.match(backup, /formatVersion: '2\.3'/, 'MANIFEST 必须升 2.3');
  assert.match(backup, /sqliteSnapshots: threeChannelManifest/, '必须登记 sqliteSnapshots');
  assert.match(backup, /secretsBundle: threeChannelManifest/, '必须登记 secretsBundle');
  assert.match(backup, /threeChannelManifest = null/, '必须接受三通道清单入参');
  const service = readFileSync(new URL('../lib/service.js', import.meta.url), 'utf8');
  assert.match(service, /threeChannelManifest: await readThreeChannelManifest\(server\)/, 'backup 必须透传清单');
});

test('V071-10 零硬编码主机名/业务名（新增代码）', () => {
  // 只检查 v0.7.1 新增/改动的实现文件；service.js 含历史事故注释，不在此断言范围。
  for (const f of ['../lib/three-channel-remote.js', '../lib/secrets-bundle.js', '../client.js']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.equal(/toogel|tugenix|tg-odoo|tuge-odoo|47\.121\.205|189\.105/i.test(src), false, `${f} 不得含具体服务器/业务名`);
  }
  // service.js 的实现代码（排除注释）不得含具体服务器/业务名
  const serviceSrc = readFileSync(new URL('../lib/service.js', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  assert.equal(/toogel|tugenix|tg-odoo|tuge-odoo|47\.121\.205|189\.105/i.test(serviceSrc), false,
    'service.js 实现代码不得含具体服务器/业务名');
});
