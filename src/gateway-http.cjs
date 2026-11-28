'use strict';
// HTTP surface of the model gateway: /v1/models, /v1/chat/completions, /v1/messages.
// Auth accepts the bridge token either as "Authorization: Bearer <token>" (OpenAI dialect)
// or "x-api-key: <token>" (Anthropic dialect), compared in constant time.
const { timingSafeEqual, createHash } = require('node:crypto');
const { GatewayError, parseModel, effortFrom, fromOpenAI, fromAnthropic, PREFIX } = require('./gateway.cjs');
const { streamOpenAI, streamAnthropic } = require('./gateway-stream.cjs');

const MAX_BODY = 32 * 1024 * 1024;
const hash = value => createHash('sha256').update(String(value)).digest();
const same = (a, b) => timingSafeEqual(hash(a), hash(b));

function authorized(req, token) {
  const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '')?.[1] || '';
  const apiKey = req.headers['x-api-key'] || '';
  return (bearer && same(bearer, token)) || (apiKey && same(apiKey, token));
}

async function readJsonBody(req) {
  let size = 0; const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new GatewayError(413, '请求体超过 32 MB。');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { throw new GatewayError(400, '请求不是有效 JSON。'); }
}

function errorBody(dialect, status, message, code) {
  return dialect === 'anthropic'
    ? { type: 'error', error: { type: code || (status === 401 ? 'authentication_error' : 'api_error'), message } }
    : { error: { message, type: code || 'api_error', code: code || null } };
}

function sendJson(res, status, value) {
  if (res.destroyed || res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

function modelList(catalog, anthropicDialect = false) {
  const created = Math.floor(Date.now() / 1000), data = [];
  // Cursor's local runtime decides the wire protocol twice: once from the provider base URL
  // (pathname ending in /messages ⇒ Anthropic Messages) and once from api_types. The two must
  // agree, and anthropic_messages is only chosen when no OpenAI-style type is present.
  const apiTypes = anthropicDialect ? ['anthropic_messages'] : ['chat_completions'];
  for (const model of catalog) for (const variant of model.variants || [{ id: model.id }]) {
    // api_types / capabilities follow the shape Cursor's local agent runtime probes at GET /models
    // to pick a wire protocol and context budget.
    const context = model.contextWindow || 200000;
    const efforts = variant.thinking ? (model.reasoning?.effortValues || []) : [];
    data.push({ id: PREFIX + variant.id, object: 'model', created, owned_by: 'kiro-bridge',
      context_length: context, api_types: apiTypes,
      capabilities: {
        context_length: context,
        ...(model.maxOutputTokens ? { max_output_tokens: model.maxOutputTokens } : {}),
        supports_tool_use: true, supports_streaming: true, supports_reasoning: Boolean(variant.thinking),
        supports_vision: Array.isArray(model.supportedInputTypes) && model.supportedInputTypes.includes('IMAGE'),
        ...(efforts.length ? { reasoning_effort: efforts } : {}),
      } });
  }
  return { object: 'list', data };
}

// Returns true when the request was a gateway route (handled), false otherwise.
async function handleGateway(req, res, { token, provider, getCatalog, isEnabled = () => true, anthropicDialect = false, onLog = () => {}, safeError = e => String(e?.message || e) }) {
  const path = String(req.url || '').split('?')[0];
  if (!path.startsWith('/v1/')) return false;
  const dialect = path === '/v1/messages' ? 'anthropic' : 'openai';
  if (!authorized(req, token)) { sendJson(res, 401, errorBody(dialect, 401, '本机网关身份验证失败。')); return true; }
  if (req.method === 'GET' && path === '/v1/models') { sendJson(res, 200, modelList(await getCatalog(), anthropicDialect)); return true; }
  if (req.method !== 'POST' || !['/v1/chat/completions', '/v1/messages'].includes(path)) {
    sendJson(res, 404, errorBody(dialect, 404, '不存在的网关接口。', 'not_found')); return true;
  }
  if (!isEnabled()) { sendJson(res, 409, errorBody(dialect, 409, 'Kiro Bridge 已关闭。')); return true; }

  const controller = new AbortController();
  res.on('close', () => { if (!res.writableEnded) controller.abort(new Error('客户端已断开。')); });
  const started = Date.now();
  let modelLabel = '';
  try {
    const body = await readJsonBody(req);
    const catalog = await getCatalog();
    const parsed = parseModel(body.model, catalog);
    modelLabel = parsed.variant.id;
    const request = dialect === 'anthropic' ? fromAnthropic(body) : fromOpenAI(body);
    const effort = effortFrom(body, parsed);
    const thinkingEnabled = Boolean(parsed.variant.thinking || request.thinking || effort);
    const stream = body.stream !== false;
    const events = provider.generate(request.messages, {
      modelId: parsed.modelId, modelMetadata: parsed.model, tools: request.tools, system: request.system,
      conversationId: String(body.metadata?.conversation_id || body.user || '') || undefined,
      thinkingEnabled, thinkingEffort: effort, maxTokens: request.maxTokens,
      temperature: request.temperature, topP: request.topP, signal: controller.signal,
    });
    // Pull the first event before committing headers so upstream errors still map to HTTP status.
    const iterator = events[Symbol.asyncIterator]();
    const first = await iterator.next();
    const replay = (async function* () { if (!first.done) yield first.value; for (;;) { const next = await iterator.next(); if (next.done) return; yield next.value; } })();
    const writer = dialect === 'anthropic' ? streamAnthropic : streamOpenAI;
    if (stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      res.flushHeaders?.();
      await writer(res, replay, { model: body.model, stream: true });
      res.end();
    } else {
      sendJson(res, 200, await writer(res, replay, { model: body.model, stream: false }));
    }
    onLog('gateway_request', { dialect, model: modelLabel, stream, ms: Date.now() - started });
  } catch (error) {
    const status = error instanceof GatewayError ? error.status : Number(error?.status) || (controller.signal.aborted ? 499 : 502);
    const message = safeError(error);
    onLog('gateway_error', { dialect, model: modelLabel, status, error: message });
    if (!res.headersSent) sendJson(res, status, errorBody(dialect, status, message, error?.code));
    else if (!res.destroyed) {
      // Mid-stream failure: emit an error event in the caller's dialect, then close.
      const payload = errorBody(dialect, status, message);
      res.write(dialect === 'anthropic' ? `event: error\ndata: ${JSON.stringify(payload)}\n\n` : `data: ${JSON.stringify(payload)}\n\n`);
      res.end();
    }
  }
  return true;
}

module.exports = { handleGateway, authorized, modelList };
