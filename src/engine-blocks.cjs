'use strict';
// Which search engines have blocked us, shared by every Cursor window and kept across restarts.
// A block is never worked around: the engine is simply not asked again until its cooldown ends.
// Repeated blocks lengthen the cooldown (30 min, 2 h, 12 h); a successful search resets it.
const fs = require('node:fs');
const path = require('node:path');

const COOLDOWNS_MS = [30 * 60 * 1000, 2 * 60 * 60 * 1000, 12 * 60 * 60 * 1000];
// Strikes older than this are forgotten, so a block weeks ago does not jump straight to 12 h.
const STRIKE_MEMORY_MS = 3 * 24 * 60 * 60 * 1000;

function cooldownFor(strikes) { return COOLDOWNS_MS[Math.min(Math.max(strikes, 1), COOLDOWNS_MS.length) - 1]; }

// file: JSON path, or undefined for an in-memory store (tests, or when storage is unavailable).
function createBlockStore(file, { now = () => Date.now() } = {}) {
  let memory = {};
  const read = () => {
    if (!file) return memory;
    try { const value = JSON.parse(fs.readFileSync(file, 'utf8')); return value && typeof value === 'object' ? value : {}; }
    catch { return {}; }
  };
  const write = state => {
    if (!file) { memory = state; return; }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(state));
      fs.renameSync(temp, file); // atomic replace, so another window never reads half a file
    } catch {} // a failed write only loses the shared state; this window still has the result
  };
  const entry = id => read()[id] || { until: 0, strikes: 0, lastBlock: 0 };
  return {
    // Remaining cooldown in ms (0 when the engine may be asked).
    remaining(id) { return Math.max(0, (entry(id).until || 0) - now()); },
    // Record a block; returns the cooldown applied. Re-reads first so windows do not overwrite each other.
    block(id, reason) {
      const state = read(), previous = state[id] || { strikes: 0, lastBlock: 0 };
      const strikes = now() - (previous.lastBlock || 0) > STRIKE_MEMORY_MS ? 1 : (previous.strikes || 0) + 1;
      const cooldown = cooldownFor(strikes);
      state[id] = { until: now() + cooldown, strikes, lastBlock: now(), reason: String(reason || '').slice(0, 60) };
      write(state);
      return cooldown;
    },
    // A good result clears the record so the next block starts again at 30 minutes.
    ok(id) {
      const state = read();
      if (!state[id]) return;
      delete state[id]; write(state);
    },
    paused() {
      const state = read();
      return Object.entries(state).filter(([, value]) => value.until > now())
        .map(([engine, value]) => ({ engine, minutes: Math.ceil((value.until - now()) / 60000), strikes: value.strikes, reason: value.reason || '' }));
    },
  };
}

module.exports = { createBlockStore, cooldownFor, COOLDOWNS_MS, STRIKE_MEMORY_MS };
