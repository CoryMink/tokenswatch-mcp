// Publishes mcp/server.json to the official MCP Registry using HTTP domain
// authentication: the registry fetches https://tokenswatch.net/.well-known/mcp-registry-auth
// (our Ed25519 public key) and checks a signed timestamp from the private key
// in mcp/.registry-key.pem (git-ignored).
//
// Usage (from mcp/):  node scripts/publish-registry.mjs [--dry-run]
// Bump "version" in server.json before republishing; versions are immutable.

import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const REGISTRY = 'https://registry.modelcontextprotocol.io';
const DOMAIN = 'tokenswatch.net';
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const dryRun = process.argv.includes('--dry-run');

const server = JSON.parse(readFileSync(here('../server.json'), 'utf8'));
if (server.description.length > 100) throw new Error(`description is ${server.description.length} chars (max 100)`);

async function getToken() {
  const key = createPrivateKey(readFileSync(here('../.registry-key.pem')));
  const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const signedTimestamp = sign(null, Buffer.from(timestamp), key).toString('hex');
  const res = await fetch(`${REGISTRY}/v0/auth/http`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ domain: DOMAIN, timestamp, signed_timestamp: signedTimestamp }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.registry_token) {
    throw new Error(`auth failed (HTTP ${res.status}): ${JSON.stringify(body).slice(0, 400)}`);
  }
  return body.registry_token;
}

const token = await getToken();
console.log(`Authenticated for ${DOMAIN}.`);
if (dryRun) {
  console.log('Dry run: not publishing.', server.name, server.version);
  process.exit(0);
}

const res = await fetch(`${REGISTRY}/v0/publish`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
  body: JSON.stringify(server),
});
const text = await res.text();
if (!res.ok) {
  console.error(`Publish failed (HTTP ${res.status}): ${text.slice(0, 800)}`);
  process.exit(1);
}
console.log(`Published ${server.name}@${server.version}.`);
