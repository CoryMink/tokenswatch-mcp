import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mcpUsage } from '../src/usage.js';

test('initialize records the client app name, tools/call the tool name', () => {
  const init = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'Claude-Code', version: '2' } } });
  assert.deepEqual(mcpUsage(init), [{ method: 'initialize', tool: '', client: 'claude-code' }]);
  const call = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'estimate_cost', arguments: {} } });
  assert.deepEqual(mcpUsage(call), [{ method: 'tools/call', tool: 'estimate_cost', client: '' }]);
});

test('batches are counted per message and notifications are skipped', () => {
  const batch = JSON.stringify([
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
  ]);
  assert.deepEqual(mcpUsage(batch), [{ method: 'tools/list', tool: '', client: '' }]);
});

test('junk and unsafe names are dropped', () => {
  assert.deepEqual(mcpUsage('not json'), []);
  assert.deepEqual(mcpUsage('null'), []);
  const evil = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: "x'; DROP TABLE mcp_calls;--" } });
  assert.deepEqual(mcpUsage(evil), [{ method: 'tools/call', tool: '', client: '' }]);
});
