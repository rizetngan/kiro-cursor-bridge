'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const tools = require('../src/tools.cjs');
const { ThinkingSplitter } = require('../src/thinking.cjs');
const compaction = require('../src/compaction.cjs');
const { toolsFor, imagesFrom, contextText } = require('../src/agent.cjs');
const { buildPayload } = require('../src/kiro.cjs');
const { compile } = require('../scripts/cursor-schema.cjs');

const tool = name => tools.EXTENDED_TOOLS.find(item => item.name === name);
const context = { env: { workspacePaths: ['C:/work'], terminalsFolder: 'C:/proj/terminals' } };
const session = { childModelId: 'kiro-bridge/claude-opus-5.5-thinking', childModelParameters: [{ id: 'reasoning_effort', value: 'high' }],
  conversationId: 'conv-1', rootConversationId: 'conv-1' };

// ---------- edit_file ----------
test('edit_file replaces a unique match and keeps CRLF line endings', () => {
  const result = tools.applyEdit('a\r\nold line\r\nb\r\n', { old_string: 'old line', new_string: 'new\nline' });
  assert.equal(result.content, 'a\r\nnew\r\nline\r\nb\r\n');
  assert.equal(result.replacements, 1);
  assert.equal(result.linesAdded, 2); assert.equal(result.linesRemoved, 1);
});
test('edit_file refuses missing, ambiguous, empty and no-op edits', () => {
  assert.throws(() => tools.applyEdit('abc', { old_string: 'zzz', new_string: 'y' }), /不存在/);
  assert.throws(() => tools.applyEdit('x x', { old_string: 'x', new_string: 'y' }), /2 次/);
  assert.throws(() => tools.applyEdit('abc', { old_string: '', new_string: 'y' }), /不能为空/);
  assert.throws(() => tools.applyEdit('abc', { old_string: 'a', new_string: 'a' }), /相同/);
  assert.equal(tools.applyEdit('x x', { old_string: 'x', new_string: 'y', replace_all: true }).content, 'y y');
});
test('edit_file treats $ patterns in the replacement literally', () => {
  assert.equal(tools.applyEdit('price', { old_string: 'price', new_string: "$& $1 $$" }).content, "$& $1 $$");
});

// ---------- todos ----------
test('todo list replaces, merges by id, keeps order and validates input', () => {
  const list = new tools.TodoList();
  list.update({ todos: [{ id: 'a', content: 'first' }, { id: 'b', content: 'second', status: 'in_progress' }], merge: false });
  list.update({ todos: [{ id: 'a', status: 'completed' }, { id: 'c', content: 'third' }], merge: true });
  assert.deepEqual(list.items.map(item => [item.id, item.status, item.content]),
    [['a', 'completed', 'first'], ['b', 'in_progress', 'second'], ['c', 'pending', 'third']]);
  assert.throws(() => list.update({ todos: [{ id: 'z' }], merge: true }), /content/);
  assert.throws(() => list.update({ todos: [{ id: 'a', status: 'done' }], merge: true }), /状态无效/);
  assert.equal(list.toCursor()[0].status, 'TODO_STATUS_COMPLETED');
});

// ---------- exec args ----------
test('subagent args use the parent Kiro model and stay local, read-only for explore', () => {
  const args = tools.nativeArgsFor(tool('task'), { description: 'Find usages', prompt: 'List callers of foo', subagent_type: 'explore' }, 'call-1', context, session);
  assert.equal(args.modelId, 'kiro-bridge/claude-opus-5.5-thinking');
  assert.equal(args.subagentType, 'explore');
  assert.equal(args.readonly, true);
  assert.equal(args.environment, 'SUBAGENT_EXECUTION_ENVIRONMENT_LOCAL');
  assert.equal(args.parentConversationId, 'conv-1');
  assert.deepEqual(args.modelParameters, [{ id: 'reasoning_effort', value: 'high' }]);
  assert.equal(tools.nativeArgsFor(tool('task'), { description: 'x', prompt: 'y' }, 'c', context, session).subagentType, 'generalPurpose');
  assert.throws(() => tools.nativeArgsFor(tool('task'), { description: 'x', prompt: 'y', subagent_type: 'evil' }, 'c', context, session), /无效/);
});
test('background shell keeps Cursor approval and includes parsingResult', () => {
  const args = tools.nativeArgsFor(tool('run_background_command'), { command: 'npm run dev' }, 'c', context, session);
  assert.equal(args.skipApproval, false);
  assert.equal(args.parsingResult.parsingFailed, true);
  assert.equal(args.workingDirectory, 'C:/work');
  assert.throws(() => tools.nativeArgsFor(tool('fetch_url'), { url: 'file:///etc/passwd' }, 'c', context, session), /http/);
});
test('subagents cannot see the task tool; read-only turns get no write tools', () => {
  assert.ok(toolsFor({}, false).some(item => item.name === 'task'));
  assert.ok(!toolsFor({}, false, { isSubagent: true }).some(item => item.name === 'task'));
  const readOnly = toolsFor({}, true).map(item => item.name);
  for (const name of ['edit_file', 'write_file', 'run_terminal_command', 'run_background_command', 'write_shell_stdin', 'task']) assert.ok(!readOnly.includes(name), name);
  for (const name of ['read_lints', 'fetch_url', 'update_todos']) assert.ok(readOnly.includes(name), name);
});

// ---------- model-facing text ----------
test('subagent result text returns the final report to the parent', () => {
  const text = tools.modelText(tool('task'), { success: { agentId: 'a1', finalMessage: 'Found 3 callers.', toolCallCount: 4 } });
  assert.match(text, /Found 3 callers\./); assert.match(text, /4 tool calls/);
  assert.match(tools.modelText(tool('task'), { error: { error: 'boom' } }), /boom/);
  assert.match(tools.modelText(tool('run_background_command'), { success: { shellId: 7 } }, { terminalsFolder: 'C:/t' }), /C:\/t\/7\.txt/);
});
test('lint text lists diagnostics with 1-based positions', () => {
  const text = tools.lintsText([{ path: 'a.ts', result: { success: { diagnostics: [
    { severity: 'DIAGNOSTIC_SEVERITY_ERROR', range: { start: { line: 4, column: 2 } }, message: 'bad', source: 'ts', code: '2304' }] } } }]);
  assert.match(text, /5:3 error \[ts\] 2304: bad/);
});

// ---------- thinking ----------
test('thinking splitter separates a leading block even when tags span chunks', () => {
  const splitter = new ThinkingSplitter({ enabled: true });
  const parts = [...splitter.push('  <thin'), ...splitter.push('king>plan a'), ...splitter.push(' b</thi'), ...splitter.push('nking>\n\nAnswer'), ...splitter.end()];
  const join = type => parts.filter(part => part.type === type).map(part => part.text).join('');
  assert.equal(join('thinking'), 'plan a b');
  assert.equal(join('text'), 'Answer');
});
test('thinking splitter passes plain answers and later tags through as text', () => {
  const splitter = new ThinkingSplitter({ enabled: true });
  const parts = [...splitter.push('Hello <thinking>not reasoning</thinking>'), ...splitter.end()];
  assert.deepEqual(parts.map(part => part.type), ['text']);
  assert.equal(parts[0].text, 'Hello <thinking>not reasoning</thinking>');
  assert.deepEqual(new ThinkingSplitter({ enabled: false }).push('<thinking>x</thinking>'), [{ type: 'text', text: '<thinking>x</thinking>' }]);
});

// ---------- images ----------
test('images are taken from selected context and sent only on the current Kiro message', () => {
  const data = Buffer.from('png-bytes').toString('base64');
  const { images, skipped } = imagesFrom({ selectedImages: [{ data, mimeType: 'image/png', path: 'a.png' }, { data, mimeType: 'image/bmp', path: 'b.bmp' }] });
  assert.deepEqual(images, [{ format: 'png', bytes: data }]);
  assert.deepEqual(skipped, ['b.bmp']);
  assert.ok(!contextText({ selectedImages: [{ data, mimeType: 'image/png', path: 'a.png' }] }).includes(data), 'raw bytes must not be inlined as text');
  const payload = buildPayload([
    { role: 'user', content: 'old', images },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: 'what is this?', images },
  ], { modelId: 'm' });
  assert.deepEqual(payload.conversationState.currentMessage.userInputMessage.images, [{ format: 'png', source: { bytes: data } }]);
  const history = payload.conversationState.history[0].userInputMessage;
  assert.equal(history.images, undefined);
  assert.match(history.content, /1 image\(s\) were attached earlier/);
});

// ---------- compaction ----------
test('compaction summarises old turns, never splits tool pairs, and keeps the recent tail', async () => {
  const big = 'x'.repeat(200 * 1024);
  const messages = [];
  for (let i = 0; i < 10; i++) {
    messages.push({ role: 'user', content: 'task ' + i + ' ' + big });
    messages.push({ role: 'assistant', content: '', toolUses: [{ toolUseId: 't' + i, name: 'read_file', input: {} }] });
    messages.push({ role: 'user', content: '', toolResults: [{ toolUseId: 't' + i, status: 'success', content: [{ text: 'r' }] }] });
    messages.push({ role: 'assistant', content: 'done ' + i });
  }
  assert.ok(compaction.needsCompaction(messages));
  let transcript;
  const result = await compaction.compact(messages, async text => { transcript = text; return '- summary'; });
  assert.equal(result.compacted, true);
  assert.match(result.messages[0].content, /\[Conversation summary\]\n- summary/);
  assert.match(transcript, /ASSISTANT CALLED read_file/);
  const tail = result.messages.slice(2);
  assert.ok(compaction.isBoundary(tail[0]), 'tail starts on a plain user turn');
  const uses = new Set(tail.flatMap(message => (message.toolUses || []).map(use => use.toolUseId)));
  for (const message of tail) for (const resultItem of message.toolResults || []) assert.ok(uses.has(resultItem.toolUseId), 'no orphaned tool result');
  assert.ok(compaction.sizeOf(result.messages) < compaction.sizeOf(messages));
});
test('compaction falls back to a digest when the summary call fails', async () => {
  const messages = [{ role: 'user', content: 'a'.repeat(400 * 1024) }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c'.repeat(400 * 1024) }, { role: 'assistant', content: 'd' }];
  const result = await compaction.compact(messages, async () => { throw new Error('down'); }, { keepRecent: 1 });
  assert.equal(result.compacted, true);
  assert.ok(result.messages[0].content.length > 20);
});

// ---------- real Cursor schema: every card and exec arg must encode ----------
const appRoot = process.env.CURSOR_APP_ROOT || 'E:/cursor/resources/app';
const workbench = path.join(appRoot, 'out/vs/workbench/workbench.desktop.main.js');
const schemas = fs.existsSync(workbench) ? compile(fs.readFileSync(workbench, 'utf8')) : undefined;
const encodes = (type, value) => {
  const Type = schemas.type('agent.v1.' + type);
  return Type.fromBinary(Type.fromJson(value, { ignoreUnknownFields: false }).toBinary()).toJson();
};

test('every extended tool card encodes as a Cursor ToolCall (started and completed)', { skip: !schemas && 'Cursor build not found' }, () => {
  const todos = new tools.TodoList(); todos.update({ todos: [{ id: 'a', content: 'x', status: 'in_progress' }], merge: false });
  const lints = tools.lintsFrom([{ path: 'a.ts', result: { success: { diagnostics: [{ severity: 'DIAGNOSTIC_SEVERITY_WARNING',
    range: { start: { line: 1, column: 0 }, end: { line: 1, column: 4 } }, message: 'm', source: 's', code: 'c', isStale: false }] } } }]);
  const cases = [
    ['edit_file', { path: 'C:/a.ts', old_string: 'a', new_string: 'b' }, null, null, { done: true, before: 'a', after: 'b', linesAdded: 1, linesRemoved: 1 }],
    ['edit_file', { path: 'C:/a.ts', old_string: 'a', new_string: 'b' }, null, null, { error: 'nope' }],
    ['update_todos', { todos: [], merge: false }, null, null, { done: true, todos: todos.toCursor() }],
    ['read_lints', { paths: ['a.ts'] }, null, null, { done: true, lints }],
    ['fetch_url', { url: 'https://x' }, { url: 'https://x' }, { success: { url: 'https://x', content: 'hi', statusCode: 200, contentType: 'text/html' } }, {}],
    ['fetch_url', { url: 'https://x' }, { url: 'https://x' }, { error: { url: 'https://x', error: 'e' } }, {}],
    ['run_background_command', { command: 'npm run dev' }, tools.nativeArgsFor(tool('run_background_command'), { command: 'npm run dev' }, 'c', context, session), { success: { shellId: 3, pid: 99 } }, {}],
    ['write_shell_stdin', { shell_id: 3, chars: 'y\n' }, { shellId: 3, chars: 'y\n' }, { success: { shellId: 3, terminalFileLengthBeforeInputWritten: 10 } }, {}],
    ['task', { description: 'd', prompt: 'p', subagent_type: 'explore' }, null, { success: { agentId: 'a1', finalMessage: 'f', toolCallCount: 2 } }, {}],
    ['task', { description: 'd', prompt: 'p' }, null, { error: { error: 'e' } }, {}],
  ];
  for (const [name, input, args, result, extra] of cases) {
    const started = tools.cardFor(tool(name), input, args, null, { callId: 'c1' });
    const completed = tools.cardFor(tool(name), input, args, result, { callId: 'c1', ...extra });
    for (const card of [started, completed]) {
      const decoded = encodes('ToolCall', card);
      assert.equal(Object.keys(decoded).filter(key => key.endsWith('ToolCall')).length, 1, name);
      encodes('ConversationStep', { toolCall: card });
    }
  }
});

test('every extended exec message encodes as a Cursor ExecServerMessage', { skip: !schemas && 'Cursor build not found' }, () => {
  const cases = {
    subagentArgs: tools.nativeArgsFor(tool('task'), { description: 'd', prompt: 'p', subagent_type: 'debug' }, 'c', context, session),
    backgroundShellSpawnArgs: tools.nativeArgsFor(tool('run_background_command'), { command: 'npm run dev' }, 'c', context, session),
    writeShellStdinArgs: tools.nativeArgsFor(tool('write_shell_stdin'), { shell_id: 2, chars: 'q' }, 'c', context, session),
    fetchArgs: tools.nativeArgsFor(tool('fetch_url'), { url: 'https://example.com' }, 'c', context, session),
    diagnosticsArgs: { path: 'C:/a.ts', toolCallId: 'c-0' },
  };
  for (const [field, args] of Object.entries(cases)) {
    const decoded = encodes('ExecServerMessage', { id: 1, execId: 'kcb-x', [field]: args });
    assert.ok(decoded[field], field);
  }
  const sub = encodes('ExecServerMessage', { id: 1, execId: 'e', subagentArgs: cases.subagentArgs }).subagentArgs;
  assert.equal(sub.modelId, 'kiro-bridge/claude-opus-5.5-thinking');
  assert.equal(sub.environment, 'SUBAGENT_EXECUTION_ENVIRONMENT_LOCAL');
});

test('thinking, summary and image updates encode as Cursor messages', { skip: !schemas && 'Cursor build not found' }, () => {
  for (const update of [{ thinkingDelta: { text: 'x' } }, { thinkingCompleted: { thinkingDurationMs: 12 } },
    { summaryStarted: {} }, { summary: { summary: 's' } }, { summaryCompleted: {} }, { summaryCompleted: { failed: true } }])
    encodes('InteractionUpdate', update);
  encodes('ConversationStep', { thinkingMessage: { text: 't', durationMs: 5, startedAtMs: '1', completedAtMs: '2' } });
  const data = Buffer.from('img').toString('base64');
  const user = encodes('UserMessage', { text: '', messageId: 'm', selectedContext: { selectedImages: [{ data, uuid: 'u', path: 'a.png', mimeType: 'image/png', dimension: { width: 1, height: 1 } }] } });
  assert.deepEqual(imagesFrom(user.selectedContext).images, [{ format: 'png', bytes: data }]);
});
