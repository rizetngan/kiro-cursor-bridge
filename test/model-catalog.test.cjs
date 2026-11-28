'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  decorateModels, getModelReasoning, resolveModelSelection,
  buildAdditionalModelRequestFields, buildThinkingPrefix,
} = require('../src/model-catalog.cjs');

test('Kiro models expose Austin-compatible Thinking, Agentic and combined model IDs', () => {
  const [model] = decorateModels([{ id: 'claude-opus-5.5', name: 'Claude Opus 5.5' }]);
  assert.deepEqual(model.variants.map(variant => variant.label), ['', 'Thinking', 'Agentic', 'Thinking + Agentic']);
  assert.deepEqual(model.variants.map(variant => variant.id), [
    'claude-opus-5.5', 'claude-opus-5.5-thinking',
    'claude-opus-5.5-agentic', 'claude-opus-5.5-thinking-agentic',
  ]);
  const selected = resolveModelSelection('kiro-bridge/' + model.variants[3].id, [model]);
  assert.equal(selected.model.id, model.id);
  assert.equal(selected.variant.thinking, true);
  assert.equal(selected.variant.agentic, true);
});

test('Claude Thinking uses Austin-compatible thinking prompt lengths, not output_config fields', () => {
  const [model] = decorateModels([{
    id: 'claude-opus-5.5', name: 'Claude Opus 5.5',
    additionalModelRequestFieldsSchema: { type: 'object', properties: { output_config: { type: 'object' } } },
  }]);
  assert.equal(model.reasoning.supportsThinking, true);
  assert.deepEqual(model.reasoning.effortValues, ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(buildThinkingPrefix(model, { thinkingEnabled: true, thinkingEffort: 'high' }),
    '<thinking_mode>enabled</thinking_mode>\n<max_thinking_length>24576</max_thinking_length>');
  assert.equal(buildThinkingPrefix(model, { thinkingEnabled: true, thinkingEffort: 'max' }),
    '<thinking_mode>enabled</thinking_mode>\n<max_thinking_length>32000</max_thinking_length>');
  assert.equal(buildAdditionalModelRequestFields(model, { thinkingEnabled: true, thinkingEffort: 'high' }), undefined);
  assert.equal(buildThinkingPrefix(model, { thinkingEnabled: false, thinkingEffort: 'high' }), undefined);
});

test('GPT 5.6 Thinking uses native reasoning.effort and maps Max to xhigh', () => {
  const [model] = decorateModels([{ id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol' }]);
  assert.deepEqual(model.reasoning.effortValues, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(buildAdditionalModelRequestFields(model, { thinkingEnabled: true, thinkingEffort: 'high' }), {
    reasoning: { effort: 'high' },
  });
  assert.deepEqual(buildAdditionalModelRequestFields(model, { thinkingEnabled: true, thinkingEffort: 'max' }), {
    reasoning: { effort: 'xhigh' },
  });
  assert.equal(buildThinkingPrefix(model, { thinkingEnabled: true, thinkingEffort: 'high' }), undefined);
  assert.equal(getModelReasoning({ id: 'gpt-5.6-terra' }).strategy, 'native');
});

test('unknown Kiro models receive the same selectable Thinking and Agentic variants as Austin', () => {
  const [model] = decorateModels([{ id: 'custom-unknown-model', name: 'Custom Model' }]);
  assert.equal(model.reasoning.supportsThinking, true);
  assert.ok(model.variants.some(variant => variant.label === 'Thinking'));
  assert.ok(model.variants.some(variant => variant.label === 'Agentic'));
  assert.ok(model.variants.some(variant => variant.label === 'Thinking + Agentic'));
});

test('variant generation never overwrites a real upstream model ID', () => {
  const [first, second] = decorateModels([
    { id: 'sample-model', name: 'Sample' },
    { id: 'sample-model-thinking', name: 'A real upstream model' },
  ]);
  assert.ok(!first.variants.some(variant => variant.id === 'sample-model-thinking'));
  assert.equal(second.id, 'sample-model-thinking');
  assert.equal(second.variants[0].id, 'sample-model-thinking');
});

test('Auto keeps its base and Thinking choices but does not create Agentic aliases', () => {
  const [model] = decorateModels([{ id: 'auto', name: 'Auto' }]);
  assert.deepEqual(model.variants.map(variant => variant.label), ['', 'Thinking']);
});
