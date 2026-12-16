// Anonymous usage counts for the MCP server: which methods and tools are called,
// and which MCP client app (e.g. claude-code, cursor) connects. Nothing about
// the caller is stored. Rows go to the TokensWatch stats database (D1 binding STATS).

const SAFE = /^[a-z0-9][a-z0-9._/-]{0,39}$/;
const clean = (value) => {
  const s = String(value ?? '').trim().toLowerCase().slice(0, 40);
  return SAFE.test(s) ? s : '';
};

const UPSERT =
  'INSERT INTO mcp_calls (day, method, tool, client, calls) VALUES (?1, ?2, ?3, ?4, 1) ' +
  'ON CONFLICT (day, method, tool, client) DO UPDATE SET calls = calls + 1';

/**
 * Usage rows from one JSON-RPC body (a message or a batch). Notifications (no id) are skipped.
 * @param {string} body
 * @returns {{ method: string, tool: string, client: string }[]}
 */
export function mcpUsage(body) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [];
  }
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  return messages
    .filter((m) => m && typeof m.method === 'string' && m.id !== undefined && m.id !== null)
    .map((m) => ({
      method: clean(m.method),
      tool: m.method === 'tools/call' ? clean(m.params?.name) : '',
      client: m.method === 'initialize' ? clean(m.params?.clientInfo?.name) : '',
    }))
    .filter((u) => u.method);
}

/**
 * Adds the rows to D1.
 * @param {D1Database} db
 * @param {{ method: string, tool: string, client: string }[]} rows
 */
export async function recordUsage(db, rows) {
  if (!rows.length) return;
  const day = new Date().toISOString().slice(0, 10);
  await db.batch(rows.map((r) => db.prepare(UPSERT).bind(day, r.method, r.tool, r.client)));
}
