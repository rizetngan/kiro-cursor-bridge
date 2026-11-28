'use strict';
// 0.3.7: key-free multi-engine search, Markdown pages, 32 KB cap with cached full text, redirect pages.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { createSerpSearch, fuse, blockedReason, ENGINES, BLOCK_COOLDOWN_MS } = require('../src/serp.cjs');
const { createSearch } = require('../src/websearch.cjs');
const { createFetcher, htmlToText } = require('../src/webfetch.cjs');
const { createPageCache } = require('../src/page-cache.cjs');
const { AgentSession } = require('../src/agent.cjs');
const tools = require('../src/tools.cjs');
const { temporary } = require('./helpers.cjs');

// Trimmed copies of each engine's live result markup (captured 2026-11-06).
const PAGES = {
  bing: '<ol><li class="b_algo" data-id><div class="b_tpcn"><a class="tilk" href="https://cursor.com/cn"><div class="tptt">cursor.com</div></a></div>' +
    '<h2><a href="https://cursor.com/cn">AI Coding Agent | <strong>Cursor</strong></a></h2><div class="b_caption"><p class="b_lineclamp2">2025年12月19日&ensp;&#0183;&ensp;Cursor 是最实用的 AI 工具</p></div></li>' +
    '<li class="b_algo"><h2><a href="https://cursor.com/download">Cursor · Download</a></h2><div class="b_caption"><p>Use Cursor everywhere</p></div></li></ol>',
  duckduckgo: '<div class="result results_links results_links_deep web-result "><h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fcursor.com%2F&amp;rut=x">AI Coding Agent | Cursor</a></h2>' +
    '<a class="result__snippet" href="#">Built to make you <b>productive</b></a></div>' +
    '<div class="result results_links web-result "><h2 class="result__title"><a class="result__a" href="https://duckduckgo.com/y.js?ad=1">Sponsored</a></h2></div>',
  sogou: '<div class="vrwrap" id="sogou_vr_1"><h3 class="vr-title"><a href="/link?url=abc">史上最全的<em><!--red_beg-->Cursor IDE<!--red_end--></em>教程 - 博客园 </a></h3>' +
    '<div class="fz-mid space-txt base-ellipsis clamp2"><em>Cursor IDE</em> 使用教程</div></div>',
  so360: '<li class="res-list"><div id="mohe-newdict_trans"><h3 class="g-title"><a href="https://fanyi.so.com/">cursor ide - 360翻译</a></h3></div></li>' +
    '<li class="res-list" data-result-type="normal" data-result-pos="3"><h3 class="res-title"><a href="https://www.so.com/link?m=x" data-mdurl="https://www.cursor-ide.com/"><em>Cursor IDE</em> 爱好者社区</a></h3>' +
    '<p class="res-desc"><span>本站是技术爱好者创建的非官方社区。</span></p></li>',
};
const ok = html => ({ html, status: 200, url: 'https://engine.example/' });

test('each engine parser extracts titles, real URLs and snippets from its result markup', () => {
  assert.deepEqual(ENGINES.bing.parse(PAGES.bing).map(item => [item.title, item.url]),
    [['AI Coding Agent | Cursor', 'https://cursor.com/cn'], ['Cursor · Download', 'https://cursor.com/download']]);
  assert.equal(ENGINES.bing.parse(PAGES.bing)[0].snippet, '2025年12月19日 · Cursor 是最实用的 AI 工具');
  assert.deepEqual(ENGINES.duckduckgo.parse(PAGES.duckduckgo), [{ title: 'AI Coding Agent | Cursor', url: 'https://cursor.com/', snippet: 'Built to make you productive' }],
    'redirect unwrapped, sponsored result dropped');
  const sogou = ENGINES.sogou.parse(PAGES.sogou)[0];
  assert.equal(sogou.title, '史上最全的Cursor IDE教程 - 博客园'); assert.equal(sogou.url, 'https://www.sogou.com/link?url=abc'); assert.equal(sogou.snippet, 'Cursor IDE 使用教程');
  assert.deepEqual(ENGINES.so360.parse(PAGES.so360).map(item => item.url), ['https://www.cursor-ide.com/'], 'widgets skipped, data-mdurl used');
});

test('RRF merges engines, counts a URL once per engine and keeps the longest snippet', () => {
  const merged = fuse([
    { engine: 'a', results: [{ title: 'X', url: 'https://x.example/', snippet: 's' }, { title: 'Y', url: 'https://y.example', snippet: '' }, { title: 'X again', url: 'https://www.x.example', snippet: '' }] },
    { engine: 'b', results: [{ title: 'Y', url: 'https://y.example/', snippet: 'longer snippet' }] },
  ]);
  assert.deepEqual(merged.map(item => item.url), ['https://y.example', 'https://x.example/']);
  assert.deepEqual(merged[0].engines, ['a', 'b']); assert.equal(merged[0].snippet, 'longer snippet');
  assert.ok(Math.abs(merged[0].score - (1 / 62 + 1 / 61)) < 1e-12);
  assert.deepEqual(merged[1].engines, ['a'], 'www and non-www are one URL, counted once');
});

test('blocked engines are detected, paused for 30 minutes and not retried; the others still answer', async () => {
  let clock = 1_000_000; const calls = [];
  const pages = { bing: ok(PAGES.bing), duckduckgo: { html: '<div class="anomaly-modal">', status: 202, url: 'https://html.duckduckgo.com/' },
    sogou: { html: 'x', status: 200, url: 'https://www.sogou.com/antispider/?m=1' }, so360: ok(PAGES.so360) };
  const serp = createSerpSearch({ now: () => clock, sleep: async ms => { clock += ms; },
    fetchPage: async url => { const id = Object.keys(ENGINES).find(key => url.startsWith(ENGINES[key].url('q').split('?')[0])); calls.push(id); return pages[id]; } });
  const first = await serp.search('q');
  assert.deepEqual(first.failed.sort(), ['duckduckgo', 'sogou']);
  assert.ok(first.results.some(item => item.url === 'https://cursor.com/cn') && first.results.some(item => item.url === 'https://www.cursor-ide.com/'));
  assert.deepEqual(serp.paused().map(item => item.engine).sort(), ['duckduckgo', 'sogou']);
  clock += 60_000; calls.length = 0;
  await serp.search('another');
  assert.deepEqual(calls.sort(), ['bing', 'so360'], 'paused engines are not contacted');
  clock += BLOCK_COOLDOWN_MS; calls.length = 0;
  await serp.search('third');
  assert.equal(calls.length, 4, 'engines come back after the cooldown');
  assert.equal(blockedReason({ html: '', status: 429 }), '被限流（HTTP 429）');
  assert.equal(blockedReason(ok('<html>normal page</html>')), '');
});

test('repeated queries come from the cache, and every engine failing gives one clear error', async () => {
  let fetches = 0; let clock = 0;
  const serp = createSerpSearch({ now: () => clock, sleep: async () => {}, fetchPage: async () => { fetches++; return ok(PAGES.bing); }, engines: () => ['bing'] });
  await serp.search('Same Query'); await serp.search('same query ');
  assert.equal(fetches, 1);
  const down = createSerpSearch({ sleep: async () => {}, fetchPage: async () => ({ html: '', status: 500, url: '' }), engines: () => ['bing', 'so360'] });
  await assert.rejects(down.search('q'), /所有搜索引擎都失败了：Bing（HTTP 500），360搜索（HTTP 500）/);
});

test('the engines provider is ready without a key and returns merged results through web_search', async () => {
  const serp = { search: async () => ({ results: [{ title: 'T', url: 'https://t.example', snippet: 's', engines: ['bing', 'so360'] }], failed: [] }), paused: () => [{ engine: 'sogou', minutes: 12 }] };
  const search = createSearch({ config: () => ({ provider: 'engines' }), serp });
  assert.equal(search.enabled(), true);
  assert.match(search.describe().detail, /Bing、DuckDuckGo、搜狗、360搜索/); assert.match(search.describe().detail, /暂停中：搜狗（约 12 分钟）/);
  assert.deepEqual(await search.search('t'), [{ title: 'T', url: 'https://t.example', snippet: 's', engines: ['bing', 'so360'] }]);
  const chosen = createSearch({ config: () => ({ provider: 'engines', engines: ['bing', 'nope'] }), serp });
  assert.match(chosen.describe().detail, /查询公开搜索引擎：Bing。/);
});

test('HTML becomes Markdown with headings, absolute links, lists and verbatim code', () => {
  const html = '<html><head><title>Docs</title></head><body><nav><a href="/x">nav</a></nav><main><h1>Guide</h1><p>See <a href="/api?a=1&amp;b=2">the API</a> and <a href="javascript:void 0">nothing</a>.</p>' +
    '<ul><li>one</li><li><strong>two</strong></li></ul><pre><code>const a = 1;\n  if (a &lt; 2) run();</code></pre><p>' + 'x'.repeat(500) + '</p></main></body></html>';
  const markdown = htmlToText(html, 'https://docs.example/start');
  assert.match(markdown, /^Title: Docs\n\n# Guide\n\nSee \[the API\]\(https:\/\/docs\.example\/api\?a=1&b=2\) and nothing\./);
  assert.match(markdown, /- one\n- \*\*two\*\*/);
  assert.match(markdown, /```\nconst a = 1;\n  if \(a < 2\) run\(\);\n```/);
  assert.ok(!markdown.includes('nav'), 'main content preferred over navigation');
});

async function serve(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

test('a JavaScript or meta-refresh redirect page is followed like an HTTP redirect', async t => {
  const base = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    if (req.url === '/link') return res.end('<meta content="always" name="referrer"><script>window.location.replace("/target")</script>');
    if (req.url === '/meta') return res.end('<META http-equiv="refresh" content="0;URL=\'/target\'">');
    res.end('<p>arrived</p>');
  });
  const fetcher = createFetcher({ isBlocked: () => false });
  for (const entry of ['/link', '/meta']) {
    const page = await fetcher.fetchPage(base + entry);
    assert.equal(page.url, base + '/target'); assert.equal(page.redirects, 1); assert.equal(page.content, 'arrived');
  }
});

test('long pages are capped at 32 KB for the model and saved in full for read_file', async t => {
  const folder = await temporary(); t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const cache = createPageCache(folder);
  const long = '中'.repeat(20000); // 60 000 UTF-8 bytes
  const base = await serve(t, (req, res) => { res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); res.end(long); });
  const sent = [];
  const agent = new AgentSession({ first: {}, provider: {}, vault: {}, history: {}, emit: async item => { sent.push(item); }, onLog: () => {},
    fetcher: createFetcher({ isBlocked: () => false, cache }) });
  const tool = tools.EXTENDED_TOOLS.find(item => item.name === 'fetch_url');
  const outcome = await agent.runExtended(tool, { toolUseId: 'f', input: { url: base + '/' } }, 'm', {});
  const savedPath = /saved at (\S+) ;/.exec(outcome.text)?.[1];
  assert.ok(savedPath && fs.existsSync(savedPath), 'full text saved');
  assert.ok(fs.readFileSync(savedPath, 'utf8').endsWith(long));
  const shown = outcome.text.slice(outcome.text.lastIndexOf(']\n\n') + 3);
  assert.ok(Buffer.byteLength(shown, 'utf8') <= 32 * 1024 && Buffer.byteLength(shown, 'utf8') > 32 * 1024 - 3, 'cut on a character boundary');
  assert.ok(!shown.includes('\ufffd'));
  // Short pages are not cached.
  const small = await serve(t, (req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('short'); });
  const before = fs.readdirSync(folder).length;
  await agent.runExtended(tool, { toolUseId: 'g', input: { url: small + '/' } }, 'm', {});
  assert.equal(fs.readdirSync(folder).length, before);
});

test('the page cache keeps at most the newest files and drops expired ones', async t => {
  const folder = await temporary(); t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  let clock = Date.now();
  const cache = createPageCache(folder, { maxFiles: 2, maxAgeMs: 1000, now: () => clock });
  for (let i = 0; i < 4; i++) { await cache.save({ url: 'https://x/' + i, statusCode: 200, content: 'p' + i }); await new Promise(resolve => setTimeout(resolve, 15)); }
  await cache.prune();
  assert.equal(fs.readdirSync(folder).length, 2);
  clock += 5 * 60 * 1000 * 1000; await cache.prune();
  assert.equal(fs.readdirSync(folder).length, 0);
});

// ---------- native approval cards (optional, off by default) ----------
function approvalSession(approvals, extra = {}) {
  const sent = [], logs = [];
  const agent = new AgentSession({ first: {}, provider: {}, vault: {}, history: {}, emit: async item => { sent.push(item); },
    onLog: (event, details) => logs.push({ event, details }), approvals, ...extra });
  return { agent, sent, logs };
}
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

test('with approval on, search waits for the native card and proceeds only when approved', async () => {
  let searched = 0;
  const search = { enabled: () => true, search: async () => { searched++; return [{ title: 'R', url: 'https://r.example', snippet: '' }]; } };
  const { agent, sent } = approvalSession({ webSearch: true, webFetch: true }, { search });
  const tool = tools.EXTENDED_TOOLS.find(item => item.name === 'web_search');
  const running = agent.runExtended(tool, { toolUseId: 'w', input: { query: 'kiro' } }, 'm', {});
  await flush();
  const query = sent.find(item => item.message.interactionQuery).message.interactionQuery;
  assert.deepEqual(query.webSearchRequestQuery, { args: { searchTerm: 'kiro', toolCallId: 'w' } });
  assert.equal(searched, 0, 'nothing is sent before approval');
  agent.accept({ interactionResponse: { id: query.id, webSearchRequestResponse: { approved: {} } } });
  const outcome = await running;
  assert.equal(outcome.ok, true); assert.equal(searched, 1);
});

test('a rejected or unanswered approval refuses the fetch without touching the network', async () => {
  let fetched = 0;
  const fetcher = { fetchPage: async () => { fetched++; return { url: 'x', statusCode: 200, contentType: '', content: '', redirects: 0 }; } };
  const tool = tools.EXTENDED_TOOLS.find(item => item.name === 'fetch_url');
  const rejected = approvalSession({ webSearch: false, webFetch: true }, { fetcher });
  const running = rejected.agent.runExtended(tool, { toolUseId: 'f', input: { url: 'https://example.com' } }, 'm', {});
  await flush();
  const query = rejected.sent.find(item => item.message.interactionQuery).message.interactionQuery;
  assert.equal(query.webFetchRequestQuery.args.url, 'https://example.com'); assert.equal(query.webFetchRequestQuery.skipApproval, false);
  rejected.agent.accept({ interactionResponse: { id: query.id, webFetchRequestResponse: { rejected: { reason: '不需要' } } } });
  const outcome = await running;
  assert.equal(outcome.ok, false); assert.match(outcome.text, /did not allow.*不需要/); assert.equal(fetched, 0);
  // Session cancel releases a pending approval as "not approved".
  const cancelled = approvalSession({ webSearch: false, webFetch: true }, { fetcher });
  const waiting = cancelled.agent.runExtended(tool, { toolUseId: 'g', input: { url: 'https://example.com' } }, 'm', {});
  await flush(); cancelled.agent.cancel();
  assert.match((await waiting).text, /2 分钟内收到确认/); assert.equal(fetched, 0);
});

test('with approval off (the default) no interaction query is sent', async () => {
  const fetcher = { fetchPage: async () => ({ url: 'https://e', statusCode: 200, contentType: 'text/plain', content: 'ok', redirects: 0, bytes: 2, ms: 1 }) };
  const { agent, sent } = approvalSession(undefined, { fetcher });
  const tool = tools.EXTENDED_TOOLS.find(item => item.name === 'fetch_url');
  assert.equal((await agent.runExtended(tool, { toolUseId: 'f', input: { url: 'https://e' } }, 'm', {})).ok, true);
  assert.ok(!sent.some(item => item.message.interactionQuery));
});

const schemaPath = require('node:path').join(process.env.CURSOR_APP_ROOT || 'E:/cursor/resources/app', 'out/vs/workbench/workbench.desktop.main.js');
test('approval queries and responses match the installed Cursor schema', { skip: !fs.existsSync(schemaPath) && 'Cursor build not found' }, () => {
  const schemas = require('../scripts/cursor-schema.cjs').compile(fs.readFileSync(schemaPath, 'utf8'));
  const round = (name, value) => { const Type = schemas.type('agent.v1.' + name); return Type.fromBinary(Type.fromJson(value, { ignoreUnknownFields: false }).toBinary()).toJson(); };
  assert.ok(round('AgentServerMessage', { interactionQuery: { id: 1, webSearchRequestQuery: { args: { searchTerm: 'q', toolCallId: 'c' } } } }).interactionQuery);
  assert.ok(round('AgentServerMessage', { interactionQuery: { id: 2, webFetchRequestQuery: { args: { url: 'https://e', toolCallId: 'c' }, skipApproval: false } } }).interactionQuery);
  assert.ok(round('AgentClientMessage', { interactionResponse: { id: 1, webSearchRequestResponse: { approved: {} } } }).interactionResponse);
  assert.ok(round('AgentClientMessage', { interactionResponse: { id: 2, webFetchRequestResponse: { rejected: { reason: 'r' } } } }).interactionResponse);
});
