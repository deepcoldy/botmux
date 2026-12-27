/**
 * Discovery and Connect HTTP+JSON client for Antigravity CLI's shared local
 * server (`agy server start` / `agy remote-control start`, agy >= 1.6.0).
 *
 * Security & lifecycle boundaries:
 * - BotMux never starts, stops, or restarts the shared server.
 * - Dynamic `csrfToken` is read fresh from `cli-server.json` and is NEVER
 *   persisted, logged, or included in error messages. `port` is read fresh too;
 *   it is not a credential and may appear in redacted diagnostics.
 * - All RPC calls strictly use `loopbackFetch` against `http://127.0.0.1:<port>`.
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { loopbackFetch } from '../core/loopback-fetch.js';
import {
  DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
  normalizeAntigravityServerFile,
  type SharedServerBinding,
} from '../core/existing-app-server.js';
import { isLinuxZombie, readProcessStartIdentity } from '../utils/process-identity.js';
import { supportsAntigravitySharedServer } from '../adapters/cli/antigravity.js';

export type AntigravitySharedServerMode = 'local' | 'remote-control';

export interface DiscoveredAntigravityServer {
  readonly schemaVersion: 1;
  readonly protocolVersion: 1;
  readonly pid: number;
  readonly startIdentity: string | undefined;
  readonly port: number;
  readonly baseUrl: string;
  readonly csrfToken: string;
  readonly mode: AntigravitySharedServerMode;
  readonly version: string;
  readonly serverFile: string;
  readonly resolvedServerFile: string;
  readonly exePath?: string;
}

export interface AntigravitySharedConversationSummary {
  readonly conversationId: string;
  readonly title?: string;
  readonly summary?: string;
  readonly runState?: string;
  readonly projectId?: string;
  readonly updatedAtMs?: number;
  readonly createdAtMs?: number;
  readonly archived?: boolean;
}

export interface CreateAntigravityConversationInput {
  readonly title?: string;
  readonly model?: string;
  readonly tags?: readonly string[];
}

/**
 * Protocol-neutral shared-server seam so Codex JSON-RPC and Antigravity
 * Connect HTTP+JSON share one abstraction layer.
 */
export interface SharedConversationServer<TSummary> {
  preflight?(): unknown;
  listConversations(opts?: { pageSize?: number; includeArchived?: boolean }): Promise<TSummary[]>;
  getConversation(conversationId: string): Promise<TSummary | undefined>;
  createConversation?(input?: CreateAntigravityConversationInput): Promise<TSummary>;
}

export interface DiscoverAntigravityServerOptions {
  serverFile?: string;
  home?: string;
  platform?: NodeJS.Platform;
  isProcessAlive?: (pid: number) => boolean;
  readStartIdentity?: (pid: number) => string | undefined;
  readExeLink?: (pid: number) => string | undefined;
}

const LINUX_DELETED_SUFFIX = ' (deleted)';

function stripLinuxDeletedSuffix(path: string): string {
  return path.endsWith(LINUX_DELETED_SUFFIX)
    ? path.slice(0, -LINUX_DELETED_SUFFIX.length)
    : path;
}

type RecordedExeKind = 'symlink' | 'present' | 'absent' | 'inaccessible';

function classifyRecordedExe(expectedExePath: string): RecordedExeKind {
  try {
    return lstatSync(expectedExePath).isSymbolicLink() ? 'symlink' : 'present';
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'absent' : 'inaccessible';
  }
}

function sameExecutableDirectory(
  liveExe: string,
  expectedExePath: string,
  resolveRealpath: (path: string) => string = realpathSync,
): boolean {
  const liveDir = dirname(resolve(liveExe));
  const expectedDir = dirname(resolve(expectedExePath));
  const kind = classifyRecordedExe(expectedExePath);
  // The lexical parent directory is authoritative only when the recorded
  // executable is a regular file that is present or was renamed away. When
  // the final component is itself a symlink into another directory, the lexical
  // parent is the link directory, not the target/install directory, so skip
  // this shortcut and canonicalize the target instead.
  if ((kind === 'present' || kind === 'absent') && liveDir === expectedDir) return true;
  const expectedCanonicalDir = resolveExpectedExeDirectory(expectedExePath, expectedDir, kind, resolveRealpath);
  if (!expectedCanonicalDir) return false;
  try {
    return resolveRealpath(liveDir) === expectedCanonicalDir;
  } catch {
    return false;
  }
}

/**
 * Canonical install directory of the executable recorded in `cli-server.json`.
 *
 * The recorded path may be a symlink into another directory
 * (e.g. `/usr/local/bin/agy -> /opt/antigravity/bin/agy`). For a symlink the
 * target directory is authoritative: during an in-place upgrade rename the
 * link can be temporarily dangling (target renamed to `<base>.<digits>.old`,
 * replacement not yet written), so resolve the link chain via `readlink`
 * (relative targets included) and canonicalize the target's parent. If that
 * target directory cannot be resolved, fail closed — never substitute the
 * link's own parent, which may be an unrelated directory or symlink alias.
 *
 * For a plain recorded file (present or renamed away) the parent directory is
 * the install directory; canonicalizing it also covers symlinked parent
 * directories (e.g. a symlinked HOME).
 */
function resolveExpectedExeDirectory(
  expectedExePath: string,
  expectedDir: string,
  kind: RecordedExeKind,
  resolveRealpath: (path: string) => string,
): string | undefined {
  try {
    return dirname(resolveRealpath(expectedExePath));
  } catch {
    if (kind === 'symlink') {
      return resolveSymlinkTargetDir(expectedExePath, resolveRealpath);
    }
    try {
      return resolveRealpath(expectedDir);
    } catch {
      return undefined;
    }
  }
}

function resolveSymlinkTargetDir(
  expectedExePath: string,
  resolveRealpath: (path: string) => string,
): string | undefined {
  let current = resolve(expectedExePath);
  const seen = new Set<string>();
  for (let hops = 0; hops < 40; hops += 1) {
    let stats: ReturnType<typeof lstatSync>;
    try {
      stats = lstatSync(current);
    } catch {
      // The final target component is absent; its parent directory survives
      // the rename and is the directory to compare against.
      break;
    }
    if (!stats.isSymbolicLink()) break;
    if (seen.has(current)) return undefined;
    seen.add(current);
    let target: string;
    try {
      target = readlinkSync(current);
    } catch {
      return undefined;
    }
    current = isAbsolute(target) ? resolve(target) : resolve(dirname(current), target);
  }
  try {
    return resolveRealpath(dirname(current));
  } catch {
    return undefined;
  }
}

/**
 * Check whether a Linux `/proc/<pid>/exe` link target matches the `exePath`
 * recorded in `cli-server.json`.
 *
 * Accepts:
 * - Exact resolved path or basename match (after stripping a single trailing
 *   `" (deleted)"` suffix from an unlinked executable).
 * - In-place self-upgrade renames in the same directory (resolved via path
 *   or realpath for symlinked parent directories, and by canonicalizing the
 *   recorded executable itself when it is a symlink into another directory,
 *   including the temporarily dangling symlink between rename and
 *   replacement write) of the form `<basename>.<digits>.old` (including
 *   `<basename>.<digits>.old (deleted)` if the renamed binary was subsequently
 *   unlinked).
 *
 * Rejects unrelated binaries, cross-directory `.old` paths, and malformed
 * suffixes to preserve PID-reuse attestation.
 */
export function isMatchingAntigravityServerExe(
  rawLiveExe: string,
  expectedExePath: string,
  resolveRealpath: (path: string) => string = realpathSync,
): boolean {
  if (!expectedExePath) return false;
  const liveExe = stripLinuxDeletedSuffix(rawLiveExe);
  if (!liveExe) return false;
  const expectedBase = basename(expectedExePath);
  if (!expectedBase) return false;
  if (resolve(liveExe) === resolve(expectedExePath)) return true;
  const liveBase = basename(liveExe);
  if (liveBase === expectedBase) return true;
  const prefix = `${expectedBase}.`;
  const suffix = '.old';
  if (liveBase.length <= prefix.length + suffix.length) return false;
  if (!liveBase.startsWith(prefix) || !liveBase.endsWith(suffix)) return false;
  const stamp = liveBase.slice(prefix.length, -suffix.length);
  if (!/^[0-9]+$/.test(stamp)) return false;
  return sameExecutableDirectory(liveExe, expectedExePath, resolveRealpath);
}

export function resolveAntigravityServerFilePath(
  serverFile: string | undefined,
  home = homedir(),
): string {
  const normalized = normalizeAntigravityServerFile(serverFile ?? DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE);
  if (normalized.startsWith('~/')) {
    return resolve(join(home, normalized.slice(2)));
  }
  return resolve(normalized);
}

/**
 * Resolve the shared server's Antigravity appDataDir (`brain/`, `history.jsonl`,
 * `conversations/`) from `serverFile` and effective `home`. Standard servers
 * publish `<appDataDir>/daemon/cli-server.json`; non-standard paths fall back
 * to `<home>/.gemini/antigravity-cli`.
 */
export function resolveAntigravitySharedStateDir(
  serverFile: string | undefined,
  home = homedir(),
): string {
  const resolvedFile = resolveAntigravityServerFilePath(serverFile, home);
  const parent = dirname(resolvedFile);
  if (basename(parent) === 'daemon') {
    return dirname(parent);
  }
  return join(home, '.gemini', 'antigravity-cli');
}

/** Freeze the exact server source used by a lookup into the durable binding.
 * agy 1.6.x `--server` has no discovery-file override: it always reads
 * `<HOME>/.gemini/antigravity-cli/daemon/cli-server.json`. Accepting another
 * file only in BotMux's HTTP client would therefore list one server and attach
 * another (or fail when the default file is absent). */
export function createAntigravitySharedServerBinding(
  serverFile: string | undefined,
  home: string | undefined,
): SharedServerBinding {
  const normalizedFile = normalizeAntigravityServerFile(serverFile ?? DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE);
  if (!home || !isAbsolute(home)) {
    throw new Error('Antigravity shared server requires an absolute effective HOME');
  }
  const normalizedHome = resolve(home);
  const resolvedFile = resolveAntigravityServerFilePath(normalizedFile, normalizedHome);
  const cliReadFile = resolveAntigravityServerFilePath(DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE, normalizedHome);
  if (resolvedFile !== cliReadFile) {
    throw new Error(
      'Antigravity shared server serverFile must resolve to the thin client default '
      + `<HOME>/.gemini/antigravity-cli/daemon/cli-server.json (got ${normalizedFile})`,
    );
  }
  return { transport: 'agy-connect', serverFile: normalizedFile, home: normalizedHome };
}

/** Host-owned value that must survive runtime-plugin allowlist freezing. */
export function antigravitySharedSpawnRequiredEnv(binding: SharedServerBinding): Record<string, string> {
  return { HOME: binding.home };
}

function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    // ESRCH (gone) and EPERM (owned by another UID) both fail closed.
    return false;
  }
  if (process.platform === 'linux' && isLinuxZombie(pid)) {
    return false;
  }
  return true;
}

function scrubSecret(text: string, secret: string): string {
  if (!secret) return text;
  return text.split(secret).join('[REDACTED]');
}

export function redactDiscoveredAntigravityServer(
  server: Pick<DiscoveredAntigravityServer, 'pid' | 'port' | 'mode' | 'version' | 'serverFile'>,
): string {
  return `pid=${server.pid} port=${server.port} mode=${server.mode} version=${server.version} file=${server.serverFile}`;
}

/** Error raised during local cli-server.json discovery/attestation before any
 *  HTTP request is sent to the server. Safe for callers to treat as definitely
 *  not executed. */
export class AgyServerDiscoveryError extends Error {
  readonly definiteNotCreated = true;
  constructor(message: string) {
    super(message);
    this.name = 'AgyServerDiscoveryError';
  }
}

/** True ONLY when an error proves `CreateConversation` was never sent (local
 *  discovery/preflight failure) or was explicitly rejected by the server with
 *  an allowlisted 4xx status (400/401/403/404/405) carrying a valid Connect
 *  JSON error payload. Unknown 4xx (408/409/429), non-JSON error responses,
 *  transport resets, timeouts, 5xx, and invalid JSON stay false (fail closed). */
export function isDefiniteAntigravityCreateNotExecutedError(err: unknown): boolean {
  return err instanceof Error && (err as { definiteNotCreated?: unknown }).definiteNotCreated === true;
}

/**
 * Read, validate, and attest `cli-server.json` on disk. Throws actionable
 * errors without ever echoing `csrfToken`.
 */
export function discoverAntigravityCliServer(
  opts: DiscoverAntigravityServerOptions = {},
): DiscoveredAntigravityServer {
  try {
    return discoverAntigravityCliServerInner(opts);
  } catch (err) {
    if (err instanceof AgyServerDiscoveryError) throw err;
    throw new AgyServerDiscoveryError(err instanceof Error ? err.message : String(err));
  }
}

function discoverAntigravityCliServerInner(
  opts: DiscoverAntigravityServerOptions = {},
): DiscoveredAntigravityServer {
  const serverFile = normalizeAntigravityServerFile(opts.serverFile ?? DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE);
  const resolvedServerFile = resolveAntigravityServerFilePath(serverFile, opts.home);
  if (!isAbsolute(resolvedServerFile)) {
    throw new Error(`Antigravity shared server file path is not absolute: ${serverFile}`);
  }

  const platform = opts.platform ?? process.platform;
  const openFlags = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0);
  let fd: number;
  try {
    fd = openSync(resolvedServerFile, openFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      throw new Error(
        `Antigravity shared server is not running (${serverFile} not found). `
        + 'Start it first with `agy server start` or `agy remote-control start`.',
      );
    }
    if (code === 'ELOOP') {
      throw new Error(`Refusing symlinked Antigravity shared server file: ${serverFile}`);
    }
    throw new Error(`Unable to open Antigravity shared server file ${serverFile}: ${code ?? 'error'}`);
  }

  let rawText: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Antigravity shared server path is not a regular file: ${serverFile}`);
    }
    if (platform !== 'win32') {
      if ((st.mode & 0o077) !== 0) {
        throw new Error(
          `Antigravity shared server file ${serverFile} has unsafe permissions `
          + `(mode 0${(st.mode & 0o777).toString(8)}; expected 0600)`,
        );
      }
      if (typeof process.geteuid === 'function' && st.uid !== process.geteuid()) {
        throw new Error(
          `Antigravity shared server file ${serverFile} is owned by uid ${st.uid} (expected ${process.geteuid()})`,
        );
      }
    }
    rawText = readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error(`Antigravity shared server file ${serverFile} contains invalid JSON`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Antigravity shared server file ${serverFile} must contain a JSON object`);
  }
  const record = parsed as Record<string, unknown>;

  if (record.schemaVersion !== 1) {
    throw new Error(`Unsupported Antigravity cli-server.json schemaVersion: ${String(record.schemaVersion)}`);
  }
  if (record.protocolVersion !== 1) {
    throw new Error(`Unsupported Antigravity cli-server.json protocolVersion: ${String(record.protocolVersion)}`);
  }

  const pid = record.pid;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error('Antigravity cli-server.json has invalid pid');
  }
  const port = record.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('Antigravity cli-server.json has invalid loopback port');
  }
  const csrfToken = record.csrfToken;
  if (typeof csrfToken !== 'string' || !csrfToken.trim() || /[\r\n\u0000-\u001F\u007F]/.test(csrfToken)) {
    throw new Error('Antigravity cli-server.json is missing a valid CSRF token');
  }
  const mode = record.mode;
  if (mode !== 'local' && mode !== 'remote-control') {
    throw new Error(`Unsupported Antigravity shared server mode: ${String(mode)}`);
  }
  const version = typeof record.version === 'string' ? record.version.trim() : '';
  if (!supportsAntigravitySharedServer(version)) {
    throw new Error(
      `Antigravity shared server version "${version || 'unknown'}" is too old; requires agy >= 1.6.0`,
    );
  }

  const isAlive = opts.isProcessAlive ?? defaultIsProcessAlive;
  if (!isAlive(pid)) {
    throw new Error(
      `Antigravity shared server file ${serverFile} is stale (pid ${pid} is not running). `
      + 'Restart with `agy server start` or `agy remote-control start`.',
    );
  }

  const readStart = opts.readStartIdentity ?? readProcessStartIdentity;
  const startIdentity = readStart(pid);
  if ((platform === 'linux' || platform === 'darwin') && !startIdentity) {
    throw new Error(
      `Unable to attest Antigravity shared server process pid ${pid}; refusing stale or inaccessible process`,
    );
  }

  const exePath = typeof record.exePath === 'string' && record.exePath.trim()
    ? record.exePath.trim()
    : undefined;

  // On live Linux hosts, when exePath is recorded, verify /proc/<pid>/exe does
  // not point to an unrelated recycled binary (tolerating " (deleted)" and
  // same-directory "<basename>.<digits>.old" from in-place upgrades).
  if (platform === 'linux' && exePath && (opts.readExeLink || !opts.readStartIdentity)) {
    const readExe = opts.readExeLink ?? ((targetPid: number) => readlinkSync(`/proc/${targetPid}/exe`));
    try {
      const rawLiveExe = readExe(pid);
      if (rawLiveExe !== undefined && !isMatchingAntigravityServerExe(rawLiveExe, exePath)) {
        const liveExe = stripLinuxDeletedSuffix(rawLiveExe);
        const found = (liveExe ? basename(liveExe) : '') || 'unknown';
        throw new Error(
          `Antigravity shared server pid ${pid} executable mismatch (expected ${basename(exePath)}, found ${found})`,
        );
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('executable mismatch')) throw err;
    }
  }

  return {
    schemaVersion: 1,
    protocolVersion: 1,
    pid,
    startIdentity,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    csrfToken,
    mode,
    version,
    serverFile,
    resolvedServerFile,
    ...(exePath ? { exePath } : {}),
  };
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}

function parseConversationSummary(raw: unknown): AntigravitySharedConversationSummary | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim().toLowerCase() : '';
  if (!id) return undefined;
  const annotations = obj.annotations && typeof obj.annotations === 'object' && !Array.isArray(obj.annotations)
    ? obj.annotations as Record<string, unknown>
    : undefined;
  const metadata = obj.metadata && typeof obj.metadata === 'object' && !Array.isArray(obj.metadata)
    ? obj.metadata as Record<string, unknown>
    : undefined;
  const state = obj.state && typeof obj.state === 'object' && !Array.isArray(obj.state)
    ? obj.state as Record<string, unknown>
    : undefined;

  const title = typeof annotations?.title === 'string' && annotations.title.trim()
    ? annotations.title.trim()
    : undefined;
  const summary = typeof state?.summary === 'string' && state.summary.trim()
    ? state.summary.trim()
    : undefined;
  const runState = typeof state?.runState === 'string' && state.runState.trim()
    ? state.runState.trim()
    : undefined;
  const projectId = typeof metadata?.projectId === 'string' && metadata.projectId.trim()
    ? metadata.projectId.trim()
    : undefined;

  return {
    conversationId: id,
    ...(title ? { title } : {}),
    ...(summary ? { summary } : {}),
    ...(runState ? { runState } : {}),
    ...(projectId ? { projectId } : {}),
    ...(parseTimestampMs(state?.updateTime) !== undefined ? { updatedAtMs: parseTimestampMs(state?.updateTime) } : {}),
    ...(parseTimestampMs(metadata?.createTime) !== undefined ? { createdAtMs: parseTimestampMs(metadata?.createTime) } : {}),
    ...(typeof annotations?.archived === 'boolean' ? { archived: annotations.archived } : {}),
  };
}

export function antigravityConversationTitle(conv: AntigravitySharedConversationSummary): string {
  const candidate = (conv.title || conv.summary || conv.conversationId).replace(/\s+/g, ' ').trim();
  return candidate.length > 60 ? `${candidate.slice(0, 57)}...` : candidate;
}

export interface AgyCliServerClientOptions {
  serverFile?: string;
  home?: string;
  timeoutMs?: number;
  discover?: (opts: DiscoverAntigravityServerOptions) => DiscoveredAntigravityServer;
  readStartIdentity?: (pid: number) => string | undefined;
}

/** HTTP statuses that, when paired with a valid Connect JSON error payload
 *  (`{ code: "..." }`), prove `CreateConversation` was explicitly rejected
 *  before creating server-side state. Unknown 4xx (e.g. 408/409/429), non-JSON
 *  bodies, and 5xx stay fail-closed (`definiteNotCreated = false`). */
const DEFINITE_NOT_CREATED_HTTP_STATUSES = new Set([400, 401, 403, 404, 405]);

export class AgyConnectHttpError extends Error {
  readonly status: number;
  readonly connectCode?: string;
  readonly definiteNotCreated: boolean;
  constructor(
    message: string,
    status: number,
    connectCode?: string,
    hasValidConnectErrorBody = false,
  ) {
    super(message);
    this.name = 'AgyConnectHttpError';
    this.status = status;
    this.connectCode = connectCode;
    this.definiteNotCreated = hasValidConnectErrorBody && DEFINITE_NOT_CREATED_HTTP_STATUSES.has(status);
  }
}

/**
 * Connect HTTP+JSON client for `product.v1.ConversationService` against a
 * local Antigravity shared CLI server. Re-resolves `cli-server.json` on
 * identity drift or 401/403 once so a restarted server's rotated CSRF token /
 * port recovers cleanly.
 */
export class AgyCliServerClient implements SharedConversationServer<AntigravitySharedConversationSummary> {
  private readonly serverFile: string;
  private readonly home?: string;
  private readonly timeoutMs: number;
  private readonly discoverFn: (opts: DiscoverAntigravityServerOptions) => DiscoveredAntigravityServer;
  private readonly readStartFn?: (pid: number) => string | undefined;
  private cachedServer?: DiscoveredAntigravityServer;

  constructor(opts: AgyCliServerClientOptions = {}) {
    this.serverFile = normalizeAntigravityServerFile(opts.serverFile ?? DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE);
    this.home = opts.home;
    this.timeoutMs = opts.timeoutMs ?? 5_000;
    this.discoverFn = opts.discover ?? discoverAntigravityCliServer;
    this.readStartFn = opts.readStartIdentity ?? (opts.discover ? undefined : readProcessStartIdentity);
  }

  preflight(): DiscoveredAntigravityServer {
    return this.resolveServer(false);
  }

  private resolveServer(forceRefresh = false): DiscoveredAntigravityServer {
    if (!forceRefresh && this.cachedServer) {
      if (
        this.readStartFn
        && this.cachedServer.startIdentity
        && this.readStartFn(this.cachedServer.pid) !== this.cachedServer.startIdentity
      ) {
        this.cachedServer = undefined;
      } else {
        return this.cachedServer;
      }
    }
    this.cachedServer = this.discoverFn({ serverFile: this.serverFile, home: this.home });
    return this.cachedServer;
  }

  private async callRpc(
    method: string,
    body: Record<string, unknown>,
    retried = false,
    opts: { retryOnTransportError?: boolean; requireValidConnectAuthErrorForRetry?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const retryOnTransportError = opts.retryOnTransportError ?? true;
    const server = this.resolveServer(retried);
    const url = `${server.baseUrl}/product.v1.ConversationService/${method}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    let data: unknown;
    try {
      response = await loopbackFetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': server.csrfToken,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        let connectCode: string | undefined;
        let hasValidConnectErrorBody = false;
        try {
          const errBody = await response.json() as unknown;
          if (errBody && typeof errBody === 'object' && !Array.isArray(errBody)) {
            const record = errBody as Record<string, unknown>;
            if (typeof record.code === 'string' && record.code.trim().length > 0) {
              connectCode = record.code.trim();
              hasValidConnectErrorBody = true;
            }
          }
        } catch {
          void response.body?.cancel().catch(() => {});
        }
        // Non-idempotent CreateConversation only refreshes and retries on 401/403
        // when the server returned a valid Connect JSON error body (`{ code }`);
        // malformed/empty/HTML 401/403 responses stay fail-closed (no second write).
        if (
          (response.status === 401 || response.status === 403)
          && !retried
          && (!opts.requireValidConnectAuthErrorForRetry || hasValidConnectErrorBody)
        ) {
          this.cachedServer = undefined;
          clearTimeout(timer);
          return this.callRpc(method, body, true, opts);
        }
        throw new AgyConnectHttpError(
          `Antigravity shared server ${method} returned HTTP ${response.status} (${redactDiscoveredAntigravityServer(server)})`,
          response.status,
          connectCode,
          hasValidConnectErrorBody,
        );
      }

      try {
        data = await response.json();
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') throw err;
        throw new Error(`Antigravity shared server ${method} returned invalid JSON`);
      }
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof AgyConnectHttpError || err instanceof AgyServerDiscoveryError) throw err;
      const isAbort = err instanceof Error && err.name === 'AbortError';
      if (retryOnTransportError && !retried && !isAbort && !(err instanceof Error && err.message.includes('returned invalid JSON'))) {
        this.cachedServer = undefined;
        return this.callRpc(method, body, true, opts);
      }
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg = scrubSecret(rawMsg, server.csrfToken);
      throw new Error(`Antigravity shared server ${method} request failed (${redactDiscoveredAntigravityServer(server)}): ${safeMsg}`);
    } finally {
      clearTimeout(timer);
    }

    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error(`Antigravity shared server ${method} returned unexpected payload`);
    }
    return data as Record<string, unknown>;
  }

  async listConversations(
    opts: { pageSize?: number; includeArchived?: boolean } = {},
  ): Promise<AntigravitySharedConversationSummary[]> {
    const pageSize = Math.min(Math.max(Math.trunc(opts.pageSize ?? 40), 1), 100);
    const res = await this.callRpc('ListConversations', {
      pageSize,
      includeArchived: opts.includeArchived === true,
    });
    const list = Array.isArray(res.conversations) ? res.conversations : [];
    const summaries: AntigravitySharedConversationSummary[] = [];
    for (const item of list) {
      const parsed = parseConversationSummary(item);
      if (!parsed) continue;
      if (!opts.includeArchived && parsed.archived) continue;
      summaries.push(parsed);
    }
    return summaries;
  }

  async getConversation(conversationId: string): Promise<AntigravitySharedConversationSummary | undefined> {
    const normalized = conversationId.trim().toLowerCase();
    if (!normalized) return undefined;
    try {
      const res = await this.callRpc('GetConversation', { conversationId: normalized });
      return parseConversationSummary(res.conversation ?? res);
    } catch (err) {
      if (err instanceof AgyConnectHttpError && err.status === 404 && err.connectCode === 'not_found') {
        return undefined;
      }
      throw err;
    }
  }

  /**
   * Create a new empty conversation on the local Antigravity shared server.
   * Auth failures (401/403) retry once after refreshing `cli-server.json`,
   * while ambiguous transport failures never auto-retry so a half-delivered
   * request cannot spawn a duplicate orphan conversation.
   */
  async createConversation(
    input: CreateAntigravityConversationInput = {},
  ): Promise<AntigravitySharedConversationSummary> {
    const body: Record<string, unknown> = {};
    const title = input.title?.trim();
    if (title) body.title = title;
    const model = input.model?.trim();
    if (model) body.model = model;
    if (input.tags?.length) {
      const tags = input.tags.map(tag => tag.trim()).filter(Boolean);
      if (tags.length > 0) body.tags = tags;
    }
    const res = await this.callRpc('CreateConversation', body, false, {
      retryOnTransportError: false,
      requireValidConnectAuthErrorForRetry: true,
    });
    const parsed = parseConversationSummary(res.conversation ?? res);
    if (!parsed?.conversationId) {
      throw new Error('Antigravity shared server CreateConversation returned an invalid conversation receipt');
    }
    return parsed;
  }

  async deleteConversation(conversationId: string): Promise<void> {
    const normalized = conversationId.trim().toLowerCase();
    if (!normalized) return;
    await this.callRpc('DeleteConversation', { conversationId: normalized }, false, {
      retryOnTransportError: false,
    });
  }
}
