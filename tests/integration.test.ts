/** tests/integration.test.ts — SDK fixtures exercise complete reports and transport cleanup. */
import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerCapabilities, Transport } from '@modelcontextprotocol/server';
import {
  InMemoryTransport,
  ProtocolError,
  ProtocolErrorCode,
  Server,
} from '@modelcontextprotocol/server';
import { McpReporter } from '../src/index.js';
import type { ReportOptions } from '../src/types/index.js';

async function fixture(
  capabilities: ServerCapabilities = { tools: {}, resources: {}, prompts: {} },
) {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-reporter-memory-'));
  const configPath = join(dir, 'config.json');
  const outputPath = join(dir, 'report.md');
  await writeFile(
    configPath,
    JSON.stringify({ mcpServers: { fixture: { command: 'unused', args: [] } } }),
  );
  const server = new Server(
    { name: 'fixture-implementation', title: 'Fixture title', version: '3.2.1' },
    {
      supportedProtocolVersions: ['2026-07-28', '2025-11-25', '2025-03-26', '2024-11-05'],
      capabilities,
      instructions: 'Read the catalog.\nDo not execute tools.',
    },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const send = spyOn(clientTransport, 'send');
  const close = spyOn(clientTransport, 'close');
  const output = {
    tools: [
      {
        name: 'lookup',
        title: 'Lookup title',
        inputSchema: {
          type: 'object' as const,
          properties: { id: { type: 'string', 'x-mcp-header': 'Record' } },
        },
        outputSchema: { type: 'object' as const },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        icons: [{ src: 'https://example.com/icon.svg' }],
        _meta: { vendor: { nested: ['retained'] } },
      },
    ],
  };
  if (capabilities.tools) server.setRequestHandler('tools/list', async () => output);
  if (capabilities.resources) {
    server.setRequestHandler('resources/list', async () => ({
      resources: [
        {
          name: 'record',
          title: 'Record',
          uri: 'data://record',
          mimeType: 'text/plain',
          size: 17,
          annotations: { audience: ['assistant'], priority: 0.5 },
        },
      ],
    }));
    server.setRequestHandler('resources/templates/list', async () => ({
      resourceTemplates: [
        { name: 'records', uriTemplate: 'data://{id}', _meta: { retainedTemplate: true } },
      ],
    }));
  }
  if (capabilities.prompts)
    server.setRequestHandler('prompts/list', async () => ({
      prompts: [
        {
          name: 'greeting',
          arguments: [{ name: 'person', description: 'A name', required: true }],
        },
        { name: 'empty-prompt' },
      ],
    }));
  await server.connect(serverTransport);
  const run = async (options: Partial<ReportOptions> = {}) => {
    await new McpReporter(configPath, {
      outputPath,
      transportFactory: () => clientTransport,
      ...options,
    }).run();
    return readFile(outputPath, 'utf8');
  };
  return {
    dir,
    configPath,
    outputPath,
    server,
    clientTransport,
    serverTransport,
    send,
    close,
    run,
    cleanup: async () => {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

for (const protocolEra of ['legacy', 'auto'] as const) {
  test(`${protocolEra} collects all descriptor classes and metadata without executing them`, async () => {
    const f = await fixture();
    try {
      const report = await f.run({ protocolEra });
      for (const value of [
        'lookup',
        'Lookup title',
        'Output Schema',
        'readOnlyHint',
        'retained',
        'data://record',
        'data://{id}',
        'greeting',
        'person',
        'empty-prompt',
        'fixture-implementation',
        '3.2.1',
        'Read the catalog',
      ]) {
        expect(report).toContain(value);
      }
      const methods = f.send.mock.calls.map(([message]) =>
        'method' in message ? message.method : undefined,
      );
      expect(methods).not.toContain('tools/call');
      expect(methods).not.toContain('resources/read');
      expect(methods).not.toContain('prompts/get');
      expect(methods).not.toContain('ping');
      if (protocolEra === 'legacy') {
        expect(methods).not.toContain('server/discover');
        expect(report).toContain('legacy');
      } else {
        expect(methods).toContain('server/discover');
        expect(report).toContain('legacy');
      }
      expect(f.close).toHaveBeenCalled();
    } finally {
      await f.cleanup();
    }
  });
}

test('unadvertised, successful empty, and failed lists are distinct', async () => {
  const f = await fixture({ tools: {}, resources: {} });
  try {
    f.server.setRequestHandler('tools/list', async () => ({ tools: [] }));
    f.server.setRequestHandler('resources/list', async () => {
      throw new ProtocolError(ProtocolErrorCode.MethodNotFound, 'SECRET peer message');
    });
    const report = await f.run({ includeServerMetadata: false });
    expect(report).toContain('No entries returned');
    expect(report).toContain('Not advertised');
    expect(report).toContain('Incomplete');
    expect(report).toContain('-32601');
    expect(report).not.toContain('SECRET');
    expect(report).toContain('data://{id}');
    expect(
      f.send.mock.calls.some(
        ([message]) => 'method' in message && message.method === 'prompts/list',
      ),
    ).toBe(false);
  } finally {
    await f.cleanup();
  }
});

for (const mode of [
  'three-pages',
  'empty-page',
  'empty-cursor',
  'cycle',
  'limit',
  'late-error',
] as const) {
  test(`${mode} pagination preserves honest counts for every list`, async () => {
    const f = await fixture();
    const calls: Record<string, number> = {};
    function page(method: string, cursor: string | undefined) {
      calls[method] = (calls[method] ?? 0) + 1;
      const n = calls[method] - 1;
      if (mode === 'late-error' && n === 2)
        throw new ProtocolError(ProtocolErrorCode.InternalError, 'fixture failure');
      const nextCursor =
        mode === 'cycle'
          ? 'same'
          : mode === 'limit'
            ? String(n + 1)
            : n < 2
              ? mode === 'empty-cursor' && n === 0
                ? ''
                : String(n + 1)
              : undefined;
      if (mode === 'empty-cursor' && n === 1) expect(cursor).toBe('');
      return { n, nextCursor, empty: mode === 'empty-page' && n === 1 };
    }
    f.server.setRequestHandler('tools/list', async (request) => {
      const p = page('tools', request.params?.cursor);
      return {
        tools: p.empty ? [] : [{ name: `tool-page-${p.n}`, inputSchema: { type: 'object' } }],
        nextCursor: p.nextCursor,
      };
    });
    f.server.setRequestHandler('resources/list', async (request) => {
      const p = page('resources', request.params?.cursor);
      return {
        resources: p.empty ? [] : [{ name: `resource-page-${p.n}`, uri: `data://${p.n}` }],
        nextCursor: p.nextCursor,
      };
    });
    f.server.setRequestHandler('resources/templates/list', async (request) => {
      const p = page('templates', request.params?.cursor);
      return {
        resourceTemplates: p.empty
          ? []
          : [{ name: `template-page-${p.n}`, uriTemplate: `data://${p.n}/{id}` }],
        nextCursor: p.nextCursor,
      };
    });
    f.server.setRequestHandler('prompts/list', async (request) => {
      const p = page('prompts', request.params?.cursor);
      return { prompts: p.empty ? [] : [{ name: `prompt-page-${p.n}` }], nextCursor: p.nextCursor };
    });
    try {
      const report = await f.run({ maxPages: mode === 'limit' ? 2 : 10 });
      for (const label of ['tool', 'resource', 'template', 'prompt'])
        expect(report).toContain(`${label}-page-0`);
      if (['three-pages', 'empty-page', 'empty-cursor'].includes(mode)) {
        for (const label of ['tool', 'resource', 'template', 'prompt'])
          expect(report).toContain(`${label}-page-2`);
        expect(report).not.toContain('Incomplete');
      } else {
        expect(report).toContain('incomplete');
        expect(Object.values(calls).every((count) => count <= 3)).toBe(true);
      }
    } finally {
      await f.cleanup();
    }
  });
}

test('a malformed response is incomplete, not an empty successful list', async () => {
  const f = await fixture({ tools: {} });
  const send = f.serverTransport.send.bind(f.serverTransport);
  spyOn(f.serverTransport, 'send').mockImplementation((message) =>
    send(
      'result' in message && 'tools' in message.result
        ? { ...message, result: { tools: 'invalid' } }
        : message,
    ),
  );
  try {
    const report = await f.run();
    expect(report).toContain('incomplete');
    expect(report).not.toContain('No entries returned');
  } finally {
    await f.cleanup();
  }
});

/** Raw JSON-RPC peer for either era; an SDK server refuses to send the invalid pages these tests need. */
function rawPeer(
  capabilities: ServerCapabilities,
  list: (method: string, cursor: unknown) => Record<string, unknown>,
): Transport {
  const modern = { resultType: 'complete', ttlMs: 0, cacheScope: 'private' };
  const transport: Transport = {
    start: async () => {},
    close: async () => transport.onclose?.(),
    send: async (message) => {
      if (!('method' in message) || !('id' in message)) return;
      const { id, method, params } = message;
      const result =
        method === 'initialize'
          ? {
              protocolVersion: params?.protocolVersion,
              capabilities,
              serverInfo: { name: 'raw', version: '1' },
            }
          : method === 'server/discover'
            ? { ...modern, supportedVersions: ['2026-07-28'], capabilities }
            : { ...modern, ...list(method, params?.cursor) };
      transport.onmessage?.({ jsonrpc: '2.0', id, result });
    },
  };
  return transport;
}

/** Report on one raw peer, without the Markdown escapes that split field names. */
async function reportOn(peer: Transport, options: Partial<ReportOptions>) {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-reporter-raw-'));
  const configPath = join(dir, 'config.json');
  const outputPath = join(dir, 'report.md');
  try {
    await writeFile(configPath, JSON.stringify({ mcpServers: { raw: { command: 'unused' } } }));
    await new McpReporter(configPath, {
      outputPath,
      transportFactory: () => peer,
      ...options,
    }).run();
    return (await readFile(outputPath, 'utf8')).replaceAll('\\', '');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

for (const protocolEra of ['legacy', '2026-07-28'] as const) {
  test(`${protocolEra}: an invalid definition is named and costs no other entry or page`, async () => {
    const inputSchema = { type: 'object' };
    const report = await reportOn(
      rawPeer({ tools: {} }, (_method, cursor) =>
        cursor === undefined
          ? { tools: [{ name: 'good', inputSchema }, { name: 'no-schema' }], nextCursor: 'next' }
          : {
              tools: [
                { name: 'later', inputSchema },
                { name: 7, inputSchema: { type: 'array' } },
                'not a definition',
              ],
            },
      ),
      { protocolEra },
    );
    expect(report).toContain('### Tools (2 (incomplete))');
    expect(report).toContain('<summary>good</summary>');
    expect(report).toContain('<summary>later</summary>');
    expect(report).toContain(
      '**Incomplete:** Entry 2 ("no-schema") is invalid and left out: inputSchema. Entry 4 is invalid and left out: name, inputSchema.type. Entry 5 is invalid and left out.\n',
    );
    expect(report).not.toContain('INVALID_RESULT');
  });

  test(`${protocolEra}: resources, templates, and prompts keep their valid entries too`, async () => {
    const pages: Record<string, Record<string, unknown>> = {
      'resources/list': { resources: [{ name: 'no-uri' }, { name: 'record', uri: 'data://1' }] },
      'resources/templates/list': {
        resourceTemplates: [
          { name: 'records', uriTemplate: 'data://{id}' },
          { name: 'no-template' },
        ],
      },
      'prompts/list': {
        prompts: [{ name: 'greeting' }, { name: 'bad-argument', arguments: [{ required: true }] }],
      },
    };
    const report = await reportOn(
      rawPeer({ resources: {}, prompts: {} }, (method) => pages[method] ?? {}),
      { protocolEra },
    );
    for (const value of [
      '### Direct Resources (1 (incomplete))',
      'Entry 1 ("no-uri") is invalid and left out: uri.',
      '<summary>record</summary>',
      '### Resource Templates (1 (incomplete))',
      'Entry 2 ("no-template") is invalid and left out: uriTemplate.',
      '<summary>records</summary>',
      '### Prompts (1 (incomplete))',
      'Entry 2 ("bad-argument") is invalid and left out: arguments[0].name.',
      '<summary>greeting</summary>',
    ])
      expect(report).toContain(value);
  });

  test(`${protocolEra}: a page that is itself invalid keeps its entries and stays incomplete`, async () => {
    const tools = [{ name: 'good', inputSchema: { type: 'object' } }];
    const report = await reportOn(
      rawPeer({ tools: {} }, () => ({ tools, nextCursor: null })),
      { protocolEra },
    );
    expect(report).toContain('### Tools (1 (incomplete))');
    expect(report).toContain('<summary>good</summary>');
    expect(report).toContain('**Incomplete:** The list result is invalid: nextCursor.\n');
  });
}

test('a page fault only the SDK can name keeps the entries and its error code', async () => {
  const report = await reportOn(
    rawPeer({ tools: {} }, (_method, cursor) => ({
      ttlMs: undefined,
      tools: [{ name: `tool-${cursor ?? 'first'}`, inputSchema: { type: 'object' } }],
      ...(cursor === undefined ? { nextCursor: 'last' } : {}),
    })),
    { protocolEra: '2026-07-28' },
  );
  expect(report).toContain('### Tools (2 (incomplete))');
  expect(report).toContain('<summary>tool-first</summary>');
  expect(report).toContain('<summary>tool-last</summary>');
  expect(report).toContain('**Incomplete:** MCP connection or request failed (INVALID_RESULT).\n');
});

test('report-write failure closes the successful connection', async () => {
  const f = await fixture();
  try {
    await expect(f.run({ outputPath: f.dir })).rejects.toThrow();
    expect(f.close).toHaveBeenCalled();
  } finally {
    await f.cleanup();
  }
});

test('injected startup failure closes the transport and skips disabled entries', async () => {
  const f = await fixture();
  let starts = 0;
  let closes = 0;
  try {
    await writeFile(
      f.configPath,
      JSON.stringify({
        mcpServers: {
          disabled: { command: 'unused', disabled: true },
          failed: { command: 'unused', env: { KEY: 'sentinel' } },
          working: { command: 'unused' },
        },
      }),
    );
    const report = await f.run({
      transportFactory: (_config, id) => {
        starts++;
        if (id === 'working') return f.clientTransport;
        return {
          start: async () => {
            throw new Error('sentinel');
          },
          send: async () => {},
          close: async () => {
            closes++;
          },
        };
      },
    });
    expect(starts).toBe(2);
    expect(closes).toBeGreaterThan(0);
    expect(report).toContain('Connection Failures');
    expect(report).toContain('lookup');
    expect(report).not.toContain('sentinel');
  } finally {
    await f.cleanup();
  }
});

test('startup failures report the system error code, never the message around it', async () => {
  const f = await fixture();
  const failures: Record<string, Error> = {
    // Node's fetch hides the network error in `cause`; Bun and child processes set `code` directly.
    dns: new TypeError('fetch failed', {
      cause: Object.assign(new Error('getaddrinfo ENOTFOUND sentinel'), { code: 'ENOTFOUND' }),
    }),
    denied: Object.assign(new Error('spawn sentinel EACCES'), { code: 'EACCES' }),
    opaque: Object.assign(new Error('sentinel'), { code: 'sentinel value' }),
  };
  try {
    await writeFile(
      f.configPath,
      JSON.stringify({
        mcpServers: Object.fromEntries(
          Object.keys(failures).map((id) => [id, { command: 'unused' }]),
        ),
      }),
    );
    const report = await f.run({
      transportFactory: (_config, id) => ({
        start: async () => {
          throw failures[id];
        },
        send: async () => {},
        close: async () => {},
      }),
    });
    expect(report).toContain('| dns | Connection or request failed (ENOTFOUND);');
    expect(report).toContain('| denied | Connection or request failed (EACCES);');
    expect(report).toContain('| opaque | Connection or request failed;');
    expect(report).not.toContain('sentinel');
  } finally {
    await f.cleanup();
  }
});

test('a missing working directory is named as a possible cause of a failed start', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-reporter-cwd-'));
  try {
    const config = join(dir, 'config.json');
    const outputPath = join(dir, 'report.md');
    await writeFile(
      config,
      JSON.stringify({
        mcpServers: { misplaced: { command: 'node', cwd: join(dir, 'missing') } },
      }),
    );
    await new McpReporter(config, { outputPath }).run();
    const report = await readFile(outputPath, 'utf8');
    expect(report).toMatch(/\| misplaced \| .*\bcwd\b/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** One in-memory SDK server per configured ID, connected through `transportFactory`. */
async function servers(ids: string[], listTools: (id: string) => Promise<void> = async () => {}) {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-reporter-many-'));
  const configPath = join(dir, 'config.json');
  const outputPath = join(dir, 'report.md');
  await writeFile(
    configPath,
    JSON.stringify({
      mcpServers: Object.fromEntries(ids.map((id) => [id, { command: 'unused' }])),
    }),
  );
  const open = new Set<string>();
  const peers: Server[] = [];
  let maxOpen = 0;
  const run = async () => {
    await new McpReporter(configPath, {
      outputPath,
      transportFactory: async (_config, id) => {
        const server = new Server({ name: id, version: '1.0.0' }, { capabilities: { tools: {} } });
        server.setRequestHandler('tools/list', async () => {
          await listTools(id);
          return { tools: [{ name: `${id}-tool`, inputSchema: { type: 'object' } }] };
        });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await server.connect(serverTransport);
        peers.push(server);
        open.add(id);
        maxOpen = Math.max(maxOpen, open.size);
        const close = clientTransport.close.bind(clientTransport);
        clientTransport.close = async () => {
          open.delete(id);
          await close();
        };
        return clientTransport;
      },
    }).run();
    return readFile(outputPath, 'utf8');
  };
  return {
    run,
    open,
    maxOpen: () => maxOpen,
    cleanup: async () => {
      await Promise.all(peers.map((server) => server.close()));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test('servers are collected concurrently, in configuration order', async () => {
  const { promise: secondStarted, resolve } = Promise.withResolvers<void>();
  const s = await servers(['first', 'second'], async (id) => {
    if (id === 'first') await secondStarted;
    else resolve();
  });
  try {
    const report = await s.run();
    expect(report).not.toContain('incomplete');
    expect(report.indexOf('## first')).toBeGreaterThan(-1);
    expect(report.indexOf('## first')).toBeLessThan(report.indexOf('## second'));
    expect(report).toContain('first-tool');
  } finally {
    await s.cleanup();
  }
});

test('each connection closes once its lists are collected, not at the end of the run', async () => {
  const ids = Array.from({ length: 10 }, (_, index) => `server-${index}`);
  const s = await servers(ids);
  try {
    const report = await s.run();
    for (const id of ids) expect(report).toContain(`${id}-tool`);
    expect(s.maxOpen()).toBeGreaterThan(1);
    expect(s.maxOpen()).toBeLessThan(ids.length);
    expect(s.open.size).toBe(0);
  } finally {
    await s.cleanup();
  }
});

test('raw collection retains advertised header declarations', async () => {
  const f = await fixture({ tools: {} });
  f.server.setRequestHandler('tools/list', async () => ({
    tools: [
      {
        name: 'invalid-header-tool',
        inputSchema: {
          type: 'object',
          properties: { data: { type: 'object', 'x-mcp-header': 'Bad Name' } },
        },
      },
    ],
  }));
  try {
    const report = await f.run();
    expect(report).toContain('invalid-header-tool');
    expect(report).toContain('Bad Name');
  } finally {
    await f.cleanup();
  }
});
