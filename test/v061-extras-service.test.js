import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createService } from '../lib/service.js';
import { extrasJournalDirFor } from '../lib/extras-restore-preflight.js';

const SRC = '11111111-1111-4111-8111-111111111111';
const TGT = '22222222-2222-4222-8222-222222222222';
const SHA = 'ab'.repeat(32);
const SOURCE_BINDING = {
  machineId: 'machine-source', systemUuid: 'uuid-source',
  hostKeyFingerprint: 'SHA256:source', hostname: 'source.internal',
};
const TARGET_BINDING = {
  machineId: 'machine-target', systemUuid: 'uuid-target',
  hostKeyFingerprint: 'SHA256:target', hostname: 'target.internal',
};

function manifestFor(serverId = SRC) {
  return {
    formatVersion: '2.2',
    odooVersion: '19.0',
    discovery: { schemaVersion: '1.0', serverId, complete: true },
    extras: [{
      name: 'biz', path: '/opt/business/data', file: 'extras-biz.tar.gz', bytes: 10, sha256: SHA,
    }],
  };
}

function cfg(root, targetId = SRC, extraServers = []) {
  return {
    servers: [{
      name: 'target', host: '192.0.2.20', port: 22, user: 'root', keyPath: 'C:/k',
      pinnedFingerprint: 'SHA256:target', role: 'restore', serverId: targetId,
    }, ...extraServers],
    backupDirectory: root, localBackupDir: root, allowUnencryptedPackage: false,
  };
}

function makeDeps(overrides = {}) {
  const calls = { guard: 0, discover: 0, resolveContext: 0, runRestore: 0, extras: [] };
  const base = {
    guardHostKey: async () => { calls.guard += 1; return { ok: true }; },
    discover: async () => { calls.discover += 1; return { ok: true, instances: [{ dbName: 'target_db', odooVersion: '19.0' }] }; },
    stat: async () => ({ size: 100 }),
    detectFormat: async () => 'encrypted',
    readPackageMeta: async (pkg, _opts, { passphrase } = {}) => {
      assert.equal(passphrase, 'pw');
      return { ok: true, manifest: manifestFor() };
    },
    credentials: { resolve: async () => ({ value: 'pw', source: 'test' }) },
    runRestore: async (args) => {
      calls.runRestore += 1;
      calls.runRestoreArgs = args;
      return { ok: true, state: 'COMMITTED' };
    },
    restoreExtras: async (args) => {
      calls.extras.push(args);
      return { ok: true, state: 'committed', steps: [] };
    },
    resolveExtrasRestoreContext: async ({ request }) => {
      calls.resolveContext += 1;
      calls.contextRequest = request;
      return {
        ok: true,
        executionScope: 'local',
        targetRoot: request.requestedTargetRoot,
        plan: {
          targets: request.targets,
          allowCrossServer: request.allowCrossServer,
          mappingApproved: request.mappingApproved,
          overwrite: request.overwrite,
        },
        sourceIdentity: { serverId: SRC, binding: SOURCE_BINDING },
        targetIdentity: { serverId: SRC, evidence: SOURCE_BINDING },
      };
    },
    ...overrides,
  };
  return { deps: base, calls };
}

async function expectCode(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
    return true;
  });
}

test('V061-SVC-1 默认远端 extras 请求在发现/凭证/核心恢复前明确拒绝；核心恢复仍独立可用', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-v061-svc-'));
  try {
    const { deps, calls } = makeDeps({ resolveExtrasRestoreContext: undefined });
    const svc = createService({ config: cfg(root), deps });
    await expectCode(svc.restore('target', null, 'C:/pkg.tar', {
      extrasRestore: { confirm: true, targetRoot: 'C:/stage' },
    }), 'E_EXTRAS_REMOTE_UNSUPPORTED');
    assert.equal(calls.resolveContext, 0);
    assert.equal(calls.discover, 0);
    assert.equal(calls.runRestore, 0);
    assert.equal(calls.extras.length, 0);
    const core = await svc.restore('target', null, 'C:/pkg.tar', {});
    assert.equal(core.ok, true);
    assert.equal(calls.runRestore, 1);
    assert.equal(calls.extras.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('V061-SVC-2 公开 opts 仅接受白名单；缺确认/非法类型/伪造 IDs/证据/依赖/tar/journal 均在核心前拒绝', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-v061-svc-'));
  try {
    for (const raw of [true, { targetRoot: 'C:/stage' }, [], '', 0, 'yes', { confirm: true, selected: 'biz' },
      { confirm: true, targets: [] }, { confirm: true, overwrite: 'true' }]) {
      const { deps, calls } = makeDeps();
      const svc = createService({ config: cfg(root), deps });
      const plainObject = raw !== null && typeof raw === 'object' && !Array.isArray(raw);
      const needsConfirm = raw === true || (plainObject && !Object.hasOwn(raw, 'confirm'));
      await expectCode(svc.restore('target', null, 'C:/pkg.tar', { extrasRestore: raw }), needsConfirm ? 'E_CONFIRM_REQUIRED' : 'E_EXTRAS_OPTIONS_INVALID');
      assert.equal(calls.runRestore, 0);
      assert.equal(calls.extras.length, 0);
    }
    const forbidden = {
      sourceServerId: SRC, targetServerId: TGT,
      sourceIdentity: { serverId: SRC, binding: SOURCE_BINDING },
      targetIdentity: { serverId: SRC, evidence: TARGET_BINDING },
      deps: { inspectTransactions: async () => ({ ok: true, incomplete: 0 }) },
      tarPath: 'C:/attacker.tar', journalDir: 'C:/attacker-journal',
      executionScope: 'remote', allowSymlinks: true, evidence: TARGET_BINDING,
    };
    for (const [key, val] of Object.entries(forbidden)) {
      const { deps, calls } = makeDeps();
      const svc = createService({ config: cfg(root), deps });
      await expectCode(svc.restore('target', null, 'C:/pkg.tar', {
        extrasRestore: { confirm: true, targetRoot: 'C:/stage', [key]: val },
      }), 'E_EXTRAS_OPTION_FORBIDDEN');
      assert.equal(calls.discover, 0, `${key} 不应触达发现/凭证`);
      assert.equal(calls.runRestore, 0, `${key} 不应执行核心恢复`);
      assert.equal(calls.extras.length, 0);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('V061-SVC-3 执行端返回可信 targetRoot/冻结规划，公开 targetRoot 不能改写执行目标', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-v061-svc-'));
  try {
    const { deps, calls } = makeDeps({
      resolveExtrasRestoreContext: async ({ request }) => {
        calls.request = request;
        assert.equal(request.requestedTargetRoot, 'C:/public/evil');
        return {
          ok: true, executionScope: 'local', targetRoot: 'C:/trusted/local-stage',
          plan: { targets: { '/opt/business/data': 'biz/data' }, overwrite: true, allowCrossServer: true, mappingApproved: true },
          sourceIdentity: { serverId: SRC, binding: SOURCE_BINDING },
          targetIdentity: { serverId: SRC, evidence: SOURCE_BINDING },
        };
      },
    });
    const svc = createService({ config: cfg(root), deps });
    const res = await svc.restore('target', null, 'C:/pkg.tar', {
      extrasRestore: { confirm: true, targetRoot: 'C:/public/evil', selected: ['biz'], overwrite: false },
    });
    assert.equal(res.ok, true);
    assert.equal(res.coreRestored, true);
    assert.equal(calls.runRestore, 1);
    assert.equal(calls.extras.length, 1);
    const a = calls.extras[0];
    assert.equal(a.targetRoot, 'C:/trusted/local-stage');
    assert.equal(a.overwrite, true);
    assert.equal(a.allowCrossServer, true);
    assert.equal(a.mappingApproved, true);
    assert.deepEqual(a.selected, ['biz']);
    assert.deepEqual(a.targets, { '/opt/business/data': 'biz/data' });
    assert.equal(a.tarPath, null);
    assert.equal(a.allowSymlinks, undefined);
    assert.equal(a.journalDir, extrasJournalDirFor(SRC, root));
    assert.equal(a.sourceServerId, SRC);
    assert.equal(a.targetServerId, SRC);
    assert.equal(a.confirm, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('V061-SVC-4 来源/目标身份证据缺失、冲突、轮换、包缺 UUID 均在执行核心恢复前拒绝', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-v061-svc-'));
  try {
    const baseResolver = async () => ({
      ok: true, executionScope: 'local', targetRoot: 'C:/stage', plan: {},
      sourceIdentity: { serverId: SRC, binding: SOURCE_BINDING },
      targetIdentity: { serverId: SRC, evidence: TARGET_BINDING },
    });
    const cases = [
      ['missing-target-evidence', async () => ({ ok: true, executionScope: 'local', targetRoot: 'C:/stage', sourceIdentity: { serverId: SRC, binding: SOURCE_BINDING }, targetIdentity: { serverId: SRC, evidence: {} } }), 'E_IDENTITY_UNVERIFIED'],
      ['hostkey-only-target', async () => ({ ok: true, executionScope: 'local', targetRoot: 'C:/stage', sourceIdentity: { serverId: SRC, binding: SOURCE_BINDING }, targetIdentity: { serverId: SRC, evidence: { hostKeyFingerprint: 'SHA256:target' } } }), 'E_IDENTITY_UNVERIFIED'],
      ['target-strong-conflict', async () => ({ ok: true, executionScope: 'local', targetRoot: 'C:/stage', sourceIdentity: { serverId: SRC, binding: SOURCE_BINDING }, targetIdentity: { serverId: SRC, evidence: { ...TARGET_BINDING, systemUuid: 'uuid-source' } } }), 'E_IDENTITY_CONFLICT'],
      ['target-current-conflicts-binding', async () => ({ ok: true, executionScope: 'local', targetRoot: 'C:/stage', sourceIdentity: { serverId: SRC, binding: SOURCE_BINDING }, targetIdentity: { serverId: SRC, binding: TARGET_BINDING, evidence: { ...TARGET_BINDING, machineId: 'machine-clone' } } }), 'E_IDENTITY_CONFLICT'],
      ['host-key-rotated-unconfirmed', async () => ({ ok: true, executionScope: 'local', targetRoot: 'C:/stage', sourceIdentity: { serverId: SRC, binding: SOURCE_BINDING }, targetIdentity: { serverId: SRC, binding: SOURCE_BINDING, evidence: { ...SOURCE_BINDING, hostKeyFingerprint: 'SHA256:new' } } }), 'E_IDENTITY_CONFLICT'],
      ['target-rotation-marker-with-matching-evidence', async () => ({ ok: true, executionScope: 'local', targetRoot: 'C:/stage', sourceIdentity: { serverId: SRC, binding: SOURCE_BINDING }, targetIdentity: { serverId: SRC, evidence: SOURCE_BINDING, hostKeyRotated: true } }), 'E_IDENTITY_CONFLICT'],
      ['target-rotation-status-with-matching-evidence', async () => ({ ok: true, executionScope: 'local', targetRoot: 'C:/stage', sourceIdentity: { serverId: SRC, binding: SOURCE_BINDING }, targetIdentity: { serverId: SRC, evidence: SOURCE_BINDING, status: 'host_key_rotated' } }), 'E_IDENTITY_CONFLICT'],
      ['source-rotation-status', async () => ({ ok: true, executionScope: 'local', targetRoot: 'C:/stage', sourceIdentity: { serverId: SRC, binding: SOURCE_BINDING, status: 'host_key_rotated' }, targetIdentity: { serverId: SRC, evidence: SOURCE_BINDING } }), 'E_IDENTITY_CONFLICT'],
      ['target-binding-malformed', async () => ({ ok: true, executionScope: 'local', targetRoot: 'C:/stage', sourceIdentity: { serverId: SRC, binding: SOURCE_BINDING }, targetIdentity: { serverId: SRC, evidence: SOURCE_BINDING, binding: 'not-an-object' } }), 'E_IDENTITY_UNVERIFIED'],
      ['returned-source-id-wrong', async () => ({ ok: true, executionScope: 'local', targetRoot: 'C:/stage', sourceIdentity: { serverId: TGT, binding: SOURCE_BINDING }, targetIdentity: { serverId: SRC, evidence: TARGET_BINDING } }), 'E_IDENTITY_CONFLICT'],
      ['context-not-ok', async () => ({ ok: false }), 'E_EXTRAS_CONTEXT_INVALID'],
      ['context-throws', async () => { throw new Error('resolver offline'); }, 'E_EXTRAS_CONTEXT_UNAVAILABLE'],
    ];
    for (const [label, resolver, code] of cases) {
      const { deps, calls } = makeDeps({ resolveExtrasRestoreContext: async (arg) => { calls.resolveContext += 1; return resolver(arg); } });
      const svc = createService({ config: cfg(root), deps });
      await expectCode(svc.restore('target', null, 'C:/pkg.tar', {
        extrasRestore: { confirm: true, targetRoot: 'C:/stage' },
      }), code);
      assert.equal(calls.runRestore, 0, `${label}: core must not run`);
      assert.equal(calls.extras.length, 0, `${label}: extras must not run`);
    }
    {
      const { deps, calls } = makeDeps({
        readPackageMeta: async () => ({ ok: true, manifest: { ...manifestFor(), discovery: { schemaVersion: '1.0' } } }),
      });
      const svc = createService({ config: cfg(root), deps });
      await expectCode(svc.restore('target', null, 'C:/pkg.tar', {
        extrasRestore: { confirm: true, targetRoot: 'C:/stage' },
      }), 'E_IDENTITY_UNVERIFIED');
      assert.equal(calls.resolveContext, 0);
      assert.equal(calls.runRestore, 0);
    }
    {
      const { deps, calls } = makeDeps({ readPackageMeta: async () => ({ ok: false }) });
      const svc = createService({ config: cfg(root), deps });
      await expectCode(svc.restore('target', null, 'C:/pkg.tar', {
        extrasRestore: { confirm: true, targetRoot: 'C:/stage' },
      }), 'E_EXTRAS_MANIFEST_UNVERIFIED');
      assert.equal(calls.resolveContext, 0);
      assert.equal(calls.runRestore, 0);
    }
    assert.equal(typeof baseResolver, 'function');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('V061-SVC-5 跨 UUID 必须可信执行端明确规划映射/跨机/覆盖，且仍不得继承克隆或冲突 UUID', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-v061-svc-'));
  try {
    const crossResolver = ({ allow, overwrite = false }) => async () => ({
      ok: true,
      executionScope: 'local',
      targetRoot: 'D:/restore-stage',
      plan: {
        targets: allow ? { '/opt/business/data': 'biz/data' } : {},
        allowCrossServer: allow,
        mappingApproved: allow,
        overwrite,
      },
      sourceIdentity: { serverId: SRC, binding: SOURCE_BINDING },
      targetIdentity: { serverId: TGT, evidence: TARGET_BINDING },
    });
    {
      const { deps, calls } = makeDeps({ resolveExtrasRestoreContext: async () => { calls.resolveContext += 1; return crossResolver({ allow: false })(); } });
      const svc = createService({ config: cfg(root, TGT), deps });
      await expectCode(svc.restore('target', null, 'C:/pkg.tar', {
        // 公开请求声称允许，但可信执行端未批准：必须以可信规划为准。
        extrasRestore: { confirm: true, targetRoot: 'D:/restore-stage', allowCrossServer: true, mappingApproved: true },
      }), 'E_CROSS_SERVER_RESTORE');
      assert.equal(calls.resolveContext, 1);
      assert.equal(calls.runRestore, 0);
    }
    {
      const { deps, calls } = makeDeps({ resolveExtrasRestoreContext: crossResolver({ allow: true, overwrite: true }) });
      const svc = createService({ config: cfg(root, TGT), deps });
      const res = await svc.restore('target', null, 'C:/pkg.tar', {
        // 可信执行端批准即可；公开仍传映射，但参数以冻结规划为准。
        extrasRestore: { confirm: true, targetRoot: 'D:/restore-stage', targets: { '/opt/business/data': 'biz/data' }, allowCrossServer: true, mappingApproved: true },
      });
      assert.equal(res.ok, true);
      assert.equal(calls.extras.length, 1);
      assert.equal(calls.extras[0].sourceServerId, SRC);
      assert.equal(calls.extras[0].targetServerId, TGT);
      assert.equal(calls.extras[0].allowCrossServer, true);
      assert.equal(calls.extras[0].mappingApproved, true);
      assert.equal(calls.extras[0].overwrite, true);
    }
    {
      const clonedResolver = async () => ({
        ok: true, executionScope: 'local', targetRoot: 'D:/restore-stage',
        plan: { targets: { '/opt/business/data': 'biz/data' }, allowCrossServer: true, mappingApproved: true },
        sourceIdentity: { serverId: SRC, binding: SOURCE_BINDING },
        targetIdentity: { serverId: TGT, evidence: { ...TARGET_BINDING, machineId: 'machine-source' } },
      });
      const { deps, calls } = makeDeps({ resolveExtrasRestoreContext: clonedResolver });
      const svc = createService({ config: cfg(root, TGT), deps });
      await expectCode(svc.restore('target', null, 'C:/pkg.tar', {
        extrasRestore: { confirm: true, targetRoot: 'D:/restore-stage', targets: { '/opt/business/data': 'biz/data' }, allowCrossServer: true, mappingApproved: true },
      }), 'E_IDENTITY_CONFLICT');
      assert.equal(calls.runRestore, 0);
    }
    {
      const { deps, calls } = makeDeps({ resolveExtrasRestoreContext: crossResolver({ allow: true }) });
      const other = { ...cfg(root, TGT).servers[0], name: 'same-id-other-host', host: '198.51.100.99' };
      const svc = createService({ config: cfg(root, TGT, [other]), deps });
      await expectCode(svc.restore('target', null, 'C:/pkg.tar', {
        extrasRestore: { confirm: true, targetRoot: 'D:/restore-stage' },
      }), 'E_IDENTITY_CONFIG_CONFLICT');
      assert.equal(calls.resolveContext, 0);
      assert.equal(calls.runRestore, 0);
    }
    {
      const { deps, calls } = makeDeps();
      const config = cfg(root, TGT);
      delete config.servers[0].serverId;
      const svc = createService({ config, deps });
      await expectCode(svc.restore('target', null, 'C:/pkg.tar', {
        extrasRestore: { confirm: true, targetRoot: 'D:/restore-stage' },
      }), 'E_IDENTITY_UNVERIFIED');
      assert.equal(calls.resolveContext, 0);
      assert.equal(calls.runRestore, 0);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('V061-SVC-6 规划错误在核心前阻断；事务失败/异常保留 coreRestored 与核心结果', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-v061-svc-'));
  try {
    {
      const { deps, calls } = makeDeps();
      const svc = createService({ config: cfg(root), deps });
      await expectCode(svc.restore('target', null, 'C:/pkg.tar', {
        extrasRestore: { confirm: true, targetRoot: 'C:/stage', targets: { '/opt/business/data': 'biz/other' } },
      }), 'E_MAPPING_NOT_APPROVED');
      assert.equal(calls.runRestore, 0);
      assert.equal(calls.extras.length, 0);
    }
    {
      const { deps, calls } = makeDeps({ restoreExtras: async (a) => { calls.extras.push(a); return { ok: false, state: 'rolled_back', code: 'E_FAULT_INJECTED' }; } });
      const svc = createService({ config: cfg(root), deps });
      const res = await svc.restore('target', null, 'C:/pkg.tar', {
        extrasRestore: { confirm: true, targetRoot: 'C:/stage' },
      });
      assert.equal(res.ok, false);
      assert.equal(res.coreRestored, true);
      assert.equal(res.state, 'COMMITTED');
      assert.equal(res.extrasError, 'E_FAULT_INJECTED');
      assert.equal(res.extrasRestore.ok, false);
      assert.equal(calls.extras.length, 1);
    }
    {
      const { deps, calls } = makeDeps({ restoreExtras: async (a) => { calls.extras.push(a); throw new Error('disk disappeared'); } });
      const svc = createService({ config: cfg(root), deps });
      const res = await svc.restore('target', null, 'C:/pkg.tar', {
        extrasRestore: { confirm: true, targetRoot: 'C:/stage' },
      });
      assert.equal(res.ok, false);
      assert.equal(res.coreRestored, true);
      assert.equal(res.extrasError, 'E_EXTRAS_RESTORE_FAILED');
      assert.match(res.extrasRestore.message, /disk disappeared/);
      assert.equal(calls.runRestore, 1);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('V061-SVC-7 固定 UUID journal 有未完成/损坏记录时在核心恢复前阻断，公开 journalDir 不能绕开', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-v061-svc-'));
  try {
    const journalDir = extrasJournalDirFor(SRC, root);
    await mkdir(journalDir, { recursive: true });
    // Any journal file that cannot be positively classified as a clean finished
    // transaction must make the read-only inspector fail closed.
    await writeFile(join(journalDir, 'unexpected-incomplete.marker'), '{"state":"prepared"}\n');
    const { deps, calls } = makeDeps();
    const svc = createService({ config: cfg(root), deps });
    await expectCode(svc.restore('target', null, 'C:/pkg.tar', {
      extrasRestore: { confirm: true, targetRoot: 'C:/stage' },
    }), 'E_EXTRAS_PENDING_TRANSACTION');
    assert.equal(calls.runRestore, 0);
    assert.equal(calls.extras.length, 0);
    assert.ok(await readdir(journalDir));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
