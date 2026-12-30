/** tests/fixtures/modern-server.mjs — Raw stdio peer that speaks both protocol eras; importing the SDK would double its start-up. */
import { createInterface } from 'node:readline';

const identity = { name: 'modern-stdio', version: '1.0.0' };
const capabilities = { tools: {} };
const complete = { resultType: 'complete', ttlMs: 0, cacheScope: 'private' };
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const results = {
    initialize: { protocolVersion: params.protocolVersion, capabilities, serverInfo: identity },
    'server/discover': {
      ...complete,
      supportedVersions: ['2026-07-28'],
      capabilities,
      _meta: { 'io.modelcontextprotocol/serverInfo': identity },
    },
    'tools/list': {
      ...complete,
      tools: [{ name: 'modern-tool', inputSchema: { type: 'object' } }],
    },
  };
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: results[method] })}\n`);
});
