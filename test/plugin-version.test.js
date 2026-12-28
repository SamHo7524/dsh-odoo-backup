/**
 * v0.6.4 — 设置页显示「实际使用的版本」回归测试。
 *
 * 覆盖：
 *  - Host 路由 GET /odoo-backup/version 返回加载插件 package.json 的版本；
 *  - 客户端 PKG_VERSION 与 package.json 同步（防止发布时漂移）；
 *  - 设置页真实渲染出现版本徽标（v0.6.4），并包含 data-testid="plugin-version"。
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { PLUGIN_VERSION } from '../index.js';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const clientSrc = readFileSync(new URL('../client.js', import.meta.url), 'utf8');

test('VER-1 Host PLUGIN_VERSION 来自加载的 package.json，且与 package.json 一致', () => {
  assert.equal(typeof PLUGIN_VERSION, 'string');
  assert.match(PLUGIN_VERSION, /^\d+\.\d+\.\d+/);
  assert.equal(PLUGIN_VERSION, pkg.version, 'PLUGIN_VERSION 必须等于 package.json 版本');
});

test('VER-2 client.js 编译期兜底 PKG_VERSION 与 package.json 同步', () => {
  const m = clientSrc.match(/const PKG_VERSION = '([^']+)'/);
  assert.ok(m, 'client.js 必须定义 PKG_VERSION');
  assert.equal(m[1], pkg.version, 'PKG_VERSION 必须与 package.json 版本一致');
});

test('VER-3 Host 路由 /version 返回 { ok:true, version }，且受同源校验', () => {
  const hostSrc = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  assert.match(hostSrc, /if \(route === '\/version'\)/, '必须存在 /version 路由');
  assert.match(hostSrc, /pluginVersion: PLUGIN_VERSION/, 'handler 必须收到 pluginVersion');
  assert.match(hostSrc, /return send\(200, \{ ok: true, version \}\)/, '必须返回 ok + version');
});

test('VER-4 真实渲染设置页显示版本徽标 v<version>', (t) => {
  // 解析 react：优先 DSH profile，其次工作区前端 node_modules
  const candidates = [
    process.env.DSH_PROFILE_DIR,
    process.env.USERPROFILE ? join(process.env.USERPROFILE, '.dsh', 'profiles', 'desktop') : null,
    'F:/Documents/DSH/电费管理系统/park-electricity/frontend',
  ].filter(Boolean);
  let React, renderToStaticMarkup;
  for (const p of candidates) {
    const pkgFile = join(p, 'package.json');
    if (!existsSync(pkgFile)) continue;
    try {
      const req = createRequire(pkgFile);
      React = req('react');
      ({ renderToStaticMarkup } = req('react-dom/server'));
      if (React && renderToStaticMarkup) break;
    } catch { /* next */ }
  }
  if (!React || !renderToStaticMarkup) { t.skip('无法解析 react/react-dom/server'); return; }

  let registered;
  const win = { __ModuleLoader__: { load: (d) => { registered = d; } }, prompt: () => null, confirm: () => true, setTimeout: () => 0 };
  const realST = global.setTimeout, realCT = global.clearTimeout;
  global.setTimeout = () => 0; global.clearTimeout = () => {};
  try { new Function('window', 'fetch', clientSrc)(win, async () => ({ json: async () => ({ ok: true }) })); }
  finally { global.setTimeout = realST; global.clearTimeout = realCT; }

  const snapshot = { value: { servers: [] } };
  const scope = { getSnapshot: () => snapshot, getServerSnapshot: () => snapshot, subscribe: () => () => {}, set: async () => {} };
  const forms = { get: () => scope, describe: () => ({ getSnapshot: () => ({ view: { namespaces: [{ ns: 'odoo-backup' }] } }) }) };
  const testReact = { ...React, useSyncExternalStore: (s, g) => React.useSyncExternalStore(s, g, g) };
  let reg = null;
  const ctx = {
    reflect: { get: () => ({ bind: () => (k) => k }) },
    get: (n) => (n === 'configForms' ? forms : undefined),
    effect: (fn) => fn() ?? (() => {}),
    slots: { inject: (k, cb) => { cb(); return () => {}; }, register: (o, c) => { reg = { o, c }; return () => {}; } },
  };
  registered.factory((n) => { if (n === 'react') return testReact; throw new Error('unknown ' + n); }).apply(ctx);
  const html = renderToStaticMarkup(React.createElement(reg.c, reg.o.inject?.() ?? {}));
  assert.match(html, /data-testid="plugin-version"/, '设置页必须渲染版本徽标容器');
  assert.ok(html.includes(`v${pkg.version}`), `设置页必须显示 v${pkg.version}`);
});
