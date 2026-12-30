/** tests/http.test.ts — Real loopback HTTP verifies modern and legacy SDK serving. */
import { afterEach, expect, jest, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler, InMemoryTransport, Server } from '@modelcontextprotocol/server';
import { McpReporter } from '../src/index.js';

/**
 * A deadline test fakes the clock and moves it only once its peer has stalled, so an exchange that
 * should succeed never races the deadline, however slow the machine.
 */
const TIMEOUT_MS = 30_000;
afterEach(() => {
  jest.useRealTimers();
});

for (const protocolEra of ['legacy', 'auto', '2026-07-28'] as const) {
  test(`HTTP ${protocolEra} reports modern definitions and preserves private headers`, async () => {
    const methods: string[] = [];
    const auth: (string | null)[] = [];
    const handler = createMcpHandler(() => {
      const server = new Server(
        { name: 'http-fixture', version: '7.0.0', title: 'HTTP fixture' },
        { capabilities: { tools: {}, prompts: {} }, instructions: 'HTTP instructions' },
      );
      server.setRequestHandler('tools/list', async (request) => ({
        tools: [
          {
            name: request.params?.cursor === undefined ? 'first-tool' : 'second-tool',
            inputSchema: {
              type: 'object',
              properties: { invalid: { type: 'object', 'x-mcp-header': 'Bad Header' } },
            },
            _meta: { complete: true },
          },
        ],
        ...(request.params?.cursor === undefined ? { nextCursor: 'next' } : {}),
      }));
      server.setRequestHandler('prompts/list', async () => ({
        prompts: [{ name: 'http-prompt' }],
      }));
      return server;
    });
    const http = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        auth.push(request.headers.get('authorization'));
        if (request.method === 'POST') {
          const message = await request.clone().json();
          methods.push(message.method);
        }
        return handler.fetch(request);
      },
    });
    const dir = await mkdtemp(join(tmpdir(), 'mcp-reporter-http-'));
    try {
      const config = join(dir, 'config.json');
      const outputPath = join(dir, 'report.md');
      await writeFile(
        config,
        JSON.stringify({
          mcpServers: {
            remote: {
              url: `${http.url}private-path?token=query-secret#fragment-secret`,
              headers: { Authorization: 'Bearer header-secret' },
            },
          },
        }),
      );
      await new McpReporter(config, { outputPath, protocolEra }).run();
      const report = await readFile(outputPath, 'utf8');
      for (const value of [
        'first-tool',
        'second-tool',
        'Bad Header',
        'http-prompt',
        'http-fixture',
        'HTTP instructions',
      ])
        expect(report).toContain(value);
      expect(auth.every((value) => value === 'Bearer header-secret')).toBe(true);
      for (const secret of ['header-secret', 'query-secret', 'fragment-secret', 'private-path'])
        expect(report).not.toContain(secret);
      expect(report).toContain(protocolEra === 'legacy' ? 'legacy' : 'modern');
      if (protocolEra === 'legacy') expect(methods).not.toContain('server/discover');
      else {
        expect(methods).toContain('server/discover');
        expect(report).toContain('2026-07-28');
      }
      expect(methods).not.toContain('tools/call');
    } finally {
      await handler.close();
      await http.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test('HTTP follows a same-origin redirect and refuses a cross-origin one before sending headers', async () => {
  const handler = createMcpHandler(() => {
    const server = new Server(
      { name: 'redirect-fixture', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler('tools/list', async () => ({
      tools: [{ name: 'redirected-tool', inputSchema: { type: 'object' } }],
    }));
    return server;
  });
  const foreignAuth: (string | null)[] = [];
  const foreign = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      foreignAuth.push(request.headers.get('authorization'));
      return handler.fetch(request);
    },
  });
  const http = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === '/mcp') return Response.redirect(new URL('/mcp/', request.url), 307);
      if (pathname === '/elsewhere') return Response.redirect(new URL('/mcp/', foreign.url), 307);
      return handler.fetch(request);
    },
  });
  const dir = await mkdtemp(join(tmpdir(), 'mcp-reporter-redirect-'));
  try {
    const config = join(dir, 'config.json');
    const outputPath = join(dir, 'report.md');
    const headers = { Authorization: 'Bearer redirect-secret' };
    await writeFile(
      config,
      JSON.stringify({
        mcpServers: {
          sameOrigin: { url: `${http.url}mcp`, headers },
          crossOrigin: { url: `${http.url}elsewhere`, headers },
        },
      }),
    );
    await new McpReporter(config, { outputPath }).run();
    const report = await readFile(outputPath, 'utf8');
    expect(report).toContain('redirected-tool');
    expect(report).toContain('## sameOrigin');
    expect(report).toContain('| crossOrigin | HTTP 307 redirect not followed');
    expect(report).not.toContain('## crossOrigin');
    expect(foreignAuth).toEqual([]);
    expect(report).not.toContain('redirect-secret');
  } finally {
    await handler.close();
    await http.stop(true);
    await foreign.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});

for (const status of [401, 403, 500]) {
  test(`HTTP ${status} remains a safe, distinguishable connection failure`, async () => {
    const http = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response('private-error-secret', { status }),
    });
    const dir = await mkdtemp(join(tmpdir(), 'mcp-reporter-auth-'));
    try {
      const config = join(dir, 'config.json');
      const outputPath = join(dir, 'report.md');
      await writeFile(
        config,
        JSON.stringify({
          mcpServers: {
            remote: { url: `${http.url}secret-path`, headers: { Authorization: 'Bearer secret' } },
          },
        }),
      );
      await new McpReporter(config, { outputPath, protocolEra: 'auto' }).run();
      const report = await readFile(outputPath, 'utf8');
      expect(report).toContain('Connection Failures');
      expect(report).not.toContain('secret');
      expect(report).toContain(String(status));
    } finally {
      await http.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test('HTTP discovery timeout is a failure rather than a legacy fallback', async () => {
  jest.useFakeTimers();
  let requests = 0;
  const http = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (request) => {
      requests++;
      const aborted = new Promise<void>((resolve) =>
        request.signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      jest.advanceTimersByTime(TIMEOUT_MS);
      await aborted;
      return new Response(null, { status: 499 });
    },
  });
  const dir = await mkdtemp(join(tmpdir(), 'mcp-reporter-timeout-'));
  try {
    const config = join(dir, 'config.json');
    const outputPath = join(dir, 'report.md');
    await writeFile(config, JSON.stringify({ mcpServers: { remote: { url: String(http.url) } } }));
    await new McpReporter(config, {
      outputPath,
      protocolEra: 'auto',
      timeoutMs: TIMEOUT_MS,
    }).run();
    const report = await readFile(outputPath, 'utf8');
    expect(report).toContain('Connection Failures');
    expect(report.replaceAll('\\', '')).toContain('REQUEST_TIMEOUT');
    expect(requests).toBe(1);
  } finally {
    await http.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});

for (const stall of ['headers', 'body'] as const) {
  test(`HTTP initialized notification timeout aborts stalled ${stall} and continues reporting`, async () => {
    jest.useFakeTimers();
    const stalled = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const healthyDone = Promise.withResolvers<void>();
    const http = createServer(async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405).end();
        return;
      }
      let body = '';
      for await (const chunk of request) body += chunk;
      const message = JSON.parse(body);
      if (message.method === 'initialize') {
        response.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              protocolVersion: message.params.protocolVersion,
              serverInfo: { name: 'timeout-fixture', version: '1' },
              capabilities: {},
            },
          }),
        );
      } else {
        // The response never ends, so it closes only when the reporter aborts the request.
        response.on('close', aborted.resolve);
        if (stall === 'body') {
          response.writeHead(202, { 'content-type': 'text/plain' });
          response.flushHeaders();
          response.write('unfinished');
        }
        stalled.resolve();
      }
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    const address = http.address();
    if (!address || typeof address === 'string') throw new Error('Expected loopback TCP address');
    const url = `http://127.0.0.1:${address.port}/`;
    const healthy = new Server({ name: 'healthy-fixture', version: '1' }, { capabilities: {} });
    healthy.onclose = healthyDone.resolve;
    const [healthyClient, healthyServer] = InMemoryTransport.createLinkedPair();
    await healthy.connect(healthyServer);
    const dir = await mkdtemp(join(tmpdir(), 'mcp-reporter-initialized-timeout-'));
    try {
      const config = join(dir, 'config.json');
      const outputPath = join(dir, 'report.md');
      await writeFile(
        config,
        JSON.stringify({
          mcpServers: { stalled: { url }, healthy: { command: 'unused' } },
        }),
      );
      const run = new McpReporter(config, {
        outputPath,
        timeoutMs: TIMEOUT_MS,
        transportFactory: (_config, id) =>
          id === 'healthy' ? healthyClient : new StreamableHTTPClientTransport(new URL(url)),
      }).run();
      await Promise.all([stalled.promise, healthyDone.promise]);
      jest.advanceTimersByTime(TIMEOUT_MS);
      await run;
      const report = await readFile(outputPath, 'utf8');
      expect(report).toContain('Connection Failures');
      expect(report.replaceAll('\\', '')).toContain('REQUEST_TIMEOUT');
      expect(report).toContain('## healthy');
      await aborted.promise;
    } finally {
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });
}

for (const ending of ['accepted', 'refused', 'stalled'] as const) {
  test(`HTTP session is ended after collection without costing the report: DELETE ${ending}`, async () => {
    jest.useFakeTimers();
    const ended: { session: string | string[] | undefined; auth: string | undefined }[] = [];
    const http = createServer(async (request, response) => {
      if (request.method === 'DELETE') {
        ended.push({
          session: request.headers['mcp-session-id'],
          auth: request.headers.authorization,
        });
        if (ending === 'stalled') jest.advanceTimersByTime(TIMEOUT_MS);
        else response.writeHead(ending === 'accepted' ? 200 : 500).end();
        return;
      }
      if (request.method !== 'POST') {
        response.writeHead(405).end();
        return;
      }
      let body = '';
      for await (const chunk of request) body += chunk;
      const message = JSON.parse(body);
      if (message.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      const result =
        message.method === 'initialize'
          ? {
              protocolVersion: message.params.protocolVersion,
              serverInfo: { name: 'session-fixture', version: '1' },
              capabilities: { tools: {} },
            }
          : { tools: [{ name: 'session-tool', inputSchema: { type: 'object' } }] };
      response
        .writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'session-1' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    const address = http.address();
    if (!address || typeof address === 'string') throw new Error('Expected loopback TCP address');
    const dir = await mkdtemp(join(tmpdir(), 'mcp-reporter-session-'));
    try {
      const config = join(dir, 'config.json');
      const outputPath = join(dir, 'report.md');
      const messages: string[] = [];
      await writeFile(
        config,
        JSON.stringify({
          mcpServers: {
            stateful: {
              url: `http://127.0.0.1:${address.port}/mcp`,
              headers: { Authorization: 'Bearer session-secret' },
            },
          },
        }),
      );
      await new McpReporter(config, {
        outputPath,
        timeoutMs: TIMEOUT_MS,
        progressCallback: (event) => {
          if (event.stage === 'error') messages.push(event.message);
        },
      }).run();
      expect(ended).toEqual([{ session: 'session-1', auth: 'Bearer session-secret' }]);
      const report = await readFile(outputPath, 'utf8');
      expect(report).toContain('session-tool');
      expect(report).not.toContain('incomplete');
      expect(messages).toEqual([]);
    } finally {
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });
}
