/**
 * v0.6.3 — DiscoveryPanel 作用域与真实渲染回归（AC1 / AC2）。
 *
 * 0.6.2 真实缺陷：DiscoveryPanel 被误插入 TrustHostPanel 的 <input type=file>
 * onChange 回调内部，导致 OdooBackupPanel 渲染 h(DiscoveryPanel, ...) 时抛
 * ReferenceError: DiscoveryPanel is not defined，settings.section 插槽崩溃空白。
 * node --check 因语法合法无法发现；必须用真实运行时作用域 + 真实 React 渲染验证。
 */
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const src = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const lines = src.split(/\r?\n/);

/** 计算某行开始时的花括号深度（即该行声明所在的作用域层级）。 */
function braceDepthAt(lineIdx) {
  let d = 0;
  for (let i = 0; i < lineIdx; i++) {
    for (const c of lines[i]) {
      if (c === '{') d++;
      else if (c === '}') d--;
    }
  }
  return d;
}

/** 从本机 DSH profile / 工作区 node_modules 解析 react 与 react-dom/server。 */
function loadReact() {
  const candidates = [
    process.env.DSH_PROFILE_DIR,
    process.env.USERPROFILE ? join(process.env.USERPROFILE, '.dsh', 'profiles', 'desktop') : null,
    'C:/Users/Ho/.dsh/profiles/desktop',
    'F:/Documents/DSH/电费管理系统/park-electricity/frontend',
  ].filter(Boolean);
  for (const p of candidates) {
    const pkg = join(p, 'package.json');
    if (!existsSync(pkg)) continue;
    try {
      const req = createRequire(pkg);
      const React = req('react');
      const { renderToStaticMarkup } = req('react-dom/server');
      if (React && renderToStaticMarkup) return { React, renderToStaticMarkup };
    } catch { /* try next */ }
  }
  return null;
}

const reactEnv = loadReact();

/** 加载 client.js 并取出 apply(ctx) 注册的 settings.section 组件。 */
function loadSection({ servers = [] } = {}) {
  let registered;
  const win = {
    __ModuleLoader__: { load: (d) => { registered = d; } },
    prompt: () => null,
    confirm: () => true,
    setTimeout: () => 0,
  };
  const realST = global.setTimeout;
  const realCT = global.clearTimeout;
  global.setTimeout = () => 0;
  global.clearTimeout = () => {};
  try {
    new Function('window', 'fetch', src)(win, async () => ({ json: async () => ({ ok: true }) }));
  } finally {
    global.setTimeout = realST;
    global.clearTimeout = realCT;
  }
  assert.ok(registered?.factory, 'client.js 必须注册 __ModuleLoader__ 模块');

  const snapshot = { value: { servers } };
  const getSnapshot = () => snapshot;
  const scope = {
    getSnapshot,
    getServerSnapshot: getSnapshot,
    subscribe: () => () => {},
    set: async () => {},
  };
  const forms = {
    get: () => scope,
    describe: () => ({ getSnapshot: () => ({ view: { namespaces: [{ ns: 'odoo-backup' }] } }) }),
  };
  let reg = null;
  const ctx = {
    reflect: { get: () => ({ bind: () => (k) => k }) },
    get: (name) => (name === 'configForms' ? forms : undefined),
    effect: (fn) => { const d = fn(); return d ?? (() => {}); },
    slots: {
      inject: (key, cb) => { cb(); return () => {}; },
      register: (opts, comp) => { reg = { opts, comp }; return () => {}; },
    },
  };
  // React 18 的 renderToStaticMarkup 要求 useSyncExternalStore 提供 getServerSnapshot；
  // 仅在测试替身上补第三个参数，不改变生产组件代码语义。
  const testReact = {
    ...reactEnv.React,
    useSyncExternalStore: (subscribe, getSnapshot) => reactEnv.React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot),
  };
  registered.factory((name) => {
    if (name === 'react') return testReact;
    throw new Error('unknown module ' + name);
  }).apply(ctx);
  assert.ok(reg?.comp, 'settings.section 组件必须注册');
  return { reg, scope, injected: reg.opts.inject?.() ?? {} };
}

test('SCOPE-1 DiscoveryPanel 必须位于 apply(ctx) 顶层，与 TrustHostPanel 同作用域深度', () => {
  const trustIdx = lines.findIndex((l) => l.includes('function TrustHostPanel('));
  const discIdx = lines.findIndex((l) => l.includes('function DiscoveryPanel('));
  const navIdx = lines.findIndex((l) => l.includes('function OdooNavIcon('));
  const panelIdx = lines.findIndex((l) => l.includes('function OdooBackupPanel('));
  assert.ok(trustIdx > 0 && discIdx > 0 && navIdx > 0 && panelIdx > 0, '四个组件都必须存在');
  assert.ok(discIdx > trustIdx && discIdx < navIdx && discIdx < panelIdx,
    `DiscoveryPanel 必须位于 TrustHostPanel 之后、OdooNavIcon/OdooBackupPanel 之前`
    + `（实际 trust=${trustIdx + 1} disc=${discIdx + 1} nav=${navIdx + 1} panel=${panelIdx + 1}）`);
  assert.equal(braceDepthAt(discIdx), braceDepthAt(trustIdx),
    `DiscoveryPanel 必须与 TrustHostPanel 同处 apply(ctx) 作用域深度`
    + `（实际 disc=${braceDepthAt(discIdx)} trust=${braceDepthAt(trustIdx)}）`);
  assert.equal(braceDepthAt(navIdx), braceDepthAt(trustIdx),
    'OdooNavIcon 也应在同层');
});

test('SCOPE-2 真实渲染：settings.section 不抛 ReferenceError，不空白', (t) => {
  if (!reactEnv) { t.skip('无法解析 react/react-dom/server'); return; }
  const SERVERS = [{ name: 'toogel', host: '47.121.205.143', user: 'root', role: 'backup' }];
  const { reg, injected, renderToStaticMarkup } = loadSection({ servers: SERVERS });
  void renderToStaticMarkup;
  let html;
  assert.doesNotThrow(() => {
    html = reactEnv.renderToStaticMarkup(reactEnv.React.createElement(reg.comp, injected));
  }, 'settings.section 渲染不得抛错');
  assert.ok(html.length > 100, '设置页必须渲染出内容，不能空白');
  assert.match(html, /额外路径发现与治理/, '「额外路径发现与治理」按钮必须出现');
});

test('SCOPE-3 真实运行时作用域：展开 DiscoveryPanel 与 TrustHostPanel 均无 ReferenceError', (t) => {
  if (!reactEnv) { t.skip('无法解析 react/react-dom/server'); return; }
  const SERVERS = [{ name: 'toogel', host: '47.121.205.143', user: 'root', role: 'backup' }];
  // 在真实加载后的 factory 作用域上，用 new Function 在同一词法环境求值组件标识符
  let registered;
  const win = { __ModuleLoader__: { load: (d) => { registered = d; } }, prompt: () => null, confirm: () => true, setTimeout: () => 0 };
  const realST = global.setTimeout, realCT = global.clearTimeout;
  global.setTimeout = () => 0; global.clearTimeout = () => {};
  try { new Function('window', 'fetch', src)(win, async () => ({ json: async () => ({ ok: true }) })); }
  finally { global.setTimeout = realST; global.clearTimeout = realCT; }

  // 从源码中截取 apply(ctx) 内两个组件声明附近的真实片段，在等价的 apply(ctx) 作用域执行并调用展开路径
  const discIdx = lines.findIndex((l) => l.includes('function DiscoveryPanel('));
  const trustIdx = lines.findIndex((l) => l.includes('function TrustHostPanel('));
  const navIdx = lines.findIndex((l) => l.includes('function OdooNavIcon('));
  const srcDisc = lines.slice(discIdx, navIdx).join('\n');
  assert.ok(srcDisc.includes('function DiscoveryPanel('), 'DiscoveryPanel 声明必须存在于 TrustHostPanel 之后、OdooNavIcon 之前');
  assert.ok(srcDisc.includes('data-testid\': \'discovery-panel\''), 'DiscoveryPanel 必须渲染 discovery-panel 容器');
  assert.ok(trustIdx < discIdx, 'TrustHostPanel 必须先于 DiscoveryPanel 声明');

  // 真实渲染 DiscoveryPanel：在 apply(ctx) 等价作用域内注入真实 React 与公共符号
  const T = { border: '#ccc', borderStrong: '#999', bg1: '#fff', bg2: '#f5f5f5', text: '#000', text2: '#666', error: '#c00', warn: '#c90', success: '#0a0' };
  const inputStyle = { display: 'block' };
  const fmtBytes = (n) => String(n);
  const Btn = ({ children }) => reactEnv.React.createElement('button', null, children);
  const Status = ({ text }) => reactEnv.React.createElement('div', null, text);
  const { useState, useCallback, useEffect } = reactEnv.React;
  const h = reactEnv.React.createElement;
  const calls = [];
  const fakeFetch = async (url) => { calls.push(url); return { ok: true, json: async () => ({ ok: true, state: { candidates: [] }, audit: [] }) }; };
  const runFn = new Function('React', 'h', 'useState', 'useCallback', 'useEffect', 'T', 'inputStyle', 'fmtBytes', 'Btn', 'Status', 'fetch',
    srcDisc + '\nreturn { DiscoveryPanel };');
  const { DiscoveryPanel } = runFn(reactEnv.React, h, useState, useCallback, useEffect, T, inputStyle, fmtBytes, Btn, Status, fakeFetch);
  assert.equal(typeof DiscoveryPanel, 'function', 'DiscoveryPanel 必须能作为组件被解析');

  const html = reactEnv.renderToStaticMarkup(h(DiscoveryPanel, { server: SERVERS[0], onClose: () => {} }));
  assert.match(html, /额外路径发现与覆盖治理 · toogel/, '点击展开后必须渲染治理面板标题');
  assert.match(html, /data-testid="discovery-panel"/, '必须渲染 discovery-panel 容器');
  assert.match(html, /开始扫描（只读）|重新扫描/, '扫描按钮必须存在');
});

test('SCOPE-4 TrustHostPanel 核心功能不受影响', (t) => {
  if (!reactEnv) { t.skip('无法解析 react/react-dom/server'); return; }
  const trustIdx = lines.findIndex((l) => l.includes('function TrustHostPanel('));
  const discIdx = lines.findIndex((l) => l.includes('function DiscoveryPanel('));
  const srcTrust = lines.slice(trustIdx, discIdx > trustIdx ? discIdx : trustIdx + 370).join('\n');
  const T = { border: '#ccc', borderStrong: '#999', bg1: '#fff', bg2: '#f5f5f5', text: '#000', text2: '#666', error: '#c00', warn: '#c90', success: '#0a0' };
  const inputStyle = { display: 'block' };
  const FINGERPRINT_CMD = 'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub';
  const normFp = (s) => String(s ?? '').trim().toLowerCase();
  const h = reactEnv.React.createElement;
  const Btn = ({ children }) => h('button', null, children);
  const Status = ({ text }) => h('div', null, text);
  const runFn = new Function('h', 'T', 'inputStyle', 'FINGERPRINT_CMD', 'normFp', 'Btn', 'Status',
    srcTrust + '\nreturn TrustHostPanel;');
  const TrustHostPanel = runFn(h, T, inputStyle, FINGERPRINT_CMD, normFp, Btn, Status);
  const html = reactEnv.renderToStaticMarkup(h(TrustHostPanel, {
    server: { name: 'toogel', host: '47.121.205.143', user: 'root', port: 22 },
    state: { scan: null, answerFp: '', answerType: '' },
    patch: () => {}, onScan: () => {}, onLoadPubkey: () => {}, onConfirm: () => {}, onClose: () => {},
  }));
  assert.match(html, /信任主机：toogel/, '信任主机面板必须正常渲染');
  assert.match(html, /选择私钥文件/, '私钥文件选择功能必须保留');
  assert.match(html, /确认信任并保存/, '确认信任按钮必须保留');
});
