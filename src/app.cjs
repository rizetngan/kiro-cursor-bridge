'use strict';
const vscode = require('vscode');
const {registerReleaseUpdates} = require('./release-update.cjs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { AccountVault, EncryptedHistory } = require('./accounts.cjs');
const { KiroClient } = require('./kiro.cjs');
const { decorateModels } = require('./model-catalog.cjs');
const { Compatibility } = require('./compat.cjs');
const { BridgeServer, safeError } = require('./server.cjs');
const { PanelController } = require('./panel.cjs');
const management = require('./management.cjs');
const diagnostics = require('./diagnostics.cjs');
const rules = require('./rules.cjs');
const { createSearch } = require('./websearch.cjs');
const { SharedLog } = require('./shared-log.cjs');
const { createFetcher } = require('./webfetch.cjs');
const { createPageCache } = require('./page-cache.cjs');
const { createBlockStore } = require('./engine-blocks.cjs');
const BRAVE_KEY = 'kiroBridge.braveSearchKey.v1';
let currentServer;

async function activate(context) {
  const output = vscode.window.createOutputChannel('Kiro Bridge');
  context.subscriptions.push(output);
  // Every window appends to one shared file, so tool events are visible no matter which window runs the relay.
  const sharedLog = new SharedLog(context.globalStorageUri.fsPath);
  const log = (event, details = {}) => {
    output.appendLine(new Date().toISOString() + ' ' + event + ' ' + JSON.stringify(details));
    sharedLog.write(event, details);
  };
  log('window_started', { window: sharedLog.window, version: context.extension.packageJSON.version });
  const vault = new AccountVault(context.secrets);
  const history = await EncryptedHistory.create(path.join(context.globalStorageUri.fsPath, 'history'), context.secrets);
  const provider = new KiroClient(vault, { onLog: log, settings: () => {
    const settings = vscode.workspace.getConfiguration('kiroBridge');
    return { region: settings.get('region', 'us-east-1'), proxy: settings.get('proxy', '') || vscode.workspace.getConfiguration('http').get('proxy', '') };
  } });
  let token = await context.secrets.get('kiroBridge.localToken.v1');
  if (!token) { token = randomBytes(32).toString('hex'); await context.secrets.store('kiroBridge.localToken.v1', token); }
  const port = vscode.workspace.getConfiguration('kiroBridge').get('port', 28742);
  let connectionOperation = '', needsRestore = false;
  const compat = new Compatibility(vscode.env.appRoot, context.globalStorageUri.fsPath, context.asAbsolutePath('src/renderer.js'), {
    allowElevation: true, onProgress: value => { connectionOperation = value; refresh(); }, onEvent: log,
  });
  const getCatalog = async () => {
    let account; try { account = await vault.active(); } catch { return []; }
    return decorateModels(context.globalState.get('catalogs', {})[account.id]?.models || []);
  };
  let braveKey = await context.secrets.get(BRAVE_KEY) || '';
  // Shared by every window through globalStorage, and kept across restarts.
  const blocks = createBlockStore(path.join(context.globalStorageUri.fsPath, 'engine-blocks.json'));
  const search = createSearch({ blocks, onEngines: details => log('web_search_engines', details), config: () => {
    const settings = vscode.workspace.getConfiguration('kiroBridge');
    return { provider: settings.get('webSearch.provider', 'engines'), engines: settings.get('webSearch.engines', []), searxngUrl: settings.get('webSearch.searxngUrl', ''), braveKey,
      proxy: settings.get('proxy', '') || vscode.workspace.getConfiguration('http').get('proxy', '') };
  } });
  const fetcher = createFetcher({ cache: createPageCache(path.join(context.globalStorageUri.fsPath, 'web-cache')), proxy: () => vscode.workspace.getConfiguration('kiroBridge').get('proxy', '') || vscode.workspace.getConfiguration('http').get('proxy', '') });
  const server = new BridgeServer({ port, token, vault, provider, history, getCatalog,
    enabled: context.globalState.get('enabled', false), onLog: log, search, fetcher, approvals: () => {
      const required = vscode.workspace.getConfiguration('kiroBridge').get('web.requireApproval', false);
      return { webSearch: required, webFetch: required };
    },
    anthropicDialect: vscode.workspace.getConfiguration('kiroBridge').get('gateway.anthropicDialect', false) });
  currentServer = server;
  let serverError, panel, cursorVersion = '', upgradeRequired = false;
  try { await server.start(); } catch (error) { serverError = safeError(error); log('startup_failed', { error: serverError }); }
  try { cursorVersion = JSON.parse(await fs.readFile(path.join(vscode.env.appRoot, 'package.json'), 'utf8')).version; } catch {}
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 40);
  status.command = 'kiroBridge.open'; context.subscriptions.push(status);
  const refresh = () => {
    status.text = server.enabled ? '$(plug) Kiro Bridge' : '$(debug-disconnect) Kiro Bridge';
    status.tooltip = serverError || (server.enabled ? '原生中转已启用 · 点击管理' : '点击打开 Kiro Bridge 控制面板'); status.show();
    void panel?.refresh();
  };
  const cancellable = async (title, task, notification = false) => {
    if (!notification) return task(new AbortController().signal);
    return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, async (_, cancellation) => {
      const controller = new AbortController(), listener = cancellation.onCancellationRequested(() => controller.abort());
      try { return await task(controller.signal); } finally { listener.dispose(); }
    });
  };
  const assertAccount = async id => {
    if (typeof id !== 'string' || !(await vault.list()).some(account => account.id === id)) throw new Error('账号不存在，请刷新面板后重试。');
  };
  const readFile = async () => {
    const files = await vscode.window.showOpenDialog({ canSelectMany: false, filters: { JSON: ['json'] }, title: '选择 Kiro 账号 JSON 文件' });
    if (!files?.[0]) return { cancelled: true };
    const stat = await vscode.workspace.fs.stat(files[0]); if (stat.size > 2 * 1024 * 1024) throw new Error('账号文件超过 2 MB。');
    return { text: Buffer.from(await vscode.workspace.fs.readFile(files[0])).toString('utf8').replace(/^\uFEFF/, '') };
  };
  const importAccounts = payload => management.importAccounts(payload, { vault, store: context.globalState, log, refresh });
  const refreshModels = async (notification = false) => {
    const account = await vault.active();
    const models = await cancellable('正在读取 Kiro 模型列表', signal => provider.listModels(signal), notification);
    const catalogs = context.globalState.get('catalogs', {});
    catalogs[account.id] = { models: decorateModels(models), schemaVersion: 2, source: 'kiro', updatedAt: new Date().toISOString() };
    await context.globalState.update('catalogs', catalogs); refresh(); return { count: models.length };
  };
  const addModel = async payload => {
    const account = await vault.active(), id = String(payload.id || '').trim();
    if (!/^[\w.:-]{1,180}$/.test(id)) throw new Error('请填写有效的模型 ID，仅接受字母、数字、点、下划线、冒号和短横线。');
    const catalogs = context.globalState.get('catalogs', {}), entry = catalogs[account.id] || { models: [] };
    if (!entry.models.some(model => model.id === id)) entry.models.push({ id, name: id, contextWindow: 200000 });
    catalogs[account.id] = { ...entry, models: decorateModels(entry.models), schemaVersion: 2, source: 'manual', updatedAt: new Date().toISOString() };
    await context.globalState.update('catalogs', catalogs); refresh(); return { id };
  };
  const testAccount = async (payload, notification = false) => {
    const account = await vault.active(), models = await getCatalog();
    if (!models.some(model => model.id === payload.modelId)) throw new Error('请先读取模型列表，再选择账号支持的模型。');
    let text = '';
    try {
      await cancellable('正在测试 Kiro 模型', async signal => {
        for await (const event of provider.generate([{ role: 'user', content: 'Reply with OK.' }], { modelId: payload.modelId, accountId: account.id, signal })) if (event.type === 'text') text += event.text;
      }, notification);
      if (!text) throw new Error('没有收到模型文字响应。');
      const checks = context.globalState.get('accountChecks', {}); checks[account.id] = { ok: true, at: new Date().toISOString(), modelId: payload.modelId };
      await context.globalState.update('accountChecks', checks); log('account_test_passed', { model: payload.modelId }); refresh();
      return { modelId: payload.modelId };
    } catch (error) {
      const checks = context.globalState.get('accountChecks', {}); checks[account.id] = { ok: false, at: new Date().toISOString(), error: safeError(error) };
      await context.globalState.update('accountChecks', checks); refresh(); throw error;
    }
  };
  const enable = async () => {
    if (!/cursor/i.test(vscode.env.appName)) throw new Error('原生模型接入仅适用于 Cursor，请在 Cursor 中安装此扩展。');
    const activeAccount = await vault.active();
    const savedCatalog = context.globalState.get('catalogs', {})[activeAccount.id];
    if (!savedCatalog?.models?.length || savedCatalog.schemaVersion !== 2) await refreshModels();
    if (serverError) { await server.start(); serverError = undefined; }
    const state = await compat.status();
    needsRestore = state.repairRequired;
    upgradeRequired = Boolean(state.upgradeRequired);
    if (needsRestore) { refresh(); throw new Error('检测到未完成的接入适配。请先点击“恢复接入”，再重新启用。'); }
    if (state.upgradeRequired) {
      const choice = await vscode.window.showWarningMessage(
        `检测到旧版 Kiro Bridge 适配（v${state.runtimeVersion}）。将先恢复 Cursor 原始文件，再安装新版模型目录、Thinking 深度和 Agentic 适配。原始备份会保留。`,
        { modal: true }, '备份并升级');
      if (choice !== '备份并升级') return { cancelled: true };
      try {
        await compat.restore();
        const restored = await compat.status();
        if (restored.hasAdapter || restored.repairRequired) throw new Error('旧版适配未能安全恢复，已停止升级。');
      } catch (error) { needsRestore = true; refresh(); throw error; }
    }
    const currentState = await compat.status();
    if (!currentState.patched) {
      const plan = await compat.plan({
        url: `http://127.0.0.1:${port}`, token,
        anthropicDialect: vscode.workspace.getConfiguration('kiroBridge').get('gateway.anthropicDialect', false),
        nativeLoop: vscode.workspace.getConfiguration('kiroBridge').get('nativeLoop', true),
      });
      if (!state.upgradeRequired) {
        const message = `将为 Cursor ${state.version} 安装可恢复的原生模型适配。涉及文件：\n${plan.files.join('\n')}\n\n原文件会先备份。安装目录受保护时，Windows 会为本次文件写入请求系统授权；不会放开目录权限。Cursor 更新后需要重新适配。`;
        const choice = await vscode.window.showWarningMessage(message, { modal: true }, '备份并启用');
        if (choice !== '备份并启用') return { cancelled: true };
      }
      try { await compat.install(plan); }
      catch (error) {
        needsRestore = Boolean(error.restoreRequired);
        try { needsRestore ||= (await compat.status()).repairRequired; } catch {}
        refresh(); throw error;
      }
    }
    await server.setEnabled(true); await context.globalState.update('enabled', true); needsRestore = false; upgradeRequired = false; refresh();
    log('native_enabled', { cursorVersion: state.version }); return { enabled: true, reloadRequired: true };
  };
  const disable = async () => {
    await server.setEnabled(false); await context.globalState.update('enabled', false); refresh();
    let restored;
    try {
      restored = await compat.restore();
      if ((await compat.status()).hasAdapter) throw new Error('接入代码仍未移除，恢复尚未完成。请查看日志。');
      needsRestore = false; upgradeRequired = false;
    }
    catch (error) { needsRestore = true; refresh(); throw error; }
    refresh(); log('native_disabled', { restored }); return { enabled: false, reloadRequired: restored };
  };
  const removeAccount = async payload => {
    await assertAccount(payload.id); const account = (await vault.list()).find(account => account.id === payload.id);
    const choice = await vscode.window.showWarningMessage(`删除 ${AccountVault.label(account)} 的凭据与本扩展保存的会话缓存？`, { modal: true }, '删除');
    if (choice !== '删除') return { cancelled: true };
    await vault.remove(account.id); await history.removeAccount(account.id);
    for (const key of ['catalogs', 'accountChecks']) { const values = context.globalState.get(key, {}); delete values[account.id]; await context.globalState.update(key, values); }
    if (!(await vault.list()).length) { await server.setEnabled(false); await context.globalState.update('enabled', false); }
    refresh(); return { removed: true };
  };
  const settingsNow = () => {
    const settings = vscode.workspace.getConfiguration('kiroBridge');
    return { port, region: settings.get('region', 'us-east-1'), proxy: settings.get('proxy', '') || vscode.workspace.getConfiguration('http').get('proxy', '') };
  };
  const workspaceRoot = () => vscode.workspace.workspaceFolders?.[0]?.uri.scheme === 'file' ? vscode.workspace.workspaceFolders[0].uri.fsPath : '';
  let lastCheck;
  const runDiagnostics = async (payload = {}) => {
    lastCheck = await diagnostics.runChecks({ appName: vscode.env.appName, appRoot: vscode.env.appRoot, storagePath: context.globalStorageUri.fsPath,
      cursorVersion, compat, server, serverError, port, token, vault, store: context.globalState, provider, settings: settingsNow(), search },
    { network: payload.network !== false, signal: AbortSignal.timeout(60000) });
    log('diagnostics_run', lastCheck.summary); return lastCheck;
  };
  const exportDiagnostics = async () => {
    const result = lastCheck || await runDiagnostics();
    const report = diagnostics.buildReport({ version: context.extension.packageJSON.version, cursorVersion,
      platform: process.platform + ' ' + process.arch, settings: settingsNow(), result, logs: sharedLog.tail(400) });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const target = await vscode.window.showSaveDialog({ title: '导出 Kiro Bridge 诊断（已去除凭据）',
      defaultUri: vscode.Uri.file(path.join(require('node:os').homedir(), `kiro-bridge-diagnostics-${stamp}.json`)), filters: { JSON: ['json'] } });
    if (!target) return { cancelled: true };
    await vscode.workspace.fs.writeFile(target, Buffer.from(JSON.stringify(report, null, 2), 'utf8'));
    log('diagnostics_exported', { checks: report.checks.length, logs: report.logs.length }); return { path: target.fsPath };
  };
  const injectModels = async () => {
    if (!server.enabled) throw new Error('请先启用原生接入，再手动注入模型。');
    const state = await compat.status();
    if (!state.patched) throw new Error('原生适配未安装或需要升级，请先点击“启用接入”。');
    if (!(await getCatalog()).length) await refreshModels();
    const revision = await server.bumpCatalog();
    log('catalog_injected', { revision, models: (await getCatalog()).length });
    return { revision, models: (await getCatalog()).length };
  };
  const listRules = async () => ({ root: workspaceRoot(), packs: await rules.list(workspaceRoot()) });
  const installRule = async payload => { const result = await rules.install(workspaceRoot(), String(payload.id || '')); log('rule_installed', { id: result.id }); return result; };
  const removeRule = async payload => { const result = await rules.remove(workspaceRoot(), String(payload.id || '')); log('rule_removed', { id: result.id, removed: result.removed }); return result; };
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => refresh()));
  const snapshot = () => management.snapshot({ vault, store: context.globalState,
    version: context.extension.packageJSON.version, cursorVersion, enabled: server.enabled, serverError, connectionOperation, needsRestore, upgradeRequired });
  panel = new PanelController(vscode, context, {
    importAccounts, pickFile: readFile,
    selectAccount: async payload => { await assertAccount(payload.id); await vault.select(payload.id); refresh(); return { selected: true }; },
    refreshModels: () => refreshModels(), addModel, testAccount, enable, disable, removeAccount,
    logs: async () => output.show(), reload: async () => vscode.commands.executeCommand('workbench.action.reloadWindow'),
    runDiagnostics, exportDiagnostics, injectModels, listRules, installRule, removeRule,
  }, snapshot);
  context.subscriptions.push(panel, vscode.window.registerWebviewViewProvider('kiroBridge.control', panel, { webviewOptions: { retainContextWhenHidden: true } }));
  const run = (name, callback) => context.subscriptions.push(vscode.commands.registerCommand('kiroBridge.' + name, async () => {
    try { return await callback(); }
    catch (error) { const message = safeError(error); log(name + '_failed', { error: message }); await vscode.window.showErrorMessage('Kiro Bridge：' + message); }
    finally { refresh(); }
  }));
  const selectAccount = async prompt => {
    const accounts = await vault.list(); if (!accounts.length) throw new Error('请先导入 Kiro 账号 JSON。');
    const active = await vault.active();
    return (await vscode.window.showQuickPick(accounts.map(account => ({ label: AccountVault.label(account), description: account.provider + (active.id === account.id ? ' · 当前账号' : ''), account })), { title: prompt }))?.account;
  };
  run('open', async () => panel.open());
  run('import', async () => panel.open({ importAccounts: true }));
  run('select', async () => { const account = await selectAccount('切换 Kiro 账号'); if (account) { await vault.select(account.id); panel.open(); } });
  run('models', async () => { await refreshModels(true); panel.open(); });
  run('addModel', async () => {
    const id = await vscode.window.showInputBox({ title: '添加 Kiro 模型 ID', prompt: '填写账号支持的上游模型 ID，不需要 kiro-bridge/ 前缀。' });
    if (id) { await addModel({ id }); panel.open(); }
  });
  run('test', async () => {
    const models = await getCatalog(); if (!models.length) throw new Error('请先读取模型列表或添加有效模型 ID。');
    const choice = await vscode.window.showQuickPick(models.map(model => ({ label: model.name, description: model.id, model })), { title: '选择模型测试连接', placeHolder: '会发送一句短回复测试，并消耗少量 Kiro 额度' });
    if (choice) { await testAccount({ modelId: choice.model.id }, true); await vscode.window.showInformationMessage('Kiro 连接正常，已收到模型回复。'); }
  });
  run('enable', async () => { const result = await enable(); if (!result.cancelled) { panel.open(); await vscode.window.showInformationMessage('原生接入已启用，重新加载窗口后生效。', '重新加载窗口').then(choice => choice && vscode.commands.executeCommand('workbench.action.reloadWindow')); } });
  run('disable', async () => { const result = await disable(); panel.open(); if (result.reloadRequired) await vscode.window.showInformationMessage('已恢复原始 Cursor 文件。', '重新加载窗口').then(choice => choice && vscode.commands.executeCommand('workbench.action.reloadWindow')); });
  run('remove', async () => { const account = await selectAccount('选择要删除的账号'); if (account) await removeAccount({ id: account.id }); });
  run('logs', async () => output.show());
  run('diagnose', async () => { panel.open({ tab: 'tools' }); });
  run('exportDiagnostics', async () => {
    const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: '正在运行 Kiro Bridge 环境自检' }, () => exportDiagnostics());
    if (result.path) await vscode.window.showInformationMessage('诊断已导出（不含凭据）：' + result.path);
  });
  run('injectModels', async () => {
    const result = await injectModels();
    await vscode.window.showInformationMessage(`已通知 Cursor 刷新模型选择器（${result.models} 个模型）。仍看不到时请重新加载窗口。`, '重新加载窗口').then(choice => choice && vscode.commands.executeCommand('workbench.action.reloadWindow'));
  });
  run('rules', async () => { panel.open({ tab: 'tools' }); });
  run('setBraveKey', async () => {
    const value = await vscode.window.showInputBox({ title: '设置 Brave 搜索 API Key', password: true, ignoreFocusOut: true,
      prompt: 'Key 保存在 Cursor 密钥存储中。留空并确认表示删除。查询词会发送给 Brave Search。' });
    if (value === undefined) return;
    if (value.trim()) { braveKey = value.trim(); await context.secrets.store(BRAVE_KEY, braveKey); }
    else { braveKey = ''; await context.secrets.delete(BRAVE_KEY); }
    log('web_search_key_updated', { set: Boolean(braveKey) });
    await vscode.window.showInformationMessage(braveKey ? '已保存 Brave 搜索 API Key。把设置 kiroBridge.webSearch.provider 改为 brave 即可启用。' : '已删除 Brave 搜索 API Key。');
  });
  run('openSharedLog', async () => {
    await vscode.window.showTextDocument(vscode.Uri.file(sharedLog.file), { preview: true });
  });
  context.subscriptions.push(context.secrets.onDidChange(() => refresh())); refresh();
  try {
    const state = await compat.status(); upgradeRequired = Boolean(state.upgradeRequired);
    needsRestore = state.repairRequired || (!server.enabled && state.hasAdapter && !state.upgradeRequired); refresh();
    if (server.enabled && (!state.patched || state.upgradeRequired)) await vscode.window.showInformationMessage('检测到 Cursor 原生适配需要升级或重新安装，请打开 Kiro Bridge 并重新启用。', '打开面板').then(choice => choice && vscode.commands.executeCommand('kiroBridge.open'));
  } catch (error) { log('compat_status_failed', { error: safeError(error) }); }
  registerReleaseUpdates(context, {
    repo: 'rizetngan/kiro-cursor-bridge', title: 'Kiro Bridge', command: 'kiroBridge.checkForUpdates',
    asset: version => 'kiro-cursor-bridge-' + version + '.vsix',
    ready: async () => {
      const state = await compat.status();
      return !connectionOperation && !server.enabled && !state.hasAdapter && !state.repairRequired;
    }
  });
  const timer = setInterval(async () => {
    if (!server.external || !server.enabled) return;
    try { const response = await fetch(`http://127.0.0.1:${port}/health`, { headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(2000) }); if (!response.ok) throw new Error('unavailable'); }
    catch { server.external = false; try { await server.start(); } catch (error) { log('server_recovery_failed', { error: safeError(error) }); } }
  }, 15000);
  context.subscriptions.push({ dispose: () => { clearInterval(timer); void server.close(); } });
  return { protocol: 1 };
}
async function deactivate() { await currentServer?.close(); currentServer = undefined; }
module.exports = { activate, deactivate };
