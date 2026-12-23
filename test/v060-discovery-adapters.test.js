import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ADAPTER_PROTOCOL_VERSION,
  BUILTIN_ADAPTERS,
  createAdapterRegistry,
  getBuiltinAdapterMetadata,
  runAdapters,
} from '../lib/discovery-adapters.js';

const NOW = '2026-12-24T00:00:00.000Z';
const SCAN = 'scan-v060-adapters';

function sampleFacts() {
  return {
    hostPaths: [{ path: '/srv/app/conf', dataType: 'config', necessity: 'required', service: 'app' }],
    runtime: {
      containers: [
        {
          name: '1Panel-odoo-kwnb', image: 'odoo:19.0',
          mounts: [
            { source: '/opt/odoo/addons', destination: '/mnt/extra-addons' },
            { source: '/opt/odoo/data', destination: '/var/lib/odoo' },
          ],
        },
        {
          name: 'pg', image: 'postgres:18',
          mounts: [{ source: '/var/lib/postgresql/data', destination: '/var/lib/postgresql/data' }],
        },
      ],
    },
    compose: [{
      name: 'web', project: '/opt/web',
      files: ['/opt/web/docker-compose.yml', '/opt/web/docker-compose.yml.bak.1'],
      dataPaths: ['/opt/web/data'],
    }],
    systemd: {
      units: [{
        name: 'webchat.service', workingDirectory: '/opt/web_cs',
        environmentFiles: ['/root/.hermes/profiles/cs-main/.env'],
      }],
    },
    odoo: {
      instance: {
        odooContainer: '1Panel-odoo-kwnb', dbName: 'tg-odoo',
        addonsPath: '/opt/odoo/addons', dataPath: '/opt/odoo/data',
        confPath: '/opt/odoo/conf/odoo.conf', pydepsPath: '/opt/odoo/addons/requirements',
      },
    },
    postgres: [{
      service: 'postgresql', container: 'pg', dataPath: '/var/lib/postgresql/data',
      databases: [{ name: 'tg-odoo' }, { name: 'odoo19' }],
    }],
    sqlite: [{ path: '/opt/web/query_log.db', service: 'webchat', wal: true, shm: true }],
    openresty: [{
      service: 'openresty', domain: 'www.toogel.cn',
      activeConfigs: ['/opt/1panel/www/conf.d/www.toogel.cn.conf', '/opt/1panel/www/conf.d/www.toogel.cn.conf.bak'],
      certs: ['/www/sites/www.toogel.cn/ssl/fullchain.pem'],
      staticRoots: ['/opt/1panel/www/sites/www.toogel.cn/index'],
    }],
    fileDeps: [{ path: '/root/.cache/huggingface/hub/models--BAAI--bge-base-zh-v1.5', dataType: 'runtime_dependency', reason: 'embedding model dir' }],
    configRefs: [{ file: '/opt/web/config.yaml', key: 'cache_dir', value: '/opt/web/cache' }],
    coverageMap: {
      '/opt/odoo/addons': { level: 'full', evidence: [{ type: 'main_backup', field: 'addons' }] },
      '/opt/web/query_log.db': { level: 'partial', evidence: [{ type: 'sqlite_sidecar_missing', detail: '-wal' }] },
    },
    probes: {
      '/opt/odoo/addons': { exists: true, readable: true, accessible: true },
      '/opt/web/query_log.db': { exists: true, readable: true, accessible: true },
    },
  };
}

test('V06-ADP-1: 内置适配器声明协议元数据（能力、输入输出 schema、错误码）', () => {
  assert.equal(ADAPTER_PROTOCOL_VERSION, '1.0');
  const metadata = getBuiltinAdapterMetadata();
  const ids = metadata.map((m) => m.id);
  for (const expected of ['docker', 'docker-compose', 'systemd', 'odoo', 'postgresql', 'sqlite', 'openresty', 'file-dependencies', 'config-reference']) {
    assert.ok(ids.includes(expected), `missing adapter ${expected}`);
  }
  for (const m of metadata) {
    assert.ok(m.version);
    assert.ok(Array.isArray(m.capabilities) && m.capabilities.length > 0);
    assert.equal(m.inputSchema.type, 'object');
    assert.equal(m.outputSchema.type, 'object');
    assert.ok(Array.isArray(m.errorCodes) && m.errorCodes.length > 0);
  }
  assert.equal(BUILTIN_ADAPTERS.length, metadata.length);
});

test('V06-ADP-2: facts 适配器产出挂载/服务/配置/数据库候选并附来源与证据', () => {
  const result = runAdapters(sampleFacts(), { now: NOW, scanId: SCAN });
  assert.equal(result.protocolVersion, '1.0');
  assert.equal(result.complete, true);
  assert.equal(result.status, 'complete');
  assert.equal(result.scanId, SCAN);
  const byPath = new Map(result.candidates.map((c) => [c.path, c]));
  // Container mount → dataType / service / source / evidence
  const dataMount = result.candidates.find((c) => c.path === '/opt/odoo/data' && c.source === 'docker_mount');
  assert.ok(dataMount, 'docker mount candidate missing');
  assert.equal(dataMount.service, '1Panel-odoo-kwnb');
  assert.ok(dataMount.evidence.some((e) => e.type === 'docker_mount' && e.destination === '/var/lib/odoo'));
  const pgData = result.candidates.find((c) => c.path === '/var/lib/postgresql/data' && c.source === 'docker_mount');
  assert.ok(pgData);
  assert.equal(pgData.dataType, 'database_directory');
  assert.equal(pgData.source, 'docker_mount');
  // Environment file must be marked required/sensitive, WorkingDirectory recommended
  assert.equal(byPath.get('/opt/web_cs').source, 'systemd_working_directory');
  const envFile = byPath.get('/root/.hermes/profiles/cs-main/.env');
  assert.equal(envFile.dataType, 'config');
  assert.equal(envFile.source, 'systemd_environment_file');
  // Odoo helper candidates from config
  assert.ok(byPath.get('/opt/odoo/conf/odoo.conf'));
  assert.ok(byPath.get('/opt/odoo/data/filestore/tg-odoo'));
  // Logical databases: not filesystem paths, not risky, never extra-path material
  const db = byPath.get('database:tg-odoo');
  assert.ok(db);
  assert.equal(db.dataType, 'database');
  assert.equal(db.safe, true);
  assert.equal(db.risk, null);
  assert.equal(db.consistency, 'pg_dump_logical');
  // Config path literal is low confidence and manual only
  const cacheRef = byPath.get('/opt/web/cache');
  assert.equal(cacheRef.confidence, 'low');
  assert.equal(cacheRef.recommendedAction, 'manual-review-only');
  // Every candidate carries adapter metadata + evidence/scannedAt
  for (const c of result.candidates) {
    assert.ok(c.adapterId);
    assert.ok(c.adapterVersion);
    assert.ok(c.source);
    assert.ok(c.scannedAt);
  }
});

test('V06-ADP-3: 不完整扫描置 partial，单适配器抛错被隔离且好适配器结果保留', () => {
  const registry = createAdapterRegistry([
    BUILTIN_ADAPTERS.find((a) => a.id === 'odoo'),
    { id: 'broken', version: '1.0.0', run() { throw new Error('boom'); } },
    { id: 'denied', version: '1.0.0', run() { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; } },
    { id: 'not-app', version: '1.0.0', applicable: () => false, run() { throw new Error('never'); } },
  ]);
  const facts = sampleFacts();
  const result = runAdapters(facts, { registry, now: NOW, scanId: SCAN });
  assert.equal(result.ok, true);
  assert.equal(result.complete, false);
  assert.equal(result.status, 'partial');
  assert.equal(result.candidates.length > 0, true);
  const odoo = result.adapters.find((a) => a.adapterId === 'odoo');
  assert.equal(odoo.status, 'success');
  const broken = result.adapters.find((a) => a.adapterId === 'broken');
  assert.equal(broken.status, 'failed');
  assert.equal(broken.errors[0].code, 'E_ADAPTER_FAILED');
  const denied = result.adapters.find((a) => a.adapterId === 'denied');
  assert.equal(denied.status, 'permission_denied');
  assert.equal(denied.errors[0].code, 'E_PERMISSION_DENIED');
  const notApplicable = result.adapters.find((a) => a.adapterId === 'not-app');
  assert.equal(notApplicable.status, 'not_applicable');
});

test('V06-ADP-4: SQLite 适配器要求在线备份 API 一致性证据；不完整扫描不得判 covered', () => {
  const sqliteOnly = runAdapters({ sqlite: [{ path: '/opt/app/live.db', service: 'app', wal: true, shm: true }] }, { now: NOW, scanId: SCAN });
  assert.equal(sqliteOnly.complete, true);
  const db = sqliteOnly.candidates.find((c) => c.path === '/opt/app/live.db');
  assert.equal(db.dataType, 'sqlite_db');
  assert.equal(db.consistency, 'sqlite_online_backup_api');
  assert.equal(db.coverage, 'unknown');
  assert.ok(db.evidence.some((e) => e.type === 'sqlite_database' && e.method === 'sqlite_online_backup_api' && e.wal === true));

  const partial = runAdapters(sampleFacts(), {
    registry: createAdapterRegistry([BUILTIN_ADAPTERS.find((a) => a.id === 'sqlite'), { id: 'bad', run() { throw new Error('x'); } }]),
    now: NOW, scanId: SCAN,
  });
  assert.equal(partial.complete, false);
  // coverage from coverageMap may say partial/unknown; never promoted to covered_full while incomplete
  const c = partial.candidates.find((x) => x.path === '/opt/web/query_log.db');
  assert.notEqual(c.coverage, 'covered_full');
});

test('V06-ADP-5: OpenResty 只取 active 配置/certs/static，自动过滤 .bak 历史备份', () => {
  const result = runAdapters(sampleFacts(), { now: NOW, scanId: SCAN });
  const paths = result.candidates.map((c) => c.path);
  assert.ok(paths.includes('/opt/1panel/www/conf.d/www.toogel.cn.conf'));
  assert.equal(paths.includes('/opt/1panel/www/conf.d/www.toogel.cn.conf.bak'), false);
  assert.ok(paths.includes('/www/sites/www.toogel.cn/ssl/fullchain.pem'));
  assert.ok(paths.includes('/opt/1panel/www/sites/www.toogel.cn/index'));
  // compose .bak filtered too
  assert.ok(paths.includes('/opt/web/docker-compose.yml'));
  assert.equal(paths.includes('/opt/web/docker-compose.yml.bak.1'), false);
});

test('V06-ADP-6: 同一物理设备/真实路径的候选标记为 duplicate 且指向主候选', () => {
  const facts = {
    runtime: {
      containers: [
        { name: 'a', image: 'app', mounts: [{ source: '/data/app', destination: '/app' }] },
        { name: 'b', image: 'app', mounts: [{ source: '/mnt/data/app', destination: '/app' }] },
      ],
    },
    probes: {
      '/data/app': { exists: true, readable: true, accessible: true, realPath: '/mnt/data/app', physicalId: 'dev8-ino42' },
      '/mnt/data/app': { exists: true, readable: true, accessible: true, realPath: '/mnt/data/app', physicalId: 'dev8-ino42' },
    },
  };
  const result = runAdapters(facts, { now: NOW, scanId: SCAN });
  const dup = result.candidates.find((c) => c.path === '/mnt/data/app');
  const primary = result.candidates.find((c) => c.path === '/data/app');
  assert.ok(dup && primary);
  assert.equal(dup.duplicateOf, '/data/app');
  assert.equal(dup.coverage, 'duplicate');
  assert.equal(primary.duplicateOf, null);
});

test('V06-ADP-7: 覆盖分析接入：已证明完整覆盖标 covered_full，部分覆盖保留 partial 与证据', () => {
  const result = runAdapters(sampleFacts(), { now: NOW, scanId: SCAN });
  const addons = result.candidates.find((c) => c.path === '/opt/odoo/addons');
  assert.equal(addons.coverage, 'covered_full');
  assert.ok(addons.coverageEvidence.some((e) => e.type === 'main_backup'));
  const queryLog = result.candidates.find((c) => c.path === '/opt/web/query_log.db');
  assert.equal(queryLog.coverage, 'covered_partial');
  assert.ok(queryLog.coverageEvidence.some((e) => e.type === 'sqlite_sidecar_missing'));
});

test('V06-ADP-8: 空 facts 时所有内置适配器 not_applicable 且 complete=true', () => {
  const result = runAdapters({}, { now: NOW, scanId: SCAN });
  assert.equal(result.complete, true);
  assert.equal(result.candidates.length, 0);
  assert.equal(result.adapters.every((a) => a.status === 'not_applicable'), true);
});
