import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildDiscoveryFactsScript,
  parseDiscoveryFacts,
  deriveDiscoveryFacts,
  buildCollectorInput,
  isServiceRoot,
} from '../lib/discovery/facts.js';
import { scanExternalDeps } from '../lib/discovery/index.js';

const FACTS_SAMPLE = [
  '===PROC_CWD===',
  '100\t/opt/web_cs',
  '101\t/',
  '===COMPOSE===',
  'CFILE\tmyapp\t/opt/myapp/docker-compose.yml',
  'CLINE\t/opt/myapp/docker-compose.yml\t12:      - /srv/myapp-data:/data',
  'CLINE\t/opt/myapp/docker-compose.yml\t15:      source: /srv/other',
  '===SQLITE===',
  'SQLITE\t/opt/web_cs/query_log.db\t4096\t1\t1\t0',
  '===PGDB===',
  'PGDB\tpg1\ttg-odoo',
  '===OPENRESTY===',
  'OCFG\t/opt/1panel/www/conf.d/site.conf',
  'OLINE\t/opt/1panel/www/conf.d/site.conf\t10:    server_name example.com;',
  'OLINE\t/opt/1panel/www/conf.d/site.conf\t11:    ssl_certificate /www/sites/example.com/ssl/fullchain.pem;',
  'OLINE\t/opt/1panel/www/conf.d/site.conf\t12:    root /www/sites/example.com/index;',
  '===FILE_DEPS===',
  "FDEP\t/opt/addons/mod/models/x.py:12:'/root/Documents/KB/assets'",
  'FDEP\t/opt/addons/mod/models/y.py:20:"/mnt/extra-addons/foo/bar"',
  '===FACTS_RC=0===',
].join('\n');

test('V06-FACTS-1 通用只读采集脚本：无业务主机/目录硬编码且无可写操作', () => {
  const script = buildDiscoveryFactsScript();
  assert.doesNotMatch(script, /\/opt\/web_cs|\/root\/\.hermes|\/root\/Documents|tugenix|toogel|tg-odoo/i);
  assert.doesNotMatch(script, /rm -rf|mkfs|sed -i|\btee\b|(?:^|[^>])>{1,2}\s*\/(?!dev\/null)/);
  assert.match(script, /===FACTS_RC=0===/);
});

test('V06-FACTS-2 解析并映射事实：进程 cwd / compose / sqlite / postgres / openresty / 源码线索', () => {
  const parsed = parseDiscoveryFacts(FACTS_SAMPLE, {
    openrestyMappings: [{ container: '/www', host: '/opt/1panel/www' }],
  });
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.processCwds, [
    { pid: 100, cwd: '/opt/web_cs' },
    { pid: 101, cwd: '/' },
  ]);
  assert.equal(parsed.compose.length, 1);
  assert.equal(parsed.compose[0].project, 'myapp');
  assert.deepEqual(parsed.compose[0].dataPaths.map((d) => d.path), ['/srv/myapp-data', '/srv/other']);
  assert.deepEqual(parsed.sqlite, [{ path: '/opt/web_cs/query_log.db', bytes: 4096, active: true, wal: true, shm: false }]);
  assert.deepEqual(parsed.postgres, [{ container: 'pg1', databases: [{ name: 'tg-odoo' }] }]);
  assert.equal(parsed.openresty.length, 1);
  assert.equal(parsed.openresty[0].domain, 'example.com');
  assert.deepEqual(parsed.openresty[0].certs, ['/opt/1panel/www/sites/example.com/ssl/fullchain.pem']);
  assert.deepEqual(parsed.openresty[0].staticRoots, ['/opt/1panel/www/sites/example.com/index']);
  assert.equal(parsed.openresty[0].valid, true);
  assert.deepEqual(parsed.fileDeps.map((d) => d.path), ['/root/Documents/KB/assets', '/mnt/extra-addons/foo/bar']);
});

test('V06-FACTS-3 缺少结束标记视为采集失败，不能返回空报告冒充成功', () => {
  const r = parseDiscoveryFacts('===PROC_CWD===\n1\t/opt/a\n');
  assert.equal(r.ok, false);
  assert.match(r.reason, /FACTS_RC/);
});

test('V06-FACTS-4 deriveDiscoveryFacts：服务根/挂载 derive postgres/addons 映射与过滤', () => {
  const parsed = parseDiscoveryFacts(FACTS_SAMPLE, {
    openrestyMappings: [{ container: '/www', host: '/opt/1panel/www' }],
  });
  const facts = deriveDiscoveryFacts(parsed, {
    roots: ['/opt/web_cs', '/', '/proc'],
    addonsRoots: ['/opt/addons'],
    addonsContainerPath: '/mnt/extra-addons',
    runtime: {
      containers: [
        { name: 'odoo', image: 'odoo:19', mounts: [{ source: '/opt/odoo-data', destination: '/var/lib/odoo' }] },
        { name: 'appdb', image: 'postgres:18', mounts: [{ source: '/opt/pgdata', destination: '/var/lib/postgresql/data' }] },
      ],
    },
  });
  assert.deepEqual(facts.hostPaths.map((h) => h.path), ['/opt/web_cs']);
  assert.equal(facts.hostPaths[0].confidence, 'medium');
  assert.equal(facts.hostPaths[0].source, 'host_inventory');
  assert.equal(facts.compose[0].name, 'myapp');
  assert.deepEqual(facts.compose[0].dataPaths.map((d) => d.path), ['/srv/myapp-data', '/srv/other']);
  assert.deepEqual(facts.sqlite.map((s) => ({ path: s.path, service: s.service, active: s.active })), [
    { path: '/opt/web_cs/query_log.db', service: 'web_cs', active: true },
  ]);
  assert.deepEqual(facts.postgres, [{
    service: 'appdb',
    container: 'appdb',
    dataPath: '/opt/pgdata',
    databases: [],
  }]);
  // 容器内 /mnt/extra-addons/... 映射到宿主机 addons 并作为 addons 本体过滤掉；其余源码线索保留为低置信
  assert.deepEqual(facts.fileDeps.map((d) => d.path), ['/root/Documents/KB/assets']);
  assert.equal(facts.fileDeps[0].confidence, 'low');
  assert.equal(facts.fileDeps[0].source, 'code_reference');
  assert.deepEqual(facts.openresty[0].certs, ['/opt/1panel/www/sites/example.com/ssl/fullchain.pem']);
});

test('V06-FACTS-5 isServiceRoot 排除系统根与运行时大目录，保留真实服务根', () => {
  for (const p of ['/', '/opt', '/usr', '/proc', '/root', '/root/.cache', '/root/.hermes/tools', '/root/.hermes/cache', '/root/.hermes/state-snapshots']) {
    assert.equal(isServiceRoot(p), false, p);
  }
  assert.equal(isServiceRoot('/opt/web_cs'), true);
  assert.equal(isServiceRoot('/root/.hermes'), true);
  assert.equal(isServiceRoot('/srv/app'), true);
});

test('V06-FACTS-8 仅由进程 cwd 发现的根为低置信 optional（不自动填充），声明根仍为中等置信', () => {
  const parsed = parseDiscoveryFacts(FACTS_SAMPLE, {
    openrestyMappings: [{ container: '/www', host: '/opt/1panel/www' }],
  });
  const fromProcess = deriveDiscoveryFacts(parsed, { roots: [] });
  assert.deepEqual(fromProcess.hostPaths.map((h) => h.path), ['/opt/web_cs']);
  assert.equal(fromProcess.hostPaths[0].confidence, 'low');
  assert.equal(fromProcess.hostPaths[0].necessity, 'optional');
  assert.equal(fromProcess.hostPaths[0].recommendedAction, 'manual-review-only');
  const declared = deriveDiscoveryFacts(parsed, { roots: ['/opt/web_cs'] });
  assert.equal(declared.hostPaths[0].confidence, 'medium');
  assert.equal(declared.hostPaths[0].necessity, 'recommended');
  assert.equal(declared.hostPaths[0].recommendedAction, 'review-and-backup');
});

test('V06-FACTS-6 buildCollectorInput：只输出真实推导的路径，不硬编码业务目录', () => {
  const input = buildCollectorInput({
    roots: ['/opt/web_cs'],
    addonsRoots: ['/opt/odoo/addons'],
    openrestyDirs: ['/opt/openresty/conf.d'],
    openrestyMappings: [{ container: '/www', host: '/opt/openresty/www' }],
    processes: [{ pid: 100 }, { pid: 0 }],
    postgres: [{ container: 'appdb', superUser: 'postgres' }],
  });
  assert.match(input, /^ROOT\t\/opt\/web_cs$/m);
  assert.match(input, /^ADDONS\t\/opt\/odoo\/addons$/m);
  assert.match(input, /^OPENRESTY\t\/opt\/openresty\/conf\.d$/m);
  assert.match(input, /^OMAP\t\/www\t\/opt\/openresty\/www$/m);
  assert.match(input, /^PID\t100$/m);
  assert.doesNotMatch(input, /PID\t0/);
  assert.match(input, /^PG\tappdb\tpostgres$/m);
  assert.doesNotMatch(input, /toogel|tugenix|tg-odoo|\.hermes|web_cs/i.test(input.replace('/opt/web_cs', '')) ? /./ : /^$/);
});

test('V06-FACTS-7 全链路只读扫描返回结构与存在性探针覆盖事实路径', async () => {
  const calls = [];
  const exec = async (server, script, opts = {}) => {
    calls.push({ script, stdin: opts.stdin ?? '' });
    if (script.includes('PROBE_RC=')) {
      const paths = String(opts.stdin ?? '').split('\n').flatMap((l) => l.split('\t')).filter((s) => s.startsWith('/'));
      return { code: 0, stdout: `${[...new Set(paths)].map((p) => `P\t1\t1024\t1\t${p}`).join('\n')}\nPROBE_RC=0\n`, stderr: '' };
    }
    if (script.includes('===FACTS_RC=0===')) return { code: 0, stdout: FACTS_SAMPLE, stderr: '' };
    if (script.includes('===RUNTIME_RC=0===')) {
      return {
        code: 0,
        stdout: [
          '===DOCKER===',
          'odoo|odoo:19|Up 1 day',
          'appdb|postgres:18|Up 1 day',
          '1Panel-openresty-OI6y|1panel/openresty:1.31|Up 1 day',
          '===MOUNTS===',
          'appdb\t/opt/pgdata=>/var/lib/postgresql/data',
          '1Panel-openresty-OI6y\t/opt/1panel/www=>/www',
          '===ENVKEYS===',
          '===WORKDIR===',
          '===PORTS===',
          '===PROCS===',
          '===RUNTIME_RC=0===',
        ].join('\n'),
        stderr: '',
      };
    }
    if (script.includes('===SYSTEMD_RC=0===')) {
      return {
        code: 0,
        stdout: [
          '===UNITS===',
          'sample.service loaded active running Sample',
          '===CAT===',
          '###UNIT:sample.service',
          'WorkingDirectory=/opt/web_cs',
          'EnvironmentFile=/opt/web_cs/.env',
          '===ENABLED===',
          'sample.service\tenabled',
          '===SYSTEMD_RC=0===',
        ].join('\n'),
        stderr: '',
      };
    }
    if (script.includes('===ODOO_RC=0===')) return { code: 0, stdout: '===MODULES===\n===CONFPARAMS===\n===ODOO_RC=0===\n', stderr: '' };
    if (script.includes('===CONFIG_RC=0===')) return { code: 0, stdout: '===ENVKEYS===\n===PATHLIT===\n===URL===\n===CONFIG_RC=0===\n', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const instance = {
    odooContainer: 'odoo', odooVersion: '19.0', dbName: 'tg-odoo', pgContainer: 'appdb', pgSuperUser: 'postgres',
    addonsPath: '/opt/odoo/addons', dataPath: '/opt/odoo/data', pydepsPath: '/opt/odoo/data/.local', confPath: '/etc/odoo/odoo.conf',
  };
  const r = await scanExternalDeps({
    server: { name: 'srv', host: '192.0.2.10' },
    exec,
    discoverInstance: async () => ({ instances: [instance], found: true }),
  });
  assert.equal(r.ok, true);
  assert.equal(r.factsComplete, true, JSON.stringify(r.factsWarnings));
  assert.equal(r.facts.compose[0].name, 'myapp');
  assert.equal(r.facts.postgres[0].dataPath, '/opt/pgdata');
  assert.equal(r.facts.sqlite[0].path, '/opt/web_cs/query_log.db');
  assert.deepEqual(r.facts.openresty[0].certs, ['/opt/1panel/www/sites/example.com/ssl/fullchain.pem']);
  const probeCall = calls.find((c) => c.script.includes('PROBE_RC='));
  assert.ok(probeCall);
  assert.match(probeCall.stdin, /\/opt\/web_cs\/query_log\.db/);
  assert.match(probeCall.stdin, /\/opt\/1panel\/www\/conf\.d\/site\.conf/);
  for (const c of calls) {
    assert.doesNotMatch(c.script, /rm -rf|mkfs|sed -i|\btee\b/);
  }
});
