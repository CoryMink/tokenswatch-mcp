import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  estimateCost,
  filterChanges,
  filterModels,
  findModel,
  isLongContext,
  normalize,
  round,
  sortModels,
} from '../src/pricing.js';

const haiku = {
  id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', provider: 'Anthropic', tier: 'fast',
  inputPerMTok: 0.1, outputPerMTok: 0.5, blendedPerMTok: 0.2, cachedInputPerMTok: 0.01,
  batchInputPerMTok: 0.05, batchOutputPerMTok: 0.25,
  longContext: { promptTokens: 100000, inclusive: false, inputPerMTok: 0.5, outputPerMTok: 2.5, cachedInputPerMTok: 0.05, batchInputPerMTok: 0.25, batchOutputPerMTok: 1.25 },
  offPeak: null, contextWindow: 1000000, url: 'https://tokenswatch.net/models/claude-haiku-5-5/',
};
const deepseek = {
  id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', provider: 'DeepSeek', tier: 'workhorse',
  inputPerMTok: 0.3, outputPerMTok: 1.2, blendedPerMTok: 0.525, cachedInputPerMTok: 0.006,
  batchInputPerMTok: null, batchOutputPerMTok: null, longContext: null,
  offPeak: { inputPerMTok: 0.15, outputPerMTok: 0.6, cachedInputPerMTok: 0.003 }, contextWindow: 128000,
};
const gpt51 = {
  id: 'gpt-5-1', name: 'GPT-5.1', provider: 'OpenAI', tier: 'frontier',
  inputPerMTok: 1.25, outputPerMTok: 10, blendedPerMTok: 3.4375, cachedInputPerMTok: null,
  batchInputPerMTok: 0.625, batchOutputPerMTok: 5, longContext: null, offPeak: null, contextWindow: 400000,
};
const gpt5mini = { ...gpt51, id: 'gpt-5-mini', name: 'GPT-5 mini', tier: 'workhorse', inputPerMTok: 0.25, outputPerMTok: 2, blendedPerMTok: 0.6875 };
const inclusiveModel = { ...haiku, id: 'incl', longContext: { ...haiku.longContext, promptTokens: 200000, inclusive: true } };
const models = [haiku, deepseek, gpt51, gpt5mini];

test('normalize strips case and punctuation', () => {
  assert.equal(normalize('GPT-5.1'), 'gpt51');
  assert.equal(normalize(undefined), '');
});

test('findModel matches ids and display names exactly', () => {
  assert.equal(findModel(models, 'Claude Haiku 5.5').model.id, 'claude-haiku-5-5');
  assert.equal(findModel(models, 'gpt-5.1').model.id, 'gpt-5-1');
});

test('findModel accepts a unique partial match', () => {
  assert.equal(findModel(models, 'deepseek').model.id, 'deepseek-v4-flash');
});

test('findModel returns suggestions when the match is ambiguous', () => {
  const { model, suggestions } = findModel(models, 'gpt');
  assert.equal(model, null);
  assert.deepEqual(suggestions, ['gpt-5-1', 'gpt-5-mini']);
});

test('findModel returns nothing for an empty query', () => {
  assert.deepEqual(findModel(models, '  '), { model: null, suggestions: [] });
});

test('isLongContext respects the inclusive flag', () => {
  assert.equal(isLongContext(haiku, 100000), false);
  assert.equal(isLongContext(haiku, 100001), true);
  assert.equal(isLongContext(inclusiveModel, 200000), true);
  assert.equal(isLongContext(deepseek, 5_000_000), false);
});

test('estimateCost prices a standard request', () => {
  const r = estimateCost(haiku, { inputTokens: 2000, outputTokens: 500, requestsPerDay: 1000 });
  // 2000*0.1 + 500*0.5 = 450 per million -> $0.00045
  assert.equal(r.perRequestUSD, 0.00045);
  assert.equal(r.perDayUSD, 0.45);
  assert.equal(r.perMonthUSD, 13.5);
  assert.equal(r.pricing, 'standard');
  assert.deepEqual(r.notes, []);
});

test('estimateCost bills cached input at the cached rate', () => {
  const r = estimateCost(haiku, { inputTokens: 100_000, outputTokens: 0, cachedInputShare: 0.5 });
  assert.equal(r.perRequestUSD, round((50_000 * 0.1 + 50_000 * 0.01) / 1e6));
  assert.equal(r.ratesPerMTok.cachedInput, 0.01);
});

test('estimateCost falls back to full price when no cached rate exists', () => {
  const r = estimateCost(gpt51, { inputTokens: 1_000_000, outputTokens: 0, cachedInputShare: 0.5 });
  assert.equal(r.perRequestUSD, 1.25);
  assert.match(r.notes.join(' '), /No cached-input price/);
});

test('estimateCost switches the whole request to long-context rates', () => {
  const r = estimateCost(haiku, { inputTokens: 200000, outputTokens: 1000 });
  assert.equal(r.pricing, 'long-context');
  assert.equal(r.perRequestUSD, round((200000 * 0.5 + 1000 * 2.5) / 1e6));
});

test('estimateCost uses long-context batch rates when both apply', () => {
  const r = estimateCost(haiku, { inputTokens: 200000, outputTokens: 0, batch: true });
  assert.equal(r.pricing, 'long-context batch');
  assert.equal(r.ratesPerMTok.input, 0.25);
});

test('estimateCost applies batch and notes when batch is unavailable', () => {
  assert.equal(estimateCost(gpt51, { inputTokens: 1e6, outputTokens: 1e6, batch: true }).perRequestUSD, 5.625);
  const r = estimateCost(deepseek, { inputTokens: 1e6, outputTokens: 0, batch: true });
  assert.equal(r.perRequestUSD, 0.3);
  assert.match(r.notes.join(' '), /Batch API price not offered/);
});

test('estimateCost applies off-peak only where published', () => {
  assert.equal(estimateCost(deepseek, { inputTokens: 1e6, outputTokens: 1e6, offPeak: true }).perRequestUSD, 0.75);
  const r = estimateCost(haiku, { inputTokens: 100_000, outputTokens: 0, offPeak: true });
  assert.equal(r.perRequestUSD, 0.01);
  assert.match(r.notes.join(' '), /No off-peak/);
});

test('estimateCost flags requests that exceed the context window', () => {
  assert.equal(estimateCost(deepseek, { inputTokens: 200000, outputTokens: 0 }).fitsContextWindow, false);
});

test('estimateCost does not modify the model record', () => {
  const before = JSON.stringify(haiku);
  estimateCost(haiku, { inputTokens: 300000, outputTokens: 10, batch: true, cachedInputShare: 0.3 });
  assert.equal(JSON.stringify(haiku), before);
});

test('round keeps small values readable', () => {
  assert.equal(round(0), 0);
  assert.equal(round(0.00000045671234), 4.56712e-7);
  assert.equal(round(0.1 + 0.2), 0.3);
  assert.equal(round(12.3456789), 12.3457);
});

test('filterModels filters by provider, tier and context window', () => {
  assert.deepEqual(filterModels(models, { provider: 'openai' }).map((m) => m.id), ['gpt-5-1', 'gpt-5-mini']);
  assert.deepEqual(filterModels(models, { tier: 'fast' }).map((m) => m.id), ['claude-haiku-5-5']);
  assert.deepEqual(filterModels(models, { minContextWindow: 500000 }).map((m) => m.id), ['claude-haiku-5-5']);
  assert.equal(filterModels(models).length, 4);
});

test('sortModels sorts without mutating and breaks ties by id', () => {
  const copy = [...models];
  assert.deepEqual(sortModels(models, 'input').map((m) => m.id), ['claude-haiku-5-5', 'gpt-5-mini', 'deepseek-v4-flash', 'gpt-5-1']);
  assert.deepEqual(sortModels(models, 'context')[0].id, 'claude-haiku-5-5');
  assert.deepEqual(sortModels(models, 'unknown').map((m) => m.id)[0], 'claude-haiku-5-5');
  assert.deepEqual(models, copy);
});

test('filterChanges filters and orders newest first', () => {
  const changes = [
    { date: '2026-08-30', modelId: 'a' },
    { date: '2026-10-01', modelId: 'b' },
    { date: '2026-09-15', modelId: 'a' },
  ];
  assert.deepEqual(filterChanges(changes).map((c) => c.date), ['2026-10-01', '2026-09-15', '2026-08-30']);
  assert.deepEqual(filterChanges(changes, { modelId: 'a', since: '2026-09-01' }).map((c) => c.date), ['2026-09-15']);
  assert.equal(filterChanges(changes, { limit: 1 }).length, 1);
});
