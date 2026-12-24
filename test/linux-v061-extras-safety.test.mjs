/**
 * Linux-only kernel evidence. The verifier invokes this file explicitly; it is
 * intentionally outside the portable `*.test.js` glob so Windows regressions
 * do not count platform-conditional skips as passing Linux evidence.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as restore from '../lib/extras-restore.js';

const linux = process.platform === 'linux';
const SID = '33333333-3333-4333-8333-333333333333';
const EVIDENCE = { machineId: 'machine-linux', systemUuid: 'uuid-linux', hostKeyFingerprint: 'SHA256:linux', hostname: 'linux.internal' };
const IDENTITY = {
  sourceServerId: SID, targetServerId: SID,
  sourceIdentity: { serverId: SID, binding: EVIDENCE },
  targetIdentity: { serverId: SID, evidence: EVIDENCE },
};

async function workspace(t) {
  const base = await mkdtemp(join(tmpdir(), 'extras-v061-linux-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  return base;
}

test('Linux-only suite refuses to masquerade on another platform', () => {
  assert.equal(linux, true, 'run through scripts/verify-linux.mjs on Linux; other hosts are not Linux evidence');
});

if (linux) {
  test('actual kernel EXDEV on protected target rename leaves original intact', async (t) => {
    const base = await workspace(t);
    const root = join(base, 'root'); const target = join(root, 'app'); const journalDir = join(base, 'journal');
    await mkdir(target, { recursive: true });
    await writeFile(join(target, 'original.txt'), 'original');
    const otherFilesystem = await mkdtemp('/dev/shm/extras-v061-exdev-');
    t.after(() => rm(otherFilesystem, { recursive: true, force: true }));
    const [temporaryDevice, sharedMemoryDevice] = [await stat(base), await stat(otherFilesystem)];
    assert.notEqual(temporaryDevice.dev, sharedMemoryDevice.dev,
      'this kernel check requires the temporary directory and /dev/shm to be different filesystems');
    let kernelCode = null;
    let kernelAttempts = 0;
    const content = async (_tar, _entry, stage) => {
      const contentDir = join(stage, 'content'); await mkdir(contentDir);
      await writeFile(join(contentDir, 'new.txt'), 'new data');
      return { ok: true, contentDir };
    };
    const result = await restore.restoreExtrasTransaction({
      manifest: { extras: [{ name: 'app', path: '/app', file: 'app.tar.gz' }] },
      tarPath: 'injected-local-fixture.tar', targetRoot: root, journalDir,
      ...IDENTITY, confirm: true, overwrite: true,
      deps: {
        extractExtra: content,
        // Exercise the real syscall on the actual protected directory. Its
        // destination is deliberately on another filesystem so the kernel,
        // not a fabricated error object, produces EXDEV and leaves source intact.
        rename: async (src, dst) => {
          if (src === target) {
            kernelAttempts += 1;
            try { await rename(src, join(otherFilesystem, 'protected-original')); }
            catch (error) { kernelCode = error.code; throw error; }
          }
          return rename(src, dst);
        },
      },
    });
    assert.equal(kernelAttempts, 1, 'the protective rename must actually be attempted once');
    assert.equal(kernelCode, 'EXDEV', 'EXDEV must be observed from the real cross-filesystem syscall');
    assert.equal(result.ok, false);
    assert.equal(result.code, 'EXDEV');
    assert.equal(await readFile(join(target, 'original.txt'), 'utf8'), 'original');
    assert.equal((await lstat(target)).isDirectory(), true);
  });

  test('digestTree rejects an actual UNIX domain socket as a special file', async (t) => {
    const base = await workspace(t);
    const target = join(base, 'target'); const socketPath = join(target, 'control.sock');
    await mkdir(target);
    const server = createServer();
    try {
      await new Promise((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(socketPath, resolveListen);
      });
      assert.equal((await lstat(socketPath)).isSocket(), true);
      await assert.rejects(restore.digestTree(target), (error) => {
        assert.equal(error.code, 'E_SPECIAL_REJECTED');
        assert.match(error.message, /control\.sock/);
        return true;
      });
    } finally {
      if (server.listening) await new Promise((resolveClose) => server.close(resolveClose));
      await rm(base, { recursive: true, force: true });
    }
  });
}
