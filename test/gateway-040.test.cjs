'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { BridgeServer } = require('../src/server.cjs');
const { fromOpenAI, fromAnthropic, parseModel } = require('../src/gateway.cjs');
const { decorateModels } = require('../src/model-catalog.cjs');

const TOKEN = 'unit-test-token';
const catalog = decorateModels([{ id: 'claude-sonnet-4.5', name: 'Sonnet', contextWindow: 200000 }]);

async function freePort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address(); await new Promise(resolve => server.close(resolve)); return port;
}

// Fake Kiro provider: records the call, then replays a scripted event list.
function fakeProvider(script) {
  const calls = [];
  return { calls, async *generate(messages, options) { calls.push({ messages, options }); for (const event of script) yield event; } };
}

async function withServer(provider, fn) {
  const port = await freePort();
  const server = new BridgeServer({ port, token: TOKEN, vault: {}, provider, history: {}, getCatalog: async () => catalog, enabled: true });
  await server.start();
  try { await fn(`http://127.0.0.1:${port}`); } finally { await server.close(); }
}

function sseEvents(text) {
  return text.split('\n\n').filter(Boolean).map(block => {
    const event = /^event: (.+)$/m.exec(block)?.[1];
    const data = /^data: (.+)$/m.exec(block)?.[1];
    return { event, data: data === '[DONE]' ? data : JSON.parse(data) };
  });
}

const script = [
  { type: 'thinking', text: 'plan' },
  { type: 'text', text: 'Hello ' }, { type: 'text', text: 'world' },
  { type: 'tool', toolUseId: 't1', name: 'read_file', input: '{"path":' },
  { type: 'tool', toolUseId: 't1', input: '"a.txt"}' },
  { type: 'tool', toolUseId: 't1', stop: true },
  { type: 'usage', data: { inputTokens: 10, outputTokens: 5 } },
];

test('parseModel strips prefix, variant and effort', () => {
  const parsed = parseModel('kiro-bridge/claude-sonnet-4.5-thinking[reasoning_effort=high]', catalog);
  assert.equal(parsed.modelId, 'claude-sonnet-4.5');
  assert.equal(parsed.variant.thinking, true);
  assert.equal(parsed.effort, 'high');
  assert.equal(parseModel('claude-sonnet-4.5', catalog).modelId, 'claude-sonnet-4.5');
});

test('fromOpenAI maps system, tool calls and tool results', () => {
  const request = fromOpenAI({ messages: [
    { role: 'system', content: 'sys' },
    { role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ls', arguments: '{"dir":"."}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'ok' },
  ], tools: [{ type: 'function', function: { name: 'ls', description: 'list', parameters: { type: 'object' } } }] });
  assert.equal(request.system, 'sys');
  assert.deepEqual(request.messages[0].images, [{ format: 'png', bytes: 'AAAA' }]);
  assert.deepEqual(request.messages[1].toolUses, [{ toolUseId: 'c1', name: 'ls', input: { dir: '.' } }]);
  assert.equal(request.messages[2].toolResults[0].toolUseId, 'c1');
  assert.deepEqual(request.tools, [{ name: 'ls', description: 'list', inputSchema: { type: 'object' } }]);
});

test('fromAnthropic maps tool_use, tool_result and thinking', () => {
  const request = fromAnthropic({ system: [{ type: 'text', text: 'sys' }], thinking: { type: 'enabled', budget_tokens: 1024 }, messages: [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 'u1', name: 'ls', input: { dir: '.' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'u1', content: [{ type: 'text', text: 'a' }], is_error: true }] },
  ], tools: [{ name: 'ls', input_schema: { type: 'object' } }] });
  assert.equal(request.system, 'sys');
  assert.equal(request.thinking, true);
  assert.equal(request.messages[1].toolUses[0].name, 'ls');
  assert.equal(request.messages[2].toolResults[0].status, 'error');
});

test('OpenAI streaming emits reasoning, text, tool_calls and [DONE]', async () => {
  const provider = fakeProvider(script);
  await withServer(provider, async base => {
    const response = await fetch(base + '/v1/chat/completions', { method: 'POST',
      headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'kiro-bridge/claude-sonnet-4.5', stream: true, messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    const events = sseEvents(await response.text());
    assert.equal(events.at(-1).data, '[DONE]');
    const deltas = events.slice(0, -1).map(event => event.data.choices[0].delta);
    assert.equal(deltas.filter(d => d.reasoning_content).map(d => d.reasoning_content).join(''), 'plan');
    assert.equal(deltas.filter(d => d.content).map(d => d.content).join(''), 'Hello world');
    const tool = deltas.filter(d => d.tool_calls).map(d => d.tool_calls[0]);
    assert.equal(tool[0].id, 't1'); assert.equal(tool[0].function.name, 'read_file');
    assert.deepEqual(JSON.parse(tool.map(t => t.function.arguments).join('')), { path: 'a.txt' });
    const last = events.at(-2).data;
    assert.equal(last.choices[0].finish_reason, 'tool_calls');
    assert.equal(last.usage.total_tokens, 15);
    assert.equal(provider.calls[0].options.modelId, 'claude-sonnet-4.5');
  });
});

test('OpenAI non-streaming returns a full completion', async () => {
  await withServer(fakeProvider(script), async base => {
    const response = await fetch(base + '/v1/chat/completions', { method: 'POST',
      headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4.5', stream: false, messages: [{ role: 'user', content: 'hi' }] }) });
    const body = await response.json();
    assert.equal(body.choices[0].message.content, 'Hello world');
    assert.equal(body.choices[0].message.tool_calls[0].function.arguments, '{"path":"a.txt"}');
  });
});

test('Anthropic streaming emits thinking, text and tool_use blocks', async () => {
  await withServer(fakeProvider(script), async base => {
    const response = await fetch(base + '/v1/messages', { method: 'POST',
      headers: { 'x-api-key': TOKEN, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'kiro-bridge/claude-sonnet-4.5', stream: true, max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(response.status, 200);
    const events = sseEvents(await response.text());
    assert.deepEqual(events.map(e => e.event), [
      'message_start',
      'content_block_start', 'content_block_delta', 'content_block_stop',
      'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_stop',
      'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_stop',
      'message_delta', 'message_stop',
    ]);
    assert.equal(events[1].data.content_block.type, 'thinking');
    assert.equal(events[8].data.content_block.type, 'tool_use');
    assert.equal(events[8].data.content_block.id, 't1');
    assert.equal(events[12].data.delta.stop_reason, 'tool_use');
  });
});

test('gateway rejects bad token and maps upstream errors to HTTP status', async () => {
  const failing = { async *generate() { const error = new Error('quota'); error.status = 429; throw error; } };
  await withServer(failing, async base => {
    const denied = await fetch(base + '/v1/models', { headers: { authorization: 'Bearer wrong' } });
    assert.equal(denied.status, 401);
    const models = await (await fetch(base + '/v1/models', { headers: { authorization: 'Bearer ' + TOKEN } })).json();
    assert.ok(models.data.some(model => model.id === 'kiro-bridge/claude-sonnet-4.5-thinking'));
    const limited = await fetch(base + '/v1/messages', { method: 'POST',
      headers: { 'x-api-key': TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4.5', messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(limited.status, 429);
    assert.equal((await limited.json()).type, 'error');
  });
});
