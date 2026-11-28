'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { BridgeServer } = require('../src/server.cjs');
const { temporary, fakeAccount } = require('./helpers.cjs');

const vault = { list: async () => [fakeAccount()], active: async () => fakeAccount() };
const provider = {}; const history = { list: async () => [] }; const getCatalog = async () => [];

function freePort() {
  return new Promise(resolve => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
  });
}

test('setEnabled takes over the port when the external bridge process is gone', async () => {
  const port = await freePort();
  // 模拟：激活时把残留端口识别为另一个窗口的中转（external=true），随后该进程已退出。
  const server = new BridgeServer({ port, token: 't', vault, provider, history, getCatalog, enabled: false });
  server.external = true;
  await server.setEnabled(true);
  assert.equal(server.external, false);
  assert.equal(server.enabled, true);
  // 端口现在由本窗口实际监听，/health 应可访问。
  const response = await fetch(`http://127.0.0.1:${port}/health`, { headers: { authorization: 'Bearer t' }, signal: AbortSignal.timeout(2000) });
  assert.equal(response.ok, true);
  const health = await response.json();
  assert.equal(health.product, 'kiro-cursor-bridge');
  await server.close();
});

test('setEnabled still reports refusal from a live external bridge', async () => {
  const port = await freePort();
  const alive = new BridgeServer({ port, token: 't', vault, provider, history, getCatalog, enabled: false });
  await alive.start();
  const other = new BridgeServer({ port, token: 't', vault, provider, history, getCatalog, enabled: false });
  other.external = true;
  // 对端存活但 token 不匹配 → 401 → 必须保留原报错，而不是静默接管。
  other.token = 'wrong';
  await assert.rejects(() => other.setEnabled(true), /无法更新另一个 Cursor 窗口的中转状态/);
  assert.equal(other.external, true);
  assert.equal(alive.enabled, false);
  await alive.close();
});
