/* Kiro Bridge renderer adapter. No Kiro credentials are stored here. */
(function installKiroBridge(config) {
  'use strict';
  const prefix = 'kiro-bridge/';
  let catalogue, catalogueAt = 0;
  const active = new Set();
  const json = value => value?.toJson ? value.toJson({ emitDefaultValues: false }) : value;

  function runRequestOf(value) {
    if (value?.runRequest) return value.runRequest;
    if (value?.message?.case === 'runRequest') return value.message.value;
    if (value?.message?.runRequest) return value.message.runRequest;
    return undefined;
  }
  function modelIds(run) {
    return [
      run?.requestedModel?.modelId,
      run?.modelDetails?.modelId,
      run?.modelDetails?.displayModelId,
      run?.requestedModel?.displayModelId,
      run?.requestedModel?.serverModelName,
    ].filter(value => typeof value === 'string' && value.length > 0);
  }
  function isCustom(value) {
    const run = runRequestOf(value);
    return modelIds(run).some(id => id.startsWith(prefix));
  }
  function resolveModelSelection(modelId, models = []) {
    let raw = String(modelId || '').trim();
    if (raw.startsWith(prefix)) raw = raw.slice(prefix.length);
    const bracket = /^(.*)\[([^\]]+)\]$/.exec(raw);
    const parsedParameters = [];
    if (bracket) {
      raw = bracket[1];
      for (const pair of bracket[2].split(',')) {
        const split = pair.indexOf('=');
        if (split > 0) parsedParameters.push({ id: pair.slice(0, split).trim(), value: pair.slice(split + 1).trim() });
      }
    }
    for (const model of models) {
      const variant = (model.variants || []).find(item => item.id === raw);
      if (variant) return { model, variant, parameters: parsedParameters };
      if (model.id === raw) return {
        model, variant: { id: model.id, label: '', thinking: false, agentic: false }, parameters: parsedParameters,
      };
    }
    const suffixes = [
      ['-thinking-agentic', { thinking: true, agentic: true }],
      ['-agentic', { thinking: false, agentic: true }],
      ['-thinking', { thinking: true, agentic: false }],
    ];
    for (const [suffix, flags] of suffixes) if (raw.endsWith(suffix)) {
      return { model: { id: raw.slice(0, -suffix.length), name: raw.slice(0, -suffix.length) },
        variant: { id: raw, label: '', ...flags }, parameters: parsedParameters };
    }
    return { model: { id: raw, name: raw }, variant: { id: raw, label: '', thinking: false, agentic: false }, parameters: parsedParameters };
  }
  function sanitizeParameters(parameters, fallback = []) {
    const source = Array.isArray(parameters) && parameters.length ? parameters : fallback;
    return source.filter(item => item && typeof item.id === 'string' &&
      ['string', 'number', 'boolean'].includes(typeof item.value))
      .map(item => ({ id: item.id, value: item.value }));
  }
  // Accepts both JSON ({ model | inherit | disabled }) and message ({ selection: { case, value } }) shapes.
  function sanitizeOverride(item) {
    const subagentType = typeof item?.subagentType === 'string' ? item.subagentType : '';
    if (!subagentType) return undefined;
    const selection = item.selection?.case ? item.selection : item.model ? { case: 'model', value: item.model }
      : item.inherit ? { case: 'inherit' } : item.disabled ? { case: 'disabled' } : undefined;
    if (selection?.case === 'inherit') return { subagentType, inherit: true };
    if (selection?.case === 'disabled') return { subagentType, disabled: true };
    if (selection?.case === 'model' && typeof selection.value?.modelId === 'string') {
      return { subagentType, model: { modelId: selection.value.modelId, parameters: sanitizeParameters(selection.value.parameters) } };
    }
    return undefined;
  }
  function sanitizeRun(value, models = []) {
    const run = runRequestOf(value);
    if (!run) return value;
    const candidates = modelIds(run);
    const bridgeId = candidates.find(id => id.startsWith(prefix));
    const selection = bridgeId ? resolveModelSelection(bridgeId, models) : undefined;
    const requested = run.requestedModel || {};
    const modelId = bridgeId || candidates[0] || '';
    const normalizedId = selection ? prefix + selection.variant.id : modelId;
    const parameters = sanitizeParameters(requested.parameters, selection?.parameters || []);
    const displayName = selection
      ? 'Kiro · ' + prettyModelName(selection.model) + (selection.variant.label ? ' ' + selection.variant.label : '')
      : (run.modelDetails?.displayName || 'Kiro');
    const modelDetails = {
      modelId: normalizedId,
      displayModelId: normalizedId,
      displayName,
      displayNameShort: displayName,
      ...(selection?.variant.thinking ? { thinkingDetails: {} } : {}),
      ...(typeof run.modelDetails?.maxMode === 'boolean' ? { maxMode: run.modelDetails.maxMode } : {}),
    };
    const first = {
      runRequest: {
        action: run.action, conversationId: run.conversationId, conversationState: run.conversationState,
        customSystemPrompt: run.customSystemPrompt, mcpTools: run.mcpTools,
        ...(run.subagentTypeName ? { subagentTypeName: run.subagentTypeName } : {}),
        // Cursor's native "Task Models" setting (per subagent type). Only plain fields are kept.
        ...(Array.isArray(run.subagentModelOverrides) && run.subagentModelOverrides.length
          ? { subagentModelOverrides: run.subagentModelOverrides.map(sanitizeOverride).filter(Boolean) } : {}),
        preFetchedBlobs: run.preFetchedBlobs,
        requestedModel: {
          modelId: normalizedId,
          ...(typeof requested.maxMode === 'boolean' ? { maxMode: requested.maxMode } : {}),
          ...(parameters.length ? { parameters } : {}),
          ...(typeof requested.builtInModel === 'boolean' ? { builtInModel: requested.builtInModel } : {}),
        },
        modelDetails,
      },
    };
    if (selection) {
      first.modelMetadata = {
        id: selection.model.id,
        name: selection.model.name,
        contextWindow: selection.model.contextWindow,
        additionalModelRequestFieldsSchema: selection.model.additionalModelRequestFieldsSchema,
        reasoning: selection.model.reasoning,
        variant: selection.variant,
      };
    }
    return first;
  }

  async function call(endpoint, body, signal) {
    const response = await fetch(config.url + endpoint, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + config.token, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal,
    });
    if (!response.ok) {
      let detail = '';
      try { detail = (await response.json()).error || ''; } catch {}
      throw new Error(detail || 'Kiro Bridge 本机中转不可用（HTTP ' + response.status + '）。');
    }
    return response;
  }
  async function getCatalogue() {
    if (catalogue && Date.now() - catalogueAt < 2000) return catalogue;
    const response = await call('/catalog', undefined, AbortSignal.timeout(2500));
    catalogue = await response.json(); catalogueAt = Date.now(); return catalogue;
  }
  function combined(buffered, iterator) {
    return { async *[Symbol.asyncIterator]() {
      for (const value of buffered) yield value;
      for (;;) { const next = await iterator.next(); if (next.done) return; yield next.value; }
    } };
  }
  async function* ndjson(response) {
    const reader = response.body.getReader(), decoder = new TextDecoder(); let buffered = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        buffered += decoder.decode(value, { stream: !done });
        if (buffered.length > 20 * 1024 * 1024) throw new Error('Kiro Bridge 响应超过限制。');
        let newline;
        while ((newline = buffered.indexOf('\n')) >= 0) {
          const line = buffered.slice(0, newline); buffered = buffered.slice(newline + 1);
          if (line.trim()) yield JSON.parse(line);
        }
        if (done) break;
      }
      if (buffered.trim()) yield JSON.parse(buffered);
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  }
  async function* nativeRun(original, service, input, options = {}) {
    const iterator = input[Symbol.asyncIterator]();
    const buffered = [];
    let initial;
    for (;;) {
      const next = await iterator.next();
      if (next.done) { yield* original(combined(buffered, iterator), options); return; }
      const value = json(next.value);
      if (!runRequestOf(value)) { buffered.push(next.value); continue; }
      if (!isCustom(value)) { yield* original(combined([...buffered, next.value], iterator), options); return; }
      initial = value;
      break;
    }

    const catalog = await getCatalogue().catch(() => ({ models: [] }));
    const first = sanitizeRun(initial, catalog.models || []);
    const id = crypto.randomUUID(), controller = new AbortController();
    const abort = () => controller.abort(options.signal?.reason);
    if (options.signal?.aborted) abort(); else options.signal?.addEventListener('abort', abort, { once: true });
    active.add(controller);
    let pump, checkpointState;
    const kvWaiters = new Map(); let nextKvId = 1000000;
    const base64 = bytes => { let text = ''; for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192)); return btoa(text); };
    async function* storeBlob(type, value) {
      const Type = globalThis.__kiroBridge.nativeType(type);
      const bytes = Type.fromJson(value, { ignoreUnknownFields: false }).toBinary();
      const blobId = base64(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))), id = nextKvId++;
      let timer, onAbort;
      const ack = new Promise((resolve, reject) => {
        kvWaiters.set(id, { resolve, reject });
        timer = setTimeout(() => { kvWaiters.delete(id); reject(new Error('等待 Cursor 保存会话超时。')); }, 30000);
        onAbort = () => reject(controller.signal.reason || new Error('会话已取消。'));
        controller.signal.addEventListener('abort', onAbort, { once: true });
      });
      ack.catch(() => {});
      try {
        yield service.methods.run.O.fromJson({ kvServerMessage: { id, setBlobArgs: { blobId, blobData: base64(bytes) } } });
        const result = await ack;
        if (result?.error) throw new Error('Cursor 无法保存原生会话数据。');
        return blobId;
      } finally { clearTimeout(timer); kvWaiters.delete(id); controller.signal.removeEventListener('abort', onAbort); }
    }
    async function* checkpoint(data) {
      const user = yield* storeBlob('UserMessage', data.userMessage);
      const steps = [];
      for (const step of data.steps) steps.push(yield* storeBlob('ConversationStep', step));
      const turn = yield* storeBlob('ConversationTurnStructure', { agentConversationTurn: {
        userMessage: user, steps, userMessageId: data.userMessage.messageId,
        requestId: id, routedModelDisplayName: data.modelName,
        assistantTextStepIndices: data.steps.map((step, i) => step.assistantMessage ? i : -1).filter(i => i >= 0), assistantTextStepsRecorded: true,
      } });
      const previous = checkpointState || data.state || {};
      checkpointState = { ...previous, turns: [...previous.turns || [], turn], mode: data.mode };
      yield service.methods.run.O.fromJson({ conversationCheckpointUpdate: checkpointState }, { ignoreUnknownFields: false });
    }
    try {
      const response = await call('/sessions/' + id + '/start', { first }, controller.signal);
      options.onHeader?.(new Headers());
      // Cursor may send a prewarm request or heartbeat before its actual runRequest.
      // Preserve those messages for the local session instead of bypassing the bridge.
      for (const message of buffered) {
        await call('/sessions/' + id + '/input', { message: json(message) }, controller.signal);
      }
      pump = (async () => {
        for (;;) {
          const item = await iterator.next();
          if (item.done || controller.signal.aborted) return;
          const value = json(item.value);
          if (value.kvClientMessage && kvWaiters.has(value.kvClientMessage.id)) {
            kvWaiters.get(value.kvClientMessage.id).resolve(value.kvClientMessage.setBlobResult); continue;
          }
          await call('/sessions/' + id + '/input', { message: value }, controller.signal);
        }
      })();
      pump.catch(error => { if (!controller.signal.aborted) controller.abort(error); });
      let finished = false;
      for await (const item of ndjson(response)) {
        if (item.error) throw new Error(item.error);
        if (item.done) { finished = true; break; }
        if (item.checkpoint) { yield* checkpoint(item.checkpoint); continue; }
        if (item.message) yield service.methods.run.O.fromJson(item.message, { ignoreUnknownFields: false });
      }
      if (!finished && !controller.signal.aborted) throw new Error('Kiro Bridge 会话提前结束，请重试。');
      options.onTrailer?.(new Headers());
    } finally {
      controller.abort(); active.delete(controller); options.signal?.removeEventListener('abort', abort);
      for (const waiter of kvWaiters.values()) waiter.reject(new Error('会话已取消。'));
      iterator.return?.().catch?.(() => {});
      void call('/sessions/' + id + '/cancel', {}, AbortSignal.timeout(2000)).catch(() => {});
      pump?.catch(() => {});
    }
  }

  // Kiro often reports raw IDs such as "claude-opus-5.5" as the model name.
  function prettyModelName(model) {
    const raw = String(model?.name || model?.id || '').trim();
    if (!raw) return 'Kiro';
    if (/\s/.test(raw) || raw !== raw.toLowerCase()) return raw;
    return raw.split(/[-_]+/).filter(Boolean).map(part => {
      if (/^(gpt|glm|oss|llm)$/.test(part)) return part.toUpperCase();
      if (/^\d/.test(part)) return part;
      return part[0].toUpperCase() + part.slice(1);
    }).join(' ');
  }
  function effortDisplayName(value) {
    return ({ minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' })[value] || value;
  }
  function modelEntries(models, agent = false) {
    const entries = [];
    for (const model of models) {
      const variants = Array.isArray(model.variants) && model.variants.length
        ? model.variants : [{ id: model.id, label: '', thinking: false, agentic: false }];
      for (const variant of variants) {
        const id = prefix + variant.id;
        // Cursor shows variant.displayName in the picker and displayNameOutsidePicker in the
        // input box. Both must carry the model name; the effort label alone reads as a model.
        const shortName = prettyModelName(model) + (variant.label ? ' ' + variant.label : '');
        const displayName = 'Kiro · ' + shortName;
        if (agent) {
          entries.push({
            modelId: id, displayModelId: id, displayName, displayNameShort: displayName,
            ...(variant.thinking ? { thinkingDetails: {} } : {}),
          });
          continue;
        }
        const effortValues = variant.thinking ? (model.reasoning?.effortValues || []) : [];
        const defaultEffort = model.reasoning?.defaultEffort || effortValues[0];
        const parameterDefinitions = effortValues.length ? [{
          id: 'reasoning_effort',
          name: 'Thinking depth',
          markdownTooltip: 'Controls the reasoning depth sent to Kiro. Only levels supported by this model are shown.',
          parameterType: { enumParameter: { values: effortValues.map(value => ({ value, displayName: effortDisplayName(value) })) } },
          isCycleableByHotkey: true,
        }] : [];
        const modelVariants = effortValues.length ? effortValues.map(value => ({
          displayName: displayName + ' · ' + effortDisplayName(value),
          displayNameOutsidePicker: shortName + ' · ' + effortDisplayName(value),
          parameterValues: [{ id: 'reasoning_effort', value }],
          isMaxMode: false,
          isDefaultNonMaxConfig: value === defaultEffort,
          variantStringRepresentation: id + '[reasoning_effort=' + value + ']',
          legacySlug: id + '-' + value,
        })) : [{
          displayName, displayNameOutsidePicker: shortName,
          parameterValues: [], isMaxMode: false, isDefaultNonMaxConfig: true,
          variantStringRepresentation: id + '[]', legacySlug: id,
        }];
        entries.push({
          name: id, serverModelName: id, clientDisplayName: displayName,
          inputboxShortModelName: shortName, defaultOn: true,
          supportsAgent: true, supportsNonMaxMode: true, supportsMaxMode: false,
          supportsImages: Array.isArray(model.supportedInputTypes) && model.supportedInputTypes.includes('IMAGE'),
          supportsThinking: Boolean(variant.thinking), supportsAutoContext: true,
          contextTokenLimit: model.contextWindow || 200000, supportsPlanMode: true,
          supportsCmdK: false, vendorName: 'Kiro',
          namedModelSectionIndex: entries.length + 1,
          parameterDefinitions, variants: modelVariants,
          legacySlugs: [], idAliases: [],
        });
      }
    }
    return entries;
  }
  function modelResponse(service, method, models) {
    const agent = service.typeName === 'agent.v1.AgentService';
    const entries = modelEntries(models, agent);
    return service.methods[method].O.fromJson({
      models: entries,
      ...(agent ? {} : {
        modelNames: entries.map(model => model.name),
        useModelParameters: entries.some(model => Array.isArray(model.parameterDefinitions) && model.parameterDefinitions.length > 0),
      }),
    }, { ignoreUnknownFields: true });
  }
  let pickerModels = [], pickerSignature = '', modelService, stopped = false, catalogueTimer;
  async function syncPicker() {
    try {
      const value = await getCatalogue();
      const entries = value.enabled ? modelEntries(value.models || []) : [];
      // revision changes when the user asks for a manual refresh, forcing a picker update.
      const signature = JSON.stringify(entries) + '#' + (Number(value.revision) || 0);
      if (signature !== pickerSignature) {
        pickerModels = entries; pickerSignature = signature;
        modelService?.reactiveStorageService?.bumpAvailableModelsCatalogRevision?.();
      }
    } catch { /* Keep the last successful catalogue during a transient restart. */ }
    finally { if (!stopped) catalogueTimer = setTimeout(syncPicker, 2000); }
  }
  // 0.4 native local loop. The workbench seams call these synchronously, so they read the last
  // catalogue snapshot (refreshed every 2 s by syncPicker) instead of awaiting the bridge.
  function bridgeModelOf(modelDetails, runOptions) {
    const ids = [runOptions?.requestedModel?.modelId, modelDetails?.modelId, modelDetails?.displayModelId];
    return ids.find(id => typeof id === 'string' && id.startsWith(prefix));
  }
  // 0.4.3: never answer "no" from a stale snapshot. The seams are synchronous, so on a cold start
  // (or within the 2 s catalogue window) the old test `catalogue?.enabled && …` returned false and
  // Cursor silently fell back to its own model for that turn — billed to the user's Cursor plan and
  // invisible in the logs. Only an explicit "off" from a loaded catalogue may refuse the loop; a
  // missing model is reported by the gateway as HTTP 404, which is visible and costs nothing.
  let staleNoteAt = 0;
  function noteStale(reason, modelId) {
    if (Date.now() - staleNoteAt < 30000) return;
    staleNoteAt = Date.now();
    try { console.warn('[kiro-bridge] local loop fallback avoided:', reason, modelId); } catch {}
  }
  function localLoopReady(modelDetails, runOptions) {
    const modelId = bridgeModelOf(modelDetails, runOptions);
    if (!modelId) return false;                                    // not a bridge model: use native
    if (config.nativeLoop === false) return false;                  // user turned the local loop off
    if (catalogue && catalogue.enabled === false) return false;     // catalogue loaded and disabled
    if (!catalogue) noteStale('catalogue_not_loaded', modelId);     // cold start: route to gateway anyway
    return true;
  }
  // Cursor picks the wire protocol from the provider base URL: a pathname ending in /messages means
  // Anthropic Messages, anything else goes through the OpenAI-compatible path. Both are implemented
  // by the gateway, so the dialect is a config switch rather than a separate code path.
  function providerBaseUrl() {
    return config.url + (config.anthropicDialect ? '/v1/messages' : '/v1');
  }
  globalThis.__kiroBridge = {
    version: 12,
    // Seam local_run: true routes this turn through Cursor's own local agent runtime.
    localRun(modelDetails, runOptions) { return localLoopReady(modelDetails, runOptions); },
    // Seams local_key / local_base: point the runtime's model provider at the gateway.
    localProvider(modelDetails, runOptions) {
      if (!localLoopReady(modelDetails, runOptions)) return undefined;
      return { apiKey: config.token, baseUrl: providerBaseUrl() };
    },
    mergeModels(service, base) {
      modelService = service;
      // Cursor switches its private-inference catalog from "off" to "loading"
      // during startup. That state must not suppress this independent Kiro catalog.
      const models = base.filter(model => !model.name?.startsWith(prefix));
      return models.concat(pickerModels);
    },
    wrapClient(client, service) {
      if (!['agent.v1.AgentService', 'aiserver.v1.AiService'].includes(service.typeName)) return client;
      return new Proxy(client, { get(target, name) {
        const original = target[name];
        if (name === 'run' && service.typeName === 'agent.v1.AgentService') {
          return (input, options) => nativeRun(original, service, input, options);
        }
        if (['availableModels', 'getUsableModels'].includes(name) && typeof original === 'function') {
          return async (...args) => {
            let catalog;
            try { catalog = await getCatalogue(); } catch { return original(...args); }
            if (!catalog.enabled || !catalog.models?.length) return original(...args);
            const custom = modelResponse(service, name, catalog.models);
            let result;
            try { result = await original(...args); } catch { return custom; }
            const existing = new Set((result.models || []).map(model => model.name || model.modelId));
            for (const model of custom.models) if (!existing.has(model.name || model.modelId)) result.models.push(model);
            if (result.modelNames) for (const id of custom.modelNames || []) if (!result.modelNames.includes(id)) result.modelNames.push(id);
            if (custom.useModelParameters && service.typeName === 'aiserver.v1.AiService') result.useModelParameters = true;
            return result;
          };
        }
        return original;
      } });
    },
    stop() { stopped = true; clearTimeout(catalogueTimer); for (const controller of active) controller.abort(); active.clear(); },
  };
  void syncPicker();
})(__KIRO_BRIDGE_CONFIG__);
