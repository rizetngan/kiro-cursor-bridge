'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { localLoopSeams, anchorCounts, SEAM_PATTERN } = require('../src/compat.cjs');

// Minimal stand-ins for the two Cursor 3.28 structures the 0.4 seams target.
const RUN = 'async run(e,t,i,n,r,s,o,a,l,c,u){const d=o_p(u,{isRunningInTest:u.isRunningInTest??!1});if(wKo.releaseAfterSend(u.conversationId),dl.localMode){return 1}return 2}';
const PROVIDER = 'async getLocalAgentProviderConfig(e,t){const r=e?.credentials,s=r?.case==="apiKeyCredentials"?r.value:void 0,c=$Ko({openAIBaseUrl:"",modelProvidedApiKey:s?.apiKey,modelProvidedBaseUrl:s?.baseUrl,x:1});return c}';
const SOURCE = 'class A{' + RUN + PROVIDER + '}';

test('local loop seams insert three marked fragments and strip back to the original', () => {
  const seams = localLoopSeams(SOURCE);
  assert.equal(seams.ok, true);
  const patched = seams.apply(SOURCE);
  assert.match(patched, /dl\.localMode\/\* KIRO_BRIDGE_SEAM:local_run \*\/\|\|globalThis\.__kiroBridge\?\.localRun\?\.\(n,u\)\/\* KIRO_BRIDGE_SEAM_END \*\/\)\{/);
  assert.match(patched, /modelProvidedApiKey:\/\* KIRO_BRIDGE_SEAM:local_key \*\/globalThis\.__kiroBridge\?\.localProvider\?\.\(e,t\)\?\.apiKey\?\?\/\* KIRO_BRIDGE_SEAM_END \*\/s\?\.apiKey/);
  assert.match(patched, /modelProvidedBaseUrl:\/\* KIRO_BRIDGE_SEAM:local_base \*\/globalThis\.__kiroBridge\?\.localProvider\?\.\(e,t\)\?\.baseUrl\?\?\/\* KIRO_BRIDGE_SEAM_END \*\/s\?\.baseUrl/);
  assert.equal(patched.replace(SEAM_PATTERN, ''), SOURCE);
});

test('patched run gate evaluates the bridge hook and falls back when it is absent', async () => {
  const patched = localLoopSeams(SOURCE).apply(SOURCE);
  const make = new Function('o_p', 'wKo', 'dl', '$Ko', 'globalThis', 'return new (' + patched.replace(/^class A/, 'class') + ')');
  const deps = [(u) => u, { releaseAfterSend() {} }, { localMode: false }, (value) => value];
  const off = make(...deps, {});
  assert.equal(await off.run(0, 0, 0, {}, 0, 0, 0, 0, 0, 0, { conversationId: 'c' }), 2);
  const hooks = { __kiroBridge: { localRun: () => true, localProvider: () => ({ apiKey: 'k', baseUrl: 'http://127.0.0.1:1/v1' }) } };
  const on = make(...deps, hooks);
  assert.equal(await on.run(0, 0, 0, {}, 0, 0, 0, 0, 0, 0, { conversationId: 'c' }), 1);
  return on.getLocalAgentProviderConfig({ credentials: { case: 'apiKeyCredentials', value: { apiKey: 'user', baseUrl: 'u' } } }, {}).then(config => {
    assert.equal(config.modelProvidedApiKey, 'k');
    assert.equal(config.modelProvidedBaseUrl, 'http://127.0.0.1:1/v1');
  });
});

test('local loop seams are skipped when a structure is missing or ambiguous', () => {
  assert.equal(localLoopSeams('class A{' + RUN + '}').ok, false);
  assert.equal(localLoopSeams('class A{' + RUN + RUN + PROVIDER + '}').ok, false);
  const anchor = anchorCounts('class A{' + RUN + '}').anchors.find(item => item.id === 'local_loop');
  assert.equal(anchor.count, 0);
  assert.equal(anchor.ok, true, 'optional seam: missing structure means skipped, not failed');
  const broken = localLoopSeams(SOURCE).apply(SOURCE).replace(/\/\* KIRO_BRIDGE_SEAM:local_key \*\/[\s\S]*?\/\* KIRO_BRIDGE_SEAM_END \*\//, '');
  assert.equal(anchorCounts(broken).anchors.find(item => item.id === 'local_loop').ok, false);
  const patchedAnchor = anchorCounts(localLoopSeams(SOURCE).apply(SOURCE)).anchors.find(item => item.id === 'local_loop');
  assert.deepEqual([patchedAnchor.patched, patchedAnchor.seamCount, patchedAnchor.ok], [1, 3, true]);
});
