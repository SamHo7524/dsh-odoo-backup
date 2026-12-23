import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import {
  planExtrasRestoreTargets, digestTree, restoreExtrasTransaction, validateRestoreDestination,
} from '../lib/extras-restore.js';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const SID = '11111111-1111-4111-8111-111111111111';
const EVIDENCE = { machineId: 'machine-a', systemUuid: 'uuid-a', hostKeyFingerprint: 'SHA256:fixture-a', hostname: 'host-a' };
const verifiedIdentity = {
  sourceServerId: SID, targetServerId: SID,
  sourceIdentity: { serverId: SID, binding: EVIDENCE },
  targetIdentity: { serverId: SID, evidence: EVIDENCE },
};

function manifestEntry(over = {}) {
  return {
    name: 'app', path: '/opt/app', file: 'app-1.tar.gz', bytes: 10, sha256: 'a'.repeat(64),
    files: [{ path: 'a.txt', bytes: 5, sha256: sha('hello') }],
    ...over,
  };
}

test('V06-EXT-1 目标规划：同服务器恢复原路径；跨服务器默认拒绝；显式映射需双授权；防穿越', () => {
  const manifest = { extras: [manifestEntry()] };
  const same = planExtrasRestoreTargets({ manifest, sourceServerId: 'sid', targetServerId: 'sid', targetRoot: '/restore' });
  assert.equal(same.ok, true);
  assert.equal(same.targets[0].path, resolve('/restore', 'opt', 'app'));

  const cross = planExtrasRestoreTargets({ manifest, sourceServerId: 'a', targetServerId: 'b', targetRoot: '/restore' });
  assert.equal(cross.ok, false);
  assert.equal(cross.errors[0].code, 'E_CROSS_SERVER_RESTORE');

  const unmapped = planExtrasRestoreTargets({
    manifest, sourceServerId: 'a', targetServerId: 'b', targetRoot: '/restore',
    targets: { '/opt/app': '/srv/app' }, mappingApproved: true, allowCrossServer: true,
  });
  assert.equal(unmapped.ok, true);
  assert.equal(unmapped.targets[0].path, resolve('/restore', 'srv', 'app'));

  const noApprove = planExtrasRestoreTargets({
    manifest, sourceServerId: 'a', targetServerId: 'b', targetRoot: '/restore',
    targets: { '/opt/app': '/srv/app' }, allowCrossServer: true,
  });
  assert.equal(noApprove.ok, false);
  assert.equal(noApprove.errors[0].code, 'E_MAPPING_NOT_APPROVED');

  const unverified = planExtrasRestoreTargets({ manifest, targetRoot: '/restore' });
  assert.equal(unverified.ok, false);
  assert.equal(unverified.errors[0].code, 'E_IDENTITY_UNVERIFIED');

  assert.equal(validateRestoreDestination('/restore/../etc/passwd', { root: '/restore' }).ok, false);
  assert.equal(validateRestoreDestination('/etc/passwd', { root: '/restore' }).ok, true);
  assert.equal(validateRestoreDestination('relative', { root: null }).ok, false);
  const traversal = planExtrasRestoreTargets({
    manifest: { extras: [manifestEntry({ path: '/opt/app', file: '../evil.tar' })] },
    sourceServerId: 's', targetServerId: 's', targetRoot: '/restore',
  });
  assert.equal(traversal.ok, false);
  assert.equal(traversal.errors[0].code, 'E_MANIFEST_INVALID');
});

test('V06-EXT-2 digestTree 拒绝符号链接；verify 由 restore 预检执行', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ext-digest-'));
  try {
    await writeFile(join(dir, 'a.txt'), 'hello');
    const d = await digestTree(dir);
    assert.equal(d.treeSha256.length, 64);
    assert.equal(d.files[0].sha256, sha('hello'));
    await import('node:fs/promises').then((m) => m.symlink(join(dir, 'a.txt'), join(dir, 'link')));
    await assert.rejects(() => digestTree(dir), /E_SYMLINK_REJECTED/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('V06-EXT-3 confirm/身份/文件校验预检失败不写目标', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ext-pre-'));
  try {
    const manifest = { extras: [manifestEntry()] };
    const prep = { ok: true, manifest, tarPath: 'fake.tar', tempDir: null };
    const refused = await restoreExtrasTransaction({ confirm: false, manifest, tarPath: 'fake.tar', deps: { preparePackage: async () => prep } });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'E_CONFIRM_REQUIRED');

    const cross = await restoreExtrasTransaction({
      confirm: true, manifest, tarPath: 'fake.tar', sourceServerId: 'a', targetServerId: 'b', targetRoot: root,
      deps: { preparePackage: async () => prep },
    });
    assert.equal(cross.ok, false);
    assert.equal(cross.code, 'E_CROSS_SERVER_RESTORE');

    const bad = await restoreExtrasTransaction({
      confirm: true, manifest, tarPath: 'fake.tar', targetRoot: root, ...verifiedIdentity,
      deps: {
        preparePackage: async () => prep,
        extractExtra: async (tar, entry, stage) => { const c = join(stage, 'content'); await mkdir(c, { recursive: true }); await writeFile(join(c, 'a.txt'), 'tampered'); return { ok: true, contentDir: c }; },
      },
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.state, 'preflight_failed');
    assert.equal(bad.code, 'E_FILE_SHA_MISMATCH');
    await assert.rejects(() => lstat(join(root, 'opt', 'app')));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('V06-EXT-4 事务提交：校验文件 SHA-256、写目标、写事务日志', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ext-commit-'));
  const journal = join(root, 'journal');
  try {
    const manifest = { extras: [manifestEntry()] };
    const prep = { ok: true, manifest, tarPath: 'fake.tar', tempDir: null };
    const res = await restoreExtrasTransaction({
      confirm: true, manifest, tarPath: 'fake.tar', targetRoot: root, ...verifiedIdentity,
      journalDir: journal,
      deps: {
        preparePackage: async () => prep,
        extractExtra: async (tar, entry, stage) => { const c = join(stage, 'content'); await mkdir(c, { recursive: true }); await writeFile(join(c, 'a.txt'), 'hello'); return { ok: true, contentDir: c }; },
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.state, 'committed');
    assert.equal(await readFile(join(root, 'opt', 'app', 'a.txt'), 'utf8'), 'hello');
    assert.equal(res.steps[0].state, 'verified');
    const j = JSON.parse(await readFile(join(journal, `${res.transactionId}.json`), 'utf8'));
    assert.equal(j.state, 'committed');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('V06-EXT-5 目标已存在默认拒绝不覆盖；overwrite 后第二个目标失败则逆序回滚并恢复原内容', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ext-rollback-'));
  try {
    await mkdir(join(root, 'opt', 'app'), { recursive: true });
    await writeFile(join(root, 'opt', 'app', 'a.txt'), 'original');
    const manifest = { extras: [manifestEntry()] };
    const prep = { ok: true, manifest, tarPath: 'fake.tar', tempDir: null };
    const extract = async (tar, entry, stage) => {
      const c = join(stage, 'content'); await mkdir(c, { recursive: true });
      await writeFile(join(c, 'a.txt'), entry.name === 'app' ? 'hello' : 'world');
      return { ok: true, contentDir: c };
    };
    const deny = await restoreExtrasTransaction({
      confirm: true, manifest, tarPath: 'fake.tar', targetRoot: root, ...verifiedIdentity,
      deps: { preparePackage: async () => prep, extractExtra: extract },
    });
    assert.equal(deny.ok, false);
    assert.equal(deny.code, 'E_TARGET_EXISTS');
    assert.equal(await readFile(join(root, 'opt', 'app', 'a.txt'), 'utf8'), 'original');

    // 第二目标父级是文件 → 应用时失败
    await writeFile(join(root, 'blocker'), 'not-a-dir');
    const two = { extras: [
      manifestEntry(),
      manifestEntry({ name: 'second', path: '/blocker/sub', file: 'second-1.tar.gz', files: [{ path: 'b.txt', bytes: 5, sha256: sha('world') }] }),
    ] };
    const res = await restoreExtrasTransaction({
      confirm: true, manifest: two, tarPath: 'fake.tar', targetRoot: root, ...verifiedIdentity,
      overwrite: true,
      deps: {
        preparePackage: async () => ({ ok: true, manifest: two, tarPath: 'fake.tar', tempDir: null }),
        extractExtra: async (tar, entry, stage) => {
          const c = join(stage, 'content'); await mkdir(c, { recursive: true });
          if (entry.name === 'app') await writeFile(join(c, 'a.txt'), 'hello');
          else await writeFile(join(c, 'b.txt'), 'world');
          return { ok: true, contentDir: c };
        },
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.state, 'rolled_back');
    assert.equal(await readFile(join(root, 'opt', 'app', 'a.txt'), 'utf8'), 'original');
  } finally { await rm(root, { recursive: true, force: true }); }
});
