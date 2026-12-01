import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MODELS, modelFor, codexModelFor, validateModelConfig } from '../lib/models.mjs';

test('MODELS is the neutral escalation ladder', () => {
  assert.deepEqual(MODELS, ['light', 'standard', 'advanced']);
});

test('new and historical marks escalate one step per failed attempt, capped at advanced', () => {
  for (const [mark, expected] of [
    ['light', ['light', 'standard', 'advanced', 'advanced']],
    ['haiku', ['light', 'standard', 'advanced', 'advanced']],
    ['standard', ['standard', 'advanced', 'advanced', 'advanced']],
    ['sonnet', ['standard', 'advanced', 'advanced', 'advanced']],
    ['advanced', ['advanced', 'advanced', 'advanced', 'advanced']],
    ['opus', ['advanced', 'advanced', 'advanced', 'advanced']],
  ]) {
    assert.deepEqual([1, 2, 3, 5].map(attempt => modelFor({ model: mark }, attempt, {})), expected);
  }
});

test('unmarked auto and planner tasks default to standard and escalate only on retry', () => {
  for (const kind of ['auto', 'planner']) {
    assert.equal(modelFor({ model: null, kind }, 1, {}), 'standard');
    assert.equal(modelFor({ model: null, kind }, 2, {}), 'advanced');
    assert.equal(modelFor({ model: 'light', kind }, 1, {}), 'light');
  }
});

test('manual tasks do not select a model, even with a mark, default or retry', () => {
  for (const task of [{ kind: 'user', model: 'advanced' }, { manual: true, model: 'opus' }]) {
    assert.equal(modelFor(task, 3, { defaultModel: 'advanced' }), null);
  }
});

test('new and old defaultModel apply to unmarked tasks; explicit mark wins', () => {
  for (const defaultModel of ['light', 'haiku']) {
    assert.equal(modelFor({ model: null }, 1, { defaultModel }), 'light');
    assert.equal(modelFor({ model: null }, 2, { defaultModel }), 'standard');
    assert.equal(modelFor({ model: 'sonnet' }, 1, { defaultModel }), 'standard');
  }
});

test('restart mid-attempt: persisted attempt makes the next run one step higher', () => {
  const state = { attempts: { 'Task 4': 1 } };
  const task = { id: 'Task 4', model: 'haiku' };
  assert.equal(modelFor(task, state.attempts[task.id] + 1, {}), 'standard');
});

test('codexModelFor reads mixed configs with the new key taking precedence in either direction', () => {
  const cfg = { codexModels: {
    light: { model: 'new-fast', effort: 'low' }, haiku: { model: 'old-fast', effort: 'medium' },
    sonnet: { model: 'old-main', effort: 'medium' }, advanced: { model: 'new-strong', effort: 'high' },
  } };
  const before = structuredClone(cfg);
  for (const mark of ['light', 'haiku']) assert.deepEqual(codexModelFor(mark, cfg), cfg.codexModels.light);
  for (const mark of ['standard', 'sonnet']) assert.deepEqual(codexModelFor(mark, cfg), cfg.codexModels.sonnet);
  for (const mark of ['advanced', 'opus']) assert.deepEqual(codexModelFor(mark, cfg), cfg.codexModels.advanced);
  assert.deepEqual(cfg, before);
  assert.equal(codexModelFor(null, cfg), null);
  assert.equal(codexModelFor('advanced', {}), null);
});

test('validateModelConfig accepts new, historical and mixed configs without rewriting them', () => {
  const cfg = { defaultModel: 'standard', codexModels: {
    haiku: { model: 'old', effort: 'minimal' }, light: { model: 'new', effort: 'low' },
    standard: { model: 'main', effort: 'medium' }, opus: { model: 'strong', effort: 'high' },
  } };
  const before = structuredClone(cfg);
  assert.doesNotThrow(() => validateModelConfig(cfg));
  assert.deepEqual(cfg, before);
  assert.doesNotThrow(() => validateModelConfig({}));
  for (const defaultModel of ['haiku', 'sonnet', 'opus', ...['light', 'standard', 'advanced']]) {
    assert.doesNotThrow(() => validateModelConfig({ defaultModel }));
  }
  for (const effort of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']) {
    assert.doesNotThrow(() => validateModelConfig({ codexModels: { advanced: { model: 'custom', effort } } }));
  }
});

test('validateModelConfig rejects unknown keys, empty models and invalid efforts', () => {
  assert.throws(() => validateModelConfig({ defaultModel: 'gpt' }), /defaultModel: допустимо light, standard, advanced/);
  assert.throws(() => validateModelConfig({ codexModels: { gpt: { model: 'a' } } }), /codexModels: ключи — light, standard, advanced/);
  assert.throws(() => validateModelConfig({ codexModels: { light: { model: '', effort: 'low' } } }), /codexModels.light: нет model/);
  assert.throws(() => validateModelConfig({ codexModels: { haiku: { model: 'a', effort: 'bogus' } } }), /codexModels.haiku: effort/);
});
