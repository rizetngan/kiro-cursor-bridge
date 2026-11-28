'use strict';
// Environment self-check and a redacted diagnostics report.
// Every check is local except "kiro_reachable", which lists models (free; no inference quota).
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { writerRequest, MAX_ENCODED_COMMAND } = require('./permissions.cjs');
const { safeError } = require('./server.cjs');

const STATUS = { ok: 'ok', warn: 'warn', error: 'error', skip: 'skip' };
const check = (id, label, status, detail, hint = '') => ({ id, label, status, detail, ...(hint ? { hint } : {}) });

// Mask an email to "ab***@domain" so a shared report does not identify the account owner.
function maskEmail(value) {
  const text = String(value || '');
  const at = text.indexOf('@');
  if (at < 1) return text ? text.slice(0, 2) + '***' : '';
  return text.slice(0, Math.min(2, at)) + '***' + text.slice(at);
}

// Strip anything that looks like a credential or a personal path segment from free text.
function redact(text) {
  return safeError({ message: String(text ?? '') })
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, match => maskEmail(match))
    .replace(/([A-Za-z]:\\Users\\)[^\\\s"]+/gi, '$1<user>')
    .replace(/(\/(?:Users|home)\/)[^/\s"]+/g, '$1<user>')
    .replace(/"(accessToken|refreshToken|clientSecret|token|authorization)"\s*:\s*"[^"]*"/gi, '"$1":"[REDACTED]"');
}

function proxyCheck(proxy) {
  if (!proxy) return check('proxy', '网络代理', STATUS.ok, '未设置代理，直连 Kiro。');
  let url;
  try { url = new URL(proxy); } catch { return check('proxy', '网络代理', STATUS.error, '代理地址不是有效 URL。', '在设置 kiroBridge.proxy 或 http.proxy 中填写 http://host:port。'); }
  if (!['http:', 'https:'].includes(url.protocol)) return check('proxy', '网络代理', STATUS.error, '代理协议只支持 http:// 或 https://。');
  return check('proxy', '网络代理', STATUS.ok, `使用代理 ${url.protocol}//${url.hostname}${url.port ? ':' + url.port : ''}` + (url.username ? '（含认证信息，已隐藏）' : '') + '。');
}

async function writableCheck(appRoot) {
  const target = path.join(appRoot, 'out', 'vs', 'workbench', 'workbench.desktop.main.js');
  try {
    await fs.access(target, fs.constants.W_OK);
    return check('install_writable', '安装目录写入', STATUS.ok, '当前用户可直接写入 Cursor 安装目录，启用接入不需要系统授权。');
  } catch (error) {
    if (error.code === 'ENOENT') return check('install_writable', '安装目录写入', STATUS.error, '没有找到 workbench.desktop.main.js。', '确认当前运行的是完整安装的 Cursor。');
    return check('install_writable', '安装目录写入', STATUS.ok, '安装目录受保护，启用或恢复接入时会弹出一次 Windows 系统授权（UAC）。');
  }
}

async function budgetCheck(storagePath) {
  try {
    const template = await fs.readFile(path.join(__dirname, 'privileged-write.ps1'), 'utf8');
    const requestPath = path.join(path.resolve(storagePath), 'transactions', randomBytes(16).toString('hex'), 'privileged-request.json');
    const length = writerRequest(template, { path: requestPath, hash: '0'.repeat(64) }).length;
    return length <= MAX_ENCODED_COMMAND
      ? check('elevation_budget', '系统授权命令长度', STATUS.ok, `${length} / ${MAX_ENCODED_COMMAND} 字符。`)
      : check('elevation_budget', '系统授权命令长度', STATUS.error, `${length} / ${MAX_ENCODED_COMMAND} 字符，超出上限。`, '导出诊断并反馈。');
  } catch (error) {
    return check('elevation_budget', '系统授权命令长度', STATUS.warn, '无法计算：' + safeError(error));
  }
}

function adapterCheck(state, enabled) {
  if (!state) return check('adapter', '原生适配', STATUS.warn, '无法读取适配状态。');
  if (state.repairRequired) return check('adapter', '原生适配', STATUS.error, '检测到未完成或被改动的适配。', '在面板点击“恢复接入”，再重新启用。');
  if (state.upgradeRequired) return check('adapter', '原生适配', STATUS.warn, `已安装旧版适配 v${state.runtimeVersion}。`, '点击“启用接入”并选择“备份并升级”。');
  if (state.patched) return check('adapter', '原生适配', enabled ? STATUS.ok : STATUS.warn,
    `适配 v${state.runtimeVersion} 已安装` + (enabled ? '，中转已启用。' : '，但中转处于关闭状态。'), enabled ? '' : '点击“启用接入”。');
  if (state.hasAdapter) return check('adapter', '原生适配', STATUS.error, '文件中有适配代码但缺少记录。', '点击“恢复接入”。');
  return check('adapter', '原生适配', enabled ? STATUS.error : STATUS.warn, '尚未安装原生适配。', '导入账号并读取模型后点击“启用接入”。');
}

// Count each Cursor structure the adapter depends on, so a Cursor update that breaks the
// adapter points at the exact anchor that vanished (0) or became ambiguous (>1).
async function anchorCheck(compat) {
  if (typeof compat?.anchors !== 'function') return check('anchors', 'Cursor 结构锚点', STATUS.skip, '当前版本不支持锚点统计。');
  try {
    const bundles = await compat.anchors();
    if (!bundles.length) return check('anchors', 'Cursor 结构锚点', STATUS.error, '没有找到 Cursor 的 workbench 文件。', '确认 Cursor 安装完整。');
    const name = kind => kind === 'glass' ? 'Glass' : '编辑器';
    const problems = [];
    for (const bundle of bundles) for (const anchor of bundle.anchors) {
      if (!anchor.ok) problems.push(`${name(bundle.kind)}·${anchor.label} ${anchor.count} 处` + (anchor.patched ? `（另有 ${anchor.patched} 处已适配）` : ''));
    }
    const detail = bundles.map(bundle => `${name(bundle.kind)}：` + bundle.anchors.filter(anchor => !anchor.informational)
      .map(anchor => `${anchor.id}=${anchor.count}${anchor.patched ? '+' + anchor.patched + '已适配' : ''}`).join('，')).join('；');
    return problems.length
      ? check('anchors', 'Cursor 结构锚点', STATUS.error, '异常：' + problems.join('、') + '。' + detail, 'Cursor 内部结构已变化，请导出诊断并反馈，不要强行启用接入。')
      : check('anchors', 'Cursor 结构锚点', STATUS.ok, '全部唯一。' + detail);
  } catch (error) {
    return check('anchors', 'Cursor 结构锚点', STATUS.warn, '无法统计：' + safeError(error));
  }
}

async function serverCheck({ server, serverError, port, token }) {
  if (serverError) return check('server', '本机中转', STATUS.error, serverError, '更换 kiroBridge.port 后重新加载窗口。');
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, { headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(2000) });
    const health = await response.json();
    if (!response.ok || health.product !== 'kiro-cursor-bridge') throw new Error('响应不是 Kiro Bridge。');
    const owner = server.external ? '由另一个 Cursor 窗口提供' : '由本窗口提供';
    return check('server', '本机中转', STATUS.ok, `端口 ${port} 正常，${owner}，接入${health.enabled ? '已启用' : '未启用'}。`);
  } catch (error) {
    return check('server', '本机中转', STATUS.error, `端口 ${port} 无响应：${safeError(error)}`, '重新加载窗口；仍失败时关闭其他 Cursor 窗口后重试。');
  }
}

async function accountChecks({ vault, store }) {
  const accounts = await vault.list();
  if (!accounts.length) return [check('account', 'Kiro 账号', STATUS.error, '还没有导入账号。', '在“账号”页导入 Kiro 账号 JSON。')];
  let active; try { active = await vault.active(); } catch {}
  const results = [];
  if (!active) results.push(check('account', 'Kiro 账号', STATUS.error, '没有选中的账号。', '在“账号”页选择一个账号。'));
  else {
    const expires = Number(active.expiresAt) || 0;
    const tokenNote = !active.refreshToken ? '缺少 refreshToken，登录态过期后无法自动续期。'
      : expires && expires < Date.now() ? '访问令牌已过期，下次请求时会自动刷新。' : '登录凭据完整。';
    results.push(check('account', 'Kiro 账号', active.refreshToken ? STATUS.ok : STATUS.warn,
      `共 ${accounts.length} 个账号，当前 ${maskEmail(active.email) || active.provider || '未命名'}。${tokenNote}`,
      active.refreshToken ? '' : '重新从 Kiro 导出包含 refreshToken 的账号 JSON。'));
    const catalog = store.get('catalogs', {})[active.id];
    const count = catalog?.models?.length || 0;
    results.push(count
      ? check('catalog', '模型目录', catalog.schemaVersion === 2 ? STATUS.ok : STATUS.warn, `已保存 ${count} 个模型（${catalog.source === 'manual' ? '含手动添加' : '来自 Kiro'}）。`,
        catalog.schemaVersion === 2 ? '' : '点击“刷新模型”更新目录格式。')
      : check('catalog', '模型目录', STATUS.error, '当前账号还没有模型目录。', '在“模型”页点击“刷新模型”。'));
    const last = store.get('accountChecks', {})[active.id];
    results.push(!last ? check('last_test', '最近一次连接测试', STATUS.warn, '尚未测试。', '在“账号”页点击“测试连接”（会消耗少量额度）。')
      : last.ok ? check('last_test', '最近一次连接测试', STATUS.ok, `通过（${last.modelId}，${last.at}）。`)
        : check('last_test', '最近一次连接测试', STATUS.error, `失败：${redact(last.error)}`, '查看日志中的 upstream_rejected 行。'));
  }
  return results;
}

// Fetch a public URL from this extension host. Cursor's native fetch tool runs in an extension
// host too, so a fast result here while fetch_url still stalls points at the exec relay, not the network.
async function egressCheck(target = 'https://example.com/', signal) {
  const started = Date.now();
  try {
    const response = await fetch(target, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000) });
    await response.arrayBuffer();
    const ms = Date.now() - started;
    return check('host_egress', '扩展进程出网', response.ok ? (ms > 8000 ? STATUS.warn : STATUS.ok) : STATUS.warn,
      `从 Cursor 扩展进程访问 ${new URL(target).host}：HTTP ${response.status}，${ms} ms。`,
      ms > 8000 ? '网络较慢，Cursor 的网页抓取可能超时。' : '');
  } catch (error) {
    if (signal?.aborted) throw error;
    const code = error.cause?.code || error.name;
    return check('host_egress', '扩展进程出网', STATUS.error, `从 Cursor 扩展进程访问 ${new URL(target).host} 失败：${code}（${Date.now() - started} ms）。`,
      '扩展进程无法直接出网，Cursor 的网页抓取会失败或超时。检查系统代理，或在 Cursor 设置 http.proxy 中配置代理。');
  }
}

function searchCheck(search) {
  if (!search) return check('web_search', '网页搜索', STATUS.skip, '未加载搜索模块。');
  const state = search.describe();
  if (state.provider === 'off') return check('web_search', '网页搜索', STATUS.skip, state.detail, state.hint);
  return check('web_search', '网页搜索', state.ready ? STATUS.ok : STATUS.warn, state.detail, state.hint);
}

async function reachabilityCheck(provider, signal) {
  try {
    const models = await provider.listModels(signal);
    return check('kiro_reachable', 'Kiro 服务连通', STATUS.ok, `可以访问 Kiro，账号返回 ${models.length} 个模型。`);
  } catch (error) {
    if (signal?.aborted) throw error;
    return check('kiro_reachable', 'Kiro 服务连通', STATUS.error, safeError(error), '检查代理设置和网络；HTTP 401/403 时重新导入账号。');
  }
}

async function runChecks(deps, { network = true, signal } = {}) {
  const { appName, appRoot, storagePath, cursorVersion, compat, settings } = deps;
  const results = [];
  const isCursor = /cursor/i.test(appName || '');
  results.push(check('cursor', 'Cursor 环境', isCursor ? STATUS.ok : STATUS.error,
    `${appName || '未知编辑器'} ${cursorVersion || ''}`.trim() + '。', isCursor ? '' : '原生接入只支持 Cursor。'));
  let state;
  try { state = await compat.status(); } catch (error) { results.push(check('adapter', '原生适配', STATUS.error, '读取失败：' + safeError(error))); }
  if (state) results.push(adapterCheck(state, deps.server.enabled));
  results.push(await anchorCheck(compat));
  results.push(await serverCheck(deps));
  results.push(...await accountChecks(deps));
  results.push(proxyCheck(settings.proxy));
  results.push(await writableCheck(appRoot));
  results.push(await budgetCheck(storagePath));
  results.push(searchCheck(deps.search));
  if (network) results.push(await (deps.egressCheck || egressCheck)(undefined, signal));
  if (network && results.some(item => item.id === 'account' && item.status !== STATUS.error)) results.push(await reachabilityCheck(deps.provider, signal));
  else if (network) results.push(check('kiro_reachable', 'Kiro 服务连通', STATUS.skip, '没有可用账号，已跳过。'));
  const summary = { ok: 0, warn: 0, error: 0, skip: 0 };
  for (const item of results) summary[item.status]++;
  return { at: new Date().toISOString(), summary, checks: results };
}

// A shareable report: versions, settings without secrets, check results and recent log lines.
function buildReport({ version, cursorVersion, platform, settings, result, logs = [] }) {
  const proxy = settings.proxy ? (() => { try { const url = new URL(settings.proxy); return `${url.protocol}//${url.hostname}${url.port ? ':' + url.port : ''}`; } catch { return '(invalid)'; } })() : '';
  return {
    product: 'kiro-cursor-bridge', reportVersion: 1, generatedAt: new Date().toISOString(),
    extensionVersion: version, cursorVersion, platform,
    settings: { port: settings.port, region: settings.region, proxy },
    checks: result?.checks?.map(item => ({ ...item, detail: redact(item.detail), ...(item.hint ? { hint: redact(item.hint) } : {}) })) || [],
    logs: logs.slice(-400).map(redact),
  };
}

module.exports = { runChecks, buildReport, redact, maskEmail, proxyCheck, adapterCheck, anchorCheck, egressCheck, searchCheck, STATUS };
