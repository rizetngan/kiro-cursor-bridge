'use strict';
// 0.3.2: the elevated writer reads its manifest from a hash-pinned file instead of the command line.
// These tests run the real PowerShell writer without elevation against temporary files.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { writerRequest, prepareRequest, relativeManifest } = require('../src/permissions.cjs');
const { digest } = require('../src/accounts.cjs');
const { temporary } = require('./helpers.cjs');

const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const windows = process.platform === 'win32';

async function fixture(t) {
  const root = await temporary(); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const appRoot = path.join(root, 'app'), storage = path.join(root, 'state');
  const transaction = path.join(storage, 'transactions', 'f'.repeat(32));
  await fs.mkdir(path.join(appRoot, 'out', 'vs', 'workbench'), { recursive: true });
  await fs.mkdir(transaction, { recursive: true });
  const target = path.join(appRoot, 'out', 'vs', 'workbench', 'workbench.desktop.main.js');
  const before = Buffer.from('original'), after = Buffer.from('patched');
  await fs.writeFile(target, before);
  const beforePath = path.join(storage, 'original.js'), afterPath = path.join(transaction, 'next.js');
  await fs.writeFile(beforePath, before); await fs.writeFile(afterPath, after);
  const files = [{ target, beforePath, beforeHash: digest(before), afterPath, afterHash: digest(after) }];
  const manifest = relativeManifest({ appRoot, storagePath: storage, transactionPath: transaction, files, operation: 'install' });
  const template = await fs.readFile(path.join(__dirname, '..', 'src', 'privileged-write.ps1'), 'utf8');
  return { target, transaction, storage, manifest, template, after };
}
const run = encoded => spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { encoding: 'utf8', windowsHide: true });

test('prepareRequest writes the manifest into the transaction folder with a matching digest', async t => {
  const { transaction, manifest } = await fixture(t);
  const request = await prepareRequest(manifest, transaction);
  assert.equal(path.dirname(request.path), path.resolve(transaction));
  const bytes = await fs.readFile(request.path);
  assert.equal(digest(bytes), request.hash);
  assert.deepEqual(JSON.parse(bytes.toString('utf8')), manifest);
});

test('the writer applies a hash-pinned request file', { skip: !windows }, async t => {
  const { target, transaction, storage, manifest, template, after } = await fixture(t);
  const request = await prepareRequest(manifest, transaction);
  const result = run(writerRequest(template, request));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(await fs.readFile(target), after);
  const report = JSON.parse(await fs.readFile(path.join(storage, manifest.resultPath), 'utf8'));
  assert.equal(report.state, 'complete');
});

test('the writer refuses a request file that was changed after its digest was pinned', { skip: !windows }, async t => {
  const { target, transaction, manifest, template } = await fixture(t);
  const request = await prepareRequest(manifest, transaction);
  await fs.writeFile(request.path, JSON.stringify({ ...manifest, operation: 'restore' }));
  const result = run(writerRequest(template, request));
  assert.notEqual(result.status, 0);
  assert.equal((await fs.readFile(target)).toString(), 'original', 'no file is written');
});
