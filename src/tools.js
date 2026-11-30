// MCP tool definitions. Each handler loads the live dataset, runs the pure
// functions from pricing.js and returns JSON text with attribution.

import { z } from 'zod';
import { loadChanges, loadPrices, DataUnavailableError } from './data.js';
import {
  DAYS_PER_MONTH,
  SORT_KEYS,
  estimateCost,
  filterChanges,
  filterModels,
  findModel,
  sortModels,
  summarizeModel,
} from './pricing.js';

const ATTRIBUTION = 'Data: TokensWatch (https://tokenswatch.net), CC BY 4.0';
const TIERS = ['fast', 'workhorse', 'frontier'];
const MAX_MODELS_PER_ESTIMATE = 10;
const DEFAULT_ESTIMATE_LIMIT = 10;
const MAX_TOKENS = 10_000_000;
const MAX_REQUESTS_PER_DAY = 100_000_000;
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

const providerArg = z.string().max(40).optional().describe('Provider name, e.g. "Anthropic", "OpenAI", "Google", "xAI", "DeepSeek", "Mistral".');
const tierArg = z.enum(TIERS).optional().describe('Model tier: fast (cheap/small), workhorse (mid-range) or frontier (most capable).');

/** Register every tool on an McpServer instance. */
export function registerTools(server, env) {
  server.registerTool(
    'list_models',
    {
      title: 'List LLM API prices',
      description:
        'List current first-party API list prices (USD per million tokens) for LLMs from Anthropic, OpenAI, Google, xAI, DeepSeek and Mistral, including cached-input and Batch API rates. Filter by provider, tier or minimum context window and sort by price.',
      inputSchema: {
        provider: providerArg,
        tier: tierArg,
        minContextWindow: z.number().int().positive().max(MAX_TOKENS).optional().describe('Only models whose context window is at least this many tokens.'),
        sortBy: z.enum(SORT_KEYS).optional().describe('input, output, blended (3:1 input:output, the default) or context (largest first).'),
      },
      annotations: READ_ONLY,
    },
    (args) =>
      withData(async () => {
        const data = await loadPrices(env);
        const models = sortModels(filterModels(data.models, args), args.sortBy).map(summarizeModel);
        return { unit: data.unit, lastVerified: data.lastVerified, count: models.length, models };
      }),
  );

  server.registerTool(
    'get_model_pricing',
    {
      title: 'Get one model’s full pricing',
      description:
        'Full pricing for one LLM: standard input/output, cached input, cache writes, Batch API, long-context surcharges, off-peak rates, context window, upcoming announced changes and the provider’s pricing page. Accepts an id ("claude-sonnet-5-5") or a name ("Claude Sonnet 5.5").',
      inputSchema: {
        model: z.string().min(1).max(80).describe('Model id or display name.'),
      },
      annotations: READ_ONLY,
    },
    ({ model }) =>
      withData(async () => {
        const data = await loadPrices(env);
        const record = resolveModel(data.models, model);
        return { unit: data.unit, lastVerified: data.lastVerified, model: record };
      }),
  );

  server.registerTool(
    'estimate_cost',
    {
      title: 'Estimate and compare LLM API cost',
      description:
        'Estimate the cost of a workload per request, per day and per 30-day month. Pass specific models to compare them, or omit models to rank the cheapest ones (optionally filtered by provider, tier or context window). Applies prompt-cache, Batch API, long-context and off-peak pricing where the provider publishes it.',
      inputSchema: {
        inputTokens: z.number().int().min(0).max(MAX_TOKENS).describe('Prompt tokens per request.'),
        outputTokens: z.number().int().min(0).max(MAX_TOKENS).describe('Output tokens per request.'),
        requestsPerDay: z.number().int().min(1).max(MAX_REQUESTS_PER_DAY).optional().describe('Requests per day (default 1).'),
        models: z.array(z.string().min(1).max(80)).max(MAX_MODELS_PER_ESTIMATE).optional().describe('Model ids or names to compare. Omit to rank all models.'),
        cachedInputShare: z.number().min(0).max(1).optional().describe('Fraction of input tokens served from the prompt cache, 0 to 1 (default 0).'),
        batch: z.boolean().optional().describe('Use Batch API prices where offered.'),
        offPeak: z.boolean().optional().describe('Use off-peak prices where offered (DeepSeek).'),
        provider: providerArg,
        tier: tierArg,
        minContextWindow: z.number().int().positive().max(MAX_TOKENS).optional(),
        limit: z.number().int().min(1).max(50).optional().describe(`How many ranked results to return when models is omitted (default ${DEFAULT_ESTIMATE_LIMIT}).`),
      },
      annotations: READ_ONLY,
    },
    (args) =>
      withData(async () => {
        const data = await loadPrices(env);
        const candidates = args.models?.length
          ? args.models.map((q) => resolveModel(data.models, q))
          : filterModels(data.models, args);
        const results = candidates
          .map((m) => estimateCost(m, args))
          .sort((a, b) => a.perRequestUSD - b.perRequestUSD);
        const shown = args.models?.length ? results : results.slice(0, args.limit ?? DEFAULT_ESTIMATE_LIMIT);
        return {
          assumptions: {
            inputTokens: args.inputTokens,
            outputTokens: args.outputTokens,
            requestsPerDay: args.requestsPerDay ?? 1,
            cachedInputShare: args.cachedInputShare ?? 0,
            batch: Boolean(args.batch),
            offPeak: Boolean(args.offPeak),
            daysPerMonth: DAYS_PER_MONTH,
            excludes: 'Cache-write charges, tool/search fees, image and audio tokens, taxes.',
          },
          lastVerified: data.lastVerified,
          results: shown,
        };
      }),
  );

  server.registerTool(
    'price_changes',
    {
      title: 'Recent LLM API price changes',
      description:
        'Dated history of LLM API price changes recorded by TokensWatch, newest first. Optionally filter by model and start date. Entries with a note were not confirmed on the provider’s own page.',
      inputSchema: {
        model: z.string().min(1).max(80).optional().describe('Model id or name.'),
        since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Only changes on or after this date (YYYY-MM-DD).'),
        limit: z.number().int().min(1).max(100).optional().describe('Maximum entries (default 20).'),
      },
      annotations: READ_ONLY,
    },
    (args) =>
      withData(async () => {
        const [changes, prices] = await Promise.all([loadChanges(env), args.model ? loadPrices(env) : null]);
        const modelId = args.model ? resolveModel(prices.models, args.model).id : undefined;
        const list = filterChanges(changes.changes, { modelId, since: args.since, limit: args.limit });
        return { lastPriceChange: changes.lastPriceChange, count: list.length, changes: list };
      }),
  );
}

/** Resolve a model query or throw a user-facing error with suggestions. */
function resolveModel(models, query) {
  const { model, suggestions } = findModel(models, query);
  if (model) return model;
  const hint = suggestions.length
    ? `Did you mean: ${suggestions.join(', ')}?`
    : `Known ids: ${models.map((m) => m.id).join(', ')}.`;
  throw new ToolInputError(`No model matches "${query}". ${hint}`);
}

class ToolInputError extends Error {}

/** Run a handler and wrap its result (or a known failure) as MCP content. */
async function withData(run) {
  try {
    const result = await run();
    return { content: [{ type: 'text', text: JSON.stringify({ ...result, attribution: ATTRIBUTION }, null, 2) }] };
  } catch (err) {
    if (err instanceof ToolInputError || err instanceof DataUnavailableError) {
      return { isError: true, content: [{ type: 'text', text: err.message }] };
    }
    throw err;
  }
}
