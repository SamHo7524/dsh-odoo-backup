import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const client = await readFile(new URL('../client.js', import.meta.url), 'utf8');
const index = await readFile(new URL('../index.js', import.meta.url), 'utf8');
const tools = await readFile(new URL('../lib/tools.js', import.meta.url), 'utf8');

test('V061-UI-1 界面明确禁用并说明远端 extras 暂不可用，不承诺写入远端路径', () => {
  assert.match(client, /type: 'checkbox', checked: restoreExtras, disabled: true/);
  assert.ok(client.includes('v0.6.1 暂不可用'));
  assert.ok(client.includes('v0.6.1 暂不提供远端 extraPaths 恢复'));
  assert.equal(client.includes('按 MANIFEST 记录的额外路径写入备份时的原绝对路径'), false);
  assert.ok(client.includes('核心数据库与 filestore 的恢复不受影响'));
});

test('V061-UI-2 工具描述与 HTTP/工具路由不静默吞掉 extras 请求，统一交 service fail-closed', () => {
  assert.ok(tools.includes('远端 extraPaths 恢复暂不可用'));
  assert.ok(tools.includes('args.extrasRestore ? { extrasRestore: args.extrasRestore } : {}'));
  assert.ok(index.includes('body.extrasRestore ? { extrasRestore: body.extrasRestore } : {}'));
  assert.ok(index.includes('body.extrasRestore.confirm === true'));
});
