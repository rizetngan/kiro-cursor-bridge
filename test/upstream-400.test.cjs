'use strict';
// 0.3.2: HTTP 400 from Kiro must surface the upstream reason, and image turns must retry without images.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { AccountVault } = require('../src/accounts.cjs');
const { KiroClient, errorReason, withoutImages } = require('../src/kiro.cjs');
const { Secrets, eventFrame, fakeAccount } = require('./helpers.cjs');

const reply = (status, chunks) => { const response = Readable.from(chunks); response.statusCode = status; return response; };
const image = { format: 'png', bytes: Buffer.from('png').toString('base64') };

async function client(handler) {
  const vault = new AccountVault(new Secrets()); await vault.import(JSON.stringify(fakeAccount()));
  const logs = [];
  return { logs, kiro: new KiroClient(vault, { request: handler, onLog: (event, details) => logs.push({ event, details }) }) };
}

test('errorReason extracts message and reason from a Kiro JSON error body', async () => {
  const body = JSON.stringify({ message: 'Improperly formed request.', reason: 'INVALID_INPUT' });
  assert.equal(await errorReason(reply(400, [Buffer.from(body)])), 'Improperly formed request. [INVALID_INPUT]');
  assert.equal(await errorReason(reply(400, [Buffer.from('plain  text\nbody')])), 'plain text body');
  assert.equal(await errorReason(reply(400, [])), '');
});

test('withoutImages replaces attachments with a note and keeps other fields', () => {
  const out = withoutImages([{ role: 'user', content: 'look', images: [image] }, { role: 'assistant', content: 'ok' }]);
  assert.equal(out[0].images, undefined);
  assert.match(out[0].content, /^look\n\n\[1 attached image\(s\) were rejected/);
  assert.deepEqual(out[1], { role: 'assistant', content: 'ok' });
});

test('a 400 without images is reported with the upstream reason and is not retried', async () => {
  let calls = 0;
  const { kiro, logs } = await client(async () => { calls++; return reply(400, [Buffer.from(JSON.stringify({ message: 'Input is too long.' }))]); });
  await assert.rejects(async () => { for await (const _ of kiro.generate([{ role: 'user', content: 'hi' }], { modelId: 'm' })); },
    error => error.status === 400 && /HTTP 400）：Input is too long\.。$/.test(error.message));
  assert.equal(calls, 1);
  assert.equal(logs[0].event, 'upstream_rejected');
  assert.equal(logs[0].details.reason, 'Input is too long.');
});

test('a 400 on an image turn retries once without images and succeeds', async () => {
  const bodies = [];
  const { kiro, logs } = await client(async (_url, options) => {
    bodies.push(options.body);
    if (options.body.conversationState.currentMessage.userInputMessage.images) return reply(400, [Buffer.from('{"message":"Invalid image"}')]);
    return reply(200, [eventFrame('assistantResponseEvent', { content: 'text-only answer' })]);
  });
  let text = '';
  for await (const event of kiro.generate([{ role: 'user', content: 'what is this?', images: [image] }], { modelId: 'm' })) if (event.type === 'text') text += event.text;
  assert.equal(text, 'text-only answer');
  assert.equal(bodies.length, 2);
  assert.match(bodies[1].conversationState.currentMessage.userInputMessage.content, /rejected by the model service/);
  assert.deepEqual(logs.map(item => item.event), ['upstream_rejected', 'retry_without_images']);
});

test('if the image-free retry also gets a 400, the error is surfaced instead of looping', async () => {
  let calls = 0;
  const { kiro } = await client(async () => { calls++; return reply(400, [Buffer.from('{"message":"bad"}')]); });
  await assert.rejects(async () => { for await (const _ of kiro.generate([{ role: 'user', content: 'x', images: [image] }], { modelId: 'm' })); }, /HTTP 400）：bad/);
  assert.equal(calls, 2);
});
