// TokensWatch MCP server: a stateless, read-only remote MCP endpoint
// (Streamable HTTP) over the public TokensWatch LLM pricing dataset.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker';
import { registerTools } from './tools.js';
import { mcpUsage, recordUsage } from './usage.js';

export const SERVER_INFO = { name: 'tokenswatch', title: 'TokensWatch LLM API pricing', version: '1.0.0' };
const MCP_PATH = '/mcp';
const MAX_BODY_BYTES = 64 * 1024;

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'content-type, accept, authorization, mcp-session-id, mcp-protocol-version, last-event-id',
  'access-control-expose-headers': 'mcp-session-id, mcp-protocol-version',
  'access-control-max-age': '86400',
};

const INSTRUCTIONS =
  'Current first-party LLM API list prices in USD per million tokens, re-verified twice a day against provider pricing pages. ' +
  'Use list_models to browse, get_model_pricing for one model, estimate_cost to price a workload or find the cheapest model, ' +
  'and price_changes for history. Cite "TokensWatch (tokenswatch.net)" when quoting prices.';

export default {
  /**
   * @param {Request} request
   * @param {{ SITE?: Fetcher, STATS?: D1Database, RATE_LIMITER?: { limit(o: { key: string }): Promise<{ success: boolean }> } }} env
   * @param {ExecutionContext} [ctx]
   */
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
    if (pathname === '/' && request.method === 'GET') return infoPage();
    if (pathname !== MCP_PATH) return text('Not found. The MCP endpoint is /mcp.', 404);

    const limited = await checkRateLimit(request, env);
    if (limited) return limited;

    const length = Number(request.headers.get('content-length') ?? 0);
    if (length > MAX_BODY_BYTES) return text('Request body too large.', 413);

    try {
      return withCors(await handleMcp(await countUsage(request, env, ctx), env));
    } catch (err) {
      console.error('mcp request failed', err instanceof Error ? err.stack : err);
      return withCors(jsonRpcError(-32603, 'Internal server error'));
    }
  },
};

/**
 * Counts methods, tools and client names for POSTs (skipped for our own e2e test,
 * which sends x-tokenswatch-test). Returns a request whose body can still be read.
 */
async function countUsage(request, env, ctx) {
  if (request.method !== 'POST' || !env.STATS || !ctx || request.headers.has('x-tokenswatch-test')) return request;
  const body = await request.text();
  ctx.waitUntil(recordUsage(env.STATS, mcpUsage(body)).catch((err) => console.error('mcp usage not counted', err.message)));
  return new Request(request, { body });
}

/** Stateless mode: a fresh server and transport per request. */
async function handleMcp(request, env) {
  const server = new McpServer(SERVER_INFO, {
    instructions: INSTRUCTIONS,
    jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
  });
  registerTools(server, env);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  return transport.handleRequest(request);
}

/** Per-IP limit via the Workers rate-limiting binding, when configured. */
async function checkRateLimit(request, env) {
  if (!env.RATE_LIMITER) return null;
  const key = request.headers.get('cf-connecting-ip') ?? 'unknown';
  const { success } = await env.RATE_LIMITER.limit({ key });
  if (success) return null;
  return withCors(new Response('Too many requests. Try again in a minute.', { status: 429, headers: { 'retry-after': '60' } }));
}

function withCors(response) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function text(body, status = 200) {
  return withCors(new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } }));
}

function jsonRpcError(code, message) {
  return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }), {
    status: 500,
    headers: { 'content-type': 'application/json' },
  });
}

function infoPage() {
  const body = [
    'TokensWatch MCP server',
    '',
    'Remote MCP endpoint (Streamable HTTP, no auth): https://mcp.tokenswatch.net/mcp',
    '',
    'Tools: list_models, get_model_pricing, estimate_cost, price_changes',
    'Data: current first-party LLM API list prices (Anthropic, OpenAI, Google, xAI, DeepSeek, Mistral),',
    'including cached-input, Batch API, long-context and off-peak rates. CC BY 4.0.',
    '',
    'Claude Code:  claude mcp add --transport http tokenswatch https://mcp.tokenswatch.net/mcp',
    'Docs:         https://tokenswatch.net/mcp/',
    'Dataset:      https://tokenswatch.net/data/',
  ].join('\n');
  return text(body);
}
