'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto, randomUUID } = require('node:crypto');
const { compile } = require('../scripts/cursor-schema.cjs');
const { AccountVault, EncryptedHistory } = require('../src/accounts.cjs');
const { BridgeServer } = require('../src/server.cjs');
const { AgentSession, toolsFor } = require('../src/agent.cjs');
const { decorateModels } = require('../src/model-catalog.cjs');
const { Secrets, Queue, temporary, fakeAccount } = require('./helpers.cjs');
const appRoot = process.env.CURSOR_APP_ROOT || (process.platform === 'win32' ? 'E:/cursor/resources/app' : '/Applications/Cursor.app/Contents/Resources/app');
const workbench = path.join(appRoot, 'out/vs/workbench/workbench.desktop.main.js');
const schemas = fs.existsSync(workbench) ? compile(fs.readFileSync(workbench, 'utf8')) : undefined;
const skip = !schemas && 'Set CURSOR_APP_ROOT to validate against an installed Cursor build';
const service = schemas && { typeName: 'agent.v1.AgentService', methods: {
  run: { I: schemas.type('agent.v1.AgentClientMessage'), O: schemas.type('agent.v1.AgentServerMessage') },
  getUsableModels: { O: schemas.type('agent.v1.GetUsableModelsResponse') },
} };
function renderer(port, token) {
  const sandbox = { fetch, crypto: webcrypto, Headers, AbortController, AbortSignal, TextDecoder, Uint8Array, setTimeout, clearTimeout, btoa, console };
  vm.createContext(sandbox);
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer.js'), 'utf8').replace('__KIRO_BRIDGE_CONFIG__', JSON.stringify({ url: 'http://127.0.0.1:' + port, token }));
  vm.runInContext(source, sandbox);
  sandbox.__kiroBridge.nativeType = name => schemas.type('agent.v1.' + name);
  return sandbox.__kiroBridge;
}
async function setup(t, provider, getCatalog = async () => [{ id: 'fixture-model', name: 'Fixture Model' }]) {
  const folder = await temporary();
  const secrets = new Secrets(), vault = new AccountVault(secrets); await vault.import(JSON.stringify(fakeAccount()));
  const history = await EncryptedHistory.create(path.join(folder, 'history'), secrets);
  // Bind an ephemeral port, then release it before constructing the test server.
  const probe = require('node:net').createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve)); const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const token = 'test-local-auth-' + randomUUID();
  const server = new BridgeServer({ port, token, vault, provider, history, getCatalog, enabled: true });
  await server.start();
  t.after(async () => { await server.close(); await fsp.rm(folder, { recursive: true, force: true }); });
  return { folder, port, token, server, vault, history };
}

test('native model catalog keeps variants after Cursor private-inference refresh and enables model parameters', { skip }, async t => {
  const models = decorateModels([{ id: 'fixture-model', name: 'Fixture Model' }]);
  const state = await setup(t, {}, async () => models), bridge = renderer(state.port, state.token);
  t.after(() => bridge.stop());
  const aiService = { typeName: 'aiserver.v1.AiService', methods: { availableModels: { O: schemas.type('aiserver.v1.AvailableModelsResponse') } } };
  const official = aiService.methods.availableModels.O.fromJson({ models: [{ name: 'official-model', supportsAgent: true }], modelNames: ['official-model'] });
  const wrapped = bridge.wrapClient({ availableModels: async () => official }, aiService);
  const list = await wrapped.availableModels({});
  const names = list.models.map(model => model.name);
  assert.ok(names.includes('official-model'));
  assert.ok(names.includes('kiro-bridge/fixture-model'));
  assert.ok(names.includes('kiro-bridge/fixture-model-thinking'));
  assert.ok(names.includes('kiro-bridge/fixture-model-agentic'));
  assert.ok(names.includes('kiro-bridge/fixture-model-thinking-agentic'));
  assert.equal(list.useModelParameters, true);
  const thinking = list.models.find(model => model.name === 'kiro-bridge/fixture-model-thinking');
  assert.equal(thinking.supportsThinking, true);
  assert.equal(thinking.parameterDefinitions[0].id, 'reasoning_effort');
  assert.deepEqual(thinking.parameterDefinitions[0].parameterType.enumParameter.values.map(value => value.value),
    ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

  // Cursor flips this flag during its second startup refresh. It must not hide Kiro models.
  await new Promise(resolve => setTimeout(resolve, 40));
  const merged = bridge.mergeModels({ isPrivateInferenceMode: () => true }, [{ name: 'official-model' }]);
  assert.ok(merged.some(model => model.name === 'kiro-bridge/fixture-model-thinking-agentic'));

  let fellBack = false;
  const client = bridge.wrapClient({ async *run(input) {
    fellBack = true; for await (const _ of input) break;
    yield service.methods.run.O.fromJson({ interactionUpdate: { textDelta: { text: 'official response' } } });
  } }, service);
  const input = new Queue();
  input.push(service.methods.run.I.fromJson({ runRequest: { requestedModel: { modelId: 'official-model' } } }));
  input.close();
  let text = ''; for await (const item of client.run(input)) text += item.toJson().interactionUpdate?.textDelta?.text || '';
  assert.equal(text, 'official response'); assert.ok(fellBack);
});

test('native Agent runs text -> read -> write -> shell -> text and saves a valid Cursor checkpoint', { skip, timeout: 15000 }, async t => {
  let calls = 0; const generated = [];
  const provider = { async *generate(messages, options) {
    calls++; generated.push({ messages: structuredClone(messages), options });
    if (calls === 1) {
      yield { type: 'text', text: '读取文件。' };
      yield { type: 'tool', toolUseId: 'read-1', name: 'read_file', input: { path: filename }, stop: true };
    } else if (calls === 2) {
      assert.ok(messages.at(-1).toolResults[0].content[0].text.includes('before'));
      yield { type: 'tool', toolUseId: 'write-1', name: 'write_file', input: { path: filename, content: 'after' }, stop: true };
    } else if (calls === 3) {
      yield { type: 'tool', toolUseId: 'shell-1', name: 'run_terminal_command', input: { command: 'echo simulated' }, stop: true };
    } else { yield { type: 'text', text: '修改完成。' }; yield { type: 'usage', data: { inputTokens: 100, outputTokens: 20 } }; }
  } };
  const state = await setup(t, provider), filename = path.join(state.folder, 'sample.txt');
  await fsp.writeFile(filename, 'before');
  const input = new Queue(), conversationId = randomUUID();
  input.push(service.methods.run.I.fromJson({ runRequest: {
    conversationId, modelDetails: { modelId: 'kiro-bridge/fixture-model' },
    action: { userMessageAction: { userMessage: { text: '修改测试文件', messageId: randomUUID(), mode: 'AGENT_MODE_AGENT' }, requestContext: { env: { workspacePaths: [state.folder] } } } }, conversationState: { turns: [] },
  } }));
  const bridge = renderer(state.port, state.token), client = bridge.wrapClient({ run() { throw new Error('Must not call the official model route'); } }, service);
  t.after(() => bridge.stop());
  const events = [], blobs = new Map(); let checkpoint;
  try {
    for await (const message of client.run(input)) {
      const json = message.toJson(); events.push(json);
      if (json.execServerMessage) {
        const exec = json.execServerMessage; let result;
        if (exec.readArgs) result = { readResult: { success: { path: exec.readArgs.path, content: await fsp.readFile(exec.readArgs.path, 'utf8'), totalLines: 1, fileSize: '6' } } };
        else if (exec.writeArgs) { await fsp.writeFile(exec.writeArgs.path, exec.writeArgs.fileText); result = { writeResult: { success: {} } }; }
        else if (exec.shellArgs) {
          assert.equal(exec.shellArgs.skipApproval || false, false);
          assert.equal(exec.shellArgs.parsingResult?.parsingFailed, true);
          result = { shellResult: { success: { exitCode: 0, stdout: 'simulated', stderr: '' } } };
        } else throw new Error('Unexpected native tool ' + JSON.stringify(exec));
        input.push(service.methods.run.I.fromJson({ execClientMessage: { id: exec.id, execId: exec.execId, ...result } }));
      }
      if (json.kvServerMessage) {
        const kv = json.kvServerMessage; blobs.set(kv.setBlobArgs.blobId, Buffer.from(kv.setBlobArgs.blobData, 'base64'));
        input.push(service.methods.run.I.fromJson({ kvClientMessage: { id: kv.id, setBlobResult: {} } }));
      }
      if (json.conversationCheckpointUpdate) checkpoint = json.conversationCheckpointUpdate;
    }
  } finally { input.close(); }
  assert.equal(await fsp.readFile(filename, 'utf8'), 'after'); assert.equal(calls, 4);
  assert.ok(events.some(event => event.interactionUpdate?.turnEnded));
  assert.equal(checkpoint.turns.length, 1);
  const turn = schemas.type('agent.v1.ConversationTurnStructure').fromBinary(blobs.get(checkpoint.turns[0])).toJson().agentConversationTurn;
  assert.ok(turn.steps.length >= 5); assert.equal(turn.userMessageId.length, 36);
  const user = schemas.type('agent.v1.UserMessage').fromBinary(blobs.get(turn.userMessage)).toJson(); assert.equal(user.text, '修改测试文件');
  for (const step of turn.steps) schemas.type('agent.v1.ConversationStep').fromBinary(blobs.get(step));
  const account = await state.vault.active(); assert.equal((await state.history.get(account.id + '/' + conversationId)).at(-1).content, '修改完成。');
});

test('Ask and Plan turns have read-only tools; unrecognized tools do not execute', async () => {
  for (const tool of toolsFor({ mcpTools: { mcpTools: [] } }, true)) assert.ok(tool.readOnly);
  assert.ok(!toolsFor({}, true).some(tool => tool.name === 'write_file' || tool.name === 'run_terminal_command'));
});

test('local bridge rejects unauthenticated requests, foreign web origins, and DNS-rebinding Host headers', async t => {
  const { port, token } = await setup(t, {}), url = 'http://127.0.0.1:' + port;
  assert.equal((await fetch(url + '/catalog')).status, 401);
  assert.equal((await fetch(url + '/catalog', { headers: { authorization: 'Bearer ' + token, origin: 'https://example.invalid' } })).status, 403);
  const response = await new Promise((resolve, reject) => {
    require('node:http').get(url + '/health', { headers: { host: 'foreign.invalid', authorization: 'Bearer ' + token } }, res => { res.resume(); resolve(res); }).on('error', reject);
  }); assert.equal(response.statusCode, 403);
});

test('Thinking + Agentic variants survive a prewarm-first Cursor stream and preserve model parameters', { skip, timeout: 10000 }, async t => {
  const schema = {
    type: 'object',
    properties: {
      thinking: { type: 'object', properties: {
        type: { type: 'string', enum: ['adaptive', 'disabled'] },
        display: { type: 'string', enum: ['omitted', 'summarized'] },
      } },
      output_config: { type: 'object', properties: {
        effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'], default: 'medium' },
      } },
    },
  };
  const models = decorateModels([{ id: 'fixture-model', name: 'Fixture Model', contextWindow: 128000, additionalModelRequestFieldsSchema: schema }]);
  const selectedVariant = models[0].variants.find(variant => variant.label === 'Thinking + Agentic');
  let generatedOptions;
  const provider = { async *generate(_messages, options) {
    generatedOptions = options;
    yield { type: 'text', text: '已完成。' };
  } };
  const state = await setup(t, provider, async () => models);
  const input = new Queue(), conversationId = randomUUID();
  input.push(service.methods.run.I.fromJson({ prewarmRequest: {} }));
  input.push(service.methods.run.I.fromJson({ runRequest: {
    conversationId,
    requestedModel: { modelId: 'fixture-model', parameters: [{ id: 'reasoning_effort', value: 'high' }] },
    modelDetails: { modelId: 'kiro-bridge/' + selectedVariant.id, displayModelId: 'kiro-bridge/' + selectedVariant.id },
    action: { userMessageAction: {
      userMessage: { text: '完成这个小任务', messageId: randomUUID(), mode: 'AGENT_MODE_AGENT' },
      requestContext: { env: { workspacePaths: [state.folder] } },
    } },
    conversationState: { turns: [] },
  } }));
  const bridge = renderer(state.port, state.token);
  t.after(() => bridge.stop());
  const aiService = { typeName: 'aiserver.v1.AiService', methods: {
    availableModels: { O: schemas.type('aiserver.v1.AvailableModelsResponse') },
  } };
  const aiClient = bridge.wrapClient({
    availableModels: async () => aiService.methods.availableModels.O.fromJson({ models: [], modelNames: [] }),
  }, aiService);
  const available = await aiClient.availableModels({});
  const thinkingEntry = available.models.find(model => model.name === 'kiro-bridge/' + selectedVariant.id);
  assert.ok(thinkingEntry);
  assert.equal(thinkingEntry.supportsThinking, true);
  assert.deepEqual(thinkingEntry.parameterDefinitions[0].parameterType.enumParameter.values.map(value => value.value), ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  const agentClient = bridge.wrapClient({
    getUsableModels: async () => service.methods.getUsableModels.O.fromJson({ models: [] }),
  }, service);
  const usable = await agentClient.getUsableModels({});
  assert.ok(usable.models.some(model => model.modelId === 'kiro-bridge/' + selectedVariant.id && model.thinkingDetails));
  const client = bridge.wrapClient({ run() { throw new Error('自定义模型请求不应进入 Cursor 官方模型路由'); } }, service);
  const events = [];
  try {
    for await (const message of client.run(input)) {
      const json = message.toJson(); events.push(json);
      if (json.kvServerMessage) {
        input.push(service.methods.run.I.fromJson({ kvClientMessage: {
          id: json.kvServerMessage.id, setBlobResult: {},
        } }));
      }
    }
  } finally { input.close(); }
  assert.equal(generatedOptions.modelId, 'fixture-model');
  assert.equal(generatedOptions.thinkingEnabled, true);
  assert.equal(generatedOptions.agenticEnabled, true);
  assert.equal(generatedOptions.thinkingEffort, 'high');
  assert.equal(generatedOptions.modelMetadata.additionalModelRequestFieldsSchema.properties.output_config.properties.effort.default, 'medium');
  assert.match(generatedOptions.system, /Agentic execution mode/);
  assert.ok(events.some(event => event.interactionUpdate?.turnEnded));
});

test('cancelling while a native tool is waiting releases the session and its conversation lock', { skip, timeout: 5000 }, async t => {
  const provider = { async *generate() { yield { type: 'tool', toolUseId: 'waiting', name: 'read_file', input: { path: '/fixture' }, stop: true }; } };
  const state = await setup(t, provider), input = new Queue(), controller = new AbortController();
  input.push(service.methods.run.I.fromJson({ runRequest: {
    conversationId: randomUUID(), requestedModel: { modelId: 'kiro-bridge/fixture-model' },
    action: { userMessageAction: { userMessage: { text: 'read', messageId: randomUUID() }, requestContext: { env: { workspacePaths: ['/fixture'] } } } },
  } }));
  const bridge = renderer(state.port, state.token);
  t.after(() => bridge.stop());
  const client = bridge.wrapClient({ run() { throw new Error('unexpected fallback'); } }, service);
  await assert.rejects(async () => {
    for await (const message of client.run(input, { signal: controller.signal })) {
      if (message.toJson().execServerMessage) controller.abort(new Error('test cancellation'));
    }
  });
  input.close();
  for (let i = 0; i < 20 && state.server.sessions.size; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(state.server.sessions.size, 0); assert.equal(state.server.locks.size, 0);
});

test('0.3.0 tools run end-to-end: thinking, edit_file, todos, lints, subagent, image input, checkpoint', { skip, timeout: 20000 }, async t => {
  let calls = 0; const seen = [];
  const image = Buffer.from('fake-png').toString('base64');
  const provider = { async *generate(messages, options) {
    calls++; seen.push({ messages: structuredClone(messages), options });
    if (calls === 1) {
      assert.deepEqual(messages.at(-1).images, [{ format: 'png', bytes: image }]);
      yield { type: 'thinking', text: 'Plan: edit then verify.' };
      yield { type: 'text', text: '开始。' };
      yield { type: 'tool', toolUseId: 'todo-1', name: 'update_todos', input: { merge: false, todos: [{ id: 'a', content: 'Edit file', status: 'in_progress' }] }, stop: true };
      yield { type: 'tool', toolUseId: 'edit-1', name: 'edit_file', input: { path: filename, old_string: 'before', new_string: 'after' }, stop: true };
    } else if (calls === 2) {
      const results = messages.at(-1).toolResults;
      assert.match(results[0].content[0].text, /Checklist updated/);
      assert.match(results[1].content[0].text, /1 replacement/);
      yield { type: 'tool', toolUseId: 'lint-1', name: 'read_lints', input: { paths: [filename] }, stop: true };
      yield { type: 'tool', toolUseId: 'task-1', name: 'task', input: { description: 'Review', prompt: 'Review the change', subagent_type: 'explore' }, stop: true };
    } else {
      const results = messages.at(-1).toolResults;
      assert.match(results[0].content[0].text, /1 diagnostic/);
      assert.match(results[1].content[0].text, /Looks correct\./);
      yield { type: 'text', text: '完成。' };
    }
  } };
  const state = await setup(t, provider), filename = path.join(state.folder, 'sample.txt');
  await fsp.writeFile(filename, 'x before y');
  const input = new Queue(), conversationId = randomUUID();
  input.push(service.methods.run.I.fromJson({ runRequest: {
    conversationId, modelDetails: { modelId: 'kiro-bridge/fixture-model-thinking' },
    action: { userMessageAction: { userMessage: { text: '', messageId: randomUUID(), mode: 'AGENT_MODE_AGENT',
      selectedContext: { selectedImages: [{ data: image, uuid: 'img-1', path: 'shot.png', mimeType: 'image/png', dimension: { width: 1, height: 1 } }] } },
      requestContext: { env: { workspacePaths: [state.folder] } } } }, conversationState: { turns: [] },
  } }));
  const bridge = renderer(state.port, state.token), client = bridge.wrapClient({ run() { throw new Error('Must not call the official model route'); } }, service);
  t.after(() => bridge.stop());
  const events = [], blobs = new Map(); let checkpoint, subagent;
  try {
    for await (const message of client.run(input)) {
      const json = message.toJson(); events.push(json);
      if (json.execServerMessage) {
        const exec = json.execServerMessage; let result;
        if (exec.readArgs) result = { readResult: { success: { path: exec.readArgs.path, content: await fsp.readFile(exec.readArgs.path, 'utf8'), totalLines: 1, fileSize: '10' } } };
        else if (exec.writeArgs) { await fsp.writeFile(exec.writeArgs.path, exec.writeArgs.fileText); result = { writeResult: { success: {} } }; }
        else if (exec.diagnosticsArgs) result = { diagnosticsResult: { success: { path: exec.diagnosticsArgs.path, totalDiagnostics: 1, diagnostics: [{
          severity: 'DIAGNOSTIC_SEVERITY_WARNING', range: { start: { line: 0, column: 0 }, end: { line: 0, column: 1 } }, message: 'unused', source: 'lint', code: 'w1' }] } } };
        else if (exec.subagentArgs) { subagent = exec.subagentArgs; result = { subagentResult: { success: { agentId: 'child-1', finalMessage: 'Looks correct.', toolCallCount: 3 } } }; }
        else throw new Error('Unexpected native tool ' + JSON.stringify(exec));
        input.push(service.methods.run.I.fromJson({ execClientMessage: { id: exec.id, execId: exec.execId, ...result } }));
      }
      if (json.kvServerMessage) {
        const kv = json.kvServerMessage; blobs.set(kv.setBlobArgs.blobId, Buffer.from(kv.setBlobArgs.blobData, 'base64'));
        input.push(service.methods.run.I.fromJson({ kvClientMessage: { id: kv.id, setBlobResult: {} } }));
      }
      if (json.conversationCheckpointUpdate) checkpoint = json.conversationCheckpointUpdate;
    }
  } finally { input.close(); }
  assert.equal(await fsp.readFile(filename, 'utf8'), 'x after y');
  assert.equal(calls, 3);
  // Subagent inherits the parent Kiro model and runs locally, read-only for explore.
  assert.equal(subagent.modelId, 'kiro-bridge/fixture-model-thinking');
  assert.equal(subagent.readonly, true);
  assert.equal(subagent.environment, 'SUBAGENT_EXECUTION_ENVIRONMENT_LOCAL');
  assert.equal(subagent.parentConversationId, conversationId);
  const updates = events.map(event => event.interactionUpdate).filter(Boolean);
  assert.ok(updates.some(update => update.thinkingDelta?.text === 'Plan: edit then verify.'));
  assert.ok(updates.some(update => update.thinkingCompleted));
  const completedCards = updates.filter(update => update.toolCallCompleted).map(update => Object.keys(update.toolCallCompleted.toolCall).find(key => key.endsWith('ToolCall')));
  assert.deepEqual(completedCards, ['updateTodosToolCall', 'editToolCall', 'readLintsToolCall', 'taskToolCall']);
  // Checkpoint stays decodable with the new step kinds (thinking + new tool cards).
  const turn = schemas.type('agent.v1.ConversationTurnStructure').fromBinary(blobs.get(checkpoint.turns[0])).toJson().agentConversationTurn;
  const kinds = turn.steps.map(step => Object.keys(schemas.type('agent.v1.ConversationStep').fromBinary(blobs.get(step)).toJson())[0]);
  assert.ok(kinds.includes('thinkingMessage'));
  assert.ok(kinds.filter(kind => kind === 'toolCall').length >= 4);
  // The top-level agent is offered every new tool, including task.
  const offered = seen[0].options.tools.map(tool => tool.name);
  for (const name of ['task', 'edit_file', 'update_todos', 'read_lints', 'fetch_url', 'run_background_command', 'write_shell_stdin']) assert.ok(offered.includes(name), name);
  // Todos persist with the conversation for the next turn.
  const account = await state.vault.active();
  const todos = await state.history.get(account.id + '/' + conversationId + '#todos');
  assert.deepEqual(todos.map(item => [item.id, item.status]), [['a', 'in_progress']]);
});

test('Task Models: explore model chosen in Cursor settings reaches the subagent exec through the real schema', { skip, timeout: 10000 }, async t => {
  let calls = 0;
  const provider = { async *generate() {
    calls++;
    if (calls === 1) yield { type: 'tool', toolUseId: 'task-1', name: 'task', input: { description: 'Scan', prompt: 'Map callers', subagent_type: 'explore' }, stop: true };
    else yield { type: 'text', text: 'done' };
  } };
  const state = await setup(t, provider), input = new Queue();
  input.push(service.methods.run.I.fromJson({ runRequest: {
    conversationId: randomUUID(), modelDetails: { modelId: 'kiro-bridge/fixture-model' },
    subagentModelOverrides: [{ subagentType: 'explore', model: { modelId: 'kiro-bridge/fixture-model-thinking', parameters: [{ id: 'reasoning_effort', value: 'low' }] } }],
    action: { userMessageAction: { userMessage: { text: 'go', messageId: randomUUID(), mode: 'AGENT_MODE_AGENT' }, requestContext: { env: { workspacePaths: [state.folder] } } } },
    conversationState: { turns: [] },
  } }));
  const bridge = renderer(state.port, state.token), client = bridge.wrapClient({ run() { throw new Error('unexpected fallback'); } }, service);
  t.after(() => bridge.stop());
  let subagent;
  try {
    for await (const message of client.run(input)) {
      const json = message.toJson();
      if (json.execServerMessage?.subagentArgs) {
        subagent = json.execServerMessage.subagentArgs;
        input.push(service.methods.run.I.fromJson({ execClientMessage: { id: json.execServerMessage.id, execId: json.execServerMessage.execId,
          subagentResult: { success: { agentId: 'child', finalMessage: 'ok', toolCallCount: 1 } } } }));
      }
      if (json.kvServerMessage) input.push(service.methods.run.I.fromJson({ kvClientMessage: { id: json.kvServerMessage.id, setBlobResult: {} } }));
    }
  } finally { input.close(); }
  assert.equal(subagent.modelId, 'kiro-bridge/fixture-model-thinking');
  assert.deepEqual(subagent.modelParameters, [{ id: 'reasoning_effort', value: 'low' }]);
});

test('subagent child run: renderer forwards subagentTypeName and the child gets no task tool', { skip, timeout: 10000 }, async t => {
  let options;
  const provider = { async *generate(messages, opts) { options = opts; yield { type: 'text', text: 'child report' }; } };
  const state = await setup(t, provider), input = new Queue();
  input.push(service.methods.run.I.fromJson({ runRequest: {
    conversationId: randomUUID(), subagentTypeName: 'explore', modelDetails: { modelId: 'kiro-bridge/fixture-model' },
    action: { userMessageAction: { userMessage: { text: 'investigate', messageId: randomUUID(), mode: 'AGENT_MODE_AGENT' }, requestContext: { env: { workspacePaths: [state.folder] } } } },
    conversationState: { turns: [] },
  } }));
  const bridge = renderer(state.port, state.token), client = bridge.wrapClient({ run() { throw new Error('unexpected fallback'); } }, service);
  t.after(() => bridge.stop());
  try {
    for await (const message of client.run(input)) {
      const json = message.toJson();
      if (json.kvServerMessage) input.push(service.methods.run.I.fromJson({ kvClientMessage: { id: json.kvServerMessage.id, setBlobResult: {} } }));
    }
  } finally { input.close(); }
  assert.ok(options, 'child turn reached Kiro');
  assert.ok(!options.tools.some(tool => tool.name === 'task'), 'subagents must not spawn subagents');
  assert.match(options.system, /You are a subagent/);
});
