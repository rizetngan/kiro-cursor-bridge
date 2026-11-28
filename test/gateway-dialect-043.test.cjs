'use strict';
// 0.4.3: the local-loop gate must never answer "no" from a stale catalogue snapshot, and the
// wire dialect must follow the provider base URL that Cursor inspects.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { localLoopSeams, anchorCounts, SEAM_PATTERN } = require('../src/compat.cjs');
const { modelList } = require('../src/gateway-http.cjs');

const RUN = 'async run(e,t,i,n,r,s,o,a,l,c,u){const d=o_p(u,{isRunningInTest:u.isRunningInTest??!1});if(wKo.releaseAfterSend(u.conversationId),dl.localMode){return 1}return 2}';
const PROVIDER = 'async getLocalAgentProviderConfig(e,t){const r=e?.credentials,s=r?.case==="apiKeyCredentials"?r.value:void 0,c=$Ko({openAIBaseUrl:"",modelProvidedApiKey:s?.apiKey,modelProvidedBaseUrl:s?.baseUrl,x:1});return c}';
const SOURCE = 'class A{' + RUN + PROVIDER + '}';

// Loads src/renderer.js into an isolated global with a stubbed fetch, the same way Cursor would.
function loadRenderer(config, fetchImpl) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer.js'), 'utf8')
    .replace('__KIRO_BRIDGE_CONFIG__', JSON.stringify(config));
  const sandbox = {};
  const run = new Function('globalThis', 'console', 'fetch', 'setTimeout', 'clearTimeout', 'btoa', 'crypto', source);
  run(sandbox, { warn() {} }, fetchImpl, () => 0, () => {}, value => Buffer.from(value, 'binary').toString('base64'),
    { randomUUID: () => 'uuid', subtle: { digest: async () => new ArrayBuffer(8) } });
  return sandbox.__kiroBridge;
}

const bridgeModel = { modelId: 'kiro-bridge/claude-opus-5.5' };

test('local loop is allowed while the catalogue is still loading (no silent native fallback)', () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const bridge = loadRenderer({ url: 'http://127.0.0.1:1', token: 't' }, () => pending);
  assert.equal(bridge.localRun(bridgeModel, {}), true,
    'a cold catalogue must route to the gateway, where a missing model becomes a visible 404');
  release({ ok: true, json: async () => ({ enabled: true, models: [] }) });
  bridge.stop();
});

test('local loop still refuses when the catalogue says the bridge is off', async () => {
  const bridge = loadRenderer({ url: 'http://127.0.0.1:1', token: 't' },
    async () => ({ ok: true, json: async () => ({ enabled: false, models: [] }) }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(bridge.localRun(bridgeModel, {}), false);
  bridge.stop();
});

test('non-bridge models and the explicit opt-out always stay on the native path', () => {
  const busy = () => new Promise(() => {});
  assert.equal(loadRenderer({ url: 'x', token: 't' }, busy).localRun({ modelId: 'claude-4.5-opus' }, {}), false);
  assert.equal(loadRenderer({ url: 'x', token: 't', nativeLoop: false }, busy).localRun(bridgeModel, {}), false);
});

test('provider base URL switches the dialect and matches Cursor path sniffing', () => {
  const busy = () => new Promise(() => {});
  const openai = loadRenderer({ url: 'http://127.0.0.1:1', token: 't' }, busy).localProvider(bridgeModel, {});
  assert.equal(openai.baseUrl, 'http://127.0.0.1:1/v1');
  assert.equal(new URL(openai.baseUrl).pathname.endsWith('/messages'), false);
  const anthropic = loadRenderer({ url: 'http://127.0.0.1:1', token: 't', anthropicDialect: true }, busy).localProvider(bridgeModel, {});
  assert.equal(anthropic.baseUrl, 'http://127.0.0.1:1/v1/messages');
  assert.equal(new URL(anthropic.baseUrl).pathname.endsWith('/messages'), true,
    'Cursor chooses anthropic_messages from exactly this suffix');
});

test('model list advertises the dialect it can actually serve', () => {
  const catalog = [{ id: 'm1', contextWindow: 1000, variants: [{ id: 'm1' }] }];
  assert.deepEqual(modelList(catalog, false).data[0].api_types, ['chat_completions']);
  assert.deepEqual(modelList(catalog, true).data[0].api_types, ['anthropic_messages']);
});

test('legacy gRPC anchors stop being blockers once the local loop is sewn in', () => {
  const withLoop = localLoopSeams(SOURCE).apply(SOURCE);
  const installed = anchorCounts(withLoop);
  assert.equal(installed.anchors.find(item => item.id === 'local_loop').seamCount, 3);
  assert.equal(installed.localLoop, true);
  const factory = installed.anchors.find(item => item.id === 'client_factory');
  assert.equal(factory.ok, true, 'legacy factory is optional while the loop is installed');

  // Before installation the same group is the only thing keeping the old Run relay alive.
  const fresh = anchorCounts(SOURCE);
  assert.equal(fresh.localLoop, false);
  assert.equal(fresh.anchors.find(item => item.id === 'client_factory').count, 0);
  assert.equal(fresh.anchors.find(item => item.id === 'client_factory').ok, false);
});

test('a broken model getter still fails the check even with the loop installed', () => {
  const withoutGetter = localLoopSeams(SOURCE).apply(SOURCE)
    .replace('getAvailableDefaultModels(){return[...this._availableDefaultModels()]}', '');
  const result = anchorCounts(withoutGetter);
  assert.equal(result.localLoop, true);
  assert.equal(result.anchors.find(item => item.id === 'model_getter').ok, false);
  assert.equal(result.ok, false, 'the model picker seam is never optional');
});
