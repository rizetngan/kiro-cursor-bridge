'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const { AccountVault, EncryptedHistory, parseAccounts, digest } = require('../src/accounts.cjs');
const { KiroClient, buildPayload } = require('../src/kiro.cjs');
const { decorateModels } = require('../src/model-catalog.cjs');
const { decodeEventStream } = require('../src/eventstream.cjs');
const { Compatibility, patchSource, RUNTIME_VERSION } = require('../src/compat.cjs');
const { writerRequest, relativeManifest } = require('../src/permissions.cjs');
const { Secrets, eventFrame, temporary, fakeAccount } = require('./helpers.cjs');

test('account import is atomic, validates every entry, and persists rotating credentials only in secret storage', async () => {
  const secrets = new Secrets(), vault = new AccountVault(secrets);
  await vault.import(JSON.stringify([fakeAccount()]));
  assert.equal((await vault.active()).provider, 'Github');
  await assert.rejects(vault.import(JSON.stringify([fakeAccount(), { accessToken: 'bad' }])));
  assert.equal((await vault.list()).length, 1);
  await vault.import(JSON.stringify([{ ...fakeAccount(), accessToken: 'rotated-test-token' }]));
  assert.equal((await vault.active()).accessToken, 'rotated-test-token');
  assert.throws(() => parseAccounts('[1]'));
});

test('conversation cache is encrypted and separated by account', async t => {
  const folder = await temporary(); t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const store = await EncryptedHistory.create(folder, new Secrets());
  const message = [{ role: 'user', content: 'private conversation fixture' }];
  await store.set('account-1/chat-1', message);
  assert.deepEqual(await store.get('account-1/chat-1'), message);
  assert.deepEqual(await store.get('account-2/chat-1'), []);
  assert.ok(!(await fs.readFile(store.file('account-1/chat-1'))).includes(Buffer.from('private conversation fixture')));
  await store.removeAccount('account-1'); assert.deepEqual(await store.get('account-1/chat-1'), []);
});

test('AWS eventstream handles arbitrary fragmentation, rejects corruption, truncation, and stream-level exceptions', async () => {
  const bytes = eventFrame('assistantResponseEvent', { content: '你好' });
  const frames = [];
  for await (const event of decodeEventStream(Readable.from([...bytes].map(byte => Buffer.from([byte]))))) frames.push(event);
  assert.equal(frames[0].payload.content, '你好');
  const corrupted = Buffer.from(bytes); corrupted[corrupted.length - 6] ^= 1;
  await assert.rejects(async () => { for await (const _ of decodeEventStream(Readable.from([corrupted]))) {} }, /校验/);
  await assert.rejects(async () => { for await (const _ of decodeEventStream(Readable.from([bytes.subarray(0, -2)]))) {} }, /提前结束/);
  await assert.rejects(async () => { for await (const _ of decodeEventStream(Readable.from([eventFrame('exception', {}, 'exception')]))) {} }, /流内错误/);
});

test('Kiro payload retains tool-use IDs, tool results, role alternation and the latest user message', () => {
  const payload = buildPayload([
    { role: 'user', content: 'read a file' },
    { role: 'assistant', content: '', toolUses: [{ toolUseId: 'call-1', name: 'read_file', input: { path: '/tmp/test' } }] },
    { role: 'user', content: '', toolResults: [{ toolUseId: 'call-1', content: [{ text: 'file content' }], status: 'success' }] },
  ], { modelId: 'example-model', system: 'be accurate', tools: [{ name: 'read_file', description: 'read', inputSchema: { type: 'object' } }] });
  assert.equal(payload.conversationState.history[1].assistantResponseMessage.toolUses[0].toolUseId, 'call-1');
  assert.equal(payload.conversationState.currentMessage.userInputMessage.userInputMessageContext.toolResults[0].toolUseId, 'call-1');
  assert.ok(payload.conversationState.history[0].userInputMessage.content.includes('be accurate'));
});

test('Kiro Claude Thinking uses Austin prompt controls and required inference configuration', () => {
  const [model] = decorateModels([{ id: 'claude-opus-5.5', name: 'Claude Opus 5.5' }]);
  const options = {
    modelId: model.id, modelMetadata: model, thinkingEnabled: true,
    thinkingEffort: 'high', conversationId: 'cursor-chat-fixed', maxTokens: 64000,
  };
  const payload = buildPayload([{ role: 'user', content: 'test' }], options);
  assert.equal(payload.inferenceConfig.maxTokens, 32000);
  assert.ok(payload.conversationState.currentMessage.userInputMessage.content.includes('<thinking_mode>enabled</thinking_mode>'));
  assert.ok(payload.conversationState.currentMessage.userInputMessage.content.includes('<max_thinking_length>24576</max_thinking_length>'));
  assert.equal(payload.additionalModelRequestFields, undefined);
  assert.notEqual(payload.conversationState.conversationId, payload.conversationState.agentContinuationId);
  const repeated = buildPayload([{ role: 'user', content: 'next' }], options);
  assert.equal(payload.conversationState.conversationId, repeated.conversationState.conversationId);
  assert.equal(payload.conversationState.agentContinuationId, repeated.conversationState.agentContinuationId);
});

test('GPT 5.6 Thinking uses native reasoning.effort fields', () => {
  const [model] = decorateModels([{ id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol' }]);
  const payload = buildPayload([{ role: 'user', content: 'test' }], {
    modelId: model.id, modelMetadata: model, thinkingEnabled: true, thinkingEffort: 'max',
  });
  assert.deepEqual(payload.additionalModelRequestFields, { reasoning: { effort: 'xhigh' } });
  assert.doesNotMatch(payload.conversationState.currentMessage.userInputMessage.content, /<thinking_mode>/);
  assert.equal(payload.inferenceConfig.maxTokens, 8192);
});

test('Kiro model discovery preserves reasoning schema, modalities and token limits', async () => {
  const vault = new AccountVault(new Secrets()); await vault.import(JSON.stringify(fakeAccount()));
  const schema = { type: 'object', properties: { reasoning: { type: 'object', properties: { effort: { type: 'string', enum: ['low', 'medium', 'high'] } } } } };
  const calls = [];
  const client = new KiroClient(vault, { request: async (url, options) => {
    calls.push({ url, options });
    if (url.includes('q.')) { const response = Readable.from([]); response.statusCode = 403; return response; }
    const response = Readable.from([JSON.stringify({ models: [{
      modelId: 'gpt-5.6-sol', modelName: 'GPT-5.6 Sol',
      tokenLimits: { maxInputTokens: 256000, maxOutputTokens: 64000 },
      supportedInputTypes: ['TEXT', 'IMAGE'], additionalModelRequestFieldsSchema: schema,
    }] })]);
    response.statusCode = 200; return response;
  } });
  const [model] = await client.listModels();
  assert.deepEqual(calls.map(call => new URL(call.url).hostname), [
    'q.us-east-1.amazonaws.com', 'codewhisperer.us-east-1.amazonaws.com',
  ]);
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.headers.Accept, 'application/json');
  assert.match(calls[0].options.headers['User-Agent'], /KiroIDE-0.10.32-/);
  assert.equal(model.contextWindow, 256000);
  assert.equal(model.maxOutputTokens, 64000);
  assert.deepEqual(model.supportedInputTypes, ['TEXT', 'IMAGE']);
  assert.deepEqual(model.additionalModelRequestFieldsSchema, schema);
  assert.equal(model.reasoning.supportsThinking, true);
  assert.ok(model.variants.some(variant => variant.label === 'Thinking'));
});

test('compatibility detects the old runtime and upgrades it through the original backup', async t => {
  const root = await temporary(); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const app = path.join(root, 'app'), storage = path.join(root, 'state');
  await fs.mkdir(path.join(app, 'out', 'vs', 'workbench'), { recursive: true });
  const original = 'function client(a,b){return base(a,b)}var x=initialize({"promise-client.js"(){}});' +
    'var u=E.makeMessageType("agent.v1.UserMessage",[]),s=E.makeMessageType("agent.v1.ConversationStep",[]),t=E.makeMessageType("agent.v1.ConversationTurnStructure",[]);' +
    'var modelService={getAvailableDefaultModels(){return[...this._availableDefaultModels()]}};' +
    'var eh=new (class{constructor(){this._agentHostEnabled=(c||l)&&u,e.info("topology")}})();';
  const workbench = path.join(app, 'out', 'vs', 'workbench', 'workbench.desktop.main.js');
  await fs.writeFile(workbench, original); await fs.writeFile(path.join(app, 'package.json'), '{"version":"test"}');
  await fs.writeFile(path.join(app, 'product.json'), '{"checksums":{"vs/workbench/workbench.desktop.main.js":"original"}}');
  const compat = new Compatibility(app, storage, path.join(__dirname, '..', 'src', 'renderer.js'));
  await compat.install(await compat.plan({ url: 'http://127.0.0.1:28742', token: 'test-only' }));
  const current = await fs.readFile(workbench, 'utf8');
  const oldRuntime = current.replace(`version: ${RUNTIME_VERSION},`, 'version: 2,');
  assert.notEqual(oldRuntime, current, 'renderer runtime version must match RUNTIME_VERSION');
  await fs.writeFile(workbench, oldRuntime);
  const journalPath = path.join(storage, 'compatibility.json');
  const journal = JSON.parse(await fs.readFile(journalPath, 'utf8'));
  journal.targets[0].patchedHash = digest(oldRuntime);
  journal.patchedHash = digest(oldRuntime);
  await fs.writeFile(journalPath, JSON.stringify(journal, null, 2));
  const state = await compat.status();
  assert.equal(state.patched, false);
  assert.equal(state.upgradeRequired, true);
  assert.equal(state.runtimeVersion, 2);
  assert.equal(state.repairRequired, false);
  await compat.restore();
  assert.equal(await fs.readFile(workbench, 'utf8'), original);
  await compat.install(await compat.plan({ url: 'http://127.0.0.1:28742', token: 'test-only' }));
  const upgraded = await compat.status();
  assert.equal(upgraded.patched, true);
  assert.equal(upgraded.runtimeVersion, RUNTIME_VERSION);
});

test('compatibility patches both desktop and glass bundles and restores each independently', async t => {
  const root = await temporary(); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const app = path.join(root, 'app'), storage = path.join(root, 'state');
  await fs.mkdir(path.join(app, 'out', 'vs', 'workbench'), { recursive: true });
  const original = 'function client(a,b){return base(a,b)}var x=initialize({"promise-client.js"(){}});' +
    'var u=E.makeMessageType("agent.v1.UserMessage",[]),s=E.makeMessageType("agent.v1.ConversationStep",[]),t=E.makeMessageType("agent.v1.ConversationTurnStructure",[]);' +
    'var modelService={getAvailableDefaultModels(){return[...this._availableDefaultModels()]}};' +
    'var eh=new (class{constructor(){this._agentHostEnabled=(c||l)&&u,e.info("topology")}})();';
  const workbench = path.join(app, 'out', 'vs', 'workbench', 'workbench.desktop.main.js');
  const glass = path.join(app, 'out', 'vs', 'workbench', 'workbench.glass.main.js');
  // 两份 bundle 的工厂与类型标识符不同，模拟真实双 bundle。
  const glassOriginal = original.replace('function client(a,b){return base(a,b)}', 'function glassClient(a,b){return glassBase(a,b)}')
    .replace(/var u=E\./, 'var gu=GL.').replace(/var s=E\./, 'var gs=GL.').replace(/var t=E\./, 'var gt=GL.')
    .replace(/E\.makeMessageType/g, 'GL.makeMessageType');
  await fs.writeFile(workbench, original); await fs.writeFile(glass, glassOriginal);
  await fs.writeFile(path.join(app, 'package.json'), '{"version":"test"}');
  await fs.writeFile(path.join(app, 'product.json'), '{"checksums":{"vs/workbench/workbench.desktop.main.js":"original"}}');
  const compat = new Compatibility(app, storage, path.join(__dirname, '..', 'src', 'renderer.js'));
  assert.equal(compat.targets.length, 2);
  await compat.install(await compat.plan({ url: 'http://127.0.0.1:28742', token: 'test-only' }));
  const state = await compat.status();
  assert.equal(state.patched, true);
  assert.ok((await fs.readFile(workbench, 'utf8')).includes('KIRO_BRIDGE_RUNTIME_START'));
  assert.ok((await fs.readFile(glass, 'utf8')).includes('KIRO_BRIDGE_RUNTIME_START'));
  assert.ok((await fs.readFile(glass, 'utf8')).includes('globalThis.__kiroBridge.wrapClient(__kcbClient'));
  // Agent Host 缝合：赋值点后追加覆盖语句，恢复后必须逐字节还原。
  assert.ok((await fs.readFile(workbench, 'utf8')).includes('KIRO_BRIDGE_AGENT_HOST_OFF */this._agentHostEnabled=!1,'));
  assert.ok((await fs.readFile(glass, 'utf8')).includes('KIRO_BRIDGE_AGENT_HOST_OFF */this._agentHostEnabled=!1,'));
  assert.ok((await fs.readFile(workbench, 'utf8')).includes('this._agentHostEnabled=(c||l)&&u,'));
  await compat.restore();
  assert.equal(await fs.readFile(workbench, 'utf8'), original);
  assert.equal(await fs.readFile(glass, 'utf8'), glassOriginal);
  assert.equal((await compat.status()).hasAdapter, false);
});

test('the elevated writer request stays within the UAC command-line budget', () => {
  const fsSync = require('node:fs');
  const template = fsSync.readFileSync(path.join(__dirname, '..', 'src', 'privileged-write.ps1'), 'utf8');
  // 真实规模：三文件事务 + 实际机器长度的目录路径（回归 0.2.10 的 27984/28000 险情）。
  const storage = 'C:\\Users\\somebody-with-a-long-name\\AppData\\Roaming\\Cursor\\User\\globalStorage\\local-toolbox.kiro-cursor-bridge';
  const appRoot = 'E:\\somewhere\\Cursor\\resources\\app';
  const transaction = path.join(storage, 'transactions', 'e'.repeat(64));
  const backup = path.join(storage, 'backups', 'a'.repeat(64));
  const files = ['workbench.desktop.main.js', 'workbench.glass.main.js'].map(name => ({
    target: path.join(appRoot, 'out', 'vs', 'workbench', name),
    beforePath: path.join(backup, name.replace('.main.js', '.original.js')),
    beforeHash: 'a'.repeat(64), afterPath: path.join(transaction, name.replace('.main.js', '.next.js')), afterHash: 'b'.repeat(64),
  }));
  files.push({ target: path.join(appRoot, 'product.json'), beforePath: path.join(backup, 'product.original.json'),
    beforeHash: 'a'.repeat(64), afterPath: path.join(transaction, 'product.next.json'), afterHash: 'b'.repeat(64) });
  const manifest = relativeManifest({ appRoot, storagePath: storage, transactionPath: transaction, files, operation: 'install' });
  const absoluteFiles = files.map(file => ({ ...file }));
  // 0.3.2: the manifest travels as a file; the command carries only its path and digest.
  const requestPath = path.join(transaction, 'privileged-request.json');
  const encoded = writerRequest(template, { path: requestPath, hash: 'c'.repeat(64) });
  assert.ok(encoded.length < 28000, `编码长度 ${encoded.length} 超过提权命令行预算`);
  // Length must not grow with the manifest: a much longer storage path changes it only by the request path.
  const longer = writerRequest(template, { path: path.join(storage, 'x'.repeat(200), 'privileged-request.json'), hash: 'c'.repeat(64) });
  assert.ok(longer.length - encoded.length < 1200, 'command length must not depend on the manifest size');
  assert.throws(() => writerRequest(template, { path: 'relative.json', hash: 'c'.repeat(64) }), /路径无效/);
  assert.throws(() => writerRequest(template, { path: requestPath, hash: 'nope' }), /摘要无效/);
  // 相对路径必须能解析回授权目标。
  manifest.files.forEach((file, index) => {
    const resolved = path.resolve(appRoot, file.target);
    assert.ok(['workbench.desktop.main.js', 'workbench.glass.main.js', 'product.json'].includes(path.basename(resolved)));
    assert.equal(path.resolve(storage, file.beforePath).toLowerCase(), path.resolve(absoluteFiles[index].beforePath).toLowerCase());
    assert.equal(path.resolve(storage, file.afterPath).toLowerCase(), path.resolve(absoluteFiles[index].afterPath).toLowerCase());
    assert.ok(!file.target.includes(':') && !file.beforePath.includes(':') && !file.afterPath.includes(':'));
  });
  // 模板压缩不改变可执行语句：占位符仍可替换，压缩后无整行注释。
  const code = template.replace('__KIRO_BRIDGE_REQUEST_PATH_BASE64__', 'x');
  const stripped = code.replace(/^\s*#.*$/gm, '').replace(/^[ \t]+/gm, '').replace(/\n{2,}/g, '\n');
  assert.doesNotMatch(stripped, /m'^#\s/);
  const decoded = Buffer.from(encoded, 'base64').toString('utf16le');
  assert.ok(decoded.includes("$requestHash = '" + 'c'.repeat(64) + "'"));
  assert.ok(!decoded.includes('__KIRO_BRIDGE_'), 'all placeholders are substituted');
});

test('token refresh is single-flight and saves rotated refresh tokens', async () => {
  const vault = new AccountVault(new Secrets()); await vault.import(JSON.stringify(fakeAccount()));
  let requests = 0;
  const client = new KiroClient(vault, { request: async () => {
    requests++; await new Promise(resolve => setTimeout(resolve, 15));
    const response = Readable.from([JSON.stringify({ accessToken: 'new-access', refreshToken: 'new-refresh', expiresIn: 3600 })]); response.statusCode = 200; return response;
  } });
  const account = await vault.active();
  await Promise.all([client.refresh(account), client.refresh(account)]);
  assert.equal(requests, 1); assert.equal((await vault.active()).refreshToken, 'new-refresh');
});

test('Austin inference endpoints fall back in order with the expected Kiro protocol headers', async () => {
  const vault = new AccountVault(new Secrets()); await vault.import(JSON.stringify(fakeAccount()));
  const calls = [];
  const client = new KiroClient(vault, { request: async (url, options) => {
    calls.push({ url, options });
    if (url.includes('codewhisperer.')) { const response = Readable.from([]); response.statusCode = 403; return response; }
    if (url.includes('q.')) { const response = Readable.from([]); response.statusCode = 404; return response; }
    const response = Readable.from([eventFrame('assistantResponseEvent', { content: 'Austin route OK' })]);
    response.statusCode = 200; return response;
  } });
  const events = [];
  for await (const event of client.generate([{ role: 'user', content: 'test' }], {
    modelId: 'claude-opus-5.5', thinkingEnabled: true, thinkingEffort: 'high',
  })) events.push(event);
  assert.deepEqual(calls.map(call => new URL(call.url).hostname), [
    'codewhisperer.us-east-1.amazonaws.com', 'q.us-east-1.amazonaws.com', 'runtime.us-east-1.kiro.dev',
  ]);
  assert.equal(calls[0].options.headers['Content-Type'], 'application/json');
  assert.equal(calls[0].options.headers.Accept, 'application/vnd.amazon.eventstream');
  assert.equal(calls[0].options.headers['x-amzn-kiro-agent-mode'], 'vibe');
  assert.equal(calls[0].options.body.inferenceConfig.maxTokens, 8192);
  assert.ok(calls[0].options.body.conversationState.currentMessage.userInputMessage.content.includes('<max_thinking_length>24576</max_thinking_length>'));
  assert.equal(events[0].text, 'Austin route OK');
});

test('a 401 response refreshes once and retries inference with the rotated token', async () => {
  const vault = new AccountVault(new Secrets()); await vault.import(JSON.stringify(fakeAccount()));
  const sent = [];
  const client = new KiroClient(vault, { request: async (url, options) => {
    sent.push({ url, authorization: options.headers.Authorization });
    let response;
    if (url.includes('/refreshToken')) {
      response = Readable.from([Buffer.from(JSON.stringify({ accessToken: 'rotated-access', refreshToken: 'rotated-refresh' }))]); response.statusCode = 200;
    } else if (options.headers.Authorization.includes('rotated-access')) {
      response = Readable.from([eventFrame('assistantResponseEvent', { content: 'OK' })]); response.statusCode = 200;
    } else { response = Readable.from([]); response.statusCode = 401; }
    return response;
  } });
  let text = '';
  for await (const event of client.generate([{ role: 'user', content: 'test' }], { modelId: 'fixture' })) if (event.type === 'text') text += event.text;
  assert.equal(text, 'OK'); assert.equal(sent.length, 3);
  assert.equal((await vault.active()).refreshToken, 'rotated-refresh');
});

test('compatibility install backs up first, restores byte-for-byte, and refuses unrelated file changes', async t => {
  const root = await temporary(); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const app = path.join(root, 'app'), storage = path.join(root, 'state');
  await fs.mkdir(path.join(app, 'out', 'vs', 'workbench'), { recursive: true });
  const original = 'function client(a,b){return base(a,b)}var x=initialize({"promise-client.js"(){}});' +
    'var u=E.makeMessageType("agent.v1.UserMessage",[]),s=E.makeMessageType("agent.v1.ConversationStep",[]),t=E.makeMessageType("agent.v1.ConversationTurnStructure",[]);' +
    'var modelService={getAvailableDefaultModels(){return[...this._availableDefaultModels()]}};' +
    'var eh=new (class{constructor(){this._agentHostEnabled=(c||l)&&u,e.info("topology")}})();';
  const workbench = path.join(app, 'out', 'vs', 'workbench', 'workbench.desktop.main.js');
  await fs.writeFile(workbench, original); await fs.writeFile(path.join(app, 'package.json'), '{"version":"test"}');
  const product = '{"checksums":{"vs/workbench/workbench.desktop.main.js":"original"}}';
  await fs.writeFile(path.join(app, 'product.json'), product);
  const compat = new Compatibility(app, storage, path.join(__dirname, '..', 'src', 'renderer.js'));
  const plan = await compat.plan({ url: 'http://127.0.0.1:28742', token: 'test-only' });
  await compat.install(plan); assert.ok((await compat.status()).patched);
  await compat.restore(); assert.equal(await fs.readFile(workbench, 'utf8'), original);
  assert.equal(await fs.readFile(path.join(app, 'product.json'), 'utf8'), product);
  await compat.install(plan); await fs.appendFile(workbench, '\n// external change');
  await assert.rejects(compat.restore(), /其他程序修改/);
  assert.throws(() => patchSource('unsupported-version', '', {}), /没有识别/);
});
