'use strict';

const PREFIX = 'kiro-bridge/';
const EFFORT_LABELS = Object.freeze({
  minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High',
  xhigh: 'Extra high', max: 'Max',
});
const THINKING_LENGTHS = Object.freeze({
  minimal: 512, low: 1024, medium: 8192, high: 24576, xhigh: 32768, max: 128000,
});
const GPT56_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}

function parseSchema(value) {
  if (typeof value === 'string') {
    try { return asRecord(JSON.parse(value)); } catch { return undefined; }
  }
  return asRecord(value);
}

function modelKey(modelId) {
  return String(modelId || '').trim().toLowerCase();
}

// Cursor/Austin model IDs use GPT-5.6 reasoning.effort. Other Kiro models use
// the Kiro thinking prompt protocol with max_thinking_length.
function isGpt56Model(modelId) {
  const normalized = String(modelId || '').trim().toLowerCase().replace(/-/g, '.');
  return /(?:^|[/.])gpt[/.]5[/.]6(?:[/.]|$)/.test(normalized);
}

function getModelReasoning(model) {
  const gpt56 = isGpt56Model(model?.id || model);
  const effortValues = gpt56 ? [...GPT56_EFFORTS] : Object.keys(THINKING_LENGTHS);
  return {
    supportsThinking: true,
    strategy: gpt56 ? 'native' : 'prompt',
    effortValues,
    allEffortValues: effortValues,
    defaultEffort: 'medium',
  };
}

function uniqueVariantId(baseId, suffix, occupied) {
  const id = baseId + suffix;
  if (occupied.has(id)) return undefined;
  occupied.add(id);
  return id;
}

function decorateModels(models) {
  const source = (Array.isArray(models) ? models : [])
    .filter(model => model && typeof model.id === 'string' && model.id.trim());
  const occupied = new Set(source.map(model => model.id));
  return source.map(model => {
    const base = { ...model };
    delete base.variants;
    delete base.reasoning;
    const reasoning = getModelReasoning(base);
    const variants = [{ id: base.id, label: '', thinking: false, agentic: false }];
    const thinkingId = uniqueVariantId(base.id, '-thinking', occupied);
    if (thinkingId) variants.push({ id: thinkingId, label: 'Thinking', thinking: true, agentic: false });

    if (modelKey(base.id) !== 'auto') {
      const agenticId = uniqueVariantId(base.id, '-agentic', occupied);
      if (agenticId) variants.push({ id: agenticId, label: 'Agentic', thinking: false, agentic: true });
      const combinedId = uniqueVariantId(base.id, '-thinking-agentic', occupied);
      if (thinkingId && combinedId) variants.push({
        id: combinedId, label: 'Thinking + Agentic', thinking: true, agentic: true,
      });
    }
    return { ...base, reasoning, variants };
  });
}

function parseVariantSuffix(rawId) {
  const value = String(rawId || '');
  const suffixes = [
    ['-thinking-agentic', { thinking: true, agentic: true }],
    ['-agentic', { thinking: false, agentic: true }],
    ['-thinking', { thinking: true, agentic: false }],
  ];
  for (const [suffix, flags] of suffixes) {
    if (value.endsWith(suffix)) return { id: value.slice(0, -suffix.length), ...flags };
  }
  return { id: value, thinking: false, agentic: false };
}

function resolveModelSelection(modelId, models = []) {
  let rawId = String(modelId || '').trim();
  if (rawId.startsWith(PREFIX)) rawId = rawId.slice(PREFIX.length);
  for (const model of models) {
    const variant = (model.variants || []).find(item => item.id === rawId);
    if (variant) return { model, variant };
    if (model.id === rawId) {
      return { model, variant: { id: model.id, label: '', thinking: false, agentic: false } };
    }
  }
  const parsed = parseVariantSuffix(rawId);
  return {
    model: { id: parsed.id, name: parsed.id },
    variant: { id: rawId, label: '', thinking: parsed.thinking, agentic: parsed.agentic },
  };
}

function normalizedEffort(value, fallback = 'medium') {
  return typeof value === 'string' && Object.hasOwn(THINKING_LENGTHS, value) ? value : fallback;
}

function buildThinkingPrefix(model, options = {}) {
  if (options.thinkingEnabled !== true) return undefined;
  const modelId = typeof model === 'string' ? model : model?.id;
  if (isGpt56Model(modelId)) return undefined;
  const reasoning = typeof model === 'object' ? model?.reasoning : undefined;
  const effort = normalizedEffort(options.thinkingEffort || reasoning?.defaultEffort || 'medium');
  const length = Math.max(1, Math.min(32000, THINKING_LENGTHS[effort] || 16000));
  return '<thinking_mode>enabled</thinking_mode>\n<max_thinking_length>' + length + '</max_thinking_length>';
}

function buildAdditionalModelRequestFields(model, options = {}) {
  if (options.thinkingEnabled !== true || !isGpt56Model(model?.id)) return undefined;
  const effort = normalizedEffort(options.thinkingEffort || model.reasoning?.defaultEffort || 'medium');
  const mapped = effort === 'max' ? 'xhigh' : effort === 'minimal' ? 'low' : effort;
  return { reasoning: { effort: GPT56_EFFORTS.includes(mapped) ? mapped : 'medium' } };
}

function effortDisplayName(value) {
  return EFFORT_LABELS[value] || value;
}

module.exports = {
  PREFIX, EFFORT_LABELS, THINKING_LENGTHS, decorateModels, getModelReasoning,
  resolveModelSelection, parseVariantSuffix, buildThinkingPrefix,
  buildAdditionalModelRequestFields, effortDisplayName, parseSchema, isGpt56Model,
};
