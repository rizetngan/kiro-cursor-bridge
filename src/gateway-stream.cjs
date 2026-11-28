'use strict';
// Streams one Kiro generate() call back as OpenAI Chat Completions chunks or Anthropic Messages
// SSE events. Kiro emits { type: 'text' | 'thinking' | 'tool' | 'usage' }; tool events carry
// toolUseId / name / input (string fragments or a whole object) / stop.
const { randomUUID } = require('node:crypto');

// Collects Kiro tool events into complete calls while still reporting fragments as they arrive.
class ToolAccumulator {
  constructor() { this.calls = new Map(); this.order = []; this.lastId = undefined; }
  push(event) {
    const id = event.toolUseId || this.lastId;
    if (!id) throw new Error('Kiro 工具调用缺少 toolUseId。');
    this.lastId = id;
    let call = this.calls.get(id), started = false;
    if (!call) { call = { id, index: this.order.length, name: '', input: '', object: undefined }; this.calls.set(id, call); this.order.push(id); started = true; }
    if (event.name) call.name = event.name;
    let fragment = '';
    if (typeof event.input === 'string') { fragment = event.input; call.input += fragment; }
    else if (event.input && typeof event.input === 'object') { call.object = event.input; fragment = JSON.stringify(event.input); }
    return { call, started, fragment };
  }
  list() { return this.order.map(id => this.calls.get(id)); }
  get size() { return this.order.length; }
}

function usageNumbers(data) {
  const input = Number(data?.inputTokens ?? data?.inputTokenCount ?? data?.usage?.inputTokens) || 0;
  const output = Number(data?.outputTokens ?? data?.outputTokenCount ?? data?.usage?.outputTokens) || 0;
  return { input, output };
}

function sse(res, event, data) {
  if (res.destroyed) return;
  res.write((event ? `event: ${event}\n` : '') + `data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
}

// OpenAI streaming. Reasoning goes out as delta.reasoning_content (the de-facto field that
// OpenAI-compatible clients, Cursor included, render as a thinking block).
async function streamOpenAI(res, events, { model, stream = true }) {
  const id = 'chatcmpl-' + randomUUID().replace(/-/g, ''), created = Math.floor(Date.now() / 1000);
  const tools = new ToolAccumulator();
  let text = '', reasoning = '', usage = { input: 0, output: 0 };
  const chunk = (delta, finish = null) => ({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }] });
  if (stream) sse(res, '', chunk({ role: 'assistant', content: '' }));
  for await (const event of events) {
    if (event.type === 'text' && event.text) { text += event.text; if (stream) sse(res, '', chunk({ content: event.text })); }
    else if (event.type === 'thinking' && event.text) { reasoning += event.text; if (stream) sse(res, '', chunk({ reasoning_content: event.text })); }
    else if (event.type === 'usage') usage = usageNumbers(event.data);
    else if (event.type === 'tool') {
      const { call, started, fragment } = tools.push(event);
      if (!stream) continue;
      const entry = { index: call.index };
      if (started) Object.assign(entry, { id: call.id, type: 'function', function: { name: call.name, arguments: fragment } });
      else entry.function = { arguments: fragment };
      if (started || fragment) sse(res, '', chunk({ tool_calls: [entry] }));
    }
  }
  const finish = tools.size ? 'tool_calls' : 'stop';
  const usageBlock = { prompt_tokens: usage.input, completion_tokens: usage.output, total_tokens: usage.input + usage.output };
  if (stream) {
    sse(res, '', { ...chunk({}, finish), usage: usageBlock });
    sse(res, '', '[DONE]');
    return;
  }
  const toolCalls = tools.list().map(call => ({ id: call.id, type: 'function',
    function: { name: call.name, arguments: call.object ? JSON.stringify(call.object) : (call.input || '{}') } }));
  return { id, object: 'chat.completion', created, model, usage: usageBlock, choices: [{ index: 0, finish_reason: finish,
    message: { role: 'assistant', content: text || null, ...(reasoning ? { reasoning_content: reasoning } : {}), ...(toolCalls.length ? { tool_calls: toolCalls } : {}) } }] };
}

// Anthropic streaming: message_start, content_block_* per block, message_delta, message_stop.
async function streamAnthropic(res, events, { model, stream = true }) {
  const id = 'msg_' + randomUUID().replace(/-/g, '');
  const tools = new ToolAccumulator(), blocks = [];
  let open = undefined, usage = { input: 0, output: 0 };
  const emit = (event, data) => { if (stream) sse(res, event, { type: event, ...data }); };
  const close = () => { if (open) { emit('content_block_stop', { index: open.index }); open = undefined; } };
  const start = (kind, block, key) => {
    close();
    const index = blocks.length; blocks.push({ ...block }); open = { kind, index, key };
    emit('content_block_start', { index, content_block: block });
    return blocks[index];
  };
  emit('message_start', { message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } });
  for await (const event of events) {
    if (event.type === 'usage') { usage = usageNumbers(event.data); continue; }
    if ((event.type === 'text' || event.type === 'thinking') && event.text) {
      const kind = event.type;
      const block = open?.kind === kind ? blocks[open.index] : start(kind, kind === 'text' ? { type: 'text', text: '' } : { type: 'thinking', thinking: '', signature: '' });
      if (kind === 'text') { block.text += event.text; emit('content_block_delta', { index: open.index, delta: { type: 'text_delta', text: event.text } }); }
      else { block.thinking += event.text; emit('content_block_delta', { index: open.index, delta: { type: 'thinking_delta', thinking: event.text } }); }
      continue;
    }
    if (event.type === 'tool') {
      const { call, started, fragment } = tools.push(event);
      if (started || open?.key !== call.id) start('tool', { type: 'tool_use', id: call.id, name: call.name, input: {} }, call.id);
      if (fragment) emit('content_block_delta', { index: open.index, delta: { type: 'input_json_delta', partial_json: fragment } });
    }
  }
  close();
  for (const block of blocks) if (block.type === 'tool_use') {
    const call = tools.calls.get(block.id);
    try { block.input = call.object || JSON.parse(call.input || '{}'); } catch { block.input = { raw: call.input }; }
  }
  const stopReason = tools.size ? 'tool_use' : 'end_turn';
  if (stream) {
    emit('message_delta', { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: usage.output } });
    emit('message_stop', {});
    return;
  }
  return { id, type: 'message', role: 'assistant', model, content: blocks, stop_reason: stopReason, stop_sequence: null,
    usage: { input_tokens: usage.input, output_tokens: usage.output } };
}

module.exports = { streamOpenAI, streamAnthropic, ToolAccumulator, sse };
