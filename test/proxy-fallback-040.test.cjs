'use strict';
const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const https = require('node:https');
const network = require('../src/network.cjs');
const { request, isProxyUnreachable, isHostProxyFailure, parseProxy, _deps } = network;

async function closedPort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

function withSend(fake, fn) {
  const original = _deps.send;
  _deps.send = fake;
  return Promise.resolve().then(fn).finally(() => { _deps.send = original; });
}

test('proxy-down errors are recognised only for the proxy address', () => {
  const parsed = parseProxy('http://127.0.0.1:18180');
  assert.ok(isProxyUnreachable({ code: 'ECONNREFUSED', address: '127.0.0.1', port: 18180 }, parsed));
  assert.ok(!isProxyUnreachable({ code: 'ECONNREFUSED', address: '1.2.3.4', port: 443 }, parsed));
  assert.ok(!isProxyUnreachable({ code: 'ECONNREFUSED', port: 18180 }, null));
  assert.ok(parseProxy('socks5://h:1').invalid);
  assert.ok(isHostProxyFailure(new Error('Failed to establish a socket connection to proxies: PROXY 127.0.0.1:18180')));
  assert.ok(!isHostProxyFailure(new Error('connect ECONNREFUSED')));
});

test('explicit unreachable proxy falls back to a direct connection', async () => {
  const port = await closedPort();
  const fallbacks = [];
  await assert.rejects(
    request(`https://127.0.0.1:${await closedPort()}/`, { method: 'GET', proxy: `http://127.0.0.1:${port}`, timeout: 5000,
      onProxyFallback: (host, code) => fallbacks.push([host, code]) }),
    error => /无法连接/.test(error.message) && /http\.proxy/.test(error.message),
  );
  assert.deepEqual(fallbacks, [[`127.0.0.1:${port}`, 'ECONNREFUSED']]);
});

test('dead system proxy reported by Cursor triggers a direct retry that bypasses Cursor', async () => {
  const calls = [];
  const fallbacks = [];
  const ok = { statusCode: 200 };
  await withSend(async (target, options) => {
    calls.push(options.viaHost ? 'host' : 'direct');
    if (options.viaHost) throw new Error('Failed to establish a socket connection to proxies: PROXY 127.0.0.1:18180');
    assert.ok(options.agent instanceof https.Agent);
    return ok;
  }, async () => {
    const response = await request('https://q.us-east-1.amazonaws.com/ListAvailableModels', { method: 'GET',
      onProxyFallback: (host, code) => fallbacks.push([host, code]) });
    assert.equal(response, ok);
  });
  assert.deepEqual(calls, ['host', 'direct']);
  assert.deepEqual(fallbacks, [['127.0.0.1:18180', 'SYSTEM_PROXY_DOWN']]);
});

test('other host errors are not retried directly', async () => {
  const calls = [];
  await withSend(async (target, options) => { calls.push(options.viaHost); throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }); },
    () => assert.rejects(request('https://example.invalid/', { method: 'GET' }), /ENOTFOUND/));
  assert.deepEqual(calls, [true]);
});

test('direct requests do not go through the (possibly patched) https.request', async () => {
  const original = https.request;
  https.request = () => { throw new Error('patched https.request must not be used'); };
  try {
    await assert.rejects(
      _deps.send(new URL(`https://127.0.0.1:${await closedPort()}/`), { method: 'GET', headers: {}, timeout: 5000, agent: new https.Agent() }),
      error => error.code === 'ECONNREFUSED',
    );
  } finally { https.request = original; }
});

test('invalid proxy is rejected with a readable message', async () => {
  await assert.rejects(request('https://example.com/', { proxy: 'socks5://h:1' }), /代理地址无效/);
});
