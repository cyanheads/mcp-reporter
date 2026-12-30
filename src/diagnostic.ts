/** src/diagnostic.ts — Describe a failure without repeating text a peer or child process controls. */
import {
  InsufficientScopeError,
  ProtocolError,
  SdkError,
  SdkHttpError,
  UnauthorizedError,
} from '@modelcontextprotocol/client';

/** Runtime error code such as ECONNREFUSED: Node's fetch sets it on `cause`, Bun and child processes on the error itself. */
function systemCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  if ('code' in error && typeof error.code === 'string' && /^[A-Z][A-Z\d_]*$/.test(error.code))
    return error.code;
  return systemCode(error.cause);
}

/** Error text from a peer or child can contain credentials; expose only stable classifications. */
export function diagnostic(error: unknown): string {
  if (error instanceof InsufficientScopeError)
    return 'Authorization failed: the configured credentials lack the required scope.';
  if (error instanceof UnauthorizedError)
    return 'Authorization required; check the configured credentials.';
  if (error instanceof SdkHttpError && error.status >= 300 && error.status < 400)
    return `HTTP ${error.status} redirect not followed: it leaves the configured origin or changes the request method; configure the final endpoint URL.`;
  if (error instanceof SdkHttpError)
    return `HTTP ${error.status} (${error.code}); check endpoint access and configured authorization.`;
  if (error instanceof ProtocolError) return `MCP request failed (JSON-RPC ${error.code}).`;
  if (error instanceof SdkError) return `MCP connection or request failed (${error.code}).`;
  const code = systemCode(error);
  if (code === 'ENOENT')
    return 'Executable not found, or its working directory does not exist; check the configured command, PATH, and cwd.';
  return `Connection or request failed${code === undefined ? '' : ` (${code})`}; check the server configuration and availability.`;
}
