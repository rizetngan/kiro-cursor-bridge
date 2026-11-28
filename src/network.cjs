'use strict';
const http = require('node:http');
const https = require('node:https');
const { HttpsProxyAgent } = require('https-proxy-agent');

const PROXY_DOWN_CODES = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT']);
// Raised by Cursor's built-in proxy layer (@vscode/proxy-agent) when the system/PAC proxy is unreachable.
const HOST_PROXY_FAILURE = /Failed to establish a socket connection to proxies/i;

function parseProxy(proxy) {
  const value = String(proxy || '').trim();
  if (!value) return null;
  let url;
  try { url = new URL(value); } catch { return { invalid: true, value }; }
  if (!['http:', 'https:'].includes(url.protocol)) return { invalid: true, value };
  return { url, port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)) };
}

function isProxyUnreachable(error, parsed) {
  if (!parsed?.url || !error || !PROXY_DOWN_CODES.has(error.code)) return false;
  if (error.hostname === parsed.url.hostname || error.address === parsed.url.hostname) return true;
  return Number(error.port) === parsed.port;
}

function isHostProxyFailure(error) {
  return Boolean(error && HOST_PROXY_FAILURE.test(String(error.message || '')));
}

// Cursor replaces https.request/https.get with a proxy-resolving wrapper that ignores our agent
// (http.proxySupport = override). Constructing ClientRequest directly bypasses that wrapper.
function openRaw(target, options, onResponse) {
  return new http.ClientRequest(target, { ...options, _defaultAgent: https.globalAgent }, onResponse);
}

function send(target, { method, headers, data, signal, timeout, agent, viaHost = false }) {
  return new Promise((resolve, reject) => {
    const options = { method, headers: { ...headers, ...(data ? { 'content-length': data.length } : {}) }, agent, signal };
    const onResponse = response => { response.once('close', () => { if (!viaHost) agent?.destroy(); }); resolve(response); };
    const req = viaHost ? https.request(target, options, onResponse) : sendDeps.openRaw(target, options, onResponse);
    req.once('error', error => { if (!viaHost) agent?.destroy(); reject(error); });
    req.setTimeout(timeout, () => req.destroy(new Error('Kiro 请求超时，请检查代理和网络。')));
    if (data) req.write(data);
    req.end();
  });
}

const sendDeps = { openRaw, send };

function directAgent() {
  return new https.Agent({ keepAlive: false });
}

function proxyAgent(url) {
  const agent = new HttpsProxyAgent(url);
  agent.protocol = 'https:';
  return agent;
}

function combinedError(proxyLabel, first, direct) {
  const wrapped = new Error(`代理 ${proxyLabel} 无法连接（${first.code || '连接失败'}），直连也失败（${direct.code || direct.message}）。请启动代理，或清空 Cursor 设置中的 http.proxy / kiroBridge.proxy 并关闭系统代理。`);
  wrapped.code = direct.code; wrapped.cause = direct;
  return wrapped;
}

async function request(url, { method = 'POST', headers = {}, body, signal, proxy = '', timeout = 180000, onProxyFallback } = {}) {
  const target = new URL(url);
  if (target.protocol !== 'https:') throw new Error('上游必须使用 HTTPS。');
  const data = body === undefined ? undefined : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const parsed = parseProxy(proxy);
  if (parsed?.invalid) throw new Error('代理地址无效（kiroBridge.proxy 或 http.proxy），只支持 http:// 或 https:// 代理。');
  const base = { method, headers, data, signal, timeout };
  const direct = () => sendDeps.send(target, { ...base, agent: directAgent() });

  if (parsed) {
    try {
      return await sendDeps.send(target, { ...base, agent: proxyAgent(parsed.url) });
    } catch (error) {
      if (signal?.aborted || !isProxyUnreachable(error, parsed)) throw error;
      onProxyFallback?.(parsed.url.host, error.code);
      try { return await direct(); }
      catch (failure) { if (signal?.aborted) throw failure; throw combinedError(parsed.url.host, error, failure); }
    }
  }

  // No explicit proxy: let Cursor apply the system/PAC proxy, and go direct if that proxy is dead.
  try {
    return await sendDeps.send(target, { ...base, viaHost: true });
  } catch (error) {
    if (signal?.aborted || !isHostProxyFailure(error)) throw error;
    const label = (String(error.message).match(/PROXY\s+([^\s;,]+)/i) || [])[1] || '系统代理';
    onProxyFallback?.(label, 'SYSTEM_PROXY_DOWN');
    try { return await direct(); }
    catch (failure) { if (signal?.aborted) throw failure; throw combinedError(label, { code: 'ECONNREFUSED' }, failure); }
  }
}

async function readJson(response, limit = 4 * 1024 * 1024) {
  const parts = []; let total = 0;
  for await (const chunk of response) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += bytes.length;
    if (total > limit) { response.destroy(); throw new Error('上游 JSON 响应过大。'); }
    parts.push(bytes);
  }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { throw new Error(`Kiro 返回了无法解析的响应（HTTP ${response.statusCode}）。`); }
}

async function localRequest(port, token, endpoint, body, signal) {
  const response = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal,
  });
  if (!response.ok) throw new Error(`本机中转未就绪（HTTP ${response.status}）。`);
  return response;
}

module.exports = { request, readJson, localRequest, isProxyUnreachable, isHostProxyFailure, parseProxy, _deps: sendDeps };
