import { spawnOwnedModelProcess } from './constrained-invocation/native-process.js';
import { applySessionOwnerEnv } from '../utils/child-env.js';
import { isQoderReasoningEffort, type QoderReasoningEffort } from './qoder-model-catalog.js';
import { ensureQoderGatewayForAcpSession } from '../core/plugins/mcp/gateway-installer.js';

type Json = Record<string, any>;

const MAX_EARLY_UPDATES = 32;
const MAX_IN_FLIGHT_PROMPTS = 16;
const MAX_RUNTIME_MODEL_CHARS = 256;
const MAX_AVAILABLE_COMMANDS = 256;
// Command `name` is the ACP identifier (schema: required string, no maxLength).
// It is preserved verbatim; this is a hard rejection bound for pathological
// payloads, never a truncation length (truncating would rewrite the identifier).
const MAX_COMMAND_NAME_CHARS = 256;
const MAX_COMMAND_DESCRIPTION_CHARS = 512;
const MAX_COMMAND_INPUT_HINT_CHARS = 256;
const MAX_SESSION_TITLE_CHARS = 512;
const MAX_SESSION_UPDATED_AT_CHARS = 128;
const MAX_COST_CURRENCY_CHARS = 16;
const MAX_STDERR_DIAGNOSTICS_BYTES = 16_384;
const MAX_STDERR_ERROR_SNIPPET_CHARS = 512;

export const QODER_FINAL_MAX_BYTES = 8_000_000;
// Per-line NDJSON cap measured on the WIRE bytes of one JSON-RPC message.
// Worst-case JSON string escaping expands a single control byte to 6 bytes (`\u0000`),
// so derive the wire frame limit from the decoded content cap plus envelope slack.
const MAX_JSON_STRING_ESCAPE_RATIO = 6;
export const QODER_MAX_FRAME_BYTES = QODER_FINAL_MAX_BYTES * MAX_JSON_STRING_ESCAPE_RATIO + 4096;

export const DEFAULT_QODER_IDLE_RELEASE_MS = 120_000;
const REQUEST_TIMEOUT_MS = 30_000;
const CLOSE_REQUEST_TIMEOUT_MS = 6_000;
const CANCEL_GRACE_TIMEOUT_MS = 5_000;
const GRACEFUL_EXIT_TIMEOUT_MS = 1_500;
const EXIT_STDIO_DRAIN_MS = 50;
const EXIT_STDIO_DRAIN_MAX_MS = 500;
const PROCESS_GROUP_REAP_TIMEOUT_MS = 500;

export type QoderAcpModeId = 'default' | 'acceptEdits' | 'auto' | 'dontAsk' | 'yolo';

export type QoderStopReason =
  | 'end_turn'
  | 'max_tokens'
  | 'max_turn_requests'
  | 'refusal'
  | 'cancelled'
  | (string & {});

export type QoderUserInputMethod = 'elicitation/create' | 'session/request_permission';

export type QoderUserInputHandler = (
  method: QoderUserInputMethod,
  params: Json,
  signal: AbortSignal,
) => Promise<unknown>;

export interface QoderAcpEnvVar {
  name: string;
  value: string;
}

export interface QoderAcpHttpHeader {
  name: string;
  value: string;
}

export interface QoderAcpStdioMcpServer {
  name: string;
  command: string;
  args: string[];
  env: QoderAcpEnvVar[];
}

export interface QoderAcpHttpMcpServer {
  name: string;
  type: 'http' | 'sse';
  url: string;
  headers: QoderAcpHttpHeader[];
}

export type QoderAcpMcpServer = QoderAcpStdioMcpServer | QoderAcpHttpMcpServer;

export interface QoderMcpServerConfig {
  name?: string;
  type?: 'stdio' | 'http' | 'sse' | 'streamable-http' | 'streamableHttp' | 'streamable_http';
  command?: string;
  args?: readonly string[];
  env?: Record<string, string | undefined> | readonly QoderAcpEnvVar[];
  url?: string;
  headers?: Record<string, string | undefined> | readonly QoderAcpHttpHeader[];
}

export type QoderMcpServersInput =
  | readonly QoderMcpServerConfig[]
  | Record<string, QoderMcpServerConfig>
  | undefined;

export interface QoderTextPromptBlock {
  type: 'text';
  text: string;
  annotations?: Record<string, unknown>;
}

export interface QoderImagePromptBlock {
  type: 'image';
  mimeType: string;
  data: string;
  uri?: string;
  annotations?: Record<string, unknown>;
}

export interface QoderResourceLinkPromptBlock {
  type: 'resource_link';
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  size?: number;
  annotations?: Record<string, unknown>;
}

export interface QoderEmbeddedResourceBlock {
  type: 'resource';
  resource:
    | { uri: string; text: string; mimeType?: string }
    | { uri: string; blob: string; mimeType?: string };
  annotations?: Record<string, unknown>;
}

export type QoderPromptBlock =
  | QoderTextPromptBlock
  | QoderImagePromptBlock
  | QoderResourceLinkPromptBlock
  | QoderEmbeddedResourceBlock;

export interface QoderAcpModeOption {
  id: string;
  name?: string;
  description?: string;
}

export interface QoderAcpModelOption {
  modelId: string;
  name?: string;
  description?: string;
}

export interface QoderAcpConfigSelectValue {
  value: string;
  name?: string;
  description?: string;
}

export interface QoderAcpConfigOption {
  id: string;
  name?: string;
  description?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: QoderAcpConfigSelectValue[];
}

export interface QoderAcpObservedState {
  sessionId?: string;
  currentModelId?: string;
  currentModeId?: string;
  currentReasoningEffort?: string;
  availableModels: QoderAcpModelOption[];
  availableModes: QoderAcpModeOption[];
  availableReasoningEfforts: QoderAcpConfigSelectValue[];
  configOptions: QoderAcpConfigOption[];
}

export interface QoderAcpRuntime {
  model?: string;
  reasoningEffort?: QoderReasoningEffort;
}

export interface QoderAcpSessionSummary {
  sessionId: string;
  cwd?: string;
  title?: string;
  updatedAt?: string;
  [key: string]: unknown;
}

export interface QoderAcpSessionListResult {
  sessions: QoderAcpSessionSummary[];
  nextCursor?: string;
}

export interface QoderAcpForkResult {
  sessionId: string;
  modes?: Json;
  models?: Json;
  configOptions?: QoderAcpConfigOption[];
  state: QoderAcpObservedState;
}

export interface QoderAcpTurnOptions {
  /** Plain text prompt shorthand (converted to a single `text` block). */
  content?: string;
  /** Multimodal ACP prompt blocks (`text`, `image`, `resource_link`, `resource`). */
  prompt?: readonly QoderPromptBlock[];
  /** Optional client-assigned messageId forwarded to `session/prompt`. */
  messageId?: string;
  /** Invoked synchronously when this turn becomes the active head of the
   *  in-flight prompt pipeline (immediately if the queue was empty, or at the
   *  exact response boundary when the preceding head turn settles). */
  onActivated?: () => void;
  onUpdate?: (update: Json) => void;
  onUserInput?: QoderUserInputHandler;
  onInteractionPending?: (waiting: boolean) => void;
}

export interface QoderAcpAvailableCommand {
  name: string;
  description?: string;
  inputHint?: string;
}

export interface QoderAcpSessionInfo {
  /** Session title. `null` means the agent explicitly cleared it (ACP v1). */
  title?: string | null;
  /** ISO 8601 last-activity timestamp. `null` means explicitly cleared (ACP v1). */
  updatedAt?: string | null;
}

export interface QoderAcpUsageUpdate {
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

export interface QoderAcpTurnResult {
  sessionId: string;
  content: string;
  stopReason: QoderStopReason;
  usage?: Json;
  latestUsage?: QoderAcpUsageUpdate;
  sessionInfo?: QoderAcpSessionInfo;
}

export interface QoderAcpSessionOptions {
  /** Path or name of the qodercli binary (defaults to `'qodercli'`). */
  executable?: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Additional CLI flags forwarded after `--acp` (e.g. `--append-system-prompt`, `--plugin-dir`, `--add-dir`). */
  extraCliArgs?: readonly string[];
  /** Existing session ID to resume or load instead of creating a new session. */
  nativeSessionId?: string;
  /** When resuming `nativeSessionId`, use `session/load` (with history replay) instead of `session/resume`. */
  loadHistory?: boolean;
  /** MCP servers normalized into Qoder's ACP wire schema. */
  mcpServers?: QoderMcpServersInput;
  /** Additional workspace directories passed to `session/new`, `session/resume`, `session/load`, and `session/fork`. */
  additionalDirectories?: readonly string[];
  /** Initial permission mode to apply via `session/set_mode`. */
  modeId?: QoderAcpModeId | string;
  /** Initial model ID to apply via `session/set_model`. */
  model?: string;
  /** Initial reasoning effort to apply via `session/set_config_option`. */
  effort?: string;
  /** True only for inherited preferences that may be omitted on an incompatible
   * model. Explicit pin effort must produce an observable rejection. */
  effortOptional?: boolean;
  /** When true together with `nativeSessionId`, open the initial ACP connection via
   *  `session/fork` instead of `session/resume`, minting an independent forked session
   *  ID without mutating the source session. Cleared after the initial fork succeeds
   *  so subsequent transparent reconnects resume the forked session. */
  forkSession?: boolean;
  /** Release an idle ACP child after this many ms.
   *  Defaults to `BOTMUX_QODER_IDLE_RELEASE_MS` or `120_000`; `0` closes after every turn. */
  idleTimeoutMs?: number;
  requestTimeoutMs?: number;
  cancelGraceTimeoutMs?: number;
  maxFrameBytes?: number;
  onSession?: (sessionId: string) => void;
  onStateChange?: (state: QoderAcpObservedState) => void;
  onRuntime?: (runtime: QoderAcpRuntime) => void;
  onReasoningEffort?: (effort: QoderReasoningEffort | null) => void;
  onAvailableCommands?: (commands: QoderAcpAvailableCommand[]) => void;
  onSessionInfo?: (info: QoderAcpSessionInfo) => void;
  onUsageUpdate?: (usage: QoderAcpUsageUpdate) => void;
  onReplayUpdate?: (update: Json) => void;
  onStderr?: (chunk: string) => void;
  /** Optional low-level observer invoked for each raw chunk written to the ACP
   *  subprocess's `stdin.write()`. Intended for diagnostics/tests asserting exact
   *  write boundaries; zero overhead when omitted. */
  onStdinWrite?: (chunk: string) => void;
  /** Non-fatal gateway config reconcile warning (e.g. refused symlink path). */
  onWarning?: (warning: string) => void;
}

export class QoderAcpRpcError extends Error {
  constructor(
    detail: string,
    readonly code?: number,
    readonly data?: unknown,
    readonly method?: string,
  ) {
    super(`qoder ACP: ${detail}`);
    this.name = 'QoderAcpRpcError';
  }
}

const isObject = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value);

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

function cloneAvailableCommands(commands: readonly QoderAcpAvailableCommand[]): QoderAcpAvailableCommand[] {
  return commands.map(cmd => ({ ...cmd }));
}

/** Validate an ACP `AvailableCommand.name` identifier. The schema defines it as
 *  a required plain string with no length rule, so it must not be truncated or
 *  control-stripped (that would rewrite the identifier and make distinct
 *  commands collide after dedup). Blank, control-character-bearing, or
 *  over-long names cause the whole entry to be rejected. */
function isValidCommandName(raw: unknown): raw is string {
  return typeof raw === 'string'
    && raw.length > 0
    && raw.length <= MAX_COMMAND_NAME_CHARS
    && raw.trim().length > 0
    && !/[\x00-\x1f\x7f-\x9f]/.test(raw);
}

function isSessionMetadataUpdate(sessionUpdate: unknown): boolean {
  return sessionUpdate === 'config_option_update'
    || sessionUpdate === 'current_mode_update'
    || sessionUpdate === 'available_commands_update'
    || sessionUpdate === 'session_info_update'
    || sessionUpdate === 'usage_update';
}

/** Normalize an ACP `available_commands_update` array into bounded, deduplicated entries.
 *  Returns `undefined` if `raw` is not an array (so malformed payloads never wipe state). */
export function normalizeQoderAcpAvailableCommands(raw: unknown): QoderAcpAvailableCommand[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: QoderAcpAvailableCommand[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= MAX_AVAILABLE_COMMANDS) break;
    if (!isObject(item)) continue;
    if (!isValidCommandName(item.name)) continue;
    const name = item.name;
    if (seen.has(name)) continue;
    seen.add(name);
    const description = sanitizeSingleLineText(item.description, MAX_COMMAND_DESCRIPTION_CHARS);
    const rawHint = isObject(item.input) ? item.input.hint : item.inputHint;
    const inputHint = sanitizeSingleLineText(rawHint, MAX_COMMAND_INPUT_HINT_CHARS);
    out.push({
      name,
      ...(description !== undefined ? { description } : {}),
      ...(inputHint !== undefined ? { inputHint } : {}),
    });
  }
  return out;
}

/** Normalize an ACP `session_info_update` payload into a partial patch.
 *  ACP v1 types `title`/`updatedAt` as `string | null` with "Set to null to
 *  clear": an explicit `null` is preserved as a `null` patch field (the merge
 *  deletes the stored value), while an absent or malformed value omits the
 *  field so the merged snapshot keeps the previous value. Returns `undefined`
 *  when no usable field is present. */
export function normalizeQoderAcpSessionInfoUpdate(update: unknown): QoderAcpSessionInfo | undefined {
  if (!isObject(update)) return undefined;
  const patch: QoderAcpSessionInfo = {};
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

/** Normalize an ACP v1 / Qoder `usage_update` payload with strict finite and bounds checks.
 *  Returns `undefined` when no valid usage fields are present. */
export function normalizeQoderAcpUsageUpdate(update: unknown): QoderAcpUsageUpdate | undefined {
  if (!isObject(update)) return undefined;
  const meta = isObject(update._meta) ? update._meta : undefined;
  const quota = isObject(meta?.quota) ? meta.quota : undefined;
  const tokenCount = isObject(quota?.token_count) ? quota.token_count : undefined;
  const nestedUsage = isObject(update.usage) ? update.usage : undefined;

  const out: QoderAcpUsageUpdate = {};

  // ACP v1 UsageUpdate.used/size are required uint64 integers (minimum 0).
  // size=0 is a legal zero window; decimals/negatives/non-numbers violate the
  // schema and invalidate the whole standard pair (extension fields below are
  // parsed independently).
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

/** Parse an idle release timeout value (e.g. from `BOTMUX_QODER_IDLE_RELEASE_MS`):
 *  `undefined` uses `DEFAULT_QODER_IDLE_RELEASE_MS`, `0` disables reuse,
 *  positive integers set the idle release window in ms. */
export function parseQoderIdleTimeout(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_QODER_IDLE_RELEASE_MS;
  if (!/^\d+$/.test(raw)) throw new Error('invalid_qoder_idle_timeout');
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 2_147_483_647) {
    throw new Error('invalid_qoder_idle_timeout');
  }
  return parsed;
}

function normalizeNameValuePairs(
  raw: Record<string, string | undefined> | readonly { name: string; value: string }[] | undefined,
  fieldLabel: string,
  serverName: string,
): Array<{ name: string; value: string }> {
  if (raw === undefined) return [];
  if (Array.isArray(raw)) {
    return raw.map((entry, idx) => {
      if (!isObject(entry) || typeof entry.name !== 'string' || !entry.name.trim() || typeof entry.value !== 'string') {
        throw new Error(`qoder_acp_mcp_invalid_${fieldLabel}: server "${serverName}" entry #${idx + 1} must be { name, value }`);
      }
      return { name: entry.name, value: entry.value };
    });
  }
  if (!isObject(raw)) {
    throw new Error(`qoder_acp_mcp_invalid_${fieldLabel}: server "${serverName}" ${fieldLabel} must be a record or array`);
  }
  const result: Array<{ name: string; value: string }> = [];
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (!name.trim() || typeof value !== 'string') {
      throw new Error(`qoder_acp_mcp_invalid_${fieldLabel}: server "${serverName}" entry "${name}" must have a string value`);
    }
    result.push({ name, value });
  }
  return result;
}

/** Convert standard MCP server records or arrays into Qoder's exact ACP wire schema:
 *  - Stdio: `{ name, command, args, env: [{ name, value }] }`
 *  - HTTP/SSE: `{ name, type: 'http' | 'sse', url, headers: [{ name, value }] }` */
export function normalizeQoderAcpMcpServers(input: QoderMcpServersInput): QoderAcpMcpServer[] {
  if (input === undefined || input === null) return [];
  const entries: Array<{ fallbackName?: string; config: QoderMcpServerConfig }> = Array.isArray(input)
    ? input.map(config => ({ config }))
    : isObject(input)
      ? Object.entries(input).map(([key, config]) => ({ fallbackName: key, config }))
      : (() => { throw new Error('qoder_acp_mcp_invalid_input'); })();

  const seenNames = new Set<string>();
  return entries.map(({ fallbackName, config }, index) => {
    if (!isObject(config)) {
      throw new Error(`qoder_acp_mcp_invalid_server: entry #${index + 1} must be an object`);
    }
    const rawName = typeof config.name === 'string' && config.name.trim()
      ? config.name.trim()
      : typeof fallbackName === 'string' && fallbackName.trim()
        ? fallbackName.trim()
        : '';
    if (!rawName) {
      throw new Error(`qoder_acp_mcp_missing_name: entry #${index + 1} requires a non-empty name`);
    }
    if (seenNames.has(rawName)) {
      throw new Error(`qoder_acp_mcp_duplicate_name: "${rawName}"`);
    }
    seenNames.add(rawName);

    const hasCommand = typeof config.command === 'string' && config.command.trim().length > 0;
    const hasUrl = typeof config.url === 'string' && config.url.trim().length > 0;
    const isStdioType = config.type === 'stdio';
    const isHttpType = config.type === 'http'
      || config.type === 'sse'
      || config.type === 'streamable-http'
      || config.type === 'streamableHttp'
      || config.type === 'streamable_http';

    if ((hasCommand && hasUrl) || (isStdioType && hasUrl)) {
      throw new Error(`qoder_acp_mcp_ambiguous_server: "${rawName}" cannot specify both command/stdio and url`);
    }

    if (isHttpType || (!hasCommand && hasUrl)) {
      if (!hasUrl) {
        throw new Error(`qoder_acp_mcp_missing_url: "${rawName}" requires a non-empty url`);
      }
      const wireType: 'http' | 'sse' = config.type === 'sse' ? 'sse' : 'http';
      const headers = normalizeNameValuePairs(config.headers, 'headers', rawName);
      return {
        name: rawName,
        type: wireType,
        url: config.url!.trim(),
        headers,
      };
    }

    if (config.type !== undefined && config.type !== 'stdio') {
      throw new Error(`qoder_acp_mcp_unsupported_type: "${rawName}" has unsupported type "${String(config.type)}"`);
    }
    if (!hasCommand) {
      throw new Error(`qoder_acp_mcp_missing_command: "${rawName}" requires a non-empty command or url`);
    }
    const args: string[] = [];
    if (config.args !== undefined) {
      if (!Array.isArray(config.args) || config.args.some(arg => typeof arg !== 'string')) {
        throw new Error(`qoder_acp_mcp_invalid_args: "${rawName}" args must be an array of strings`);
      }
      args.push(...config.args);
    }
    const env = normalizeNameValuePairs(config.env, 'env', rawName);
    return {
      name: rawName,
      command: config.command!.trim(),
      args,
      env,
    };
  });
}

/** Split NDJSON lines by byte delimiter (`0x0a`) so multi-byte UTF-8 characters can
 *  span arbitrary chunk boundaries while bounding per-frame memory strictly. */
export function createQoderFrameReader(
  onLine: (line: string) => void | boolean,
  maxFrameBytes: number = QODER_MAX_FRAME_BYTES,
) {
  if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes <= 0) {
    throw new Error('invalid_qoder_max_frame_bytes');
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
        throw new Error('qoder_acp_frame_limit');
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

function normalizePromptBlocks(turn: QoderAcpTurnOptions): QoderPromptBlock[] {
  if (turn.prompt !== undefined) {
    if (!Array.isArray(turn.prompt) || turn.prompt.length === 0) {
      throw new Error('qoder_acp_prompt_empty');
    }
    for (const block of turn.prompt) {
      if (!isObject(block) || typeof block.type !== 'string') {
        throw new Error('qoder_acp_prompt_block_invalid');
      }
      if (block.type === 'text') {
        if (typeof block.text !== 'string') throw new Error('qoder_acp_prompt_block_invalid');
      } else if (block.type === 'image') {
        if (typeof block.mimeType !== 'string' || !block.mimeType.trim() || typeof block.data !== 'string') {
          throw new Error('qoder_acp_prompt_block_invalid');
        }
      } else if (block.type === 'resource_link') {
        if (typeof block.uri !== 'string' || !block.uri.trim() || typeof block.name !== 'string') {
          throw new Error('qoder_acp_prompt_block_invalid');
        }
      } else if (block.type === 'resource') {
        if (!isObject(block.resource) || typeof block.resource.uri !== 'string' || !block.resource.uri.trim()
          || (typeof block.resource.text !== 'string' && typeof block.resource.blob !== 'string')) {
          throw new Error('qoder_acp_prompt_block_invalid');
        }
      } else {
        throw new Error(`qoder_acp_prompt_block_unsupported: ${block.type}`);
      }
    }
    return [...turn.prompt];
  }
  if (typeof turn.content === 'string') {
    return [{ type: 'text', text: turn.content }];
  }
  throw new Error('qoder_acp_prompt_empty');
}

function normalizeSelectValues(rawOptions: unknown): QoderAcpConfigSelectValue[] {
  if (!Array.isArray(rawOptions)) return [];
  const out: QoderAcpConfigSelectValue[] = [];
  for (const item of rawOptions) {
    if (!isObject(item)) continue;
    // ACP supports grouped select options `{ group, name, options: [...] }` as well as flat values.
    if (Array.isArray(item.options)) {
      out.push(...normalizeSelectValues(item.options));
      continue;
    }
    if (typeof item.value !== 'string' || !item.value) continue;
    out.push({
      value: item.value,
      ...(typeof item.name === 'string' ? { name: item.name } : {}),
      ...(typeof item.description === 'string' ? { description: item.description } : {}),
    });
  }
  return out;
}

function normalizeConfigOptions(raw: unknown): QoderAcpConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const out: QoderAcpConfigOption[] = [];
  for (const item of raw) {
    if (!isObject(item) || typeof item.id !== 'string' || !item.id) continue;
    const options = Array.isArray(item.options) ? normalizeSelectValues(item.options) : undefined;
    out.push({
      id: item.id,
      ...(typeof item.name === 'string' ? { name: item.name } : {}),
      ...(typeof item.description === 'string' ? { description: item.description } : {}),
      ...(typeof item.category === 'string' ? { category: item.category } : {}),
      ...(typeof item.type === 'string' ? { type: item.type } : {}),
      ...(typeof item.currentValue === 'string' ? { currentValue: item.currentValue } : {}),
      ...(options ? { options } : {}),
    });
  }
  return out;
}

function findConfigOption(
  options: readonly QoderAcpConfigOption[],
  id: string,
  category: string,
): QoderAcpConfigOption | undefined {
  return options.find(opt => opt.id === id)
    ?? options.find(opt => opt.category === category);
}

function cloneObservedState(state: QoderAcpObservedState): QoderAcpObservedState {
  return {
    ...(state.sessionId !== undefined ? { sessionId: state.sessionId } : {}),
    ...(state.currentModelId !== undefined ? { currentModelId: state.currentModelId } : {}),
    ...(state.currentModeId !== undefined ? { currentModeId: state.currentModeId } : {}),
    ...(state.currentReasoningEffort !== undefined ? { currentReasoningEffort: state.currentReasoningEffort } : {}),
    availableModels: state.availableModels.map(m => ({ ...m })),
    availableModes: state.availableModes.map(m => ({ ...m })),
    availableReasoningEfforts: state.availableReasoningEfforts.map(e => ({ ...e })),
    configOptions: state.configOptions.map(c => ({
      ...c,
      ...(c.options ? { options: c.options.map(o => ({ ...o })) } : {}),
    })),
  };
}

function createEmptyObservedState(sessionId?: string): QoderAcpObservedState {
  return {
    ...(sessionId ? { sessionId } : {}),
    availableModels: [],
    availableModes: [],
    availableReasoningEfforts: [],
    configOptions: [],
  };
}

function applyPayloadToObservedState(target: QoderAcpObservedState, payload: Json): boolean {
  let changed = false;

  if (typeof payload.sessionId === 'string' && payload.sessionId && target.sessionId !== payload.sessionId) {
    target.sessionId = payload.sessionId;
    changed = true;
  }

  if (isObject(payload.modes)) {
    if (typeof payload.modes.currentModeId === 'string' && payload.modes.currentModeId.trim()) {
      const modeId = payload.modes.currentModeId.trim();
      if (target.currentModeId !== modeId) {
        target.currentModeId = modeId;
        changed = true;
      }
    }
    if (Array.isArray(payload.modes.availableModes)) {
      target.availableModes = payload.modes.availableModes
        .filter((m: unknown): m is Json => isObject(m) && typeof m.id === 'string' && m.id.length > 0)
        .map((m: Json): QoderAcpModeOption => ({
          id: m.id,
          ...(typeof m.name === 'string' ? { name: m.name } : {}),
          ...(typeof m.description === 'string' ? { description: m.description } : {}),
        }));
      changed = true;
    }
  }

  if (isObject(payload.models)) {
    if (typeof payload.models.currentModelId === 'string' && payload.models.currentModelId.trim()) {
      const modelId = payload.models.currentModelId.trim();
      if (modelId.length <= MAX_RUNTIME_MODEL_CHARS && target.currentModelId !== modelId) {
        target.currentModelId = modelId;
        changed = true;
      }
    }
    if (Array.isArray(payload.models.availableModels)) {
      target.availableModels = payload.models.availableModels
        .filter((m: unknown): m is Json => isObject(m) && (typeof m.modelId === 'string' || typeof m.id === 'string'))
        .map((m: Json): QoderAcpModelOption => ({
          modelId: typeof m.modelId === 'string' ? m.modelId : m.id,
          ...(typeof m.name === 'string' ? { name: m.name } : {}),
          ...(typeof m.description === 'string' ? { description: m.description } : {}),
        }))
        .filter(m => m.modelId.length > 0);
      changed = true;
    }
  }

  if (payload.sessionUpdate === 'current_mode_update') {
    const modeId = typeof payload.currentModeId === 'string'
      ? payload.currentModeId.trim()
      : typeof payload.modeId === 'string'
        ? payload.modeId.trim()
        : '';
    if (modeId && target.currentModeId !== modeId) {
      target.currentModeId = modeId;
      changed = true;
    }
  }

  if (Array.isArray(payload.configOptions)) {
    const options = normalizeConfigOptions(payload.configOptions);
    target.configOptions = options;
    changed = true;

    const modelOpt = findConfigOption(options, 'model', 'model');
    if (modelOpt) {
      if (typeof modelOpt.currentValue === 'string') {
        const trimmed = modelOpt.currentValue.trim();
        if (trimmed && trimmed.length <= MAX_RUNTIME_MODEL_CHARS) target.currentModelId = trimmed;
        else delete target.currentModelId;
      }
      if (target.availableModels.length === 0 && modelOpt.options?.length) {
        target.availableModels = modelOpt.options.map(opt => ({
          modelId: opt.value,
          ...(opt.name !== undefined ? { name: opt.name } : {}),
          ...(opt.description !== undefined ? { description: opt.description } : {}),
        }));
      }
    }

    const modeOpt = findConfigOption(options, 'mode', 'mode');
    if (modeOpt) {
      if (typeof modeOpt.currentValue === 'string' && modeOpt.currentValue.trim()) {
        target.currentModeId = modeOpt.currentValue.trim();
      }
      if (target.availableModes.length === 0 && modeOpt.options?.length) {
        target.availableModes = modeOpt.options.map(opt => ({
          id: opt.value,
          ...(opt.name !== undefined ? { name: opt.name } : {}),
          ...(opt.description !== undefined ? { description: opt.description } : {}),
        }));
      }
    }

    const effortOpt = findConfigOption(options, 'reasoning_effort', 'thought_level');
    if (effortOpt) {
      target.availableReasoningEfforts = effortOpt.options ? effortOpt.options.map(o => ({ ...o })) : [];
      if (typeof effortOpt.currentValue === 'string' && effortOpt.currentValue.trim()) {
        target.currentReasoningEffort = effortOpt.currentValue.trim();
      } else {
        delete target.currentReasoningEffort;
      }
    } else {
      target.availableReasoningEfforts = [];
      delete target.currentReasoningEffort;
    }
  }

  return changed;
}

function deriveRuntimeFromState(state: QoderAcpObservedState): {
  runtime: QoderAcpRuntime;
  reasoningEffort: QoderReasoningEffort | null | undefined;
} {
  const runtime: QoderAcpRuntime = {};
  if (state.currentModelId && state.currentModelId.length <= MAX_RUNTIME_MODEL_CHARS) {
    runtime.model = state.currentModelId;
  }
  const hasEffortConfig = state.currentReasoningEffort !== undefined
    || state.configOptions.some(opt => opt.id === 'reasoning_effort' || opt.category === 'thought_level');
  let reasoningEffort: QoderReasoningEffort | null | undefined;
  if (state.currentReasoningEffort !== undefined) {
    if (isQoderReasoningEffort(state.currentReasoningEffort)) {
      runtime.reasoningEffort = state.currentReasoningEffort;
      reasoningEffort = state.currentReasoningEffort;
    } else {
      reasoningEffort = null;
    }
  } else if (hasEffortConfig) {
    reasoningEffort = null;
  }
  return { runtime, reasoningEffort };
}

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('qoder_acp_aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    // Always observe the underlying promise, even when the signal was already
    // aborted. Otherwise a later transport teardown can reject it without a
    // rejection handler and terminate the worker through unhandledRejection.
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
    if (signal.aborted) onAbort();
  });
}

function parsePromptQueueingCapability(init: Json): boolean {
  const capMeta = isObject(init.agentCapabilities) && isObject(init.agentCapabilities._meta)
    ? init.agentCapabilities._meta
    : undefined;
  if (isObject(capMeta?.qoder) && capMeta.qoder.promptQueueing === true) {
    return true;
  }
  const rootMeta = isObject(init._meta) ? init._meta : undefined;
  if (isObject(rootMeta?.qoder) && rootMeta.qoder.promptQueueing === true) {
    return true;
  }
  return false;
}

/** ACP advertises native image prompt blocks via
 *  `agentCapabilities.promptCapabilities.image === true`. Anything else
 *  (missing field, older qodercli) must stay on the text+path fallback. */
function parsePromptImageCapability(init: Json): boolean {
  const promptCapabilities = isObject(init.agentCapabilities)
    && isObject(init.agentCapabilities.promptCapabilities)
    ? init.agentCapabilities.promptCapabilities
    : undefined;
  return promptCapabilities?.image === true;
}

interface PendingRpc {
  method: string;
  resolve: (value: Json) => void;
  reject: (error: Error) => void;
  onResult?: (value: Json) => void;
  onError?: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface ActiveTurnState {
  turnLifetime: AbortController;
  inputSignal: AbortSignal;
  aborted: boolean;
  cancelRequested: boolean;
  cancelReason?: string;
  /** A coalesced `session/cancel` frame has already been written for this turn. */
  cancelFrameSent?: boolean;
  activated: boolean;
  closed: boolean;
  interactionPending: boolean;
  content: string;
  contentBytes: number;
  messageId?: string;
  nextMessage: boolean;
  incoming: Map<number | string, QoderUserInputMethod>;
  cancelTimer?: ReturnType<typeof setTimeout>;
  turnSettled: Promise<void>;
  resolveTurnSettled: () => void;
  onActivated?: () => void;
  onUpdate?: (update: Json) => void;
  onUserInput?: QoderUserInputHandler;
  onInteractionPending?: (waiting: boolean) => void;
  // Metadata routed to this turn while it was head. Pipelined turns share the
  // connection-level snapshots, so each result must read its own frozen copy
  // instead of the mutable global after an await.
  latestUsage?: QoderAcpUsageUpdate;
  sessionInfo?: QoderAcpSessionInfo;
}

interface OpenConnectionOptions {
  executable: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  extraCliArgs: readonly string[];
  nativeSessionId?: string;
  forkSession?: boolean;
  loadHistory: boolean;
  mcpServers: QoderAcpMcpServer[];
  additionalDirectories?: readonly string[];
  modeId?: string;
  model?: string;
  effort?: string;
  effortOptional?: boolean;
  requestTimeoutMs: number;
  cancelGraceTimeoutMs: number;
  maxFrameBytes: number;
  onSession?: (sessionId: string) => void;
  onStateObserved?: (state: QoderAcpObservedState, force?: boolean) => void;
  onAvailableCommands?: (commands: QoderAcpAvailableCommand[]) => void;
  onSessionInfo?: (info: QoderAcpSessionInfo) => void;
  onUsageUpdate?: (usage: QoderAcpUsageUpdate) => void;
  onReplayUpdate?: (update: Json) => void;
  onStderr?: (chunk: string) => void;
  onStdinWrite?: (chunk: string) => void;
  onDisconnected?: () => void;
  onWarning?: (warning: string) => void;
}

/** Single owned `qodercli --acp` subprocess holding one initialized ACP connection.
 *  Reusable across consecutive turns (including after cooperative `session/cancel`
 *  returning `stopReason: 'cancelled'`) while healthy; tears down cleanly via
 *  `session/close` + stdin EOF -> SIGTERM -> SIGKILL on idle release or failure. */
class QoderAcpConnection {
  private readonly child: ReturnType<typeof spawnOwnedModelProcess>;
  private readonly lifetime = new AbortController();
  private readonly pending = new Map<number, PendingRpc>();
  private readonly exited: Promise<void>;
  private readonly requestTimeoutMs: number;
  private readonly cancelGraceTimeoutMs: number;
  private readonly onStateObserved?: (state: QoderAcpObservedState, force?: boolean) => void;
  private readonly onAvailableCommands?: (commands: QoderAcpAvailableCommand[]) => void;
  private readonly onSessionInfo?: (info: QoderAcpSessionInfo) => void;
  private readonly onUsageUpdate?: (usage: QoderAcpUsageUpdate) => void;
  private readonly onReplayUpdate?: (update: Json) => void;
  private readonly onStderr?: (chunk: string) => void;
  private readonly onStdinWrite?: (chunk: string) => void;
  private readonly onDisconnected?: () => void;
  private readonly onWarning?: (warning: string) => void;
  private readonly earlyUpdates: Json[] = [];

  private sessionId = '';
  private agentCapabilities: Json = {};
  private promptQueueingSupported = false;
  private promptImageSupported = false;
  private canClose = true;
  private nextId = 1;
  private childExited = false;
  private closingRequested = false;
  private wireClosed = false;
  private failure?: Error;
  private exitDrainTimer?: ReturnType<typeof setTimeout>;
  private exitDrainDeadline?: number;
  private hardKill?: ReturnType<typeof setTimeout>;
  private cancelGraceWait?: () => void;
  private readonly inFlightTurns: ActiveTurnState[] = [];
  private closedPromise?: Promise<void>;
  private state: QoderAcpObservedState = createEmptyObservedState();
  private stateSettled = false;
  private availableCommandsList: QoderAcpAvailableCommand[] = [];
  private hasAvailableCommands = false;
  private sessionInfoSnapshot?: QoderAcpSessionInfo;
  private latestUsageSnapshot?: QoderAcpUsageUpdate;
  /** Metadata `params` frames arriving while a session-switching RPC
   *  (session/resume|load or hot fork(switchToFork)) is in flight. They are
   *  applied only after the new identity commits; on failure the buffer is
   *  discarded so observers and the Session cache never see the failed target. */
  private switchMetadataBuffer: Json[] = [];
  private switchBuffering = false;
  private replayUpdateSink?: (update: Json) => void;
  private stderrChunks: Buffer[] = [];
  private stderrBytes = 0;

  private constructor(opts: OpenConnectionOptions) {
    const env = { ...opts.env };
    applySessionOwnerEnv(env, opts.env.BOTMUX_OWNER_OPEN_ID);
    const cliArgs = ['--acp', ...opts.extraCliArgs];
    this.child = spawnOwnedModelProcess(opts.executable, cliArgs, { cwd: opts.cwd, env });
    this.requestTimeoutMs = opts.requestTimeoutMs;
    this.cancelGraceTimeoutMs = opts.cancelGraceTimeoutMs;
    this.onStateObserved = opts.onStateObserved;
    this.onAvailableCommands = opts.onAvailableCommands;
    this.onSessionInfo = opts.onSessionInfo;
    this.onUsageUpdate = opts.onUsageUpdate;
    this.onReplayUpdate = opts.onReplayUpdate;
    this.onStderr = opts.onStderr;
    this.onStdinWrite = opts.onStdinWrite;
    this.onDisconnected = opts.onDisconnected;
    this.onWarning = opts.onWarning;

    let markExited!: () => void;
    this.exited = new Promise<void>(resolve => {
      markExited = () => {
        if (this.childExited) return;
        this.childExited = true;
        clearTimeout(this.hardKill);
        this.hardKill = undefined;
        resolve();
      };
    });

    const finalizeExitFailure = () => {
      clearTimeout(this.exitDrainTimer);
      this.exitDrainTimer = undefined;
      this.exitDrainDeadline = undefined;
      if (!this.wireClosed) this.fail(this.formatExitError('qoder_acp_process_exited'));
      this.destroyStreams();
    };

    const scheduleExitDrain = () => {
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

    const readFrames = createQoderFrameReader(line => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        // Ignore stray non-JSON stdout noise (e.g. CLI/plugin warnings) without crashing
        // the transport or stalling pending JSON-RPC requests.
        return !this.failure && !this.wireClosed;
      }
      this.handleMessage(parsed);
      return !this.failure && !this.wireClosed;
    }, opts.maxFrameBytes);

    this.child.stdout.on('data', (chunk: Buffer) => {
      if (this.failure || this.wireClosed) return;
      try {
        readFrames(chunk);
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error('qoder_acp_protocol_invalid'));
        return;
      }
      if (this.childExited && this.exitDrainTimer && !this.wireClosed && !this.failure) {
        scheduleExitDrain();
      }
    });
    const handleStdoutClosed = () => {
      if (this.wireClosed || this.failure) return;
      if (this.childExited) {
        finalizeExitFailure();
      } else {
        scheduleExitDrain();
      }
    };
    this.child.stdout.once('end', handleStdoutClosed);
    this.child.stdout.once('close', handleStdoutClosed);

    this.child.stderr.on('data', (chunk: Buffer) => {
      this.recordStderr(chunk);
      if (this.onStderr) {
        try { this.onStderr(chunk.toString('utf8')); } catch { /* diagnostics must not break ACP */ }
      }
    });

    this.child.stdin.on('error', () => this.fail(this.formatExitError('qoder_acp_transport_closed')));
    this.child.stdout.on('error', () => {
      if (this.wireClosed || this.closingRequested) return;
      this.fail(this.formatExitError('qoder_acp_transport_closed'));
    });
    this.child.stderr.on('error', () => { /* ignore errors after bounded pipe destroy */ });
    this.child.on('error', () => {
      markExited();
      this.destroyStreams();
      this.fail(new Error('qoder_acp_spawn_failed'));
    });

    this.child.once('exit', () => {
      markExited();
      try { this.child.stdin.destroy(); } catch { /* ignore */ }
      if (this.wireClosed) {
        this.destroyStreams();
        return;
      }
      if ((this.pending.size === 0 && this.inFlightTurns.length === 0)
        || this.child.stdout.readableEnded
        || this.child.stdout.destroyed) {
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

  static async open(opts: OpenConnectionOptions, signal?: AbortSignal): Promise<QoderAcpConnection> {
    signal?.throwIfAborted();
    // Reconcile the BotMux MCP gateway entry before EVERY native qoder child
    // spawn. The session releases its idle ACP child (default 120s) and
    // rebuilds it with session/resume on the next turn (and rebuilds after
    // transport failures); each fresh child re-reads settings.json, so a
    // one-shot install before the long-lived runner starts cannot cover an
    // entry deleted externally or a first install that only warned.
    const gatewayReport = ensureQoderGatewayForAcpSession(
      { id: 'qodercli', mcpGateway: { format: 'qoder-json', configPath: '' } },
      opts.env,
    );
    if (gatewayReport?.warning) {
      try { opts.onWarning?.(gatewayReport.warning); } catch { /* diagnostic observer must not block the turn */ }
    }
    signal?.throwIfAborted();
    const conn = new QoderAcpConnection(opts);
    const onOpenAbort = () => conn.fail(new Error('qoder_acp_aborted'));
    signal?.addEventListener('abort', onOpenAbort, { once: true });
    const assertOpenHealthy = () => {
      if (signal?.aborted) {
        throw new Error('qoder_acp_aborted');
      }
      if (!conn.isAlive()) {
        throw conn.getDisconnectError();
      }
    };
    try {
      if (signal?.aborted) onOpenAbort();
      assertOpenHealthy();

      // CRITICAL: Advertise `elicitation.form` so Qoder ACP enables AskUserQuestion,
      // while deliberately omitting `fs` and `terminal` so Qoder executes file/shell tools natively.
      const init = await conn.request('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'botmux', version: '1' },
        clientCapabilities: { elicitation: { form: {} } },
      });
      if (init.protocolVersion !== 1) {
        throw new Error('qoder_acp_version_unsupported');
      }
      conn.agentCapabilities = isObject(init.agentCapabilities) ? init.agentCapabilities : {};
      conn.promptQueueingSupported = parsePromptQueueingCapability(init);
      conn.promptImageSupported = parsePromptImageCapability(init);
      const sessionCaps = isObject(conn.agentCapabilities.sessionCapabilities)
        ? conn.agentCapabilities.sessionCapabilities
        : undefined;
      conn.canClose = sessionCaps ? (sessionCaps.close === undefined || isObject(sessionCaps.close) || sessionCaps.close === true) : true;

      if (opts.nativeSessionId && opts.forkSession) {
        const sourceSessionId = opts.nativeSessionId;
        const forkParams: Json = {
          sessionId: sourceSessionId,
          cwd: opts.cwd,
          mcpServers: opts.mcpServers,
        };
        if (opts.additionalDirectories?.length) {
          forkParams.additionalDirectories = [...opts.additionalDirectories];
        }
        const control = await conn.request('session/fork', forkParams, conn.requestTimeoutMs, result => {
          if (typeof result.sessionId === 'string' && result.sessionId.trim() && result.sessionId !== sourceSessionId) {
            conn.sessionId = result.sessionId;
            conn.state.sessionId = result.sessionId;
            conn.drainEarlyUpdates();
            conn.observeState(result);
          }
        });
        if (typeof control.sessionId !== 'string' || !control.sessionId.trim() || control.sessionId === sourceSessionId) {
          throw new Error('qoder_acp_fork_invalid');
        }
      } else if (opts.nativeSessionId) {
        conn.sessionId = opts.nativeSessionId;
        conn.state.sessionId = opts.nativeSessionId;
        const useLoad = opts.loadHistory === true;
        const method = useLoad ? 'session/load' : 'session/resume';
        if (useLoad && opts.onReplayUpdate) {
          conn.replayUpdateSink = opts.onReplayUpdate;
        }
        try {
          const resumeParams: Json = {
            sessionId: conn.sessionId,
            cwd: opts.cwd,
            mcpServers: opts.mcpServers,
          };
          if (opts.additionalDirectories?.length) {
            resumeParams.additionalDirectories = [...opts.additionalDirectories];
          }
          const control = await conn.request(method, resumeParams, conn.requestTimeoutMs, result => {
            if (result.sessionId === undefined || result.sessionId === conn.sessionId) {
              conn.observeState(result);
            }
          });
          if (control.sessionId !== undefined && control.sessionId !== conn.sessionId) {
            throw new Error('qoder_acp_resume_mismatch');
          }
        } finally {
          conn.replayUpdateSink = undefined;
        }
      } else {
        const newParams: Json = {
          cwd: opts.cwd,
          mcpServers: opts.mcpServers,
        };
        if (opts.additionalDirectories?.length) {
          newParams.additionalDirectories = [...opts.additionalDirectories];
        }
        const control = await conn.request('session/new', newParams, conn.requestTimeoutMs, result => {
          if (typeof result.sessionId === 'string' && result.sessionId) {
            conn.sessionId = result.sessionId;
            conn.state.sessionId = result.sessionId;
            conn.drainEarlyUpdates();
            conn.observeState(result);
          }
        });
        if (typeof control.sessionId !== 'string' || !control.sessionId) {
          throw new Error('qoder_acp_session_invalid');
        }
      }

      opts.onSession?.(conn.sessionId);

      if (opts.modeId?.trim() && conn.state.currentModeId !== opts.modeId.trim()) {
        await conn.setMode(opts.modeId.trim());
      }
      if (opts.model?.trim() && conn.state.currentModelId !== opts.model.trim()) {
        await conn.setModel(opts.model.trim());
      }
      if (opts.effort?.trim()) {
        const desiredEffort = opts.effort.trim().toLowerCase();
        const liveSupported = conn.state.configOptions.length > 0
          ? conn.state.availableReasoningEfforts.map(opt => opt.value.toLowerCase())
          : undefined;
        if (liveSupported && !liveSupported.includes(desiredEffort) && !opts.effortOptional) {
          throw new QoderAcpRpcError(
            `reasoning_effort "${desiredEffort}" is not supported by model "${conn.state.currentModelId ?? 'unknown'}"`,
            -32602,
            undefined,
            'session/set_config_option',
          );
        }
        if (conn.state.currentReasoningEffort?.toLowerCase() !== desiredEffort
          && (!liveSupported || liveSupported.includes(desiredEffort))) {
          await conn.setConfigOption('reasoning_effort', desiredEffort);
        }
      }

      assertOpenHealthy();
      conn.settleState();
      assertOpenHealthy();
      return conn;
    } catch (error) {
      await conn.close(false);
      throw error;
    } finally {
      signal?.removeEventListener('abort', onOpenAbort);
    }
  }

  get currentSessionId(): string {
    return this.sessionId;
  }

  get supportsPromptQueueing(): boolean {
    return this.promptQueueingSupported;
  }

  get supportsImagePrompt(): boolean {
    return this.promptImageSupported;
  }

  private headTurn(): ActiveTurnState | undefined {
    return this.inFlightTurns[0];
  }

  getObservedState(): QoderAcpObservedState {
    return cloneObservedState(this.state);
  }

  getAvailableCommands(): QoderAcpAvailableCommand[] {
    return cloneAvailableCommands(this.availableCommandsList);
  }

  getSessionInfo(): QoderAcpSessionInfo | undefined {
    return this.sessionInfoSnapshot ? { ...this.sessionInfoSnapshot } : undefined;
  }

  getLatestUsage(): QoderAcpUsageUpdate | undefined {
    return this.latestUsageSnapshot ? { ...this.latestUsageSnapshot } : undefined;
  }

  private resetTransientSnapshots(): void {
    this.availableCommandsList = [];
    this.hasAvailableCommands = false;
    this.sessionInfoSnapshot = undefined;
    this.latestUsageSnapshot = undefined;
  }

  getStderrDiagnostics(): string {
    if (this.stderrBytes === 0) return '';
    return Buffer.concat(this.stderrChunks, this.stderrBytes).toString('utf8');
  }

  getDisconnectError(): Error {
    if (this.failure) return this.failure;
    if (this.childExited || this.child.exitCode !== null || this.child.signalCode !== null) {
      return this.formatExitError('qoder_acp_process_exited');
    }
    if (this.child.stdout.destroyed || this.child.stdout.readableEnded
      || this.child.stdin.destroyed || this.child.stdin.writableEnded) {
      return this.formatExitError('qoder_acp_transport_closed');
    }
    return new Error('qoder_acp_closed');
  }

  isReusable(): boolean {
    return this.isAlive() && this.inFlightTurns.length === 0;
  }

  canPipelinePrompt(): boolean {
    return this.isAlive()
      && this.promptQueueingSupported
      && this.inFlightTurns.length < MAX_IN_FLIGHT_PROMPTS;
  }

  isAlive(): boolean {
    return !this.failure
      && !this.closingRequested
      && !this.wireClosed
      && !this.childExited
      && this.child.exitCode === null
      && this.child.signalCode === null
      && !this.child.stdin.destroyed
      && !this.child.stdin.writableEnded
      && !this.child.stdout.destroyed
      && !this.child.stdout.readableEnded;
  }

  async setMode(modeId: string): Promise<QoderAcpObservedState> {
    if (!this.isAlive()) throw this.failure ?? new Error('qoder_acp_closed');
    const trimmed = modeId.trim();
    if (!trimmed) throw new Error('qoder_acp_mode_invalid');
    await this.request('session/set_mode', {
      sessionId: this.sessionId,
      modeId: trimmed,
    }, this.requestTimeoutMs, result => {
      this.state.currentModeId = trimmed;
      applyPayloadToObservedState(this.state, result);
      this.announceState();
    });
    return this.getObservedState();
  }

  async setModel(modelId: string): Promise<QoderAcpObservedState> {
    if (!this.isAlive()) throw this.failure ?? new Error('qoder_acp_closed');
    const trimmed = modelId.trim();
    if (!trimmed) throw new Error('qoder_acp_model_invalid');
    const previousModelId = this.state.currentModelId;
    await this.request('session/set_model', {
      sessionId: this.sessionId,
      modelId: trimmed,
    }, this.requestTimeoutMs, result => {
      this.state.currentModelId = trimmed;
      applyPayloadToObservedState(this.state, result);
      if (trimmed !== previousModelId) {
        const modelConfig = findConfigOption(this.state.configOptions, 'model', 'model');
        if (!modelConfig || modelConfig.currentValue?.trim() !== trimmed) {
          // An early set_model result carries only the old model's options. Do
          // not mistake that stale non-empty array for the target's verified
          // capabilities: unknown must fall back to target metadata / explicit RPC.
          this.state.configOptions = [];
          delete this.state.currentReasoningEffort;
          this.state.availableReasoningEfforts = [];
        }
      }
      this.announceState();
    });
    return this.getObservedState();
  }

  async setConfigOption(configId: string, value: string): Promise<QoderAcpObservedState> {
    if (!this.isAlive()) throw this.failure ?? new Error('qoder_acp_closed');
    const id = configId.trim();
    if (!id) throw new Error('qoder_acp_config_id_invalid');
    await this.request('session/set_config_option', {
      sessionId: this.sessionId,
      configId: id,
      value,
    }, this.requestTimeoutMs, result => {
      if (Array.isArray(result.configOptions)) {
        this.observeState(result);
      } else {
        if (id === 'reasoning_effort') this.state.currentReasoningEffort = value;
        else if (id === 'model') this.state.currentModelId = value;
        else if (id === 'mode') this.state.currentModeId = value;
        this.announceState();
      }
    });
    return this.getObservedState();
  }

  async fork(params: {
    sessionId?: string;
    cwd: string;
    mcpServers: QoderAcpMcpServer[];
    additionalDirectories?: readonly string[];
    switchToFork?: boolean;
    onCommit?: (sessionId: string) => void;
  }): Promise<QoderAcpForkResult> {
    if (!this.isAlive()) throw this.failure ?? new Error('qoder_acp_closed');
    if (this.inFlightTurns.length > 0) throw new Error('qoder_acp_busy');
    const sourceSessionId = params.sessionId ?? this.sessionId;
    if (!sourceSessionId) throw new Error('qoder_acp_session_invalid');
    const switchToFork = params.switchToFork === true;
    const prevSessionId = this.sessionId;
    const prevState = cloneObservedState(this.state);
    const prevAvailableCommands = cloneAvailableCommands(this.availableCommandsList);
    const prevHasAvailableCommands = this.hasAvailableCommands;
    const prevSessionInfo = this.getSessionInfo();
    const prevLatestUsage = this.getLatestUsage();
    // Only the identity-switching fork owns a commit boundary. A read-only fork
    // keeps the source identity; its sibling's frames stay foreign and are
    // dropped by the normal sessionId guard.
    if (switchToFork) {
      this.switchMetadataBuffer = [];
      this.switchBuffering = true;
    }
    try {
      const result = await this.request('session/fork', {
        sessionId: sourceSessionId,
        cwd: params.cwd,
        mcpServers: params.mcpServers,
        ...(params.additionalDirectories?.length ? { additionalDirectories: [...params.additionalDirectories] } : {}),
      }, this.requestTimeoutMs, value => {
        if (typeof value.sessionId !== 'string' || !value.sessionId) {
          throw new Error('qoder_acp_fork_invalid');
        }
        if (switchToFork) {
          this.sessionId = value.sessionId;
          this.state = createEmptyObservedState(value.sessionId);
          this.resetTransientSnapshots();
          // Commit at the response boundary so later frames in the same stdout
          // batch take the live path and land after the result state.
          this.applySwitchMetadata(value.sessionId);
          this.observeState(value);
          params.onCommit?.(value.sessionId);
          this.switchBuffering = false;
          this.settleState();
        }
      });
      const forkedState = switchToFork
        ? this.getObservedState()
        : (() => {
          const state = createEmptyObservedState(result.sessionId);
          applyPayloadToObservedState(state, result);
          return state;
        })();
      return {
        sessionId: result.sessionId,
        ...(isObject(result.modes) ? { modes: result.modes } : {}),
        ...(isObject(result.models) ? { models: result.models } : {}),
        ...(Array.isArray(result.configOptions) ? { configOptions: forkedState.configOptions.map(c => ({ ...c })) } : {}),
        state: cloneObservedState(forkedState),
      };
    } catch (error) {
      if (switchToFork) {
        this.discardSwitchMetadata();
        this.sessionId = prevSessionId;
        this.state = prevState;
        this.availableCommandsList = prevAvailableCommands;
        this.hasAvailableCommands = prevHasAvailableCommands;
        this.sessionInfoSnapshot = prevSessionInfo;
        this.latestUsageSnapshot = prevLatestUsage;
      }
      throw error;
    } finally {
      if (switchToFork) {
        this.switchBuffering = false;
        this.switchMetadataBuffer = [];
      }
    }
  }

  async listSessions(params: { cwd: string; cursor?: string }): Promise<QoderAcpSessionListResult> {
    if (!this.isAlive()) throw this.failure ?? new Error('qoder_acp_closed');
    const wireParams: Json = { cwd: params.cwd };
    if (params.cursor) wireParams.cursor = params.cursor;
    const result = await this.request('session/list', wireParams, this.requestTimeoutMs);
    const sessions = Array.isArray(result.sessions)
      ? result.sessions.filter((entry: unknown): entry is QoderAcpSessionSummary =>
        isObject(entry) && typeof entry.sessionId === 'string' && entry.sessionId.length > 0)
      : [];
    return {
      sessions,
      ...(typeof result.nextCursor === 'string' && result.nextCursor ? { nextCursor: result.nextCursor } : {}),
    };
  }

  async switchSession(
    method: 'session/resume' | 'session/load',
    params: {
      sessionId: string;
      cwd: string;
      mcpServers: QoderAcpMcpServer[];
      additionalDirectories?: readonly string[];
      onReplayUpdate?: (update: Json) => void;
      onCommit?: (sessionId: string) => void;
    },
  ): Promise<QoderAcpObservedState> {
    if (!this.isReusable()) throw this.failure ?? new Error('qoder_acp_closed');
    const prevSessionId = this.sessionId;
    const prevState = cloneObservedState(this.state);
    const prevAvailableCommands = cloneAvailableCommands(this.availableCommandsList);
    const prevHasAvailableCommands = this.hasAvailableCommands;
    const prevSessionInfo = this.getSessionInfo();
    const prevLatestUsage = this.getLatestUsage();
    // Buffer every metadata frame until the RPC commits. Internal state is then
    // built in original wire order (notifications first, result second), while
    // all public announcements remain gated by `switchBuffering`.
    this.switchMetadataBuffer = [];
    this.switchBuffering = true;
    this.sessionId = params.sessionId;
    this.state = createEmptyObservedState(params.sessionId);
    this.resetTransientSnapshots();
    if (method === 'session/load' && (params.onReplayUpdate ?? this.onReplayUpdate)) {
      this.replayUpdateSink = params.onReplayUpdate ?? this.onReplayUpdate;
    }
    try {
      await this.request(method, {
        sessionId: params.sessionId,
        cwd: params.cwd,
        mcpServers: params.mcpServers,
        ...(params.additionalDirectories?.length ? { additionalDirectories: [...params.additionalDirectories] } : {}),
      }, this.requestTimeoutMs, result => {
        if (result.sessionId !== undefined && result.sessionId !== params.sessionId) {
          throw new Error('qoder_acp_resume_mismatch');
        }
        // Commit synchronously at the response boundary. Frames dispatched after
        // this callback are post-result live updates, never pre-result replay.
        const replayUpdates = this.applySwitchMetadata(params.sessionId);
        this.observeState(result);
        params.onCommit?.(params.sessionId);
        this.replayCommittedUpdates(replayUpdates);
        this.replayUpdateSink = undefined;
        this.switchBuffering = false;
        this.settleState();
      });
      return this.getObservedState();
    } catch (error) {
      this.discardSwitchMetadata();
      this.sessionId = prevSessionId;
      this.state = prevState;
      this.availableCommandsList = prevAvailableCommands;
      this.hasAvailableCommands = prevHasAvailableCommands;
      this.sessionInfoSnapshot = prevSessionInfo;
      this.latestUsageSnapshot = prevLatestUsage;
      throw error;
    } finally {
      this.replayUpdateSink = undefined;
      this.switchBuffering = false;
      this.switchMetadataBuffer = [];
    }
  }

  async closeSession(sessionId?: string): Promise<void> {
    if (!this.isAlive()) throw this.failure ?? new Error('qoder_acp_closed');
    const targetId = sessionId ?? this.sessionId;
    if (!targetId) throw new Error('qoder_acp_session_invalid');
    await this.request('session/close', { sessionId: targetId }, CLOSE_REQUEST_TIMEOUT_MS);
  }

  async deleteSession(sessionId: string): Promise<void> {
    if (!this.isAlive()) throw this.failure ?? new Error('qoder_acp_closed');
    if (!sessionId.trim()) throw new Error('qoder_acp_session_invalid');
    await this.request('session/delete', { sessionId: sessionId.trim() }, this.requestTimeoutMs);
  }

  /** Send a `session/cancel` notification for the currently running (and any
   *  pipelined) turns so Qoder cancels cooperatively and returns
   *  `{ stopReason: 'cancelled' }` while keeping the connection alive and reusable. */
  cancelActiveTurn(): boolean {
    return this.requestPipelineCancel('qoder_acp_cancelled');
  }

  /**
   * Cancel the whole in-flight pipeline batch. ACP `session/cancel` carries no
   * turn id and Qoder cancels queued prompts too (observed with qodercli
   * 1.1.104), so per-turn wire isolation is impossible. We therefore mark every
   * turn cancelling, abort their input signals, and emit a single coalesced
   * cancel for the head (which also resolves its pending reverse requests).
   * One drain deadline is armed on the head; if the server never settles the
   * batch, it escalates to a connection teardown that rejects every turn.
   */
  private requestPipelineCancel(reason: string): boolean {
    const head = this.headTurn();
    if (!head || head.closed) return false;
    for (const turn of this.inFlightTurns) {
      if (turn.closed) continue;
      turn.cancelRequested = true;
      turn.cancelReason ??= reason;
      if (!turn.turnLifetime.signal.aborted) {
        turn.turnLifetime.abort(new Error(reason));
      }
    }
    if (this.sessionId && !this.failure && !this.wireClosed
      && !this.child.stdin.destroyed && !this.child.stdin.writableEnded) {
      try {
        this.writeCoalescedCancel(head);
        this.armCancelTimer(head, reason);
        return true;
      } catch { /* fall through to fail */ }
    }
    this.fail(new Error(reason));
    return false;
  }

  private activateTurn(turn: ActiveTurnState): void {
    if (turn.activated || turn.closed || this.failure || this.wireClosed || this.closingRequested) return;
    turn.activated = true;
    // Inherit the latest session-scoped snapshots at promotion so a turn that
    // emits no new metadata still returns the current values (serial carryover).
    // Later notifications routed to this head overwrite these per-turn copies.
    // A queued turn that is cancelled out-of-order never reaches activation and
    // therefore does not inherit the head's snapshot.
    if (turn.latestUsage === undefined && this.latestUsageSnapshot) {
      turn.latestUsage = { ...this.latestUsageSnapshot };
    }
    if (turn.sessionInfo === undefined && this.sessionInfoSnapshot) {
      turn.sessionInfo = { ...this.sessionInfoSnapshot };
    }
    try {
      turn.onActivated?.();
    } catch { /* activation observer must not break pipeline promotion */ }
  }

  private removeInFlightTurn(state: ActiveTurnState): number {
    const idx = this.inFlightTurns.indexOf(state);
    if (idx === -1) return -1;
    this.inFlightTurns.splice(idx, 1);
    if (idx === 0 && !this.failure && !this.wireClosed) {
      const next = this.inFlightTurns[0];
      if (next && !next.closed) {
        if (!this.closingRequested && !next.aborted && !next.cancelRequested) {
          this.activateTurn(next);
        }
        this.maybeDispatchFollowUpCancel(next);
      }
    }
    return idx;
  }

  async prompt(turn: QoderAcpTurnOptions, signal?: AbortSignal): Promise<QoderAcpTurnResult> {
    signal?.throwIfAborted();
    if (!this.isAlive()) {
      throw this.failure ?? new Error('qoder_acp_closed');
    }
    if (this.inFlightTurns.length > 0 && !this.canPipelinePrompt()) {
      throw new Error('qoder_acp_busy');
    }
    // A cancellation drain is in progress for the current batch. Do not admit a
    // new turn into it: a stale session-wide cancel could otherwise settle the
    // newcomer as cancelled. Callers retry once the old batch has drained.
    if (this.inFlightTurns.some(turn => turn.cancelRequested)) {
      throw new Error('qoder_acp_busy');
    }
    let promptBlocks = normalizePromptBlocks(turn);
    // Authoritative capability gate on the exact connection that sends this
    // prompt: the negotiated flag belongs to this initialize (so a reconnect
    // that supports images is not blocked by an earlier failed probe), and it
    // covers every image source, including the legacy frame.images channel.
    if (!this.promptImageSupported) {
      const imageCount = promptBlocks.filter(block => block.type === 'image').length;
      if (imageCount > 0) {
        promptBlocks = promptBlocks.filter(block => block.type !== 'image');
        try {
          this.onWarning?.(
            `[qoder-vision] qodercli did not advertise promptCapabilities.image; dropped ${imageCount} image block(s), sending text only`,
          );
        } catch { /* diagnostic observer must not block the turn */ }
      }
    }

    const turnLifetime = new AbortController();
    const signals: AbortSignal[] = [turnLifetime.signal, this.lifetime.signal];
    if (signal) signals.push(signal);
    const inputSignal = AbortSignal.any(signals);
    let resolveTurnSettled!: () => void;
    const turnSettled = new Promise<void>(resolve => { resolveTurnSettled = resolve; });

    const state: ActiveTurnState = {
      turnLifetime,
      inputSignal,
      aborted: false,
      cancelRequested: false,
      activated: false,
      closed: false,
      interactionPending: false,
      content: '',
      contentBytes: 0,
      messageId: undefined,
      nextMessage: false,
      incoming: new Map<number | string, QoderUserInputMethod>(),
      turnSettled,
      resolveTurnSettled,
      onActivated: turn.onActivated,
      onUpdate: turn.onUpdate,
      onUserInput: turn.onUserInput,
      onInteractionPending: turn.onInteractionPending,
    };
    this.inFlightTurns.push(state);

    const onTurnAbort = () => {
      // A late abort delivered after the response boundary must not rewrite an
      // already settled turn (it can fire reentrantly from a sibling's
      // onActivated promotion in the same stdout chunk).
      if (state.aborted || state.closed) return;
      state.aborted = true;
      // `session/cancel` is session-scoped and qoder also cancels queued
      // prompts, so one turn's signal abort drains the whole pipeline batch.
      this.requestPipelineCancel('qoder_acp_aborted');
    };

    let keepConnectionHealthy = false;
    try {
      if (signal?.aborted) {
        keepConnectionHealthy = true;
        throw new Error('qoder_acp_aborted');
      }
      signal?.addEventListener('abort', onTurnAbort, { once: true });

      const params: Json = {
        sessionId: this.sessionId,
        prompt: promptBlocks,
      };
      if (typeof turn.messageId === 'string' && turn.messageId) {
        params.messageId = turn.messageId;
      }

      const onSettled = () => {
        state.closed = true;
        clearTimeout(state.cancelTimer);
        state.cancelTimer = undefined;
        // Detach before promotion: removeInFlightTurn() may synchronously run
        // the next turn's onActivated, which can abort this already-finished
        // turn's controller.
        signal?.removeEventListener('abort', onTurnAbort);
        this.removeInFlightTurn(state);
      };

      // Write the prompt frame first, then activate the head. Firing
      // onActivated before the write lets a synchronous reentrant runTurn()
      // overtake this turn on the wire (P2 written before P1).
      const requestPromise = this.request('session/prompt', params, false, onSettled, onSettled);
      if (this.inFlightTurns[0] === state) {
        this.activateTurn(state);
      }
      const result = await requestPromise;
      if (this.failure) {
        throw this.failure;
      }
      if (state.incoming.size) {
        throw new Error('qoder_acp_question_incomplete');
      }
      const stopReason: QoderStopReason = typeof result.stopReason === 'string' && result.stopReason
        ? result.stopReason
        : 'unknown';

      // If caller cancelled via AbortSignal, Qoder may still have settled cleanly with
      // `stopReason: 'cancelled'` inside the grace window — keep the session reusable
      // while honoring the AbortSignal rejection contract. `state.aborted` is frozen
      // at the response boundary (the listener is detached in onSettled), so an abort
      // arriving after settlement cannot rewrite this result.
      if (state.aborted) {
        if (stopReason === 'cancelled' && !this.failure && !this.wireClosed) {
          keepConnectionHealthy = true;
        }
        throw new Error('qoder_acp_aborted');
      }

      keepConnectionHealthy = true;
      return {
        sessionId: this.sessionId,
        content: state.content,
        stopReason,
        ...(isObject(result.usage) ? { usage: result.usage } : {}),
        ...(state.latestUsage ? { latestUsage: state.latestUsage } : {}),
        ...(state.sessionInfo ? { sessionInfo: state.sessionInfo } : {}),
      };
    } catch (error) {
      if (error instanceof QoderAcpRpcError
        && !this.failure
        && !this.wireClosed
        && !this.closingRequested
        && state.incoming.size === 0) {
        keepConnectionHealthy = true;
      }
      throw error;
    } finally {
      clearTimeout(state.cancelTimer);
      state.cancelTimer = undefined;
      signal?.removeEventListener('abort', onTurnAbort);
      state.closed = true;
      state.incoming.clear();
      if (state.interactionPending) {
        state.interactionPending = false;
        try { state.onInteractionPending?.(false); } catch { /* cleanup must complete */ }
      }
      this.removeInFlightTurn(state);
      state.resolveTurnSettled();
      if (!keepConnectionHealthy) {
        turnLifetime.abort(new Error('qoder_acp_closed'));
        await this.close(false);
      }
    }
  }

  close(graceful: boolean): Promise<void> {
    this.closingRequested = true;
    const hasInFlight = this.inFlightTurns.length > 0;
    const allCancelling = hasInFlight && this.inFlightTurns.every(turn => turn.aborted || turn.cancelRequested);
    const cooperativeCancel = graceful && allCancelling
      ? Promise.all(this.inFlightTurns.map(turn => turn.turnSettled)).then(() => {})
      : undefined;
    const effectiveGraceful = graceful && (!hasInFlight || !!cooperativeCancel);
    if (!effectiveGraceful && !cooperativeCancel) {
      const head = this.headTurn();
      if (head && !head.cancelRequested && this.sessionId && !this.failure && !this.wireClosed
        && !this.child.stdin.destroyed && !this.child.stdin.writableEnded) {
        for (const turn of this.inFlightTurns) {
          turn.cancelRequested = true;
        }
        try {
          this.writeCoalescedCancel(head);
        } catch { /* process teardown follows */ }
      }
      this.cancelGraceWait?.();
      if (!this.wireClosed) {
        this.fail(new Error('qoder_acp_closed'));
      } else if (!this.childExited) {
        this.kill('SIGTERM');
        this.hardKill ??= setTimeout(() => this.kill('SIGKILL'), 1000);
        this.hardKill.unref?.();
      }
    }
    if (this.closedPromise) return this.closedPromise;
    this.closedPromise = this.performClose(effectiveGraceful, cooperativeCancel);
    return this.closedPromise;
  }

  private writeCoalescedCancel(state: ActiveTurnState): void {
    // Coalesce all pending interaction-cancel responses and `session/cancel`
    // into a single `stdin.write` call so Qoder cannot act on an unparked
    // interaction before `session/cancel` reaches the pipe.
    const frames: string[] = [];
    for (const [reqId, reqMethod] of state.incoming) {
      const cancelResult = reqMethod === 'session/request_permission'
        ? { outcome: { outcome: 'cancelled' } }
        : { action: 'cancel' };
      frames.push(`${JSON.stringify({ jsonrpc: '2.0', id: reqId, result: cancelResult })}\n`);
    }
    state.incoming.clear();
    // `session/cancel` is a JSON-RPC notification (MUST have no `id`).
    frames.push(`${JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/cancel',
      params: { sessionId: this.sessionId },
    })}\n`);
    this.writeStdin(frames.join(''));
    state.cancelFrameSent = true;
  }

  private armCancelTimer(state: ActiveTurnState, reason: string): void {
    if (state.cancelTimer || state.closed) return;
    state.cancelTimer = setTimeout(() => {
      this.fail(new Error(reason));
    }, this.cancelGraceTimeoutMs);
    state.cancelTimer.unref?.();
  }

  private maybeDispatchFollowUpCancel(next: ActiveTurnState): void {
    if (next.closed || !next.cancelRequested || this.failure || this.wireClosed) return;
    // The promotion activation may already have emitted the cancel for this turn
    // (e.g. its onActivated aborted its own signal); never write a duplicate.
    if (next.cancelFrameSent) return;
    const reason = next.cancelReason ?? (next.aborted ? 'qoder_acp_aborted' : 'qoder_acp_cancelled');
    if (this.sessionId && !this.child.stdin.destroyed && !this.child.stdin.writableEnded) {
      try {
        this.writeCoalescedCancel(next);
        this.armCancelTimer(next, reason);
        return;
      } catch { /* fall through to fail */ }
    }
    this.fail(new Error(reason));
  }

  private async performClose(graceful: boolean, waitForCancel?: Promise<void>): Promise<void> {
    try {
      if (waitForCancel) {
        await waitForCancel;
      }
      if (graceful && !this.failure && !this.childExited && this.canClose && this.sessionId && this.inFlightTurns.length === 0) {
        await this.request('session/close', { sessionId: this.sessionId }, CLOSE_REQUEST_TIMEOUT_MS)
          .catch(() => {});
      }
      const allowGracefulExit = graceful && !this.failure;
      this.wireClosed = true;
      this.lifetime.abort();
      this.rejectPending(new Error('qoder_acp_closed'));
      if (allowGracefulExit && !this.childExited) {
        try { this.child.stdin.end(); } catch { /* ignore */ }
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          this.exited,
          new Promise<void>(resolve => {
            this.cancelGraceWait = resolve;
            graceTimer = setTimeout(resolve, GRACEFUL_EXIT_TIMEOUT_MS);
            graceTimer.unref?.();
          }),
        ]);
        this.cancelGraceWait = undefined;
        clearTimeout(graceTimer);
      }
      if (!this.childExited) {
        this.kill('SIGTERM');
        this.hardKill ??= setTimeout(() => this.kill('SIGKILL'), 1000);
        this.hardKill.unref?.();
      }
      await this.exited;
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
    const stderr = this.getStderrDiagnostics().trim();
    if (!stderr) return new Error(code);
    const snippet = stderr.length > MAX_STDERR_ERROR_SNIPPET_CHARS
      ? `…${stderr.slice(-MAX_STDERR_ERROR_SNIPPET_CHARS)}`
      : stderr;
    return new Error(`${code}: ${snippet}`);
  }

  private destroyStreams(): void {
    try { this.child.stdin.destroy(); } catch { /* ignore */ }
    try { this.child.stdout.destroy(); } catch { /* ignore */ }
    try { this.child.stderr.destroy(); } catch { /* ignore */ }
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
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  private fail(error: Error): void {
    if (this.wireClosed) return;
    const first = !this.failure;
    this.failure ??= error;
    clearTimeout(this.exitDrainTimer);
    this.exitDrainTimer = undefined;
    this.exitDrainDeadline = undefined;
    for (const turn of this.inFlightTurns) {
      clearTimeout(turn.cancelTimer);
      turn.cancelTimer = undefined;
    }
    this.lifetime.abort(error);
    this.rejectPending(this.failure);
    if (!this.childExited) {
      this.kill('SIGTERM');
      this.hardKill ??= setTimeout(() => this.kill('SIGKILL'), 1000);
      this.hardKill.unref?.();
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
      throw this.failure ?? new Error('qoder_acp_closed');
    }
    if (this.child.stdin.destroyed || this.child.stdin.writableEnded
      || this.child.stdout.destroyed || this.child.stdout.readableEnded) {
      throw this.formatExitError('qoder_acp_transport_closed');
    }
    this.writeStdin(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  private request(
    method: string,
    params: Json,
    timeoutMs: number | false = this.requestTimeoutMs,
    onResult?: (result: Json) => void,
    onError?: (error: Error) => void,
  ): Promise<Json> {
    if (this.failure || this.wireClosed || this.lifetime.signal.aborted) {
      return Promise.reject(this.failure ?? new Error('qoder_acp_closed'));
    }
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = timeoutMs === false
        ? undefined
        : setTimeout(() => this.fail(new Error(`qoder ACP ${method} 超时`)), timeoutMs);
      timer?.unref?.();
      this.pending.set(id, { method, resolve, reject, onResult, onError, timer });
      try {
        this.write({ id, method, params });
      } catch (error) {
        const err = error instanceof Error ? error : new Error('qoder_acp_write_failed');
        this.pending.delete(id);
        clearTimeout(timer);
        this.fail(err);
        reject(this.failure ?? err);
      }
    });
  }

  private observeState(payload: Json): void {
    if (applyPayloadToObservedState(this.state, payload)) {
      this.announceState();
    }
  }

  private announceState(force = false): void {
    if (!this.stateSettled || this.switchBuffering || this.closingRequested || this.wireClosed || this.failure) return;
    try {
      this.onStateObserved?.(this.getObservedState(), force);
    } catch { /* cosmetic observers must not break execution */ }
  }

  private settleState(): void {
    this.stateSettled = true;
    this.announceState(true);
    if (this.hasAvailableCommands) this.announceAvailableCommands();
    if (this.sessionInfoSnapshot) this.announceSessionInfo();
    if (this.latestUsageSnapshot) this.announceUsageUpdate();
  }

  private observeAvailableCommands(update: Json): void {
    const normalized = normalizeQoderAcpAvailableCommands(update.availableCommands);
    if (normalized === undefined) return;
    this.availableCommandsList = normalized;
    this.hasAvailableCommands = true;
    this.announceAvailableCommands();
  }

  private announceAvailableCommands(): void {
    if (!this.stateSettled || this.switchBuffering || this.closingRequested || this.wireClosed || this.failure) return;
    try {
      this.onAvailableCommands?.(this.getAvailableCommands());
    } catch { /* cosmetic observers must not break execution */ }
  }

  private observeSessionInfo(update: Json): void {
    const patch = normalizeQoderAcpSessionInfoUpdate(update);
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
    if (!this.stateSettled || this.switchBuffering || this.closingRequested || this.wireClosed || this.failure || !this.sessionInfoSnapshot) return;
    try {
      this.onSessionInfo?.({ ...this.sessionInfoSnapshot });
    } catch { /* cosmetic observers must not break execution */ }
  }

  private observeUsageUpdate(update: Json): void {
    const normalized = normalizeQoderAcpUsageUpdate(update);
    if (!normalized) return;
    this.latestUsageSnapshot = normalized;
    this.announceUsageUpdate();
  }

  private announceUsageUpdate(): void {
    if (!this.stateSettled || this.switchBuffering || this.closingRequested || this.wireClosed || this.failure || !this.latestUsageSnapshot) return;
    try {
      this.onUsageUpdate?.({ ...this.latestUsageSnapshot });
    } catch { /* cosmetic observers must not break execution */ }
  }

  private handleSessionMetadataUpdate(update: Json, turn?: ActiveTurnState): void {
    if (update.sessionUpdate === 'config_option_update' || update.sessionUpdate === 'current_mode_update') {
      this.observeState(update);
    } else if (update.sessionUpdate === 'available_commands_update') {
      this.observeAvailableCommands(update);
    } else if (update.sessionUpdate === 'session_info_update') {
      this.observeSessionInfo(update);
      if (turn && !turn.closed && this.sessionInfoSnapshot) {
        turn.sessionInfo = { ...this.sessionInfoSnapshot };
      }
    } else if (update.sessionUpdate === 'usage_update') {
      this.observeUsageUpdate(update);
      if (turn && !turn.closed && this.latestUsageSnapshot) {
        turn.latestUsage = { ...this.latestUsageSnapshot };
      }
    }
  }

  private drainEarlyUpdates(): void {
    for (const params of this.earlyUpdates.splice(0)) {
      if (params.sessionId === this.sessionId && isObject(params.update)) {
        this.handleSessionMetadataUpdate(params.update);
      }
    }
  }

  /** Apply buffered metadata before the later RPC result, preserving wire order.
   *  Announcements stay gated by `switchBuffering`; the returned updates are
   *  replayed only after the outer Session identity has committed. */
  private applySwitchMetadata(committedSessionId: string): Json[] {
    const buffered = this.switchMetadataBuffer.splice(0);
    this.switchMetadataBuffer = [];
    const applied: Json[] = [];
    for (const params of buffered) {
      if (isObject(params) && params.sessionId === committedSessionId && isObject(params.update)) {
        this.handleSessionMetadataUpdate(params.update);
        applied.push(params.update);
      }
    }
    return applied;
  }

  private replayCommittedUpdates(updates: readonly Json[]): void {
    for (const update of updates) this.emitReplayUpdate(update);
  }

  private emitReplayUpdate(update: Json): void {
    if (!this.replayUpdateSink) return;
    try { this.replayUpdateSink(update); } catch { /* replay observer must not break load */ }
  }

  /** Drop a switch window's buffered metadata and close the buffering gate.
   *  Used when the switching RPC fails: no target frame was ever observed. */
  private discardSwitchMetadata(): void {
    this.switchBuffering = false;
    this.switchMetadataBuffer = [];
  }

  private handleMessage(message: unknown): void {
    // Ignore non-JSON-RPC JSON noise lines (e.g. structured logger output on stdout).
    if (!isObject(message) || !Object.hasOwn(message, 'jsonrpc')) {
      return;
    }
    if (message.jsonrpc !== '2.0') {
      throw new Error('qoder_acp_protocol_invalid');
    }
    if (typeof message.method === 'string') {
      if (Object.hasOwn(message, 'id')) {
        this.handleReverseRequest(message);
        return;
      }
      this.handleNotification(message);
      return;
    }
    if (typeof message.id !== 'number' || !this.pending.has(message.id)) {
      throw new Error('qoder_acp_response_unknown');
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
      const rpcErr = new QoderAcpRpcError(
        detail,
        typeof message.error.code === 'number' ? message.error.code : undefined,
        message.error.data,
        entry.method,
      );
      entry.onError?.(rpcErr);
      entry.reject(rpcErr);
    } else if (isObject(message.result) || message.result === null) {
      const value: Json = isObject(message.result) ? message.result : {};
      try {
        entry.onResult?.(value);
      } catch (error) {
        const err = error instanceof Error ? error : new Error('qoder_acp_result_invalid');
        entry.reject(err);
        throw err;
      }
      entry.resolve(value);
    } else {
      entry.reject(new Error('qoder_acp_result_invalid'));
    }
  }

  private handleReverseRequest(message: Json): void {
    const turn = this.headTurn();
    if (!turn || turn.closed) {
      throw new Error('qoder_acp_question_session_mismatch');
    }
    if ((typeof message.id !== 'string' && typeof message.id !== 'number') || turn.incoming.has(message.id)) {
      throw new Error('qoder_acp_request_invalid');
    }
    const id = message.id;
    const params = message.params;
    if (!this.sessionId || !isObject(params) || params.sessionId !== this.sessionId) {
      throw new Error('qoder_acp_question_session_mismatch');
    }
    if (message.method !== 'elicitation/create' && message.method !== 'session/request_permission') {
      this.write({ id, error: { code: -32601, message: 'Client method not supported' } });
      return;
    }
    const method: QoderUserInputMethod = message.method;
    if (!turn.onUserInput) {
      const cancelResult = method === 'session/request_permission'
        ? { outcome: { outcome: 'cancelled' } }
        : { action: 'cancel' };
      this.write({ id, result: cancelResult });
      return;
    }
    if (turn.incoming.size >= 8) {
      throw new Error('qoder_acp_too_many_questions');
    }
    turn.incoming.set(id, method);
    if (turn.incoming.size === 1) {
      turn.interactionPending = true;
      turn.onInteractionPending?.(true);
    }
    const handler = turn.onUserInput;
    void Promise.resolve()
      .then(() => handler(method, params, turn.inputSignal))
      .then(result => {
        if (turn.closed || turn.inputSignal.aborted || this.failure || this.wireClosed || this.headTurn() !== turn) return;
        this.write({ id, result });
      }, error => {
        if (turn.closed || turn.aborted || turn.cancelRequested) return;
        this.fail(error instanceof Error ? error : new Error('qoder_acp_user_input_failed'));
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
        if (!turn.closed && !turn.aborted && !turn.cancelRequested) {
          this.fail(error instanceof Error ? error : new Error('qoder_acp_user_input_failed'));
        }
      });
  }

  private handleNotification(message: Json): void {
    if (message.method !== 'session/update') return;
    const params = message.params;
    if (!this.sessionId) {
      if (isObject(params) && isObject(params.update) && isSessionMetadataUpdate(params.update.sessionUpdate)) {
        if (this.earlyUpdates.length >= MAX_EARLY_UPDATES) this.earlyUpdates.shift();
        this.earlyUpdates.push(params);
      }
      return;
    }
    const turn = this.headTurn();
    if (!isObject(params) || !isObject(params.update)) {
      if (!turn) return;
      throw new Error('qoder_acp_update_session_mismatch');
    }
    const update = params.update;
    // During a switch/fork RPC window, hold metadata frames (any session id)
    // until the new identity commits; flush filters by the committed id and
    // failure discards them. This closes the pre-commit publish/loss race.
    if (this.switchBuffering && isSessionMetadataUpdate(update.sessionUpdate)) {
      if (this.switchMetadataBuffer.length >= MAX_EARLY_UPDATES) {
        throw new Error('qoder_acp_switch_update_limit');
      }
      this.switchMetadataBuffer.push(params);
      return;
    }
    if (params.sessionId !== this.sessionId) {
      if (!turn || isSessionMetadataUpdate(update.sessionUpdate)) return;
      throw new Error('qoder_acp_update_session_mismatch');
    }
    this.handleSessionUpdate(update, turn);
  }

  private handleSessionUpdate(update: Json, turn: ActiveTurnState | undefined): void {
    this.handleSessionMetadataUpdate(update, turn);
    if (!turn || turn.closed) {
      this.emitReplayUpdate(update);
      return;
    }
    if (update.sessionUpdate === 'agent_message_chunk') {
      if (isObject(update.content) && update.content.type === 'text') {
        if (typeof update.content.text !== 'string') {
          throw new Error('qoder_acp_message_invalid');
        }
        const id = typeof update.messageId === 'string' ? update.messageId : undefined;
        if ((id && id !== turn.messageId) || (!id && turn.nextMessage)) {
          turn.content = '';
          turn.contentBytes = 0;
        }
        turn.messageId = id;
        turn.nextMessage = false;
        turn.contentBytes += Buffer.byteLength(update.content.text);
        if (turn.contentBytes > QODER_FINAL_MAX_BYTES) throw new Error('qoder_acp_content_limit');
        turn.content += update.content.text;
      }
    } else if (update.sessionUpdate === 'tool_call') {
      turn.nextMessage = true;
    }
    turn.onUpdate?.(update);
  }
}

/** Session-scoped persistent `qodercli --acp` client wrapper.
 *  Keeps one `qodercli --acp` subprocess warm across consecutive turns (including
 *  after cooperative `session/cancel`), tracks live model/mode/reasoning_effort state
 *  from both RPC responses and server-pushed updates, and automatically releases the
 *  idle process after `idleTimeoutMs` while retaining `sessionId` for transparent resume. */
export class QoderAcpSession {
  private readonly executable: string;
  private readonly cwd: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly extraCliArgs: readonly string[];
  private readonly mcpServers: QoderAcpMcpServer[];
  private readonly additionalDirectories?: readonly string[];
  private readonly idleTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly cancelGraceTimeoutMs: number;
  private readonly maxFrameBytes: number;

  private readonly lifecycle = new AbortController();
  private readonly closingConnections = new Set<QoderAcpConnection>();

  private initialLoadPending: boolean;
  private forkPending: boolean;
  private nativeSessionId?: string;
  private desiredModeId?: string;
  private desiredModel?: string;
  private desiredEffort?: string;
  private desiredEffortOptional: boolean;
  private connection?: QoderAcpConnection;
  private openingPromise?: Promise<void>;
  private teardownPromise?: Promise<void>;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private activeOps = 0;
  private activeTurnCount = 0;
  private exclusiveOpInFlight = false;
  private disposed = false;

  private observedState: QoderAcpObservedState;
  private cachedAvailableCommands: QoderAcpAvailableCommand[] = [];
  private cachedSessionInfo?: QoderAcpSessionInfo;
  private cachedLatestUsage?: QoderAcpUsageUpdate;
  private announcedRuntime?: QoderAcpRuntime;
  private announcedReasoningEffort: QoderReasoningEffort | null | undefined;
  private hasAnnouncedReasoningEffort = false;
  private lastStderr = '';

  constructor(private readonly opts: QoderAcpSessionOptions) {
    this.executable = opts.executable?.trim() || 'qodercli';
    this.cwd = opts.cwd;
    this.env = opts.env ? { ...opts.env } : { ...process.env };
    this.extraCliArgs = opts.extraCliArgs ? [...opts.extraCliArgs] : [];
    this.mcpServers = normalizeQoderAcpMcpServers(opts.mcpServers);
    this.additionalDirectories = opts.additionalDirectories?.length ? [...opts.additionalDirectories] : undefined;
    this.initialLoadPending = opts.loadHistory === true && !!opts.nativeSessionId && opts.forkSession !== true;
    this.forkPending = opts.forkSession === true && !!opts.nativeSessionId;
    this.nativeSessionId = opts.nativeSessionId;
    this.desiredModeId = opts.modeId?.trim() || undefined;
    this.desiredModel = opts.model?.trim() || undefined;
    this.desiredEffort = opts.effort?.trim() || undefined;
    this.desiredEffortOptional = opts.effortOptional === true;
    this.observedState = createEmptyObservedState(opts.nativeSessionId);

    if (opts.idleTimeoutMs !== undefined) {
      if (!Number.isSafeInteger(opts.idleTimeoutMs) || opts.idleTimeoutMs < 0 || opts.idleTimeoutMs > 2_147_483_647) {
        throw new Error('invalid_qoder_idle_timeout');
      }
      this.idleTimeoutMs = opts.idleTimeoutMs;
    } else {
      this.idleTimeoutMs = parseQoderIdleTimeout(this.env.BOTMUX_QODER_IDLE_RELEASE_MS);
    }

    this.requestTimeoutMs = opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    this.cancelGraceTimeoutMs = opts.cancelGraceTimeoutMs ?? CANCEL_GRACE_TIMEOUT_MS;
    this.maxFrameBytes = opts.maxFrameBytes ?? QODER_MAX_FRAME_BYTES;
  }

  get sessionId(): string | undefined {
    return this.nativeSessionId;
  }

  getState(): QoderAcpObservedState {
    if (this.connection) {
      return this.connection.getObservedState();
    }
    return cloneObservedState(this.observedState);
  }

  availableCommands(): QoderAcpAvailableCommand[] {
    if (this.connection) {
      return this.connection.getAvailableCommands();
    }
    return cloneAvailableCommands(this.cachedAvailableCommands);
  }

  sessionInfo(): QoderAcpSessionInfo | undefined {
    if (this.connection) {
      return this.connection.getSessionInfo();
    }
    return this.cachedSessionInfo ? { ...this.cachedSessionInfo } : undefined;
  }

  latestUsage(): QoderAcpUsageUpdate | undefined {
    if (this.connection) {
      return this.connection.getLatestUsage();
    }
    return this.cachedLatestUsage ? { ...this.cachedLatestUsage } : undefined;
  }

  getStderrDiagnostics(): string {
    return this.connection ? this.connection.getStderrDiagnostics() : this.lastStderr;
  }

  private get busy(): boolean {
    return this.activeTurnCount > 0 || this.exclusiveOpInFlight;
  }

  isBusy(): boolean {
    return this.busy;
  }

  supportsPromptQueueing(): boolean {
    return Boolean(this.connection?.isAlive() && this.connection.supportsPromptQueueing);
  }

  supportsImagePrompt(): boolean {
    return Boolean(this.connection?.isAlive() && this.connection.supportsImagePrompt);
  }

  isConnected(): boolean {
    return !!this.connection?.isAlive();
  }

  /** Return the pending desired model/effort/mode applied on the next connection open. */
  getDesiredConfig(): { model?: string; effort?: string; modeId?: string } {
    return {
      ...(this.desiredModel !== undefined ? { model: this.desiredModel } : {}),
      ...(this.desiredEffort !== undefined ? { effort: this.desiredEffort } : {}),
      ...(this.desiredModeId !== undefined ? { modeId: this.desiredModeId } : {}),
    };
  }

  /** Clear launch-time overrides before an authoritative cancellation/restart
   *  probe, so reconnect observes native state without replaying them. */
  clearDesiredConfig(opts?: { mode?: boolean }): void {
    this.desiredModel = undefined;
    this.desiredEffort = undefined;
    this.desiredEffortOptional = true;
    if (opts?.mode) this.desiredModeId = undefined;
  }

  /** Update or clear the pending desired permission mode for subsequent reconnects. */
  setDesiredMode(modeId?: string): void {
    this.desiredModeId = modeId?.trim() || undefined;
  }

  /** Eagerly open or resume the ACP connection and return the initial observed state. */
  async open(signal?: AbortSignal): Promise<QoderAcpObservedState> {
    const opSignal = this.beginExclusiveOperation(signal);
    try {
      const conn = await this.ensureConnection(opSignal);
      if (opSignal.aborted) throw new Error('qoder_acp_aborted');
      return conn.getObservedState();
    } finally {
      this.endExclusiveOperation();
    }
  }

  /** Send a cooperative `session/cancel` notification for the active turn without
   *  closing the underlying session. Returns `true` if an active turn was signalled. */
  cancel(): boolean {
    return this.connection?.cancelActiveTurn() ?? false;
  }

  /** Alias for `runTurn` for callers using ACP terminology directly. */
  prompt(turn: QoderAcpTurnOptions, signal?: AbortSignal): Promise<QoderAcpTurnResult> {
    return this.runTurn(turn, signal);
  }

  async runTurn(turn: QoderAcpTurnOptions, signal?: AbortSignal): Promise<QoderAcpTurnResult> {
    if (this.disposed) throw new Error('qoder_acp_closed');
    if (this.exclusiveOpInFlight) throw new Error('qoder_acp_busy');
    const warmConn = !this.teardownPromise && !this.openingPromise && this.connection?.isAlive()
      ? this.connection
      : undefined;
    if (this.activeTurnCount > 0) {
      if (!warmConn?.canPipelinePrompt() || this.activeTurnCount >= MAX_IN_FLIGHT_PROMPTS) {
        throw new Error('qoder_acp_busy');
      }
    }
    signal?.throwIfAborted();
    this.activeTurnCount++;
    this.clearIdleTimer();

    const turnSignal = signal ? AbortSignal.any([signal, this.lifecycle.signal]) : this.lifecycle.signal;
    let conn: QoderAcpConnection | undefined;
    let armIdle = false;
    try {
      const reused = !!warmConn?.isReusable();
      conn = warmConn ?? await this.ensureConnection(turnSignal);
      if (reused) {
        this.replayWarmRuntime(conn);
      }

      const result = await conn.prompt(turn, turnSignal);
      if (this.activeTurnCount === 1) {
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
      }
      return result;
    } catch (error) {
      if (conn) {
        if (conn.isAlive() && !this.disposed) {
          // Cooperative cancel / RPC error / sibling turn still running: keep the warm connection alive.
          if (this.activeTurnCount === 1 && conn.isReusable()) {
            if (this.idleTimeoutMs === 0) {
              await this.detachAndClose(conn, true);
            } else {
              armIdle = true;
            }
          }
        } else {
          await this.detachAndClose(conn, false);
        }
      }
      throw error;
    } finally {
      this.activeTurnCount--;
      if (armIdle && !this.busy && this.activeOps === 0) {
        this.armIdleTimer();
      }
    }
  }

  async setMode(modeId: QoderAcpModeId | string, signal?: AbortSignal): Promise<QoderAcpObservedState> {
    const opSignal = this.beginExclusiveOperation(signal);
    try {
      const conn = await this.ensureConnection(opSignal);
      const applyMode = () => { this.desiredModeId = modeId.trim(); };
      const state = await this.awaitExclusiveOperation(
        conn, () => conn.setMode(modeId), opSignal, applyMode,
      );
      applyMode();
      return state;
    } finally {
      this.endExclusiveOperation();
    }
  }

  async setModel(modelId: string, signal?: AbortSignal): Promise<QoderAcpObservedState> {
    const opSignal = this.beginExclusiveOperation(signal);
    try {
      const conn = await this.ensureConnection(opSignal);
      const prevModelId = conn.getObservedState().currentModelId;
      const trimmed = modelId.trim();
      const applyModel = (committedState?: QoderAcpObservedState) => {
        this.desiredModel = trimmed;
        if (trimmed !== prevModelId) {
          // Switching models resets or removes reasoning_effort on Qoder; clear any
          // previous desiredEffort so transparent reconnect never sends a stale effort.
          this.desiredEffort = undefined;
          if (committedState) {
            const modelConfig = findConfigOption(committedState.configOptions, 'model', 'model');
            if (!modelConfig || modelConfig.currentValue?.trim() !== trimmed) {
              // set_model acknowledges before its config_option_update. If abort
              // wins in between, the old effort options are not valid for the new
              // model; expose unknown until resume supplies the new capability set.
              const cleared = cloneObservedState(committedState);
              delete cleared.currentReasoningEffort;
              cleared.availableReasoningEfforts = [];
              if (this.disposed) this.observedState = cleared;
              else this.publishObservedState(cleared, true);
            }
          }
        }
      };
      const state = await this.awaitExclusiveOperation(
        conn, () => conn.setModel(modelId), opSignal, applyModel,
      );
      applyModel();
      return state;
    } finally {
      this.endExclusiveOperation();
    }
  }

  async setConfigOption(configId: string, value: string, signal?: AbortSignal): Promise<QoderAcpObservedState> {
    const opSignal = this.beginExclusiveOperation(signal);
    try {
      const conn = await this.ensureConnection(opSignal);
      const prevModelId = conn.getObservedState().currentModelId;
      const applyConfig = () => {
        const trimmedId = configId.trim();
        if (trimmedId === 'reasoning_effort') {
          this.desiredEffort = value;
          this.desiredEffortOptional = false;
        } else if (trimmedId === 'model') {
          this.desiredModel = value;
          if (value !== prevModelId) {
            this.desiredEffort = undefined;
          }
        } else if (trimmedId === 'mode') {
          this.desiredModeId = value;
        }
      };
      try {
        const state = await this.awaitExclusiveOperation(
          conn, () => conn.setConfigOption(configId, value), opSignal, applyConfig,
        );
        applyConfig();
        return state;
      } catch (error) {
        // A transport/RPC error is not proof that the native write lost. If the
        // observed state already matches the requested value, retain it for a
        // transparent reconnect instead of resurrecting the older desired value.
        const observed = conn.getObservedState();
        if (configId.trim() === 'reasoning_effort' && observed.currentReasoningEffort === value) {
          this.desiredEffort = value;
          this.desiredEffortOptional = false;
        } else if (configId.trim() === 'model' && observed.currentModelId === value) {
          this.desiredModel = value;
        }
        throw error;
      }
    } finally {
      this.endExclusiveOperation();
    }
  }

  async fork(
    options: {
      sessionId?: string;
      cwd?: string;
      mcpServers?: QoderMcpServersInput;
      additionalDirectories?: readonly string[];
      switchToFork?: boolean;
    } = {},
    signal?: AbortSignal,
  ): Promise<QoderAcpForkResult> {
    const opSignal = this.beginExclusiveOperation(signal);
    const switching = options.switchToFork === true;
    const previousNativeSessionId = this.nativeSessionId;
    const previousInitialLoadPending = this.initialLoadPending;
    const previousForkPending = this.forkPending;
    let previousObservedState: QoderAcpObservedState | undefined;
    let previousAvailableCommands: QoderAcpAvailableCommand[] | undefined;
    let previousSessionInfo: QoderAcpSessionInfo | undefined;
    let previousLatestUsage: QoderAcpUsageUpdate | undefined;
    let conn: QoderAcpConnection | undefined;
    let commitAttempted = false;
    let committedSessionEventId: string | undefined;
    let abortRollbackPublished = false;
    const commitIdentity = (committedSessionId: string) => {
      const committedConn = conn!;
      commitAttempted = true;
      this.nativeSessionId = committedSessionId;
      this.initialLoadPending = false;
      this.forkPending = false;
      this.observedState = committedConn.getObservedState();
      this.syncCachedSnapshotsFrom(committedConn);
      if (committedSessionEventId === undefined) {
        committedSessionEventId = committedSessionId;
        this.opts.onSession?.(committedSessionId);
      }
    };
    const rollbackAfterAbort = () => {
      if (!commitAttempted || !previousObservedState || !previousAvailableCommands) {
        if (previousObservedState && !this.disposed) this.publishObservedState(previousObservedState, true);
        return;
      }
      this.nativeSessionId = previousNativeSessionId;
      this.initialLoadPending = previousInitialLoadPending;
      this.forkPending = previousForkPending;
      this.observedState = previousObservedState;
      this.cachedAvailableCommands = cloneAvailableCommands(previousAvailableCommands);
      this.cachedSessionInfo = previousSessionInfo ? { ...previousSessionInfo } : undefined;
      this.cachedLatestUsage = previousLatestUsage ? { ...previousLatestUsage } : undefined;
      abortRollbackPublished = true;
      if (!this.disposed) {
        if (committedSessionEventId && previousNativeSessionId && committedSessionEventId !== previousNativeSessionId) {
          try { this.opts.onSession?.(previousNativeSessionId); } catch { /* rollback observer */ }
        }
        this.publishObservedState(previousObservedState, true);
        this.announceCachedSnapshots();
      }
    };
    try {
      conn = await this.ensureConnection(opSignal);
      previousObservedState = conn.getObservedState();
      previousAvailableCommands = conn.getAvailableCommands();
      previousSessionInfo = conn.getSessionInfo();
      previousLatestUsage = conn.getLatestUsage();
      const mcpServers = options.mcpServers !== undefined
        ? normalizeQoderAcpMcpServers(options.mcpServers)
        : this.mcpServers;
      const additionalDirectories = options.additionalDirectories !== undefined
        ? (options.additionalDirectories.length > 0 ? [...options.additionalDirectories] : undefined)
        : this.additionalDirectories;
      const result = await this.awaitExclusiveOperation(conn, () => conn!.fork({
        sessionId: options.sessionId,
        cwd: options.cwd ?? this.cwd,
        mcpServers,
        additionalDirectories,
        switchToFork: options.switchToFork,
        onCommit: switching ? commitIdentity : undefined,
      }), opSignal, undefined, rollbackAfterAbort);
      if (switching) {
        this.desiredModeId = undefined;
        this.desiredModel = undefined;
        this.desiredEffort = undefined;
        this.syncCachedSnapshotsFrom(conn);
      }
      return result;
    } catch (error) {
      if (commitAttempted && previousObservedState && previousAvailableCommands) {
        if (!abortRollbackPublished) {
          this.nativeSessionId = previousNativeSessionId;
          this.initialLoadPending = previousInitialLoadPending;
          this.forkPending = previousForkPending;
          this.observedState = previousObservedState;
          this.cachedAvailableCommands = cloneAvailableCommands(previousAvailableCommands);
          this.cachedSessionInfo = previousSessionInfo ? { ...previousSessionInfo } : undefined;
          this.cachedLatestUsage = previousLatestUsage ? { ...previousLatestUsage } : undefined;
          if (committedSessionEventId && previousNativeSessionId && committedSessionEventId !== previousNativeSessionId) {
            try { this.opts.onSession?.(previousNativeSessionId); } catch { /* rollback notification must not replace the operation error */ }
          }
        }
      } else if (conn) {
        this.observedState = conn.getObservedState();
        this.syncCachedSnapshotsFrom(conn);
      } else if (this.connection) {
        this.syncCachedSnapshotsFrom(this.connection);
      }
      throw error;
    } finally {
      this.endExclusiveOperation();
    }
  }

  async listSessions(
    options: { cwd?: string; cursor?: string } = {},
    signal?: AbortSignal,
  ): Promise<QoderAcpSessionListResult> {
    const opSignal = this.beginExclusiveOperation(signal);
    try {
      const conn = await this.ensureConnection(opSignal);
      return await this.awaitExclusiveOperation(conn, () => conn.listSessions({
        cwd: options.cwd ?? this.cwd,
        cursor: options.cursor,
      }), opSignal);
    } finally {
      this.endExclusiveOperation();
    }
  }

  async loadSession(
    sessionId: string,
    options: {
      cwd?: string;
      mcpServers?: QoderMcpServersInput;
      additionalDirectories?: readonly string[];
      onReplayUpdate?: (update: Json) => void;
    } = {},
    signal?: AbortSignal,
  ): Promise<QoderAcpObservedState> {
    return this.switchSession('session/load', sessionId, options, signal);
  }

  async resumeSession(
    sessionId: string,
    options: {
      cwd?: string;
      mcpServers?: QoderMcpServersInput;
      additionalDirectories?: readonly string[];
    } = {},
    signal?: AbortSignal,
  ): Promise<QoderAcpObservedState> {
    return this.switchSession('session/resume', sessionId, options, signal);
  }

  async closeSession(sessionId?: string, signal?: AbortSignal): Promise<void> {
    const opSignal = this.beginExclusiveOperation(signal);
    try {
      const conn = await this.ensureConnection(opSignal);
      const targetId = sessionId ?? conn.currentSessionId;
      await this.awaitExclusiveOperation(conn, () => conn.closeSession(sessionId), opSignal);
      if (targetId === conn.currentSessionId) {
        // The native session remains resumable, but this transport must not
        // dispatch another prompt after its session/close acknowledgement.
        await this.detachAndClose(conn, false);
      }
    } finally {
      this.endExclusiveOperation();
    }
  }

  async deleteSession(sessionId: string, signal?: AbortSignal): Promise<void> {
    const opSignal = this.beginExclusiveOperation(signal);
    try {
      const conn = await this.ensureConnection(opSignal);
      const targetId = sessionId.trim();
      const clearCurrentIdentity = () => {
        this.nativeSessionId = undefined;
        this.initialLoadPending = false;
        this.forkPending = false;
        this.resetCachedSnapshots();
        this.publishObservedState(createEmptyObservedState(), true);
      };
      let started = false;
      try {
        await this.awaitExclusiveOperation(conn, () => {
          started = true;
          return conn.deleteSession(sessionId);
        }, opSignal);
      } catch (error) {
        // Once deletion of the current session has been sent, an abort or
        // transport failure leaves its outcome unknown. Never resume that ID:
        // the server may already have applied the delete. An explicit RPC error
        // is the only failed outcome that proves the identity can be retained.
        if (started && targetId === conn.currentSessionId && !(error instanceof QoderAcpRpcError)) {
          clearCurrentIdentity();
        }
        throw error;
      }
      if (targetId === conn.currentSessionId) {
        await this.detachAndClose(conn, false);
        clearCurrentIdentity();
      }
    } finally {
      this.endExclusiveOperation();
    }
  }

  async close(graceful = true): Promise<void> {
    this.disposed = true;
    this.clearIdleTimer();
    this.lifecycle.abort(new Error('qoder_acp_closed'));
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

  private async switchSession(
    method: 'session/resume' | 'session/load',
    sessionId: string,
    options: {
      cwd?: string;
      mcpServers?: QoderMcpServersInput;
      additionalDirectories?: readonly string[];
      onReplayUpdate?: (update: Json) => void;
    },
    signal?: AbortSignal,
  ): Promise<QoderAcpObservedState> {
    if (this.disposed) throw new Error('qoder_acp_closed');
    if (this.busy) throw new Error('qoder_acp_busy');
    if (!sessionId.trim()) throw new Error('qoder_acp_session_invalid');
    signal?.throwIfAborted();
    this.exclusiveOpInFlight = true;
    this.activeOps++;
    this.clearIdleTimer();
    const targetSessionId = sessionId.trim();
    const previousNativeSessionId = this.nativeSessionId;
    const previousInitialLoadPending = this.initialLoadPending;
    const previousForkPending = this.forkPending;
    let previousObservedState: QoderAcpObservedState | undefined;
    let previousAvailableCommands: QoderAcpAvailableCommand[] | undefined;
    let previousSessionInfo: QoderAcpSessionInfo | undefined;
    let previousLatestUsage: QoderAcpUsageUpdate | undefined;
    let conn: QoderAcpConnection | undefined;
    let commitAttempted = false;
    let committedSessionEventId: string | undefined;
    let abortRollbackPublished = false;
    const commitIdentity = (committedSessionId: string) => {
      const committedConn = conn!;
      commitAttempted = true;
      this.nativeSessionId = committedSessionId;
      this.initialLoadPending = false;
      this.forkPending = false;
      // Make onSession observe the same final state through either the live
      // connection or the detached-cache fallback.
      this.observedState = committedConn.getObservedState();
      this.syncCachedSnapshotsFrom(committedConn);
      if (committedSessionEventId === undefined) {
        committedSessionEventId = committedSessionId;
        this.opts.onSession?.(committedSessionId);
      }
    };
    const rollbackAfterAbort = () => {
      if (!commitAttempted || !previousObservedState || !previousAvailableCommands) {
        if (previousObservedState && !this.disposed) this.publishObservedState(previousObservedState, true);
        return;
      }
      this.nativeSessionId = previousNativeSessionId;
      this.initialLoadPending = previousInitialLoadPending;
      this.forkPending = previousForkPending;
      this.observedState = previousObservedState;
      this.cachedAvailableCommands = cloneAvailableCommands(previousAvailableCommands);
      this.cachedSessionInfo = previousSessionInfo ? { ...previousSessionInfo } : undefined;
      this.cachedLatestUsage = previousLatestUsage ? { ...previousLatestUsage } : undefined;
      abortRollbackPublished = true;
      if (!this.disposed) {
        if (committedSessionEventId && previousNativeSessionId && committedSessionEventId !== previousNativeSessionId) {
          try { this.opts.onSession?.(previousNativeSessionId); } catch { /* rollback observer */ }
        }
        this.publishObservedState(previousObservedState, true);
        this.announceCachedSnapshots();
      }
    };
    const opSignal = signal ? AbortSignal.any([signal, this.lifecycle.signal]) : this.lifecycle.signal;
    try {
      conn = await this.ensureConnection(opSignal);
      previousObservedState = conn.getObservedState();
      previousAvailableCommands = conn.getAvailableCommands();
      previousSessionInfo = conn.getSessionInfo();
      previousLatestUsage = conn.getLatestUsage();
      const mcpServers = options.mcpServers !== undefined
        ? normalizeQoderAcpMcpServers(options.mcpServers)
        : this.mcpServers;
      const additionalDirectories = options.additionalDirectories !== undefined
        ? (options.additionalDirectories.length > 0 ? [...options.additionalDirectories] : undefined)
        : this.additionalDirectories;
      const state = await this.awaitExclusiveOperation(conn, () => conn!.switchSession(method, {
        sessionId: targetSessionId,
        cwd: options.cwd ?? this.cwd,
        mcpServers,
        additionalDirectories,
        onReplayUpdate: options.onReplayUpdate,
        onCommit: commitIdentity,
      }), opSignal, undefined, rollbackAfterAbort);
      // Desired overrides are committed only on normal success. Abort/rollback
      // must not overwrite an independent clearDesiredConfig() from the RPC window.
      this.desiredModeId = undefined;
      this.desiredModel = undefined;
      this.desiredEffort = undefined;
      this.syncCachedSnapshotsFrom(conn);
      return state;
    } catch (error) {
      if (commitAttempted && previousObservedState && previousAvailableCommands) {
        if (!abortRollbackPublished) {
          this.nativeSessionId = previousNativeSessionId;
          this.initialLoadPending = previousInitialLoadPending;
          this.forkPending = previousForkPending;
          this.observedState = previousObservedState;
          this.cachedAvailableCommands = cloneAvailableCommands(previousAvailableCommands);
          this.cachedSessionInfo = previousSessionInfo ? { ...previousSessionInfo } : undefined;
          this.cachedLatestUsage = previousLatestUsage ? { ...previousLatestUsage } : undefined;
          if (committedSessionEventId && previousNativeSessionId && committedSessionEventId !== previousNativeSessionId) {
            try { this.opts.onSession?.(previousNativeSessionId); } catch { /* rollback notification must not replace the operation error */ }
          }
        }
      } else if (conn) {
        this.observedState = conn.getObservedState();
        this.syncCachedSnapshotsFrom(conn);
      } else if (this.connection) {
        this.syncCachedSnapshotsFrom(this.connection);
      }
      throw error;
    } finally {
      this.activeOps--;
      this.exclusiveOpInFlight = false;
      if (this.activeOps === 0 && !this.busy) this.armIdleTimer();
    }
  }

  /** Serialize every public connection operation with turns. Holding `busy`
   *  until an RPC settles prevents late responses and transient switch state
   *  from leaking into another operation. */
  private beginExclusiveOperation(signal?: AbortSignal): AbortSignal {
    if (this.disposed) throw new Error('qoder_acp_closed');
    if (this.busy) throw new Error('qoder_acp_busy');
    signal?.throwIfAborted();
    const opSignal = signal ? AbortSignal.any([signal, this.lifecycle.signal]) : this.lifecycle.signal;
    this.exclusiveOpInFlight = true;
    this.activeOps++;
    this.clearIdleTimer();
    return opSignal;
  }

  private endExclusiveOperation(): void {
    this.activeOps--;
    this.exclusiveOpInFlight = false;
    if (this.activeOps === 0 && !this.busy) this.armIdleTimer();
  }

  private async awaitExclusiveOperation<T>(
    conn: QoderAcpConnection,
    operation: () => Promise<T>,
    signal: AbortSignal,
    onCommittedSuccess?: (value: T) => void,
    onAbortSettled?: () => void,
  ): Promise<T> {
    let pending: Promise<T> | undefined;
    const previousState = conn.getObservedState();
    try {
      // The preceding ensureConnection() await can observe an abort only after
      // returning a warm connection. Do not create a new RPC in that case.
      if (signal.aborted) throw new Error('qoder_acp_aborted');
      pending = operation();
      return await awaitWithAbort(pending, signal);
    } catch (error) {
      if (signal.aborted && pending) {
        // Stop the transport first so an in-flight RPC can actually settle;
        // then await that settlement so switchSession's rollback finishes before
        // the final state snapshot and before another operation can start.
        const closing = this.connection === conn
          ? this.detachAndClose(conn, false)
          : this.teardownPromise;
        const settled = await pending.then(
          value => ({ ok: true as const, value }),
          () => ({ ok: false as const }),
        );
        await closing;
        if (onAbortSettled) {
          onAbortSettled();
        } else if (settled.ok && onCommittedSuccess) {
          // Runtime settings survive this transport. If their RPC was
          // acknowledged despite the caller-visible abort, retain the actual
          // committed state and desired values instead of resurrecting stale
          // settings on the next resume.
          const committedState = conn.getObservedState();
          if (this.disposed) this.observedState = committedState;
          else this.publishObservedState(committedState, true);
          onCommittedSuccess(settled.value);
        } else {
          // Otherwise preserve cancellation semantics. This also covers a
          // fork/resume that failed after exposing transient identity state.
          if (this.disposed) this.observedState = previousState;
          else this.publishObservedState(previousState, true);
        }
      }
      throw error;
    }
  }

  private async ensureConnection(signal: AbortSignal): Promise<QoderAcpConnection> {
    while (true) {
      if (this.teardownPromise) {
        await awaitWithAbort(this.teardownPromise, signal);
        continue;
      }
      if (this.openingPromise) {
        await awaitWithAbort(this.openingPromise, signal);
        continue;
      }
      signal.throwIfAborted();
      if (this.disposed) throw new Error('qoder_acp_closed');

      const existing = this.connection;
      if (existing && existing.isAlive()) {
        return existing;
      }
      if (existing) {
        await awaitWithAbort(this.detachAndClose(existing, false), signal);
        continue;
      }
      break;
    }

    let opened: QoderAcpConnection | undefined;
    let disconnectedDuringOpen = false;
    let finishOpen!: () => void;
    const opening = new Promise<void>(resolve => { finishOpen = resolve; });
    this.openingPromise = opening;
    this.lastStderr = '';
    const shouldFork = this.forkPending && !!this.nativeSessionId;
    const loadHistory = !shouldFork && this.initialLoadPending && !!this.nativeSessionId;
    try {
      opened = await QoderAcpConnection.open({
        executable: this.executable,
        cwd: this.cwd,
        env: this.env,
        extraCliArgs: this.extraCliArgs,
        nativeSessionId: this.nativeSessionId,
        forkSession: shouldFork,
        loadHistory,
        mcpServers: this.mcpServers,
        additionalDirectories: this.additionalDirectories,
        modeId: this.desiredModeId,
        model: this.desiredModel,
        effort: this.desiredEffort,
        effortOptional: this.desiredEffortOptional,
        requestTimeoutMs: this.requestTimeoutMs,
        cancelGraceTimeoutMs: this.cancelGraceTimeoutMs,
        maxFrameBytes: this.maxFrameBytes,
        onSession: sessionId => {
          this.nativeSessionId = sessionId;
          // Once `session/fork` mints the new session ID, clear `forkPending`
          // immediately so even a failure during post-fork setMode/setModel/setConfigOption
          // cannot cause a retry to double-fork the newly created session.
          if (shouldFork) this.forkPending = false;
          // Reset cached transient snapshots before `settleState()` announces the
          // new connection's snapshots so callbacks never observe a prior connection's data.
          this.resetCachedSnapshots();
          this.opts.onSession?.(sessionId);
        },
        onStateObserved: (state, force) => {
          if (this.disposed || (opened && this.connection && this.connection !== opened)) return;
          this.publishObservedState(state, force === true);
        },
        onAvailableCommands: commands => {
          if (this.disposed || (opened && this.connection && this.connection !== opened)) return;
          this.cachedAvailableCommands = cloneAvailableCommands(commands);
          try { this.opts.onAvailableCommands?.(cloneAvailableCommands(commands)); } catch { /* cosmetic observer */ }
        },
        onSessionInfo: info => {
          if (this.disposed || (opened && this.connection && this.connection !== opened)) return;
          this.cachedSessionInfo = { ...info };
          try { this.opts.onSessionInfo?.({ ...info }); } catch { /* cosmetic observer */ }
        },
        onUsageUpdate: usage => {
          if (this.disposed || (opened && this.connection && this.connection !== opened)) return;
          this.cachedLatestUsage = { ...usage };
          try { this.opts.onUsageUpdate?.({ ...usage }); } catch { /* cosmetic observer */ }
        },
        onReplayUpdate: this.opts.onReplayUpdate,
        onStderr: chunk => {
          const combined = this.lastStderr + chunk;
          this.lastStderr = combined.length > MAX_STDERR_DIAGNOSTICS_BYTES
            ? combined.slice(-MAX_STDERR_DIAGNOSTICS_BYTES)
            : combined;
          this.opts.onStderr?.(chunk);
        },
        onStdinWrite: this.opts.onStdinWrite,
        onWarning: warning => {
          try { this.opts.onWarning?.(warning); } catch { /* cosmetic observer */ }
        },
        onDisconnected: () => {
          disconnectedDuringOpen = true;
          if (opened && this.connection === opened) {
            void this.detachAndClose(opened, false);
          }
        },
      }, signal);
      if (this.disposed) {
        await this.detachAndClose(opened, false);
        throw new Error('qoder_acp_closed');
      }
      if (signal.aborted) {
        await this.detachAndClose(opened, false);
        throw new Error('qoder_acp_aborted');
      }
      if (disconnectedDuringOpen || !opened.isAlive()) {
        const error = opened.getDisconnectError();
        await this.detachAndClose(opened, false);
        throw error;
      }
      this.initialLoadPending = false;
      this.forkPending = false;
      this.nativeSessionId = opened.currentSessionId;
      this.connection = opened;
      this.syncCachedSnapshotsFrom(opened);
      return opened;
    } finally {
      if (this.openingPromise === opening) this.openingPromise = undefined;
      finishOpen();
    }
  }

  private replayWarmRuntime(conn: QoderAcpConnection): void {
    const state = conn.getObservedState();
    const { runtime, reasoningEffort } = deriveRuntimeFromState(state);
    if (runtime.model !== undefined || runtime.reasoningEffort !== undefined) {
      try { this.opts.onRuntime?.({ ...runtime }); } catch { /* ignore */ }
    }
    if (reasoningEffort !== undefined) {
      try { this.opts.onReasoningEffort?.(reasoningEffort); } catch { /* ignore */ }
    }
  }

  private publishObservedState(state: QoderAcpObservedState, force = false): void {
    this.observedState = cloneObservedState(state);
    try { this.opts.onStateChange?.(cloneObservedState(state)); } catch { /* cosmetic observer */ }

    const { runtime, reasoningEffort } = deriveRuntimeFromState(state);
    const hasRuntimeFields = runtime.model !== undefined || runtime.reasoningEffort !== undefined;
    if ((hasRuntimeFields || this.announcedRuntime !== undefined)
      && (force
        || this.announcedRuntime?.model !== runtime.model
        || this.announcedRuntime?.reasoningEffort !== runtime.reasoningEffort)) {
      this.announcedRuntime = { ...runtime };
      try { this.opts.onRuntime?.({ ...runtime }); } catch { /* cosmetic observer */ }
    }
    const effectiveEffort = reasoningEffort !== undefined
      ? reasoningEffort
      : (this.hasAnnouncedReasoningEffort ? null : undefined);
    if (effectiveEffort !== undefined
      && (force
        || !this.hasAnnouncedReasoningEffort
        || this.announcedReasoningEffort !== effectiveEffort)) {
      this.hasAnnouncedReasoningEffort = true;
      this.announcedReasoningEffort = effectiveEffort;
      try { this.opts.onReasoningEffort?.(effectiveEffort); } catch { /* cosmetic observer */ }
    }
  }

  private detachAndClose(conn: QoderAcpConnection, graceful: boolean): Promise<void> {
    const wasCurrent = this.connection === conn;
    if (wasCurrent) {
      this.lastStderr = conn.getStderrDiagnostics();
      this.connection = undefined;
    }
    this.clearIdleTimer();
    this.closingConnections.add(conn);
    const p = conn.close(graceful)
      .catch(() => {})
      .finally(() => {
        // A cancelled switch rolls its transient identity back in its own
        // rejection path. Snapshot only after close has settled that path;
        // snapshotting at detach time would cache the half-switched session.
        if (wasCurrent) {
          this.observedState = conn.getObservedState();
          this.syncCachedSnapshotsFrom(conn);
        }
        this.lastStderr = conn.getStderrDiagnostics() || this.lastStderr;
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

  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.disposed || this.busy || this.activeOps > 0 || !this.connection || !this.connection.isReusable() || this.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.busy || this.activeOps > 0 || !this.connection || !this.connection.isReusable()) return;
      void this.detachAndClose(this.connection, true);
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private resetCachedSnapshots(): void {
    this.cachedAvailableCommands = [];
    this.cachedSessionInfo = undefined;
    this.cachedLatestUsage = undefined;
  }

  private announceCachedSnapshots(): void {
    try { this.opts.onAvailableCommands?.(cloneAvailableCommands(this.cachedAvailableCommands)); } catch { /* rollback observer */ }
    // Rollback is also the clear signal for snapshots the source never had.
    // Without an explicit empty object, observer mirrors retain the target value.
    try { this.opts.onSessionInfo?.({ ...(this.cachedSessionInfo ?? {}) }); } catch { /* rollback observer */ }
    try { this.opts.onUsageUpdate?.({ ...(this.cachedLatestUsage ?? {}) }); } catch { /* rollback observer */ }
  }

  private syncCachedSnapshotsFrom(conn: QoderAcpConnection): void {
    this.cachedAvailableCommands = conn.getAvailableCommands();
    this.cachedSessionInfo = conn.getSessionInfo();
    this.cachedLatestUsage = conn.getLatestUsage();
  }

  private clearIdleTimer(): void {
    if (!this.idleTimer) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }
}
