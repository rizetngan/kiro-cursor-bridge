'use strict';
// 0.3.5: Cursor answers each exec on a control stream (heartbeat / streamClose / throw).
const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { AgentSession } = require('../src/agent.cjs');
const { compile } = require('../scripts/cursor-schema.cjs');

function session() {
  const logs = [], sent = [];
  const agent = new AgentSession({ first: {}, provider: {}, vault: {}, history: {},
    emit: async item => { sent.push(item); }, onLog: (event, details) => logs.push({ event, details }) });
  return { agent, logs, sent };
}
const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
const lastExec = sent => sent.filter(item => item.message.execServerMessage).at(-1).message.execServerMessage;

test('a throw from Cursor fails the exec at once with the executor error', async () => {
  const { agent, logs, sent } = session();
  const fetching = agent.execute('fetchArgs', { url: 'https://example.com', toolCallId: 'c' });
  await flush();
  const { id } = lastExec(sent);
  agent.accept({ execClientControlMessage: { throw: { id, error: 'No handler found for server message of type fetchArgs', errorCode: 'E1' } } });
  await assert.rejects(fetching, error => error.cursorExecError && /No handler found/.test(error.message));
  assert.equal(agent.pending.size, 0);
  const thrown = logs.find(item => item.event === 'exec_thrown');
  assert.equal(thrown.details.field, 'fetchArgs'); assert.equal(thrown.details.errorCode, 'E1'); assert.match(thrown.details.error, /No handler/);
  assert.ok(!logs.some(item => item.event === 'client_message_unhandled'), 'control messages are handled now');
});

test('streamClose after a result is ignored; streamClose without a result fails the exec', async () => {
  const { agent, logs, sent } = session();
  const reading = agent.execute('readArgs', { path: 'C:/a', toolCallId: 'r' });
  await flush();
  const read = lastExec(sent);
  agent.accept({ execClientMessage: { id: read.id, execId: read.execId, readResult: { success: { content: 'x' } } } });
  agent.accept({ execClientControlMessage: { streamClose: { id: read.id } } });
  assert.ok((await reading).readResult);
  const fetching = agent.execute('fetchArgs', { url: 'https://example.com', toolCallId: 'c' });
  await flush();
  agent.accept({ execClientControlMessage: { streamClose: { id: lastExec(sent).id } } });
  await assert.rejects(fetching, /没有返回结果/);
  assert.ok(logs.some(item => item.event === 'exec_closed_without_result' && item.details.field === 'fetchArgs'));
});

test('heartbeats are counted, client heartbeats are quiet, and a timeout aborts the exec in Cursor', async t => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] }); t.after(() => mock.timers.reset());
  const { agent, logs, sent } = session();
  const fetching = agent.execute('fetchArgs', { url: 'https://slow.example', toolCallId: 'c' });
  await flush();
  const { id } = lastExec(sent);
  for (let i = 0; i < 3; i++) agent.accept({ execClientControlMessage: { heartbeat: { id } } });
  agent.accept({ clientHeartbeat: {} });
  mock.timers.tick(45000);
  await assert.rejects(fetching, /45 秒/);
  const timeout = logs.find(item => item.event === 'exec_timeout');
  assert.equal(timeout.details.heartbeats, 3, 'heartbeats show Cursor was still running the fetch');
  await flush();
  assert.deepEqual(sent.at(-1).message, { execServerControlMessage: { abort: { id } } });
  assert.ok(!logs.some(item => item.event === 'client_message_unhandled'));
});

test('cancelling the session still rejects every pending exec', async () => {
  const { agent } = session();
  const a = agent.execute('fetchArgs', { url: 'https://a', toolCallId: 'a' }), b = agent.execute('readArgs', { path: 'C:/b', toolCallId: 'b' });
  await flush();
  agent.cancel(new Error('stop'));
  await assert.rejects(a, /stop/); await assert.rejects(b, /stop/);
  assert.equal(agent.pending.size, 0);
});

const workbench = path.join(process.env.CURSOR_APP_ROOT || 'E:/cursor/resources/app', 'out/vs/workbench/workbench.desktop.main.js');
const schemas = fs.existsSync(workbench) ? compile(fs.readFileSync(workbench, 'utf8')) : undefined;
test('the abort message and Cursor control messages match the installed schema', { skip: !schemas && 'Cursor build not found' }, () => {
  const Server = schemas.type('agent.v1.AgentServerMessage'), Client = schemas.type('agent.v1.AgentClientMessage');
  const round = (Type, value) => Type.fromBinary(Type.fromJson(value, { ignoreUnknownFields: false }).toBinary()).toJson();
  assert.deepEqual(round(Server, { execServerControlMessage: { abort: { id: 3 } } }), { execServerControlMessage: { abort: { id: 3 } } });
  for (const control of [{ heartbeat: { id: 3 } }, { streamClose: { id: 3 } }, { throw: { id: 3, error: 'e', errorCode: 'c' } }])
    assert.ok(round(Client, { execClientControlMessage: control }).execClientControlMessage);
});
