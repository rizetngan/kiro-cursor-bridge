'use strict';
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { safeError } = require('./server.cjs');

const ALLOWED_ACTIONS = new Set(['snapshot', 'importAccounts', 'pickFile', 'selectAccount', 'refreshModels', 'addModel', 'testAccount', 'enable', 'disable', 'removeAccount', 'logs', 'reload',
  'runDiagnostics', 'exportDiagnostics', 'injectModels', 'listRules', 'installRule', 'removeRule']);

class PanelController {
  constructor(vscode, context, actions, snapshot) {
    this.vscode = vscode; this.context = context; this.actions = actions; this.snapshot = snapshot;
    this.views = new Map(); this.editorPanel = undefined; this.pendingImport = false; this.pendingTab = undefined;
  }
  html(webview) {
    const nonce = randomBytes(18).toString('base64url');
    const asset = name => webview.asWebviewUri(this.vscode.Uri.file(path.join(this.context.extensionPath, 'assets', name))).toString();
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; img-src ${webview.cspSource} data:; script-src 'nonce-${nonce}'; font-src ${webview.cspSource};"><link rel="stylesheet" href="${asset('panel.css')}"><title>Kiro Bridge</title></head><body>
<div id="app" class="app" aria-busy="true">
  <header class="app-header"><div class="brand"><img src="${asset('bridge.svg')}" alt="" width="23" height="23"><span>Kiro Bridge</span></div><div class="header-tools"><button class="icon-button" id="refresh-panel" title="刷新面板" aria-label="刷新面板"></button><button class="icon-button" id="show-logs" title="运行日志" aria-label="查看运行日志"></button></div></header>
  <main>
    <section class="connection-bar" aria-label="原生接入"><div class="connection-state"><span class="status-dot" id="connection-dot"></span><div><strong>原生接入</strong><span id="connection-label" class="muted">读取状态中</span></div></div><button id="connection-toggle" class="button secondary compact" disabled>启用接入</button></section>
    <div id="notice" class="notice" role="status" aria-live="polite" hidden><span id="notice-icon" aria-hidden="true"></span><span id="notice-text"></span><button id="notice-action" class="text-button" hidden>重新加载</button><button id="notice-close" class="icon-button" aria-label="关闭提示" title="关闭提示"></button></div>
    <nav class="tabs" role="tablist" aria-label="管理分类"><button id="tab-accounts" class="tab selected" role="tab" aria-selected="true" aria-controls="accounts-page">账号<span id="account-count" class="count">0</span></button><button id="tab-models" class="tab" role="tab" aria-selected="false" aria-controls="models-page">模型<span id="model-count" class="count">0</span></button><button id="tab-tools" class="tab" role="tab" aria-selected="false" aria-controls="tools-page">工具<span id="tools-count" class="count" hidden>0</span></button></nav>
    <section id="accounts-page" class="page" role="tabpanel" aria-labelledby="tab-accounts"><div class="section-header"><h1>Kiro 账号</h1><button id="open-import" class="button primary"><span class="plus" aria-hidden="true">＋</span>导入账号</button></div><div id="accounts-list" class="accounts-list"><div class="skeleton"></div><div class="skeleton short"></div></div></section>
    <section id="models-page" class="page" role="tabpanel" aria-labelledby="tab-models" hidden><div class="section-header"><div><h1>可用模型</h1><div id="models-account" class="section-meta"></div></div><div class="button-group"><button id="open-add-model" class="button secondary compact">添加模型</button><button id="refresh-models" class="button primary compact">刷新模型</button></div></div><div id="models-list" class="models-list"></div></section>
    <section id="tools-page" class="page" role="tabpanel" aria-labelledby="tab-tools" hidden>
      <div class="section-header"><div><h1>环境自检</h1><div class="section-meta">检查适配、中转、账号、代理与授权；联网项只读取模型列表，不消耗推理额度。</div></div><div class="button-group"><button id="export-diagnostics" class="button secondary compact">导出诊断</button><button id="run-diagnostics" class="button primary compact">开始自检</button></div></div>
      <div id="diagnostics-list" class="check-list" aria-live="polite"></div>
      <div class="section-header tool-section"><div><h1>模型选择器</h1><div class="section-meta">Cursor 迟迟没有显示 Kiro 模型时，通知所有窗口立即重新读取模型目录。</div></div><button id="inject-models" class="button secondary compact">手动注入模型</button></div>
      <div class="section-header tool-section"><div><h1>规则包</h1><div id="rules-root" class="section-meta"></div></div></div>
      <div id="rules-list" class="rules-list"></div>
    </section>
    <footer class="footer"><span id="footer-version">Kiro Bridge</span><span id="footer-connection"></span></footer>
  </main>
</div>
<dialog id="import-dialog" class="import-dialog" aria-labelledby="import-title"><form id="import-form" novalidate><header class="dialog-header"><div class="dialog-title"><span id="import-symbol" class="dialog-symbol" aria-hidden="true"></span><h2 id="import-title">导入 Kiro 账号</h2></div><button id="close-import" class="icon-button" type="button" aria-label="关闭导入窗口" title="关闭"></button></header><div class="dialog-body"><div class="input-toolbar"><label for="credentials">账号凭据 <span class="format-label">JSON</span></label><button id="pick-file" type="button" class="text-button">选择 JSON 文件</button></div><textarea id="credentials" name="credentials" rows="12" spellcheck="false" autocomplete="off" autocapitalize="off" aria-describedby="import-hint import-error" placeholder='[\n  {\n    "email": "your-account@example.com",\n    "accessToken": "…",\n    "refreshToken": "…",\n    "profileArn": "…",\n    "provider": "Github"\n  }\n]'></textarea><div class="input-meta"><span id="import-hint">支持单个账号或账号数组</span><span class="privacy-note" title="凭据只保存在 Cursor 密钥存储中" aria-label="凭据只保存在 Cursor 密钥存储中"><span id="privacy-symbol" aria-hidden="true"></span>本机保存</span></div><div id="import-error" class="form-error" role="alert" hidden></div></div><footer class="dialog-footer"><button id="cancel-import" type="button" class="button secondary">取消</button><button id="confirm-import" type="submit" class="button primary" disabled>确认导入</button></footer></form></dialog>
<dialog id="model-dialog" class="small-dialog" aria-labelledby="model-title"><form id="model-form" novalidate><header class="dialog-header"><h2 id="model-title">添加模型</h2><button id="close-model" type="button" class="icon-button" aria-label="关闭添加模型窗口" title="关闭"></button></header><div class="dialog-body"><label for="model-id">模型 ID</label><input id="model-id" autocomplete="off" spellcheck="false" placeholder="填写 Kiro 账号支持的模型 ID"><div id="model-error" class="form-error" role="alert" hidden></div></div><footer class="dialog-footer"><button id="cancel-model" type="button" class="button secondary">取消</button><button id="confirm-model" type="submit" class="button primary">添加</button></footer></form></dialog>
<script nonce="${nonce}" src="${asset('panel.js')}"></script></body></html>`;
  }
  bind(webview) {
    if (this.views.has(webview)) return;
    webview.options = { enableScripts: true, localResourceRoots: [this.vscode.Uri.file(path.join(this.context.extensionPath, 'assets'))] };
    webview.html = this.html(webview);
    const subscription = webview.onDidReceiveMessage(message => this.receive(webview, message));
    this.views.set(webview, subscription);
  }
  async receive(webview, message) {
    if (!message || message.type !== 'request' || typeof message.id !== 'string' || message.id.length > 80) return;
    const reply = value => webview.postMessage({ type: 'response', id: message.id, ...value });
    try {
      if (!ALLOWED_ACTIONS.has(message.action)) throw new Error('不支持的面板操作。');
      if (JSON.stringify(message.payload || {}).length > 2 * 1024 * 1024) throw new Error('凭据内容超过 2 MB。');
      const result = message.action === 'snapshot' ? await this.snapshot() : await this.actions[message.action](message.payload || {});
      if (message.action === 'snapshot' && this.pendingImport && webview === this.editorPanel?.webview) {
        result.openImport = true; this.pendingImport = false;
      }
      if (message.action === 'snapshot' && this.pendingTab && webview === this.editorPanel?.webview) {
        result.openTab = this.pendingTab; this.pendingTab = undefined;
      }
      await reply({ ok: true, result: result || {} });
      if (!['snapshot', 'pickFile', 'runDiagnostics', 'exportDiagnostics', 'listRules'].includes(message.action)) await this.refresh();
    } catch (error) { await reply({ ok: false, error: safeError(error) }); }
  }
  async refresh() {
    if (!this.views.size) return;
    try {
      const snapshot = await this.snapshot();
      await Promise.allSettled([...this.views.keys()].map(webview => webview.postMessage({ type: 'snapshot', snapshot })));
    } catch {}
  }
  open({ importAccounts = false, tab } = {}) {
    const creating = !this.editorPanel;
    if (!this.editorPanel) {
      this.editorPanel = this.vscode.window.createWebviewPanel('kiroBridge.panel', 'Kiro Bridge', this.vscode.ViewColumn.One, { enableScripts: true, retainContextWhenHidden: true });
      const panel = this.editorPanel;
      panel.iconPath = this.vscode.Uri.file(path.join(this.context.extensionPath, 'assets', 'bridge.svg'));
      this.bind(panel.webview);
      panel.onDidDispose(() => { this.views.get(panel.webview)?.dispose(); this.views.delete(panel.webview); if (this.editorPanel === panel) this.editorPanel = undefined; });
    } else this.editorPanel.reveal(this.vscode.ViewColumn.One);
    if (importAccounts) {
      if (creating) this.pendingImport = true;
      else void this.editorPanel.webview.postMessage({ type: 'openImport' });
    }
    if (tab) {
      if (creating) this.pendingTab = tab;
      else void this.editorPanel.webview.postMessage({ type: 'openTab', tab });
    }
  }
  resolveWebviewView(view) {
    this.bind(view.webview);
    view.onDidDispose(() => { this.views.get(view.webview)?.dispose(); this.views.delete(view.webview); });
  }
  consumeOpenImport() { const value = this.pendingImport; this.pendingImport = false; return value; }
  dispose() { this.editorPanel?.dispose(); for (const sub of this.views.values()) sub.dispose(); this.views.clear(); }
}
module.exports = { PanelController, ALLOWED_ACTIONS };
