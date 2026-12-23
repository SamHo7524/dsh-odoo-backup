import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createService } from '../lib/service.js';
import { createOdooBackupTool } from '../lib/tools.js';
import { createDiscoveryStore } from '../lib/discovery-store.js';
import { normalizeCandidate, normalizePolicy } from '../lib/discovery-model.js';
import {
  buildManifestDiscovery, decorateExtrasWithDiscovery, validateManifestDiscovery,
} from '../lib/discovery-manifest.js';

const SID = '11111111-2222-4333-8444-555555555555';
const STATE = {
  schemaVersion: '1.0', serverId: SID, scanId: 'scan-test', complete: true, status: 'complete',
  policy: normalizePolicy({}),
  candidates: [normalizeCandidate({
    path: '/opt/business/data', name: 'biz', dataType: 'directory', necessity: 'optional',
    origin: 'auto', source: 'test', discoverySource: 'test', exists: true, readable: true,
    accessible: true, sizeBytes: 1024, coverage: 'uncovered', service: 'web_cs',
    evidence: [{ type: 'test_ref', value: 'SECRET_SHOULD_NOT_APPEAR' }],
  }, { now: '2026-12-24T00:00:00Z', scanId: 'scan-test' })],
};

function cfg(root) {
  return {
    servers: [{
      name: 'srv', host: '192.0.2.10', port: 22, user: 'root', keyPath: 'C:/k',
      pinnedFingerprint: 'SHA256:x', role: 'backup', serverId: SID,
      extraPaths: [{ name: 'biz', path: '/opt/business/data' }],
    }, {
      name: 'srv-restore', host: '192.0.2.10', port: 22, user: 'root', keyPath: 'C:/k',
      pinnedFingerprint: 'SHA256:x', role: 'restore', serverId: SID,
    }],
    backupDirectory: root, localBackupDir: root, passphrase: 'pw',
    sshTimeoutMs: 30000, transferTimeoutMs: 3600000, allowUnencryptedPackage: false,
  };
}

function deps(overrides = {}) {
  const calls = [];
  return {
    calls,
    guardHostKey: async () => ({ ok: true }),
    discover: async () => ({ ok: true, instances: [{ dbName: 'tg-odoo', odooVersion: '19.0' }] }),
    validateDirectory: async (path) => ({ ok: true, path, exists: true, writable: true, created: false }),
    runBackup: async (a) => { calls.push(['runBackup', a]); return { ok: true }; },
    runRestore: async () => ({ ok: true, state: 'COMMITTED' }),
    testConnection: async () => ({ ok: true }),
    stat: async () => ({ size: 100 }),
    detectFormat: async () => 'plain',
    readPackageMeta: async () => ({
      ok: true,
      manifest: {
        formatVersion: '2.2',
        discovery: { schemaVersion: '1.0', serverId: SID, complete: true },
        extras: [{ name: 'biz', path: '/opt/business/data', file: 'extras-biz.tar.gz', bytes: 10, sha256: 'ab'.repeat(32) }],
      },
    }),
    credentials: { resolve: async () => ({ value: 'pw', source: 'test' }) },
    ...overrides,
  };
}

test('V06-MAN-1 MANIFEST discovery 摘要不含证据原文/凭据，旧包无 discovery 合法', () => {
  const d = buildManifestDiscovery({ state: STATE, serverId: SID, now: '2026-12-24T01:00:00Z' });
  assert.equal(d.schemaVersion, '1.0');
  assert.equal(d.serverId, SID);
  assert.equal(d.complete, true);
  const serialized = JSON.stringify(d);
  assert.equal(serialized.includes('SECRET_SHOULD_NOT_APPEAR'), false);
  assert.equal(validateManifestDiscovery({ formatVersion: '2.2', extras: [] }).ok, true);
  const bad = validateManifestDiscovery({ discovery: 'nope' });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'E_DISCOVERY_MANIFEST_INVALID');
});

test('V06-MAN-2 extras 条目只追加治理元数据且保留原字段', () => {
  const original = { name: 'biz', path: '/opt/business/data', file: 'extras-biz.tar.gz', bytes: 10, sha256: 'abc' };
  const [out] = decorateExtrasWithDiscovery([original], STATE);
  assert.equal(out.name, original.name);
  assert.equal(out.file, original.file);
  assert.equal(out.sha256, original.sha256);
  assert.equal(out.origin, 'auto');
  assert.equal(out.service, 'web_cs');
  assert.equal(JSON.stringify(out).includes('SECRET_SHOULD_NOT_APPEAR'), false);
  const untouched = { name: 'other', path: '/opt/other' };
  assert.strictEqual(decorateExtrasWithDiscovery([untouched], STATE)[0], untouched);
});

test('V06-SVC-1 service.backup 仅在已有治理状态时把 discoveryState 传给 runBackup', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-v060-svc-'));
  try {
    const store = createDiscoveryStore({ root });
    await store.saveState(SID, STATE);
    const d = deps();
    const svc = createService({ config: cfg(root), deps: d });
    const r = await svc.backup('srv');
    assert.equal(r.ok, true);
    const call = d.calls.find((c) => c[0] === 'runBackup');
    assert.ok(call);
    assert.equal(call[1].discoveryState.serverId, SID);
    assert.equal(call[1].discoveryState.state.scanId, 'scan-test');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('V06-SVC-2 service.restore 默认不恢复 extras；可信本地执行端 + 显式 extrasRestore 才在成功后调用', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-v060-svc-'));
  try {
    const extrasCalls = [];
    const restoreExtras = async (a) => { extrasCalls.push(a); return { ok: true, state: 'committed' }; };
    const binding = { machineId: 'm1', systemUuid: 'u1', hostKeyFingerprint: 'SHA256:x' };
    const resolveExtrasRestoreContext = async ({ request }) => ({
      ok: true,
      executionScope: 'local',
      targetRoot: request.requestedTargetRoot,
      plan: {
        targets: request.targets,
        allowCrossServer: request.allowCrossServer,
        mappingApproved: request.mappingApproved,
        overwrite: request.overwrite,
      },
      sourceIdentity: { serverId: SID, binding },
      targetIdentity: { serverId: SID, evidence: binding },
    });
    const svc = createService({
      config: { ...cfg(root), allowUnencryptedPackage: true },
      deps: deps({ restoreExtras, resolveExtrasRestoreContext }),
    });
    const plain = await svc.restore('srv-restore', null, 'C:/pkg.tar', {});
    assert.equal(plain.ok, true);
    assert.equal(extrasCalls.length, 0);
    const withExtras = await svc.restore('srv-restore', null, 'C:/pkg.tar', {
      extrasRestore: { confirm: true, targetRoot: 'C:/stage', selected: ['biz'] },
    });
    assert.equal(withExtras.ok, true);
    assert.equal(withExtras.coreRestored, true);
    assert.equal(extrasCalls.length, 1);
    assert.equal(extrasCalls[0].sourceServerId, SID);
    assert.equal(extrasCalls[0].targetServerId, SID);
    assert.equal(extrasCalls[0].targetRoot, 'C:/stage');
    assert.deepEqual(extrasCalls[0].selected, ['biz']);
    assert.equal(extrasCalls[0].sourceServerId, SID);
    assert.equal(extrasCalls[0].targetServerId, SID);
    assert.equal(extrasCalls[0].sourceIdentity.binding.machineId, 'm1');
    assert.equal(extrasCalls[0].targetIdentity.evidence.machineId, 'm1');
    assert.equal(extrasCalls[0].confirm, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('V06-SVC-3 code_reference 的 Odoo 容器路径映射到宿主机挂载源并计入主备份覆盖', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-v060-svc-'));
  try {
    const addonsHost = '/opt/1panel/apps/odoo/odoo19/data/addons';
    const fixture = {
      ok: true,
      factsComplete: true,
      discoveryWarnings: [],
      instance: {
        odooContainer: '1Panel-odoo-kwnb',
        odooVersion: '19.0',
        dbName: 'tg-odoo',
        addonsPath: addonsHost,
        dataPath: '/opt/1panel/apps/odoo/odoo19/data/data',
        pydepsPath: '/opt/1panel/apps/odoo/odoo19/data/data/.local',
        confPath: '/etc/odoo/odoo.conf',
      },
      runtime: {
        containers: [{
          name: '1Panel-odoo-kwnb',
          image: 'odoo:19.0',
          mounts: [{
            source: addonsHost,
            destination: '/mnt/extra-addons',
          }],
        }],
      },
      facts: {
        fileDeps: [{
          path: '/mnt/extra-addons/tugou_support_center/i18n',
          dataType: 'directory',
          necessity: 'required',
          confidence: 'high',
          service: 'odoo',
          module: 'tugou_support_center',
          source: 'code_reference',
        }],
      },
      probeEntries: [{
        path: '/mnt/extra-addons/tugou_support_center/i18n',
        exists: false,
        readable: false,
        accessible: false,
      }],
    };
    const svc = createService({ config: cfg(root), deps: deps() });
    const res = await svc.scanDiscovery('srv', { legacy: fixture, extraPaths: [] });
    assert.equal(res.ok, true);
    const mappedPath = `${addonsHost}/tugou_support_center/i18n`;
    assert.equal(res.state.candidates.some((c) => c.path.startsWith('/mnt/extra-addons')), false);
    const mapped = res.state.candidates.find((c) => c.path === mappedPath);
    assert.ok(mapped);
    assert.equal(mapped.coverage, 'covered_full');
    assert.ok(mapped.evidence.some((e) => e.type === 'container_path_mapping'
      && e.containerPath === '/mnt/extra-addons/tugou_support_center/i18n'
      && e.hostPath === mappedPath));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('V06-TOOL-1 odoo_backup 新动作路由与确认参数透传，旧 listServers 形状不变', async () => {
  const calls = [];
  const fake = {
    scanDiscovery: async (name, opts) => { calls.push(['scan', name, opts]); return { ok: true }; },
    listDiscovery: async (name) => { calls.push(['list', name]); return { ok: true }; },
    preflightDiscovery: async (name) => { calls.push(['pre', name]); return { ok: true }; },
    governanceAction: async (name, action, payload, opts) => { calls.push(['gov', name, action, payload, opts]); return { ok: true }; },
    applyDiscoveryAutoFill: async (name, opts) => { calls.push(['apply', name, opts]); return { ok: true, preview: true }; },
    test: async () => ({ ok: true }),
  };
  const config = { servers: [{ name: 's', host: '192.0.2.1', port: 22, user: 'root', extraPaths: [] }] };
  const tool = createOdooBackupTool({ config, service: fake });
  await tool.execute({ action: 'scanDiscovery', server: 's', policy: { autoFill: false } });
  await tool.execute({ action: 'listDiscovery', server: 's' });
  await tool.execute({ action: 'preflightDiscovery', server: 's' });
  await tool.execute({ action: 'governanceAction', server: 's', governanceAction: 'exclude', payload: { path: '/x' }, confirm: true });
  await tool.execute({ action: 'applyDiscoveryAutoFill', server: 's', confirm: true, applyToServer: true });
  assert.deepEqual(calls.map((c) => c[0]), ['scan', 'list', 'pre', 'gov', 'apply']);
  assert.equal(calls[3][2], 'exclude');
  assert.equal(calls[3][4].confirm, true);
  assert.equal(calls[3][4].actor, 'agent');
  assert.equal(calls[4][2].applyToServer, true);
  const listed = await tool.execute({ action: 'listServers' });
  assert.deepEqual(Object.keys(listed.servers[0]).sort(), ['extraPaths', 'host', 'name', 'port', 'user']);
});
