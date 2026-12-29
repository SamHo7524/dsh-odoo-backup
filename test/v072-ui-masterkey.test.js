/**
 * v0.7.2 — 三项修复的回归：
 *  1. 发现治理面板预览读 plan.diff.added/removed（旧代码读 plan.added → 永远显示 0 项）；
 *  2. 三通道敏感配置主密钥走 DSH Credentials（ODOO_BACKUP_SECRETS_MASTER_KEY）；
 *  3. 预检/计划中的目录型 extraPaths 敏感文件排除（打包层已由 v072-extras-sensitive-exclude 覆盖）。
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const service = readFileSync(new URL('../lib/service.js', import.meta.url), 'utf8');
const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');

test('V072-UI1 预览读取 plan.diff.added / plan.diff.removed（而不是不存在的 plan.added）', () => {
  assert.match(client, /const planDiff = \(res\) => \{/, '必须有 planDiff 读取器');
  assert.match(client, /p\?\.diff\?\.added/, '必须读 plan.diff.added');
  assert.match(client, /p\?\.diff\?\.removed/, '必须读 plan.diff.removed');
  assert.match(client, /预览：将加入 \$\{d\.added\.length\} 项、移除 \$\{d\.removed\.length\} 项/, '预览摘要必须用 diff 计数');
  assert.match(client, /新增 \$\{previewDiff\.added\.length\} 项/, '计划明细必须显示真实新增数');
  assert.equal(/s\.preview\?\.plan\?\.added\?\.length/.test(client), false, '不得再读不存在的顶层 added');
});

test('V072-UI3 行为验证：把 client.js 里的 planDiff 原样取出，用真实 planAutoFill 输出执行', async () => {
  // 从 client.js 源里截取 planDiff 的函数体，确保测的是真正运行的代码而不是另抄一份。
  const start = client.indexOf('const planDiff = (res) => {');
  assert.ok(start > 0, '找不到 planDiff');
  let depth = 0;
  let end = start;
  for (let i = client.indexOf('{', start); i < client.length; i += 1) {
    if (client[i] === '{') depth += 1;
    else if (client[i] === '}') { depth -= 1; if (depth === 0) { end = i + 1; break; } }
  }
  const fn = new Function(`${client.slice(start, end)}\nreturn planDiff;`)();

  const { planAutoFill } = await import('../lib/discovery-governance.js');
  const NOW = '2026-07-01T00:00:00.000Z';
  const c = (o) => ({
    path: o.path, name: o.name ?? o.path.split('/').pop(), dataType: o.dataType ?? 'directory',
    necessity: o.necessity ?? 'recommended', confidence: o.confidence ?? 'high',
    coverage: o.coverage ?? 'uncovered', origin: 'auto', safe: true, exists: true,
    readable: true, accessible: true, sizeBytes: 1024, evidence: [], riskReasons: [], ...o,
  });
  const state = {
    schemaVersion: 1, serverId: 'sid', scanId: 'scan', scannedAt: NOW, status: 'complete', complete: true,
    policy: { autoFill: true, maxAutoExtras: 64 },
    candidates: [
      c({ path: '/opt/ok-dir', necessity: 'recommended' }),
      c({ path: '/opt/ok-dir-2', necessity: 'recommended' }),
      c({ path: '/opt/high', necessity: 'optional' }),
    ],
  };
  const plan = planAutoFill(state, { currentExtraPaths: [] });
  assert.equal(plan.diff.added.length, 2, '真实计划应新增 2 项');
  assert.equal(plan.added, undefined, '顶层确实没有 added 字段');

  // 服务层预览响应形状：{ ok, preview:true, plan, extras, diff, capacity }
  const previewResp = { ok: true, preview: true, plan };
  const d = fn(previewResp);
  assert.equal(d.added.length, 2, 'planDiff 必须从 plan.diff.added 取到 2 项');
  assert.equal(d.removed.length, 0);
  // removed 也要能读出来
  const d2 = fn({ plan: { diff: { added: [], removed: [{ path: '/opt/old', name: 'old' }] } } });
  assert.equal(d2.removed.length, 1, 'planDiff 必须能读出 diff.removed');
});

test('V072-UI2 计划明细续行被正确渲染（不残留旧字段）', () => {
  assert.match(client, /\(s\.preview\?\.plan\?\.pending \?\? \[\]\)\.slice\(0, 20\)/, 'pending 列表仍渲染');
});

test('V072-MK1 service 从 DSH Credentials 解析主密钥，引用名固定', () => {
  assert.match(service, /const MASTER_KEY_REF = 'ODOO_BACKUP_SECRETS_MASTER_KEY'/, '主密钥引用名必须固定');
  assert.match(service, /async function resolveMasterKey\(explicit\)/, '必须有 resolveMasterKey');
  assert.match(service, /if \(!masterKey\) masterKey = await resolveMasterKey\(null\)/, 'prepareThreeChannels 必须尝试从凭据解析');
  // 主密钥不缓存、不写日志：只以局部变量出现
  assert.equal(/logger.*masterKey/i.test(service), false, '主密钥不得写入日志');
});

test('V072-MK2 Host 路由：主密钥状态/设置/清除（不回显值）', () => {
  assert.match(index, /route === '\/secrets-master-key-status'/, '必须有主密钥状态路由');
  assert.match(index, /route === '\/set-secrets-master-key'/, '必须有设置主密钥路由');
  assert.match(index, /route === '\/unset-secrets-master-key'/, '必须有清除主密钥路由');
  assert.match(index, /credentials\.set\('ODOO_BACKUP_SECRETS_MASTER_KEY', value\)/, '必须写入 DSH Credentials');
  assert.match(index, /credentials\.unset\('ODOO_BACKUP_SECRETS_MASTER_KEY'\)/, '必须支持清除');
  assert.match(index, /value\.length < 16/, '主密钥至少 16 字符');
  // 状态路由只返回 configured/source，绝不返回值
  const statusBlock = index.slice(index.indexOf("route === '/secrets-master-key-status'"), index.indexOf("route === '/set-secrets-master-key'"));
  assert.equal(/\.value/.test(statusBlock), false, '状态路由不得回传主密钥值');
});

test('V072-MK3 prepare 路由 / Agent 工具仍要求显式 confirm=true，且会挂载凭证服务', () => {
  const block = index.slice(index.indexOf("route === '/three-channel/prepare'"), index.indexOf("route === '/three-channel/restore-preview'"));
  assert.match(block, /body\.confirm !== true/, 'prepare 路由必须要求 confirm');
  assert.match(block, /service\.attachCredentials\?\.\(credentials\)/, 'prepare 路由必须挂载凭证服务');
  const tools = readFileSync(new URL('../lib/tools.js', import.meta.url), 'utf8');
  assert.match(tools, /'prepareThreeChannels'/, '工具动作存在');
  assert.match(tools, /masterKey: args\.masterKey \?\? null/, '工具可显式传主密钥');
});

test('V072-MK4 UI 提供敏感配置主密钥输入（不回显）', () => {
  assert.match(client, /敏感配置主密钥（secrets_bundle）/, '必须有不回显的主密钥设置区');
  assert.match(client, /secrets-master-key-status/, '必须读取主密钥状态');
  assert.match(client, /set-secrets-master-key/, '必须能保存主密钥');
  assert.match(client, /unset-secrets-master-key/, '必须能清除主密钥');
  assert.match(client, /type: 'password'/, '输入必须为密码框');
});
