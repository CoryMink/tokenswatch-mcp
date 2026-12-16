// Loads the public dataset. The site Worker is reached through a service
// binding (SITE) when one is configured, otherwise over the public internet.

export const DATA_BASE = 'https://tokenswatch.net/data/v1/';
const FETCH_TIMEOUT_MS = 10_000;
const EDGE_CACHE_SECONDS = 600;

/**
 * Fetch and parse one dataset file.
 * @param {string} file  e.g. 'prices.json'
 * @param {{ SITE?: { fetch: typeof fetch } }} env
 * @returns {Promise<any>}
 */
export async function loadJson(file, env = {}) {
  const url = new URL(file, DATA_BASE).toString();
  const hit = memo.get(url);
  if (hit && hit.expires > Date.now()) return hit.body;

  const body = await fetchJson(url, env);
  memo.set(url, { body, expires: Date.now() + MEMO_TTL_MS });
  return body;
}

// Per-isolate memo so a burst of tool calls doesn't refetch the same file.
// The data only changes twice a day, so five minutes is safe.
const MEMO_TTL_MS = 5 * 60 * 1000;
const memo = new Map();

/** Test hook: forget memoised responses. */
export function clearMemo() {
  memo.clear();
}

/** Try the service binding first, then the public URL. */
async function fetchJson(url, env) {
  const fetchers = env.SITE ? [env.SITE, globalThis] : [globalThis];
  let lastError = 'no fetcher';
  for (const fetcher of fetchers) {
    try {
      return await fetchOnce(fetcher, url);
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  throw new DataUnavailableError(`Could not load ${url}: ${lastError}`);
}

async function fetchOnce(fetcher, url) {
  const res = await fetcher.fetch(url, {
    // Lets the site count dataset loads from this server apart from other clients.
    headers: { accept: 'application/json', 'x-tokenswatch-client': 'mcp' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    cf: { cacheTtl: EDGE_CACHE_SECONDS, cacheEverything: true },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.json().catch(() => null);
  if (!body || typeof body !== 'object') throw new Error('response was not JSON');
  return body;
}

/** Load prices.json and check the fields every tool relies on. */
export async function loadPrices(env) {
  const data = await loadJson('prices.json', env);
  if (!Array.isArray(data.models) || data.models.length === 0) {
    throw new DataUnavailableError('prices.json has no models');
  }
  return data;
}

/** Load changes.json. */
export async function loadChanges(env) {
  const data = await loadJson('changes.json', env);
  if (!Array.isArray(data.changes)) throw new DataUnavailableError('changes.json has no changes array');
  return data;
}

export class DataUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DataUnavailableError';
  }
}
