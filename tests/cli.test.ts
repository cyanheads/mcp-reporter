/** tests/cli.test.ts — CLI options and exit status, and stdio negotiation with synthetic child processes. */
import { afterEach, expect, jest, spyOn, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createMcpHandler, Server } from '@modelcontextprotocol/server';
import { runCli } from '../src/cli.js';
import { McpReporter } from '../src/index.js';
import { VERSION } from '../src/version.js';

afterEach(() => {
  jest.useRealTimers();
});

class Exit extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`exit ${status}`);
    this.status = status;
  }
}
/** Run the CLI in this process, since starting one per check makes the suite as slow as the machine. */
async function cli(args: string[]) {
  let stdout = '';
  let stderr = '';
  const spies = [
    spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout += chunk;
      return true;
    }),
    spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr += chunk;
      return true;
    }),
    spyOn(console, 'log').mockImplementation((line) => {
      stdout += `${line}\n`;
    }),
    spyOn(console, 'error').mockImplementation((line) => {
      stderr += `${line}\n`;
    }),
    spyOn(process, 'exit').mockImplementation((status) => {
      throw new Exit(Number(status ?? 0));
    }),
  ];
  try {
    await runCli(['node', 'mcp-reporter', ...args]);
    return { stdout, stderr, code: Number(process.exitCode ?? 0) };
  } catch (error) {
    if (!(error instanceof Exit)) throw error;
    return { stdout, stderr, code: error.status };
  } finally {
    for (const spy of spies) spy.mockRestore();
    process.exitCode = 0;
  }
}
/** Loopback MCP server with one tool, in this process. */
function httpFixture() {
  const handler = createMcpHandler(() => {
    const server = new Server(
      { name: 'cli-fixture', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler('tools/list', async () => ({
      tools: [{ name: 'cli-tool', inputSchema: { type: 'object' } }],
    }));
    return server;
  });
  const http = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request) => handler.fetch(request),
  });
  return {
    url: String(http.url),
    async [Symbol.asyncDispose]() {
      await handler.close();
      await http.stop(true);
    },
  };
}
test('the CLI entry point prints the package version', async () => {
  const child = Bun.spawn([process.execPath, 'src/cli.ts', '--version'], { stdout: 'pipe' });
  expect((await new Response(child.stdout).text()).trim()).toBe(VERSION);
  expect(await child.exited).toBe(0);
});
for (const args of [
  ['--protocol-era', 'invalid'],
  ['--max-pages', '0'],
]) {
  test(`CLI rejects ${args.join(' ')}`, async () => {
    const { code, stderr } = await cli(args);
    expect(code).toBe(1);
    expect(stderr).toContain(`option '${args[0]}`);
  });
}
test('negative CLI flags hide their sections and quiet mode produces no progress', async () => {
  await using fixture = httpFixture();
  const dir = await mkdtemp(join(tmpdir(), 'mcp-reporter-cli-'));
  try {
    const config = join(dir, 'config.json');
    const output = join(dir, 'report.md');
    await writeFile(config, JSON.stringify({ mcpServers: { fixture: { url: fixture.url } } }));
    const result = await cli([
      '--config',
      config,
      '--output',
      output,
      '--no-schemas',
      '--no-metadata',
      '--no-examples',
      '--quiet',
    ]);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
    const report = await readFile(output, 'utf8');
    expect(report).toContain('cli-tool');
    expect(report).not.toContain('Input Schema');
    expect(report).not.toContain('Server Information');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test('progress names the server behind each failure', async () => {
  await using fixture = httpFixture();
  const dir = await mkdtemp(join(tmpdir(), 'mcp-reporter-cli-'));
  try {
    const config = join(dir, 'config.json');
    await writeFile(
      config,
      JSON.stringify({
        mcpServers: {
          missing: { command: join(dir, 'missing-command') },
          fixture: { url: fixture.url },
        },
      }),
    );
    const result = await cli(['--config', config, '--output', join(dir, 'report.md')]);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('missing: Executable not found');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test('invalid JSON fails without printing the credential-bearing content', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-reporter-cli-'));
  try {
    const config = join(dir, 'config.json');
    await writeFile(config, '{"password":"secret-sentinel" invalid');
    const result = await cli(['--config', config, '--quiet']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('not valid JSON');
    expect(result.stderr).not.toContain('secret-sentinel');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
for (const protocolEra of ['legacy', 'auto', '2026-07-28'] as const) {
  test(`SDK stdio fixture supports ${protocolEra}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcp-reporter-stdio-'));
    try {
      const config = join(dir, 'config.json');
      const outputPath = join(dir, 'report.md');
      await writeFile(
        config,
        JSON.stringify({
          mcpServers: {
            fixture: { command: 'node', args: [resolve('tests/fixtures/modern-server.mjs')] },
          },
        }),
      );
      await new McpReporter(config, { outputPath, protocolEra }).run();
      const report = await readFile(outputPath, 'utf8');
      expect(report).toContain('modern-tool');
      expect(report).toContain(protocolEra === 'legacy' ? 'legacy' : '2026-07-28');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}
test('pinned modern mode rejects a legacy-only peer without aborting the report', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-reporter-pin-'));
  try {
    const config = join(dir, 'config.json');
    const outputPath = join(dir, 'report.md');
    await writeFile(
      config,
      JSON.stringify({
        mcpServers: {
          legacy: { command: 'node', args: [resolve('tests/fixtures/legacy-server.mjs')] },
        },
      }),
    );
    await new McpReporter(config, { outputPath, protocolEra: '2026-07-28' }).run();
    expect((await readFile(outputPath, 'utf8')).replaceAll('\\', '')).toContain(
      'ERA_NEGOTIATION_FAILED',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const mode of ['--silent-probe', '--exit-on-probe']) {
  test(`auto falls back after ${mode} and reaps both stdio processes`, async () => {
    const timeoutMs = 30_000;
    // The clock moves only when the fixture reports that it is ignoring the probe.
    jest.useFakeTimers();
    const ignored = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        jest.advanceTimersByTime(timeoutMs);
        return new Response();
      },
    });
    const dir = await mkdtemp(join(tmpdir(), 'mcp-reporter-probe-'));
    try {
      const config = join(dir, 'config.json');
      const outputPath = join(dir, 'report.md');
      const pids = join(dir, 'pids.txt');
      await writeFile(
        config,
        JSON.stringify({
          mcpServers: {
            legacy: {
              command: 'node',
              args: [resolve('tests/fixtures/legacy-server.mjs'), mode],
              env: { FIXTURE_PID_FILE: pids, FIXTURE_PROBE_URL: String(ignored.url) },
            },
          },
        }),
      );
      await new McpReporter(config, { outputPath, protocolEra: 'auto', timeoutMs }).run();
      const report = await readFile(outputPath, 'utf8');
      expect(report).toContain('tool-2');
      expect(report).toContain('legacy');
      const processes = (await readFile(pids, 'utf8')).trim().split('\n').map(Number);
      expect(processes.length).toBe(2);
      for (const pid of processes) expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      await ignored.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });
}
