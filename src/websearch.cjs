'use strict';
// Web search for Kiro models. Kiro has no search of its own and Cursor's web search runs on
// Cursor's servers (it is refused for external models), so the bridge queries a provider the
// user configured. Off by default: search queries leave the machine.
const http = require('node:http');
const { request } = require('./network.cjs');
const { createSerpSearch, ENGINES, DEFAULT_ENGINES } = require('./serp.cjs');

// 'engines' queries public search engines directly (no key); brave and searxng use their APIs.
const PROVIDERS = ['off', 'engines', 'brave', 'searxng'];
const DEFAULT_LIMIT = 5, MAX_LIMIT = 10, TIMEOUT_MS = 15000, MAX_BYTES = 2 * 1024 * 1024, MAX_QUERY = 400;
const BRAVE_URL = 'https://api.search.brave.com/res/v1/web/search';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function clean(value, max = 500) {
  return String(value || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, name) => {
      if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? match;
      const code = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/\s+/g, ' ').trim().slice(0, max);
}

async function readJson(stream) {
  const parts = []; let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    if (total > MAX_BYTES) { stream.destroy(); throw new Error('搜索服务返回的内容过大。'); }
    parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { throw new Error('搜索服务返回的不是 JSON。SearXNG 需要在 settings.yml 的 search.formats 中启用 json。'); }
}

// GET a JSON document. HTTPS goes through the bridge network layer (honours the proxy setting);
// plain HTTP is only used for a self-hosted SearXNG the user configured explicitly.
async function getJson(url, headers, { proxy = '', signal } = {}) {
  const target = new URL(url);
  let response;
  if (target.protocol === 'https:') response = await request(url, { method: 'GET', headers, proxy, signal, timeout: TIMEOUT_MS });
  else response = await new Promise((resolve, reject) => {
    const req = http.request(target, { method: 'GET', headers, signal }, resolve);
    req.once('error', reject);
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error('搜索服务响应超时。')));
    req.end();
  });
  if (response.statusCode !== 200) { response.resume(); return { status: response.statusCode, json: undefined }; }
  return { status: 200, json: await readJson(response) };
}

function statusError(status) {
  if (status === 401 || status === 403) return new Error(`搜索服务拒绝了请求（HTTP ${status}），请检查 API Key 或实例访问权限。`);
  if (status === 429) return new Error('搜索服务限流（HTTP 429），请稍后再试。');
  return new Error(`搜索服务返回 HTTP ${status}。`);
}

function validSearxng(value) {
  try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && Boolean(url.host); } catch { return false; }
}

// config() -> { provider, braveKey, searxngUrl, proxy }. get() is injectable for tests.
function createSearch({ config, get = getJson, serp, onEngines = () => {}, blocks }) {
  const enginesOf = value => {
    const chosen = Array.isArray(value.engines) && value.engines.length ? value.engines : DEFAULT_ENGINES;
    return chosen.filter(id => ENGINES[id]);
  };
  const engineSearch = serp || createSerpSearch({ engines: () => enginesOf(config()), log: onEngines, blocks });
  const describe = () => {
    const value = config(), provider = PROVIDERS.includes(value.provider) ? value.provider : 'off';
    if (provider === 'engines') {
      const ids = enginesOf(value), paused = engineSearch.paused?.() || [];
      if (!ids.length) return { provider, ready: false, detail: '没有启用任何搜索引擎。', hint: '在设置 kiroBridge.webSearch.engines 中至少保留一个引擎。' };
      return { provider, ready: true, detail: '直接查询公开搜索引擎：' + ids.map(id => ENGINES[id].label).join('、') + '。' +
        (paused.length ? ' 暂停中：' + paused.map(item => `${ENGINES[item.engine].label}（约 ${item.minutes} 分钟）`).join('、') + '。' : '') };
    }
    if (provider === 'brave') return value.braveKey
      ? { provider, ready: true, detail: '使用 Brave Search API。' }
      : { provider, ready: false, detail: '已选择 Brave，但还没有设置 API Key。', hint: '运行命令“Kiro Bridge：设置 Brave 搜索 API Key”。' };
    if (provider === 'searxng') return validSearxng(value.searxngUrl)
      ? { provider, ready: true, detail: '使用 SearXNG：' + new URL(value.searxngUrl).origin + '。' }
      : { provider, ready: false, detail: '已选择 SearXNG，但实例地址无效。', hint: '在设置 kiroBridge.webSearch.searxngUrl 中填写 http(s)://host:port。' };
    return { provider: 'off', ready: false, detail: '网页搜索已关闭。', hint: '在设置 kiroBridge.webSearch.provider 中选择 engines、brave 或 searxng。查询词会发送给所选的搜索服务。' };
  };

  async function search(query, { limit = DEFAULT_LIMIT, signal } = {}) {
    const text = String(query || '').trim();
    if (!text) throw new Error('query 不能为空。');
    if ([...text].length > MAX_QUERY) throw new Error(`query 过长（上限 ${MAX_QUERY} 字）。`);
    const state = describe();
    if (!state.ready) throw new Error(state.detail + (state.hint ? ' ' + state.hint : ''));
    const value = config(), count = Math.max(1, Math.min(MAX_LIMIT, Number.isInteger(limit) ? limit : DEFAULT_LIMIT));
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let results;
    if (state.provider === 'engines') {
      const outcome = await engineSearch.search(text, { limit: count, signal });
      return outcome.results.map(item => ({ title: clean(item.title, 200), url: item.url, snippet: clean(item.snippet), engines: item.engines }));
    }
    if (state.provider === 'brave') {
      const url = BRAVE_URL + '?' + new URLSearchParams({ q: text, count: String(count) });
      const { status, json } = await get(url, { accept: 'application/json', 'x-subscription-token': value.braveKey }, { proxy: value.proxy, signal: combined });
      if (status !== 200) throw statusError(status);
      results = (json?.web?.results || []).map(item => ({ title: item.title, url: item.url, snippet: item.description }));
    } else {
      const url = new URL('search', value.searxngUrl.replace(/\/?$/, '/'));
      url.search = new URLSearchParams({ q: text, format: 'json' }).toString();
      const { status, json } = await get(url.toString(), { accept: 'application/json' }, { proxy: value.proxy, signal: combined });
      if (status !== 200) throw statusError(status);
      results = (json?.results || []).map(item => ({ title: item.title, url: item.url, snippet: item.content }));
    }
    return results
      .map(item => ({ title: clean(item.title, 200), url: String(item.url || ''), snippet: clean(item.snippet) }))
      .filter(item => /^https?:\/\//i.test(item.url))
      .slice(0, count);
  }
  return { describe, search, enabled: () => describe().ready };
}

// Text handed back to the model. An explicit "no results" keeps the model from re-searching blindly.
function resultText(query, results) {
  if (!results.length) return `No web search results for "${query}".`;
  return results.map((item, index) => `${index + 1}. ${item.title || item.url}\n${item.url}${item.snippet ? '\n' + item.snippet : ''}`).join('\n\n');
}

module.exports = { createSearch, resultText, clean, PROVIDERS, DEFAULT_LIMIT, MAX_LIMIT, MAX_QUERY };
