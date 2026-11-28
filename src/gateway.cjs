'use strict';
// Model gateway (0.4 architecture).
//
// Cursor runs its own native agent loop: tools, approvals, subagents, background shells,
// checkpoints and compaction all belong to Cursor. For each model step the loop calls a
// BYOK-style endpoint. This module is that endpoint. It translates one OpenAI Chat Completions
// or Anthropic Messages request into one Kiro generateAssistantResponse call and streams the
// answer back in the caller's dialect. It keeps no conversation state of its own.
const { randomUUID } = require('node:crypto');
const { PREFIX, resolveModelSelection } = require('./model-catalog.cjs');

const IMAGE_FORMATS = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/jpg': 'jpeg', 'image/gif': 'gif', 'image/webp': 'webp' };
const MAX_IMAGE_BYTES = 3.75 * 1024 * 1024;
const MAX_TOOL_DESCRIPTION = 10000;
const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

class GatewayError extends Error {
  constructor(status, message, code = 'invalid_request_error') { super(message); this.status = status; this.code = code; }
}

// "kiro-bridge/claude-opus-4.5-thinking[reasoning_effort=high]" -> model + variant + effort.
// Bare ids without the prefix are accepted too, because BYOK clients may strip it.
function parseModel(raw, catalog = []) {
  let id = String(raw || '').trim();
  if (!id) throw new GatewayError(400, '请求缺少 model 字段。');
  let effort;
  const bracket = /\[([^\]]*)\]$/.exec(id);
  if (bracket) {
    id = id.slice(0, bracket.index);
    for (const pair of bracket[1].split(',')) {
      const [key, value] = pair.split('=').map(part => part.trim());
      if (/^(reasoning_effort|effort|thinking)$/.test(key) && EFFORTS.has(value)) effort = value;
    }
  }
  if (id.startsWith(PREFIX)) id = id.slice(PREFIX.length);
  if (!id) throw new GatewayError(404, '模型 ID 为空。', 'model_not_found');
  const { model, variant } = resolveModelSelection(id, catalog);
  return { model, variant, effort, modelId: model.id };
}

function effortFrom(body, parsed) {
  const value = body.reasoning_effort || body.reasoning?.effort || parsed.effort;
  return EFFORTS.has(value) ? value : undefined;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content);
  return content.map(part => typeof part === 'string' ? part
    : part?.type === 'text' || part?.type === 'input_text' ? part.text || ''
    : '').filter(Boolean).join('\n');
}

function imageFromDataUrl(url) {
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(String(url || ''));
  if (!match) return undefined;
  return imageFromBase64(match[1], match[2]);
}

function imageFromBase64(mime, data) {
  const format = IMAGE_FORMATS[String(mime || '').toLowerCase()];
  if (!format || !data) return undefined;
  if (Buffer.byteLength(data, 'base64') > MAX_IMAGE_BYTES) return undefined;
  return { format, bytes: data };
}

function normalizeTools(tools, dialect) {
  const out = [];
  for (const tool of Array.isArray(tools) ? tools : []) {
    const spec = dialect === 'openai' ? (tool?.type === 'function' ? tool.function : undefined) : tool;
    if (!spec || !TOOL_NAME.test(String(spec.name || ''))) continue;
    const schema = dialect === 'openai' ? spec.parameters : spec.input_schema;
    out.push({
      name: spec.name,
      description: String(spec.description || spec.name).slice(0, MAX_TOOL_DESCRIPTION),
      inputSchema: schema && typeof schema === 'object' ? schema : { type: 'object', properties: {} },
    });
  }
  return out;
}

function parseArguments(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { value: parsed };
  } catch { return { raw: value }; }
}

// OpenAI Chat Completions -> Kiro provider messages.
function fromOpenAI(body) {
  if (!Array.isArray(body.messages) || !body.messages.length) throw new GatewayError(400, 'messages 不能为空。');
  const system = [], messages = [];
  for (const message of body.messages) {
    const role = message?.role;
    if (role === 'system' || role === 'developer') { const text = textOf(message.content); if (text) system.push(text); continue; }
    if (role === 'tool') {
      messages.push({ role: 'user', content: '', toolResults: [{
        toolUseId: String(message.tool_call_id || ''), status: 'success', content: [{ text: textOf(message.content) || '(empty)' }],
      }] });
      continue;
    }
    if (role === 'assistant') {
      const toolUses = (Array.isArray(message.tool_calls) ? message.tool_calls : [])
        .filter(call => call?.function?.name)
        .map(call => ({ toolUseId: String(call.id || randomUUID()), name: call.function.name, input: parseArguments(call.function.arguments) }));
      messages.push({ role: 'assistant', content: textOf(message.content), ...(toolUses.length ? { toolUses } : {}) });
      continue;
    }
    if (role !== 'user') continue;
    const images = [];
    if (Array.isArray(message.content)) for (const part of message.content) {
      if (part?.type === 'image_url') { const image = imageFromDataUrl(part.image_url?.url || part.image_url); if (image) images.push(image); }
    }
    messages.push({ role: 'user', content: textOf(message.content), ...(images.length ? { images } : {}) });
  }
  return {
    messages, system: system.join('\n\n'), tools: normalizeTools(body.tools, 'openai'),
    maxTokens: body.max_completion_tokens ?? body.max_tokens, temperature: body.temperature, topP: body.top_p,
  };
}

// Anthropic Messages -> Kiro provider messages.
function fromAnthropic(body) {
  if (!Array.isArray(body.messages) || !body.messages.length) throw new GatewayError(400, 'messages 不能为空。');
  const system = typeof body.system === 'string' ? body.system : textOf(body.system);
  const messages = [];
  for (const message of body.messages) {
    const blocks = typeof message?.content === 'string' ? [{ type: 'text', text: message.content }] : Array.isArray(message?.content) ? message.content : [];
    if (message?.role === 'assistant') {
      const text = [], toolUses = [];
      for (const block of blocks) {
        if (block?.type === 'text') text.push(block.text || '');
        else if (block?.type === 'tool_use') toolUses.push({ toolUseId: String(block.id || randomUUID()), name: block.name, input: parseArguments(block.input) });
      }
      messages.push({ role: 'assistant', content: text.join('\n'), ...(toolUses.length ? { toolUses } : {}) });
      continue;
    }
    if (message?.role !== 'user') continue;
    const text = [], images = [], toolResults = [];
    for (const block of blocks) {
      if (block?.type === 'text') text.push(block.text || '');
      else if (block?.type === 'image' && block.source?.type === 'base64') {
        const image = imageFromBase64(block.source.media_type, block.source.data); if (image) images.push(image);
      } else if (block?.type === 'tool_result') {
        toolResults.push({ toolUseId: String(block.tool_use_id || ''), status: block.is_error ? 'error' : 'success',
          content: [{ text: textOf(block.content) || '(empty)' }] });
      }
    }
    messages.push({ role: 'user', content: text.join('\n'),
      ...(images.length ? { images } : {}), ...(toolResults.length ? { toolResults } : {}) });
  }
  const thinking = body.thinking?.type === 'enabled';
  return {
    messages, system, tools: normalizeTools(body.tools, 'anthropic'), maxTokens: body.max_tokens,
    temperature: body.temperature, topP: body.top_p, thinking,
  };
}

module.exports = {
  GatewayError, parseModel, effortFrom, fromOpenAI, fromAnthropic, normalizeTools, parseArguments,
  imageFromDataUrl, textOf, PREFIX,
};
