'use strict';
const http = require('node:http');
const { timingSafeEqual, createHash } = require('node:crypto');
const { once } = require('node:events');
const { AgentSession } = require('./agent.cjs');
const { handleGateway } = require('./gateway-http.cjs');

const hash = input => createHash('sha256').update(input).digest();
function allowedOrigin(origin) {
  return !origin || origin === 'null' || origin === 'vscode-file://vscode-app' || origin === 'vscode-app://vscode-app';
}
async function readBody(req) {
  let size = 0; const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16 * 1024 * 1024) { const error = new Error('请求上下文超过 16 MB。'); error.status = 413; throw error; }
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { const error = new Error('请求不是有效 JSON。'); error.status = 400; throw error; }
}
function safeError(error) {
  return String(error?.message || '操作失败。')
    .replace(/(?:aoa|aor)[A-Za-z0-9_+/:.=-]{20,}/g, '[REDACTED]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/https?:\/\/[^\s/@]+:[^\s/@]+@/g, 'https://[REDACTED]@').slice(0, 1000);
}
class BridgeServer {
  constructor({ port, token, vault, provider, history, getCatalog, enabled = false, onLog = () => {}, search, fetcher, approvals = () => undefined, anthropicDialect = false }) {
    this.approvals = approvals;
    this.port = port; this.token = token; this.vault = vault; this.provider = provider; this.history = history; this.search = search; this.fetcher = fetcher;
    this.getCatalog = getCatalog; this.enabled = enabled; this.onLog = onLog;
    this.anthropicDialect = anthropicDialect;
    this.sessions = new Map(); this.locks = new Set(); this.server = undefined; this.external = false;
    this.catalogRevision = 0;
  }
  // Ask every open renderer to re-read the catalogue and refresh the model picker now.
  async bumpCatalog() {
    if (this.external) {
      const response = await fetch(`http://127.0.0.1:${this.port}/catalog/refresh`, { method: 'POST',
        headers: { authorization: 'Bearer ' + this.token, 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(3000) });
      if (!response.ok) throw new Error('无法通知另一个 Cursor 窗口的中转刷新模型目录。');
      return (await response.json()).revision;
    }
    return ++this.catalogRevision;
  }
  async start() {
    if (this.server || this.external) return;
    const server = http.createServer((req, res) => { void this.handle(req, res).catch(error => {
      if (res.headersSent) { if (!res.destroyed) res.end(JSON.stringify({ error: safeError(error) }) + '\n'); }
      else this.json(res, error.status || 500, { error: safeError(error) });
    }); });
    server.requestTimeout = 0; server.headersTimeout = 10000; server.maxHeadersCount = 30;
    try {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(this.port, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); }); });
    } catch (error) {
      server.close();
      if (error.code === 'EADDRINUSE') {
        try {
          const response = await fetch(`http://127.0.0.1:${this.port}/health`, { headers: { authorization: 'Bearer ' + this.token }, signal: AbortSignal.timeout(1500) });
          const health = await response.json();
          if (response.ok && health.product === 'kiro-cursor-bridge' && health.protocol === 1) { this.external = true; return; }
        } catch {}
        throw new Error(`端口 ${this.port} 已被其他程序占用。请更换 Kiro Bridge 端口后重新启用。`);
      }
      throw error;
    }
    server.on('error', error => this.onLog('server_error', { error: safeError(error) }));
    this.server = server;
  }
  json(res, status, value) {
    if (res.destroyed) return;
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(value));
  }
  async setEnabled(enabled) {
    if (this.external) {
      let response;
      try {
        response = await fetch(`http://127.0.0.1:${this.port}/enabled`, { method: 'POST', headers: { authorization: 'Bearer ' + this.token, 'content-type': 'application/json' }, body: JSON.stringify({ enabled }), signal: AbortSignal.timeout(3000) });
      } catch (error) {
        // 另一个窗口的中转已不可达（升级/重载后进程退出，端口已让出）：
        // 接管端口自建本窗口服务，而不是把原始 fetch 错误（如 "fetch failed"）抛给面板。
        this.external = false;
        try { await this.start(); }
        catch { throw new Error('端口 ' + this.port + ' 的原中转服务已失效，且本窗口无法接管该端口。请关闭其他 Cursor 窗口后重试。'); }
      }
      if (response && !response.ok) throw new Error('无法更新另一个 Cursor 窗口的中转状态。');
    }
    this.enabled = enabled;
    if (!enabled) for (const { controller } of this.sessions.values()) controller.abort(new Error('已关闭 Kiro Bridge。'));
  }
  async handle(req, res) {
    const origin = req.headers.origin;
    if (!allowedOrigin(origin)) return this.json(res, 403, { error: '不允许的请求来源。' });
    if (![`127.0.0.1:${this.port}`, `localhost:${this.port}`].includes(req.headers.host)) return this.json(res, 403, { error: '不允许的主机名。' });
    if (origin) res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'origin');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'authorization, content-type, x-api-key, anthropic-version', 'access-control-allow-private-network': 'true', 'access-control-max-age': '600' }); res.end(); return;
    }
    // 0.4: OpenAI / Anthropic compatible model gateway for Cursor's native agent loop.
    if (await handleGateway(req, res, { token: this.token, provider: this.provider, getCatalog: this.getCatalog,
      isEnabled: () => this.enabled, anthropicDialect: this.anthropicDialect, onLog: this.onLog, safeError })) return;
    if (!timingSafeEqual(hash(req.headers.authorization || ''), hash('Bearer ' + this.token))) return this.json(res, 401, { error: '本机中转身份验证失败。' });
    const endpoint = req.url;
    if (req.method === 'GET' && endpoint === '/health') return this.json(res, 200, { product: 'kiro-cursor-bridge', protocol: 1, enabled: this.enabled, dialect: this.anthropicDialect ? 'anthropic_messages' : 'chat_completions' });
    if (req.method === 'GET' && endpoint === '/catalog') return this.json(res, 200, { enabled: this.enabled, revision: this.catalogRevision, models: await this.getCatalog() });
    if (req.method === 'POST' && endpoint === '/catalog/refresh') { await readBody(req); return this.json(res, 200, { revision: await this.bumpCatalog() }); }
    if (req.method === 'POST' && endpoint === '/enabled') {
      const body = await readBody(req); await this.setEnabled(Boolean(body.enabled)); return this.json(res, 200, { enabled: this.enabled });
    }
    const match = /^\/sessions\/([a-f0-9-]{36})\/(start|input|cancel)$/.exec(endpoint || '');
    if (!match || req.method !== 'POST') return this.json(res, 404, { error: '不存在的扩展内部接口。' });
    const [, id, operation] = match;
    if (operation === 'cancel') {
      this.sessions.get(id)?.controller.abort(new Error('会话已取消。')); return this.json(res, 200, { ok: true });
    }
    const body = await readBody(req);
    if (operation === 'input') {
      const session = this.sessions.get(id);
      if (!session) return this.json(res, 410, { error: '会话已结束。' });
      try { session.agent.accept(body.message || {}); }
      catch (error) { session.controller.abort(error); }
      return this.json(res, 200, { ok: true });
    }
    if (!this.enabled) return this.json(res, 409, { error: 'Kiro Bridge 已关闭。请在扩展面板启用原生接入。' });
    if (this.sessions.has(id) || this.sessions.size >= 8) return this.json(res, 409, { error: '重复会话或同时运行的会话过多。' });
    const account = await this.vault.active();
    const conversationId = body.first?.runRequest?.conversationId || id;
    const lock = account.id + '/' + conversationId;
    if (this.locks.has(lock)) return this.json(res, 409, { error: '同一对话已有一轮正在运行。请停止后重试。' });
    this.locks.add(lock);
    const controller = new AbortController();
    const emit = async item => {
      if (controller.signal.aborted || res.destroyed) throw controller.signal.reason || new Error('客户端已断开。');
      if (!res.write(JSON.stringify(item) + '\n')) await Promise.race([
        once(res, 'drain'), new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })),
      ]);
    };
    const agent = new AgentSession({ first: body.first, provider: this.provider, vault: this.vault, history: this.history, emit, signal: controller.signal, onLog: this.onLog, search: this.search, fetcher: this.fetcher, approvals: this.approvals() });
    this.sessions.set(id, { agent, controller });
    const abort = () => agent.cancel(controller.signal.reason);
    controller.signal.addEventListener('abort', abort, { once: true });
    res.on('close', () => { if (!res.writableEnded) controller.abort(new Error('Cursor 已断开会话。')); });
    res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.flushHeaders();
    try { await agent.run(); await emit({ done: true }); }
    catch (error) {
      if (!res.destroyed) res.write(JSON.stringify({ error: safeError(error) }) + '\n');
      this.onLog('session_ended', { error: safeError(error), cancelled: controller.signal.aborted });
    } finally {
      controller.abort(); controller.signal.removeEventListener('abort', abort);
      this.sessions.delete(id); this.locks.delete(lock); res.end();
    }
  }
  async close() {
    for (const { controller } of this.sessions.values()) controller.abort(new Error('扩展已关闭。'));
    const server = this.server; this.server = undefined;
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  }
}
module.exports = { BridgeServer, allowedOrigin, safeError, readBody };
