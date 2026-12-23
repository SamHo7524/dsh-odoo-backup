import { test } from 'node:test';
import assert from 'node:assert';
import { readFile } from 'node:fs/promises';

const client = await readFile(new URL('../client.js', import.meta.url), 'utf8');
const index = await readFile(new URL('../index.js', import.meta.url), 'utf8');

test('V060-UI-1 发现治理面板接入全部只读/治理路由与显式确认', () => {
  assert.match(client, /'data-testid':\s*'discovery-panel'/);
  for (const route of ['/discovery/list', '/discovery/scan', '/discovery/governance', '/discovery/apply']) {
    assert.ok(client.includes(route), `缺少 UI 路由 ${route}`);
  }
  assert.ok(client.includes('confirm: false'));
  assert.ok(client.includes('confirm: true'));
  assert.ok(client.includes('applyToServer: true'));
  assert.ok(client.includes('额外路径发现与治理'));
  assert.ok(client.includes('重新扫描'));
});

test('V060-UI-2 恢复额外路径默认关闭，勾选才发送 extrasRestore', () => {
  assert.match(client, /useState\(false\);\s*\n\s*const \[extrasTargetRoot/);
  assert.match(client, /\.\.\.\(restoreExtras \? \{\s*\n\s*extrasRestore: \{\s*\n\s*confirm: true,/);
  assert.ok(client.includes('pre.extrasInPackage'));
  assert.ok(client.includes('恢复包内额外路径（extraPaths，默认不恢复）'));
  assert.ok(index.includes("body.extrasRestore.confirm === true"));
  assert.ok(index.includes('extrasInPackage:'));
});

test('V060-UI-3 新增发现/恢复接口不引入 TOOGEL 生产硬编码', async () => {
  for (const name of ['discovery-adapters.js', 'discovery-governance.js', 'discovery-manifest.js',
    'discovery-model.js', 'discovery-preflight.js', 'discovery-store.js', 'extras-restore.js']) {
    const src = await readFile(new URL(`../lib/${name}`, import.meta.url), 'utf8');
    for (const forbidden of ['toogel', '47.121.205.143', 'tg-odoo', 'tugenix', '189.105.65.231']) {
      assert.equal(src.toLowerCase().includes(forbidden.toLowerCase()), false, `${name} 含 ${forbidden}`);
    }
  }
});
