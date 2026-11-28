'use strict';
// Full text of long fetched pages, kept so the model can page through it with read_file.
// Files live in the extension's storage folder (never served over HTTP) and are pruned by age and count.
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const MAX_AGE_MS = 24 * 60 * 60 * 1000, MAX_FILES = 50;

function createPageCache(folder, { maxAgeMs = MAX_AGE_MS, maxFiles = MAX_FILES, now = () => Date.now() } = {}) {
  async function prune() {
    let names; try { names = (await fs.readdir(folder)).filter(name => /^page-[a-f0-9]{16}\.md$/.test(name)); } catch { return; }
    const entries = [];
    for (const name of names) {
      try { entries.push({ file: path.join(folder, name), mtime: (await fs.stat(path.join(folder, name))).mtimeMs }); } catch {}
    }
    entries.sort((a, b) => b.mtime - a.mtime);
    for (const [index, entry] of entries.entries()) {
      if (index >= maxFiles || now() - entry.mtime > maxAgeMs) await fs.unlink(entry.file).catch(() => {});
    }
  }
  async function save(page) {
    await fs.mkdir(folder, { recursive: true });
    const file = path.join(folder, `page-${randomBytes(8).toString('hex')}.md`);
    const header = `<!-- Fetched ${new Date(now()).toISOString()} from ${page.url} (HTTP ${page.statusCode}) -->\n\n`;
    const content = header + page.content;
    await fs.writeFile(file, content, 'utf8');
    void prune();
    return { path: file, bytes: Buffer.byteLength(content, 'utf8'), lines: content.split('\n').length };
  }
  return { save, prune, folder };
}

module.exports = { createPageCache, MAX_AGE_MS, MAX_FILES };
