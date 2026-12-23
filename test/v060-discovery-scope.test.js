import test from 'node:test';
import assert from 'node:assert/strict';
import { runAdapters, deriveDiscoveryScope } from '../lib/discovery-adapters.js';
import { parseDiscoveryFacts, deriveDiscoveryFacts } from '../lib/discovery/facts.js';
import { planAutoFill } from '../lib/discovery-governance.js';
import { normalizeCandidate } from '../lib/discovery-model.js';

const NOW = '2026-12-24T01:00:00.000Z';

function sampleFacts() {
  return {
    odoo: { instance: {
      odooContainer: '1Panel-odoo-kwnb', dbName: 'tg-odoo',
      addonsPath: '/opt/1panel/apps/odoo/odoo19/data/addons',
      dataPath: '/opt/1panel/apps/odoo/odoo19/data/data',
      confPath: '/opt/1panel/apps/odoo/odoo19/data/conf/odoo.conf',
      pydepsPath: '/opt/1panel/apps/odoo/odoo19/data/data/.local',
    } },
    addonUrls: [{ file: '/opt/addons/chatbot_ai_hermes/models/step.py', line: 25, url: 'https://www.toogel.cn/webchat/api/chat' }],
    hostPaths: [
      { path: '/opt/web_cs', dataType: 'application', necessity: 'recommended', confidence: 'medium', source: 'host_inventory' },
      { path: '/root/.hermes', dataType: 'application', necessity: 'optional', confidence: 'low', source: 'host_inventory' },
      { path: '/opt/attendance', dataType: 'application', necessity: 'optional', confidence: 'low', source: 'host_inventory' },
      { path: '/var/spool/cron', dataType: 'application', necessity: 'optional', confidence: 'low', source: 'host_inventory' },
    ],
    runtime: { containers: [
      { name: '1Panel-odoo-kwnb', image: 'odoo:19.0', mounts: [
        { source: '/opt/1panel/apps/odoo/odoo19/data/addons', destination: '/mnt/extra-addons' },
        { source: '/opt/1panel/apps/odoo/odoo19/data/conf/odoo.conf', destination: '/etc/odoo/odoo.conf' },
      ] },
      { name: '1Panel-postgresql-3eaO', image: 'postgres:18.4-alpine', mounts: [
        { source: '/opt/1panel/apps/postgresql/postgresql/data', destination: '/var/lib/postgresql/data' },
      ] },
      { name: 'attendance', image: 'python:3.14.0', mounts: [
        { source: '/root/attendance-system', destination: '/app' },
      ] },
      { name: '1Panel-openresty-OI6y', image: '1panel/openresty:1.31', mounts: [
        { source: '/opt/1panel/www', destination: '/www' },
      ] },
    ] },
    systemd: { units: [
      { name: 'webchat.service', workingDirectory: '/opt/web_cs', environmentFile: '/root/.hermes/profiles/cs-main/.env' },
      { name: 'socat-odoo-proxy.service', workingDirectory: '/opt/proxy', environmentFile: '' },
      { name: 'attendance.service', workingDirectory: '/opt/attendance', environmentFile: '' },
    ] },
    postgres: [{ service: '1Panel-postgresql-3eaO', container: '1Panel-postgresql-3eaO', dataPath: '/opt/1panel/apps/postgresql/postgresql/data', databases: [{ name: 'tg-odoo' }] }],
    openresty: [
      { service: 'openresty', domain: 'www.toogel.cn', activeConfigs: ['/opt/1panel/www/conf.d/www.toogel.cn.conf'], certs: ['/opt/1panel/www/sites/www.toogel.cn/ssl/fullchain.pem'], staticRoots: ['/opt/1panel/apps/openresty/openresty/root', '/opt/1panel/www/sites/www.toogel.cn/index'], proxyTargets: ['http://172.18.0.3:8069', 'http://127.0.0.1:8766/'] },
      { service: 'openresty', domain: 'kq.toogel.cn', activeConfigs: ['/opt/1panel/www/conf.d/kq.toogel.cn.conf'], certs: [], staticRoots: [], proxyTargets: ['http://172.18.0.4:5000'] },
      { service: 'openresty', domain: 'odoo20-loopback', activeConfigs: ['/opt/1panel/www/stream.d/odoo20-loopback.conf'], certs: [], staticRoots: [], proxyTargets: ['172.28.0.3:8069'] },
    ],
    sqlite: [
      { path: '/opt/web_cs/query_log.db', service: 'web_cs', active: true, wal: true, shm: true, bytes: 100 },
      { path: '/opt/attendance/app.db', service: 'attendance', active: true, wal: false, shm: false, bytes: 100 },
    ],
    fileDeps: [{ path: '/root/Documents/Obsidian Vault/01-客服知识库/assets', dataType: 'directory', necessity: 'recommended', confidence: 'low', service: 'source-reference', module: 'chatbot_ai_hermes', source: 'code_reference' }],
    configRefs: [
      { file: '/opt/web_cs/server.py', key: 'kb_root', value: '/root/Documents/Obsidian Vault/01-客服知识库' },
      { file: '/opt/attendance/config.yaml', key: 'cache', value: '/opt/attendance/cache' },
    ],
    probes: {
      '/opt/web_cs': { exists: true, readable: true, accessible: true },
      '/root/.hermes': { exists: true, readable: true, accessible: true },
      '/opt/attendance': { exists: true, readable: true, accessible: true },
    },
  };
}

test('V06-SCOPE-1: parse 采集解析 proxy_pass / addonUrls，并对重复 OpenResty 文件去重', () => {
  const out = [
    '===OPENRESTY===',
    'OCFG\t/opt/www/conf.d/site.conf',
    'OCFG\t/opt/www/conf.d/site.conf',
    'OLINE\t/opt/www/conf.d/site.conf\t10:server_name www.example.com;',
    'OLINE\t/opt/www/conf.d/site.conf\t12:proxy_pass http://127.0.0.1:8766/;',
    'OLINE\t/opt/www/conf.d/site.conf\t13:proxy_pass http://127.0.0.1:8069;',
    '===ADDON_URLS===',
    "AURL\t/opt/addons/m/x.py:25: HERMES_URL = 'https://www.toogel.cn/webchat/api/chat'",
    'AURL\t/opt/addons/m/x.py:30: https://www.toogel.cn/webchat/api/chat',
    '===FACTS_RC=0===',
  ].join('\n');
  const parsed = parseDiscoveryFacts(out);
  assert.equal(parsed.openresty.length, 1);
  assert.deepEqual(parsed.openresty[0].proxyTargets, ['http://127.0.0.1:8766/', 'http://127.0.0.1:8069']);
  assert.equal(parsed.addonUrls.length, 1);
  assert.equal(parsed.addonUrls[0].url, 'https://www.toogel.cn/webchat/api/chat');
  const facts = deriveDiscoveryFacts(parsed, { runtime: null });
  assert.deepEqual(facts.openresty[0].proxyTargets, ['http://127.0.0.1:8766/', 'http://127.0.0.1:8069']);
  assert.equal(facts.addonUrls.length, 1);
});

test('V06-SCOPE-2: 只保留与当前 Odoo/自建模块有事实关联的服务与路径，排除无关业务', () => {
  const facts = sampleFacts();
  const scope = deriveDiscoveryScope(facts);
  assert.ok(scope.hasEvidence);
  assert.deepEqual([...scope.relatedUnitNames].sort(), ['socat-odoo-proxy.service', 'webchat.service']);
  assert.deepEqual([...scope.linkedRoots].sort(), ['/opt/proxy', '/root/.hermes', '/opt/web_cs'].sort());
  assert.deepEqual([...scope.relatedDomains], ['www.toogel.cn']);
  assert.ok(scope.relatedContainers.has('1Panel-odoo-kwnb'));
  assert.ok(scope.relatedContainers.has('1Panel-postgresql-3eaO'));
  assert.equal(scope.relatedContainers.has('attendance'), false);

  const result = runAdapters(facts, { now: NOW, scanId: 'scope' });
  const by = new Map(result.candidates.map((c) => [c.path, c]));
  const included = (p) => assert.equal(by.get(p)?.excluded, false, `${p} should be included`);
  const excluded = (p, reason) => {
    assert.equal(by.get(p)?.excluded, true, `${p} should be excluded`);
    assert.equal(by.get(p)?.exclusionReason, reason);
  };
  included('/opt/web_cs');
  included('/root/.hermes');
  included('/opt/web_cs/query_log.db');
  included('/opt/1panel/www/conf.d/www.toogel.cn.conf');
  included('/opt/1panel/www/sites/www.toogel.cn/index');
  included('/opt/1panel/apps/odoo/odoo19/data/conf/odoo.conf');
  included('/root/Documents/Obsidian Vault/01-客服知识库');
  excluded('/var/spool/cron', 'unrelated_host_process_root');
  excluded('/opt/attendance', 'unrelated_systemd_service');
  excluded('/root/attendance-system', 'unrelated_container_mount');
  excluded('/opt/1panel/www/conf.d/kq.toogel.cn.conf', 'unrelated_openresty_site');
  excluded('/opt/1panel/www/stream.d/odoo20-loopback.conf', 'unrelated_openresty_site');
  excluded('/opt/1panel/apps/postgresql/postgresql/data', 'db_physical_redundant_logical_dump');
  excluded('/opt/attendance/app.db', 'unrelated_sqlite_root');
  excluded('/opt/attendance/cache', 'unrelated_config_reference');
  assert.equal(by.has('/opt/1panel/apps/openresty/openresty/root'), false);
});

test('V06-SCOPE-3: 无 addonUrls 证据的旧 facts 不做范围剔除（兼容）', () => {
  const facts = sampleFacts();
  delete facts.addonUrls;
  const scope = deriveDiscoveryScope(facts);
  assert.equal(scope.hasEvidence, false);
  const result = runAdapters(facts, { now: NOW, scanId: 'legacy' });
  const cron = result.candidates.find((c) => c.path === '/var/spool/cron');
  assert.equal(cron.excluded, false);
});

test('V06-SCOPE-4: 活动 SQLite 不进入自动 extraPaths，必须走在线备份 API 人工处理', () => {
  const c = normalizeCandidate({
    path: '/opt/web_cs/query_log.db', name: '', dataType: 'sqlite_db', necessity: 'required',
    confidence: 'high', source: 'sqlite_discovery', origin: 'auto', safe: true,
    exists: true, readable: true, accessible: true, coverage: 'uncovered',
    evidence: [{ type: 'sqlite_database', active: true, wal: true, method: 'sqlite_online_backup_api' }],
  }, { now: NOW, scanId: 's' });
  const plan = planAutoFill({ candidates: [c], policy: {} }, { now: NOW, currentExtraPaths: [] });
  assert.equal(plan.extras.length, 0);
  assert.ok(plan.pending.some((p) => p.path === '/opt/web_cs/query_log.db' && p.reason === 'sqlite_online_backup_required'));
});
