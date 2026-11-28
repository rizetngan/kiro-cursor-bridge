'use strict';
// 0.3.9: anchor counts for Cursor structures, and Cursor's native "Task Models" subagent model setting.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { patchSource, anchorCounts } = require('../src/compat.cjs');
const diagnostics = require('../src/diagnostics.cjs');
const tools = require('../src/tools.cjs');

const rendererSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer.js'), 'utf8');
const config = { url: 'http://127.0.0.1:28742', token: 'test-only' };
const original = 'function client(a,b){return base(a,b)}var x=initialize({"promise-client.js"(){}});' +
  'var u=E.makeMessageType("agent.v1.UserMessage",[]),s=E.makeMessageType("agent.v1.ConversationStep",[]),t=E.makeMessageType("agent.v1.ConversationTurnStructure",[]);' +
  'var o=E.makeMessageType("agent.v1.SubagentModelOverride",[]);' +
  'var modelService={getAvailableDefaultModels(){return[...this._availableDefaultModels()]}};' +
  'var eh=new (class{constructor(){this._agentHostEnabled=(c||l)&&u,e.info("topology")}})();' +
  'rJo=["anysphere.cursor-resolver","anysphere.cursor-always-local","x"];';
const byId = result => Object.fromEntries(result.anchors.map(anchor => [anchor.id, anchor]));

test('anchor counts: every anchor is unique in an original bundle', () => {
  const result = anchorCounts(original), anchors = byId(result);
  assert.equal(result.adapter, false);
  assert.equal(result.ok, true);
  for (const id of ['promise_client', 'client_factory', 'model_getter', 'type_UserMessage', 'agent_host', 'glass_list', 'subagent_override']) {
    assert.equal(anchors[id].count, 1, id); assert.equal(anchors[id].patched, 0, id);
  }
});

test('anchor counts: a patched bundle reports adapted anchors instead of missing ones', () => {
  const { patched } = patchSource(original, rendererSource, config);
  const result = anchorCounts(patched), anchors = byId(result);
  assert.equal(result.adapter, true);
  assert.equal(result.ok, true);
  assert.deepEqual([anchors.client_factory.count, anchors.client_factory.patched], [0, 1]);
  assert.deepEqual([anchors.model_getter.count, anchors.model_getter.patched], [0, 1]);
  // Append-only seam keeps the original assignment next to the override.
  assert.deepEqual([anchors.agent_host.count, anchors.agent_host.patched], [1, 1]);
  assert.deepEqual([anchors.glass_list.count, anchors.glass_list.patched], [0, 1]);
  // The injected runtime block must not be counted as Cursor code.
  assert.equal(anchors.type_UserMessage.count, 1);
});

test('anchor counts: missing and ambiguous anchors are flagged', () => {
  const missing = anchorCounts(original.replace('getAvailableDefaultModels(){return', 'getModels(){return'));
  assert.equal(missing.ok, false);
  assert.equal(byId(missing).model_getter.ok, false);
  const ambiguous = anchorCounts(original + 'var z=E.makeMessageType("agent.v1.UserMessage",[]);');
  assert.equal(ambiguous.ok, false);
  assert.equal(byId(ambiguous).type_UserMessage.count, 2);
  // Optional anchors may be absent on older Cursor builds.
  const old = anchorCounts(original.replace('this._agentHostEnabled=(c||l)&&u,', ''));
  assert.equal(old.ok, true);
  assert.equal(byId(old).agent_host.count, 0);
});

test('anchor check in diagnostics lists counts and names the broken anchor', async () => {
  const good = { anchors: async () => [{ kind: 'workbench', file: 'w.js', ...anchorCounts(original) }] };
  const ok = await diagnostics.anchorCheck(good);
  assert.equal(ok.status, 'ok'); assert.match(ok.detail, /client_factory=1/);
  const broken = { anchors: async () => [{ kind: 'glass', file: 'g.js', ...anchorCounts(original.replace('"promise-client.js"', '"other.js"')) }] };
  const bad = await diagnostics.anchorCheck(broken);
  assert.equal(bad.status, 'error'); assert.match(bad.detail, /Glass·模型客户端入口 0 处/);
  assert.equal((await diagnostics.anchorCheck({})).status, 'skip');
});

// ---------- subagent model (Cursor "Task Models") ----------
const session = { childModelId: 'kiro-bridge/claude-opus-5.5-thinking', childModelParameters: [{ id: 'reasoning_effort', value: 'high' }],
  conversationId: 'conv-1', rootConversationId: 'conv-1' };
const task = tools.EXTENDED_TOOLS.find(item => item.name === 'task');
const args = (input, overrides) => tools.nativeArgsFor(task, { description: 'd', prompt: 'p', ...input }, 'c', {}, { ...session, subagentModelOverrides: overrides });

test('Task Models: a model chosen for explore is used for explore subagents only', () => {
  const overrides = [{ subagentType: 'explore', model: { modelId: 'kiro-bridge/claude-haiku-5', parameters: [{ id: 'reasoning_effort', value: 'low' }] } }];
  const explore = args({ subagent_type: 'explore' }, overrides);
  assert.equal(explore.modelId, 'kiro-bridge/claude-haiku-5');
  assert.deepEqual(explore.modelParameters, [{ id: 'reasoning_effort', value: 'low' }]);
  // The scout role maps to explore, so it follows the same setting.
  assert.equal(args({ role: 'scout' }, overrides).modelId, 'kiro-bridge/claude-haiku-5');
  const general = args({}, overrides);
  assert.equal(general.modelId, session.childModelId);
  assert.deepEqual(general.modelParameters, session.childModelParameters);
});

test('Task Models: default, inherit and no setting keep the parent model; disable refuses', () => {
  assert.equal(args({ subagent_type: 'explore' }, undefined).modelId, session.childModelId);
  assert.equal(args({ subagent_type: 'explore' }, [{ subagentType: 'explore', inherit: true }]).modelId, session.childModelId);
  assert.equal(args({ subagent_type: 'explore' }, [{ subagentType: 'explore', model: { modelId: 'default' } }]).modelId, session.childModelId);
  assert.throws(() => args({ subagent_type: 'explore' }, [{ subagentType: 'explore', disabled: true }]), /已禁用 explore/);
  assert.equal(args({ subagent_type: 'debug' }, [{ subagentType: 'explore', disabled: true }]).modelId, session.childModelId);
});
