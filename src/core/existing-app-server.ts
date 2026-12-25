/**
 * Validation shared by BotConfig loading and worker launch for attaching a
 * local CLI TUI to an already-running external shared server:
 *
 * - Codex (`cliId: "codex"` / `"codex-app"`): fixed local `endpoint`
 *   (`unix://...` or `ws://127.0.0.1:<port>`).
 * - Antigravity (`cliId: "antigravity"`): discovery `serverFile`
 *   (default `~/.gemini/antigravity-cli/daemon/cli-server.json`), from which
 *   dynamic loopback `port` and `csrfToken` are read at runtime and never
 *   persisted.
 */

export const DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE = '~/.gemini/antigravity-cli/daemon/cli-server.json';

export interface CodexExistingAppServerConfig {
  endpoint: string;
  newTopics?: 'create';
}

export interface AntigravityExistingAppServerConfig {
  serverFile: string;
  newTopics?: 'create';
}

export interface SharedServerBinding {
  transport: 'agy-connect';
  serverFile: string;
  /** Effective CLI HOME frozen at lookup/commit time. `serverFile` is usually
   *  ~/relative, so retaining only that string would let a later env edit move
   *  both discovery and the thin client to a different server. */
  home: string;
}

export type ExistingAppServerConfig =
  | CodexExistingAppServerConfig
  | AntigravityExistingAppServerConfig;

export function isCodexExistingAppServerConfig(
  cfg: ExistingAppServerConfig | undefined,
): cfg is CodexExistingAppServerConfig {
  return !!cfg && 'endpoint' in cfg && typeof cfg.endpoint === 'string';
}

export function isAntigravityExistingAppServerConfig(
  cfg: ExistingAppServerConfig | undefined,
): cfg is AntigravityExistingAppServerConfig {
  return !!cfg && 'serverFile' in cfg && typeof cfg.serverFile === 'string';
}

function endpointError(label: string, message: string): Error {
  return new Error(`${label}: ${message}`);
}

/**
 * Return a canonical, safe-to-pass endpoint string or throw a configuration
 * error. The caller deliberately does not probe filesystem/socket liveness:
 * the Codex App may reconnect after BotMux has loaded config, and liveness is a
 * launch-time concern rather than a configuration-time one.
 */
export function normalizeExistingAppServerEndpoint(
  raw: unknown,
  label = 'existingAppServer.endpoint',
): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw endpointError(label, 'must be a non-empty string');
  }
  // URL parsing and String#trim may silently discard some trailing C0 controls.
  // Reject them before normalization so every caller sees one unambiguous,
  // printable endpoint value.
  if (/[\u0000-\u001F\u007F]/.test(raw)) {
    throw endpointError(label, 'must not contain control characters');
  }
  const endpoint = raw.trim();
  if (/\s/.test(endpoint)) {
    throw endpointError(label, 'must not contain whitespace');
  }

  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw endpointError(label, 'must be a valid unix:// or local ws:// URL');
  }

  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw endpointError(label, 'must not contain credentials, query parameters, or fragments');
  }

  if (parsed.protocol === 'unix:') {
    if (parsed.hostname || !parsed.pathname.startsWith('/')) {
      throw endpointError(label, 'unix URL must use an absolute socket path (unix:///absolute/path.sock)');
    }
    let socketPath: string;
    try {
      socketPath = decodeURIComponent(parsed.pathname);
    } catch {
      throw endpointError(label, 'contains an invalid encoded socket path');
    }
    if (!socketPath || socketPath.includes('\0')) {
      throw endpointError(label, 'contains an invalid socket path');
    }
    return endpoint;
  }

  if (parsed.protocol === 'ws:') {
    const port = Number(parsed.port);
    if (
      parsed.hostname !== '127.0.0.1'
      || !parsed.port
      || !Number.isInteger(port)
      || port < 1
      || port > 65_535
      || (parsed.pathname !== '/' && parsed.pathname !== '')
    ) {
      throw endpointError(
        label,
        'WebSocket URL must be exactly ws://127.0.0.1:<port> with no extra path',
      );
    }
    return endpoint;
  }

  throw endpointError(label, 'only unix:// and ws://127.0.0.1:<port> endpoints are allowed');
}

/**
 * Validate a local Antigravity `cli-server.json` discovery file path without
 * probing disk liveness (the user may start `agy server` / `agy remote-control`
 * after BotMux loads configuration).
 */
export function normalizeAntigravityServerFile(
  raw: unknown,
  label = 'existingAppServer.serverFile',
): string {
  if (raw === undefined) return DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw endpointError(label, 'must be a non-empty string');
  }
  if (/[\u0000-\u001F\u007F]/.test(raw)) {
    throw endpointError(label, 'must not contain control characters');
  }
  if (raw !== raw.trim()) {
    throw endpointError(label, 'must not have leading or trailing whitespace');
  }
  if (raw.includes('\\')) {
    throw endpointError(label, 'must use forward slashes (/) without backslashes');
  }
  const serverFile = raw;
  if (!serverFile.startsWith('/') && !serverFile.startsWith('~/')) {
    throw endpointError(label, 'must be an absolute path or start with ~/');
  }
  const segments = serverFile.replace(/^~\//, '').split('/');
  if (segments.some(seg => seg === '..')) {
    throw endpointError(label, 'must not contain parent directory traversal (..)');
  }
  if (!serverFile.endsWith('.json')) {
    throw endpointError(label, 'must point to a .json discovery file (e.g. cli-server.json)');
  }
  return serverFile;
}

export function normalizeExistingAppServerConfig(
  raw: unknown,
  label = 'existingAppServer',
  cliId?: string,
): ExistingAppServerConfig | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw endpointError(
      label,
      cliId === 'antigravity'
        ? 'must be an object (optional serverFile field)'
        : 'must be an object with an endpoint field',
    );
  }
  const value = raw as { endpoint?: unknown; serverFile?: unknown; newTopics?: unknown };
  if (value.newTopics !== undefined && value.newTopics !== 'create') {
    throw endpointError(label, 'newTopics must be create when enabled');
  }

  if (cliId === 'antigravity') {
    if (value.endpoint !== undefined) {
      throw endpointError(label, 'antigravity existingAppServer uses serverFile (not endpoint)');
    }
    return {
      serverFile: normalizeAntigravityServerFile(value.serverFile, `${label}.serverFile`),
      ...(value.newTopics === 'create' ? { newTopics: 'create' as const } : {}),
    };
  }

  if (value.serverFile !== undefined) {
    throw endpointError(label, 'serverFile is supported only for cliId "antigravity"');
  }
  return {
    endpoint: normalizeExistingAppServerEndpoint(value.endpoint, `${label}.endpoint`),
    ...(value.newTopics === 'create' ? { newTopics: 'create' as const } : {}),
  };
}

/**
 * An `existingAppServer` bot cannot accept task input without a selected
 * shared-server thread (adopt-only mode, or a session missing its thread id).
 * The ordinary ingress failure notifier maps this to actionable `/adopt`
 * guidance instead of the generic "message did not reach the CLI, resend"
 * notice: resending or `/close`-ing cannot clear an adopt-only gate.
 */
export class ExistingAppServerAdoptRequiredError extends Error {
  readonly target: 'codex' | 'antigravity';

  constructor(target: 'codex' | 'antigravity', message: string) {
    super(message);
    this.name = 'ExistingAppServerAdoptRequiredError';
    this.target = target;
  }
}
