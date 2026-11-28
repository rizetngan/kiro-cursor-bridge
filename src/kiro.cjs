'use strict';
const { randomUUID, createHash } = require('node:crypto');
const os = require('node:os');
const { request, readJson } = require('./network.cjs');
const { decodeEventStream } = require('./eventstream.cjs');
const { ThinkingSplitter } = require('./thinking.cjs');
const {
  decorateModels, buildThinkingPrefix, buildAdditionalModelRequestFields, parseSchema,
} = require('./model-catalog.cjs');

function regionOf(account, fallback) {
  const region = account.profileArn?.split(':')[3] || account.region || fallback || 'us-east-1';
  if (!/^[a-z]{2}-[a-z]+-\d$/.test(region)) throw new Error('Kiro 区域格式无效。');
  return region;
}

function upstreamError(status, action, reason = '') {
  const detail = ({ 400: '请求格式或模型不受支持', 401: '登录凭据已失效', 403: '账号权限不足或账号受限', 429: '请求频率或账号额度受限' })[status] || '服务或网络暂时不可用';
  const error = new Error(`${action}失败：${detail}（HTTP ${status}）${reason ? '：' + reason : ''}。`);
  error.status = status; error.reason = reason; return error;
}

// Read a short, human-readable reason from an upstream error body instead of discarding it.
// Kiro returns JSON such as {"message":"...","reason":"..."}; only that text is kept (never headers).
async function errorReason(response, limit = 16 * 1024) {
  try {
    const parts = []; let total = 0;
    for await (const chunk of response) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      parts.push(bytes); total += bytes.length;
      if (total >= limit) break;
    }
    const text = Buffer.concat(parts).toString('utf8').trim();
    if (!text) return '';
    let reason = text;
    try {
      const data = JSON.parse(text);
      const message = data.message || data.Message || data.errorMessage || '';
      const code = data.reason || data.__type || data.code || '';
      reason = [message, code && code !== message ? `[${code}]` : ''].filter(Boolean).join(' ') || text;
    } catch { /* plain-text body */ }
    return reason.replace(/\s+/g, ' ').slice(0, 300);
  } catch { return ''; }
}

const hasImages = messages => messages.some(message => Array.isArray(message.images) && message.images.length);
// Replace image attachments with a text note so a retry can still answer the text part.
function withoutImages(messages) {
  return messages.map(message => {
    if (!Array.isArray(message.images) || !message.images.length) return message;
    const { images, ...rest } = message;
    return { ...rest, content: [rest.content, `[${images.length} attached image(s) were rejected by the model service and omitted]`].filter(Boolean).join('\n\n') };
  });
}

function stableUuid(namespace, value) {
  const hex = createHash('sha256').update(String(namespace) + '\n' + String(value)).digest('hex');
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-4' + hex.slice(13, 16) +
    '-8' + hex.slice(17, 20) + '-' + hex.slice(20, 32);
}

function userMessage(message, modelId, tools, current) {
  const context = {};
  if (message.toolResults?.length) context.toolResults = message.toolResults;
  if (current && tools.length) context.tools = tools.map(tool => ({ toolSpecification: {
    name: tool.name, description: tool.description, inputSchema: { json: tool.inputSchema },
  } }));
  const images = Array.isArray(message.images) ? message.images.filter(image => image && image.format && image.bytes) : [];
  return {
    content: message.content || (message.toolResults?.length ? 'Continue using the tool results.' : images.length ? 'Describe the attached image(s).' : 'Continue.'),
    modelId, origin: 'AI_EDITOR',
    ...(images.length ? { images: images.map(image => ({ format: image.format, source: { bytes: image.bytes } })) } : {}),
    ...(Object.keys(context).length ? { userInputMessageContext: context } : {}),
  };
}

function buildPayload(messages, options = {}) {
  const {
    modelId, tools = [], system = '', conversationId = randomUUID(), profileArn = '',
    modelMetadata, thinkingEnabled = false, thinkingEffort, maxTokens, temperature, topP,
  } = options;
  const input = messages.map(message => ({ ...message }));
  if (!input.length) throw new Error('没有可发送的对话内容。');
  if (input[0].role !== 'user') input.unshift({ role: 'user', content: 'Continue the conversation.' });

  const prefixes = [];
  const thinkingPrefix = buildThinkingPrefix(modelMetadata || modelId, { thinkingEnabled, thinkingEffort });
  if (thinkingPrefix) prefixes.push(thinkingPrefix);
  if (system) prefixes.push(`<system_instructions>\n${system}\n</system_instructions>`);
  if (prefixes.length) input[0].content = prefixes.join('\n\n') + '\n\n' + (input[0].content || '');

  if (input.at(-1).role !== 'user') input.push({ role: 'user', content: 'Continue.' });
  // Kiro expects alternating user/assistant messages. Merge same-role messages
  // without dropping tool results or tool-use IDs.
  const alternating = [];
  for (const message of input) {
    const previous = alternating.at(-1);
    if (previous?.role === message.role) {
      previous.content = [previous.content, message.content].filter(Boolean).join('\n\n');
      for (const key of ['toolResults', 'toolUses', 'images']) if (message[key]) previous[key] = [...previous[key] || [], ...message[key]];
    } else alternating.push(message);
  }
  const last = alternating.pop();
  const history = alternating.map(message => message.role === 'user'
    ? { userInputMessage: userMessage(message.images?.length
      ? { ...message, images: undefined, content: [message.content, `[${message.images.length} image(s) were attached earlier]`].filter(Boolean).join('\n\n') }
      : message, modelId, [], false) }
    : { assistantResponseMessage: { content: message.content || '', ...(message.toolUses?.length ? { toolUses: message.toolUses } : {}) } });

  const normalizedMaxTokens = Number(maxTokens ?? modelMetadata?.maxOutputTokens ?? 8192);
  const inferenceConfig = {
    maxTokens: Math.max(1, Math.min(32000, Number.isFinite(normalizedMaxTokens) ? Math.floor(normalizedMaxTokens) : 8192)),
    ...(typeof temperature === 'number' && Number.isFinite(temperature) ? { temperature } : {}),
    ...(typeof topP === 'number' && Number.isFinite(topP) ? { topP } : {}),
  };
  const additionalModelRequestFields = buildAdditionalModelRequestFields(modelMetadata || { id: modelId }, {
    thinkingEnabled, thinkingEffort,
  });
  return {
    conversationState: {
      conversationId: stableUuid('conversation', conversationId),
      agentContinuationId: stableUuid('continuation', conversationId),
      agentTaskType: 'vibe', chatTriggerType: 'MANUAL',
      currentMessage: { userInputMessage: userMessage(last, modelId, tools, true) },
      ...(history.length ? { history } : {}),
    },
    inferenceConfig,
    ...(profileArn ? { profileArn } : {}),
    ...(additionalModelRequestFields ? { additionalModelRequestFields } : {}),
  };
}

function tokenFingerprint(account) {
  return createHash('sha256').update(account.refreshToken || account.accessToken || 'kiro').digest('hex');
}

function catalogHeaders(account) {
  const platform = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';
  const version = 'KiroIDE-0.10.32-' + tokenFingerprint(account);
  return {
    'User-Agent': `aws-sdk-js/1.0.0 ua/2.1 os/${platform}#${os.release()} lang/js md/nodejs#${process.versions.node} api/codewhispererruntime#1.0.0 m/N,E ${version}`,
    'x-amz-user-agent': 'aws-sdk-js/1.0.0 ' + version,
    'x-amzn-kiro-agent-mode': 'vibe',
    'x-amzn-codewhisperer-optout': 'true',
    'amz-sdk-invocation-id': randomUUID(),
    'Accept': 'application/json',
    'Authorization': 'Bearer ' + account.accessToken,
  };
}

function inferenceHeaders(account) {
  return {
    'Authorization': 'Bearer ' + account.accessToken,
    'Content-Type': 'application/json',
    'Accept': 'application/vnd.amazon.eventstream',
    'User-Agent': 'aws-sdk-js/1.0.0 KiroIDE',
    'x-amz-user-agent': 'aws-sdk-js/1.0.0 KiroIDE',
    'x-amzn-kiro-agent-mode': 'vibe',
    'x-amzn-codewhisperer-optout': 'true',
    'amz-sdk-invocation-id': randomUUID(),
    'amz-sdk-request': 'attempt=1; max=3',
  };
}

function controlPlaneHeaders(account, target) {
  return {
    'content-type': 'application/x-amz-json-1.0',
    'x-amz-target': target,
    authorization: 'Bearer ' + account.accessToken,
    'user-agent': `aws-sdk-js/1.0.0 ua/2.1 os/${process.platform} lang/js md/nodejs#${process.versions.node} KiroBridge/0.2.8`,
    'x-amz-user-agent': 'aws-sdk-js/1.0.0 KiroBridge/0.2.8',
    'x-amzn-codewhisperer-optout': 'true',
    'amz-sdk-invocation-id': randomUUID(),
    'amz-sdk-request': 'attempt=1; max=1',
  };
}

class KiroClient {
  constructor(vault, options = {}) {
    this.vault = vault; this.options = options; this.refreshing = new Map(); this.routes = new Map();
    this.request = options.request || request;
    this.log = typeof options.onLog === 'function' ? options.onLog : () => {};
  }
  settings() { return typeof this.options.settings === 'function' ? this.options.settings() : this.options; }
  async account(signal, id) {
    const account = id ? (await this.vault.list()).find(item => item.id === id) : await this.vault.active();
    if (!account) throw new Error('当前会话的账号已被删除。');
    return account.expiresAt && account.expiresAt < Date.now() + 60000 ? this.refresh(account, signal) : account;
  }
  refresh(account, signal) {
    if (this.refreshing.has(account.id)) return this.refreshing.get(account.id);
    const operation = this._refresh(account, signal).finally(() => this.refreshing.delete(account.id));
    this.refreshing.set(account.id, operation); return operation;
  }
  async _refresh(account, signal) {
    const settings = this.settings(), region = regionOf(account, settings.region);
    const oidc = Boolean(account.clientId && account.clientSecret);
    const body = oidc ? { clientId: account.clientId, clientSecret: account.clientSecret, grantType: 'refresh_token', refreshToken: account.refreshToken } : { refreshToken: account.refreshToken };
    const response = await this.request(oidc ? `https://oidc.${region}.amazonaws.com/token` : `https://prod.${region}.auth.desktop.kiro.dev/refreshToken`, {
      headers: { 'content-type': 'application/json' }, body, signal, proxy: settings.proxy, timeout: 30000,
    });
    if (response.statusCode !== 200) { response.resume(); throw upstreamError(response.statusCode, '刷新登录态'); }
    const data = await readJson(response);
    if (!data.accessToken) throw new Error('刷新响应缺少 accessToken，请重新登录 Kiro 后导入。');
    const next = { ...account, accessToken: data.accessToken, refreshToken: data.refreshToken || account.refreshToken,
      profileArn: data.profileArn || account.profileArn,
      expiresAt: Date.now() + Math.max(60, Number(data.expiresIn) || 3600) * 1000 };
    await this.vault.update(next); return next;
  }
  async listModels(signal) {
    let account = await this.account(signal), retried = false;
    const settings = this.settings(), region = regionOf(account, settings.region);
    let lastError;
    for (let authAttempt = 0; authAttempt < 2; authAttempt++) {
      const query = new URLSearchParams({ origin: 'AI_EDITOR', ...(account.profileArn ? { profileArn: account.profileArn } : {}) });
      const routes = [
        { url: `https://q.${region}.amazonaws.com/ListAvailableModels?${query}`, method: 'GET', headers: catalogHeaders(account) },
        { url: `https://codewhisperer.${region}.amazonaws.com/ListAvailableModels?${query}`, method: 'GET', headers: catalogHeaders(account) },
        { url: `https://management.${region}.kiro.dev/`, method: 'POST',
          headers: controlPlaneHeaders(account, 'KiroControlPlaneBearerService.ListAvailableModels'),
          body: { origin: 'AI_EDITOR', ...(account.profileArn ? { profileArn: account.profileArn } : {}) } },
        { url: `https://runtime.${region}.kiro.dev/ListAvailableModels?${query}`, method: 'GET', headers: catalogHeaders(account) },
      ];
      let refreshed = false;
      for (const route of routes) {
        let response;
        try {
          response = await this.request(route.url, {
            method: route.method, headers: route.headers, ...(route.body ? { body: route.body } : {}),
            signal, proxy: settings.proxy, timeout: 30000,
          });
        } catch (error) {
          if (signal?.aborted) throw error;
          lastError = error; continue;
        }
        if (response.statusCode === 401 && !retried) {
          response.resume(); account = await this.refresh(account, signal); retried = true; refreshed = true; break;
        }
        if ([403, 404, 405, 413].includes(response.statusCode) || response.statusCode >= 500) {
          lastError = upstreamError(response.statusCode, '读取模型列表'); response.resume(); continue;
        }
        if (response.statusCode !== 200) { response.resume(); throw upstreamError(response.statusCode, '读取模型列表'); }
        const data = await readJson(response);
        const items = data.models || data.availableModels || data.modelSummaries || [];
        const models = items.map(model => {
          const tokenLimits = model.tokenLimits && typeof model.tokenLimits === 'object' ? model.tokenLimits : {};
          const id = model.modelId || model.id || model.modelName;
          const name = model.modelName || model.name || model.modelId || id;
          return {
            id, name,
            contextWindow: Number(tokenLimits.maxInputTokens || model.contextWindow || model.contextLength || model.inputTokenLimit) || 200000,
            ...(Number(tokenLimits.maxOutputTokens || model.maxOutputTokens) > 0 ? { maxOutputTokens: Number(tokenLimits.maxOutputTokens || model.maxOutputTokens) } : {}),
            ...(Array.isArray(model.supportedInputTypes) ? { supportedInputTypes: model.supportedInputTypes.filter(value => typeof value === 'string') } : {}),
            ...(parseSchema(model.additionalModelRequestFieldsSchema)
              ? { additionalModelRequestFieldsSchema: parseSchema(model.additionalModelRequestFieldsSchema) } : {}),
            ...(typeof model.description === 'string' ? { description: model.description } : {}),
          };
        }).filter(model => typeof model.id === 'string' && model.id.length > 0 && model.id.length < 200);
        if (!models.length) { lastError = new Error('Kiro 没有返回模型列表。'); continue; }
        return decorateModels(models);
      }
      if (!refreshed) break;
    }
    if (lastError) throw lastError;
    throw new Error('Kiro 模型列表暂不可用。请检查账号权限和网络。');
  }
  async *generate(messages, options = {}) {
    const settings = this.settings();
    let account = await this.account(options.signal, options.accountId), retried = false, imagesDropped = false;
    const region = regionOf(account, settings.region);
    const routes = [
      `https://codewhisperer.${region}.amazonaws.com/generateAssistantResponse`,
      `https://q.${region}.amazonaws.com/generateAssistantResponse`,
      `https://runtime.${region}.kiro.dev/generateAssistantResponse`,
    ];
    const preferred = this.routes.get(region);
    const order = preferred === undefined ? [0, 1, 2] : [preferred, ...[0, 1, 2].filter(index => index !== preferred)];
    const build = () => buildPayload(messages, {
      ...options, maxTokens: options.maxTokens ?? options.modelMetadata?.maxOutputTokens ?? 8192,
      profileArn: account.profileArn,
    });
    let payload = build();
    let lastError;
    for (;;) {
      let rebuilt = false;
      for (const index of order) {
        let response;
        try {
          response = await this.request(routes[index], {
            headers: inferenceHeaders(account), body: payload,
            signal: options.signal, proxy: settings.proxy, timeout: 180000,
          });
        } catch (error) {
          if (options.signal?.aborted) throw error;
          lastError = error; continue;
        }
        if (response.statusCode === 401 && !retried) {
          response.resume();
          account = await this.refresh(account, options.signal); retried = true; rebuilt = true;
          payload = build();
          break;
        }
        if (response.statusCode === 429) {
          throw upstreamError(response.statusCode, '模型调用', await errorReason(response));
        }
        if ([403, 404, 413].includes(response.statusCode) || response.statusCode >= 500) {
          lastError = upstreamError(response.statusCode, '模型调用', await errorReason(response)); continue;
        }
        if (response.statusCode !== 200) {
          const reason = await errorReason(response);
          this.log('upstream_rejected', { status: response.statusCode, route: new URL(routes[index]).hostname, reason, images: hasImages(messages) });
          // Image input is the most common cause of a 400 from an otherwise valid request
          // (unsupported model, bad bytes, size). Retry once with the images replaced by a note.
          if (response.statusCode === 400 && !imagesDropped && hasImages(messages)) {
            imagesDropped = true; messages = withoutImages(messages); payload = build(); rebuilt = true;
            this.log('retry_without_images', {});
            break;
          }
          throw upstreamError(response.statusCode, '模型调用', reason);
        }
        let received = false;
        const splitter = new ThinkingSplitter({ enabled: Boolean(options.thinkingEnabled) });
        for await (const event of decodeEventStream(response)) {
          received = true;
          const payload = event.payload;
          if (event.type === 'assistantResponseEvent' && typeof payload.content === 'string') {
            for (const part of splitter.push(payload.content)) yield part;
          }
          else if (event.type === 'reasoningContentEvent' && typeof (payload.text ?? payload.content) === 'string') yield { type: 'thinking', text: payload.text ?? payload.content };
          else if (event.type === 'toolUseEvent') yield { type: 'tool', ...payload };
          else if (/usage|metadata|metering/i.test(event.type)) yield { type: 'usage', data: payload };
        }
        for (const part of splitter.end()) yield part;
        if (!received) throw new Error('Kiro 返回了空事件流。');
        this.routes.set(region, index);
        return;
      }
      if (rebuilt) continue;
      if (lastError) throw lastError;
      throw new Error('Kiro 所有推理入口均不可用。');
    }
  }
}

module.exports = { KiroClient, buildPayload, regionOf, upstreamError, errorReason, withoutImages, stableUuid, catalogHeaders, inferenceHeaders };
