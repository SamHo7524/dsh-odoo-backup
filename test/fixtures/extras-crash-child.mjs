import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { restoreExtrasTransaction } from '../../lib/extras-restore.js';

const base = process.argv[2];
const root = join(base, 'root'); const target = join(root, 'app'); const journalDir = join(base, 'journal');
const sid = '33333333-3333-4333-8333-333333333333';
const evidence = { machineId: 'machine-safety', systemUuid: 'uuid-safety', hostKeyFingerprint: 'SHA256:safety', hostname: 'safety.internal' };
const keepAlive = setInterval(() => {}, 1000);
await restoreExtrasTransaction({
  targetRoot: root, journalDir, transactionId: 'killed-after-protect', overwrite: true, confirm: true,
  sourceServerId: sid, targetServerId: sid, sourceIdentity: { serverId: sid, binding: evidence },
  targetIdentity: { serverId: sid, evidence }, tarPath: 'injected-local-fixture.tar',
  manifest: { extras: [{ name: 'app', path: '/app', file: 'app.tar.gz' }] },
  deps: {
    extractExtra: async (_tar, _entry, stage) => {
      const contentDir = join(stage, 'content'); await mkdir(contentDir);
      await writeFile(join(contentDir, 'new.txt'), 'new data'); return { ok: true, contentDir };
    },
    rename: async (src, dst) => {
      await rename(src, dst);
      if (src === target) {
        const persisted = JSON.parse(await readFile(join(journalDir, 'killed-after-protect.json'), 'utf8'));
        process.send({ phase: 'protected', backupPath: dst, state: persisted.state });
        // A referenced timer (not IPC alone) pins the event loop: this must die by
        // SIGKILL while suspended, never exit naturally with an unsettled top-level await.
        await new Promise(() => {});
        clearInterval(keepAlive);
      }
    },
  },
});
