import { isAbsolute } from 'node:path';
import { spawnOwnedModelProcess } from './constrained-invocation/native-process.js';
import { applySessionOwnerEnv } from '../utils/child-env.js';
import { isNativeReasoningEffort } from './native-reasoning-observation.js';
import { ATOMCODE_REASONING_EFFORTS, isCodexReasoningEffort, type CodexReasoningEffort } from './codex-reasoning-effort.js';
import { detectAtomcodeModels } from './atomcode-models.js';
import { ensureAtomcodeGatewayForAcpSession } from '../core/plugins/mcp/gateway-installer.js';

// Lightweight descriptor so `atomcode-runner` avoids pulling in `adapters/cli/registry.ts`
// and all 25+ CLI adapters at startup (~218ms cold-start savings).
const ATOMCODE_ACP_GATEWAY_ADAPTER = {
  id: 'atomcode' as const,
  mcpGateway: { configPath: '', format: 'atomcode-json' as const },
};

type Json = Record<string, any>;

const MAX_EARLY_UPDATES = 32;
const MAX_RUNTIME_MODEL_CHARS = 256;
const MAX_SESSION_TITLE_CHARS = 512;
const MAX_SESSION_UPDATED_AT_CHARS = 128;
const MAX_COST_CURRENCY_CHARS = 16;
const MAX_STDERR_DIAGNOSTICS_BYTES = 16_384;
const MAX_STDERR_ERROR_SNIPPET_CHARS = 512;

export const ATOMCODE_FINAL_MAX_BYTES = 8_000_000;
// Per-line NDJSON cap measured on the WIRE bytes of one JSON-RPC message. The
// decoded-content cap above counts raw UTF-8 text, but a wire line also carries
// the JSON-RPC envelope and string escaping. The worst expansion is a control
// character (U+0000–U+001F): one UTF-8 byte of text serializes to a six-byte
// `\u0000` escape, so derive the line cap from the content cap at that
// ratio plus envelope slack. This guarantees any reply within the decoded cap
// passes the frame reader regardless of escaping, while the frame cap stays a
// backstop against a runaway single line; the decoded cap still bounds retained content.
const MAX_JSON_STRING_ESCAPE_RATIO = 6;
const MAX_FRAME_BYTES = ATOMCODE_FINAL_MAX_BYTES * MAX_JSON_STRING_ESCAPE_RATIO + 4096;
const REQUEST_TIMEOUT_MS = 30_000;
// Bounded live hot-switch RPC timeout so paired model+effort (<= 12s) stays strictly
// below worker (15s) and daemon (20s) timeouts, preventing late-commit divergence.
const LIVE_CONFIG_TIMEOUT_MS = 6_000;
// Slightly above AtomCode's own 5s stop_and_wait bound so graceful session/close
// is not truncated before the runtime commits state and drops its .lease lock.
const CLOSE_REQUEST_TIMEOUT_MS = 6_000;
// Brief cooperative window after `session/cancel` so AtomCode can drop its
// `setsid()` bash tool children before we SIGTERM the ACP process group.
export const CANCEL_GRACE_TIMEOUT_MS = 1_500;
const GRACEFUL_EXIT_TIMEOUT_MS = 1_500;
// Bounded cross-process lease-contention retry window on session/resume|load.
// Covers an overlapping retiring runner's graceful teardown ceiling
// (CLOSE_REQUEST_TIMEOUT_MS + GRACEFUL_EXIT_TIMEOUT_MS + SIGKILL escalation)
// when worker PTY restart respawns after 500ms, while still failing closed if
// another process holds the session indefinitely.
const RESUME_LEASE_WAIT_MS = 10_000;
const RESUME_LEASE_RETRY_INTERVAL_MS = 500;
// Confirmed on the official AtomCode 5.2.9 Linux binary and its v5.2.9
// acp/dispatch.rs map_resume_start_error(): session/resume and session/load
// share this SessionInUse mapping. Do not broaden this to other invalid-params.
const RESUME_LEASE_CONFLICT_DATA = 'session is active in another atomcode process; close it before resuming';
// Idle drain window (and hard cap) after OS process 'exit' before destroying stdio
// pipes and failing pending RPCs. Resetting on active stdout chunks avoids cutting off
// near-cap frames whose JSON.parse exceeds 50ms, while still bounding detached grandchildren.
const EXIT_STDIO_DRAIN_MS = 50;
const EXIT_STDIO_DRAIN_MAX_MS = 500;
const PROCESS_GROUP_REAP_TIMEOUT_MS = 500;
const DEFAULT_ATOMCODE_IDLE_RELEASE_MS = 120_000;

export type AtomcodeUserInputHandler = (
  method: 'elicitation/create' | 'session/request_permission',
  params: Json,
  signal: AbortSignal,
) => Promise<unknown>;

export interface AtomcodeAcpTurnOptions {
  content: string;
  onUpdate?: (update: Json) => void;
  onUserInput: AtomcodeUserInputHandler;
  onInteractionPending?: (waiting: boolean) => void;
}

export interface AtomcodeAcpEnvVar {
  name: string;
  value: string;
}

export interface AtomcodeAcpHttpHeader {
  name: string;
  value: string;
}

export interface AtomcodeAcpStdioMcpServer {
  name: string;
  command: string;
  args: string[];
  env: AtomcodeAcpEnvVar[];
}

export interface AtomcodeAcpHttpMcpServer {
  name: string;
  type: 'http';
  url: string;
  headers: AtomcodeAcpHttpHeader[];
}

export type AtomcodeAcpMcpServer = AtomcodeAcpStdioMcpServer | AtomcodeAcpHttpMcpServer;

export interface AtomcodeMcpServerConfig {
  name?: string;
  type?: 'stdio' | 'http' | 'sse' | 'streamable-http' | 'streamableHttp' | 'streamable_http';
  command?: string;
  args?: readonly string[];
  env?: Record<string, string | undefined> | readonly AtomcodeAcpEnvVar[];
  url?: string;
  headers?: Record<string, string | undefined> | readonly AtomcodeAcpHttpHeader[];
}

export type AtomcodeMcpServersInput =
  | readonly AtomcodeMcpServerConfig[]
  | Record<string, AtomcodeMcpServerConfig>
  | undefined;

export interface AtomcodeAcpRuntime {
  model?: string;
  reasoningEffort?: CodexReasoningEffort;
}

export interface AtomcodeAcpSessionInfo {
  /** Session title. `null` means the agent explicitly cleared it (ACP v1). */
  title?: string | null;
  /** ISO 8601 last-activity timestamp. `null` means explicitly cleared (ACP v1). */
  updatedAt?: string | null;
}

export interface AtomcodeAcpUsageUpdate {
  used?: number;
  size?: number;
  percentUsed?: number;
  costAmount?: number;
  costCurrency?: string;
  credits?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface AtomcodeAcpSessionOptions {
  executable: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  nativeSessionId?: string;
  /** Additional workspace directories passed to `session/new`, `session/resume`, and `session/load`. */
  additionalDirectories?: readonly string[];
  /** Dynamic MCP servers normalized into AtomCode's ACP wire schema (`http` and `stdio`; `sse` rejected). */
  mcpServers?: AtomcodeMcpServersInput;
  model?: string;
  effort?: string;
  permission: 'full' | 'smart';
  /** Release an idle ACP child and its session lease after this many ms.
   *  Defaults to 120_000ms; 0 closes after every turn. */
  idleTimeoutMs?: number;
  onSession?: (sessionId: string) => void;
  /** Server-acknowledged runtime model/effort, emitted only after handshake configuration settles. */
  onRuntime?: (runtime: AtomcodeAcpRuntime) => void;
  /** Server-acknowledged reasoning effort (`null` when ACP reports `off` or an unrecognised value). */
  onReasoningEffort?: (effort: CodexReasoningEffort | null) => void;
  /** Live ACP `session_info_update` notifications (title / updatedAt, preserving ACP v1 `null` clear). */
  onSessionInfo?: (info: AtomcodeAcpSessionInfo) => void;
  /** Live ACP `usage_update` notifications (context occupancy / cost / tokens). */
  onUsageUpdate?: (usage: AtomcodeAcpUsageUpdate) => void;
  /** Non-fatal setup diagnostics (for example MCP Gateway config warnings). */
  onWarning?: (warning: string) => void;
  /** Optional low-level observer invoked for decoded `stderr` chunks from the ACP child. */
  onStderr?: (chunk: string) => void;
  /** Optional low-level observer invoked for each raw chunk written to the ACP
   *  subprocess's `stdin.write()`. Intended for diagnostics/tests asserting exact
   *  write boundaries; zero overhead when omitted. */
  onStdinWrite?: (chunk: string) => void;
}

export interface AtomcodeAcpResult {
  sessionId: string;
  content: string;
  /** Wire stopReason of the settled prompt turn (e.g. `end_turn`, `cancelled`). */
  stopReason?: string;
  latestUsage?: AtomcodeAcpUsageUpdate;
  sessionInfo?: AtomcodeAcpSessionInfo;
}

export interface AtomcodeLiveConfigResult {
  status: 'applied' | 'future_only' | 'invalid' | 'unavailable' | 'error';
  choices?: string[];
  reason?: 'cli_next_turn';
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const isObject = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function normalizeMcpNameValuePairs(
  raw: Record<string, string | undefined> | readonly { name: string; value: string }[] | undefined,
  fieldLabel: 'env' | 'headers',
  serverName: string,
): Array<{ name: string; value: string }> {
  if (raw === undefined) return [];
  const checkPair = (name: unknown, value: unknown, detailLabel: string): { name: string; value: string } => {
    if (
      typeof name !== 'string'
      || !name.trim()
      || CONTROL_CHAR_RE.test(name)
      || typeof value !== 'string'
      || (fieldLabel === 'headers' && CONTROL_CHAR_RE.test(value))
    ) {
      throw new Error(`atomcode_acp_mcp_invalid_${fieldLabel}: server "${serverName}" ${detailLabel} is invalid`);
    }
    return { name, value };
  };
  if (Array.isArray(raw)) {
    return raw.map((entry, idx) => {
      if (!isObject(entry)) {
        throw new Error(`atomcode_acp_mcp_invalid_${fieldLabel}: server "${serverName}" entry #${idx + 1} must be { name, value }`);
      }
      return checkPair(entry.name, entry.value, `entry #${idx + 1}`);
    });
  }
  if (!isObject(raw)) {
    throw new Error(`atomcode_acp_mcp_invalid_${fieldLabel}: server "${serverName}" ${fieldLabel} must be a record or array`);
  }
  const result: Array<{ name: string; value: string }> = [];
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    result.push(checkPair(name, value, `entry "${name}"`));
  }
  return result;
}

/** Convert MCP server records or arrays into AtomCode's exact ACP wire schema:
 *  - Stdio: `{ name, command, args, env: [{ name, value }] }`
 *  - HTTP: `{ name, type: 'http', url, headers: [{ name, value }] }`
 *
 *  AtomCode 5.2.9 advertises `mcpCapabilities: { http: true, sse: false }`, so
 *  `type: 'sse'` is strictly rejected rather than silently dropped on the wire. */
export function normalizeAtomcodeAcpMcpServers(input: AtomcodeMcpServersInput): AtomcodeAcpMcpServer[] {
  if (input === undefined || input === null) return [];
  const entries: Array<{ fallbackName?: string; config: AtomcodeMcpServerConfig }> = Array.isArray(input)
    ? input.map(config => ({ config }))
    : isObject(input)
      ? Object.entries(input).map(([key, config]) => ({ fallbackName: key, config }))
      : (() => { throw new Error('atomcode_acp_mcp_invalid_input'); })();

  const seenNames = new Set<string>();
  return entries.map(({ fallbackName, config }, index) => {
    if (!isObject(config)) {
      throw new Error(`atomcode_acp_mcp_invalid_server: entry #${index + 1} must be an object`);
    }
    const rawName = typeof config.name === 'string' && config.name.trim()
      ? config.name.trim()
      : typeof fallbackName === 'string' && fallbackName.trim()
        ? fallbackName.trim()
        : '';
    if (!rawName) {
      throw new Error(`atomcode_acp_mcp_missing_name: entry #${index + 1} requires a non-empty name`);
    }
    if (CONTROL_CHAR_RE.test(rawName)) {
      throw new Error(`atomcode_acp_mcp_invalid_name: entry #${index + 1} contains control characters`);
    }
    if (seenNames.has(rawName)) {
      throw new Error(`atomcode_acp_mcp_duplicate_name: "${rawName}"`);
    }
    seenNames.add(rawName);

    if (config.type === 'sse') {
      throw new Error(`atomcode_acp_mcp_sse_unsupported: "${rawName}" uses unsupported transport "sse" (AtomCode ACP supports http and stdio only)`);
    }

    const hasCommand = typeof config.command === 'string' && config.command.trim().length > 0;
    const hasUrl = typeof config.url === 'string' && config.url.trim().length > 0;
    const isStdioType = config.type === 'stdio';
    const isHttpType = config.type === 'http'
      || config.type === 'streamable-http'
      || config.type === 'streamableHttp'
      || config.type === 'streamable_http';

    if ((hasCommand && hasUrl) || (isStdioType && hasUrl)) {
      throw new Error(`atomcode_acp_mcp_ambiguous_server: "${rawName}" cannot specify both command/stdio and url`);
    }

    if (isHttpType || (!hasCommand && hasUrl && config.type === undefined)) {
      if (!hasUrl) {
        throw new Error(`atomcode_acp_mcp_missing_url: "${rawName}" requires a non-empty url`);
      }
      const trimmedUrl = config.url!.trim();
      if (CONTROL_CHAR_RE.test(trimmedUrl)) {
        throw new Error(`atomcode_acp_mcp_invalid_url: "${rawName}" url contains control characters`);
      }
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(trimmedUrl);
      } catch {
        throw new Error(`atomcode_acp_mcp_invalid_url: "${rawName}" url must be a valid http(s) URL`);
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error(`atomcode_acp_mcp_invalid_url: "${rawName}" url protocol must be http: or https:`);
      }
      const headers = normalizeMcpNameValuePairs(config.headers, 'headers', rawName);
      return {
        name: rawName,
        type: 'http' as const,
        url: trimmedUrl,
        headers,
      };
    }

    if (config.type !== undefined && config.type !== 'stdio') {
      throw new Error(`atomcode_acp_mcp_unsupported_type: "${rawName}" has unsupported type "${String(config.type)}"`);
    }
    if (!hasCommand) {
      throw new Error(`atomcode_acp_mcp_missing_command: "${rawName}" requires a non-empty command or url`);
    }
    const trimmedCommand = config.command!.trim();
    if (CONTROL_CHAR_RE.test(trimmedCommand)) {
      throw new Error(`atomcode_acp_mcp_invalid_command: "${rawName}" command contains control characters`);
    }
    const args: string[] = [];
    if (config.args !== undefined) {
      if (!Array.isArray(config.args) || config.args.some(arg => typeof arg !== 'string')) {
        throw new Error(`atomcode_acp_mcp_invalid_args: "${rawName}" args must be an array of strings`);
      }
      args.push(...config.args);
    }
    const env = normalizeMcpNameValuePairs(config.env, 'env', rawName);
    return {
      name: rawName,
      command: trimmedCommand,
      args,
      env,
    };
  });
}

function normalizeAtomcodeAdditionalDirectories(dirs?: readonly string[]): string[] | undefined {
  if (!dirs?.length) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of dirs) {
    if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) continue;
    const trimmed = raw.trim();
    if (!trimmed || !isAbsolute(trimmed)) continue;
    const normalized = trimmed === '/' ? '/' : (trimmed.replace(/\/+$/, '') || '/');
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out.length > 0 ? out : undefined;
}

const isPresent = (value: unknown): boolean =>
  value !== undefined && value !== null;

function sanitizeSingleLineText(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, '')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars) : cleaned;
}

function parseNonNegativeFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function parseNonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function roundPercent(value: number): number {
  return Math.round(value * 100) / 100;
}

function isSessionMetadataUpdate(sessionUpdate: unknown): boolean {
  return sessionUpdate === 'config_option_update'
    || sessionUpdate === 'session_info_update'
    || sessionUpdate === 'usage_update';
}

/** Normalize an ACP `session_info_update` payload into a partial patch.
 *  ACP v1 types `title`/`updatedAt` as `string | null` with "Set to null to
 *  clear": an explicit `null` is preserved as a `null` patch field, while an
 *  absent or malformed value omits the field so the merged snapshot keeps the
 *  previous value. Returns `undefined` when no usable field is present. */
export function normalizeAtomcodeAcpSessionInfoUpdate(update: unknown): AtomcodeAcpSessionInfo | undefined {
  if (!isObject(update)) return undefined;
  const patch: AtomcodeAcpSessionInfo = {};
  if (Object.hasOwn(update, 'title')) {
    if (update.title === null) {
      patch.title = null;
    } else {
      const title = sanitizeSingleLineText(update.title, MAX_SESSION_TITLE_CHARS);
      if (title !== undefined) patch.title = title;
    }
  }
  if (Object.hasOwn(update, 'updatedAt')) {
    if (update.updatedAt === null) {
      patch.updatedAt = null;
    } else {
      const updatedAt = sanitizeSingleLineText(update.updatedAt, MAX_SESSION_UPDATED_AT_CHARS);
      if (updatedAt !== undefined) patch.updatedAt = updatedAt;
    }
  }
  return Object.keys(patch).length > 0 ? patch : undefined;
}

/** Normalize an ACP v1 / AtomCode `usage_update` payload with strict uint64
 *  integer checks for `used`/`size` (including safe `size === 0`) and finite
 *  bounds for optional cost/token fields. Returns `undefined` when no valid
 *  usage fields are present. */
export function normalizeAtomcodeAcpUsageUpdate(update: unknown): AtomcodeAcpUsageUpdate | undefined {
  if (!isObject(update)) return undefined;
  const meta = isObject(update._meta) ? update._meta : undefined;
  const quota = isObject(meta?.quota) ? meta.quota : undefined;
  const tokenCount = isObject(quota?.token_count) ? quota.token_count : undefined;
  const nestedUsage = isObject(update.usage) ? update.usage : undefined;

  const out: AtomcodeAcpUsageUpdate = {};

  const hasUsed = isPresent(update.used);
  const hasSize = isPresent(update.size);
  const used = parseNonNegativeInt(update.used);
  const size = parseNonNegativeInt(update.size);
  const pairValid = (!hasUsed && !hasSize)
    || (hasUsed && hasSize && used !== undefined && size !== undefined);
  if (pairValid) {
    if (used !== undefined) out.used = used;
    if (size !== undefined) out.size = size;
  }

  const rawPercent = isPresent(update.percentUsed) ? update.percentUsed : meta?.percentUsed;
  const rawRatio = isPresent(update.contextUsageRatio)
    ? update.contextUsageRatio
    : isPresent(update.context_usage_ratio)
      ? update.context_usage_ratio
      : isPresent(meta?.contextUsageRatio)
        ? meta?.contextUsageRatio
        : meta?.context_usage_ratio;

  if (isPresent(rawPercent)) {
    if (typeof rawPercent === 'number' && Number.isFinite(rawPercent) && rawPercent >= 0 && rawPercent <= 100) {
      out.percentUsed = roundPercent(rawPercent);
    }
  } else if (isPresent(rawRatio)) {
    if (typeof rawRatio === 'number' && Number.isFinite(rawRatio) && rawRatio >= 0 && rawRatio <= 1) {
      out.percentUsed = roundPercent(rawRatio * 100);
    }
  } else if (out.used !== undefined && out.size !== undefined && out.size > 0) {
    out.percentUsed = Math.min(100, roundPercent((out.used / out.size) * 100));
  }

  if (isObject(update.cost)) {
    const amount = parseNonNegativeFinite(update.cost.amount);
    const currency = sanitizeSingleLineText(update.cost.currency, MAX_COST_CURRENCY_CHARS);
    if (amount !== undefined && currency !== undefined) {
      out.costAmount = amount;
      out.costCurrency = currency;
    }
  }

  const rawCredits = isPresent(update.credits)
    ? update.credits
    : isPresent(meta?.credits)
      ? meta?.credits
      : isPresent(quota?.total_credits)
        ? quota?.total_credits
        : quota?.credits;
  const credits = parseNonNegativeFinite(rawCredits);
  if (credits !== undefined) out.credits = credits;

  const inputTokens = parseNonNegativeInt(
    update.inputTokens
      ?? update.input_tokens
      ?? nestedUsage?.inputTokens
      ?? nestedUsage?.input_tokens
      ?? tokenCount?.input_tokens,
  );
  const outputTokens = parseNonNegativeInt(
    update.outputTokens
      ?? update.output_tokens
      ?? nestedUsage?.outputTokens
      ?? nestedUsage?.output_tokens
      ?? tokenCount?.output_tokens,
  );
  const cacheReadTokens = parseNonNegativeInt(
    update.cacheReadTokens
      ?? update.cachedReadTokens
      ?? update.cache_read_tokens
      ?? update.cache_read_input_tokens
      ?? nestedUsage?.cacheReadTokens
      ?? nestedUsage?.cachedReadTokens
      ?? nestedUsage?.cache_read_tokens
      ?? nestedUsage?.cache_read_input_tokens
      ?? tokenCount?.cache_read_input_tokens,
  );
  const cacheWriteTokens = parseNonNegativeInt(
    update.cacheWriteTokens
      ?? update.cachedWriteTokens
      ?? update.cache_write_tokens
      ?? update.cache_creation_input_tokens
      ?? nestedUsage?.cacheWriteTokens
      ?? nestedUsage?.cachedWriteTokens
      ?? nestedUsage?.cache_write_tokens
      ?? nestedUsage?.cache_creation_input_tokens
      ?? tokenCount?.cache_creation_input_tokens,
  );
  if (inputTokens !== undefined) out.inputTokens = inputTokens;
  if (outputTokens !== undefined) out.outputTokens = outputTokens;
  if (cacheReadTokens !== undefined) out.cacheReadTokens = cacheReadTokens;
  if (cacheWriteTokens !== undefined) out.cacheWriteTokens = cacheWriteTokens;

  return Object.keys(out).length > 0 ? out : undefined;
}

function atomcodeAcpConfigOption(options: readonly Json[], id: string, category: string): Json | undefined {
  return options.find(option => option.id === id)
    ?? options.find(option => option.category === category);
}

/** Parse an optional --idle-timeout-ms value: 0 disables reuse, positive ints
 *  set the idle lease-release window in ms. */
export function parseAtomcodeIdleTimeout(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_ATOMCODE_IDLE_RELEASE_MS;
  if (!/^\d+$/.test(raw)) throw new Error('invalid_atomcode_idle_timeout');
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 2_147_483_647) {
    throw new Error('invalid_atomcode_idle_timeout');
  }
  return parsed;
}

/** Split NDJSON lines by byte delimiter so multi-byte UTF-8 characters can span reads. */
export function createAtomcodeFrameReader(
  onLine: (line: string) => void | boolean,
  maxFrameBytes: number = MAX_FRAME_BYTES,
) {
  if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes <= 0) {
    throw new Error('invalid_atomcode_max_frame_bytes');
  }
  let frameBytes = 0;
  let fragments: Buffer[] = [];
  let discardingOversized = false;
  return (chunk: Buffer): void => {
    for (let start = 0; start < chunk.length;) {
      const end = chunk.indexOf(0x0a, start);
      if (discardingOversized) {
        if (end < 0) return;
        discardingOversized = false;
        start = end + 1;
        continue;
      }
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      frameBytes += part.length;
      if (frameBytes > maxFrameBytes) {
        fragments = [];
        frameBytes = 0;
        discardingOversized = end < 0;
        throw new Error('atomcode_acp_frame_limit');
      }
      if (part.length) fragments.push(part);
      if (end < 0) return;
      const line = Buffer.concat(fragments, frameBytes).toString('utf8');
      fragments = [];
      frameBytes = 0;
      start = end + 1;
      if (line.trim() && onLine(line) === false) return;
    }
  };
}

interface PendingRpc {
  method: string;
  resolve: (value: Json) => void;
  reject: (error: Error) => void;
  onResult?: (value: Json) => void;
  timer?: ReturnType<typeof setTimeout>;
}

/** Per-turn state allocated fresh on every `prompt()` call so message buffers,
 *  in-flight human interactions, and cancellation signals never leak across
 *  consecutive turns sharing one persistent ACP connection. */
interface ActiveTurnState {
  turnLifetime: AbortController;
  inputSignal: AbortSignal;
  aborted: boolean;
  cancelRequested: boolean;
  closed: boolean;
  interactionPending: boolean;
  content: string;
  contentBytes: number;
  messageId?: string;
  nextMessage: boolean;
  incoming: Map<number | string, 'elicitation/create' | 'session/request_permission'>;
  cancelTimer?: ReturnType<typeof setTimeout>;
  turnSettled: Promise<void>;
  resolveTurnSettled: () => void;
  onUpdate?: (update: Json) => void;
  onUserInput: AtomcodeUserInputHandler;
  onInteractionPending?: (waiting: boolean) => void;
}

interface OpenConnectionOptions {
  executable: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  nativeSessionId?: string;
  additionalDirectories?: readonly string[];
  mcpServers?: readonly AtomcodeAcpMcpServer[];
  model?: string;
  effort?: string;
  permission: 'full' | 'smart';
  onSession?: (sessionId: string) => void;
  onRuntimeState?: (runtime: AtomcodeAcpRuntime, effort: CodexReasoningEffort | null | undefined, force?: boolean) => void;
  onSessionInfo?: (info: AtomcodeAcpSessionInfo) => void;
  onUsageUpdate?: (usage: AtomcodeAcpUsageUpdate) => void;
  onWarning?: (warning: string) => void;
  onStderr?: (chunk: string) => void;
  onClosedStderr?: (stderr: string) => void;
  onStdinWrite?: (chunk: string) => void;
  onDisconnected?: () => void;
}

class AtomcodeAcpRpcError extends Error {
  constructor(
    detail: string,
    readonly code?: number,
    readonly data?: unknown,
  ) {
    super(`atomcode ACP: ${detail}`);
  }
}

/** Retry only the exact SessionInUse wire error emitted by AtomCode 5.2.9;
 * unknown sessions, cwd mismatches, auth failures, and other RPC errors stay fail-fast. */
function isResumeLeaseBusyError(error: unknown): boolean {
  return error instanceof AtomcodeAcpRpcError
    && error.code === -32602
    && error.data === RESUME_LEASE_CONFLICT_DATA;
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error('atomcode_acp_aborted'));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('atomcode_acp_aborted'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Race a wait against caller abort without cancelling the underlying promise,
 *  so an in-flight teardown still finishes releasing its OS `.lease` lock. */
function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('atomcode_acp_aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('atomcode_acp_aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/** Single owned `atomcode acp` subprocess holding one initialized, configured
 *  ACP session. Reusable across consecutive turns while healthy; torn down
 *  cleanly via `session/close` + stdin EOF on idle release or forcefully reaped
 *  as a process group on any abort or protocol failure. */
class AtomcodeAcpConnection {
  private readonly child: ReturnType<typeof spawnOwnedModelProcess>;
  private readonly lifetime = new AbortController();
  private readonly pending = new Map<number, PendingRpc>();
  private readonly exited: Promise<void>;
  private readonly onRuntimeState?: (runtime: AtomcodeAcpRuntime, effort: CodexReasoningEffort | null | undefined, force?: boolean) => void;
  private readonly onSessionInfo?: (info: AtomcodeAcpSessionInfo) => void;
  private readonly onUsageUpdate?: (usage: AtomcodeAcpUsageUpdate) => void;
  private readonly onStderr?: (chunk: string) => void;
  private readonly onStdinWrite?: (chunk: string) => void;
  private readonly onDisconnected?: () => void;
  private readonly earlyUpdates: Json[] = [];
  private stderrChunks: Buffer[] = [];
  private stderrBytes = 0;

  private sessionId = '';
  // Two-phase session commit gate: metadata arriving before session/new|resume|load
  // commits stays buffered in `earlyUpdates` so a failed resume/load never leaks
  // target metadata into runtime/usage/title observers.
  private sessionCommitted = false;
  private canClose = false;
  private nextId = 1;
  private childExited = false;
  // Separate close intent from wire shutdown: closingRequested blocks new turn
  // reuse immediately while wireClosed stays false until session/close receives its reply.
  private closingRequested = false;
  private wireClosed = false;
  private failure?: Error;
  private exitDrainTimer?: ReturnType<typeof setTimeout>;
  private exitDrainDeadline?: number;
  private hardKill?: ReturnType<typeof setTimeout>;
  private cancelGraceWait?: () => void;
  private activeTurn?: ActiveTurnState;
  private closedPromise?: Promise<void>;
  // Latest server-acknowledged configOptions kept in exact wire arrival order.
  private configOptions: Json[] = [];
  private runtime: AtomcodeAcpRuntime = {};
  private latestReasoningEffort: CodexReasoningEffort | null | undefined;
  private sessionInfoSnapshot?: AtomcodeAcpSessionInfo;
  private latestUsageSnapshot?: AtomcodeAcpUsageUpdate;
  // Hold runtime announcements until open() finishes all configure() RPCs so
  // pre-config defaults or failed handshakes never flicker onto the card.
  private runtimeSettled = false;

  private constructor(opts: OpenConnectionOptions) {
    const env = { ...opts.env };
    applySessionOwnerEnv(env, opts.env.BOTMUX_OWNER_OPEN_ID);
    // Global flags precede `acp`; --model is intentionally applied via session/set_config_option
    // below so logical model IDs switch both owning account and wire model.
    const cliArgs = [
      '--no-telemetry',
      ...(opts.permission === 'full' ? ['--dangerously-skip-permissions'] : []),
      'acp',
    ];
    this.child = spawnOwnedModelProcess(opts.executable, cliArgs, { cwd: opts.cwd, env });
    this.onRuntimeState = opts.onRuntimeState;
    this.onSessionInfo = opts.onSessionInfo;
    this.onUsageUpdate = opts.onUsageUpdate;
    this.onStderr = opts.onStderr;
    this.onStdinWrite = opts.onStdinWrite;
    this.onDisconnected = opts.onDisconnected;
    let markExited!: () => void;
    this.exited = new Promise<void>(resolve => {
      markExited = () => {
        if (this.childExited) return;
        this.childExited = true;
        resolve();
      };
    });

    let exitFinalized = false;

    const finalizeExitFailure = () => {
      if (exitFinalized) return;
      exitFinalized = true;
      clearTimeout(this.exitDrainTimer);
      this.exitDrainTimer = undefined;
      this.exitDrainDeadline = undefined;
      this.destroyStreams();
      if (!this.wireClosed) {
        this.fail(this.formatExitError(
          this.childExited ? 'atomcode_acp_process_exited' : 'atomcode_acp_stdout_eof',
        ));
      }
    };

    const scheduleExitDrain = () => {
      if (exitFinalized) return;
      clearTimeout(this.exitDrainTimer);
      this.exitDrainDeadline ??= Date.now() + EXIT_STDIO_DRAIN_MAX_MS;
      const remaining = this.exitDrainDeadline - Date.now();
      if (remaining <= 0) {
        finalizeExitFailure();
        return;
      }
      this.exitDrainTimer = setTimeout(finalizeExitFailure, Math.min(EXIT_STDIO_DRAIN_MS, remaining));
      this.exitDrainTimer.unref?.();
    };

    const readFrames = createAtomcodeFrameReader(line => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        // Plain-text stdout noise (CLI/plugin banners) is safe to ignore. A
        // line that looks like a JSON object/array but fails to parse is a
        // corrupted JSON-RPC frame: fail closed so a lost prompt response does
        // not leave the timeout-less prompt RPC pending forever (R2 P2-2).
        const trimmedStart = line.trimStart();
        if (trimmedStart.startsWith('{') || trimmedStart.startsWith('[')) {
          throw new Error('atomcode_acp_frame_invalid_json');
        }
        return !this.failure && !this.wireClosed;
      }
      this.handleMessage(parsed);
      return !this.failure && !this.wireClosed;
    });
    this.child.stdout.on('data', (chunk: Buffer) => {
      if (this.failure || this.wireClosed) return;
      try {
        readFrames(chunk);
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error('atomcode_acp_protocol_invalid'));
        return;
      }
      if (this.childExited && this.exitDrainTimer && !this.wireClosed && !this.failure) {
        scheduleExitDrain();
      }
    });
    const streamsDrained = () =>
      (this.child.stdout.readableEnded || this.child.stdout.destroyed)
      && (this.child.stderr.readableEnded || this.child.stderr.destroyed);
    // Settle immediately once both stdout and stderr reach EOF after exit; if
    // stdout closes early while the child is still alive (or a detached
    // grandchild still holds a pipe open), scheduleExitDrain bounds teardown.
    const handleStdoutClosed = () => {
      if (this.wireClosed || this.failure || exitFinalized) return;
      if (this.childExited && streamsDrained()) {
        finalizeExitFailure();
      } else {
        scheduleExitDrain();
      }
    };
    this.child.stdout.once('end', handleStdoutClosed);
    this.child.stdout.once('close', handleStdoutClosed);
    // Retain a bounded 16 KiB tail ring buffer of stderr so exit/crash errors carry actionable diagnostics.
    this.child.stderr.on('data', (chunk: Buffer) => {
      this.recordStderr(chunk);
      if (this.onStderr) {
        try { this.onStderr(chunk.toString('utf8')); } catch { /* diagnostics must not break ACP */ }
      }
      if (this.exitDrainTimer && !this.wireClosed && !this.failure) {
        scheduleExitDrain();
      }
    });
    this.child.stderr.once('end', () => {
      if (this.childExited && streamsDrained()) finalizeExitFailure();
    });
    this.child.stdin.on('error', () => this.fail(this.formatExitError('atomcode_acp_transport_closed')));
    this.child.stdout.on('error', () => {
      if (this.wireClosed || this.failure || exitFinalized) return;
      this.fail(this.formatExitError('atomcode_acp_transport_closed'));
    });
    this.child.stderr.on('error', () => { /* ignore errors after bounded pipe destroy */ });
    this.child.on('error', () => {
      markExited();
      this.destroyStreams();
      this.fail(new Error('atomcode_acp_spawn_failed'));
    });
    // Track OS process exit separately from stdio 'close': a detached grandchild
    // that inherited stdout/stderr can prevent 'close' from ever firing after the
    // ACP process itself has exited. Give in-flight RPCs and crash stderr only a
    // bounded idle drain window before destroying pipes and failing RPCs.
    this.child.once('exit', () => {
      markExited();
      try { this.child.stdin.destroy(); } catch { /* ignore */ }
      if (this.wireClosed) {
        this.destroyStreams();
        return;
      }
      if (streamsDrained() || (this.pending.size === 0 && !this.activeTurn && this.stderrBytes === 0 && (this.child.stderr.readableEnded || this.child.stderr.destroyed))) {
        finalizeExitFailure();
      } else {
        scheduleExitDrain();
      }
    });
    this.child.once('close', () => {
      markExited();
      finalizeExitFailure();
    });
  }

  /** Spawn an owned `atomcode acp` process, complete the v1 handshake, bind
   *  or resume the native session, and apply mode/model/effort config options.
   *  Detaches the caller's abort listener once open so Turn 1's signal never
   *  stays pinned to a long-lived connection; any failure reaps the child. */
  static async open(
    opts: OpenConnectionOptions,
    signal: AbortSignal,
  ): Promise<AtomcodeAcpConnection> {
    signal.throwIfAborted();
    const gatewayReport = ensureAtomcodeGatewayForAcpSession(
      ATOMCODE_ACP_GATEWAY_ADAPTER,
      opts.env,
    );
    if (gatewayReport?.warning) {
      try { opts.onWarning?.(gatewayReport.warning); } catch { /* non-fatal diagnostic */ }
    }
    const conn = new AtomcodeAcpConnection(opts);
    const onOpenAbort = () => conn.fail(new Error('atomcode_acp_aborted'));
    signal.addEventListener('abort', onOpenAbort, { once: true });
    try {
      if (signal.aborted) onOpenAbort();
      const init = await conn.request('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'botmux', version: '1' },
        clientCapabilities: { elicitation: { form: {} } },
      });
      if (init.protocolVersion !== 1) throw new Error('atomcode_acp_version_unsupported');
      const sessionCapabilities = isObject(init.agentCapabilities?.sessionCapabilities)
        ? init.agentCapabilities.sessionCapabilities
        : undefined;
      conn.canClose = isObject(sessionCapabilities?.close);
      // `additionalDirectories` is a newer ACP session capability (AtomCode
      // 5.2.9+ advertises it as an object). Gate the new wire field on the
      // handshake so older binaries that reject unknown session params keep
      // working; the empty case already omits the field.
      const supportsAdditionalDirectories = isObject(sessionCapabilities?.additionalDirectories);

      const wireMcpServers = opts.mcpServers?.length ? [...opts.mcpServers] : [];
      const wireAdditionalDirs = opts.additionalDirectories?.length && supportsAdditionalDirectories
        ? [...opts.additionalDirectories]
        : undefined;

      if (opts.nativeSessionId) {
        conn.sessionId = opts.nativeSessionId;
        const canResume = isObject(init.agentCapabilities?.sessionCapabilities?.resume);
        const canLoad = init.agentCapabilities?.loadSession === true;
        if (!canResume && !canLoad) throw new Error('atomcode_acp_resume_unsupported');
        const method = canResume ? 'session/resume' : 'session/load';
        const resumeParams: Json = {
          sessionId: conn.sessionId,
          cwd: opts.cwd,
          mcpServers: wireMcpServers,
          ...(wireAdditionalDirs ? { additionalDirectories: wireAdditionalDirs } : {}),
        };
        const control = await conn.resumeWithLeaseWait(method, resumeParams, signal, result => {
          // Observe synchronously inside handleMessage so coalesced post-response
          // config_option_update frames in the same stdout chunk apply in wire order.
          if (result.sessionId === undefined || result.sessionId === conn.sessionId) {
            conn.commitSessionMetadata(result);
          }
        });
        if (control.sessionId !== undefined && control.sessionId !== conn.sessionId) {
          throw new Error('atomcode_acp_resume_mismatch');
        }
      } else {
        const newParams: Json = {
          cwd: opts.cwd,
          mcpServers: wireMcpServers,
          ...(wireAdditionalDirs ? { additionalDirectories: wireAdditionalDirs } : {}),
        };
        const control = await conn.request('session/new', newParams, REQUEST_TIMEOUT_MS, result => {
          if (typeof result.sessionId === 'string' && result.sessionId) {
            conn.sessionId = result.sessionId;
            // Pre-response notifications belong before the response in wire order;
            // binding sessionId here ensures post-response notifications in the same
            // stdout chunk apply right after this response.
            conn.commitSessionMetadata(result);
          }
        });
        if (typeof control.sessionId !== 'string' || !control.sessionId) {
          throw new Error('atomcode_acp_session_invalid');
        }
      }
      opts.onSession?.(conn.sessionId);

      const configure = async (configId: string, category: string, value: string) => {
        const option = atomcodeAcpConfigOption(conn.configOptions, configId, category);
        if (!option || !Array.isArray(option.options) || !option.options.some((entry: Json) => entry.value === value)) {
          throw new Error(`atomcode ACP 不支持配置 ${configId}=${value}`);
        }
        const wireConfigId = typeof option.id === 'string' && option.id ? option.id : configId;
        if (option.currentValue !== value) {
          await conn.request('session/set_config_option', {
            sessionId: conn.sessionId,
            configId: wireConfigId,
            value,
          }, REQUEST_TIMEOUT_MS, result => conn.observeConfigState(result));
        }
      };

      const desiredMode = opts.permission === 'full' ? 'bypass' : 'build';
      await configure('mode', 'mode', desiredMode);
      if (opts.model?.trim()) {
        await configure('model', 'model', opts.model.trim());
      }
      if (opts.effort?.trim()) {
        await configure('reasoning_effort', 'thought_level', opts.effort.trim());
      }
      conn.settleRuntime();
      return conn;
    } catch (error) {
      await conn.close(false);
      const tail = conn.getStderrDiagnostics();
      if (tail) opts.onClosedStderr?.(tail);
      throw error;
    } finally {
      signal.removeEventListener('abort', onOpenAbort);
    }
  }

  isReusable(): boolean {
    return !this.failure
      && !this.closingRequested
      && !this.wireClosed
      && !this.childExited
      && !this.activeTurn
      && this.pending.size === 0
      && this.child.exitCode === null
      && this.child.signalCode === null
      && !this.child.stdin.destroyed
      && !this.child.stdin.writableEnded
      && !this.child.stdout.readableEnded
      && !this.child.stdout.destroyed;
  }

  getStderrDiagnostics(): string {
    if (!this.stderrChunks.length) return '';
    return Buffer.concat(this.stderrChunks, this.stderrBytes).toString('utf8');
  }

  /** Advertised option values for a config option (filtered to BotMux reasoning
   *  levels when querying `reasoning_effort` so `off` is not suggested to `/effort`). */
  advertisedChoices(configId: 'model' | 'reasoning_effort'): string[] {
    const category = configId === 'model' ? 'model' : 'thought_level';
    const option = atomcodeAcpConfigOption(this.configOptions, configId, category);
    if (!option || !Array.isArray(option.options)) return [];
    const values = option.options
      .map((entry: unknown) => (isObject(entry) && typeof entry.value === 'string' ? entry.value.trim() : ''))
      .filter(Boolean);
    return configId === 'reasoning_effort'
      ? values.filter(v => isCodexReasoningEffort(v))
      : values;
  }

  currentConfigValue(configId: 'model' | 'reasoning_effort'): string | undefined {
    const category = configId === 'model' ? 'model' : 'thought_level';
    const option = atomcodeAcpConfigOption(this.configOptions, configId, category);
    return option && typeof option.currentValue === 'string' && option.currentValue.trim()
      ? option.currentValue.trim()
      : undefined;
  }

  /** Live in-session `session/set_config_option` update on a warm idle connection.
   *  JSON-RPC `-32602` validation errors leave the connection healthy and reusable. */
  async setConfigOption(
    configId: 'model' | 'reasoning_effort',
    value: string,
  ): Promise<{ ok: true } | { ok: false; reason: 'invalid' | 'unavailable' | 'error'; choices?: string[] }> {
    if (!this.isReusable() || !this.sessionId) {
      return { ok: false, reason: 'unavailable' };
    }
    const category = configId === 'model' ? 'model' : 'thought_level';
    const option = atomcodeAcpConfigOption(this.configOptions, configId, category);
    const rawValues = option && Array.isArray(option.options)
      ? option.options
        .map((entry: unknown) => (isObject(entry) && typeof entry.value === 'string' ? entry.value : ''))
        .filter(Boolean)
      : [];
    const choices = this.advertisedChoices(configId);
    if (!option || !rawValues.includes(value)) {
      return { ok: false, reason: 'invalid', ...(choices.length ? { choices } : {}) };
    }
    const wireConfigId = typeof option.id === 'string' && option.id ? option.id : configId;
    if (option.currentValue === value) {
      return { ok: true };
    }
    try {
      await this.request(
        'session/set_config_option',
        { sessionId: this.sessionId, configId: wireConfigId, value },
        LIVE_CONFIG_TIMEOUT_MS,
        result => this.observeConfigState(result),
      );
      return { ok: true };
    } catch (error) {
      if (error instanceof AtomcodeAcpRpcError) {
        const refreshedChoices = this.advertisedChoices(configId);
        return {
          ok: false,
          reason: error.code === -32602 ? 'invalid' : 'error',
          ...(refreshedChoices.length ? { choices: refreshedChoices } : {}),
        };
      }
      return { ok: false, reason: 'unavailable' };
    }
  }

  /** Execute a single `session/prompt` turn on this live connection. Leaves
   *  the connection warm on `end_turn` and on cooperative `session/cancel`
   *  settling cleanly with `stopReason: 'cancelled'`; any other error, timeout,
   *  or transport failure tears down the entire process group so neither wire
   *  framing nor child tool processes can poison subsequent turns. */
  async prompt(turn: AtomcodeAcpTurnOptions, signal: AbortSignal): Promise<AtomcodeAcpResult> {
    signal.throwIfAborted();
    if (!this.isReusable()) {
      throw this.failure ?? new Error('atomcode_acp_closed');
    }

    const turnLifetime = new AbortController();
    const inputSignal = AbortSignal.any([signal, turnLifetime.signal, this.lifetime.signal]);
    let resolveTurnSettled!: () => void;
    const turnSettled = new Promise<void>(resolve => { resolveTurnSettled = resolve; });
    const state: ActiveTurnState = {
      turnLifetime,
      inputSignal,
      aborted: false,
      cancelRequested: false,
      closed: false,
      interactionPending: false,
      content: '',
      contentBytes: 0,
      messageId: undefined,
      nextMessage: false,
      incoming: new Map<number | string, 'elicitation/create' | 'session/request_permission'>(),
      turnSettled,
      resolveTurnSettled,
      onUpdate: turn.onUpdate,
      onUserInput: turn.onUserInput,
      onInteractionPending: turn.onInteractionPending,
    };
    this.activeTurn = state;

    const onTurnAbort = () => {
      if (state.aborted) return;
      state.aborted = true;
      this.dispatchCancelNotification(state);
    };
    signal.addEventListener('abort', onTurnAbort, { once: true });

    let keepConnectionHealthy = false;
    try {
      if (signal.aborted) onTurnAbort();
      const result = await this.request(
        'session/prompt',
        { sessionId: this.sessionId, prompt: [{ type: 'text', text: turn.content }] },
        false,
      );
      if (this.failure) {
        throw this.failure;
      }
      if (state.incoming.size) {
        throw new Error('atomcode_acp_question_incomplete');
      }
      if (state.aborted || signal.aborted || state.cancelRequested) {
        // Cooperative cancel settled cleanly within the grace window: keep the warm
        // ACP process and in-session state reusable for the next turn while still
        // honoring the AbortSignal rejection contract.
        if (result.stopReason === 'cancelled' && !this.failure && !this.wireClosed && !this.closingRequested) {
          keepConnectionHealthy = true;
        }
        throw new Error('atomcode_acp_aborted');
      }
      if (state.inputSignal.aborted) {
        throw this.failure ?? new Error('atomcode_acp_question_incomplete');
      }
      // Defensive compatibility for a clean `cancelled` settlement without a
      // local abort (no AbortSignal abort, no session/cancel notification).
      // AtomCode v5.2.9 source shows Ask cancels degrade to declined/deny tool
      // results and the turn continues (end_turn); a whole-turn `cancelled`
      // comes from the Cancel path (which the abort branch above handles). But
      // the ACP wire allows this shape and qoder settles it on its success
      // path, so keep the warm process and hand the reason to the runner for a
      // cancelled final. Other non-`end_turn` reasons stay fatal.
      if (result.stopReason === 'cancelled') {
        keepConnectionHealthy = true;
        return {
          sessionId: this.sessionId,
          content: state.content,
          stopReason: 'cancelled',
          ...(this.latestUsageSnapshot ? { latestUsage: { ...this.latestUsageSnapshot } } : {}),
          ...(this.sessionInfoSnapshot ? { sessionInfo: { ...this.sessionInfoSnapshot } } : {}),
        };
      }
      if (result.stopReason !== 'end_turn') {
        throw new Error(`atomcode ACP 执行未完成：${result.stopReason ?? 'unknown'}`);
      }
      keepConnectionHealthy = true;
      return {
        sessionId: this.sessionId,
        content: state.content,
        ...(this.latestUsageSnapshot ? { latestUsage: { ...this.latestUsageSnapshot } } : {}),
        ...(this.sessionInfoSnapshot ? { sessionInfo: { ...this.sessionInfoSnapshot } } : {}),
      };
    } finally {
      clearTimeout(state.cancelTimer);
      state.cancelTimer = undefined;
      signal.removeEventListener('abort', onTurnAbort);
      // Mark the turn closed and flush interaction-pending synchronously so a
      // late-settling onUserInput from this turn cannot flip the next turn's budget state.
      state.closed = true;
      state.incoming.clear();
      if (state.interactionPending) {
        state.interactionPending = false;
        state.onInteractionPending?.(false);
      }
      if (this.activeTurn === state) this.activeTurn = undefined;
      // Resolve turnSettled BEFORE awaiting close(false) so a concurrent close(true)
      // waiting on cooperative cancel cannot deadlock with this finally block.
      state.resolveTurnSettled();
      if (!keepConnectionHealthy) {
        turnLifetime.abort(new Error('atomcode_acp_closed'));
        await this.close(false);
      }
    }
  }

  private writeCoalescedCancel(state: ActiveTurnState): void {
    // Coalesce all pending interaction-cancel responses and `session/cancel`
    // into a single `stdin.write` call so AtomCode cannot act on an unparked
    // interaction before `session/cancel` reaches the pipe.
    const frames: string[] = [];
    for (const [reqId, reqMethod] of state.incoming) {
      const cancelResult = reqMethod === 'session/request_permission'
        ? { outcome: { outcome: 'cancelled' } }
        : { action: 'cancel' };
      frames.push(`${JSON.stringify({ jsonrpc: '2.0', id: reqId, result: cancelResult })}\n`);
    }
    state.incoming.clear();
    frames.push(`${JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/cancel',
      params: { sessionId: this.sessionId },
    })}\n`);
    this.writeStdin(frames.join(''));
  }

  private dispatchCancelNotification(state: ActiveTurnState): boolean {
    if (state.closed) return false;
    if (!state.turnLifetime.signal.aborted) {
      state.turnLifetime.abort(new Error('atomcode_acp_aborted'));
    }
    if (state.cancelRequested) return true;
    state.cancelRequested = true;
    if (this.sessionId && this.activeTurn === state && !this.failure && !this.wireClosed
      && !this.child.stdin.destroyed && !this.child.stdin.writableEnded) {
      try {
        this.writeCoalescedCancel(state);
        // Allow AtomCode to process `session/cancel` and drop `setsid()` bash
        // children before escalating to SIGTERM on the ACP process group.
        state.cancelTimer = setTimeout(() => this.fail(new Error('atomcode_acp_aborted')), CANCEL_GRACE_TIMEOUT_MS);
        state.cancelTimer.unref?.();
        return true;
      } catch { /* fall through to immediate teardown */ }
    }
    this.fail(new Error('atomcode_acp_aborted'));
    return false;
  }

  /** Idempotently tear down this connection. When `graceful` is true and no
   *  turn is active, sends `session/close` + stdin EOF to let AtomCode commit
   *  state and drop its `.lease` cleanly; when `graceful` is true during an
   *  already-aborted active turn, lets cooperative `session/cancel` settle first;
   *  a `close(false)` call escalates any in-flight close or cancel wait immediately. */
  close(graceful: boolean): Promise<void> {
    this.closingRequested = true;
    // Wait for cooperative cancel when close(true) follows lifecycle.abort() on an active turn,
    // so AtomCode can drop its setsid() bash children instead of being SIGKILL'd at 1ms.
    const cooperativeCancel = graceful && this.activeTurn && (this.activeTurn.aborted || this.activeTurn.cancelRequested)
      ? this.activeTurn.turnSettled
      : undefined;
    // Never wait on idle session/close while a prompt or human-input round-trip is active;
    // cancel immediately so blocked onUserInput handlers unblock without stalling.
    const effectiveGraceful = graceful && !this.activeTurn;
    if (!effectiveGraceful && !cooperativeCancel) {
      if (this.activeTurn && !this.activeTurn.cancelRequested && this.sessionId && !this.failure && !this.wireClosed
        && !this.child.stdin.destroyed && !this.child.stdin.writableEnded) {
        this.activeTurn.cancelRequested = true;
        try {
          this.writeCoalescedCancel(this.activeTurn);
        } catch { /* process teardown follows */ }
      }
      // Escalate an in-flight graceful close, cooperative cancel, or post-EOF grace wait immediately.
      this.cancelGraceWait?.();
      if (!this.wireClosed) {
        this.fail(new Error('atomcode_acp_closed'));
      } else if (!this.childExited) {
        this.kill('SIGTERM');
        this.hardKill ??= setTimeout(() => this.kill('SIGKILL'), 1000);
      }
    }
    if (this.closedPromise) return this.closedPromise;
    this.closedPromise = this.performClose(effectiveGraceful, cooperativeCancel);
    return this.closedPromise;
  }

  private async performClose(graceful: boolean, waitForCancel?: Promise<void>): Promise<void> {
    try {
      if (waitForCancel) {
        await waitForCancel;
      }
      // Close the live session before EOF so AtomCode releases the native session
      // lease immediately before any subsequent local resume or reconnect.
      if (
        graceful
        && !this.failure
        && !this.childExited
        && this.canClose
        && this.sessionId
        && !this.activeTurn
        && !this.child.stdout.readableEnded
        && !this.child.stdout.destroyed
      ) {
        await this.request('session/close', { sessionId: this.sessionId }, CLOSE_REQUEST_TIMEOUT_MS)
          .catch(() => {});
      }
      const allowGracefulExit = graceful && !this.failure;
      this.wireClosed = true;
      this.lifetime.abort();
      this.rejectPending(new Error('atomcode_acp_closed'));
      if (allowGracefulExit && !this.childExited) {
        // Allow shutdown_sessions() to commit state and drop the disk lease before SIGTERM.
        // If session/close was unavailable, EOF itself triggers AtomCode's 5s stop_and_wait.
        const eofGraceMs = this.canClose ? GRACEFUL_EXIT_TIMEOUT_MS : CLOSE_REQUEST_TIMEOUT_MS;
        try { this.child.stdin.end(); } catch { /* ignore */ }
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          this.exited,
          new Promise<void>(resolve => {
            this.cancelGraceWait = resolve;
            graceTimer = setTimeout(resolve, eofGraceMs);
          }),
        ]);
        this.cancelGraceWait = undefined;
        clearTimeout(graceTimer);
      }
      if (!this.childExited) {
        this.kill('SIGTERM');
        this.hardKill ??= setTimeout(() => this.kill('SIGKILL'), 1000);
      }
      await this.exited;
      // The OWNER_GUARD group leader can exit immediately on SIGTERM while atomcode
      // or a tool descendant is still dying; SIGKILL the group and wait briefly for
      // kernel reaping (ESRCH) so its OS .lease fd is closed before returning.
      this.killGroup('SIGKILL');
      await this.waitForProcessGroupGone();
    } finally {
      this.wireClosed = true;
      this.cancelGraceWait = undefined;
      clearTimeout(this.exitDrainTimer);
      this.exitDrainTimer = undefined;
      this.exitDrainDeadline = undefined;
      clearTimeout(this.hardKill);
      this.hardKill = undefined;
      this.destroyStreams();
    }
  }

  private async waitForProcessGroupGone(): Promise<void> {
    const pid = this.child.pid;
    if (!pid) return;
    const deadline = Date.now() + PROCESS_GROUP_REAP_TIMEOUT_MS;
    while (true) {
      try {
        process.kill(-pid, 0);
      } catch {
        return;
      }
      if (Date.now() >= deadline) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }

  private recordStderr(chunk: Buffer): void {
    if (!chunk.length) return;
    if (chunk.length >= MAX_STDERR_DIAGNOSTICS_BYTES) {
      const tail = Buffer.from(chunk.subarray(chunk.length - MAX_STDERR_DIAGNOSTICS_BYTES));
      this.stderrChunks = [tail];
      this.stderrBytes = tail.length;
      return;
    }
    this.stderrChunks.push(Buffer.from(chunk));
    this.stderrBytes += chunk.length;
    while (this.stderrBytes > MAX_STDERR_DIAGNOSTICS_BYTES && this.stderrChunks.length > 0) {
      const excess = this.stderrBytes - MAX_STDERR_DIAGNOSTICS_BYTES;
      const head = this.stderrChunks[0]!;
      if (head.length <= excess) {
        this.stderrChunks.shift();
        this.stderrBytes -= head.length;
      } else {
        this.stderrChunks[0] = head.subarray(excess);
        this.stderrBytes -= excess;
      }
    }
  }

  private formatExitError(code: string): Error {
    const raw = this.getStderrDiagnostics();
    const cleaned = raw
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0 && !/^(?:telemetry\b.*(?:disabled|enabled|opt[- ]?out)|notice:\s*telemetry\b)/i.test(line))
      .join('\n')
      .trim();
    if (!cleaned) return new Error(code);
    const snippet = cleaned.length > MAX_STDERR_ERROR_SNIPPET_CHARS
      ? `…${cleaned.slice(-MAX_STDERR_ERROR_SNIPPET_CHARS)}`
      : cleaned;
    return new Error(`${code}: ${snippet}`);
  }

  private destroyStreams(): void {
    try { this.child.stdin.destroy(); } catch { /* ignore */ }
    try { this.child.stdout.destroy(); } catch { /* ignore */ }
    try { this.child.stderr.destroy(); } catch { /* ignore */ }
  }

  /** Retry `session/resume` or `session/load` on the same initialized ACP
   *  connection while another retiring runner releases the exclusive `.lease`.
   *  Bounded by `RESUME_LEASE_WAIT_MS` and abortable via caller signal or child exit. */
  private async resumeWithLeaseWait(
    method: 'session/resume' | 'session/load',
    params: Json,
    signal: AbortSignal,
    onResult?: (result: Json) => void,
  ): Promise<Json> {
    const deadline = Date.now() + RESUME_LEASE_WAIT_MS;
    const waitSignal = AbortSignal.any([signal, this.lifetime.signal]);
    while (true) {
      try {
        return await this.request(method, params, REQUEST_TIMEOUT_MS, onResult);
      } catch (error) {
        const remaining = deadline - Date.now();
        if (!isResumeLeaseBusyError(error) || remaining <= 0 || waitSignal.aborted) {
          throw error;
        }
        // Discard any pre-commit metadata buffered during the rejected attempt before retrying.
        this.earlyUpdates.length = 0;
        try {
          await sleepWithAbort(Math.min(RESUME_LEASE_RETRY_INTERVAL_MS, remaining), waitSignal);
        } catch (waitError) {
          // Surface subprocess crash reason instead of misreporting it as caller abort.
          if (!signal.aborted && this.failure) throw this.failure;
          throw waitError;
        }
      }
    }
  }

  private killGroup(sig: NodeJS.Signals): void {
    if (!this.child.pid) return;
    try { process.kill(-this.child.pid, sig); } catch { /* group already gone */ }
  }

  private kill(sig: NodeJS.Signals): void {
    if (!this.child.pid || this.childExited) return;
    try { process.kill(-this.child.pid, sig); } catch { this.child.kill(sig); }
  }

  private rejectPending(error: Error): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
  }

  private fail(error: Error): void {
    if (this.wireClosed) return;
    const first = !this.failure;
    this.failure ??= error;
    this.lifetime.abort(error);
    this.rejectPending(this.failure);
    if (!this.childExited) {
      this.kill('SIGTERM');
      this.hardKill ??= setTimeout(() => this.kill('SIGKILL'), 1000);
    }
    if (first) this.onDisconnected?.();
  }

  private writeStdin(chunk: string): void {
    this.child.stdin.write(chunk);
    if (this.onStdinWrite) {
      try { this.onStdinWrite(chunk); } catch { /* non-fatal diagnostic */ }
    }
  }

  private write(message: Json): void {
    if (this.failure || this.wireClosed || this.lifetime.signal.aborted) {
      throw this.failure ?? new Error('atomcode_acp_closed');
    }
    this.writeStdin(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  private request(
    method: string,
    params: Json,
    timeoutMs: number | false = REQUEST_TIMEOUT_MS,
    onResult?: (result: Json) => void,
  ): Promise<Json> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = timeoutMs === false
        ? undefined
        : setTimeout(() => this.fail(new Error(`atomcode ACP ${method} 超时`)), timeoutMs);
      this.pending.set(id, { method, resolve, reject, onResult, timer });
      try {
        this.write({ id, method, params });
      } catch (error) {
        const err = error instanceof Error ? error : new Error('atomcode_acp_write_failed');
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
        this.fail(err);
      }
    });
  }

  private observeConfigState(state: Json): void {
    if (!Array.isArray(state.configOptions)) return;
    const options = state.configOptions.filter(isObject);
    this.configOptions = options;
    const next: AtomcodeAcpRuntime = { ...this.runtime };
    const modelOpt = atomcodeAcpConfigOption(options, 'model', 'model');
    if (modelOpt && Object.hasOwn(modelOpt, 'currentValue')) {
      const trimmed = typeof modelOpt.currentValue === 'string' ? modelOpt.currentValue.trim() : '';
      if (trimmed && trimmed.length <= MAX_RUNTIME_MODEL_CHARS) next.model = trimmed;
      else delete next.model;
    }
    const effortOpt = atomcodeAcpConfigOption(options, 'reasoning_effort', 'thought_level');
    if (effortOpt && Object.hasOwn(effortOpt, 'currentValue')) {
      if (isNativeReasoningEffort(effortOpt.currentValue)) {
        next.reasoningEffort = effortOpt.currentValue;
        this.latestReasoningEffort = effortOpt.currentValue;
      } else {
        delete next.reasoningEffort;
        this.latestReasoningEffort = null;
      }
    }
    this.runtime = next;
    this.announceRuntime();
  }

  private announceRuntime(force = false): void {
    if (!this.runtimeSettled || this.closingRequested || this.wireClosed || this.failure) return;
    try {
      this.onRuntimeState?.({ ...this.runtime }, this.latestReasoningEffort, force);
    } catch { /* cosmetic metadata must not break execution */ }
  }

  /** The handshake-settled snapshot is announced once per connection. Force it
   *  through the outer session's change dedupe: a replacement worker may have
   *  cleared its daemon runtime state while this runner survived, and the
   *  worker-side publish dedupe absorbs the duplicate for the same worker. */
  private settleRuntime(): void {
    this.runtimeSettled = true;
    this.announceRuntime(true);
    if (this.sessionInfoSnapshot) this.announceSessionInfo();
    if (this.latestUsageSnapshot) this.announceUsageUpdate();
  }

  private observeSessionInfo(update: Json): void {
    const patch = normalizeAtomcodeAcpSessionInfoUpdate(update);
    if (!patch) return;
    const prev = this.sessionInfoSnapshot;
    this.sessionInfoSnapshot = {
      ...(prev?.title !== undefined ? { title: prev.title } : {}),
      ...(prev?.updatedAt !== undefined ? { updatedAt: prev.updatedAt } : {}),
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.updatedAt !== undefined ? { updatedAt: patch.updatedAt } : {}),
    };
    this.announceSessionInfo();
  }

  private announceSessionInfo(): void {
    if (!this.runtimeSettled || !this.sessionCommitted || this.closingRequested || this.wireClosed || this.failure || !this.sessionInfoSnapshot) return;
    try {
      this.onSessionInfo?.({ ...this.sessionInfoSnapshot });
    } catch { /* cosmetic metadata must not break execution */ }
  }

  private observeUsageUpdate(update: Json): void {
    const normalized = normalizeAtomcodeAcpUsageUpdate(update);
    if (!normalized) return;
    this.latestUsageSnapshot = normalized;
    this.announceUsageUpdate();
  }

  private announceUsageUpdate(): void {
    if (!this.runtimeSettled || !this.sessionCommitted || this.closingRequested || this.wireClosed || this.failure || !this.latestUsageSnapshot) return;
    try {
      this.onUsageUpdate?.({ ...this.latestUsageSnapshot });
    } catch { /* cosmetic metadata must not break execution */ }
  }

  private handleSessionMetadataUpdate(update: Json): void {
    if (update.sessionUpdate === 'config_option_update') {
      this.observeConfigState(update);
    } else if (update.sessionUpdate === 'session_info_update') {
      this.observeSessionInfo(update);
    } else if (update.sessionUpdate === 'usage_update') {
      this.observeUsageUpdate(update);
    }
  }

  /** Last server-acknowledged runtime snapshot for a forced replay to a
   *  replacement worker that reattached to this surviving runner. */
  snapshotRuntimeState(): { runtime: AtomcodeAcpRuntime; reasoningEffort: CodexReasoningEffort | null | undefined } {
    return { runtime: { ...this.runtime }, reasoningEffort: this.latestReasoningEffort };
  }

  private commitSessionMetadata(result: Json): void {
    this.sessionCommitted = true;
    this.drainEarlyUpdates();
    this.observeConfigState(result);
  }

  private drainEarlyUpdates(): void {
    for (const params of this.earlyUpdates.splice(0)) {
      if (params.sessionId === this.sessionId && isObject(params.update)) {
        this.handleSessionMetadataUpdate(params.update);
      }
    }
  }

  private handleMessage(message: unknown): void {
    if (!isObject(message) || message.jsonrpc !== '2.0') {
      throw new Error('atomcode_acp_protocol_invalid');
    }
    if (typeof message.method === 'string') {
      if (Object.hasOwn(message, 'id')) {
        // Server-initiated requests (permissions/forms) are only valid during an active
        // turn; unsolicited requests while idle fail closed and tear down the connection.
        const turn = this.activeTurn;
        if (!turn || turn.closed) {
          throw new Error('atomcode_acp_question_session_mismatch');
        }
        if ((typeof message.id !== 'string' && typeof message.id !== 'number') || turn.incoming.has(message.id)) {
          throw new Error('atomcode_acp_request_invalid');
        }
        const id = message.id;
        const params = message.params;
        if (!this.sessionId || !isObject(params) || params.sessionId !== this.sessionId) {
          throw new Error('atomcode_acp_question_session_mismatch');
        }
        if (message.method !== 'elicitation/create' && message.method !== 'session/request_permission') {
          this.write({ id, error: { code: -32601, message: 'Client method not supported' } });
          return;
        }
        if (turn.incoming.size >= 8) throw new Error('atomcode_acp_too_many_questions');
        const method = message.method;
        turn.incoming.set(id, method);
        if (turn.incoming.size === 1) {
          turn.interactionPending = true;
          turn.onInteractionPending?.(true);
        }
        void Promise.resolve()
          .then(() => turn.onUserInput(method, params, turn.inputSignal))
          .then(result => {
            if (turn.closed || turn.inputSignal.aborted || this.failure || this.wireClosed || this.activeTurn !== turn) return;
            this.write({ id, result });
          }, error => {
            if (turn.closed || turn.aborted) return;
            this.fail(error instanceof Error ? error : new Error('atomcode_acp_user_input_failed'));
          })
          .finally(() => {
            if (turn.closed) return;
            turn.incoming.delete(id);
            if (!turn.incoming.size && turn.interactionPending) {
              turn.interactionPending = false;
              turn.onInteractionPending?.(false);
            }
          })
          .catch(error => {
            if (!turn.closed && !turn.aborted) {
              this.fail(error instanceof Error ? error : new Error('atomcode_acp_user_input_failed'));
            }
          });
        return;
      }
      if (message.method !== 'session/update') return;
      const params = message.params;
      if (!this.sessionCommitted) {
        // Buffer early metadata frames before session/new|resume|load commits so
        // coalesced pre-response updates apply in wire order on success and are
        // discarded cleanly if resume/load fails.
        if (isObject(params) && isObject(params.update) && isSessionMetadataUpdate(params.update.sessionUpdate)) {
          if (this.earlyUpdates.length >= MAX_EARLY_UPDATES) this.earlyUpdates.shift();
          this.earlyUpdates.push(params);
        }
        return;
      }
      const turn = this.activeTurn;
      if (!isObject(params) || params.sessionId !== this.sessionId || !isObject(params.update)) {
        // Ignore pre-prompt replay or trailing updates while idle; reject session mismatches mid-turn.
        if (!turn) return;
        throw new Error('atomcode_acp_update_session_mismatch');
      }
      const update = params.update;
      this.handleSessionMetadataUpdate(update);
      if (!turn || turn.closed) return;
      if (update.sessionUpdate === 'agent_message_chunk') {
        if (!isObject(update.content) || typeof update.content.type !== 'string' || !update.content.type.trim()) {
          throw new Error('atomcode_acp_message_invalid');
        }
        if (update.content.type === 'text') {
          if (typeof update.content.text !== 'string') {
            throw new Error('atomcode_acp_message_invalid');
          }
          const id = typeof update.messageId === 'string' ? update.messageId : undefined;
          // AtomCode advances messageId after each LLM round/Usage; reset so pre-tool prose stays out of the final reply.
          if ((id && id !== turn.messageId) || (!id && turn.nextMessage)) {
            turn.content = '';
            turn.contentBytes = 0;
          }
          turn.messageId = id;
          turn.nextMessage = false;
          turn.contentBytes += Buffer.byteLength(update.content.text);
          if (turn.contentBytes > ATOMCODE_FINAL_MAX_BYTES) throw new Error('atomcode_acp_content_limit');
          turn.content += update.content.text;
        }
      } else if (update.sessionUpdate === 'tool_call') {
        turn.nextMessage = true;
      }
      turn.onUpdate?.(update);
      return;
    }
    if (typeof message.id !== 'number' || !this.pending.has(message.id)) {
      throw new Error('atomcode_acp_response_unknown');
    }
    const entry = this.pending.get(message.id)!;
    this.pending.delete(message.id);
    clearTimeout(entry.timer);
    if (isObject(message.error)) {
      const detail = typeof message.error.data === 'string' && message.error.data
        ? `${message.error.message ?? 'request failed'}: ${message.error.data}`
        : typeof message.error.message === 'string'
          ? message.error.message
          : 'request failed';
      entry.reject(new AtomcodeAcpRpcError(
        detail,
        typeof message.error.code === 'number' ? message.error.code : undefined,
        message.error.data,
      ));
    } else if (isObject(message.result)) {
      entry.onResult?.(message.result);
      entry.resolve(message.result);
    } else {
      entry.reject(new Error('atomcode_acp_result_invalid'));
    }
  }
}

/** Session-scoped persistent ACP manager. Keeps one `atomcode acp` process warm
 *  across consecutive turns (avoiding per-turn cold spawn/resume/MCP setup and
 *  preserving in-session permission grants and background `/compact`), while
 *  releasing the process and its `.lease` lock after an idle window so local
 *  `atomcode resume` stays unblocked. */
export class AtomcodeAcpSession {
  private readonly idleTimeoutMs: number;
  private readonly mcpServers: AtomcodeAcpMcpServer[];
  private readonly additionalDirectories?: string[];
  private readonly lifecycle = new AbortController();
  private readonly closingConnections = new Set<AtomcodeAcpConnection>();
  private nativeSessionId?: string;
  private desiredModel?: string;
  private desiredEffort?: string;
  private pendingConfig?: { model?: string; effort?: string };
  private configUpdateChain: Promise<void> = Promise.resolve();
  private connection?: AtomcodeAcpConnection;
  private openingPromise?: Promise<void>;
  private teardownPromise?: Promise<void>;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private busy = false;
  private disposed = false;
  // Track last-announced runtime across persistent reconnects so a resumed
  // connection that drops model or effort clears stale values downstream.
  private announcedRuntime?: AtomcodeAcpRuntime;
  private announcedReasoningEffort: CodexReasoningEffort | null | undefined;
  private hasAnnouncedReasoningEffort = false;
  private lastStderr = '';

  constructor(private readonly opts: AtomcodeAcpSessionOptions) {
    this.nativeSessionId = opts.nativeSessionId;
    this.mcpServers = normalizeAtomcodeAcpMcpServers(opts.mcpServers);
    this.additionalDirectories = normalizeAtomcodeAdditionalDirectories(opts.additionalDirectories);
    this.desiredModel = opts.model?.trim() || undefined;
    this.desiredEffort = opts.effort?.trim() || undefined;
    const rawIdle = opts.idleTimeoutMs ?? DEFAULT_ATOMCODE_IDLE_RELEASE_MS;
    if (!Number.isSafeInteger(rawIdle) || rawIdle < 0 || rawIdle > 2_147_483_647) {
      throw new Error('invalid_atomcode_idle_timeout');
    }
    this.idleTimeoutMs = rawIdle;
  }

  /** Return the bounded 16 KiB tail of stderr from the active or most recently closed ACP child. */
  getStderrDiagnostics(): string {
    return this.connection ? this.connection.getStderrDiagnostics() : this.lastStderr;
  }

  /** Hot-switch model and/or reasoning effort without restarting the runner.
   *  - Warm idle connection: applies immediately via ACP `session/set_config_option`,
   *    commits `desiredModel`/`desiredEffort` so future idle-release resumes retain
   *    the choice, and rolls back `model` if a paired `effort` fails.
   *  - Busy turn: never interferes with the active `session/prompt`; effort-only
   *    updates queue into `pendingConfig` + `desiredEffort` for the next turn, while
   *    model switches report `unavailable`.
   *  - Cold idle (no live ACP child yet or after idle `.lease` release): validates
   *    against `ATOMCODE_REASONING_EFFORTS` / `config.toml` and stores the desired
   *    values so the next `open()` applies them cleanly without restarting. */
  async updateRuntimeConfig(patch: { model?: string; effort?: string }): Promise<AtomcodeLiveConfigResult> {
    let result: AtomcodeLiveConfigResult = { status: 'error' };
    const run = async () => {
      result = await this.performRuntimeConfigUpdate(patch);
    };
    const next = this.configUpdateChain.then(run, run);
    this.configUpdateChain = next.catch(() => {});
    await next;
    return result;
  }

  private async performRuntimeConfigUpdate(
    patch: { model?: string; effort?: string },
  ): Promise<AtomcodeLiveConfigResult> {
    if (this.disposed) return { status: 'unavailable' };
    const hasModel = typeof patch.model === 'string' && patch.model.trim().length > 0;
    const hasEffort = typeof patch.effort === 'string' && patch.effort.trim().length > 0;
    if (!hasModel && !hasEffort) return { status: 'invalid' };
    const nextModel = hasModel ? patch.model!.trim() : undefined;
    const nextEffort = hasEffort ? patch.effort!.trim().toLowerCase() : undefined;

    const conn = this.connection;
    const warmIdle = !this.busy && !this.openingPromise && !this.teardownPromise && !!conn && conn.isReusable();

    if (warmIdle && conn) {
      this.clearIdleTimer();
      try {
        const prevModel = conn.currentConfigValue('model');
        if (nextModel) {
          const modelRes = await conn.setConfigOption('model', nextModel);
          if (!modelRes.ok) {
            return {
              status: modelRes.reason,
              ...(modelRes.choices?.length ? { choices: modelRes.choices } : {}),
            };
          }
        }
        if (nextEffort) {
          const effortRes = await conn.setConfigOption('reasoning_effort', nextEffort);
          if (!effortRes.ok) {
            if (nextModel && prevModel !== nextModel) {
              const rolledBack = !!prevModel && conn.isReusable()
                && (await conn.setConfigOption('model', prevModel)).ok;
              if (!rolledBack) {
                await this.detachAndClose(conn, false);
              }
            }
            return {
              status: effortRes.reason,
              ...(effortRes.choices?.length ? { choices: effortRes.choices } : {}),
            };
          }
        }
        if (nextModel) {
          this.desiredModel = nextModel;
          if (this.pendingConfig) delete this.pendingConfig.model;
        }
        if (nextEffort) {
          this.desiredEffort = nextEffort;
          if (this.pendingConfig) delete this.pendingConfig.effort;
        }
        if (this.pendingConfig && !this.pendingConfig.model && !this.pendingConfig.effort) {
          this.pendingConfig = undefined;
        }
        return nextModel
          ? { status: 'applied' }
          : { status: 'future_only', reason: 'cli_next_turn' };
      } finally {
        if (!this.busy && !this.disposed && this.connection === conn && conn.isReusable()) {
          this.armIdleTimer();
        }
      }
    }

    // Busy turn: never switch models mid-turn; effort-only changes apply cleanly before the next turn.
    if (this.busy) {
      if (nextModel) return { status: 'unavailable' };
      const choices = conn?.advertisedChoices('reasoning_effort');
      const allowed: readonly string[] = choices && choices.length > 0 ? choices : ATOMCODE_REASONING_EFFORTS;
      if (!nextEffort || !allowed.includes(nextEffort)) {
        return { status: 'invalid', choices: [...allowed] };
      }
      this.desiredEffort = nextEffort;
      this.pendingConfig = { ...this.pendingConfig, effort: nextEffort };
      return { status: 'future_only', reason: 'cli_next_turn' };
    }

    // Cold idle (no live ACP child yet, or idle .lease already released, or transitioning).
    if (nextEffort && !ATOMCODE_REASONING_EFFORTS.includes(nextEffort as CodexReasoningEffort)) {
      return { status: 'invalid', choices: [...ATOMCODE_REASONING_EFFORTS] };
    }
    if (nextModel) {
      const configuredModels = await detectAtomcodeModels({ env: this.opts.env });
      if (!configuredModels) return { status: 'unavailable' };
      if (!configuredModels.includes(nextModel)) {
        return { status: 'invalid', choices: [...configuredModels] };
      }
    }
    if (this.disposed) return { status: 'unavailable' };
    if (nextModel) {
      this.desiredModel = nextModel;
      if (this.connection) this.pendingConfig = { ...this.pendingConfig, model: nextModel };
    }
    if (nextEffort) {
      this.desiredEffort = nextEffort;
      if (this.connection) this.pendingConfig = { ...this.pendingConfig, effort: nextEffort };
    }
    return { status: 'future_only', reason: 'cli_next_turn' };
  }

  /** Run one turn on the warm connection, or open/resume a new one after any
   *  in-flight teardown finishes releasing its `.lease`. On success, arms the
   *  idle release timer (or closes immediately when `idleTimeoutMs === 0`); on
   *  any failure, force-tears down the connection while keeping `sessionId`. */
  async runTurn(turn: AtomcodeAcpTurnOptions, signal: AbortSignal): Promise<AtomcodeAcpResult> {
    if (this.disposed) throw new Error('atomcode_acp_closed');
    if (this.busy) throw new Error('atomcode_acp_busy');
    signal.throwIfAborted();
    this.busy = true;
    this.clearIdleTimer();

    const turnSignal = AbortSignal.any([signal, this.lifecycle.signal]);
    let conn: AtomcodeAcpConnection | undefined;
    let armIdle = false;
    try {
      // Wait for any in-flight live config RPC so set_config_option never races with session/prompt.
      await awaitWithAbort(this.configUpdateChain, turnSignal);
      // Wait for any in-flight teardown (such as an idle lease release) so the
      // retiring child drops its OS .lease lock before session/resume starts.
      if (this.teardownPromise) {
        await awaitWithAbort(this.teardownPromise, turnSignal);
      }
      turnSignal.throwIfAborted();
      if (this.disposed) throw new Error('atomcode_acp_closed');

      let existing = this.connection;
      if (existing && existing.isReusable()) {
        // Track `existing` in `conn` immediately so any abort or thrown error
        // while draining `pendingConfig` hits `catch` and detaches/closes it
        // cleanly instead of leaking an untimed connection or OS `.lease`.
        conn = existing;
        // Apply any effort/model update queued while the previous turn was busy
        // before dispatching the next prompt on this warm connection.
        const queued = this.pendingConfig;
        let warmReady = true;
        if (queued) {
          this.pendingConfig = undefined;
          if (queued.model) {
            const applied = await awaitWithAbort(existing.setConfigOption('model', queued.model), turnSignal);
            turnSignal.throwIfAborted();
            if (!applied.ok) {
              if (applied.reason === 'unavailable') {
                await awaitWithAbort(this.detachAndClose(existing, false), turnSignal);
                conn = undefined;
                existing = undefined;
                warmReady = false;
              } else {
                this.desiredModel = existing.currentConfigValue('model');
                throw new Error(`atomcode ACP 不支持配置 model=${queued.model}`);
              }
            }
          }
          if (warmReady && existing && queued.effort) {
            const applied = await awaitWithAbort(existing.setConfigOption('reasoning_effort', queued.effort), turnSignal);
            turnSignal.throwIfAborted();
            if (!applied.ok) {
              if (applied.reason === 'unavailable') {
                await awaitWithAbort(this.detachAndClose(existing, false), turnSignal);
                conn = undefined;
                existing = undefined;
                warmReady = false;
              } else {
                const observed = existing.currentConfigValue('reasoning_effort');
                this.desiredEffort = observed && isCodexReasoningEffort(observed) ? observed : undefined;
                throw new Error(`atomcode ACP 不支持配置 reasoning_effort=${queued.effort}`);
              }
            }
          }
        }
        if (warmReady && existing && existing.isReusable()) {
          conn = existing;
          // A replacement worker on a persistent backend (tmux/zellij/herdr/zmx)
          // can attach to this same surviving runner and its warm ACP connection.
          // That worker's marker dedupe starts empty and the daemon cleared runtime
          // state when it bound the new worker generation, while change-deduped
          // announcements from earlier turns are never re-sent. Re-emit the last
          // settled snapshot at the start of this warm turn so the replacement
          // worker recovers the card; the originating worker's publish dedupe
          // suppresses unchanged frames on the ordinary path.
          this.replayWarmRuntime(conn);
        } else {
          conn = undefined;
        }
      }
      if (!conn) {
        if (existing) {
          await awaitWithAbort(this.detachAndClose(existing, false), turnSignal);
        }
        turnSignal.throwIfAborted();
        if (this.disposed) throw new Error('atomcode_acp_closed');

        // Track in-flight open() so close() aborts and awaits it; re-check disposed
        // afterwards so a session closed mid-handshake never dispatches session/prompt.
        let opened: AtomcodeAcpConnection | undefined;
        let finishOpen!: () => void;
        const opening = new Promise<void>(resolve => { finishOpen = resolve; });
        this.openingPromise = opening;
        try {
          const openModel = this.desiredModel;
          const openEffort = this.desiredEffort;
          this.pendingConfig = undefined;
          opened = await AtomcodeAcpConnection.open({
            executable: this.opts.executable,
            cwd: this.opts.cwd,
            env: this.opts.env,
            nativeSessionId: this.nativeSessionId,
            ...(this.additionalDirectories?.length ? { additionalDirectories: this.additionalDirectories } : {}),
            ...(this.mcpServers.length ? { mcpServers: this.mcpServers } : {}),
            model: openModel,
            effort: openEffort,
            permission: this.opts.permission,
            onSession: sessionId => {
              this.nativeSessionId = sessionId;
              this.opts.onSession?.(sessionId);
            },
            onRuntimeState: (runtime, effort, force) => {
              if (this.disposed || (opened && this.connection !== opened)) return;
              this.publishRuntimeState(runtime, effort, force === true);
            },
            onSessionInfo: info => {
              if (this.disposed || (opened && this.connection !== opened)) return;
              try { this.opts.onSessionInfo?.({ ...info }); } catch { /* cosmetic metadata must not break execution */ }
            },
            onUsageUpdate: usage => {
              if (this.disposed || (opened && this.connection !== opened)) return;
              try { this.opts.onUsageUpdate?.({ ...usage }); } catch { /* cosmetic metadata must not break execution */ }
            },
            onWarning: this.opts.onWarning,
            onStderr: this.opts.onStderr,
            onClosedStderr: tail => { this.lastStderr = tail; },
            onStdinWrite: this.opts.onStdinWrite,
            onDisconnected: () => {
              if (opened && this.connection === opened) {
                // Track background exit cleanup so the next turn awaits lease release.
                void this.detachAndClose(opened, false);
              }
            },
          }, turnSignal);
          if (this.disposed) {
            await this.detachAndClose(opened, false);
            throw new Error('atomcode_acp_closed');
          }
          conn = opened;
          this.connection = opened;
        } finally {
          if (this.openingPromise === opening) this.openingPromise = undefined;
          finishOpen();
        }
      }

      const result = await conn.prompt(turn, turnSignal);
      if (this.idleTimeoutMs === 0 || this.disposed) {
        const closingConn = conn;
        const escalate = () => { void closingConn.close(false); };
        turnSignal.addEventListener('abort', escalate, { once: true });
        try {
          await this.detachAndClose(closingConn, !turnSignal.aborted);
        } finally {
          turnSignal.removeEventListener('abort', escalate);
        }
      } else {
        armIdle = true;
      }
      return result;
    } catch (error) {
      if (conn) {
        if (conn.isReusable() && !this.disposed) {
          // Cooperative cancel settled cleanly on AbortSignal: keep the warm connection alive.
          if (this.idleTimeoutMs === 0) {
            await this.detachAndClose(conn, true);
          } else {
            armIdle = true;
          }
        } else {
          await this.detachAndClose(conn, false);
        }
      }
      throw error;
    } finally {
      // Clear busy before arming the idle timer so armIdleTimer() observes the idle state.
      this.busy = false;
      if (armIdle || (!this.disposed && this.connection?.isReusable())) this.armIdleTimer();
    }
  }

  /** Permanently dispose this session: aborts any in-flight `open()` or active
   *  turn, escalates in-flight idle closes when `graceful` is false, and awaits
   *  full process exit so the native `.lease` is released before resolving. */
  async close(graceful = true): Promise<void> {
    this.disposed = true;
    this.clearIdleTimer();
    this.lifecycle.abort(new Error('atomcode_acp_closed'));
    if (this.openingPromise) {
      await this.openingPromise.catch(() => {});
    }
    const conn = this.connection;
    if (conn) {
      await this.detachAndClose(conn, graceful);
    }
    if (!graceful) {
      for (const closing of this.closingConnections) {
        void closing.close(false);
      }
    }
    if (this.teardownPromise) {
      await this.teardownPromise.catch(() => {});
    }
  }

  /** Re-emit the last acknowledged runtime/effort through the observers without
   *  the change dedupe in {@link publishRuntimeState}. The runner turns these
   *  into markers; the worker-side publish dedupe (and the daemon generation
   *  binding) decide whether the IPC reaches the card. */
  private replayWarmRuntime(conn: AtomcodeAcpConnection): void {
    const snapshot = conn.snapshotRuntimeState();
    try { this.opts.onRuntime?.({ ...snapshot.runtime }); } catch { /* cosmetic metadata must not break execution */ }
    if (snapshot.reasoningEffort !== undefined) {
      try { this.opts.onReasoningEffort?.(snapshot.reasoningEffort); } catch { /* cosmetic metadata must not break execution */ }
    }
  }

  private publishRuntimeState(
    runtime: AtomcodeAcpRuntime,
    effort: CodexReasoningEffort | null | undefined,
    force = false,
  ): void {
    const hasRuntimeFields = runtime.model !== undefined || runtime.reasoningEffort !== undefined;
    if ((hasRuntimeFields || this.announcedRuntime !== undefined)
      && (force
        || this.announcedRuntime?.model !== runtime.model
        || this.announcedRuntime?.reasoningEffort !== runtime.reasoningEffort)) {
      this.announcedRuntime = { ...runtime };
      try { this.opts.onRuntime?.({ ...runtime }); } catch { /* cosmetic metadata must not break execution */ }
    }
    const effectiveEffort = effort !== undefined ? effort : (this.hasAnnouncedReasoningEffort ? null : undefined);
    if (effectiveEffort !== undefined
      && (force
        || !this.hasAnnouncedReasoningEffort
        || this.announcedReasoningEffort !== effectiveEffort)) {
      this.hasAnnouncedReasoningEffort = true;
      this.announcedReasoningEffort = effectiveEffort;
      try { this.opts.onReasoningEffort?.(effectiveEffort); } catch { /* cosmetic metadata must not break execution */ }
    }
  }

  private detachAndClose(conn: AtomcodeAcpConnection, graceful: boolean): Promise<void> {
    this.lastStderr = conn.getStderrDiagnostics();
    if (this.connection === conn) {
      this.connection = undefined;
    }
    this.clearIdleTimer();
    // Retain closing references so close(false) can escalate an in-flight idle
    // session/close immediately; chain teardowns so the next turn awaits full OS .lease release.
    this.closingConnections.add(conn);
    const p = conn.close(graceful)
      .catch(() => {})
      .finally(() => {
        const tail = conn.getStderrDiagnostics();
        if (tail) this.lastStderr = tail;
        this.closingConnections.delete(conn);
      });
    const prev = this.teardownPromise;
    const chained = prev ? prev.catch(() => {}).then(() => p) : p;
    this.teardownPromise = chained;
    void chained.finally(() => {
      if (this.teardownPromise === chained) this.teardownPromise = undefined;
    });
    return chained;
  }

  /** Schedule graceful release of an idle ACP child so its `.lease` does not
   *  block standalone `atomcode resume`. Unref'd so the timer itself cannot
   *  pin process exit if no child or stdin stream remains alive. */
  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.disposed || this.busy || !this.connection || this.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.busy || !this.connection) return;
      void this.detachAndClose(this.connection, true);
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (!this.idleTimer) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }
}
