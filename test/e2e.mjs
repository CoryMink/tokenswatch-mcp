// End-to-end smoke test against a running server (wrangler dev or production).
// Usage: node test/e2e.mjs [baseUrl]   default http://localhost:8787
import assert from 'node:assert/strict';

const base = process.argv[2] ?? 'http://localhost:8787';
const endpoint = `${base}/mcp`;
let nextId = 1;

async function rpc(method, params) {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', 'x-tokenswatch-test': '1' },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
  });
  assert.equal(res.status, 200, `${method} -> HTTP ${res.status}: ${await res.clone().text()}`);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const msg = await res.json();
  assert.ok(!msg.error, `${method} error: ${JSON.stringify(msg.error)}`);
  return msg.result;
}

async function call(name, args) {
  const result = await rpc('tools/call', { name, arguments: args });
  return { isError: Boolean(result.isError), text: result.content[0].text };
}

const init = await rpc('initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'e2e', version: '0' },
});
assert.equal(init.serverInfo.name, 'tokenswatch');
console.log('initialize ok, protocol', init.protocolVersion);

const { tools } = await rpc('tools/list', {});
assert.deepEqual(tools.map((t) => t.name).sort(), ['estimate_cost', 'get_model_pricing', 'list_models', 'price_changes']);
console.log('tools/list ok:', tools.map((t) => t.name).join(', '));

const list = JSON.parse((await call('list_models', { provider: 'anthropic', sortBy: 'input' })).text);
assert.ok(list.count > 0 && list.models.every((m) => m.provider === 'Anthropic'));
console.log('list_models ok:', list.count, 'Anthropic models, cheapest', list.models[0].id);

const one = JSON.parse((await call('get_model_pricing', { model: 'Claude Sonnet 5.5' })).text);
assert.equal(one.model.id, 'claude-sonnet-5-5');
console.log('get_model_pricing ok:', one.model.id, one.model.inputPerMTok, '/', one.model.outputPerMTok);

const est = JSON.parse((await call('estimate_cost', { inputTokens: 2000, outputTokens: 500, requestsPerDay: 1000, limit: 3 })).text);
assert.equal(est.results.length, 3);
console.log('estimate_cost ok, cheapest 3:', est.results.map((r) => `${r.id} $${r.perMonthUSD}/mo`).join(', '));

const changes = JSON.parse((await call('price_changes', { limit: 2 })).text);
assert.ok(Array.isArray(changes.changes));
console.log('price_changes ok:', changes.count, 'entries');

const bad = await call('get_model_pricing', { model: 'gpt' });
assert.ok(bad.isError && /Did you mean/.test(bad.text));
console.log('bad model handled:', bad.text.slice(0, 70));

const preflight = await fetch(endpoint, { method: 'OPTIONS' });
assert.equal(preflight.status, 204);
console.log('CORS preflight ok\nALL PASSED');
