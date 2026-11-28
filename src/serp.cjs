'use strict';
// Key-free web search: query several public search engines in parallel, parse their result pages,
// and merge the lists with Reciprocal Rank Fusion (score = sum of 1 / (60 + rank)). The design
// follows the MIT-licensed cursor-byok project; this implementation is written from scratch.
// Parsers match each engine's live markup and need updating when a page changes. Engines fail
// independently; a search only fails when every engine does.
const RRF_K = 60, ENGINE_TIMEOUT_MS = 12000, MAX_RESULTS = 15, MAX_PAGE_BYTES = 3 * 1024 * 1024;
// Engines rate-limit automated traffic. When one blocks us we stop asking it for a while instead of
// retrying or working around the block (see engine-blocks.cjs); repeated queries use a short cache.
const MIN_INTERVAL_MS = 1500, CACHE_TTL_MS = 10 * 60 * 1000, CACHE_SIZE = 100;
// Once one engine has answered, slower ones get until this point (from the start of the search),
// or GRACE_MS after the first answer if that is later. A slow block page then costs at most ~5 s.
const STRAGGLER_DEADLINE_MS = 5000, GRACE_MS = 1500;
const { createBlockStore, COOLDOWNS_MS } = require('./engine-blocks.cjs');
const BLOCK_COOLDOWN_MS = COOLDOWNS_MS[0];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', middot: '·', hellip: '…', mdash: '—', ndash: '–' };
function decode(value) {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, name) => {
    if (name[0] !== '#') return NAMED[name.toLowerCase()] ?? match;
    const code = /x/i.test(name[1]) ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '';
  });
}
function text(html, max = 600) {
  return decode(String(html || '').replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ').trim().slice(0, max);
}
function attr(tag, name) {
  const match = new RegExp('\\s' + name + '\\s*=\\s*("([^"]*)"|\'([^\']*)\')', 'i').exec(tag);
  return match ? decode(match[2] ?? match[3]) : '';
}
// Split a page into result blocks at each match of `start`.
function blocks(html, start) {
  const indexes = [...html.matchAll(start)].map(match => match.index);
  return indexes.map((at, i) => html.slice(at, indexes[i + 1] ?? at + 20000));
}
// Title and link from the first heading (h2/h3) in a block.
function heading(block) {
  const inner = /<h[23]\b[^>]*>([\s\S]*?)<\/h[23]>/i.exec(block)?.[1] || '';
  const anchor = /<a\b[^>]*>/i.exec(inner)?.[0] || '';
  return { href: attr(anchor, 'href'), anchor, title: cleanTitle(text(inner.replace(/<\/?(?:em|strong|b|span|i)\b[^>]*>/gi, ''), 300)) };
}
const cleanTitle = value => value.replace(/\s*[|｜-]\s*$/, '').replace(/\s+([，。、：；！？])/g, '$1').trim();
function absolute(href, base) {
  try { const url = new URL(href, base); return /^https?:$/.test(url.protocol) ? url.toString() : ''; } catch { return ''; }
}
const snippetOf = (block, pattern) => text(pattern.exec(block)?.[1] || '', 600);

// Each engine: url(query) builds the request, parse(html) returns [{ title, url, snippet }].
// Redirect links are unwrapped when the page carries the target; otherwise the redirect is kept.
const ENGINES = {
  bing: {
    label: 'Bing', url: q => 'https://cn.bing.com/search?' + new URLSearchParams({ q, ensearch: '0' }),
    parse: html => blocks(html, /<li class="b_algo"/g).map(block => {
      const { href, title } = heading(block);
      return { title, url: absolute(href, 'https://cn.bing.com/'), snippet: snippetOf(block, /<div class="b_caption"[^>]*>([\s\S]*?)<\/div>/i) };
    }),
  },
  duckduckgo: {
    label: 'DuckDuckGo', url: q => 'https://html.duckduckgo.com/html/?' + new URLSearchParams({ q }),
    parse: html => blocks(html, /<div class="result results_links/g).map(block => {
      const anchor = /<a\b[^>]*class="result__a"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
      let href = attr(anchor?.[0] || '', 'href');
      try { const url = new URL(href, 'https://duckduckgo.com/'); href = url.searchParams.get('uddg') || url.toString(); } catch {}
      return { title: text(anchor?.[1] || '', 300), url: absolute(href, 'https://duckduckgo.com/'),
        snippet: snippetOf(block, /<a\b[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/i) };
    }).filter(item => !/duckduckgo\.com\/y\.js/.test(item.url)), // sponsored results
  },
  sogou: {
    label: '搜狗', url: q => 'https://www.sogou.com/web?' + new URLSearchParams({ query: q }),
    parse: html => blocks(html, /<div class="(?:vrwrap|rb)"/g).map(block => {
      const { href, title } = heading(block);
      const direct = /<(?:div|span)[^>]*class="[^"]*(?:citeurl|cite-url)[^"]*"[^>]*>[\s\S]*?(https?:\/\/[^\s<"]+)/i.exec(block)?.[1];
      return { title, url: absolute(href.startsWith('/link?') && direct && !direct.includes('...') ? direct : href, 'https://www.sogou.com/'),
        snippet: snippetOf(block, /<(?:div|p)[^>]*class="[^"]*(?:space-txt|str-text|str_info|star-wiki|text-layout)[^"]*"[^>]*>([\s\S]*?)<\/(?:div|p)>/i) };
    }),
  },
  so360: {
    label: '360搜索', url: q => 'https://www.so.com/s?' + new URLSearchParams({ q }),
    parse: html => blocks(html, /<li class="res-list"/g).filter(block => /data-result-type="normal"/.test(block.slice(0, 400))).map(block => {
      const { href, anchor, title } = heading(block);
      // data-mdurl carries the real target of 360's /link redirect.
      return { title, url: absolute(attr(anchor, 'data-mdurl') || href, 'https://www.so.com/'),
        snippet: snippetOf(block, /<p class="res-desc"[^>]*>([\s\S]*?)<\/p>/i) };
    }),
  },
};
const DEFAULT_ENGINES = Object.keys(ENGINES);

async function readPage(response) {
  const parts = []; let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length; parts.push(Buffer.from(chunk));
    if (total > MAX_PAGE_BYTES) break;
  }
  return Buffer.concat(parts).toString('utf8');
}
// A block page: an anti-bot redirect, a CAPTCHA, or DuckDuckGo's 202 "anomaly" page.
function blockedReason(page) {
  if (/\/antispider\/|wappass\.baidu\.com|\/captcha/i.test(page.url || '')) return '要求人机验证';
  if (page.status === 202 || page.status === 429 || page.status === 403) return '被限流（HTTP ' + page.status + '）';
  if (page.html.length < 60000 && /anomaly-modal|captcha|安全验证|异常流量|unusual traffic/i.test(page.html.slice(0, 30000))) return '要求人机验证';
  return '';
}

// Reciprocal Rank Fusion. An engine that lists the same URL twice counts once (its best rank).
function fuse(lists, limit = MAX_RESULTS) {
  const merged = new Map();
  for (const { engine, results } of lists) {
    const seen = new Set();
    results.forEach((item, rank) => {
      const key = normalise(item.url);
      if (!key || seen.has(key)) return;
      seen.add(key);
      const entry = merged.get(key) || { title: item.title, url: item.url, snippet: '', score: 0, engines: [] };
      entry.score += 1 / (RRF_K + rank + 1);
      entry.engines.push(engine);
      if (item.snippet.length > entry.snippet.length) entry.snippet = item.snippet;
      if (!entry.title && item.title) entry.title = item.title;
      merged.set(key, entry);
    });
  }
  return [...merged.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}
function normalise(value) {
  try {
    const url = new URL(value);
    url.hash = ''; url.hostname = url.hostname.replace(/^www\./, '');
    return url.toString().replace(/\/$/, '');
  } catch { return ''; }
}

// fetchPage(url, signal) -> { html, status, url }; injectable for tests. engines() -> enabled ids.
function createSerpSearch({ fetchPage, engines = () => DEFAULT_ENGINES, log = () => {}, now = () => Date.now(), sleep, blocks } = {}) {
  const store = blocks || createBlockStore(undefined, { now });
  const get = fetchPage || (async (url, signal) => {
    const response = await fetch(url, { signal, redirect: 'follow',
      headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8', 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' } });
    return { html: response.ok || response.status === 202 ? await readPage(response) : '', status: response.status, url: response.url };
  });
  const wait = sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const lastCall = new Map(), cache = new Map();
  async function searchEngine(id, query, signal, straggler) {
    const engine = ENGINES[id], started = now();
    const remaining = store.remaining(id);
    if (remaining > 0) return { engine: id, results: [], skipped: true, error: `暂停使用中（被限流，约 ${Math.ceil(remaining / 60000)} 分钟后恢复）`, ms: 0 };
    const gap = MIN_INTERVAL_MS - (started - (lastCall.get(id) || 0));
    if (gap > 0) await wait(gap);
    lastCall.set(id, now());
    const combined = AbortSignal.any([AbortSignal.timeout(ENGINE_TIMEOUT_MS), straggler, ...(signal ? [signal] : [])]);
    try {
      const page = await get(engine.url(query), combined);
      const blocked = blockedReason(page);
      if (blocked) {
        const cooldown = store.block(id, blocked);
        throw new Error(`${blocked}，暂停 ${cooldown >= 3600000 ? cooldown / 3600000 + ' 小时' : cooldown / 60000 + ' 分钟'}`);
      }
      if (page.status !== 200) throw new Error('HTTP ' + page.status);
      const results = engine.parse(page.html).map(item => ({ title: item.title, url: item.url, snippet: item.snippet || '' }))
        .filter(item => item.url && item.title);
      if (!results.length) {
        // Page size and title tell a layout change apart from an empty result page in the shared log.
        const title = text(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(page.html)?.[1] || '', 60);
        throw new Error(`没有解析到结果（${Math.round(page.html.length / 1024)} KB${title ? '，' + title : ''}）`);
      }
      store.ok(id);
      return { engine: id, results, ms: now() - started };
    } catch (error) {
      if (signal?.aborted) throw error;
      // Cut off because other engines already answered: not a failure of this engine, no strike.
      if (straggler.aborted) return { engine: id, results: [], error: '较慢，已用其他引擎的结果', ms: now() - started, late: true };
      const reason = error.name === 'TimeoutError' || error.name === 'AbortError' ? '超时' : error.message;
      return { engine: id, results: [], error: reason, ms: now() - started };
    }
  }
  async function search(query, { limit = MAX_RESULTS, signal } = {}) {
    const ids = engines().filter(id => ENGINES[id]);
    if (!ids.length) throw new Error('没有启用任何搜索引擎。');
    const count = Math.min(limit, MAX_RESULTS), key = ids.join(',') + '\n' + query.trim().toLowerCase();
    const hit = cache.get(key);
    if (hit && hit.expires > now()) { log({ cached: true }); return { ...hit.value, results: hit.value.results.slice(0, count), cached: true }; }
    const begun = now(), cutoff = new AbortController();
    let timer;
    const outcomes = await Promise.all(ids.map(id => searchEngine(id, query, signal, cutoff.signal).then(outcome => {
      // First real answer starts the straggler deadline for everyone else.
      if (!outcome.error && !timer) timer = setTimeout(() => cutoff.abort(), Math.max(STRAGGLER_DEADLINE_MS - (now() - begun), GRACE_MS));
      return outcome;
    }))).finally(() => clearTimeout(timer));
    const failed = outcomes.filter(item => item.error);
    log({ engines: outcomes.map(item => ({ engine: item.engine, results: item.results.length, ms: item.ms, ...(item.error ? { error: item.error } : {}) })) });
    if (failed.length === outcomes.length) throw new Error('所有搜索引擎都失败了：' + failed.map(item => `${ENGINES[item.engine].label}（${item.error}）`).join('，'));
    const value = { results: fuse(outcomes.filter(item => !item.error), MAX_RESULTS), failed: failed.map(item => item.engine) };
    cache.set(key, { value, expires: now() + CACHE_TTL_MS });
    while (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value);
    return { ...value, results: value.results.slice(0, count) };
  }
  // Engines currently paused after a block, for diagnostics.
  const paused = () => store.paused().filter(item => ENGINES[item.engine]);
  return { search, paused };
}

module.exports = { createSerpSearch, fuse, blockedReason, ENGINES, DEFAULT_ENGINES, RRF_K, BLOCK_COOLDOWN_MS, MIN_INTERVAL_MS, STRAGGLER_DEADLINE_MS, GRACE_MS, text, normalise };
