'use strict';
// 0.3.6: fetch_url runs in the bridge (Cursor's renderer exec router has no fetch handler).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createFetcher, isPrivateAddress, htmlToText, kindOf } = require('../src/webfetch.cjs');
const { AgentSession } = require('../src/agent.cjs');
const tools = require('../src/tools.cjs');

// A local test server. The private-network guard is bypassed only here, by injecting isBlocked.
async function serve(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}
const open = (options = {}) => createFetcher({ isBlocked: () => false, ...options });

test('private, loopback, metadata and mapped addresses are blocked; public ones are not', () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '224.0.0.1', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:7f00:1', '::FFFF:A9FE:A9FE', 'not-an-ip'])
    assert.equal(isPrivateAddress(address), true, address);
  for (const address of ['93.184.216.34', '1.1.1.1', '8.8.8.8', '2606:4700:4700::1111', '::ffff:93.184.216.34', '::ffff:5db8:d822'])
    assert.equal(isPrivateAddress(address), false, address);
});

test('the default fetcher refuses local targets before connecting, including via DNS and redirects', async t => {
  const fetcher = createFetcher();
  for (const url of ['http://127.0.0.1:9/', 'http://localhost:9/', 'http://[::1]:9/', 'http://169.254.169.254/latest/meta-data/', 'http://app.localhost/'])
    await assert.rejects(fetcher.fetchPage(url), error => error.code === 'EBLOCKED', url);
  // A public-looking name that resolves to a private address is blocked at connect time.
  const rebinding = createFetcher({ lookup: (_host, _options, callback) => callback(null, [{ address: '10.0.0.5', family: 4 }]) });
  await assert.rejects(rebinding.fetchPage('http://public.example/'), error => error.code === 'EBLOCKED' && /10\.0\.0\.5/.test(error.message));
  // A redirect from an allowed server to a private address is re-validated and refused.
  const base = await serve(t, (req, res) => { res.writeHead(302, { location: 'http://192.168.0.1/admin' }); res.end(); });
  const mixed = createFetcher({ isBlocked: address => address !== '127.0.0.1' && isPrivateAddress(address) });
  await assert.rejects(mixed.fetchPage(base + '/go'), error => error.code === 'EBLOCKED' && /192\.168\.0\.1/.test(error.message));
});

test('URL validation rejects other schemes and embedded credentials', async () => {
  const fetcher = createFetcher();
  for (const [url, pattern] of [['file:///C:/Windows/win.ini', /http/], ['ftp://x.example/', /http/], ['not a url', /无效/], ['https://user:pw@x.example/', /用户名或密码/]])
    await assert.rejects(fetcher.fetchPage(url), pattern, url);
});

test('HTML is returned as readable text with status, type and redirects followed', async t => {
  const base = await serve(t, (req, res) => {
    if (req.url === '/old') { res.writeHead(301, { location: '/page' }); return res.end(); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<html><head><title>Example &amp; Co</title><style>x{}</style><script>alert(1)</script></head><body><h1>Hello</h1><p>World&nbsp;&#x4e2d;</p><ul><li>a</li><li>b</li></ul></body></html>');
  });
  const page = await open().fetchPage(base + '/old');
  assert.equal(page.statusCode, 200); assert.equal(page.redirects, 1); assert.equal(page.url, base + '/page');
  assert.match(page.contentType, /text\/html/);
  assert.equal(page.content, 'Title: Example & Co\n\n# Hello\n\nWorld 中\n\n- a\n- b');
  assert.ok(!page.content.includes('alert'));
});

test('JSON and GBK text keep their content; binary bodies are summarised; errors keep the status', async t => {
  const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]);
  const base = await serve(t, (req, res) => {
    if (req.url === '/json') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"ok":true}'); }
    if (req.url === '/gbk') { res.writeHead(200, { 'content-type': 'text/plain; charset=gbk' }); return res.end(gbk); }
    if (req.url === '/png') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1])); }
    res.writeHead(404, { 'content-type': 'text/plain' }); res.end('missing');
  });
  const fetcher = open();
  assert.equal((await fetcher.fetchPage(base + '/json')).content, '{"ok":true}');
  assert.equal((await fetcher.fetchPage(base + '/gbk')).content, '中文');
  assert.match((await fetcher.fetchPage(base + '/png')).content, /Binary content \(image\/png, 6 bytes\)/);
  const missing = await fetcher.fetchPage(base + '/nope');
  assert.equal(missing.statusCode, 404); assert.equal(missing.content, 'missing');
  assert.equal(kindOf('', Buffer.from('<!DOCTYPE html><html>')), 'html');
});

test('size, redirect and time limits stop runaway responses', async t => {
  let hits = 0;
  const base = await serve(t, (req, res) => {
    if (req.url === '/big') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('x'.repeat(5000)); }
    if (req.url === '/loop') { hits++; res.writeHead(302, { location: '/loop' }); return res.end(); }
    if (req.url === '/slow') { res.writeHead(200, { 'content-type': 'text/plain' }); res.write('a'); return; } // never ends
    res.end();
  });
  const big = await open({ maxBytes: 1000 }).fetchPage(base + '/big');
  assert.equal(big.truncated, true); assert.equal(big.bytes, 1000); assert.match(big.content, /Content truncated/);
  await assert.rejects(open().fetchPage(base + '/loop'), /重定向次数超过 5 次/); assert.equal(hits, 6);
  const started = Date.now();
  await assert.rejects(open({ timeoutMs: 300 }).fetchPage(base + '/slow'), /抓取超时/);
  assert.ok(Date.now() - started < 3000);
});

test('network failures become readable errors and an invalid proxy is reported', async () => {
  const fetcher = createFetcher({ isBlocked: () => false, lookup: (_h, _o, callback) => callback(Object.assign(new Error('nx'), { code: 'ENOTFOUND' })) });
  await assert.rejects(fetcher.fetchPage('http://does-not-exist.example/'), /域名无法解析（ENOTFOUND）/);
  await assert.rejects(createFetcher({ proxy: () => 'socks5://h:1' }).fetchPage('https://example.com/'), /代理地址无效/);
});

test('htmlToText drops non-content elements and decodes entities', () => {
  assert.equal(htmlToText('<noscript>x</noscript><p>a &lt;b&gt; &quot;c&quot;</p><!-- hidden --><br>d'), 'a <b> "c"\n\nd');
  // Escaped markup inside a hidden textarea must not leak out as text.
  assert.equal(htmlToText('<p>keep</p><textarea style="display:none">&lt;style&gt;x{}&lt;/style&gt;</textarea><select><option>o</option></select>'), 'keep');
});

test('fetch_url runs in the bridge, renders the native fetch card and never sends a Cursor exec', async t => {
  const base = await serve(t, (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<p>hello bridge</p>'); });
  const sent = [], logs = [];
  const agent = new AgentSession({ first: {}, provider: {}, vault: {}, history: {}, emit: async item => { sent.push(item); },
    onLog: (event, details) => logs.push({ event, details }), fetcher: open() });
  const tool = tools.EXTENDED_TOOLS.find(item => item.name === 'fetch_url');
  assert.equal(tool.native, undefined); assert.equal(tool.local, 'fetch');
  const outcome = await agent.runExtended(tool, { toolUseId: 'f1', input: { url: base + '/' } }, 'm1', {});
  assert.equal(outcome.ok, true); assert.match(outcome.text, /^HTTP 200 text\/html\n\nhello bridge$/);
  const updates = sent.map(item => item.message.interactionUpdate);
  assert.equal(updates[0].toolCallStarted.toolCall.fetchToolCall.args.url, base + '/');
  assert.equal(updates[1].toolCallCompleted.toolCall.fetchToolCall.result.success.content, 'hello bridge');
  assert.ok(!sent.some(item => item.message.execServerMessage));
  assert.ok(logs.some(item => item.event === 'fetch_completed' && item.details.status === 200));
  const blocked = new AgentSession({ first: {}, provider: {}, vault: {}, history: {}, emit: async item => { sent.push(item); }, onLog: () => {}, fetcher: createFetcher() });
  const refused = await blocked.runExtended(tool, { toolUseId: 'f2', input: { url: 'http://127.0.0.1:1/' } }, 'm1', {});
  assert.equal(refused.ok, false); assert.match(refused.text, /内网地址/);
  assert.match(sent.at(-1).message.interactionUpdate.toolCallCompleted.toolCall.fetchToolCall.result.error.error, /内网地址/);
});
