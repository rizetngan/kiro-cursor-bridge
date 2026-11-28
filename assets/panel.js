/* Kiro Bridge control panel. All credentials stay out of persisted UI state. */
(function () {
  'use strict';
  const vscode = acquireVsCodeApi();
  const $ = id => document.getElementById(id);
  const paths = {
    refresh: '<path d="M20 7v5h-5M4 17v-5h5"/><path d="M6.1 7a7 7 0 0 1 11.5-1L20 9M4 15l2.4 3A7 7 0 0 0 17.9 17"/>',
    close: '<path d="m6 6 12 12M18 6 6 18"/>',
    check: '<path d="m5 12 4 4L19 6"/>',
    account: '<circle cx="12" cy="8" r="3.3"/><path d="M5 21v-2a7 7 0 0 1 14 0v2"/>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M22 21v-2a4 4 0 0 0-3-3.9"/><circle cx="9" cy="7" r="4"/><path d="M16 3.1a4 4 0 0 1 0 7.8"/>',
    import: '<path d="M12 3v12m-4-4 4 4 4-4M5 16v4h14v-4"/>',
    lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3"/>',
    trash: '<path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7"/>',
    logs: '<path d="M5 4h14v16H5zM8 8h8M8 12h8M8 16h5"/>',
    model: '<rect x="6" y="6" width="12" height="12" rx="3"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/>',
    error: '<circle cx="12" cy="12" r="9"/><path d="M12 7v6M12 17h.01"/>',
    warn: '<path d="M12 3 2 20h20L12 3z"/><path d="M12 10v4M12 17h.01"/>',
    skip: '<circle cx="12" cy="12" r="9"/><path d="M8 12h8"/>',
    rule: '<path d="M6 3h9l4 4v14H6z"/><path d="M14 3v5h5M9 13h7M9 17h5"/>',
  };
  const icon = name => '<svg viewBox="0 0 24 24" aria-hidden="true">' + paths[name] + '</svg>';
  for (const [id, name] of Object.entries({ 'refresh-panel': 'refresh', 'show-logs': 'logs', 'notice-close': 'close', 'close-import': 'close', 'close-model': 'close', 'import-symbol': 'import', 'privacy-symbol': 'lock' })) $(id).innerHTML = icon(name);
  let snapshot = { accounts: [], models: [], enabled: false, version: '', ready: false };
  const TABS = ['accounts', 'models', 'tools'];
  let tab = TABS.includes(vscode.getState()?.tab) ? vscode.getState().tab : 'accounts';
  let checkResult, rulesState, toolsLoaded = false;
  let sequence = 0, importBusy = false, modelBusy = false, noticeAction;
  const pending = new Map(), busy = new Set();
  function request(action, payload = {}, timeout = 45000) {
    const id = String(++sequence);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('操作尚未完成，请查看运行日志后重试。')); }, timeout);
      pending.set(id, { resolve, reject, timer });
      vscode.postMessage({ type: 'request', id, action, payload });
    });
  }
  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }
  function button(label, className, callback) {
    const element = node('button', className, label); element.type = 'button';
    element.addEventListener('click', callback); return element;
  }
  function showNotice(text, error = false, action) {
    $('notice').hidden = false; $('notice').classList.toggle('error', error);
    $('notice-text').textContent = text; $('notice-icon').innerHTML = icon(error ? 'error' : 'check');
    noticeAction = action?.run; $('notice-action').hidden = !action;
    $('notice-action').textContent = action?.label || '';
  }
  async function operation(name, action, payload = {}, success, timeout) {
    if (busy.has(name)) return;
    busy.add(name); render();
    try {
      const result = await request(action, payload, timeout);
      if (result.cancelled) return result;
      await loadSnapshot();
      if (success) showNotice(typeof success === 'function' ? success(result) : success);
      return result;
    } catch (error) { showNotice(error.message, true); }
    finally { busy.delete(name); render(); }
  }
  function selectTab(value, focus = false) {
    tab = value; vscode.setState({ tab });
    for (const name of TABS) {
      const selected = tab === name;
      $('tab-' + name).classList.toggle('selected', selected);
      $('tab-' + name).setAttribute('aria-selected', String(selected));
      $('tab-' + name).setAttribute('tabindex', selected ? '0' : '-1');
      $(name + '-page').hidden = !selected;
    }
    if (focus) $('tab-' + tab).focus();
    if (tab === 'tools' && !toolsLoaded && snapshot.ready) { toolsLoaded = true; void loadRules(); }
  }
  const CHECK_LABEL = { ok: '正常', warn: '注意', error: '异常', skip: '跳过' };
  function renderDiagnostics() {
    const list = $('diagnostics-list'); list.replaceChildren();
    const running = busy.has('diagnostics');
    $('run-diagnostics').disabled = running; $('run-diagnostics').textContent = running ? '自检中…' : checkResult ? '重新自检' : '开始自检';
    $('run-diagnostics').classList.toggle('is-busy', running);
    $('export-diagnostics').disabled = busy.has('export');
    const problems = checkResult ? checkResult.summary.error + checkResult.summary.warn : 0;
    $('tools-count').hidden = !problems; $('tools-count').textContent = String(problems);
    if (!checkResult) { list.append(node('p', 'muted check-empty', '点击“开始自检”检查当前环境。')); return; }
    const summary = node('p', 'check-summary', `${checkResult.summary.ok} 项正常 · ${checkResult.summary.warn} 项注意 · ${checkResult.summary.error} 项异常`);
    list.append(summary);
    for (const item of checkResult.checks) {
      const row = node('div', 'check-row ' + item.status), mark = node('span', 'check-mark'); mark.innerHTML = icon(item.status === 'ok' ? 'check' : item.status);
      mark.setAttribute('role', 'img'); mark.setAttribute('aria-label', CHECK_LABEL[item.status] || item.status);
      const info = node('div', 'check-info'); info.append(node('div', 'check-title', item.label), node('div', 'check-detail', item.detail));
      if (item.hint) info.append(node('div', 'check-hint', item.hint));
      row.append(mark, info); list.append(row);
    }
  }
  const RULE_STATE = { installed: '已启用', modified: '已启用（内容被修改）', conflict: '同名文件已存在', absent: '' };
  function renderRules() {
    const list = $('rules-list'); list.replaceChildren();
    $('inject-models').disabled = busy.has('inject') || !snapshot.enabled;
    $('inject-models').title = snapshot.enabled ? '通知 Cursor 立即重新读取 Kiro 模型目录' : '先启用原生接入';
    $('inject-models').textContent = busy.has('inject') ? '注入中…' : '手动注入模型';
    if (!rulesState) { list.append(node('p', 'muted check-empty', '读取中…')); $('rules-root').textContent = ''; return; }
    $('rules-root').textContent = rulesState.root ? '写入当前项目：' + rulesState.root + ' → .cursor/rules' : '先在 Cursor 中打开一个项目文件夹，规则会写入该项目的 .cursor/rules。';
    for (const pack of rulesState.packs) {
      const row = node('div', 'rule-row'), mark = node('span', 'model-symbol'); mark.innerHTML = icon('rule');
      const info = node('div', 'model-info'); info.append(node('div', 'model-name', pack.name), node('div', 'rule-description', pack.description + ' · ' + pack.scope));
      if (RULE_STATE[pack.state]) info.append(node('div', 'rule-state ' + pack.state, RULE_STATE[pack.state]));
      const on = pack.state === 'installed' || pack.state === 'modified', key = 'rule-' + pack.id;
      const action = button(busy.has(key) ? '处理中…' : on ? '关闭' : '启用', on ? 'button secondary compact' : 'button primary compact', () => toggleRule(pack, on));
      action.disabled = busy.has(key) || !rulesState.root || pack.state === 'conflict';
      action.setAttribute('aria-label', (on ? '关闭 ' : '启用 ') + pack.name);
      row.append(mark, info, action); list.append(row);
    }
  }
  async function runDiagnostics() {
    if (busy.has('diagnostics')) return;
    busy.add('diagnostics'); renderDiagnostics();
    try { checkResult = await request('runDiagnostics', {}, 90000); }
    catch (error) { showNotice(error.message, true); }
    finally { busy.delete('diagnostics'); renderDiagnostics(); }
  }
  async function exportDiagnostics() {
    if (busy.has('export')) return;
    busy.add('export'); renderDiagnostics();
    try { const result = await request('exportDiagnostics', {}, 300000); if (!result.cancelled) showNotice('诊断已导出（不含凭据）：' + result.path); }
    catch (error) { showNotice(error.message, true); }
    finally { busy.delete('export'); renderDiagnostics(); }
  }
  async function injectModels() {
    const result = await operation('inject', 'injectModels', {}, value => `已通知 Cursor 刷新模型选择器（${value.models} 个模型）。仍看不到时请重新加载窗口。`, 90000);
    if (result && !result.cancelled) showNotice(`已通知 Cursor 刷新模型选择器（${result.models} 个模型）。仍看不到时请重新加载窗口。`, false, { label: '重新加载', run: () => request('reload') });
  }
  async function loadRules() {
    try { rulesState = await request('listRules', {}, 10000); } catch (error) { showNotice(error.message, true); }
    renderRules();
  }
  async function toggleRule(pack, on) {
    const key = 'rule-' + pack.id; if (busy.has(key)) return;
    busy.add(key); renderRules();
    try {
      await request(on ? 'removeRule' : 'installRule', { id: pack.id }, 20000);
      showNotice(on ? `已关闭规则包“${pack.name}”。` : `已启用规则包“${pack.name}”，新对话中生效。`);
      rulesState = await request('listRules', {}, 10000);
    } catch (error) { showNotice(error.message, true); }
    finally { busy.delete(key); renderRules(); }
  }
  function emptyState(symbol, title, actionLabel, action, detail) {
    const box = node('div', 'empty-state'), mark = node('span', 'empty-symbol'); mark.innerHTML = icon(symbol);
    box.append(mark, node('h2', '', title));
    if (detail) box.append(node('p', '', detail));
    if (actionLabel) box.append(button(actionLabel, 'button primary', action));
    return box;
  }
  const activeAccount = () => snapshot.accounts.find(account => account.active);
  function renderAccounts() {
    const list = $('accounts-list'); list.replaceChildren();
    $('open-import').hidden = snapshot.accounts.length === 0;
    if (!snapshot.accounts.length) {
      list.append(emptyState('users', '还没有 Kiro 账号', '导入账号', openImport)); return;
    }
    for (const account of snapshot.accounts) {
      const card = node('article', 'account-card' + (account.active ? ' active' : ''));
      const top = node('div', 'account-top'), avatar = node('span', 'account-avatar'); avatar.innerHTML = icon('account');
      const info = node('div', 'account-info');
      info.append(node('div', 'account-email', account.email || account.label), node('div', 'account-provider', account.provider));
      top.append(avatar, info);
      if (account.active) { const label = node('span', 'active-label'); label.innerHTML = icon('check'); label.append(document.createTextNode('当前使用')); top.append(label); }
      const remove = button('', 'icon-button danger', () => removeAccount(account)); remove.innerHTML = icon('trash'); remove.title = '删除账号'; remove.setAttribute('aria-label', '删除 ' + (account.email || account.label));
      remove.disabled = busy.has('remove-' + account.id); top.append(remove);
      const bottom = node('div', 'account-bottom'), meta = node('div', 'account-meta');
      const check = node('span', 'check-state' + (account.check?.ok === true ? ' ok' : account.check?.ok === false ? ' error' : ''), account.check?.ok === true ? '连接正常' : account.check?.ok === false ? '连接失败' : '未验证');
      if (account.check?.error) check.title = account.check.error;
      meta.append(check, node('span', '', account.modelCount ? account.modelCount + ' 个模型' : '尚未读取模型'));
      const actions = node('div', 'account-actions');
      if (account.active) {
        const refresh = button(busy.has('models') ? '读取中…' : account.modelCount ? '刷新模型' : '读取模型', 'button secondary', refreshModels);
        refresh.disabled = busy.has('models'); refresh.classList.toggle('is-busy', busy.has('models'));
        const test = button(busy.has('test') ? '测试中…' : '测试连接', 'button secondary', () => testAccount(snapshot.models[0]?.id));
        test.disabled = busy.has('test') || !account.modelCount; test.title = account.modelCount ? '发送一句短回复测试，会消耗少量 Kiro 额度' : '先读取账号支持的模型';
        actions.append(refresh, test);
      } else {
        const use = button(busy.has('select-' + account.id) ? '切换中…' : '使用此账号', 'button secondary', () => operation('select-' + account.id, 'selectAccount', { id: account.id }, '已切换当前账号。'));
        use.disabled = busy.has('select-' + account.id); actions.append(use);
      }
      bottom.append(meta, actions); card.append(top, bottom); list.append(card);
    }
  }
  function renderModels() {
    const list = $('models-list'); list.replaceChildren();
    const account = activeAccount(); $('models-account').textContent = account?.email || account?.label || '';
    $('refresh-models').disabled = !account || busy.has('models');
    $('refresh-models').textContent = busy.has('models') ? '读取中…' : '刷新模型';
    $('refresh-models').classList.toggle('is-busy', busy.has('models'));
    $('open-add-model').disabled = !account;
    if (!account) { list.append(emptyState('account', '先添加一个 Kiro 账号', '导入账号', openImport)); return; }
    if (!snapshot.models.length) { list.append(emptyState('model', '尚未读取可用模型', '读取模型', refreshModels)); return; }
    for (const model of snapshot.models) {
      const row = node('div', 'model-row'), mark = node('span', 'model-symbol'); mark.innerHTML = icon('model');
      const info = node('div', 'model-info'); info.append(node('div', 'model-name', model.name), node('div', 'model-id', model.id));
      const test = button(busy.has('test') ? '测试中…' : '测试', 'text-button', () => testAccount(model.id)); test.disabled = busy.has('test'); test.title = '发送一句短回复测试，会消耗少量 Kiro 额度';
      row.append(mark, info, test); list.append(row);
    }
  }
  function render() {
    $('app').setAttribute('aria-busy', String(!snapshot.ready));
    $('account-count').textContent = String(snapshot.accounts.length); $('model-count').textContent = String(snapshot.models.length);
    $('connection-dot').className = 'status-dot' + (snapshot.serverError || snapshot.needsRestore ? ' error' : snapshot.enabled ? ' on' : '');
    $('connection-label').textContent = snapshot.connectionOperation || (snapshot.needsRestore ? '等待恢复' : snapshot.serverError ? '中转未就绪' : snapshot.enabled ? '已启用' : '未启用');
    $('connection-label').title = snapshot.serverError || '';
    const toggle = $('connection-toggle');
    const connectionBusy = busy.has('connection') || Boolean(snapshot.connectionOperation);
    toggle.textContent = connectionBusy ? '处理中…' : snapshot.needsRestore ? '恢复接入' : snapshot.enabled ? '关闭并恢复' : '启用接入';
    toggle.disabled = !snapshot.ready || connectionBusy || (!snapshot.enabled && !snapshot.needsRestore && (!snapshot.accounts.length || !snapshot.models.length));
    toggle.title = snapshot.needsRestore ? '恢复本扩展保存的原始 Cursor 文件，受保护目录可能需要本次系统授权' : !snapshot.accounts.length ? '先导入 Kiro 账号' : !snapshot.models.length ? '先读取模型列表或手动添加模型' : '受保护的安装目录会为本次文件写入请求系统授权';
    toggle.classList.toggle('is-busy', connectionBusy);
    $('footer-version').textContent = 'Kiro Bridge ' + snapshot.version;
    $('footer-connection').textContent = snapshot.cursorVersion ? 'Cursor ' + snapshot.cursorVersion : '';
    if (snapshot.ready) { renderAccounts(); renderModels(); renderDiagnostics(); renderRules(); }
    selectTab(tab);
  }
  function applySnapshot(value) {
    snapshot = { ...value, accounts: value.accounts || [], models: value.models || [], ready: true };
    render();
    if (value.openImport) openImport();
    if (TABS.includes(value.openTab)) selectTab(value.openTab);
  }
  async function loadSnapshot() { applySnapshot(await request('snapshot', {}, 10000)); }
  function openImport() {
    if (!$('import-dialog').open) {
      $('import-error').hidden = true; $('credentials').removeAttribute('aria-invalid');
      $('import-dialog').showModal(); $('credentials').focus();
    }
  }
  function clearImport() {
    if (importBusy) return;
    $('credentials').value = ''; $('import-error').textContent = ''; $('import-error').hidden = true;
    $('import-dialog').close(); updateImportInput();
  }
  function updateImportInput() {
    const text = $('credentials').value.trim();
    $('confirm-import').disabled = !text || importBusy;
    $('import-hint').textContent = '支持单个账号或账号数组';
    if (text) try {
      const value = JSON.parse(text), accounts = Array.isArray(value) ? value : [value];
      if (accounts.length && accounts.every(account => account && typeof account === 'object' && typeof account.accessToken === 'string' && typeof account.refreshToken === 'string')) $('import-hint').textContent = '已识别 ' + accounts.length + ' 个账号';
    } catch {}
  }
  async function submitImport(event) {
    event.preventDefault(); if (importBusy) return;
    const text = $('credentials').value.trim(); if (!text) { $('credentials').focus(); return; }
    $('import-error').hidden = true; $('credentials').removeAttribute('aria-invalid');
    importBusy = true; $('confirm-import').disabled = true; $('confirm-import').textContent = '正在导入…'; $('confirm-import').classList.add('is-busy');
    for (const id of ['cancel-import', 'close-import', 'pick-file']) $(id).disabled = true;
    try {
      const result = await request('importAccounts', { text }, 20000);
      $('credentials').value = ''; importBusy = false; $('import-dialog').close(); selectTab('accounts');
      showNotice(`已导入 ${result.count} 个账号` + (result.updated ? `（更新 ${result.updated} 个）` : '') + '。', false, { label: '读取模型', run: refreshModels });
      try { await loadSnapshot(); } catch { showNotice('账号已保存，点击右上角刷新按钮更新列表。'); }
    } catch (error) {
      $('import-error').textContent = error.message; $('import-error').hidden = false;
      $('credentials').setAttribute('aria-invalid', 'true'); $('credentials').focus();
    } finally {
      importBusy = false; $('confirm-import').textContent = '确认导入'; $('confirm-import').classList.remove('is-busy');
      for (const id of ['cancel-import', 'close-import', 'pick-file']) $(id).disabled = false;
      updateImportInput();
    }
  }
  async function refreshModels() {
    const result = await operation('models', 'refreshModels', {}, value => `已读取 ${value.count} 个模型。`, 90000);
    if (result && !result.cancelled) selectTab('models');
  }
  async function testAccount(modelId) {
    if (!modelId) { showNotice('先读取模型列表，再测试连接。', true); return; }
    await operation('test', 'testAccount', { modelId }, 'Kiro 连接正常，已收到模型回复。', 200000);
  }
  async function removeAccount(account) { await operation('remove-' + account.id, 'removeAccount', { id: account.id }, '账号已删除。'); }
  async function changeConnection() {
    const enabling = !snapshot.enabled && !snapshot.needsRestore;
    const result = await operation('connection', enabling ? 'enable' : 'disable', {}, undefined, 300000);
    if (result && !result.cancelled) showNotice(enabling ? '原生接入已启用，重新加载窗口后生效。' : '原生接入已关闭。', false, result.reloadRequired ? { label: '重新加载', run: () => request('reload') } : undefined);
  }
  $('tab-accounts').addEventListener('click', () => selectTab('accounts'));
  $('tab-models').addEventListener('click', () => selectTab('models'));
  $('tab-tools').addEventListener('click', () => selectTab('tools'));
  for (const name of TABS) $('tab-' + name).addEventListener('keydown', event => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const step = event.key === 'ArrowRight' ? 1 : TABS.length - 1;
    selectTab(TABS[(TABS.indexOf(name) + step) % TABS.length], true);
  });
  $('run-diagnostics').addEventListener('click', runDiagnostics);
  $('export-diagnostics').addEventListener('click', exportDiagnostics);
  $('inject-models').addEventListener('click', injectModels);
  $('open-import').addEventListener('click', openImport);
  $('close-import').addEventListener('click', clearImport); $('cancel-import').addEventListener('click', clearImport);
  $('import-dialog').addEventListener('cancel', event => { if (importBusy) event.preventDefault(); else { $('credentials').value = ''; updateImportInput(); } });
  $('credentials').addEventListener('input', () => { $('import-error').hidden = true; $('credentials').removeAttribute('aria-invalid'); updateImportInput(); });
  $('import-form').addEventListener('submit', submitImport);
  $('pick-file').addEventListener('click', async () => {
    $('pick-file').disabled = true;
    try { const result = await request('pickFile', {}, 300000); if (!result.cancelled) { $('credentials').value = result.text; $('import-error').hidden = true; updateImportInput(); $('credentials').focus(); } }
    catch (error) { $('import-error').textContent = error.message; $('import-error').hidden = false; }
    finally { $('pick-file').disabled = false; }
  });
  $('refresh-panel').addEventListener('click', () => loadSnapshot().catch(error => showNotice(error.message, true)));
  $('show-logs').addEventListener('click', () => request('logs').catch(error => showNotice(error.message, true)));
  $('notice-close').addEventListener('click', () => { $('notice').hidden = true; noticeAction = undefined; });
  $('notice-action').addEventListener('click', () => { if (noticeAction) Promise.resolve(noticeAction()).catch(error => showNotice(error.message, true)); });
  $('refresh-models').addEventListener('click', refreshModels);
  $('connection-toggle').addEventListener('click', changeConnection);
  $('open-add-model').addEventListener('click', () => { $('model-error').hidden = true; $('model-dialog').showModal(); $('model-id').focus(); });
  for (const id of ['close-model', 'cancel-model']) $(id).addEventListener('click', () => { if (!modelBusy) $('model-dialog').close(); });
  $('model-dialog').addEventListener('cancel', event => { if (modelBusy) event.preventDefault(); });
  $('model-form').addEventListener('submit', async event => {
    event.preventDefault(); if (modelBusy) return;
    modelBusy = true; $('confirm-model').disabled = true; $('model-error').hidden = true;
    try { await request('addModel', { id: $('model-id').value.trim() }); $('model-id').value = ''; $('model-dialog').close(); await loadSnapshot(); showNotice('模型已添加。'); }
    catch (error) { $('model-error').textContent = error.message; $('model-error').hidden = false; }
    finally { modelBusy = false; $('confirm-model').disabled = false; }
  });
  window.addEventListener('message', event => {
    const message = event.data;
    if (message?.type === 'response') {
      const item = pending.get(message.id); if (!item) return;
      clearTimeout(item.timer); pending.delete(message.id);
      if (message.ok) item.resolve(message.result); else item.reject(new Error(message.error || '操作失败。'));
    } else if (message?.type === 'snapshot') applySnapshot(message.snapshot);
    else if (message?.type === 'openImport') openImport();
    else if (message?.type === 'openTab' && TABS.includes(message.tab)) selectTab(message.tab);
  });
  selectTab(tab);
  void loadSnapshot().catch(error => { snapshot.ready = true; render(); showNotice(error.message, true); });
})();
