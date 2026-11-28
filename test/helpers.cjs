'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { crc32 } = require('../src/eventstream.cjs');
class Secrets {
  constructor() { this.values = new Map(); }
  async get(key) { return this.values.get(key); }
  async store(key, value) { this.values.set(key, value); }
  async delete(key) { this.values.delete(key); }
}
class Queue {
  constructor() { this.items = []; this.waiters = []; this.closed = false; }
  push(value) { if (this.waiters.length) this.waiters.shift()({ done: false, value }); else this.items.push(value); }
  close() { this.closed = true; for (const waiter of this.waiters.splice(0)) waiter({ done: true }); }
  next() { if (this.items.length) return Promise.resolve({ done: false, value: this.items.shift() }); if (this.closed) return Promise.resolve({ done: true }); return new Promise(resolve => this.waiters.push(resolve)); }
  return() { this.close(); return Promise.resolve({ done: true }); }
  [Symbol.asyncIterator]() { return this; }
}
function eventFrame(type, payload, messageType = 'event') {
  const entries = { ':event-type': type, ':message-type': messageType };
  const headers = Buffer.concat(Object.entries(entries).map(([key, value]) => {
    const name = Buffer.from(key), data = Buffer.from(value), size = Buffer.alloc(2); size.writeUInt16BE(data.length);
    return Buffer.concat([Buffer.from([name.length]), name, Buffer.from([7]), size, data]);
  }));
  const data = Buffer.from(JSON.stringify(payload)), prelude = Buffer.alloc(12);
  prelude.writeUInt32BE(headers.length + data.length + 16, 0); prelude.writeUInt32BE(headers.length, 4);
  prelude.writeUInt32BE(crc32(prelude.subarray(0, 8)), 8);
  const frame = Buffer.concat([prelude, headers, data]), checksum = Buffer.alloc(4); checksum.writeUInt32BE(crc32(frame));
  return Buffer.concat([frame, checksum]);
}
async function temporary() { return fs.mkdtemp(path.join(os.tmpdir(), 'kiro-bridge-test-')); }
function fakeAccount() { return { email: 'example@example.invalid', provider: 'Github', accessToken: 'aoa-unit-test-only', refreshToken: 'aor-unit-test-only', profileArn: 'arn:aws:codewhisperer:us-east-1:000000000000:profile/TEST' }; }
module.exports = { Secrets, Queue, eventFrame, temporary, fakeAccount };
