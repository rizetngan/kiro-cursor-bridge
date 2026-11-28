'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { Compatibility } = require('../src/compat.cjs');

(async () => {
  const app = process.argv[2] || process.env.CURSOR_APP_ROOT ||
    (process.platform === 'win32' ? 'E:/cursor/resources/app' : '/Applications/Cursor.app/Contents/Resources/app');
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'kiro-compat-check-'));
  try {
    const compat = new Compatibility(app, folder, path.join(__dirname, '../src/renderer.js'));
    const status = await compat.status();
    // Read-only anchor counts work on both original and already-patched bundles.
    const anchors = await compat.anchors();
    const report = {
      cursorVersion: status.version,
      liveInstallationModified: false,
      anchors: anchors.map(bundle => ({
        file: bundle.file,
        adapter: bundle.adapter,
        ok: bundle.ok,
        counts: Object.fromEntries(bundle.anchors.map(anchor => [
          anchor.id,
          anchor.seamCount ? String(anchor.seamCount) + ' seams' : anchor.patched ? String(anchor.count) + '+' + String(anchor.patched) : anchor.count,
        ])),
      })),
    };

    // Report the exact missing/ambiguous anchors before planning any patch.
    // A failed preflight must remain read-only and must never be mistaken for a partial install.
    if (anchors.some(bundle => !bundle.ok)) {
      console.log(JSON.stringify(report, null, 2));
      process.exitCode = 1;
      return;
    }

    if (anchors.some(bundle => bundle.adapter)) {
      report.patchedModuleSyntax = 'skipped (installation already adapted)';
    } else {
      const plan = await compat.plan({ url: 'http://127.0.0.1:28742', token: 'static-check-only' });
      for (const target of plan.targets) {
        const filename = path.join(folder, target.file.replace(/\.js$/, '.patched.mjs'));
        await fs.writeFile(filename, target.patched);
        const checked = spawnSync(process.execPath, ['--check', filename], { encoding: 'utf8' });
        if (checked.status !== 0) throw new Error(target.file + ': ' + checked.stderr);
      }
      report.patchedModuleSyntax = 'passed';
      report.filesInInstallPlan = plan.files;
    }
    console.log(JSON.stringify(report, null, 2));
  } finally {
    const resolved = path.resolve(folder), temporary = path.resolve(os.tmpdir());
    if (resolved.startsWith(temporary + path.sep)) await fs.rm(resolved, { recursive: true, force: true });
  }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
