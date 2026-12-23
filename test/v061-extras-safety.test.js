import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { fork, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import * as restore from '../lib/extras-restore.js';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const missing = async (path) => assert.rejects(lstat(path), { code: 'ENOENT' });
const SID = '33333333-3333-4333-8333-333333333333';
const EVIDENCE = { machineId: 'machine-safety', systemUuid: 'uuid-safety', hostKeyFingerprint: 'SHA256:safety', hostname: 'safety.internal' };
const IDENTITY = {
  sourceServerId: SID, targetServerId: SID,
  sourceIdentity: { serverId: SID, binding: EVIDENCE },
  targetIdentity: { serverId: SID, evidence: EVIDENCE },
};

// Construct real tar bytes, independently of the reader under test.
function header(name, body = Buffer.alloc(0), type = '0', extra = {}) {
  body = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  const octal = (n, off, len) => h.write(n.toString(8).padStart(len - 1, '0') + '\0', off, len, 'ascii');
  octal(0o644, 100, 8); octal(0, 108, 8); octal(0, 116, 8);
  octal(extra.size ?? body.length, 124, 12); octal(0, 136, 12);
  h.fill(32, 148, 156); h.write(type, 156, 1, 'ascii');
  if (extra.link) h.write(extra.link, 157, 100, 'utf8');
  h.write('ustar\0', 257, 6, 'ascii'); h.write('00', 263, 2, 'ascii');
  const sum = h.reduce((n, b) => n + b, 0);
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return Buffer.concat([h, body, Buffer.alloc((512 - body.length % 512) % 512)]);
}
const tar = (...entries) => Buffer.concat([...entries, Buffer.alloc(1024)]);
function pax(key, value) {
  const payload = `${key}=${value}\n`;
  let length = Buffer.byteLength(payload) + 2;
  while (length !== Buffer.byteLength(`${length} ${payload}`)) length = Buffer.byteLength(`${length} ${payload}`);
  return Buffer.from(`${length} ${payload}`);
}

async function fixture(t, { original = true } = {}) {
  const base = await mkdtemp(join(tmpdir(), 'extras-v061-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'root'); const journalDir = join(base, 'journal');
  const target = join(root, 'app');
  await mkdir(root);
  if (original) { await mkdir(target); await writeFile(join(target, 'original.txt'), 'original'); }
  const manifest = { extras: [{ name: 'app', path: '/app', file: 'app.tar.gz' }] };
  const deps = { extractExtra: async (_tar, _entry, stage) => {
    const contentDir = join(stage, 'content'); await mkdir(contentDir);
    await writeFile(join(contentDir, 'new.txt'), 'new data');
    return { ok: true, contentDir };
  } };
  return { base, root, target, journalDir, deps,
    options: { manifest, tarPath: 'injected-local-fixture.tar', targetRoot: root, journalDir,
      ...IDENTITY, confirm: true, overwrite: true, deps } };
}

async function realPackage(f, inner, extras = {}) {
  const archive = gzipSync(inner);
  const manifest = { extras: [{ name: 'app', path: '/app', file: 'app.tar.gz', bytes: archive.length, sha256: sha(archive), ...extras }] };
  const path = join(f.base, 'package.tar');
  await writeFile(path, tar(header('./', '', '5'), header('./MANIFEST.json', JSON.stringify(manifest)), header('./app.tar.gz', archive)));
  return { ...f.options, packagePath: path, manifest: null, tarPath: null, deps: {} };
}

test('prepare copy failure preserves original and removes only owned partial incoming', async (t) => {
  const f = await fixture(t);
  const result = await restore.restoreExtrasTransaction({ ...f.options, deps: { ...f.deps, cp: async (src, dst, opts) => {
    if (dst.endsWith('.tmp')) {
      await mkdir(dst, { recursive: true }); await writeFile(join(dst, 'partial.txt'), 'partial');
      return cp(join(f.base, 'source-does-not-exist'), dst, opts);
    }
    return cp(src, dst, opts);
  } } });
  assert.equal(result.ok, false);
  assert.equal(await readFile(join(f.target, 'original.txt'), 'utf8'), 'original');
  assert.ok(!(await readdir(f.root)).some((name) => name.endsWith('.tmp')));
});

test('install rename failure compensates current item using protected original', async (t) => {
  const f = await fixture(t);
  const result = await restore.restoreExtrasTransaction({ ...f.options, deps: { ...f.deps, rename: async (src, dst) => {
    if (dst === f.target && src.endsWith('.tmp')) return rename(join(f.base, 'missing-install'), dst);
    return rename(src, dst);
  } } });
  assert.equal(result.ok, false);
  assert.equal(result.state, 'rolled_back');
  assert.equal(await readFile(join(f.target, 'original.txt'), 'utf8'), 'original');
  assert.equal(JSON.parse(await readFile(result.journalPath, 'utf8')).state, 'rolled_back');
});

test('rollback never deletes a foreign destination that appeared after install intent was journaled', async (t) => {
  for (const original of [false, true]) {
    const f = await fixture(t, { original });
    const result = await restore.restoreExtrasTransaction({ ...f.options, deps: { ...f.deps,
      rename: async (src, dst) => {
        if (dst === f.target && src.endsWith('.tmp')) {
          await mkdir(dst, { recursive: true });
          await writeFile(join(dst, 'foreign.txt'), 'unrelated data');
          throw Object.assign(new Error('injected collision after emptiness check'), { code: 'EEXIST' });
        }
        return rename(src, dst);
      } } });
    assert.equal(result.ok, false);
    assert.equal(result.state, 'manual_intervention_required', `original=${original}`);
    assert.equal(await readFile(join(f.target, 'foreign.txt'), 'utf8'), 'unrelated data');
    if (original) {
      const backup = join(dirname(f.target), `.dsh-extras-${result.transactionId}-0.bak`);
      assert.equal(await readFile(join(backup, 'original.txt'), 'utf8'), 'original');
      assert.ok(result.retainedPaths.includes(backup));
    }
  }
});

test('executor refuses unconfirmed target host-key rotation before staging or writes', async (t) => {
  for (const targetIdentity of [
    { ...IDENTITY.targetIdentity, hostKeyRotated: true },
    { ...IDENTITY.targetIdentity, status: 'host_key_rotated' },
  ]) {
    const f = await fixture(t);
    const result = await restore.restoreExtrasTransaction({ ...f.options, targetIdentity });
    assert.equal(result.ok, false);
    assert.equal(result.state, 'refused');
    assert.equal(result.code, 'E_IDENTITY_CONFLICT');
    assert.match(result.message, /host_key_rotated_requires_trust_confirmation/);
    assert.equal(await readFile(join(f.target, 'original.txt'), 'utf8'), 'original');
    await missing(f.journalDir);
  }
});

test('write-ahead journal exists before each target rename and committed backup remains', async (t) => {
  const f = await fixture(t); const id = 'wal-before-rename'; let boundaries = 0;
  const result = await restore.restoreExtrasTransaction({ ...f.options, transactionId: id, deps: { ...f.deps, rename: async (src, dst) => {
    if (src === f.target || dst === f.target) {
      const record = JSON.parse(await readFile(join(f.journalDir, `${id}.json`), 'utf8'));
      assert.equal(record.steps.length, 1);
      assert.ok(['protecting', 'installing'].includes(record.steps[0].state));
      boundaries += 1;
    }
    return rename(src, dst);
  } } });
  assert.equal(result.ok, true);
  assert.equal(boundaries, 2);
  assert.equal(await readFile(join(result.steps[0].backupPath, 'original.txt'), 'utf8'), 'original');
});

test('rollback remove failure reports manual intervention and retains original backup', async (t) => {
  const f = await fixture(t);
  const result = await restore.restoreExtrasTransaction({ ...f.options, deps: { ...f.deps,
    rename: async (src, dst) => {
      await rename(src, dst);
      if (dst === f.target && src.endsWith('.tmp')) await writeFile(join(dst, 'new.txt'), 'corrupted');
    },
    rm: async (path, opts) => {
      if (path === f.target) throw Object.assign(new Error('real target held for rollback test'), { code: 'EPERM' });
      return rm(path, opts);
    },
  } });
  assert.equal(result.state, 'manual_intervention_required');
  assert.equal(await readFile(join(result.steps[0].backupPath, 'original.txt'), 'utf8'), 'original');
  assert.equal(JSON.parse(await readFile(result.journalPath, 'utf8')).state, 'manual_intervention_required');
});

test('journal failure after protecting original retains backup and unfinished evidence', async (t) => {
  const f = await fixture(t); let protectedOriginal = false;
  const result = await restore.restoreExtrasTransaction({ ...f.options, deps: { ...f.deps,
    rename: async (src, dst) => { await rename(src, dst); if (src === f.target) protectedOriginal = true; },
    writeFile: async (path, content, opts) => {
      if (protectedOriginal && path.includes('.json')) {
        return writeFile(join(f.base, 'missing-parent', 'journal'), content, opts);
      }
      return writeFile(path, content, opts);
    },
  } });
  assert.equal(result.state, 'manual_intervention_required');
  assert.equal(await readFile(join(result.steps[0].backupPath, 'original.txt'), 'utf8'), 'original');
  const inspection = await restore.inspectExtrasTransactions({ journalDir: f.journalDir });
  assert.equal(inspection.ok, false); assert.ok(inspection.incomplete.length > 0);
});

test('copy digest mismatch without MANIFEST file hashes cannot commit', async (t) => {
  const f = await fixture(t);
  const result = await restore.restoreExtrasTransaction({ ...f.options, deps: { ...f.deps, cp: async (src, dst, opts) => {
    await cp(src, dst, opts);
    if (dst.endsWith('.tmp')) await writeFile(join(dst, 'new.txt'), 'copy damaged');
  } } });
  assert.equal(result.ok, false);
  assert.equal(await readFile(join(f.target, 'original.txt'), 'utf8'), 'original');
});

test('EXDEV protecting rename is refused without copy-delete fallback', async (t) => {
  const f = await fixture(t);
  const result = await restore.restoreExtrasTransaction({ ...f.options, deps: { ...f.deps, rename: async (src, dst) => {
    if (src === f.target) throw Object.assign(new Error('different device'), { code: 'EXDEV' });
    return rename(src, dst);
  } } });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'EXDEV');
  assert.equal(await readFile(join(f.target, 'original.txt'), 'utf8'), 'original');
});

test('same committed transaction is read-only and changed input cannot reuse id', async (t) => {
  const f = await fixture(t); const transactionId = 'idempotent-one';
  const first = await restore.restoreExtrasTransaction({ ...f.options, transactionId });
  assert.equal(first.ok, true);
  const before = await readFile(first.journalPath, 'utf8');
  const again = await restore.restoreExtrasTransaction({ ...f.options, transactionId, deps: { ...f.deps, cp: async () => assert.fail('must not recopy committed transaction') } });
  assert.equal(again.idempotent, true);
  assert.equal(await readFile(first.journalPath, 'utf8'), before);
  const changed = await restore.restoreExtrasTransaction({ ...f.options, transactionId, overwrite: false });
  assert.equal(changed.ok, false); assert.equal(changed.code, 'E_TRANSACTION_CONFLICT');
});

test('exclusive reservation blocks concurrent transaction before filesystem changes', async (t) => {
  const f = await fixture(t); let release;
  const barrier = new Promise((resolveBarrier) => { release = resolveBarrier; });
  let entered; const ready = new Promise((resolveReady) => { entered = resolveReady; });
  const running = restore.restoreExtrasTransaction({ ...f.options, transactionId: 'concurrent-first', deps: { ...f.deps,
    extractExtra: async (...args) => { entered(); await barrier; return f.deps.extractExtra(...args); },
  } });
  await ready;
  try {
    const second = await restore.restoreExtrasTransaction({ ...f.options, transactionId: 'concurrent-second' });
    assert.equal(second.ok, false);
    assert.equal(await readFile(join(f.target, 'original.txt'), 'utf8'), 'original');
  } finally { release(); await running; }
});

test('malformed journals and illegal transaction IDs fail closed', async (t) => {
  const f = await fixture(t);
  const badId = await restore.restoreExtrasTransaction({ ...f.options, transactionId: '../escape' });
  assert.equal(badId.ok, false);
  await mkdir(f.journalDir, { recursive: true }); await writeFile(join(f.journalDir, 'broken.json'), '{');
  const result = await restore.restoreExtrasTransaction(f.options);
  assert.equal(result.ok, false);
  assert.equal(await readFile(join(f.target, 'original.txt'), 'utf8'), 'original');
});

test('SIGKILL leaves recognizable unresolved journal and blocks a fresh restore', { timeout: 20000 }, async (t) => {
  const f = await fixture(t);
  const child = fork(fileURLToPath(new URL('./fixtures/extras-crash-child.mjs', import.meta.url)), [f.base], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exit = new Promise((res) => child.once('exit', (code, signal) => res({ code, signal })));
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exit; });
  const reached = await new Promise((res, rej) => {
    child.once('error', rej);
    child.once('message', res);
    child.once('exit', (code) => rej(new Error(`child exited before protected boundary: ${code}`)));
  });
  assert.equal(reached.phase, 'protected');
  assert.equal(child.kill('SIGKILL'), true);
  const ended = await exit;
  assert.equal(ended.signal, 'SIGKILL', 'the test must kill a live child, not observe a natural exit');
  const inspected = await restore.inspectExtrasTransactions({ journalDir: f.journalDir });
  assert.equal(inspected.ok, false); assert.ok(inspected.incomplete.length > 0);
  assert.equal(await readFile(join(reached.backupPath, 'original.txt'), 'utf8'), 'original');
  const next = await restore.restoreExtrasTransaction({ ...f.options, transactionId: 'after-kill' });
  assert.equal(next.ok, false);
  await missing(f.target);
});

test('ancestor junction or symlink never changes outside canary', async (t) => {
  const f = await fixture(t, { original: false }); const outside = join(f.base, 'outside');
  await mkdir(outside); await writeFile(join(outside, 'canary.txt'), 'untouched');
  await symlink(outside, join(f.root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const result = await restore.restoreExtrasTransaction({ ...f.options,
    manifest: { extras: [{ name: 'app', path: '/linked/app', file: 'app.tar.gz' }] },
  });
  assert.equal(result.ok, false);
  assert.equal(await readFile(join(outside, 'canary.txt'), 'utf8'), 'untouched');
  await missing(join(outside, 'app'));
});

test('planner rejects target aliases, nested targets and missing/root targetRoot', () => {
  const manifest = { extras: [{ name: 'one', path: '/app', file: 'one.tar.gz' }, { name: 'two', path: '/app/sub', file: 'two.tar.gz' }] };
  const opts = { manifest, sourceServerId: 's', targetServerId: 's', targetRoot: resolve(tmpdir(), 'safe-root') };
  assert.equal(restore.planExtrasRestoreTargets(opts).ok, false);
  assert.equal(restore.planExtrasRestoreTargets({ ...opts, targetRoot: null }).ok, false);
  assert.equal(restore.planExtrasRestoreTargets({ ...opts, targetRoot: resolve('/') }).ok, false);
  assert.equal(restore.planExtrasRestoreTargets({ ...opts, manifest: { extras: [manifest.extras[0], { ...manifest.extras[1], name: 'ONE', path: '/other' }] } }).ok, false);
});

test('default journal is stable and persists records when journalDir omitted', async (t) => {
  const f = await fixture(t);
  const result = await restore.restoreExtrasTransaction({ ...f.options, journalDir: undefined, transactionId: `default-${Date.now()}` });
  assert.equal(result.ok, true);
  assert.equal(dirname(result.journalPath), restore.defaultExtrasJournalDir());
  assert.equal(JSON.parse(await readFile(result.journalPath, 'utf8')).state, 'committed');
  // Delete only this test's known journal/reservation; the production default directory is never removed.
  t.after(async () => { await rm(result.journalPath, { force: true }); await rm(join(dirname(result.journalPath), `${result.transactionId}.tx`), { recursive: true, force: true }); });
});

test('journal-target intersection is rejected before touching original', async (t) => {
  const f = await fixture(t);
  const result = await restore.restoreExtrasTransaction({ ...f.options, journalDir: join(f.target, 'journal') });
  assert.equal(result.ok, false);
  assert.equal(await readFile(join(f.target, 'original.txt'), 'utf8'), 'original');
});

test('default reader accepts regular gzip tar with PAX path/size and GNU longname', async (t) => {
  const f = await fixture(t, { original: false });
  const long = 'x'.repeat(110) + '.txt';
  const extended = Buffer.concat([pax('path', 'pax.txt'), pax('size', '3')]);
  const inner = tar(header('./', '', '5'), header('PaxHeader', extended, 'x'), header('ignored', 'abc'), header('././@LongLink', `${long}\0`, 'L'), header('ignored2', 'long'));
  const result = await restore.restoreExtrasTransaction(await realPackage(f, inner));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(await readFile(join(f.target, 'pax.txt'), 'utf8'), 'abc');
  assert.equal(await readFile(join(f.target, long), 'utf8'), 'long');
});

const malicious = [
  ['parent traversal', () => tar(header('../escaped.txt', 'escape'))],
  ['absolute path', () => tar(header('/escaped.txt', 'escape'))],
  ['Windows drive path', () => tar(header('C:/escaped.txt', 'escape'))],
  ['Windows alternate stream', () => tar(header('file:stream', 'escape'))],
  ['symlink then child', () => tar(header('link', '', '2', { link: '../../outside' }), header('link/canary.txt', 'escape'))],
  ['hard link', () => tar(header('linked', '', '1', { link: '../../outside/canary.txt' }))],
  ['FIFO', () => tar(header('pipe', '', '6'))],
  ['character device', () => tar(header('device', '', '3'))],
  ['block device', () => tar(header('device', '', '4'))],
  ['GNU sparse', () => tar(header('sparse', '', 'S'))],
  ['PAX traversal', () => tar(header('PaxHeader', pax('path', '../escaped'), 'x'), header('safe', 'escape'))],
  ['PAX sparse metadata', () => tar(header('PaxHeader', pax('GNU.sparse.map', '0,1'), 'x'), header('safe', 'x'))],
  ['GNU longname traversal', () => tar(header('././@LongLink', '../escaped\0', 'L'), header('safe', 'escape'))],
  ['duplicate normalized name', () => tar(header('./same', 'one'), header('same', 'two'))],
  ['case alias', () => tar(header('Same', 'one'), header('same', 'two'))],
  ['file-directory conflict', () => tar(header('file', 'one'), header('file/sub', 'two'))],
  ['bad checksum', () => { const b = tar(header('safe', 'data')); b[148] = 88; return b; }],
  ['truncated body', () => header('safe', 'data', '0', { size: 4096 })],
];
for (const [label, make] of malicious) {
  test(`default reader rejects ${label} without changing target or outside canary`, async (t) => {
    const f = await fixture(t); const canary = join(f.base, 'canary.txt'); await writeFile(canary, 'untouched');
    const result = await restore.restoreExtrasTransaction(await realPackage(f, make()));
    assert.equal(result.ok, false);
    assert.equal(await readFile(join(f.target, 'original.txt'), 'utf8'), 'original');
    assert.equal(await readFile(canary, 'utf8'), 'untouched');
  });
}

test('outer link cannot materialize declared archive and option filenames are refused', async (t) => {
  const f = await fixture(t);
  const path = join(f.base, 'outer-link.tar');
  const manifest = { extras: [{ name: 'app', path: '/app', file: 'app.tar.gz' }] };
  await writeFile(path, tar(header('MANIFEST.json', JSON.stringify(manifest)), header('app.tar.gz', '', '2', { link: 'outside' })));
  const result = await restore.restoreExtrasTransaction({ ...f.options, packagePath: path, manifest: null, tarPath: null, deps: {} });
  assert.equal(result.ok, false);
  for (const file of ['--checkpoint-action=exec=echo unsafe', 'CON', 'file.tar.gz:stream', 'line\n.tar.gz']) {
    assert.equal(restore.planExtrasRestoreTargets({ ...f.options, manifest: { extras: [{ ...manifest.extras[0], file }] } }).ok, false);
  }
});

test('archive SHA and bytes are checked before target writes', async (t) => {
  const f = await fixture(t);
  const result = await restore.restoreExtrasTransaction(await realPackage(f, tar(header('new.txt', 'data')), { bytes: 1 }));
  assert.equal(result.ok, false);
  assert.equal(await readFile(join(f.target, 'original.txt'), 'utf8'), 'original');
});

test('digestTree rejects actual special files instead of silently recording them', { skip: process.platform === 'win32' ? 'POSIX FIFO; tar FIFO rejection runs on Windows too' : false }, async (t) => {
  const f = await fixture(t);
  const made = spawnSync('mkfifo', [join(f.target, 'fifo')]);
  assert.equal(made.status, 0);
  await assert.rejects(restore.digestTree(f.target), /SPECIAL|special/i);
});

test('cross-UUID planning requires an explicit per-entry mapping even when the paths are identical', () => {
  const manifest = { extras: [{ name: 'app', path: '/app', file: 'app.tar.gz' }] };
  const base = { manifest, sourceServerId: 'source', targetServerId: 'target',
    targetRoot: resolve(tmpdir(), 'safe-root'), allowCrossServer: true, mappingApproved: true };
  const missing = restore.planExtrasRestoreTargets(base);
  assert.equal(missing.ok, false);
  assert.equal(missing.errors[0].code, 'E_MAPPING_NOT_APPROVED');
  const explicit = restore.planExtrasRestoreTargets({ ...base, targets: { '/app': '/app' } });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.targets[0].path, resolve(base.targetRoot, 'app'));
});

test('executor independently rejects missing, mismatched, conflicting or weak identities before any journal or write', async (t) => {
  const f = await fixture(t);
  const other = '44444444-4444-4444-8444-444444444444';
  const cases = [
    [{ sourceIdentity: undefined, targetIdentity: undefined }, 'E_IDENTITY_UNVERIFIED'],
    [{ targetIdentity: { serverId: SID, evidence: { machineId: 'other-machine', systemUuid: 'other-uuid', hostKeyFingerprint: 'SHA256:other' } } }, 'E_IDENTITY_CONFLICT'],
    [{ targetIdentity: { serverId: SID, evidence: { hostname: 'weak-only' } } }, 'E_IDENTITY_UNVERIFIED'],
    [{ sourceServerId: other, targetServerId: other }, 'E_IDENTITY_CONFLICT'],
  ];
  for (const [change, code] of cases) {
    const result = await restore.restoreExtrasTransaction({ ...f.options, ...change });
    assert.equal(result.ok, false);
    assert.equal(result.code, code, JSON.stringify(change));
    assert.equal(await readFile(join(f.target, 'original.txt'), 'utf8'), 'original');
    await missing(f.journalDir);
  }
});

test('executor binds the confirmed manifest to what it opens, independent of JSON property order', async (t) => {
  const f = await fixture(t);
  const changed = { extras: [{ name: 'app', path: '/somewhere-else', file: 'app.tar.gz' }] };
  const mismatch = await restore.restoreExtrasTransaction({ ...f.options, manifest: f.options.manifest, tarPath: null,
    packagePath: join(f.base, 'replacement.tar'), deps: { ...f.deps,
      preparePackage: async () => ({ ok: true, manifest: changed, tarPath: 'opened-replacement', tempDir: null }) } });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'E_MANIFEST_CHANGED');
  assert.equal(await readFile(join(f.target, 'original.txt'), 'utf8'), 'original');
  await missing(f.journalDir);

  const reordered = { extras: [{ file: 'app.tar.gz', path: '/app', name: 'app' }] };
  const matching = await restore.restoreExtrasTransaction({ ...f.options, manifest: f.options.manifest, tarPath: null,
    packagePath: join(f.base, 'matching.tar'), deps: { ...f.deps,
      preparePackage: async () => ({ ok: true, manifest: reordered, tarPath: 'opened-matching', tempDir: null }) } });
  assert.equal(matching.ok, true, JSON.stringify(matching));
  assert.equal(await readFile(join(f.target, 'new.txt'), 'utf8'), 'new data');
});

test('forged or partial terminal journal records are corrupt, never clean, and block a fresh apply', async (t) => {
  const f = await fixture(t);
  const id = 'schema-valid';
  const committed = await restore.restoreExtrasTransaction({ ...f.options, transactionId: id });
  assert.equal(committed.ok, true, JSON.stringify(committed));
  const valid = JSON.parse(await readFile(committed.journalPath, 'utf8'));
  const mutations = [
    (record) => { record.steps = []; },
    (record) => { record.steps[0].incomingOwned = 'yes'; },
    (record) => { record.steps[0].originalDigest = 'not-a-digest'; },
    (record) => { record.retainedPaths = ['unexpected']; },
  ];
  for (let index = 0; index < mutations.length; index += 1) {
    const badDir = join(f.base, `schema-bad-${index}`);
    const record = structuredClone(valid); mutations[index](record);
    record.journalPath = join(badDir, `${id}.json`);
    await mkdir(join(badDir, `${id}.tx`), { recursive: true });
    await writeFile(record.journalPath, JSON.stringify(record));
    const inspected = await restore.inspectExtrasTransactions({ journalDir: badDir });
    assert.equal(inspected.ok, false);
    assert.ok(inspected.errors.some((error) => error.code === 'E_JOURNAL_CORRUPT' && error.message.includes('schema')), JSON.stringify(inspected.errors));
    const next = await restore.restoreExtrasTransaction({ ...f.options, transactionId: 'after-forged', journalDir: badDir,
      deps: { ...f.deps, cp: async () => assert.fail('a corrupt terminal journal must block before filesystem changes') } });
    assert.equal(next.ok, false);
    assert.equal(next.code, 'E_TRANSACTION_PENDING');
    assert.equal(await readFile(join(f.target, 'new.txt'), 'utf8'), 'new data');
  }
});
