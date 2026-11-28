'use strict';
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');
const { digest } = require('./accounts.cjs');
const { applyFiles } = require('./permissions.cjs');
const START = '/* KIRO_BRIDGE_RUNTIME_START v1 */';
const END = '/* KIRO_BRIDGE_RUNTIME_END v1 */';
const RUNTIME_VERSION = 12;
const MODEL_GETTER = 'getAvailableDefaultModels(){return[...this._availableDefaultModels()]}';
const BRIDGE_GETTER = 'getAvailableDefaultModels(){/* KIRO_BRIDGE_MODEL_GETTER */return globalThis.__kiroBridge?globalThis.__kiroBridge.mergeModels(this,[...this._availableDefaultModels()]):[...this._availableDefaultModels()]}';
// Cursor 3.28+ 的聊天回合默认路由到独立扩展宿主进程（anysphere.cursor-agent-host，
// "managed-local" 拓扑）。该进程不加载 workbench bundle，对 workbench 的任何补丁都
// 拦不到它的请求，服务端以 "AI Model Not Found / Model name is not valid" 拒绝
// kiro-bridge 模型。把 _agentHostEnabled 追加强制为 false 后，会话回落到渲染进程的
// legacy 路径（LegacyAgentHostService → AgentClientService → wrapClient 已拦截的客户端）。
// 缝合是"追加式"的：原始赋值保持不动，仅在其后追加一条覆盖语句，因此可精确剥除。
const AGENT_HOST_ASSIGN = /this\._agentHostEnabled=[^,;]{1,200},/;
const AGENT_HOST_SEAM = '/* KIRO_BRIDGE_AGENT_HOST_OFF */this._agentHostEnabled=!1,';
// Glass（聊天）窗口只运行白名单内的扩展。本扩展不在其中，中转服务只跑在 IDE 窗口，
// 关掉 IDE 后 Glass 窗口的 Kiro 模型就全部断开。白名单在两处生效：扫描过滤（s30）和
// 运行位置检查（extensionRunningLocationTracker 的 isGlass 判断）。两处都派生自同一个
// 基础数组，所以在基础数组里追加本扩展 ID，两道检查同时放行。追加式缝合，可精确剥除。
const EXTENSION_ID = 'local-toolbox.kiro-cursor-bridge';
const GLASS_BASE_LIST = /([\w$]+)=\["anysphere\.cursor-resolver","anysphere\.cursor-always-local",/g;
const GLASS_SEAM_MARK = '/* KIRO_BRIDGE_GLASS_EXTENSION */';
const GLASS_SEAM_TEXT = GLASS_SEAM_MARK + JSON.stringify(EXTENSION_ID) + ',';
// 0.2.13 的旧缝合（只改了扫描过滤），恢复时仍需能识别并剥除。
const LEGACY_GLASS_SEAM = /\/\* KIRO_BRIDGE_GLASS_EXTENSION \*\/[\w$]+\.add\("local-toolbox\.kiro-cursor-bridge"\);/g;
// 0.4 本地循环缝合（austin 式）：Cursor 自带完整的本地 Agent 路径（cursor-local-agent-runtime），
// 只是被构建开关 localMode:!1 关闭。两处“纯插入”缝合：
//   local_run      在 AgentClientService.run 的 localMode 判断后追加“选中 Kiro 模型时也走本地”；
//   local_provider 在 getLocalAgentProviderConfig 中让 Kiro 模型的 apiKey/baseUrl 指向本机网关。
// 插入内容被一对标记包住，剥除即恢复原文。两处必须同时命中，否则都不打（退回旧的 Run 中转）。
const SEAM_START = id => `/* KIRO_BRIDGE_SEAM:${id} */`;
const SEAM_END = '/* KIRO_BRIDGE_SEAM_END */';
const SEAM_PATTERN = /\/\* KIRO_BRIDGE_SEAM:[a-z_]+ \*\/[\s\S]*?\/\* KIRO_BRIDGE_SEAM_END \*\//g;
const RUN_METHOD = /async run\(([\w$]+(?:,[\w$]+){10})\)\{const [\w$]+=[\w$]+\([\w$]+,\{isRunningInTest:[^]{0,200}?releaseAfterSend\(([\w$]+)\.conversationId\),([\w$]+)\.localMode\)\{/g;
const PROVIDER_METHOD = /async getLocalAgentProviderConfig\(([\w$]+),([\w$]+)\)\{[^]{0,900}?modelProvidedApiKey:([\w$]+)\?\.apiKey,modelProvidedBaseUrl:\3\?\.baseUrl/g;
function localLoopSeams(source) {
  const runs = [...source.matchAll(RUN_METHOD)], providers = [...source.matchAll(PROVIDER_METHOD)];
  if (runs.length !== 1 || providers.length !== 1) return { ok: false, runs: runs.length, providers: providers.length };
  const run = runs[0], params = run[1].split(','), options = run[2];
  // run(e,t,i,n,...,u)：第 4 个参数是 modelDetails，最后一个是 runOptions（含 requestedModel）。
  if (options !== params[10]) return { ok: false, runs: 1, providers: 1 };
  const runAt = run.index + run[0].length - 2; // 指向 localMode 之后的 ")"，插入后成为 localMode||…)
  const runText = SEAM_START('local_run') + `||globalThis.__kiroBridge?.localRun?.(${params[3]},${options})` + SEAM_END;
  const provider = providers[0], [, details, runOptions, credentials] = provider;
  const keyAt = provider.index + provider[0].indexOf(`modelProvidedApiKey:${credentials}`) + 'modelProvidedApiKey:'.length;
  const baseAt = provider.index + provider[0].lastIndexOf(`modelProvidedBaseUrl:${credentials}`) + 'modelProvidedBaseUrl:'.length;
  const keyText = SEAM_START('local_key') + `globalThis.__kiroBridge?.localProvider?.(${details},${runOptions})?.apiKey??` + SEAM_END;
  const baseText = SEAM_START('local_base') + `globalThis.__kiroBridge?.localProvider?.(${details},${runOptions})?.baseUrl??` + SEAM_END;
  // 从后往前插入，前面的偏移不受影响。
  const inserts = [[runAt, runText], [keyAt, keyText], [baseAt, baseText]].sort((a, b) => b[0] - a[0]);
  return { ok: true, apply(text) { for (const [at, value] of inserts) text = text.slice(0, at) + value + text.slice(at); return text; } };
}
const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' && (process.platform === 'win32'
  ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));

async function atomicWrite(file, bytes) {
  const temporary = file + '.kiro-' + randomBytes(6).toString('hex') + '.tmp';
  const stat = await fs.stat(file).catch(() => undefined);
  try {
    await fs.writeFile(temporary, bytes, { mode: stat?.mode || 0o600 });
    await fs.rename(temporary, file);
  } catch (error) { await fs.unlink(temporary).catch(() => {}); throw error; }
}

function patchSource(source, renderer, config) {
  if (source.includes(START)) throw new Error('已经存在 Kiro Bridge 适配，请先恢复再重新启用。');
  const marker = source.indexOf('"promise-client.js"');
  if (marker < 0) throw new Error('此 Cursor 版本没有识别到模型客户端入口，未修改任何程序文件。');
  const candidates = [...source.matchAll(/function ([\w$]+)\(([\w$]+),([\w$]+)\)\{return ([\w$]+)\(\2,\3\)\}/g)]
    .filter(match => match.index < marker && match.index > marker - 6000);
  if (candidates.length !== 1) throw new Error('Cursor 客户端结构存在歧义，已停止适配，未修改程序文件。');
  const match = candidates[0], [, name, service, transport, factory] = match;
  const replacement = `function ${name}(${service},${transport}){const __kcbClient=${factory}(${service},${transport});return globalThis.__kiroBridge?globalThis.__kiroBridge.wrapClient(__kcbClient,${service}):__kcbClient}`;
  const typeCases = ['UserMessage', 'ConversationStep', 'ConversationTurnStructure'].map(type => {
    // 不同 bundle 的 protobuf 构造器变量不同（desktop 为 E，glass 为 P 等），不能写死。
    const pattern = new RegExp('([\\w$]+)=([\\w$]+)\\.makeMessageType\\("agent\\.v1\\.' + type + '"', 'g');
    const matches = [...source.matchAll(pattern)];
    if (matches.length !== 1) throw new Error('未识别到 Cursor 原生会话存储类型：' + type + '。未修改文件。');
    return `case ${JSON.stringify(type)}:return ${matches[0][1]};`;
  });
  const runtime = renderer.replace('__KIRO_BRIDGE_CONFIG__', JSON.stringify(config)) +
    `\nglobalThis.__kiroBridge.nativeType=function(name){switch(name){${typeCases.join('')}default:throw new Error("Unsupported native type")}};`;
  if (source.split(MODEL_GETTER).length !== 2) throw new Error('未识别到唯一的聊天模型目录入口，未修改文件。');
  let body = (source.slice(0, match.index) + replacement + source.slice(match.index + match[0].length)).replace(MODEL_GETTER, BRIDGE_GETTER);
  // Agent Host 缝合：可选——旧版 Cursor 没有该赋值点时跳过（其会话本就走在渲染进程）。
  const assignments = body.match(new RegExp(AGENT_HOST_ASSIGN.source, 'g')) || [];
  if (assignments.length > 1) throw new Error('Agent Host 开关结构存在歧义，已停止适配，未修改程序文件。');
  if (assignments.length === 1) body = body.replace(AGENT_HOST_ASSIGN, text => text + AGENT_HOST_SEAM);
  // Glass 扩展白名单缝合：旧版 Cursor 没有该名单时跳过。
  const lists = [...body.matchAll(GLASS_BASE_LIST)];
  if (lists.length > 1) throw new Error('Glass 扩展白名单结构存在歧义，已停止适配，未修改程序文件。');
  if (lists.length === 1) {
    const at = lists[0].index + lists[0][0].indexOf('[') + 1;
    body = body.slice(0, at) + GLASS_SEAM_TEXT + body.slice(at);
  }
  // 本地循环缝合：可选——结构不唯一时跳过，会话退回旧的 Run 中转路径。
  const seams = localLoopSeams(body);
  if (seams.ok) body = seams.apply(body);
  const patched = START + '\n' + runtime + '\n' + END + '\n' + body;
  return { patched, originalFactory: match[0], replacement, factoryName: name,
    agentHostSeam: assignments.length === 1, glassExtensionSeam: lists.length === 1, localLoopSeam: seams.ok };
}

// 锚点计数：统计适配依赖的每个 Cursor 内部结构在 bundle 中出现了几次。Cursor 更新后
// 适配失败时，用它定位是哪个锚点消失（0 次）或出现歧义（多于 1 次）。原始和已适配的
// bundle 都能统计：已被本扩展改写的位置按“已适配”计入，不会被误报为缺失。
const NATIVE_TYPES = ['UserMessage', 'ConversationStep', 'ConversationTurnStructure'];
const WRAPPED_FACTORY = /function ([\w$]+)\(([\w$]+),([\w$]+)\)\{const __kcbClient=([\w$]+)\(\2,\3\);return globalThis\.__kiroBridge\?globalThis\.__kiroBridge\.wrapClient\(__kcbClient,\2\):__kcbClient\}/g;
const countOf = (text, pattern) => typeof pattern === 'string' ? text.split(pattern).length - 1 : (text.match(pattern) || []).length;
function anchorCounts(source) {
  const boundary = source.startsWith(START) ? source.indexOf(END) : -1;
  const body = boundary >= 0 ? source.slice(boundary + END.length) : source;
  const marker = body.indexOf('"promise-client.js"');
  const factory = marker < 0 ? 0 : [...body.matchAll(/function ([\w$]+)\(([\w$]+),([\w$]+)\)\{return ([\w$]+)\(\2,\3\)\}/g)]
    .filter(match => match.index < marker && match.index > marker - 6000).length;
  const agentSeams = countOf(body, AGENT_HOST_SEAM), glassSeams = countOf(body, GLASS_SEAM_TEXT);
  const anchors = [
    { id: 'promise_client', label: '模型客户端入口', required: true, legacy: true, count: countOf(body, '"promise-client.js"'), patched: 0 },
    { id: 'client_factory', label: 'gRPC 客户端工厂', required: true, legacy: true, count: factory, patched: countOf(body, WRAPPED_FACTORY) },
    { id: 'model_getter', label: '聊天模型目录', required: true, count: countOf(body, MODEL_GETTER), patched: countOf(body, BRIDGE_GETTER) },
    ...NATIVE_TYPES.map(type => ({ id: 'type_' + type, label: '会话存储类型 ' + type, required: true, legacy: true,
      count: countOf(body, new RegExp('[\\w$]+=[\\w$]+\\.makeMessageType\\("agent\\.v1\\.' + type + '"', 'g')), patched: 0 })),
    // 赋值正则也会命中缝合本身，所以原始计数要减去缝合次数。
    // 追加式缝合：原赋值保留在原处，缝合紧跟其后，所以已适配时是“1 处原始 + 1 处缝合”。
    { id: 'agent_host', label: 'Agent Host 开关', required: false, appended: true,
      count: countOf(body, new RegExp(AGENT_HOST_ASSIGN.source, 'g')) - agentSeams, patched: agentSeams },
    { id: 'glass_list', label: 'Glass 扩展白名单', required: false, count: countOf(body, new RegExp(GLASS_BASE_LIST.source, 'g')), patched: glassSeams },
    // 0.4 本地循环：已适配时统计缝合数（3 处），未适配时统计两处结构是否唯一。
    (() => {
      const seams = countOf(body, SEAM_PATTERN);
      const clean = body.replace(SEAM_PATTERN, '');
      const probe = localLoopSeams(clean);
      return { id: 'local_loop', label: '原生本地 Agent 循环', required: false,
        // 可选锚点：结构缺失只表示跳过（退回旧 Run 中转），不算失败；缝合残缺（非 0/3 处）才算失败。
        count: probe.ok ? 1 : 0, patched: seams ? 1 : 0, seamCount: seams,
        okOverride: seams === 3 ? probe.ok : seams === 0 };
    })(),
    // 只用于说明，不参与适配：有这个类型的 Cursor 才有原生的“Task Models”子代理模型下拉框。
    { id: 'subagent_override', label: '子代理模型设置（Task Models）', required: false, informational: true,
      count: countOf(body, 'makeMessageType("agent.v1.SubagentModelOverride"'), patched: 0 },
  ];
  const judge = (anchor, required) => {
    const total = anchor.count + anchor.patched;
    if (anchor.okOverride !== undefined) return anchor.okOverride;
    if (anchor.appended) return anchor.count <= 1 && anchor.patched <= anchor.count;
    return required ? total === 1 : total <= 1;
  };
  for (const anchor of anchors) anchor.ok = judge(anchor, anchor.required);
  // 0.4.3: the legacy gRPC seam group only exists to keep the old Run relay alive. Once the native
  // local loop is installed the workbench never calls agent.v1.AgentService directly, so a Cursor
  // release that reshapes that factory should not block the whole install. Gate on "loop actually
  // sewn in" (3 seams), not on "loop structure recognised" — before install the probe reports ok for
  // a build that simply has no loop yet, and downgrading there would let an unusable install through.
  const localLoopInstalled = (anchors.find(anchor => anchor.id === 'local_loop').seamCount || 0) === 3;
  if (localLoopInstalled) for (const anchor of anchors) if (anchor.legacy) anchor.ok = judge(anchor, false);
  for (const anchor of anchors) delete anchor.okOverride;
  return { adapter: boundary >= 0, ok: anchors.every(anchor => anchor.ok), anchors, localLoop: localLoopInstalled };
}

// Cursor 3.x 有两套并存的渲染入口：
//   workbench.desktop.main.js —— 经典编辑器窗口（窗口配置 glass !== true）
//   workbench.glass.main.js  —— Glass 窗口（窗口配置 glass === true，新 UI 默认入口）
// 两份 bundle 是各自独立的模块图，各有一份 gRPC 客户端工厂、模型目录 getter
// 和 agent.v1 会话存储类型。只补 desktop 时 Glass 窗口里的会话会直连官方后端，
// 被 Cursor 服务端以 "AI Model Not Found / Unknown model ID" 拒绝。
const TARGET_SPECS = [
  { key: 'vs/workbench/workbench.desktop.main.js', file: 'workbench.desktop.main.js', kind: 'workbench',
    backup: 'workbench.original.js', next: 'workbench.next.js', beforeRestore: 'workbench.before-restore.js', checksummed: true },
  { key: 'vs/workbench/workbench.glass.main.js', file: 'workbench.glass.main.js', kind: 'glass',
    backup: 'glass.original.js', next: 'glass.next.js', beforeRestore: 'glass.before-restore.js', checksummed: false },
];

class Compatibility {
  constructor(appRoot, storagePath, rendererPath, options = {}) {
    this.appRoot = appRoot; this.storagePath = storagePath; this.rendererPath = rendererPath;
    this.workbench = path.join(appRoot, 'out', 'vs', 'workbench', 'workbench.desktop.main.js');
    this.glass = path.join(appRoot, 'out', 'vs', 'workbench', 'workbench.glass.main.js');
    this.product = path.join(appRoot, 'product.json');
    this.journal = path.join(storagePath, 'compatibility.json');
    this.options = options; this.busy = false;
    // 只适配实际存在的 bundle；旧版 Cursor 没有 glass 文件时自动退回单文件。
    this.targets = TARGET_SPECS.filter(spec => fsSync.existsSync(path.join(appRoot, 'out', 'vs', 'workbench', spec.file)))
      .map(spec => ({ ...spec, path: path.join(appRoot, 'out', 'vs', 'workbench', spec.file) }));
  }
  // 统一旧版（schema 1，仅 desktop 单条记录）与新版（schema 2，targets 数组）的日志结构。
  normalizeJournal(journal) {
    if (!journal || typeof journal !== 'object') return undefined;
    if (journal.schema >= 2 && Array.isArray(journal.targets)) return journal;
    if (typeof journal.workbench !== 'string') return undefined;
    return { ...journal, targets: [{ file: journal.workbench, kind: 'workbench',
      originalHash: journal.originalHash, patchedHash: journal.patchedHash, backupFile: 'workbench.original.js' }] };
  }
  runtimeVersionOf(journal, sources) {
    // 磁盘上实际注入的运行块是准绳；日志字段只是没有注入块时的回退。
    const runtimeBlock = sources.find(item => item.adapter);
    if (runtimeBlock) {
      const match = runtimeBlock.source.slice(runtimeBlock.source.indexOf(START), runtimeBlock.source.indexOf(END)).match(/version:\s*(\d+)/);
      if (match) return Number(match[1]);
    }
    return Number.isFinite(journal?.runtimeVersion) ? journal.runtimeVersion : 0;
  }
  async status() {
    const packageJson = JSON.parse(await fs.readFile(path.join(this.appRoot, 'package.json'), 'utf8'));
    let journal; try { journal = this.normalizeJournal(JSON.parse(await fs.readFile(this.journal, 'utf8'))); } catch {}
    const sources = []; let hasAdapter = false;
    for (const target of this.targets) {
      const source = await fs.readFile(target.path, 'utf8');
      const adapter = source.includes(START);
      if (adapter) hasAdapter = true;
      sources.push({ target, source, adapter });
    }
    const productBytes = await fs.readFile(this.product);
    const productOk = Boolean(journal && digest(productBytes) === journal.patchedProductHash);
    const entries = sources.map(item => {
      const entry = journal?.targets?.find(candidate => samePath(candidate.file, item.target.path));
      return { ...item, journaled: Boolean(entry), complete: Boolean(entry && digest(item.source) === entry.patchedHash) };
    });
    const allComplete = entries.length > 0 && entries.every(entry => entry.complete);
    const desktop = entries.find(entry => entry.target.kind === 'workbench');
    const glass = entries.find(entry => entry.target.kind === 'glass');
    // 旧版日志：desktop 已适配且完好、glass 从未适配（或不存在）——这是 0.2.8 及更早版本的正常状态。
    const legacyComplete = journal?.schema === 1 && Boolean(desktop?.complete) && productOk && !glass?.adapter;
    const currentComplete = journal?.schema >= 2 && allComplete && productOk;
    const complete = Boolean(currentComplete || legacyComplete);
    const runtimeVersion = this.runtimeVersionOf(journal, sources);
    const upgradeRequired = Boolean(complete && runtimeVersion < RUNTIME_VERSION);
    return { patched: complete && !upgradeRequired, hasAdapter, repairRequired: hasAdapter && !complete,
      upgradeRequired, runtimeVersion, version: packageJson.version, workbench: this.workbench,
      glass: this.glass, targets: this.targets.map(target => target.path) };
  }
  // 只读：统计每个 bundle 的锚点，不修改任何文件。
  async anchors() {
    const results = [];
    for (const target of this.targets) {
      const source = await fs.readFile(target.path, 'utf8');
      results.push({ kind: target.kind, file: target.file, ...anchorCounts(source) });
    }
    return results;
  }
  async plan(config) {
    const renderer = await fs.readFile(this.rendererPath, 'utf8');
    const targetPlans = [];
    for (const target of this.targets) {
      const source = await fs.readFile(target.path, 'utf8');
      const data = patchSource(source, renderer, config);
      targetPlans.push({ ...target, source, patched: data.patched,
        originalHash: digest(source), patchedHash: digest(data.patched) });
    }
    const productBytes = await fs.readFile(this.product);
    const product = JSON.parse(productBytes.toString('utf8'));
    const desktop = targetPlans.find(item => item.kind === 'workbench');
    let patchedProduct = productBytes;
    if (desktop && product.checksums && Object.hasOwn(product.checksums, desktop.key)) {
      product.checksums[desktop.key] = createHash('sha256').update(desktop.patched).digest('base64').replace(/=+$/, '');
      patchedProduct = Buffer.from(JSON.stringify(product, null, '\t'));
    }
    return { targets: targetPlans, productBytes, patchedProduct,
      productHash: digest(productBytes), patchedProductHash: digest(patchedProduct),
      files: [...targetPlans.map(item => item.path), ...(patchedProduct.equals(productBytes) ? [] : [this.product])] };
  }
  async install(plan) {
    if (this.busy) throw new Error('正在处理接入文件，请等待当前操作完成。');
    this.busy = true;
    let transaction, keepTransaction = false;
    try {
      for (const target of plan.targets) {
        if (digest(await fs.readFile(target.path)) !== target.originalHash) throw new Error('Cursor 文件在检查后发生变化，已停止。请重新启用。');
      }
      if (digest(await fs.readFile(this.product)) !== plan.productHash) throw new Error('Cursor 版本文件在检查后发生变化，已停止。');
      const backup = path.join(this.storagePath, 'backups', plan.targets[0].originalHash);
      await fs.mkdir(backup, { recursive: true });
      for (const target of plan.targets) {
        await fs.writeFile(path.join(backup, target.backup), target.source, { flag: 'wx' }).catch(error => { if (error.code !== 'EEXIST') throw error; });
      }
      await fs.writeFile(path.join(backup, 'product.original.json'), plan.productBytes, { flag: 'wx' }).catch(error => { if (error.code !== 'EEXIST') throw error; });
      const journal = { schema: 2, runtimeVersion: RUNTIME_VERSION, product: this.product, backup,
        targets: plan.targets.map(target => ({ file: target.path, kind: target.kind, key: target.key,
          originalHash: target.originalHash, patchedHash: target.patchedHash, backupFile: target.backup })),
        productHash: plan.productHash, patchedProductHash: plan.patchedProductHash, state: 'prepared' };
      await fs.mkdir(this.storagePath, { recursive: true });
      await fs.writeFile(this.journal, JSON.stringify(journal, null, 2), { mode: 0o600 });
      transaction = await this.createTransaction();
      const files = [];
      for (const target of plan.targets) {
        const nextPath = path.join(transaction, target.next);
        await fs.writeFile(nextPath, target.patched, { mode: 0o600 });
        files.push({ target: target.path, beforePath: path.join(backup, target.backup), beforeHash: target.originalHash, afterPath: nextPath, afterHash: target.patchedHash });
      }
      if (!plan.patchedProduct.equals(plan.productBytes)) {
        const nextProduct = path.join(transaction, 'product.next.json');
        await fs.writeFile(nextProduct, plan.patchedProduct, { mode: 0o600 });
        files.push({ target: this.product, beforePath: path.join(backup, 'product.original.json'), beforeHash: plan.productHash, afterPath: nextProduct, afterHash: plan.patchedProductHash });
      }
      try {
        const result = await applyFiles({ appRoot: this.appRoot, storagePath: this.storagePath, transactionPath: transaction,
          files, operation: 'install', allowElevation: this.options.allowElevation, onProgress: this.options.onProgress, onEvent: this.options.onEvent });
        for (const target of plan.targets) if (digest(await fs.readFile(target.path)) !== target.patchedHash) throw new Error('写入后完整性验证失败。');
        if (digest(await fs.readFile(this.product)) !== plan.patchedProductHash) throw new Error('写入后完整性验证失败。');
        journal.permissionMode = result.permissionMode;
        journal.state = 'installed'; await atomicWrite(this.journal, JSON.stringify(journal, null, 2));
      } catch (error) {
        keepTransaction = Boolean(error.restoreRequired);
        journal.state = keepTransaction ? 'restore_required' : 'not_completed';
        if (keepTransaction) journal.pendingTransaction = transaction;
        await atomicWrite(this.journal, JSON.stringify(journal, null, 2));
        throw error;
      }
    } finally {
      if (transaction && !keepTransaction) await this.cleanTransaction(transaction);
      this.busy = false; this.options.onProgress?.('');
    }
  }
  async restore() {
    if (this.busy) throw new Error('正在处理接入文件，请等待当前操作完成。');
    this.busy = true;
    let transaction, keepTransaction = false;
    try {
      let raw;
      try { raw = JSON.parse(await fs.readFile(this.journal, 'utf8')); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        raw = await this.recoverJournal();
        if (!raw) return false;
      }
      const journal = this.normalizeJournal(raw);
      if (!samePath(journal.product, this.product)) throw new Error('备份属于另一处 Cursor 安装，未执行恢复。');
      const entries = [];
      for (const target of journal.targets) {
        const current = await fs.readFile(target.file).catch(() => undefined);
        if (!current) continue; // 目标 bundle 已随 Cursor 更新消失，无需恢复。
        entries.push({ ...target, current, currentHash: digest(current) });
      }
      const productBytes = await fs.readFile(this.product);
      const productHash = digest(productBytes);
      const allOriginal = entries.every(entry => entry.currentHash === entry.originalHash);
      if (allOriginal && (productHash === journal.productHash || productHash === journal.patchedProductHash)) return false;
      // 校验备份与当前状态；无法安全识别的改动一律拒绝覆盖。
      for (const entry of entries) {
        const original = await fs.readFile(path.join(journal.backup, entry.backupFile));
        if (digest(original) !== entry.originalHash) throw new Error('原始备份校验失败，未恢复。');
        if (entry.currentHash !== entry.patchedHash && entry.currentHash !== entry.originalHash) {
          if (!entry.current.toString('utf8').includes(START)) continue; // App 更新替换了该 bundle。
          throw new Error('Cursor 文件已被其他程序修改。为保护这些修改，未自动覆盖，请查看备份目录。');
        }
      }
      if (productHash !== journal.patchedProductHash && productHash !== journal.productHash) throw new Error('Cursor 版本清单已发生变化，未覆盖。');
      transaction = await this.createTransaction();
      const files = [];
      for (const entry of entries) {
        if (entry.currentHash === entry.originalHash) continue;
        const beforePath = path.join(transaction, entry.kind === 'glass' ? 'glass.before-restore.js' : 'workbench.before-restore.js');
        await fs.writeFile(beforePath, entry.current, { mode: 0o600 });
        files.push({ target: entry.file, beforePath, beforeHash: entry.currentHash, afterPath: path.join(journal.backup, entry.backupFile), afterHash: entry.originalHash });
      }
      if (productHash !== journal.productHash) {
        const beforePath = path.join(transaction, 'product.before-restore.json'); await fs.writeFile(beforePath, productBytes, { mode: 0o600 });
        files.push({ target: this.product, beforePath, beforeHash: productHash, afterPath: path.join(journal.backup, 'product.original.json'), afterHash: journal.productHash });
      }
      if (!files.length) return false;
      try {
        const result = await applyFiles({ appRoot: this.appRoot, storagePath: this.storagePath, transactionPath: transaction,
          files, operation: 'restore', allowElevation: this.options.allowElevation, onProgress: this.options.onProgress, onEvent: this.options.onEvent });
        journal.permissionMode = result.permissionMode;
      } catch (error) { keepTransaction = Boolean(error.restoreRequired); throw error; }
      for (const entry of entries) {
        if (fsSync.existsSync(entry.file) && digest(await fs.readFile(entry.file)) !== entry.originalHash) throw new Error('原始文件恢复后校验失败。');
      }
      if (digest(await fs.readFile(this.product)) !== journal.productHash) throw new Error('原始文件恢复后校验失败。');
      journal.state = 'restored'; await atomicWrite(this.journal, JSON.stringify(journal, null, 2));
      return true;
    } finally {
      if (transaction && !keepTransaction) await this.cleanTransaction(transaction);
      this.busy = false; this.options.onProgress?.('');
    }
  }
  // 从单个 bundle 源码中剥除本扩展的适配块，返回原始内容。
  recoverSource(target, current) {
    const boundary = current.indexOf(END + '\n');
    if (!current.startsWith(START + '\n') || boundary < 0 || current.indexOf(END, boundary + END.length) !== -1) {
      throw new Error('接入代码结构无法安全识别，未执行恢复。请保留当前安装文件和扩展日志。');
    }
    const tail = current.slice(boundary + END.length + 1);
    const pattern = /function ([\w$]+)\(([\w$]+),([\w$]+)\)\{const __kcbClient=([\w$]+)\(\2,\3\);return globalThis\.__kiroBridge\?globalThis\.__kiroBridge\.wrapClient\(__kcbClient,\2\):__kcbClient\}/g;
    const matches = [...tail.matchAll(pattern)];
    if (matches.length !== 1 || tail.includes(START)) throw new Error('未找到唯一的接入恢复入口，未改写 Cursor。');
    const match = matches[0];
    const originalFactory = `function ${match[1]}(${match[2]},${match[3]}){return ${match[4]}(${match[2]},${match[3]})}`;
    let clean = tail.slice(0, match.index) + originalFactory + tail.slice(match.index + match[0].length);
    // 证明这次转换只影响被识别的工厂包装与运行时块。
    const roundTrip = current.slice(0, boundary + END.length + 1) + clean.slice(0, match.index) + match[0] + clean.slice(match.index + originalFactory.length);
    if (roundTrip !== current || clean.includes(START)) throw new Error('恢复候选校验失败，未改写 Cursor。');
    if (clean.includes('KIRO_BRIDGE_MODEL_GETTER')) {
      if (clean.split(BRIDGE_GETTER).length !== 2) throw new Error('聊天模型目录适配结构不完整，未改写 Cursor。');
      clean = clean.replace(BRIDGE_GETTER, MODEL_GETTER);
    }
    if (clean.includes('KIRO_BRIDGE_SEAM:')) {
      const seams = clean.match(SEAM_PATTERN) || [];
      if (seams.length !== 3) throw new Error('本地循环缝合结构不完整，未改写 Cursor。');
      clean = clean.replace(SEAM_PATTERN, '');
    }
    if (clean.includes(AGENT_HOST_SEAM)) {
      if (clean.split(AGENT_HOST_SEAM).length !== 2) throw new Error('Agent Host 缝合结构不完整，未改写 Cursor。');
      clean = clean.replace(AGENT_HOST_SEAM, '');
    }
    if (clean.includes(GLASS_SEAM_MARK)) {
      if (clean.split(GLASS_SEAM_MARK).length !== 2) throw new Error('Glass 扩展白名单缝合结构不完整，未改写 Cursor。');
      if (clean.includes(GLASS_SEAM_TEXT)) clean = clean.replace(GLASS_SEAM_TEXT, '');
      else {
        const legacy = clean.match(LEGACY_GLASS_SEAM) || [];
        if (legacy.length !== 1) throw new Error('Glass 扩展白名单缝合结构不完整，未改写 Cursor。');
        clean = clean.replace(legacy[0], '');
      }
    }
    return clean;
  }
  async recoverJournal() {
    const recovered = [];
    for (const target of this.targets) {
      const current = await fs.readFile(target.path, 'utf8').catch(() => undefined);
      if (!current?.includes(START)) continue;
      const clean = this.recoverSource(target, current);
      recovered.push({ target, current, clean, originalHash: digest(clean), patchedHash: digest(current) });
    }
    if (!recovered.length) return undefined;
    const productBytes = await fs.readFile(this.product);
    const product = JSON.parse(productBytes.toString('utf8'));
    const desktop = recovered.find(item => item.target.kind === 'workbench');
    let cleanProduct = productBytes;
    if (desktop && product.checksums && Object.hasOwn(product.checksums, desktop.target.key)) {
      const checksum = value => createHash('sha256').update(value).digest('base64').replace(/=+$/, '');
      if (product.checksums[desktop.target.key] !== checksum(desktop.current)) throw new Error('Cursor 校验清单与当前文件不一致，未自动恢复。');
      product.checksums[desktop.target.key] = checksum(desktop.clean);
      cleanProduct = Buffer.from(JSON.stringify(product, null, '\t'));
    }
    const backup = path.join(this.storagePath, 'backups', 'recovered-' + digest(recovered[0].clean));
    await fs.mkdir(backup, { recursive: true });
    for (const item of recovered) {
      await fs.writeFile(path.join(backup, item.target.backup), item.clean);
      await fs.writeFile(path.join(backup, item.target.beforeRestore), item.current);
    }
    await fs.writeFile(path.join(backup, 'product.original.json'), cleanProduct);
    await fs.writeFile(path.join(backup, 'product.before-recovery.json'), productBytes);
    const journal = { schema: 2, runtimeVersion: RUNTIME_VERSION, product: this.product, backup,
      targets: recovered.map(item => ({ file: item.target.path, kind: item.target.kind, key: item.target.key,
        originalHash: item.originalHash, patchedHash: item.patchedHash, backupFile: item.target.backup })),
      productHash: digest(cleanProduct), patchedProductHash: digest(productBytes), state: 'restore_required', recovered: true };
    await atomicWrite(this.journal, JSON.stringify(journal, null, 2));
    this.options.onEvent?.('recovery_journal_rebuilt', { reversible: true, bundles: recovered.length });
    return journal;
  }
  async createTransaction() {
    const root = path.join(this.storagePath, 'transactions'); await fs.mkdir(root, { recursive: true });
    const folder = path.join(root, randomBytes(16).toString('hex')); await fs.mkdir(folder, { mode: 0o700 }); return folder;
  }
  async cleanTransaction(folder) {
    const root = path.resolve(this.storagePath, 'transactions'), target = path.resolve(folder);
    if (!target.startsWith(root + path.sep) || !/^[a-f0-9]{32}$/.test(path.basename(target))) throw new Error('事务清理路径不正确。');
    await fs.rm(target, { recursive: true, force: true }).catch(() => {});
  }
}
module.exports = { Compatibility, patchSource, anchorCounts, localLoopSeams, SEAM_PATTERN, atomicWrite, START, END, RUNTIME_VERSION, TARGET_SPECS, AGENT_HOST_SEAM, GLASS_SEAM_MARK, GLASS_SEAM_TEXT, EXTENSION_ID };
