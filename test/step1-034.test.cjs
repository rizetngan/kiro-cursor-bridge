'use strict';
// 0.3.4 step 1: fetch timeout, exec diagnostics, shared log, web search, egress check.
const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { AgentSession, toolsFor } = require('../src/agent.cjs');
const tools = require('../src/tools.cjs');
const { createSearch, resultText, clean } = require('../src/websearch.cjs');
const { SharedLog } = require('../src/shared-log.cjs');
const diagnostics = require('../src/diagnostics.cjs');
const { compile } = require('../scripts/cursor-schema.cjs');
const { temporary } = require('./helpers.cjs');

function session(extra = {}) {
  const logs = [], sent = [];
  const agent = new AgentSession({ first: {}, provider: {}, vault: {}, history: {}, signal: undefined,
    emit: async item => { sent.push(item); }, onLog: (event, details) => logs.push({ event, details }), ...extra });
  return { agent, logs, sent };
}
const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

// ---------- exec timeout and timing ----------
test('fetch exec gives up after 45 s with a neutral message; other tools keep the long wait', async t => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] }); t.after(() => mock.timers.reset());
  const { agent, logs, sent } = session();
  const fetching = agent.execute('fetchArgs', { url: 'https://example.com', toolCallId: 'c' });
  const reading = agent.execute('readArgs', { path: 'C:/a', toolCallId: 'r' });
  await flush();
  assert.equal(sent.length, 2);
  mock.timers.tick(45000);
  await assert.rejects(fetching, error => /45 秒/.test(error.message) && !/权限确认/.test(error.message));
  assert.ok(logs.some(item => item.event === 'exec_timeout' && item.details.field === 'fetchArgs'));
  assert.equal(agent.pending.size, 1, 'read is still waiting');
  // The read answer still resolves normally and is timed.
  const readExec = sent[1].message.execServerMessage;
  agent.accept({ execClientMessage: { id: readExec.id, execId: readExec.execId, readResult: { success: { content: 'x' } } } });
  const answer = await reading;
  assert.ok(answer.readResult);
  const returned = logs.find(item => item.event === 'exec_returned');
  assert.deepEqual(Object.keys(returned.details).sort(), ['field', 'ms', 'reply']);
  assert.equal(returned.details.reply, 'readResult');
});

test('unhandled client messages are logged once by type name, never by content', () => {
  const { agent, logs } = session();
  agent.accept({ prewarmRequest: { id: 3, secret: 'do-not-log' } });
  agent.accept({ prewarmRequest: { id: 4 } });
  agent.accept({ conversationAction: { resumeAction: { text: 'private' } } });
  const unhandled = logs.filter(item => item.event === 'client_message_unhandled');
  assert.deepEqual(unhandled.map(item => item.details), [{ kind: 'prewarmRequest' }, { kind: 'conversationAction', action: 'resumeAction' }]);
  assert.ok(!JSON.stringify(logs).includes('do-not-log') && !JSON.stringify(logs).includes('private'));
});

// ---------- shared log ----------
test('the shared log keeps every window, rotates at the size limit and tails oldest first', async t => {
  const folder = await temporary(); t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const a = new SharedLog(folder, { maxBytes: 600 }), b = new SharedLog(folder, { maxBytes: 600 });
  assert.notEqual(a.window, b.window);
  a.write('one', { n: 1 }); b.write('two', { n: 2 });
  const tail = a.tail();
  assert.match(tail[0], new RegExp(`\\[${a.window}\\] one`)); assert.match(tail[1], new RegExp(`\\[${b.window}\\] two`));
  for (let i = 0; i < 20; i++) a.write('fill', { i });
  assert.ok(fs.existsSync(a.rotated), 'rotated'); assert.ok(fs.statSync(a.file).size <= 600);
  assert.equal(a.tail(5).length, 5); assert.match(a.tail(1)[0], /fill \{"i":19\}/);
});

// ---------- web search ----------
const fakeGet = responses => { const calls = []; return { calls, get: async (url, headers, options) => { calls.push({ url, headers, options }); return responses.shift(); } }; };

test('search is off by default, explains how to enable it, and hides the tool', async () => {
  const search = createSearch({ config: () => ({ provider: 'off' }) });
  assert.equal(search.enabled(), false);
  await assert.rejects(search.search('x'), /已关闭.*kiroBridge\.webSearch\.provider/);
  assert.ok(!toolsFor({}, false, { webSearch: false }).some(item => item.name === 'web_search'));
  assert.ok(toolsFor({}, false, { webSearch: true }).some(item => item.name === 'web_search'));
  assert.ok(toolsFor({}, true, { webSearch: true }).some(item => item.name === 'web_search'), 'read-only turns may search');
  assert.match(createSearch({ config: () => ({ provider: 'brave' }) }).describe().detail, /API Key/);
  assert.equal(createSearch({ config: () => ({ provider: 'searxng', searxngUrl: 'ftp://x' }) }).describe().ready, false);
});

test('Brave results are mapped, cleaned, limited and sent with the key header and proxy', async () => {
  const { calls, get } = fakeGet([{ status: 200, json: { web: { results: [
    { title: '<strong>Cursor</strong> &amp; AI', url: 'https://cursor.com', description: 'The AI&nbsp;code editor' },
    { title: 'bad', url: 'javascript:alert(1)', description: 'x' },
    { title: 'Docs', url: 'https://docs.cursor.com', description: 'd' },
  ] } } }]);
  const search = createSearch({ config: () => ({ provider: 'brave', braveKey: 'k-1', proxy: 'http://p:1' }), get });
  const results = await search.search('cursor ide', { limit: 2 });
  assert.deepEqual(results, [{ title: 'Cursor & AI', url: 'https://cursor.com', snippet: 'The AI code editor' }, { title: 'Docs', url: 'https://docs.cursor.com', snippet: 'd' }]);
  assert.match(calls[0].url, /^https:\/\/api\.search\.brave\.com\/res\/v1\/web\/search\?q=cursor\+ide&count=2$/);
  assert.equal(calls[0].headers['x-subscription-token'], 'k-1'); assert.equal(calls[0].options.proxy, 'http://p:1');
  assert.ok(calls[0].options.signal instanceof AbortSignal);
});

test('SearXNG uses the JSON format and HTTP errors become actionable messages', async () => {
  const { calls, get } = fakeGet([{ status: 200, json: { results: [{ title: 'T', url: 'https://t.example', content: 'c' }] } }, { status: 429 }, { status: 403 }]);
  const search = createSearch({ config: () => ({ provider: 'searxng', searxngUrl: 'http://127.0.0.1:8888/sx' }), get });
  assert.equal((await search.search('q')).length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:8888/sx/search?q=q&format=json');
  await assert.rejects(search.search('q'), /限流/); await assert.rejects(search.search('q'), /拒绝/);
  await assert.rejects(search.search(''), /不能为空/); await assert.rejects(search.search('长'.repeat(401)), /过长/);
});

test('model text says explicitly when nothing was found', () => {
  assert.match(resultText('zzz', []), /No web search results for "zzz"/);
  assert.equal(resultText('q', [{ title: 'A', url: 'https://a', snippet: 's' }]), '1. A\nhttps://a\ns');
  assert.equal(clean('&#x4e2d;&#25991; <b>x</b>'), '中文 x');
});

test('the web_search tool runs locally and renders the native web search card', async () => {
  const search = { enabled: () => true, search: async query => [{ title: 'R', url: 'https://r.example', snippet: 'about ' + query }] };
  const { agent, logs, sent } = session({ search });
  const tool = tools.EXTENDED_TOOLS.find(item => item.name === 'web_search');
  const outcome = await agent.runExtended(tool, { toolUseId: 'w1', input: { query: 'kiro' } }, 'm1', {});
  assert.equal(outcome.ok, true); assert.match(outcome.text, /about kiro/);
  const updates = sent.map(item => item.message.interactionUpdate);
  assert.equal(updates[0].toolCallStarted.toolCall.webSearchToolCall.args.searchTerm, 'kiro');
  assert.deepEqual(updates[1].toolCallCompleted.toolCall.webSearchToolCall.result.success.references, [{ title: 'R', url: 'https://r.example', chunk: 'about kiro' }]);
  assert.ok(!sent.some(item => item.message.execServerMessage), 'no Cursor exec is used');
  assert.ok(logs.some(item => item.event === 'web_search_completed' && item.details.results === 1));
  const failing = session({ search: { enabled: () => true, search: async () => { throw new Error('限流'); } } });
  const failed = await failing.agent.runExtended(tool, { toolUseId: 'w2', input: { query: 'x' } }, 'm1', {});
  assert.equal(failed.ok, false); assert.match(failed.text, /限流/);
  assert.equal(failing.sent.at(-1).message.interactionUpdate.toolCallCompleted.toolCall.webSearchToolCall.result.error.error, '限流');
});

const appRoot = process.env.CURSOR_APP_ROOT || 'E:/cursor/resources/app';
const workbench = path.join(appRoot, 'out/vs/workbench/workbench.desktop.main.js');
const schemas = fs.existsSync(workbench) ? compile(fs.readFileSync(workbench, 'utf8')) : undefined;
test('web search cards encode as the installed Cursor ToolCall schema', { skip: !schemas && 'Cursor build not found' }, () => {
  const tool = tools.EXTENDED_TOOLS.find(item => item.name === 'web_search');
  const Type = schemas.type('agent.v1.ToolCall');
  for (const card of [tools.cardFor(tool, { query: 'q' }, null, null, { callId: 'c' }),
    tools.cardFor(tool, { query: 'q' }, null, null, { callId: 'c', done: true, references: [{ title: 't', url: 'https://u', snippet: 's' }] }),
    tools.cardFor(tool, { query: 'q' }, null, null, { callId: 'c', done: true, error: 'e' })]) {
    const decoded = Type.fromBinary(Type.fromJson(card, { ignoreUnknownFields: false }).toBinary()).toJson();
    assert.ok(decoded.webSearchToolCall, 'webSearchToolCall');
  }
});

// ---------- diagnostics ----------
test('egress and search checks report status without leaking keys', async t => {
  const ok = await diagnostics.egressCheck('https://example.com/');
  assert.ok(['ok', 'warn', 'error'].includes(ok.status)); assert.match(ok.detail, /example\.com/);
  const unreachable = await diagnostics.egressCheck('https://127.0.0.1:9/');
  assert.equal(unreachable.status, 'error'); assert.match(unreachable.hint, /代理/);
  const brave = diagnostics.searchCheck(createSearch({ config: () => ({ provider: 'brave', braveKey: 'secret-key' }) }));
  assert.equal(brave.status, 'ok'); assert.ok(!JSON.stringify(brave).includes('secret-key'));
  assert.equal(diagnostics.searchCheck(createSearch({ config: () => ({ provider: 'off' }) })).status, 'skip');
});
