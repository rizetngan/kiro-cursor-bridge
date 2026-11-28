'use strict';
// 0.3.8: engine blocks shared across windows and restarts, escalating cooldowns, straggler cutoff.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createBlockStore, cooldownFor, COOLDOWNS_MS, STRIKE_MEMORY_MS } = require('../src/engine-blocks.cjs');
const { createSerpSearch, ENGINES } = require('../src/serp.cjs');
const { temporary } = require('./helpers.cjs');

const MIN = 60 * 1000, HOUR = 60 * MIN;
const BING = '<li class="b_algo"><h2><a href="https://cursor.com/cn">Cursor</a></h2><div class="b_caption"><p>s</p></div></li>';
const SO360 = '<li class="res-list" data-result-type="normal"><h3><a href="https://www.so.com/link?m=x" data-mdurl="https://cursor-ide.com/">C</a></h3></li>';
const engineOf = url => Object.keys(ENGINES).find(id => url.startsWith(ENGINES[id].url('q').split('?')[0]));

test('cooldowns grow 30 min, 2 h, 12 h and stay at 12 h', () => {
  assert.deepEqual([1, 2, 3, 4, 9].map(cooldownFor), [30 * MIN, 2 * HOUR, 12 * HOUR, 12 * HOUR, 12 * HOUR]);
  assert.deepEqual(COOLDOWNS_MS, [30 * MIN, 2 * HOUR, 12 * HOUR]);
});

test('a block recorded by one window is seen by another window and after a restart', async t => {
  const folder = await temporary(); t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'engine-blocks.json');
  let clock = 1_000_000;
  const windowA = createBlockStore(file, { now: () => clock }), windowB = createBlockStore(file, { now: () => clock });
  assert.equal(windowA.block('duckduckgo', '被限流（HTTP 202）'), 30 * MIN);
  assert.equal(windowB.remaining('duckduckgo'), 30 * MIN);
  const restarted = createBlockStore(file, { now: () => clock });
  assert.deepEqual(restarted.paused(), [{ engine: 'duckduckgo', minutes: 30, strikes: 1, reason: '被限流（HTTP 202）' }]);
  // Two windows recording different engines do not overwrite each other.
  windowB.block('sogou', '要求人机验证');
  assert.deepEqual(windowA.paused().map(item => item.engine).sort(), ['duckduckgo', 'sogou']);
  assert.ok(!fs.readdirSync(folder).some(name => name.endsWith('.tmp')), 'temp file renamed away');
});

test('repeat blocks escalate, success resets, and old strikes are forgotten', () => {
  let clock = 0;
  const store = createBlockStore(undefined, { now: () => clock });
  assert.equal(store.block('sogou'), 30 * MIN);
  clock += 31 * MIN; assert.equal(store.remaining('sogou'), 0);
  assert.equal(store.block('sogou'), 2 * HOUR);
  clock += 2 * HOUR + MIN; assert.equal(store.block('sogou'), 12 * HOUR);
  store.ok('sogou'); assert.equal(store.remaining('sogou'), 0);
  assert.equal(store.block('sogou'), 30 * MIN, 'success resets the ladder');
  clock += STRIKE_MEMORY_MS + HOUR;
  assert.equal(store.block('sogou'), 30 * MIN, 'a strike from days ago does not count');
});

test('an unreadable or corrupt state file is treated as empty, not as an error', async t => {
  const folder = await temporary(); t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'engine-blocks.json');
  fs.writeFileSync(file, '{not json');
  const store = createBlockStore(file);
  assert.equal(store.remaining('bing'), 0); assert.deepEqual(store.paused(), []);
  store.block('bing', 'x');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).bing.strikes, 1);
});

test('the search skips engines another window paused, without contacting them', async () => {
  const store = createBlockStore(undefined);
  store.block('duckduckgo', '被限流（HTTP 202）'); store.block('sogou', '要求人机验证');
  const calls = [];
  const serp = createSerpSearch({ blocks: store, sleep: async () => {},
    fetchPage: async url => { const id = engineOf(url); calls.push(id); return { html: id === 'bing' ? BING : SO360, status: 200, url }; } });
  const outcome = await serp.search('q');
  assert.deepEqual(calls.sort(), ['bing', 'so360']);
  assert.deepEqual(outcome.failed.sort(), ['duckduckgo', 'sogou']);
  assert.deepEqual(serp.paused().map(item => item.engine).sort(), ['duckduckgo', 'sogou']);
});

test('a block found during search escalates in the shared store; a good answer clears it', async () => {
  let clock = 0;
  const store = createBlockStore(undefined, { now: () => clock });
  let ddg = { html: '<div class="anomaly-modal">', status: 202 };
  const serp = createSerpSearch({ blocks: store, now: () => clock, sleep: async () => {}, engines: () => ['bing', 'duckduckgo'],
    fetchPage: async url => engineOf(url) === 'bing' ? { html: BING, status: 200, url } : { ...ddg, url } });
  const first = await serp.search('a');
  assert.deepEqual(first.failed, ['duckduckgo']);
  assert.equal(store.remaining('duckduckgo'), 30 * MIN);
  clock += 31 * MIN; await serp.search('b');
  assert.equal(store.remaining('duckduckgo'), 2 * HOUR, 'second block in a row lasts longer');
  clock += 2 * HOUR + MIN;
  ddg = { html: '<div class="result results_links web-result "><a class="result__a" href="https://cursor.com/">Cursor</a></div>', status: 200 };
  await serp.search('c');
  assert.equal(store.paused().length, 0, 'recovered engine is cleared');
});

test('a slow engine is cut off once others answered, and is not counted as blocked', async () => {
  const store = createBlockStore(undefined);
  const serp = createSerpSearch({ blocks: store, engines: () => ['bing', 'duckduckgo'],
    fetchPage: (url, signal) => engineOf(url) === 'bing'
      ? Promise.resolve({ html: BING, status: 200, url })
      : new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })) });
  const started = Date.now();
  const outcome = await serp.search('slow');
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 4500 && elapsed < 7000, 'waited for the ~5 s deadline, not the 12 s engine timeout: ' + elapsed);
  assert.deepEqual(outcome.results.map(item => item.url), ['https://cursor.com/cn']);
  assert.deepEqual(outcome.failed, ['duckduckgo']);
  assert.equal(store.remaining('duckduckgo'), 0, 'slowness is not a block');
});

test('when no engine has answered yet there is no early cutoff', async () => {
  let resolveBing;
  const serp = createSerpSearch({ blocks: createBlockStore(undefined), engines: () => ['bing'],
    fetchPage: url => new Promise(resolve => { resolveBing = () => resolve({ html: BING, status: 200, url }); }) });
  const running = serp.search('only');
  await new Promise(resolve => setTimeout(resolve, 50));
  resolveBing();
  assert.equal((await running).results.length, 1);
});
