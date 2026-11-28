'use strict';
// One log file shared by every Cursor window. The relay runs in whichever window owns the port,
// so per-window output channels miss tool events from other windows; this file does not.
// Each line is JSON: { ts, win, pid, event, details }. Credentials never reach it because
// callers pass the same already-safe details they write to the output channel.
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const MAX_BYTES = 2 * 1024 * 1024;

class SharedLog {
  constructor(folder, { maxBytes = MAX_BYTES } = {}) {
    this.file = path.join(folder, 'kiro-bridge.log');
    this.rotated = this.file + '.1';
    this.maxBytes = maxBytes;
    this.window = randomBytes(3).toString('hex');
    this.failed = false;
    try { fs.mkdirSync(folder, { recursive: true }); } catch {}
  }
  write(event, details = {}) {
    if (this.failed) return;
    const line = JSON.stringify({ ts: new Date().toISOString(), win: this.window, pid: process.pid, event, details }) + '\n';
    try {
      let size = 0; try { size = fs.statSync(this.file).size; } catch {}
      if (size + line.length > this.maxBytes) { try { fs.renameSync(this.file, this.rotated); } catch {} }
      // Appends of a single short line are atomic enough across processes for a diagnostic log.
      fs.appendFileSync(this.file, line, 'utf8');
    } catch { this.failed = true; }
  }
  // Last `count` lines across the rotated and current file, oldest first.
  tail(count = 400) {
    const lines = [];
    for (const file of [this.rotated, this.file]) {
      try { lines.push(...fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)); } catch {}
    }
    return lines.slice(-count).map(line => {
      try { const item = JSON.parse(line); return `${item.ts} [${item.win}] ${item.event} ${JSON.stringify(item.details)}`; }
      catch { return line; }
    });
  }
}

module.exports = { SharedLog, MAX_BYTES };
