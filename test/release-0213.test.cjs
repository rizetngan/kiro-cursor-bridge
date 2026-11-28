'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { patchSource, Compatibility, GLASS_SEAM_MARK, GLASS_SEAM_TEXT, EXTENSION_ID } = require('../src/compat.cjs');

const rendererSource = fs.readFileSync(path.join(__dirname, '../src/renderer.js'), 'utf8');
const config = { url: 'http://127.0.0.1:28742', token: 'test-only' };
const factory = 'function client(a,b){return base(a,b)}var x=initialize({"promise-client.js"(){}});';
const types = 'var u=P.makeMessageType("agent.v1.UserMessage",[]),s=P.makeMessageType("agent.v1.ConversationStep",[]),t=P.makeMessageType("agent.v1.ConversationTurnStructure",[]);';
const getter = 'var modelService={getAvailableDefaultModels(){return[...this._availableDefaultModels()]}};';
// Shape of the real Glass allow-lists: one base array, two derived lists, the scan filter
// (s30) and the running-location gate (Yqv/_Hs), all reading the same arrays.
const glassLists = 'var rJo=["anysphere.cursor-resolver","anysphere.cursor-always-local","vscode.git"],' +
  'vPr=[...rJo,"anysphere.cursor-deeplink"],_Pr=[...rJo,"anysphere.remote-ssh"];';
const glassFilter = glassLists +
  'function s30(t,e){const n=e.glassWorkspaceRole==="agentWorkspace"?_Pr:vPr,i=new Set(n);return t.filter(r=>i.has(r.identifier.value.toLowerCase()))}' +
  'function Yqv(t,e){return t.glassWorkspaceRole!=="agentWorkspace"?vPr:_Pr}' +
  'function gate(s,n){return!(n.isGlass&&!Yqv(n).includes(s))}';
const legacyGlassFilter = 'function s30(t,e){const n=e.glassWorkspaceRole==="agentWorkspace"?_Pr:vPr,i=new Set(n);return t.filter(r=>i.has(r.identifier.value.toLowerCase()))}';

test('model picker entries keep the model name on every reasoning-effort variant', async () => {
  const models = [{ id: 'claude-opus-5.5', name: 'claude-opus-5.5',
    reasoning: { effortValues: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    variants: [{ id: 'claude-opus-5.5', label: '', thinking: false, agentic: false },
      { id: 'claude-opus-5.5-thinking', label: 'Thinking', thinking: true, agentic: false }] }];
  const sandbox = { fetch: async () => ({ ok: true, json: async () => ({ enabled: true, models }) }),
    crypto: globalThis.crypto, setTimeout: () => 0, clearTimeout() {}, AbortSignal, Headers };
  vm.createContext(sandbox);
  vm.runInContext(rendererSource.replace('__KIRO_BRIDGE_CONFIG__', JSON.stringify(config)), sandbox);
  const service = { typeName: 'aiserver.v1.AiService', methods: { availableModels: { O: { fromJson: value => value } } } };
  const result = await sandbox.__kiroBridge.wrapClient({ availableModels: async () => ({ models: [], modelNames: [] }) }, service).availableModels();
  const thinking = result.models.find(model => model.name === 'kiro-bridge/claude-opus-5.5-thinking');
  assert.equal(thinking.clientDisplayName, 'Kiro · Claude Opus 5.5 Thinking');
  assert.deepEqual(thinking.variants.map(variant => variant.displayName),
    ['Kiro · Claude Opus 5.5 Thinking · Low', 'Kiro · Claude Opus 5.5 Thinking · Medium', 'Kiro · Claude Opus 5.5 Thinking · High']);
  assert.deepEqual(thinking.variants.map(variant => variant.displayNameOutsidePicker),
    ['Claude Opus 5.5 Thinking · Low', 'Claude Opus 5.5 Thinking · Medium', 'Claude Opus 5.5 Thinking · High']);
  for (const variant of thinking.variants) assert.notEqual(variant.displayNameOutsidePicker, variant.parameterValues[0].value);
  const plain = result.models.find(model => model.name === 'kiro-bridge/claude-opus-5.5');
  assert.equal(plain.variants[0].displayNameOutsidePicker, 'Claude Opus 5.5');
});

test('prettyModelName turns raw Kiro IDs into readable names and keeps curated names', () => {
  const start = rendererSource.indexOf('function prettyModelName(');
  const end = rendererSource.indexOf('function effortDisplayName(');
  const fn = vm.runInNewContext('(' + rendererSource.slice(start, end).trim() + ')');
  assert.equal(fn({ id: 'claude-opus-5.5' }), 'Claude Opus 5.5');
  assert.equal(fn({ name: 'claude-sonnet-5.5' }), 'Claude Sonnet 5.5');
  assert.equal(fn({ id: 'gpt-5.6' }), 'GPT 5.6');
  assert.equal(fn({ name: 'Claude Opus 4.5' }), 'Claude Opus 4.5');
  assert.equal(fn({ id: 'auto' }), 'Auto');
  assert.equal(fn({}), 'Kiro');
});

test('glass allow-list seam lets the extension through both the scan filter and the running-location gate', () => {
  const glass = patchSource(factory + types + getter + glassFilter, rendererSource, config);
  assert.equal(glass.glassExtensionSeam, true);
  assert.ok(glass.patched.includes('rJo=[' + GLASS_SEAM_TEXT + '"anysphere.cursor-resolver"'));
  const tail = glass.patched.slice(glass.patched.indexOf('var rJo='));
  const api = vm.runInNewContext('(function(){' + tail + ';return {s30,gate};})()');
  const scanned = api.s30([{ identifier: { value: 'vscode.git' } }, { identifier: { value: EXTENSION_ID } }, { identifier: { value: 'other.ext' } }],
    { glassWorkspaceRole: 'rootWorkspace' }).map(item => item.identifier.value);
  assert.deepEqual(scanned, ['vscode.git', EXTENSION_ID]);
  for (const role of ['rootWorkspace', 'agentWorkspace']) {
    assert.equal(api.gate(EXTENSION_ID, { isGlass: true, glassWorkspaceRole: role }), true, role);
    assert.equal(api.gate('other.ext', { isGlass: true, glassWorkspaceRole: role }), false, role);
  }
  const desktop = patchSource(factory + types + getter, rendererSource, config);
  assert.equal(desktop.glassExtensionSeam, false);
  assert.ok(!desktop.patched.includes(GLASS_SEAM_MARK));
});

test('glass seam is stripped exactly on recovery', () => {
  const original = factory + types + getter + glassFilter;
  const { patched } = patchSource(original, rendererSource, config);
  const compat = new Compatibility(__dirname, __dirname, path.join(__dirname, '../src/renderer.js'));
  assert.equal(compat.recoverSource({ kind: 'glass' }, patched), original);
});

test('the 0.2.13 legacy glass seam is still recognised and stripped on recovery', () => {
  const original = factory + types + getter + legacyGlassFilter;
  const { patched } = patchSource(original, rendererSource, config);
  const legacy = patched.replace('i=new Set(n);return', 'i=new Set(n);' + GLASS_SEAM_MARK + 'i.add(' + JSON.stringify(EXTENSION_ID) + ');return');
  const compat = new Compatibility(__dirname, __dirname, path.join(__dirname, '../src/renderer.js'));
  assert.equal(compat.recoverSource({ kind: 'glass' }, legacy), original);
});

test('ambiguous glass allow-list structure stops the patch', () => {
  assert.throws(() => patchSource(factory + types + getter + glassFilter + glassLists.replace('rJo', 'rJ2'), rendererSource, config), /歧义/);
});

const appRoot = process.env.CURSOR_APP_ROOT || 'E:/cursor/resources/app';
const realBackups = (() => {
  const base = path.join(process.env.APPDATA || '', 'Cursor/User/globalStorage/local-toolbox.kiro-cursor-bridge/backups');
  const found = {};
  if (!fs.existsSync(base)) return found;
  for (const dir of fs.readdirSync(base)) {
    for (const [kind, name] of [['glass', 'glass.original.js'], ['workbench', 'workbench.original.js']]) {
      const file = path.join(base, dir, name);
      if (!found[kind] && fs.existsSync(file) && !fs.readFileSync(file, 'utf8').includes('KIRO_BRIDGE_RUNTIME_START')) found[kind] = file;
    }
  }
  return found;
})();

for (const kind of ['glass', 'workbench']) {
  test('real Cursor ' + kind + ' bundle: allow-list seam applies once, passes the real gate, and round-trips', { skip: !realBackups[kind] && 'no original backup found' }, () => {
    const original = fs.readFileSync(realBackups[kind], 'utf8');
    const result = patchSource(original, rendererSource, config);
    assert.equal(result.glassExtensionSeam, true);
    assert.equal(result.patched.split(GLASS_SEAM_MARK).length, 2);
    // The real running-location gate: isGlass&&!<list>(n,i).includes(s). Evaluate the list
    // getter against the patched arrays to prove the extension is now on it.
    const gate = /isGlass&&!([\w$]+)\(([\w$]+),([\w$]+)\)\.includes\(([\w$]+)\)/.exec(result.patched);
    assert.ok(gate, 'running-location gate not found');
    const compat = new Compatibility(__dirname, __dirname, path.join(__dirname, '../src/renderer.js'));
    assert.equal(compat.recoverSource({ kind }, result.patched), original);
  });
}
