// Pure pricing logic. No network, no MCP: everything here takes the parsed
// /data/v1/ JSON as input so it can be unit-tested with fixtures.

export const DAYS_PER_MONTH = 30;
const TOKENS_PER_UNIT = 1_000_000;
const MAX_SUGGESTIONS = 5;

/** Lowercase and strip everything but letters and digits: "GPT-5.1" -> "gpt51". */
export function normalize(text) {
  return String(text ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Find a model by id or display name, tolerant of case and punctuation.
 * Returns { model } on a unique match, otherwise { model: null, suggestions }.
 */
export function findModel(models, query) {
  const key = normalize(query);
  if (!key) return { model: null, suggestions: [] };

  const exact = models.find((m) => normalize(m.id) === key || normalize(m.name) === key);
  if (exact) return { model: exact, suggestions: [] };

  const partial = models.filter((m) => normalize(m.id).includes(key) || normalize(m.name).includes(key));
  if (partial.length === 1) return { model: partial[0], suggestions: [] };

  return { model: null, suggestions: partial.slice(0, MAX_SUGGESTIONS).map((m) => m.id) };
}

/** Does this prompt size trigger the model's long-context rates? */
export function isLongContext(model, inputTokens) {
  const lc = model.longContext;
  if (!lc) return false;
  return lc.inclusive ? inputTokens >= lc.promptTokens : inputTokens > lc.promptTokens;
}

/**
 * Pick the per-MTok rates that apply to one request, plus notes on any
 * assumption made. Long-context rates replace the standard ones for the whole
 * request (that is how the providers bill it). Off-peak only applies to models
 * that publish it.
 */
export function selectRates(model, { inputTokens, batch = false, offPeak = false }) {
  const notes = [];
  const longContext = isLongContext(model, inputTokens);
  const base = longContext ? { ...model, ...pickDefined(model.longContext) } : model;
  if (longContext) {
    notes.push(`Prompt is over ${model.longContext.promptTokens.toLocaleString('en-US')} tokens, so long-context rates apply.`);
  }

  let input = base.inputPerMTok;
  let output = base.outputPerMTok;
  let cachedInput = base.cachedInputPerMTok;
  let mode = longContext ? 'long-context' : 'standard';

  if (offPeak) {
    if (model.offPeak) {
      input = model.offPeak.inputPerMTok ?? input;
      output = model.offPeak.outputPerMTok ?? output;
      cachedInput = model.offPeak.cachedInputPerMTok ?? cachedInput;
      mode = 'off-peak';
    } else {
      notes.push('No off-peak pricing published; standard rates used.');
    }
  }

  if (batch) {
    if (base.batchInputPerMTok != null && base.batchOutputPerMTok != null) {
      input = base.batchInputPerMTok;
      output = base.batchOutputPerMTok;
      mode = longContext ? 'long-context batch' : 'batch';
    } else {
      notes.push('Batch API price not offered or not published; standard rates used.');
    }
  }

  return { input, output, cachedInput, mode, notes };
}

/** Copy only the non-null price fields from a long-context block. */
function pickDefined(block) {
  return Object.fromEntries(
    Object.entries(block).filter(([k, v]) => v != null && k.endsWith('PerMTok')),
  );
}

/**
 * Cost of a workload on one model.
 * @param {object} model  a record from prices.json
 * @param {object} usage  { inputTokens, outputTokens, requestsPerDay, cachedInputShare, batch, offPeak }
 */
export function estimateCost(model, usage) {
  const {
    inputTokens,
    outputTokens,
    requestsPerDay = 1,
    cachedInputShare = 0,
    batch = false,
    offPeak = false,
  } = usage;

  const rates = selectRates(model, { inputTokens, batch, offPeak });
  const notes = [...rates.notes];

  let cachedTokens = inputTokens * cachedInputShare;
  if (cachedTokens > 0 && rates.cachedInput == null) {
    notes.push('No cached-input price published; all input billed at the full rate.');
    cachedTokens = 0;
  }
  const freshTokens = inputTokens - cachedTokens;

  const perRequest =
    (freshTokens * rates.input + cachedTokens * (rates.cachedInput ?? 0) + outputTokens * rates.output) /
    TOKENS_PER_UNIT;

  return {
    id: model.id,
    name: model.name,
    provider: model.provider,
    pricing: rates.mode,
    ratesPerMTok: { input: rates.input, cachedInput: cachedTokens > 0 ? rates.cachedInput : null, output: rates.output },
    perRequestUSD: round(perRequest),
    perDayUSD: round(perRequest * requestsPerDay),
    perMonthUSD: round(perRequest * requestsPerDay * DAYS_PER_MONTH),
    fitsContextWindow: model.contextWindow == null || inputTokens + outputTokens <= model.contextWindow,
    notes,
    url: model.url,
  };
}

/** Round to 6 significant figures, so tiny per-request costs keep their precision. */
export function round(value) {
  return value === 0 ? 0 : Number(value.toPrecision(6));
}

/** Filter the model list by provider, tier and minimum context window. */
export function filterModels(models, { provider, tier, minContextWindow } = {}) {
  const providerKey = normalize(provider);
  return models.filter(
    (m) =>
      (!providerKey || normalize(m.provider) === providerKey) &&
      (!tier || m.tier === tier) &&
      (!minContextWindow || (m.contextWindow ?? 0) >= minContextWindow),
  );
}

/** A compact row for list views. */
export function summarizeModel(m) {
  return {
    id: m.id,
    name: m.name,
    provider: m.provider,
    tier: m.tier,
    inputPerMTok: m.inputPerMTok,
    outputPerMTok: m.outputPerMTok,
    cachedInputPerMTok: m.cachedInputPerMTok,
    batchInputPerMTok: m.batchInputPerMTok,
    batchOutputPerMTok: m.batchOutputPerMTok,
    hasLongContextSurcharge: Boolean(m.longContext),
    hasOffPeak: Boolean(m.offPeak),
    contextWindow: m.contextWindow,
    maxOutput: m.maxOutput,
  };
}

const SORTERS = {
  input: (m) => m.inputPerMTok,
  output: (m) => m.outputPerMTok,
  blended: (m) => m.blendedPerMTok ?? (3 * m.inputPerMTok + m.outputPerMTok) / 4,
  context: (m) => -(m.contextWindow ?? 0),
};
export const SORT_KEYS = Object.keys(SORTERS);

/** Return a new sorted array; the input is not modified. */
export function sortModels(models, sortBy = 'blended') {
  const key = SORTERS[sortBy] ?? SORTERS.blended;
  return [...models].sort((a, b) => key(a) - key(b) || a.id.localeCompare(b.id));
}

/** Filter the change log by model and date, newest first. */
export function filterChanges(changes, { modelId, since, limit = 20 } = {}) {
  return [...changes]
    .filter((c) => (!modelId || c.modelId === modelId) && (!since || c.date >= since))
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, limit);
}
