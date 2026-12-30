/** src/index.ts — Connect to MCP servers and collect complete capability reports. */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Transport } from '@modelcontextprotocol/client';
import {
  Client,
  SdkError,
  SdkErrorCode,
  StreamableHTTPClientTransport,
  specTypeSchemas,
} from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { collectList } from './capability-list.js';
import { parseConfig } from './config.js';
import { diagnostic } from './diagnostic.js';
import { isEntryPoint } from './is-entry-point.js';
import type {
  ProgressEvent,
  ReportOptions,
  ServerCapabilities,
  ServerInfo,
  ServerReport,
} from './types/index.js';
import { MarkdownGenerator } from './utils/markdown.js';
import { VERSION } from './version.js';

export type * from './types/index.js';
export { MarkdownGenerator };

const DEFAULT_OPTIONS = {
  outputPath: './output/mcp_server_report.md',
  includeInputSchemas: true,
  includeServerMetadata: true,
  includeExamples: true,
  protocolEra: 'legacy',
  maxPages: 64,
  timeoutMs: 30000,
} satisfies ReportOptions;

/** Longest delay a runtime timer holds; a larger one overflows and fires after 1 ms. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/** Reject once `work` outlasts `timeoutMs`; the caller then closes the transport, which aborts it. */
async function withDeadline<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new SdkError(SdkErrorCode.RequestTimeout, 'HTTP request timed out.'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Servers collected at once: one slow or stalled server no longer delays the rest, while child processes and sockets stay bounded. */
const SERVER_CONCURRENCY = 4;

/** Collect server definitions without invoking tools, reading resources, or rendering prompts. */
export class McpReporter {
  private readonly configPath: string;
  private readonly options;
  private servers: ServerInfo[] = [];
  constructor(configPath: string, options: Partial<ReportOptions> = {}) {
    this.configPath = configPath;
    this.options = { ...DEFAULT_OPTIONS, ...options };
    if (!Number.isSafeInteger(this.options.maxPages) || this.options.maxPages < 1)
      throw new Error('maxPages must be a positive integer.');
    const { timeoutMs } = this.options;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS)
      throw new Error(`timeoutMs must be a positive integer up to ${MAX_TIMEOUT_MS}.`);
    if (!['legacy', 'auto', '2026-07-28'].includes(this.options.protocolEra))
      throw new Error('protocolEra must be legacy, auto, or 2026-07-28.');
  }
  private progress(event: ProgressEvent): void {
    this.options.progressCallback?.(event);
  }
  /** Validate configuration and skip explicitly disabled servers. */
  public async readConfig(): Promise<void> {
    let value: unknown;
    const text = await readFile(this.configPath, 'utf8');
    try {
      value = JSON.parse(text);
    } catch {
      throw new Error('Configuration is not valid JSON.');
    }
    this.servers = Object.entries(parseConfig(value).mcpServers)
      .filter(([, config]) => !config.disabled)
      .map(([id, config]) => ({ id, name: id, config, connected: false }));
    this.progress({ stage: 'init', message: `Found ${this.servers.length} enabled MCP servers` });
  }
  /**
   * Connect `client` and record identity on `server`; a failure is recorded there, not thrown.
   * `onResult` receives every JSON-RPC result as the server sent it, before the SDK validates it.
   */
  private async connect(
    server: ServerInfo,
    client: Client,
    onResult: (result: unknown) => void,
  ): Promise<void> {
    let transport: Transport | undefined;
    this.progress({
      stage: 'connecting',
      serverId: server.id,
      message: `Connecting to ${server.id}`,
    });
    const start = performance.now();
    try {
      const config = server.config;
      transport = this.options.transportFactory
        ? await this.options.transportFactory(config, server.id)
        : config.url !== undefined
          ? // The SDK's default redirect policy follows same-origin, method-preserving redirects only.
            new StreamableHTTPClientTransport(new URL(config.url), {
              requestInit: { headers: config.headers },
            })
          : new StdioClientTransport({
              command: config.command,
              args: config.args,
              env: config.env,
              cwd: config.cwd,
              stderr: 'ignore',
            });
      // The SDK chains a message handler that is set before connect().
      const { onmessage } = transport;
      transport.onmessage = (message, extra) => {
        if ('result' in message) onResult(message.result);
        onmessage?.(message, extra);
      };
      const connection = client.connect(transport, { timeout: this.options.timeoutMs });
      // SDK request timeouts exclude the initialized notification and its response body.
      await (config.url === undefined
        ? connection
        : withDeadline(connection, this.options.timeoutMs));
      server.connected = true;
      server.connectionTime = Math.round(performance.now() - start);
      server.implementation = client.getServerVersion();
      server.protocolVersion = client.getNegotiatedProtocolVersion();
      server.protocolEra = client.getProtocolEra();
      server.advertisedCapabilities = client.getServerCapabilities();
      server.instructions = client.getInstructions();
    } catch (error) {
      server.error = diagnostic(error);
      this.progress({ stage: 'error', serverId: server.id, message: server.error });
      await transport?.close().catch((error) => {
        this.progress({
          stage: 'error',
          serverId: server.id,
          message: `Transport cleanup failed: ${diagnostic(error)}`,
        });
      });
    }
  }
  private async collect(
    server: ServerInfo,
    client: Client,
    lastResult: () => unknown,
  ): Promise<ServerReport> {
    const capabilities: Required<ServerCapabilities> = {
      tools: [],
      resources: [],
      resourceTemplates: [],
      prompts: [],
    };
    const capabilityStatus: NonNullable<ServerReport['capabilityStatus']> = {};
    const report: ServerReport = { ...server, capabilities, capabilityStatus };
    if (!server.connected) return report;
    const options = { timeout: this.options.timeoutMs };
    const common = { lastResult, maxPages: this.options.maxPages };
    const lists = {
      tools: () =>
        collectList({
          ...common,
          key: 'tools',
          definition: specTypeSchemas.Tool,
          entries: capabilities.tools,
          request: (params) => client.request({ method: 'tools/list', params }, options),
        }),
      resources: () =>
        collectList({
          ...common,
          key: 'resources',
          definition: specTypeSchemas.Resource,
          entries: capabilities.resources,
          request: (params) => client.request({ method: 'resources/list', params }, options),
        }),
      resourceTemplates: () =>
        collectList({
          ...common,
          key: 'resourceTemplates',
          definition: specTypeSchemas.ResourceTemplate,
          entries: capabilities.resourceTemplates,
          request: (params) =>
            client.request({ method: 'resources/templates/list', params }, options),
        }),
      prompts: () =>
        collectList({
          ...common,
          key: 'prompts',
          definition: specTypeSchemas.Prompt,
          entries: capabilities.prompts,
          request: (params) => client.request({ method: 'prompts/list', params }, options),
        }),
    };
    for (const key of ['tools', 'resources', 'resourceTemplates', 'prompts'] as const) {
      const advertised = key === 'resourceTemplates' ? 'resources' : key;
      if (!server.advertisedCapabilities?.[advertised]) {
        capabilityStatus[key] = { state: 'not-advertised' };
        continue;
      }
      this.progress({
        stage: 'fetching',
        serverId: server.id,
        message: `Fetching ${key} from ${server.id}`,
      });
      capabilityStatus[key] = await lists[key]();
    }
    return report;
  }
  /** Ask an HTTP server to free its session, which closing the transport leaves open. A server may refuse, and the collected report stands either way. */
  private async endSession({ transport }: Client): Promise<void> {
    if (transport instanceof StreamableHTTPClientTransport)
      await withDeadline(transport.terminateSession(), this.options.timeoutMs).catch(() => {});
  }
  /** Connect, collect, and close one server; its connection never outlives its own report. */
  private async report(server: ServerInfo): Promise<ServerReport> {
    const mode = this.options.protocolEra;
    const client = new Client(
      { name: 'mcp-reporter', version: VERSION },
      {
        capabilities: {},
        ...(mode === 'legacy'
          ? {}
          : { versionNegotiation: { mode: mode === 'auto' ? 'auto' : { pin: mode } } }),
      },
    );
    let lastResult: unknown;
    try {
      await this.connect(server, client, (result) => {
        lastResult = result;
      });
      return await this.collect(server, client, () => lastResult);
    } finally {
      await this.endSession(client);
      await client.close().catch((error) => {
        this.progress({ stage: 'error', serverId: server.id, message: diagnostic(error) });
      });
    }
  }
  /** Run a fresh collection; every connection is closed before the report is written. */
  public async run(): Promise<void> {
    await this.readConfig();
    const reports: ServerReport[] = [];
    // Workers share one iterator, so each server is taken once and reports keep configuration order.
    const pending = this.servers.entries();
    const workers = Array.from(
      { length: Math.min(SERVER_CONCURRENCY, this.servers.length) },
      async () => {
        for (const [index, server] of pending) reports[index] = await this.report(server);
      },
    );
    // Settle every worker before rethrowing so no connection is still open when run() rejects.
    const failure = (await Promise.allSettled(workers)).find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (failure) throw failure.reason;
    const markdown = MarkdownGenerator.generateReport(reports, this.options);
    await mkdir(dirname(this.options.outputPath), { recursive: true });
    await writeFile(this.options.outputPath, markdown, 'utf8');
    this.progress({ stage: 'complete', message: 'MCP server capability reporting complete' });
  }
}
/** Default executable entry point, retained for direct invocation. */
export async function main(): Promise<void> {
  const { runCli } = await import('./cli.js');
  await runCli();
}
if (isEntryPoint(import.meta.url)) {
  main().catch(() => {
    console.error('mcp-reporter failed.');
    process.exitCode = 1;
  });
}
