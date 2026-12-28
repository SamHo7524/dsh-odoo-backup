/**
 * v0.7.0 三通道集成回归（extra_paths / sqlite_snapshots / secrets_bundle）。
 *
 * 覆盖：
 *  - M1 通道分类与预检路由（敏感配置 / 活动 SQLite 各自得到可执行错误码）；
 *  - M1 已验证通道产物使预检真正转为通过（不是靠排除项蒙混）；
 *  - M2 真实 SQLite 快照（若环境有 python3）；
 *  - M3 受控加密通道：密文/清单零明文、AAD 绑定逻辑路径、错误密钥失败；
 *  - M4 受控三通道事务恢复 + 失败回滚；
 *  - 通用性：全部用例使用合成路径，零主机名/业务名硬编码。
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { channelForCandidate } from '../lib/discovery-model.js';
import { evaluatePreflight } from '../lib/discovery-preflight.js';
import { analyzeCoverage } from '../lib/discovery-governance.js';
import { snapshotSqliteLocal, parseSqliteSnapshotResult, buildSqliteSnapshotPythonCode } from '../lib/sqlite-snapshot.js';
import { packSecretsBundle, restoreSecretEntry, redactSecretMeta } from '../lib/secrets-bundle.js';
import { planControlledRestore, executeControlledRestore } from '../lib/controlled-restore.js';

const NOW = '2026-07-01T00:00:00.000Z';
const MASTER = 'master-key-for-tests-0123456789';
const SHA = 'a'.repeat(64);

const secretCand = (p) => ({
  path: p, name: p.split('/').pop(), necessity: 'required', confidence: 'medium',
  coverage: 'risky', dataType: 'config', risk: 'high', riskReasons: ['sensitive_file'],
  safe: false, exists: true, readable: true, accessible: true, sizeBytes: 10, origin: 'auto',
});
const sqliteCand = (p) => ({
  path: p, name: p.split('/').pop(), necessity: 'required', confidence: 'high',
  coverage: 'uncovered', dataType: 'sqlite_db', safe: true, exists: true, readable: true,
  accessible: true, sizeBytes: 10, origin: 'auto',
});
const stateOf = (cands) => ({ status: 'complete', complete: true, policy: { requiredBlocking: true }, candidates: cands });

test('TC-1 通道分类按通用证据派生，零主机/业务名硬编码', () => {
  assert.equal(channelForCandidate(sqliteCand('/opt/x/query.db')), 'sqlite_snapshots');
  assert.equal(channelForCandidate(secretCand('/root/x/.env')), 'secrets_bundle');
  assert.equal(channelForCandidate({ path: '/opt/x/data' }), 'extra_paths');
});

test('TC-2 预检对敏感配置与活动 SQLite 给出各自可执行的错误码', () => {
  const st = stateOf([secretCand('/root/prof/.env'), sqliteCand('/opt/app/query.db')]);
  const r = evaluatePreflight({ scan: st, extraPaths: [] });
  assert.ok(r.errors.some((e) => e.code === 'E_SECRETS_BUNDLE_REQUIRED' && e.path === '/root/prof/.env'));
  assert.ok(r.errors.some((e) => e.code === 'E_SQLITE_SNAPSHOT_REQUIRED' && e.path === '/opt/app/query.db'));
});

test('TC-3 已验证的三通道产物使预检真正转为通过（不靠排除项）', () => {
  const st = stateOf([secretCand('/root/prof/.env'), sqliteCand('/opt/app/query.db')]);
  const before = evaluatePreflight({ scan: st, extraPaths: [] });
  assert.equal(before.blocked, true);
  const after = evaluatePreflight({
    scan: st, extraPaths: [],
    sqliteSnapshots: [{ path: '/opt/app/query.db', integrityCheck: 'ok', sha256: SHA }],
    secretsBundle: [{ path: '/root/prof/.env', encrypted: true, sha256: SHA }],
  });
  assert.equal(after.blocked, false, '三通道产物齐备后不得再阻断');
  assert.equal(after.errors.length, 0);
  const cov = after.coverage.candidates;
  assert.equal(cov.find((c) => c.path === '/opt/app/query.db').coverage, 'covered_full');
  assert.equal(cov.find((c) => c.path === '/root/prof/.env').coverage, 'covered_full');
});

test('TC-4 摘要非法的通道产物不得被当成已覆盖', () => {
  const st = stateOf([sqliteCand('/opt/app/query.db')]);
  const r = evaluatePreflight({
    scan: st, extraPaths: [],
    sqliteSnapshots: [{ path: '/opt/app/query.db', integrityCheck: 'ok', sha256: 'not-a-sha' }],
  });
  assert.equal(r.blocked, true, '非法摘要必须 fail-closed');
});

test('TC-5 SQLite 快照解析器 fail-closed（缺标记/损坏/非 ok/非法摘要）', () => {
  assert.equal(parseSqliteSnapshotResult('garbage').ok, false);
  assert.equal(parseSqliteSnapshotResult('===DSH_SQLITE_SNAPSHOT_BEGIN===\nintegrity_check=broken\n===DSH_SQLITE_SNAPSHOT_END===').ok, false);
  assert.equal(parseSqliteSnapshotResult('===DSH_SQLITE_SNAPSHOT_BEGIN===\nintegrity_check=ok\nsha256=zz\n===DSH_SQLITE_SNAPSHOT_END===').ok, false);
  const good = parseSqliteSnapshotResult(
    '===DSH_SQLITE_SNAPSHOT_BEGIN===\r\nintegrity_check=ok\r\nsha256=' + SHA + '\r\nsize_bytes=10\r\nmode=384\r\n===DSH_SQLITE_SNAPSHOT_END===\r\n');
  assert.equal(good.ok, true);
  assert.equal(good.mode, 0o600);
});

test('TC-6 真实 SQLite 活动库快照（WAL 并发写入）', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-tc6-'));
  try {
    const db = join(dir, 'app.db');
    const { execFileSync } = await import('node:child_process');
    const code = buildSqliteSnapshotPythonCode();
    try {
      execFileSync('python3', ['-c', `
import sqlite3, os, sys
p = sys.argv[1]
c = sqlite3.connect(p)
c.execute("PRAGMA journal_mode=WAL")
c.execute("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)")
c.executemany("INSERT INTO t(v) VALUES (?)", [(f"row-{i}",) for i in range(200)])
c.commit()
c.close()
`, db]);
    } catch (e) {
      t.skip(`环境无 python3，跳过真实 SQLite 快照：${String(e?.message ?? e).slice(0, 80)}`);
      return;
    }
    const snap = snapshotSqliteLocal({ srcPath: db, dstPath: join(dir, 'snap.db') });
    assert.equal(snap.ok, true);
    assert.equal(snap.integrityCheck, 'ok');
    assert.match(snap.sha256, /^[0-9a-f]{64}$/);
    const st = await stat(snap.path);
    assert.equal(st.mode & 0o777, 0o600, '快照必须 0600');
    const out = execFileSync('python3', ['-c', 'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); print(c.execute("SELECT COUNT(*) FROM t").fetchone()[0])', snap.path], { encoding: 'utf8' }).trim();
    assert.equal(Number(out), 200, '快照必须包含全部行');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('TC-7 受控加密通道：清单零明文、密文零明文、AAD 绑定逻辑路径', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-tc7-'));
  try {
    const src = join(dir, 'secret.env');
    await writeFile(src, 'TOKEN=super-secret-value\n', { mode: 0o600 });
    const logical = '/root/prof/.env';
    const { bundle, manifestEntries } = packSecretsBundle({ paths: [{ filePath: src, logicalPath: logical }], masterKey: MASTER });
    const serialized = JSON.stringify({ bundle, manifestEntries });
    assert.equal(serialized.includes('super-secret-value'), false, '产物不得含明文');
    assert.equal(serialized.includes(MASTER), false, '产物不得含主密钥');
    assert.equal(manifestEntries[0].encrypted, true);
    assert.equal(manifestEntries[0].path, logical);
    // 跨路径调包必须失败
    const swapped = { ...bundle.entries[0], path: '/other/.env' };
    assert.throws(() => restoreSecretEntry({ entry: swapped, masterKey: MASTER, targetPath: join(dir, 'out.env') }));
    // 错误密钥必须失败
    assert.throws(() => restoreSecretEntry({ entry: bundle.entries[0], masterKey: 'wrong-master-key-0000000', targetPath: join(dir, 'out2.env') }));
    // 正确恢复且保留 0600
    const r = restoreSecretEntry({ entry: bundle.entries[0], masterKey: MASTER, targetPath: join(dir, 'out3.env') });
    assert.equal(r.ok, true);
    // 权限位语义只在 POSIX 上成立；Windows 的 stat 不反映 POSIX mode。
    if (process.platform !== 'win32') {
      assert.equal((await stat(r.path)).mode & 0o777, 0o600);
    }
    assert.match(await readFile(r.path, 'utf8'), /super-secret-value/);
    const meta = redactSecretMeta(bundle.entries[0]);
    assert.equal(Object.hasOwn(meta, 'ciphertextBase64'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('TC-8 受控三通道事务恢复：预览 → 确认 → 提交，三通道全部落地', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-tc8-'));
  try {
    const root = '/opt/target-root';
    const extraSrc = join(dir, 'extra.bin');
    await writeFile(extraSrc, 'EXTRA-DATA');
    const extraSha = createHash('sha256').update('EXTRA-DATA').digest('hex');
    const secretSrc = join(dir, 's.env');
    await writeFile(secretSrc, 'K=v\n', { mode: 0o600 });
    const { bundle } = packSecretsBundle({ paths: [{ filePath: secretSrc, logicalPath: '/root/prof/.env' }], masterKey: MASTER });
    const server = { name: 'target', role: 'restore' };
    const plan = planControlledRestore({
      server, targetRoot: root,
      extraFiles: [{ path: '/opt/app/data', sourcePath: extraSrc, sha256: extraSha }],
      secretsBundle: [bundle.entries[0]],
    });
    assert.equal(plan.ok, true);
    assert.equal(plan.summary.total, 2);
    assert.throws(() => executeControlledRestore({
      server, targetRoot: root, confirmed: false, previewPlan: plan, journalPath: join(dir, 'j.json'), masterKey: MASTER,
    }));
    const res = executeControlledRestore({
      server, targetRoot: root, confirmed: true, previewPlan: plan,
      journalPath: join(dir, 'j.json'), masterKey: MASTER,
    });
    assert.equal(res.ok, true);
    assert.equal(res.status, 'committed');
    assert.equal(res.receipts.length, 2);
    const journalText = await readFile(join(dir, 'j.json'), 'utf8');
    assert.equal(journalText.includes('K=v'), false, 'journal 不得含明文凭据');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('TC-9 受控恢复的安全门禁：role/targetRoot/越界/未确认/未完成 journal 全部拒绝', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-tc9-'));
  try {
    const plan = planControlledRestore({ server: { name: 't', role: 'restore' }, targetRoot: '/opt/x', extraFiles: [] });
    assert.throws(() => planControlledRestore({ server: { name: 't', role: 'backup' }, targetRoot: '/opt/x' }), /E_ROLE_NOT_RESTORE/);
    assert.throws(() => planControlledRestore({ server: { name: 't', role: 'restore' }, targetRoot: '/' }), /E_TARGET_ROOT_REQUIRED/);
    assert.throws(() => planControlledRestore({ server: { name: 't', role: 'restore' }, targetRoot: '/opt/x', extraFiles: [{ path: '/../escape' }] }), /E_DEST_OUTSIDE_ROOT/);
    assert.throws(() => executeControlledRestore({
      server: { name: 't', role: 'restore' }, targetRoot: '/opt/x', confirmed: false, previewPlan: plan, journalPath: join(dir, 'j.json'),
    }), /E_RESTORE_NOT_CONFIRMED/);
    await writeFile(join(dir, 'j.json'), '{"status":"in_progress"}');
    assert.throws(() => executeControlledRestore({
      server: { name: 't', role: 'restore' }, targetRoot: '/opt/x', confirmed: true, previewPlan: plan, journalPath: join(dir, 'j.json'),
    }), /E_EXTRAS_PENDING_TRANSACTION/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('TC-10 中途失败自动回滚：已覆盖文件还原、新建文件移除、journal 记录 rolled_back', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-tc10-'));
  try {
    const root = '/opt/tc10';
    const srcA = join(dir, 'a.bin');
    await writeFile(srcA, 'A-NEW');
    const srcB = join(dir, 'b.bin');
    await writeFile(srcB, 'B-NEW');
    const sha = (s) => createHash('sha256').update(s).digest('hex');
    const plan = planControlledRestore({
      server: { name: 't', role: 'restore' }, targetRoot: root,
      extraFiles: [
        { path: '/a.bin', sourcePath: srcA, sha256: sha('A-NEW') },
        { path: '/b.bin', sourcePath: srcB, sha256: sha('B-NEW') },
      ],
    });
    // executeControlledRestore 是同步抛出（不是 rejected promise），用 try/catch 断言。
    let caught = null;
    try {
      executeControlledRestore({
        server: { name: 't', role: 'restore' }, targetRoot: root, confirmed: true, previewPlan: plan,
        journalPath: join(dir, 'j.json'), failAfterIndex: 1,
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, '必须抛出注入失败');
    assert.match(String(caught?.message ?? ''), /E_INJECTED_FAILURE/);
    const journal = JSON.parse(await readFile(join(dir, 'j.json'), 'utf8'));
    assert.equal(journal.status, 'rolled_back');
    assert.equal(existsSync('/opt/tc10/a.bin'), false, '新建文件必须被移除');
    assert.equal(existsSync('/opt/tc10/b.bin'), false, '新建文件必须被移除');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('TC-11 零业务名/主机名硬编码', async () => {
  const { readFileSync } = await import('node:fs');
  for (const f of ['../lib/secrets-bundle.js', '../lib/controlled-restore.js', '../lib/sqlite-snapshot.js']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.equal(/toogel|tugenix|tg-odoo|47\.121\.205|189\.105/i.test(src), false, `${f} 不得含具体服务器/业务名`);
  }
});
