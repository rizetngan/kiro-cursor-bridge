'use strict';
// 0.3.3: environment self-check, redacted diagnostics, manual model inject, rule packs, subagent roles.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const diagnostics = require('../src/diagnostics.cjs');
const rules = require('../src/rules.cjs');
const roles = require('../src/roles.cjs');
const tools = require('../src/tools.cjs');
const { BridgeServer } = require('../src/server.cjs');
const { PanelController, ALLOWED_ACTIONS } = require('../src/panel.cjs');
const { AccountVault } = require('../src/accounts.cjs');
const { Secrets, temporary, fakeAccount } = require('./helpers.cjs');

// ---------- diagnostics ----------
test('redact removes tokens, bearer headers, emails and user folders', () => {
  const text = 'Bearer abc.def aoaSECRETSECRETSECRETSECRET1234 C:\\Users\\kj\\AppData x someone@example.com "refreshToken":"r-123"';
  const out = diagnostics.redact(text);
  assert.ok(!out.includes('abc.def') && !out.includes('aoaSECRET') && !out.includes('\\kj\\') && !out.includes('someone@'));
  assert.match(out, /Bearer \[REDACTED\]/); assert.match(out, /C:\\Users\\<user>/); assert.match(out, /so\*\*\*@example\.com/);
  assert.match(out, /"refreshToken":"\[REDACTED\]"/);
  assert.equal(diagnostics.maskEmail('ab@x.io'), 'ab***@x.io');
});

test('proxy and adapter checks give actionable statuses', () => {
  assert.equal(diagnostics.proxyCheck('').status, 'ok');
  assert.equal(diagnostics.proxyCheck('socks5://h:1').status, 'error');
  assert.match(diagnostics.proxyCheck('http://user:pw@h:8080').detail, /已隐藏/);
  assert.ok(!diagnostics.proxyCheck('http://user:pw@h:8080').detail.includes('pw'));
  assert.equal(diagnostics.adapterCheck({ repairRequired: true }, false).status, 'error');
  assert.equal(diagnostics.adapterCheck({ upgradeRequired: true, runtimeVersion: 8 }, true).status, 'warn');
  assert.equal(diagnostics.adapterCheck({ patched: true, runtimeVersion: 9 }, true).status, 'ok');
});

async function diagnosticsDeps(t, overrides = {}) {
  const root = await temporary(); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const appRoot = path.join(root, 'app'); await fs.mkdir(path.join(appRoot, 'out', 'vs', 'workbench'), { recursive: true });
  await fs.writeFile(path.join(appRoot, 'out', 'vs', 'workbench', 'workbench.desktop.main.js'), 'x');
  const vault = new AccountVault(new Secrets()); await vault.import(JSON.stringify(fakeAccount()));
  const active = await vault.active(), values = new Map([['catalogs', { [active.id]: { models: [{ id: 'm' }], schemaVersion: 2, source: 'kiro' } }]]);
  const store = { get: (key, fallback) => values.get(key) ?? fallback, update: async (key, value) => values.set(key, value) };
  return { appName: 'Cursor', appRoot, storagePath: path.join(root, 'state'), cursorVersion: '3.28.7',
    compat: { status: async () => ({ patched: true, runtimeVersion: 9 }) }, server: { enabled: true, external: false },
    serverError: 'port busy', port: 1, token: 't', vault, store,
    provider: { listModels: async () => [{ id: 'm' }] }, settings: { proxy: '' }, ...overrides };
}

test('runChecks reports every area and only lists models over the network', async t => {
  let listed = 0;
  const deps = await diagnosticsDeps(t, { provider: { listModels: async () => { listed++; return [{ id: 'a' }, { id: 'b' }]; } } });
  const result = await diagnostics.runChecks(deps);
  const ids = result.checks.map(item => item.id);
  for (const id of ['cursor', 'adapter', 'server', 'account', 'catalog', 'last_test', 'proxy', 'install_writable', 'elevation_budget', 'kiro_reachable']) assert.ok(ids.includes(id), id);
  assert.equal(listed, 1);
  assert.equal(result.checks.find(item => item.id === 'server').status, 'error');
  assert.match(result.checks.find(item => item.id === 'elevation_budget').detail, /\/ 28000/);
  assert.equal(result.summary.ok + result.summary.warn + result.summary.error + result.summary.skip, result.checks.length);
  const offline = await diagnostics.runChecks(deps, { network: false });
  assert.ok(!offline.checks.some(item => item.id === 'kiro_reachable')); assert.equal(listed, 1);
});

test('the diagnostics report contains no account email, token or user path', async t => {
  const deps = await diagnosticsDeps(t);
  const result = await diagnostics.runChecks(deps, { network: false });
  const report = diagnostics.buildReport({ version: '0.3.3', cursorVersion: '3.28.7', platform: 'win32 x64',
    settings: { port: 28742, region: 'us-east-1', proxy: 'http://u:secret@proxy:3128' }, result,
    logs: ['2026 accounts_imported {"email":"example@example.invalid"}', 'C:\\Users\\kj\\x Bearer zzz'] });
  const text = JSON.stringify(report);
  for (const secret of ['example@example.invalid', 'aoa-unit-test-only', 'aor-unit-test-only', 'secret', '\\kj\\', 'zzz']) assert.ok(!text.includes(secret), secret);
  assert.equal(report.settings.proxy, 'http://proxy:3128');
});

// ---------- manual inject ----------
test('catalog refresh bumps the revision returned by /catalog', async t => {
  const probe = require('node:net').createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve)); const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const server = new BridgeServer({ port, token: 'tok', vault: {}, provider: {}, history: {}, getCatalog: async () => [{ id: 'm' }], enabled: true });
  await server.start(); t.after(() => server.close());
  const headers = { authorization: 'Bearer tok', 'content-type': 'application/json' };
  const before = await (await fetch(`http://127.0.0.1:${port}/catalog`, { headers })).json();
  assert.equal(before.revision, 0);
  const bumped = await (await fetch(`http://127.0.0.1:${port}/catalog/refresh`, { method: 'POST', headers, body: '{}' })).json();
  assert.equal(bumped.revision, 1);
  assert.equal((await (await fetch(`http://127.0.0.1:${port}/catalog`, { headers })).json()).revision, 1);
  assert.equal((await fetch(`http://127.0.0.1:${port}/catalog/refresh`, { method: 'POST', body: '{}' })).status, 401);
});

// ---------- rule packs ----------
test('rule packs install into .cursor/rules, refuse user files and remove only their own', async t => {
  const root = await temporary(); t.after(() => fs.rm(root, { recursive: true, force: true }));
  assert.equal((await rules.list(root)).every(pack => pack.state === 'absent'), true);
  const { path: file } = await rules.install(root, 'debugging');
  assert.equal(file, path.join(root, '.cursor', 'rules', 'kiro-bridge-debugging.mdc'));
  const text = await fs.readFile(file, 'utf8');
  assert.match(text, /^---\ndescription: /); assert.ok(text.includes(rules.MARKER));
  assert.equal((await rules.list(root)).find(pack => pack.id === 'debugging').state, 'installed');
  await fs.appendFile(file, '\nlocal note');
  assert.equal((await rules.list(root)).find(pack => pack.id === 'debugging').state, 'modified');
  assert.deepEqual(await rules.remove(root, 'debugging'), { id: 'debugging', removed: true });
  // A user-authored file with the same name is never overwritten or deleted.
  const userFile = rules.fileOf(root, 'code-review'); await fs.mkdir(path.dirname(userFile), { recursive: true }); await fs.writeFile(userFile, 'mine');
  assert.equal((await rules.list(root)).find(pack => pack.id === 'code-review').state, 'conflict');
  await assert.rejects(rules.install(root, 'code-review'), /不是 Kiro Bridge 创建/);
  await assert.rejects(rules.remove(root, 'code-review'), /不会删除/);
  assert.equal(await fs.readFile(userFile, 'utf8'), 'mine');
  await assert.rejects(rules.install(root, '../evil'), /未知的规则包/);
  await assert.rejects(rules.install('', 'debugging'), /打开一个项目文件夹/);
});

// ---------- subagent roles ----------
test('task roles set the subagent type, force read-only and prefix the brief', () => {
  const task = tools.EXTENDED_TOOLS.find(item => item.name === 'task');
  assert.deepEqual(task.inputSchema.properties.role.enum, roles.ROLE_IDS);
  const session = { childModelId: 'kiro-bridge/m', conversationId: 'c' };
  const scout = tools.nativeArgsFor(task, { description: 'Map', prompt: 'Find the router', role: 'scout' }, 'id', {}, session);
  assert.equal(scout.subagentType, 'explore'); assert.equal(scout.readonly, true); assert.match(scout.prompt, /^Role: scout\./); assert.match(scout.prompt, /Find the router$/);
  const debug = tools.nativeArgsFor(task, { description: 'Why', prompt: 'p', role: 'debug', subagent_type: 'shell' }, 'id', {}, session);
  assert.equal(debug.subagentType, 'debug', 'role overrides subagent_type'); assert.equal(debug.readonly, true);
  const verify = tools.nativeArgsFor(task, { description: 'Check', prompt: 'p', role: 'verify' }, 'id', {}, session);
  assert.equal(verify.readonly, false, 'verifier may run commands');
  assert.equal(tools.nativeArgsFor(task, { description: 'x', prompt: 'p' }, 'id', {}, session).subagentType, 'generalPurpose', 'no role keeps old behaviour');
  assert.throws(() => tools.nativeArgsFor(task, { description: 'x', prompt: 'p', role: 'admin' }, 'id', {}, session), /role 无效/);
  assert.ok(tools.taskArgsCard({ description: 'd', prompt: 'p', role: 'debug' }).subagentType.debug);
});

// ---------- panel ----------
test('the panel exposes the tools tab and only whitelisted tool actions', async () => {
  for (const action of ['runDiagnostics', 'exportDiagnostics', 'injectModels', 'listRules', 'installRule', 'removeRule']) assert.ok(ALLOWED_ACTIONS.has(action), action);
  const webview = { cspSource: 'x', asWebviewUri: uri => ({ toString: () => 'r://' + uri.fsPath }) };
  const controller = new PanelController({ Uri: { file: fsPath => ({ fsPath }) } }, { extensionPath: 'F:/e' }, {}, async () => ({}));
  const html = controller.html(webview);
  for (const id of ['tab-tools', 'tools-page', 'run-diagnostics', 'export-diagnostics', 'inject-models', 'rules-list']) assert.match(html, new RegExp(`id="${id}"`), id);
  assert.match(html, /aria-live="polite"/);
});
