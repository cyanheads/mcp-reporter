/** src/capability-list.ts — Read one paginated capability list, keeping every valid entry. */
import {
  SdkError,
  SdkErrorCode,
  type StandardSchemaV1Sync,
  specTypeSchemas,
} from '@modelcontextprotocol/client';
import { diagnostic } from './diagnostic.js';
import type { CapabilityStatus } from './types/index.js';

/** One capability list on one connection. */
export interface CapabilityList<Key extends string, Entry> {
  /** Result field that holds the entries. */
  key: Key;
  /** Schema of one entry. */
  definition: StandardSchemaV1Sync<unknown, Entry>;
  /** Collected entries; appended to page by page. */
  entries: Entry[];
  /** Request one page, which the SDK validates as a whole. */
  request: (params: { cursor?: string }) => Promise<Record<Key, Entry[]> & { nextCursor?: string }>;
  /** The latest JSON-RPC result on the connection, as the server sent it. */
  lastResult: () => unknown;
  maxPages: number;
}

/** Suffix naming the fields that fail `schema`, such as `: name, inputSchema.type`; empty when the value as a whole fails. */
function invalidFields(schema: StandardSchemaV1Sync, value: unknown): string {
  const paths = (schema['~standard'].validate(value).issues ?? []).map(({ path = [] }) =>
    path
      .map((segment) => (typeof segment === 'object' ? segment.key : segment))
      .map((key) => (typeof key === 'number' ? `[${key}]` : `.${String(key)}`))
      .join('')
      .replace(/^\./, ''),
  );
  const names = [...new Set(paths)].filter(Boolean).join(', ');
  return names && `: ${names}`;
}

/** Collect every page into `list.entries` and return the list's status. */
export async function collectList<Key extends string, Entry>(
  list: CapabilityList<Key, Entry>,
): Promise<CapabilityStatus> {
  const problems = new Set<string>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  let received = 0;

  /**
   * Read a page the SDK rejected. It rejects the page whole and names the fault only in message text,
   * so check the result as received: keep the valid entries, name the rest, and return the next cursor.
   */
  const salvage = (error: unknown): string | undefined => {
    const page = list.lastResult() as Record<string, unknown> | null | undefined;
    const entries = page?.[list.key];
    if (
      !(error instanceof SdkError) ||
      error.code !== SdkErrorCode.InvalidResult ||
      !Array.isArray(entries)
    )
      throw error;
    const faults: string[] = [];
    for (const entry of entries) {
      received++;
      const result = list.definition['~standard'].validate(entry);
      if (!result.issues) {
        list.entries.push(result.value);
        continue;
      }
      const name = typeof entry?.name === 'string' ? ` (${JSON.stringify(entry.name)})` : '';
      faults.push(
        `Entry ${received}${name} is invalid and left out${invalidFields(list.definition, entry)}.`,
      );
    }
    const envelope = invalidFields(specTypeSchemas.PaginatedResult, page);
    if (envelope) faults.push(`The list result is invalid${envelope}.`);
    for (const fault of faults.length ? faults : [diagnostic(error)]) problems.add(fault);
    return typeof page?.nextCursor === 'string' ? page.nextCursor : undefined;
  };

  try {
    for (let pageNumber = 0; ; pageNumber++) {
      if (pageNumber === list.maxPages) {
        problems.add(`Page limit reached (${list.maxPages}); collected entries are partial.`);
        break;
      }
      try {
        const page = await list.request(cursor === undefined ? {} : { cursor });
        list.entries.push(...page[list.key]);
        received += page[list.key].length;
        cursor = page.nextCursor;
      } catch (error) {
        cursor = salvage(error);
      }
      if (cursor === undefined) break;
      if (seen.has(cursor)) {
        problems.add('Repeated pagination cursor; collected entries are partial.');
        break;
      }
      seen.add(cursor);
    }
  } catch (error) {
    problems.add(diagnostic(error));
  }
  return problems.size
    ? { state: 'incomplete', error: [...problems].join(' ') }
    : { state: 'complete' };
}
