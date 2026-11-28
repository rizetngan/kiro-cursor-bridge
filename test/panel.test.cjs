'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PanelController } = require('../src/panel.cjs');
const { AccountVault } = require('../src/accounts.cjs');
const management = require('../src/management.cjs');
const { Secrets, fakeAccount } = require('./helpers.cjs');
function fixture(actions = {}) {
  const messages = [];
  const webview = { cspSource: 'vscode-webview://fixture', asWebviewUri: uri => ({ toString: () => 'resource://' + uri.fsPath }),
    onDidReceiveMessage: callback => ({ dispose() {} }), postMessage: async message => { messages.push(message); return true; } };
  const vscode = { Uri: { file: fsPath => ({ fsPath }) } };
  const context = { extensionPath: 'F:/fixture-extension' };
  const controller = new PanelController(vscode, context, actions, async () => ({ accounts: [{ id: 'account-1', email: 'fixture@example.invalid' }], models: [], enabled: false }));
  return { controller, messages, webview };
}
test('import is an explicit multiline form with submit and cancel buttons, and a restricted CSP', () => {
  const { controller, webview } = fixture(); const html = controller.html(webview);
  assert.match(html, /<textarea id="credentials"/);
  assert.match(html, /id="confirm-import" type="submit"/);
  assert.match(html, /确认导入/); assert.match(html, /id="cancel-import"/);
  assert.match(html, /default-src 'none'/); assert.match(html, /script-src 'nonce-/);
  assert.ok(!html.includes('unsafe-inline'));
});
test('import responses return an explicit result and an updated account snapshot without echoing credential text', async () => {
  const raw = '[{"accessToken":"fixture-access","refreshToken":"fixture-refresh"}]'; let saved;
  const { controller, messages, webview } = fixture({ importAccounts: async payload => { saved = payload.text; return { count: 1, updated: 0 }; } });
  controller.bind(webview);
  await controller.receive(webview, { type: 'request', id: 'import-1', action: 'importAccounts', payload: { text: raw } });
  assert.equal(saved, raw);
  assert.equal(messages[0].ok, true); assert.equal(messages[0].result.count, 1);
  assert.equal(messages[1].type, 'snapshot'); assert.equal(messages[1].snapshot.accounts.length, 1);
  assert.ok(!JSON.stringify(messages).includes('fixture-access'));
});
test('invalid imports return an actionable error to the same form and unknown commands cannot execute', async () => {
  let executed = 0;
  const { controller, messages, webview } = fixture({ importAccounts: async () => { throw new Error('JSON 格式不正确。'); } });
  await controller.receive(webview, { type: 'request', id: 'bad-import', action: 'importAccounts', payload: { text: 'bad' } });
  assert.deepEqual(messages[0], { type: 'response', id: 'bad-import', ok: false, error: 'JSON 格式不正确。' });
  await controller.receive(webview, { type: 'request', id: 'bad-command', action: 'executeArbitraryCommand', payload: {} });
  assert.equal(messages[1].ok, false); assert.match(messages[1].error, /不支持/);
  assert.equal(executed, 0);
});

test('the shipped management service imports, updates and restores existing accounts while its UI snapshot omits tokens', async () => {
  const secrets = new Secrets(), vault = new AccountVault(secrets), values = new Map();
  const store = { get: (key, fallback) => values.get(key) ?? fallback, update: async (key, value) => values.set(key, value) };
  const first = await management.importAccounts({ text: JSON.stringify([fakeAccount()]) }, { vault, store });
  assert.deepEqual(first, { count: 1, added: 1, updated: 0 });
  const second = await management.importAccounts({ text: JSON.stringify([{ ...fakeAccount(), accessToken: 'rotated-secret-fixture' }]) }, { vault, store });
  assert.deepEqual(second, { count: 1, added: 0, updated: 1 });
  const restored = new AccountVault(secrets);
  const state = await management.snapshot({ vault: restored, store, version: '0.2.0', enabled: false });
  assert.equal(state.accounts.length, 1); assert.equal(state.accounts[0].active, true);
  assert.equal((await restored.active()).accessToken, 'rotated-secret-fixture');
  assert.ok(!JSON.stringify(state).includes('rotated-secret-fixture')); assert.ok(!Object.hasOwn(state.accounts[0], 'accessToken'));
});
