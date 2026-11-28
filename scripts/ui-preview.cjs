'use strict';
// Local UI preview only. Uses the shipped webview and synthetic credentials/models.
// It never calls Kiro, writes Cursor files, or touches a user's real account.
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { AccountVault } = require('../src/accounts.cjs');
const { fakeAccount } = require('../test/helpers.cjs');
const management = require('../src/management.cjs');
const rules = require('../src/rules.cjs');
const { PanelController } = require('../src/panel.cjs');
const { readBody, safeError } = require('../src/server.cjs');

const root = path.join(__dirname, '..');
const port = Number(process.argv[2] || 29844);
const values = new Map(), metadata = new Map(), calls = [];
const vault = new AccountVault({
  get: async key => values.get(key),
  store: async (key, value) => values.set(key, value),
  delete: async key => values.delete(key),
});
const store = {
  get: (key, fallback) => metadata.get(key) ?? fallback,
  update: async (key, value) => metadata.set(key, value),
};
const workspace = path.join(os.tmpdir(), 'kiro-bridge-preview-workspace');

async function snapshot() {
  return management.snapshot({
    vault, store, version: '0.4.3', cursorVersion: 'Preview fixture',
    enabled: false, serverError: '',
  });
}

const controller = new PanelController(
  { Uri: { file: fsPath => ({ fsPath }) } },
  { extensionPath: root },
  {},
  snapshot,
);

let html = controller.html({
  cspSource: "'self'",
  asWebviewUri: uri => ({ toString: () => '/assets/' + path.basename(uri.fsPath) }),
});
const nonce = /script-src 'nonce-([^']+)'/.exec(html)[1];
html = html
  .replace("default-src 'none';", "default-src 'none'; connect-src 'self';")
  .replace('<body>', '<body class="vscode-dark">')
  .replace('</head>', '<link rel="stylesheet" href="/preview.css"><script nonce="' + nonce + '" src="/preview-host.js"></script></head>');

const host = [
  "let uiState = { tab: new URLSearchParams(location.search).get('tab') || 'accounts' };",
  "window.acquireVsCodeApi = () => ({",
  "  getState: () => uiState,",
  "  setState: value => { uiState = value; },",
  "  postMessage: async message => {",
  "    try {",
  "      const response = await fetch('/bridge', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(message) });",
  "      const result = await response.json();",
  "      window.postMessage({ type: 'response', id: message.id, ...result }, location.origin);",
  "      if (message.action !== 'snapshot') {",
  "        const state = await (await fetch('/qa/state')).json();",
  "        window.postMessage({ type: 'snapshot', snapshot: state }, location.origin);",
  "      }",
  "    } catch (error) {",
  "      window.postMessage({ type: 'response', id: message.id, ok: false, error: error.message }, location.origin);",
  "    }",
  "  },",
  "});",
].join('\n');

const theme = "body{--vscode-editor-background:#1f1f1f;--vscode-sideBar-background:#181818;--vscode-editorWidget-background:#252526;--vscode-input-background:#1d1d1d;--vscode-foreground:#cccccc;--vscode-descriptionForeground:#a8a8a8;--vscode-widget-border:#3b3b3b;--vscode-input-placeholderForeground:#a1a1a1;--vscode-font-family:'Segoe UI','Microsoft YaHei',sans-serif;--vscode-editor-font-family:Consolas,'Microsoft YaHei',monospace}";

const checks = {
  at: new Date().toISOString(),
  summary: { ok: 7, warn: 1, error: 0, skip: 1 },
  checks: [
    { id: 'cursor', label: 'Cursor 环境', status: 'ok', detail: 'Cursor Preview fixture。' },
    { id: 'adapter', label: '原生适配', status: 'warn', detail: '尚未安装原生适配。', hint: '导入账号并读取模型后点击“启用接入”。' },
    { id: 'anchors', label: 'Cursor 结构锚点', status: 'ok', detail: '当前预览不修改 Cursor 文件。' },
    { id: 'server', label: '本机中转', status: 'ok', detail: '127.0.0.1 · 28742（预览模拟）。' },
    { id: 'account', label: 'Kiro 账号', status: 'ok', detail: '当前账号凭据为合成测试数据。' },
    { id: 'catalog', label: '模型目录', status: 'ok', detail: '已载入 4 个演示模型。' },
    { id: 'proxy', label: '网络代理', status: 'ok', detail: '未设置代理，直连 Kiro。' },
    { id: 'web_search', label: '网页搜索', status: 'ok', detail: 'Bing、DuckDuckGo、搜狗、360 搜索（预览状态）。' },
    { id: 'kiro_reachable', label: 'Kiro 服务连通', status: 'skip', detail: '预览模式不会连接 Kiro。' },
  ],
};

const json = (res, value, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
};

async function initialise() {
  await fs.mkdir(workspace, { recursive: true });
  const account = { ...fakeAccount(), email: 'demo@kiro-bridge.example.invalid' };
  await vault.import(JSON.stringify(account));
  const active = await vault.active();
  const catalogs = {
    [active.id]: {
      schemaVersion: 2,
      source: 'preview',
      models: [
        { id: 'demo-opus', name: 'Demo Opus' },
        { id: 'demo-sonnet', name: 'Demo Sonnet' },
        { id: 'demo-haiku', name: 'Demo Haiku' },
        { id: 'auto', name: 'Auto · Kiro' },
      ],
    },
  };
  await store.update('catalogs', catalogs);
  await store.update('accountChecks', {
    [active.id]: { ok: true, modelId: 'demo-opus', at: '2026-11-28 23:55' },
  });
}

const actions = {
  snapshot,
  importAccounts: payload => management.importAccounts(payload, { vault, store }),
  selectAccount: async payload => { await vault.select(payload.id); return {}; },
  pickFile: async () => ({ text: JSON.stringify([{ ...fakeAccount(), email: 'demo@kiro-bridge.example.invalid' }], null, 2) }),
  refreshModels: async () => {
    const account = await vault.active();
    const catalogs = store.get('catalogs', {});
    catalogs[account.id] = {
      schemaVersion: 2,
      source: 'preview',
      models: [
        { id: 'demo-opus', name: 'Demo Opus' },
        { id: 'demo-sonnet', name: 'Demo Sonnet' },
        { id: 'demo-haiku', name: 'Demo Haiku' },
        { id: 'auto', name: 'Auto · Kiro' },
      ],
    };
    await store.update('catalogs', catalogs);
    return { count: 4 };
  },
  testAccount: async payload => {
    const account = await vault.active();
    const accountChecks = store.get('accountChecks', {});
    accountChecks[account.id] = { ok: true, modelId: payload.modelId || 'demo-opus', at: '2026-11-28 23:55' };
    await store.update('accountChecks', accountChecks);
    return {};
  },
  addModel: async payload => {
    const account = await vault.active(), catalogs = store.get('catalogs', {});
    catalogs[account.id] ||= { models: [] };
    catalogs[account.id].models.push({ id: payload.id, name: payload.id });
    await store.update('catalogs', catalogs);
    return {};
  },
  runDiagnostics: async () => checks,
  exportDiagnostics: async () => ({ path: 'preview-only-diagnostics.json' }),
  injectModels: async () => ({ models: 4 }),
  listRules: async () => ({ root: workspace, packs: await rules.list(workspace) }),
  installRule: async payload => rules.install(workspace, payload.id),
  removeRule: async payload => rules.remove(workspace, payload.id),
  logs: async () => ({ lines: [] }),
  reload: async () => ({}),
  enable: async () => { throw new Error('预览模式不会修改 Cursor 安装文件。'); },
  disable: async () => ({}),
  removeAccount: async () => ({ cancelled: true }),
};

const server = http.createServer(async (req, res) => {
  try {
    if (req.url === '/close' && req.method === 'POST') {
      json(res, { closed: true });
      server.close(() => process.exit());
      return;
    }
    if (new URL(req.url, 'http://localhost').pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (req.url === '/preview-host.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' });
      res.end(host);
      return;
    }
    if (req.url === '/preview.css') {
      res.writeHead(200, { 'content-type': 'text/css' });
      res.end(theme);
      return;
    }
    if (req.url === '/qa/state') { json(res, await snapshot()); return; }
    if (req.url === '/qa/diagnostics') { json(res, checks); return; }
    if (req.url === '/qa/report') {
      json(res, { calls, accountCount: (await vault.list()).length, realCredentialsUsed: false, networkCalls: 0 });
      return;
    }
    if (req.url === '/bridge' && req.method === 'POST') {
      const message = await readBody(req);
      calls.push(message.action);
      const action = actions[message.action];
      if (!action) throw new Error('不支持的预览操作。');
      json(res, { ok: true, result: await action(message.payload || {}) });
      return;
    }
    const asset = /^\/assets\/(panel\.css|panel\.js|bridge\.svg)$/.exec(req.url || '');
    if (asset) {
      const data = await fs.readFile(path.join(root, 'assets', asset[1]));
      const type = asset[1].endsWith('.css') ? 'text/css' : asset[1].endsWith('.js') ? 'application/javascript' : 'image/svg+xml';
      res.writeHead(200, { 'content-type': type });
      res.end(data);
      return;
    }
    res.writeHead(404);
    res.end();
  } catch (error) {
    json(res, { ok: false, error: safeError(error) });
  }
});

initialise().then(() => {
  server.listen(port, '127.0.0.1', () => console.log('UI_PREVIEW_READY http://127.0.0.1:' + port));
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
