'use strict';
const vscode = require('vscode');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {createHash} = require('node:crypto');
const versionPattern = /^v?(\d+)\.(\d+)\.(\d+)$/;
function newer(candidate, installed) {
  const a = candidate.match(versionPattern), b = installed.match(versionPattern);
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i++) { const diff = Number(a[i]) - Number(b[i]); if (diff) return diff > 0; }
  return false;
}
async function request(url, timeout = 20000) {
  const res = await fetch(url, {headers: {'User-Agent':'Rizet-Ngan-Release-Updater'}, signal: AbortSignal.timeout(timeout)});
  if (!res.ok) throw new Error('GitHub request failed: ' + res.status);
  return res;
}
function registerReleaseUpdates(context, options) {
  let running = false;
  const check = async (manual = false) => {
    if (running) return;
    running = true;
    let temporary;
    let confirmed = false;
    try {
      const base = 'https://github.com/' + options.repo + '/releases/';
      const release = await (await request('https://api.github.com/repos/' + options.repo + '/releases/latest')).json();
      const installed = String(context.extension.packageJSON.version);
      if (release.draft || release.prerelease || !newer(String(release.tag_name), installed)) {
        if (manual) await vscode.window.showInformationMessage('No newer stable release is available.');
        return;
      }
      const version = release.tag_name.replace(/^v/, '');
      const name = options.asset(version);
      const url = base + 'download/' + release.tag_name + '/' + name;
      const asset = release.assets?.find(a => a.name === name && a.browser_download_url === url);
      if (!asset) throw new Error('Matching VSIX is unavailable.');
      const key = 'releaseUpdateNotice';
      const last = context.globalState.get(key);
      if (!manual && last?.tag === release.tag_name && Date.now() - last.at < 86400000) return;
      await context.globalState.update(key, {tag: release.tag_name, at: Date.now()});
      const choice = await vscode.window.showInformationMessage(options.title + ': v' + version + ' is available (installed ' + installed + ').', 'Update', 'Release notes', 'Later');
      if (choice === 'Release notes') { await vscode.env.openExternal(vscode.Uri.parse(base + 'tag/' + release.tag_name)); return; }
      if (choice !== 'Update') return;
      confirmed = true;
      if (!(await options.ready())) {
        await vscode.window.showWarningMessage('Restore the existing native integration and restart Cursor before installing the new extension. Run Check for Updates again afterward.');
        return;
      }
      const commands = await vscode.commands.getCommands(true);
      if (!commands.includes('workbench.extensions.installExtension')) {
        await vscode.env.openExternal(vscode.Uri.parse(base + 'tag/' + release.tag_name)); return;
      }
      temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-update-'));
      const target = path.join(temporary, name);
      await vscode.window.withProgress({location: vscode.ProgressLocation.Notification, title: 'Downloading and verifying ' + options.title}, async () => {
        const manifest = release.assets?.find(a => a.name === 'SHA256SUMS.txt' && a.browser_download_url === base + 'download/' + release.tag_name + '/SHA256SUMS.txt');
        let expected = typeof asset.digest === 'string' && /^sha256:[a-f0-9]{64}$/i.test(asset.digest) ? asset.digest.slice(7).toLowerCase() : '';
        if (manifest) {
          const entries = (await (await request(manifest.browser_download_url)).text()).split(/\r?\n/).map(line => /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line)).filter(m => m && m[2] === name);
          if (entries.length !== 1) throw new Error('Checksum manifest missing or ambiguous.');
          const checksum = entries[0][1].toLowerCase();
          if (expected && expected !== checksum) throw new Error('Release checksum conflict.');
          expected = checksum;
        }
        if (!expected) throw new Error('No trusted release checksum.');
        const bytes = Buffer.from(await (await request(url, 120000)).arrayBuffer());
        if (createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error('VSIX checksum mismatch.');
        await fs.writeFile(target, bytes);
        if (!(await options.ready())) throw new Error('Native integration state changed; update stopped.');
        await vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(target));
      });
      const reload = await vscode.window.showInformationMessage('Update installed. Reload Cursor and enable native integration only after checking compatibility.', 'Reload Cursor');
      if (reload) await vscode.commands.executeCommand('workbench.action.reloadWindow');
    } catch (e) { if (manual || confirmed) void vscode.window.showErrorMessage('Update failed: ' + (e instanceof Error ? e.message : String(e))); }
    finally { if (temporary) await fs.rm(temporary, {recursive:true, force:true}).catch(() => {}); running = false; }
  };
  const initial = setTimeout(() => void check(), 10000);
  const interval = setInterval(() => void check(), 21600000);
  context.subscriptions.push(vscode.commands.registerCommand(options.command, () => check(true)), {dispose: () => {clearTimeout(initial); clearInterval(interval);}});
}

module.exports = {registerReleaseUpdates};
