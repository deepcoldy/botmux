import { Buffer } from 'node:buffer';
import { gunzipSync } from 'node:zlib';
import { normalizeHistoryReadFilters, type HistoryReadFilterOptions } from '../../core/history-read-options.js';

export const REMOTE_RUNNER_PROTOCOL = 'botmux.remote-runner';
export const REMOTE_RUNNER_PROTOCOL_VERSION = 1;
export const MAX_REMOTE_RUNNER_LINE_BYTES = 4 * 1024 * 1024;
export const MAX_REMOTE_RUNNER_STATE_BYTES = 64 * 1024;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export const REMOTE_RUNNER_BASE_CAPABILITIES = [
  'start',
  'resume',
  'turn',
  'cancel',
  'detach',
  'reattach',
  'status',
] as const;

export const REMOTE_RUNNER_TERMINAL_CAPABILITIES = [
  'terminal_screen',
  'terminal_input',
  'terminal_resize',
] as const;

/** Optional provider-to-host message delivery.  It is deliberately not part
 * of {@link REMOTE_RUNNER_BASE_CAPABILITIES}: existing providers must not be
 * forced to implement a chat-facing side channel when upgrading BotMux. */
export const REMOTE_RUNNER_OUTBOUND_CAPABILITIES = [
  'outbound_message',
  'outbound_message_explicit_mention',
  'outbound_message_final',
  'outbound_message_schedule_self_cleanup',
  /** Images and files travel as descriptions of Host files the provider has
   * already copied below `<SESSION_DATA_DIR>/remote-outbound`. */
  'outbound_message_host_files',
] as const;

/** Optional provider-to-host access to a small BotMux session tool surface.
 * The provider contributes structured arguments only; the host freezes the
 * current session/turn and translates them into an allowlisted local CLI
 * invocation. Mutating operations remain subject to the daemon's live-turn
 * authorization. */
export const REMOTE_RUNNER_SESSION_TOOL_CAPABILITIES = [
  'session_tool',
  'session_tool_schedule',
  'session_tool_schedule_actor',
  'session_tool_attachment_files',
] as const;

/** Optional recovery of a provider-owned turn that survived the host process. */
export const REMOTE_RUNNER_TURN_RECOVERY_CAPABILITIES = [
  'turn_recovery',
  /** The provider can prove that a previously submitted turn has lost its
   * bound remote resource without replaying the turn. */
  'orphan_reconciliation',
  /** With `orphan_reconciliation`, the provider may answer an orphan proof
   * with a structured "not an orphan" verdict (the remote is alive or the
   * Session is dormant but resumable) instead of failing the proof. */
  'orphan_reconciliation_verdict',
  /** With `orphan_reconciliation_verdict`, the provider reports a proven
   * not-orphan Session that still owns an in-flight turn as
   * `remote_turn_inflight`, so the host re-attaches and recovers that turn
   * instead of releasing it with nobody driving it. */
  'orphan_reconciliation_turn_inflight',
] as const;

/** Optional delivery confirmation of a turn's final answer. The provider keeps
 * each emitted final until the host reports it durably handed off, and offers
 * unconfirmed ones again in `ready.pendingFinals` to whichever host attaches
 * next — a host that froze or restarted after receiving a final no longer
 * loses it. */
export const REMOTE_RUNNER_FINAL_ACK_CAPABILITIES = [
  'final_ack',
] as const;

/** Optional in-turn user steering. The steer augments one already-active
 * execution; it never creates another final-owning model turn.
 * `turn_steer_sender` builds on it: the host also names who actually sent the
 * steer (`steerSenderOpenId`), for the provider's audit only. The steer still
 * runs as `trustedCaller` (the turn's initiator when someone else steers), and
 * a provider must never authorize anything with the sender.
 *
 * `turn_steer_unknown_survivable`: the provider keeps the active turn running
 * when it cannot prove whether a steer reached the model, and settles that
 * steer itself when the turn ends (it checks the model history). A host that
 * negotiated it treats a provider-declared ambiguous steer as this one input
 * not being confirmed, not as the provider generation being lost: it hands the
 * input back instead of killing the provider. */
export const REMOTE_RUNNER_TURN_STEER_CAPABILITIES = [
  'turn_steer',
  'turn_steer_sender',
  'turn_steer_unknown_survivable',
] as const;

/** Optional display-only startup milestones (`startup_progress` events).
 * `startup_progress_retry`: the platform failed a freshly created sandbox and
 * marked it retryable, so the provider creates it again after a backoff,
 * reporting the repeatable `sandbox_create_retry` stage before each retry so
 * the host restarts the pending startup deadline a bounded number of times.
 * `startup_progress_resume_retry`: does the same for a paused sandbox the
 * platform did not resume, reporting `sandbox_resume_retry` before each step. */
export const REMOTE_RUNNER_STARTUP_PROGRESS_CAPABILITIES = [
  'startup_progress',
  'startup_progress_retry',
  'startup_progress_resume_retry',
] as const;

/** A provider that negotiated `turn_notice` reports, during an accepted turn,
 * that the model has produced nothing for a long time (`model_slow`) or that it
 * interrupted the request and resubmitted it once (`model_retrying`).
 * Display-only: the host shows it on the live card. */
export const REMOTE_RUNNER_TURN_NOTICE_CAPABILITIES = ['turn_notice'] as const;
/** Optional host-owned per-actor authorization. The event carries only a turn
 * id; links, accounts, credentials, and raw scopes never cross this protocol. */
export const REMOTE_RUNNER_EXTERNAL_AUTHORIZATION_CAPABILITIES = ['external_actor_authorization'] as const;
export const REMOTE_RUNNER_TURN_NOTICES = ['model_slow', 'model_retrying'] as const;
export type RemoteRunnerTurnNotice = typeof REMOTE_RUNNER_TURN_NOTICES[number];

/** A provider that negotiated `turn_activity` reports, during an accepted turn,
 * the kind of each new tool call the model makes, so a long step with no
 * message still shows a short status on the live card. Only a fixed kind code
 * travels — never the command, its arguments, or its output. Display-only. */
export const REMOTE_RUNNER_TURN_ACTIVITY_CAPABILITIES = ['turn_activity'] as const;
export const REMOTE_RUNNER_TURN_ACTIVITY_KINDS = [
  'lark_im', 'lark_docs', 'lark_calendar', 'lark_contact', 'lark',
  'send_message', 'botmux',
  'git', 'http', 'test', 'python', 'node', 'build', 'process', 'file_ops', 'search', 'read', 'wait',
  'command', 'wait_command', 'edit_file', 'plan', 'view_image', 'web_search', 'mcp_tool', 'tool',
] as const;
export type RemoteRunnerTurnActivityKind = typeof REMOTE_RUNNER_TURN_ACTIVITY_KINDS[number];

/** Public, provider-authored display summaries. Never send private reasoning,
 * credentials, raw arguments or raw tool output in these fields. */
export type RemoteRunnerTurnCotEntry =
  | { kind: 'thinking'; id: string; text: string }
  | { kind: 'tool_call'; id: string; name: string; subject?: string }
  | { kind: 'tool_result'; id: string; result?: string };

/** A provider that negotiated `turn_todos` reports, during an accepted turn,
 * the latest plan/TODO snapshot extracted from the agent's native planning
 * tool, so the live card renders completed / in-progress / pending steps in
 * real time. Display-only. */
export const REMOTE_RUNNER_TURN_TODOS_CAPABILITIES = ['turn_todos'] as const;

export const REMOTE_RUNNER_TERMINAL_HISTORY_CAPABILITIES = ['terminal_history'] as const;
export const MAX_REMOTE_RUNNER_TERMINAL_HISTORY_RAW_BYTES = 256 * 1024;
export const MAX_REMOTE_RUNNER_TERMINAL_HISTORY_GZIP_BASE64_CHARS = 384 * 1024;

export interface RemoteRunnerTerminalHistorySnapshot {
  generation: number;
  cols: number;
  rows: number;
  capturedAtMs: number;
  gzipBase64: string;
}

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function normalizeRemoteRunnerTerminalHistorySnapshot(
  raw: unknown,
): RemoteRunnerTerminalHistorySnapshot | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const generation = value.generation;
  const cols = value.cols;
  const rows = value.rows;
  const capturedAtMs = value.capturedAtMs;
  const gzipBase64 = value.gzipBase64;
  if (
    !Number.isSafeInteger(generation) || Number(generation) < 0
    || !Number.isSafeInteger(cols) || Number(cols) < 1 || Number(cols) > 1000
    || !Number.isSafeInteger(rows) || Number(rows) < 1 || Number(rows) > 1000
    || !Number.isSafeInteger(capturedAtMs) || Number(capturedAtMs) <= 0
    || typeof gzipBase64 !== 'string'
    || gzipBase64.length === 0
    || gzipBase64.length > MAX_REMOTE_RUNNER_TERMINAL_HISTORY_GZIP_BASE64_CHARS
    || gzipBase64.length % 4 !== 0
    || !BASE64_RE.test(gzipBase64)
  ) {
    return undefined;
  }
  try {
    const uncompressed = gunzipSync(Buffer.from(gzipBase64, 'base64'), {
      maxOutputLength: MAX_REMOTE_RUNNER_TERMINAL_HISTORY_RAW_BYTES,
    });
    if (uncompressed.byteLength === 0 || uncompressed.includes(0)) return undefined;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(uncompressed);
    if (!text.trim()) return undefined;
  } catch {
    return undefined;
  }
  return {
    generation: Number(generation),
    cols: Number(cols),
    rows: Number(rows),
    capturedAtMs: Number(capturedAtMs),
    gzipBase64,
  };
}

export const REMOTE_RUNNER_TURN_TODO_STATUSES = ['pending', 'in_progress', 'completed'] as const;
export type RemoteRunnerTurnTodoStatus = typeof REMOTE_RUNNER_TURN_TODO_STATUSES[number];
export const MAX_REMOTE_RUNNER_TURN_TODO_ITEMS = 24;
export const MAX_REMOTE_RUNNER_TURN_TODO_TEXT_CHARS = 120;
export const MAX_REMOTE_RUNNER_TURN_TODO_EXPLANATION_CHARS = 240;

export interface RemoteRunnerTurnTodoItem {
  status: RemoteRunnerTurnTodoStatus;
  text: string;
}

export interface RemoteRunnerTurnTodos {
  total: number;
  done: number;
  remaining: number;
  hasInProgress: boolean;
  items: RemoteRunnerTurnTodoItem[];
  explanation?: string;
}

export function normalizeRemoteRunnerTurnTodos(raw: unknown): RemoteRunnerTurnTodos | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  for (const key of Object.keys(value)) {
    if (key !== 'total' && key !== 'done' && key !== 'remaining'
        && key !== 'hasInProgress' && key !== 'items' && key !== 'explanation') {
      return undefined;
    }
  }
  if (!Array.isArray(value.items) || value.items.length === 0
      || value.items.length > MAX_REMOTE_RUNNER_TURN_TODO_ITEMS) {
    return undefined;
  }
  if (!Number.isSafeInteger(value.total) || !Number.isSafeInteger(value.done)
      || !Number.isSafeInteger(value.remaining) || typeof value.hasInProgress !== 'boolean') {
    return undefined;
  }
  const total = Number(value.total);
  const done = Number(value.done);
  const remaining = Number(value.remaining);
  if (total < value.items.length || done < 0 || remaining < 0 || done + remaining !== total) {
    return undefined;
  }
  const items: RemoteRunnerTurnTodoItem[] = [];
  for (const rawItem of value.items) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) return undefined;
    const item = rawItem as Record<string, unknown>;
    if (Object.keys(item).some(k => k !== 'status' && k !== 'text')) return undefined;
    if (!(REMOTE_RUNNER_TURN_TODO_STATUSES as readonly unknown[]).includes(item.status)) return undefined;
    if (typeof item.text !== 'string') return undefined;
    const text = item.text.trim();
    // eslint-disable-next-line no-control-regex
    if (!text || text.length > MAX_REMOTE_RUNNER_TURN_TODO_TEXT_CHARS || /[\x00-\x1f\x7f]/.test(text)) {
      return undefined;
    }
    items.push({ status: item.status as RemoteRunnerTurnTodoStatus, text });
  }
  let explanation: string | undefined;
  if (value.explanation !== undefined) {
    if (typeof value.explanation !== 'string') return undefined;
    const cleaned = value.explanation.trim();
    // eslint-disable-next-line no-control-regex
    if (!cleaned || cleaned.length > MAX_REMOTE_RUNNER_TURN_TODO_EXPLANATION_CHARS || /[\x00-\x1f\x7f]/.test(cleaned)) {
      return undefined;
    }
    explanation = cleaned;
  }
  return {
    total,
    done,
    remaining,
    hasInProgress: value.hasInProgress,
    items,
    ...(explanation ? { explanation } : {}),
  };
}

/** Capabilities the host can use when a provider advertises them, without the
 * bot config pinning them in `requiredCapabilities`. The host lists them in
 * hello `optionalCapabilities`; a provider that does not implement one simply
 * leaves it out of its hello and the host keeps the pre-existing behavior
 * (follow-ups wait for the active turn, `/stop` stays unsupported). Pinning
 * stays reserved for capabilities whose absence must fail the handshake. */
export const REMOTE_RUNNER_HOST_OPTIONAL_CAPABILITIES = [
  'turn_steer',
  'turn_steer_sender',
  'turn_steer_unknown_survivable',
  'terminal_input',
  'orphan_reconciliation_verdict',
  'orphan_reconciliation_turn_inflight',
  'startup_progress',
  'startup_progress_retry',
  'startup_progress_resume_retry',
  'final_ack',
  'session_tool_attachment_files',
  'outbound_message_host_files',
  'turn_notice',
  'external_actor_authorization',
  'turn_activity',
  'turn_cot',
  'turn_todos',
  'terminal_history',
] as const;

export interface RemoteRunnerPendingFinal {
  turnId: string;
  content: string;
}

/** Provider-side bound on unconfirmed finals carried by one `ready`. */
export const MAX_REMOTE_RUNNER_PENDING_FINALS = 4;

function normalizePendingFinals(raw: unknown): RemoteRunnerPendingFinal[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_REMOTE_RUNNER_PENDING_FINALS) {
    return undefined;
  }
  const finals: RemoteRunnerPendingFinal[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
    const value = entry as Record<string, unknown>;
    if (Object.keys(value).some(key => key !== 'turnId' && key !== 'content')) return undefined;
    if (typeof value.turnId !== 'string' || !ID_RE.test(value.turnId)
        || typeof value.content !== 'string') return undefined;
    finals.push({ turnId: value.turnId, content: value.content });
  }
  return new Set(finals.map(final => final.turnId)).size === finals.length ? finals : undefined;
}

/** Structured answer to an `orphan-reconcile` resume when the Session is not
 * an orphan. Only sent after `orphan_reconciliation_verdict` was negotiated. */
export interface RemoteRunnerOrphanVerdict {
  verdict: 'not_orphan';
  reason: 'remote_alive' | 'remote_resumable' | 'remote_turn_inflight';
}

export function normalizeRemoteRunnerOrphanVerdict(
  raw: unknown,
): RemoteRunnerOrphanVerdict | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).some(key => key !== 'verdict' && key !== 'reason')) return undefined;
  if (value.verdict !== 'not_orphan') return undefined;
  if (value.reason !== 'remote_alive'
      && value.reason !== 'remote_resumable'
      && value.reason !== 'remote_turn_inflight') return undefined;
  return { verdict: 'not_orphan', reason: value.reason };
}

/** Repeatable startup stage: the sandbox is being created again (`startup_progress_retry`). */
export const REMOTE_RUNNER_SANDBOX_RETRY_STAGE = 'sandbox_create_retry';
/** Repeatable startup stage: a paused sandbox is being resumed again or
 * replaced from its snapshot (`startup_progress_resume_retry`). */
export const REMOTE_RUNNER_SANDBOX_RESUME_RETRY_STAGE = 'sandbox_resume_retry';
/** How many times one startup may restart its deadline on a retry stage;
 * matches the provider's own retry bound. */
export const MAX_REMOTE_RUNNER_STARTUP_RETRY_REARMS = 3;

/** Startup stages a provider may report through `startup_progress` while a
 * start/resume request or a not-yet-acknowledged turn is still preparing. The
 * host owns the user-facing wording; an unknown but well-formed stage from a
 * newer provider is accepted and shown as the generic starting state. */
export const REMOTE_RUNNER_STARTUP_STAGES = [
  'sandbox_check',
  'sandbox_resume',
  REMOTE_RUNNER_SANDBOX_RESUME_RETRY_STAGE,
  'sandbox_create',
  REMOTE_RUNNER_SANDBOX_RETRY_STAGE,
  'sandbox_init',
  'tools_prepare',
  'cli_start',
] as const;
export type RemoteRunnerStartupStage = typeof REMOTE_RUNNER_STARTUP_STAGES[number];
const STARTUP_STAGE_RE = /^[a-z][a-z0-9_]{0,47}$/;

export const REMOTE_RUNNER_CAPABILITIES = [
  ...REMOTE_RUNNER_BASE_CAPABILITIES,
  ...REMOTE_RUNNER_TERMINAL_CAPABILITIES,
  ...REMOTE_RUNNER_OUTBOUND_CAPABILITIES,
  ...REMOTE_RUNNER_SESSION_TOOL_CAPABILITIES,
  ...REMOTE_RUNNER_TURN_RECOVERY_CAPABILITIES,
  ...REMOTE_RUNNER_TURN_STEER_CAPABILITIES,
  ...REMOTE_RUNNER_STARTUP_PROGRESS_CAPABILITIES,
  ...REMOTE_RUNNER_TURN_NOTICE_CAPABILITIES,
  ...REMOTE_RUNNER_EXTERNAL_AUTHORIZATION_CAPABILITIES,
  ...REMOTE_RUNNER_TURN_ACTIVITY_CAPABILITIES,
  'turn_cot',
  ...REMOTE_RUNNER_TURN_TODOS_CAPABILITIES,
  ...REMOTE_RUNNER_TERMINAL_HISTORY_CAPABILITIES,
  ...REMOTE_RUNNER_FINAL_ACK_CAPABILITIES,
] as const;

export type RemoteRunnerCapability = typeof REMOTE_RUNNER_CAPABILITIES[number];

/**
 * Provider-neutral state persisted by BotMux.
 *
 * `remoteSessionId` and `agentThreadId` deliberately have independent
 * lifetimes: a provider may replace an expired compute session while keeping
 * the same native agent thread. `generation` fences late events from the old
 * compute owner. `providerState` is opaque JSON, size-bounded, and MUST NOT
 * contain credentials.
 */
export interface RemoteRunnerBackendState {
  version: 1;
  provider: string;
  generation: number;
  remoteSessionId?: string;
  agentThreadId?: string;
  providerState?: JsonObject;
  webTerminal?: RemoteRunnerWebTerminal;
}

/**
 * A live terminal the provider runs alongside the current remote session:
 * writable and read-only ttyd endpoints behind a reverse proxy. The protocol
 * layer validates URL shape only; host allowlisting and proxying belong to the
 * web terminal proxy layer.
 */
export interface RemoteRunnerWebTerminal {
  kind: 'ttyd';
  writeUrl: string;
  readUrl: string;
}

/**
 * Provider-reported usage at one durable remote turn boundary.
 *
 * These fields intentionally mirror BotMux's native card usage facts without
 * exposing a provider transcript format. Every metric is optional by way of a
 * nullable group and must come from the provider's authoritative runtime; a
 * provider must never estimate missing values.
 */
export interface RemoteRunnerUsageSnapshot {
  context: {
    usedTokens: number;
    windowTokens?: number;
    percentUsed?: number;
  } | null;
  tokens: {
    in: number;
    out: number;
    /** Optional cumulative cache reads / writes, both subsets of `in`. */
    cacheReadTokens?: number;
    cacheCreateTokens?: number;
  } | null;
  turnTokens?: {
    in: number;
    out: number;
  } | null;
  model?: string;
  /** Host effective model used for cumulative-cost attribution. Unlike the
   * optional provider model, this survives model-less usage reports. */
  attributionModel?: string;
  /** Host-observed model switch within continuous cumulative history. The single
   * latest model cannot re-price earlier tokens, so card cost must fail closed. */
  modelAttributionIncomplete?: boolean;
  reasoningEffort?: string;
  modelBackendVariant?: string;
  /** Cumulative provider credit consumption (e.g. hosted subscription models). */
  credits?: number;
}

/** Generation fence plus the latest provider-native usage snapshot. */
export interface RemoteRunnerUsageReport {
  generation: number;
  snapshot: RemoteRunnerUsageSnapshot;
}

export interface RemoteRunnerTrustedCaller {
  taskContinuation?: {
    appId: string;
    openId: string;
    unionId?: string;
    sourceSessionId: string;
    sourceTurnId: string;
  };
  requestUserOpenId?: string;
  requestUserUnionId?: string;
  requestLarkAppId?: string;
  source?: 'schedule_creator' | 'failed_turn_recovery';
  taskId?: string;
  senderType?: 'user' | 'bot';
  botOwner?: {
    openId: string;
    unionId: string;
    email: string;
    source: 'bot_config';
  };
}

export function projectRemoteRunnerTrustedCaller(
  caller: RemoteRunnerTrustedCaller & Record<string, unknown>,
): RemoteRunnerTrustedCaller {
  let taskContinuation: RemoteRunnerTrustedCaller['taskContinuation'];
  if (caller.taskContinuation !== undefined) {
    const raw = record(caller.taskContinuation);
    const appId = nonEmptyString(raw?.appId, 256);
    const openId = nonEmptyString(raw?.openId, 256);
    const unionId = raw?.unionId === undefined ? undefined : nonEmptyString(raw.unionId, 256);
    const sourceSessionId = nonEmptyString(raw?.sourceSessionId, 256);
    const sourceTurnId = nonEmptyString(raw?.sourceTurnId, 256);
    if (!raw || caller.senderType !== 'bot' || appId !== caller.requestLarkAppId
      || !appId?.startsWith('cli_') || !ID_RE.test(appId)
      || !openId?.startsWith('ou_') || !ID_RE.test(openId)
      || (raw.unionId !== undefined && (!unionId?.startsWith('on_') || !ID_RE.test(unionId)))
      || !sourceSessionId || !ID_RE.test(sourceSessionId)
      || !sourceTurnId?.startsWith('om_') || !ID_RE.test(sourceTurnId)) {
      throw new Error('Invalid host task continuation for remote runner');
    }
    // Host-attested outbound context only. Never copy protected email or
    // arbitrary persisted fields; recovered provider events cannot mint it.
    taskContinuation = { appId, openId, ...(unionId ? { unionId } : {}), sourceSessionId, sourceTurnId };
  }
  let botOwner: RemoteRunnerTrustedCaller['botOwner'];
  if (caller.botOwner !== undefined) {
    const normalizedOwner = normalizeBotOwner(caller.botOwner);
    if (!normalizedOwner || caller.senderType !== 'bot') {
      throw new Error('Invalid host bot owner for remote runner');
    }
    botOwner = normalizedOwner;
  }
  return {
    ...(caller.requestUserOpenId ? { requestUserOpenId: caller.requestUserOpenId } : {}),
    ...(caller.requestUserUnionId ? { requestUserUnionId: caller.requestUserUnionId } : {}),
    ...(caller.requestLarkAppId ? { requestLarkAppId: caller.requestLarkAppId } : {}),
    ...(caller.source ? { source: caller.source } : {}),
    ...(caller.taskId ? { taskId: caller.taskId } : {}),
    ...(caller.senderType ? { senderType: caller.senderType } : {}),
    ...(botOwner ? { botOwner } : {}),
    ...(taskContinuation ? { taskContinuation } : {}),
  };
}

export interface RemoteRunnerRecoveredTurn {
  turnId: string;
  generation: number;
  dispatchAttempt?: number;
  startedAtMs?: number;
  trustedCaller?: RemoteRunnerTrustedCaller;
}

export type RemoteRunnerOutboundResponseKind = 'progress' | 'auxiliary' | 'final';
export type RemoteRunnerOutboundMention = 'none' | 'requester' | 'explicit';

export type RemoteRunnerOutboundImageMimeType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

/** `outbound_message_host_files`: a file the provider copied below
 * `<SESSION_DATA_DIR>/remote-outbound`; the host re-validates path, size and
 * digest before sending it. */
export interface RemoteRunnerOutboundHostFile {
  /** Relative to `<SESSION_DATA_DIR>/remote-outbound`, `/`-separated. */
  path: string;
  sizeBytes: number;
  sha256: string;
}

/** Inline transfer: bytes travel inside the outbound_message line. */
export interface RemoteRunnerOutboundInlineImage {
  name: string;
  mimeType: RemoteRunnerOutboundImageMimeType;
  dataBase64: string;
}

export interface RemoteRunnerOutboundHostFileImage {
  name: string;
  mimeType: RemoteRunnerOutboundImageMimeType;
  hostFile: RemoteRunnerOutboundHostFile;
}

export type RemoteRunnerOutboundImage =
  | RemoteRunnerOutboundInlineImage
  | RemoteRunnerOutboundHostFileImage;

export interface RemoteRunnerOutboundFile {
  name: string;
  hostFile: RemoteRunnerOutboundHostFile;
}

/** A message request emitted by a provider for the active turn. Routing is
 * intentionally absent: BotMux derives the only legal destination from the
 * authenticated session/turn that owns the backend. `final` additionally
 * requires bilateral `outbound_message_final` negotiation. */
export interface RemoteRunnerOutboundMessage {
  operationId: string;
  turnId: string;
  generation: number;
  content: string;
  responseKind: RemoteRunnerOutboundResponseKind;
  mention: RemoteRunnerOutboundMention;
  mentions?: string[];
  /** All inline or all host files, never mixed. */
  images?: RemoteRunnerOutboundImage[];
  /** Only with `outbound_message_host_files`; sent before the message card. */
  files?: RemoteRunnerOutboundFile[];
  /** Ask the ordinary host final-send path to remove the exact scheduled task
   * only after its final delivery is durably recorded. */
  scheduleRemoveSelf?: true;
}

export interface RemoteRunnerScheduleSelfCleanup {
  requested: true;
  taskId: string;
  removed: boolean;
  replay?: boolean;
  error?: string;
}

export type RemoteRunnerOutboundMessageResult =
  | {
      outcome: 'delivered';
      messageId: string;
      scheduleSelfCleanup?: RemoteRunnerScheduleSelfCleanup;
    }
  | {
      outcome: 'rejected' | 'unknown';
      code: string;
      message: string;
    };

export type RemoteRunnerSessionToolRequest =
  | {
      tool: 'history';
      limit?: number;
      scope?: 'session' | 'thread' | 'chat' | 'ambient';
      chatId?: string;
    } & HistoryReadFilterOptions
  | {
      tool: 'quoted';
      messageId: string;
      raw?: boolean;
      download?: boolean;
    }
  | { tool: 'bots.list' }
  | { tool: 'skill.list' }
  | { tool: 'skill.show'; name: string }
  | { tool: 'skill.read'; name: string; path: string }
  | { tool: 'skill.resources'; name: string }
  | { tool: 'schedule.list' }
  | {
      tool: 'schedule.add';
      schedule: string;
      prompt: string;
      name?: string;
      /** Optional target chat id; the daemon decides whether cross-chat scheduling is allowed. */
      chatId?: string;
      position?: 'top-level' | 'topic' | 'new-topic';
      bindSession?: boolean;
      followActive?: boolean;
      topicTitle?: string;
      silent?: boolean;
      model?: string;
      reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
      calendar?: string;
      calendarDayType?: 'workday' | 'restday';
    }
  | {
      tool: 'schedule.update';
      taskId: string;
      schedule?: string;
      prompt?: string;
      name?: string;
      chatId?: string;
      model?: string | null;
      silent?: boolean;
      calendar?: string | null;
      calendarDayType?: 'workday' | 'restday';
    }
  | {
      tool: 'schedule.remove' | 'schedule.pause';
      taskId: string;
    }
  | {
      tool: 'schedule.resume' | 'schedule.run';
      taskId: string;
    };

export interface RemoteRunnerSessionToolOperation {
  operationId: string;
  turnId: string;
  generation: number;
  request: RemoteRunnerSessionToolRequest;
  controllerOpenId?: string;
}

interface RemoteRunnerSessionToolAttachmentBase {
  placeholder: string;
  name: string;
  type: 'image' | 'file';
  mimeType?: string;
}

/** Inline transfer: bytes travel inside the session_tool_result line. */
export interface RemoteRunnerSessionToolInlineAttachment extends RemoteRunnerSessionToolAttachmentBase {
  dataBase64: string;
}

/** `session_tool_attachment_files`: the provider runs on the same host, so the
 * host hands over only a description of a file below its attachment root. The
 * provider re-validates the path, size and digest before copying the file into
 * the remote workspace so large files never enter the JSONL protocol line. */
export interface RemoteRunnerSessionToolHostFileAttachment extends RemoteRunnerSessionToolAttachmentBase {
  hostFile: {
    /** Relative to `<SESSION_DATA_DIR>/attachments`, `/`-separated. */
    path: string;
    sizeBytes: number;
    sha256: string;
  };
}

export type RemoteRunnerSessionToolAttachment =
  | RemoteRunnerSessionToolInlineAttachment
  | RemoteRunnerSessionToolHostFileAttachment;

/** How the host may return quoted attachments to the current provider. */
export interface RemoteRunnerSessionToolHostCapabilities {
  attachmentTransfer: 'inline' | 'host_file';
}

export type RemoteRunnerSessionToolResult =
  | {
      outcome: 'completed';
      exitCode: number;
      stdout: string;
      stderr: string;
      attachments?: RemoteRunnerSessionToolAttachment[];
    }
  | {
      outcome: 'rejected' | 'unknown';
      code: string;
      message: string;
    };

interface RemoteRunnerCommandBase {
  protocol: typeof REMOTE_RUNNER_PROTOCOL;
  version: typeof REMOTE_RUNNER_PROTOCOL_VERSION;
  requestId: string;
}

export type RemoteRunnerCommand =
  | (RemoteRunnerCommandBase & {
      type: 'hello';
      sessionId: string;
      requiredCapabilities: RemoteRunnerCapability[];
      /** Additive: providers that predate it ignore the field. */
      optionalCapabilities?: RemoteRunnerCapability[];
    })
  | (RemoteRunnerCommandBase & {
      type: 'start';
      sessionId: string;
      cwd: string;
      model?: string;
      modelBackendVariant?: 'standard' | 'max';
      reasoningEffort?: string;
    })
  | (RemoteRunnerCommandBase & {
      type: 'resume';
      sessionId: string;
      cwd: string;
      state: RemoteRunnerBackendState;
      /** `rebuild` means the prior remote resource was explicitly cancelled;
       * the provider must create a new generation before reporting ready.
       * `close-control` means the provider is only being rehydrated to run
       * `cancel`; it must not accept a model turn from that startup.
       * `orphan-reconcile` is stricter: `ready` is an authoritative proof that
       * the submitted turn's bound remote resource is already gone (or carries
       * an explicit `orphanReconciliation` verdict). */
      resumeMode?: 'reattach' | 'rebuild' | 'close-control' | 'orphan-reconcile';
      model?: string;
      modelBackendVariant?: 'standard' | 'max';
      reasoningEffort?: string;
    })
  | (RemoteRunnerCommandBase & {
      type: 'turn';
      turnId: string;
      content: string;
      dispatchAttempt?: number;
      trustedCaller?: RemoteRunnerTrustedCaller;
    })
  | (RemoteRunnerCommandBase & {
      type: 'turn_steer';
      /** Existing final-owning turn that must still be active. */
      turnId: string;
      /** Exact host ingress identity of this subordinate user input. */
      steerId: string;
      generation: number;
      content: string;
      dispatchAttempt?: number;
      trustedCaller?: RemoteRunnerTrustedCaller;
      /** Audit only, and only after `turn_steer_sender` was negotiated: the
       * open_id of whoever actually sent this steer. Never an identity to run
       * or authorize as — that stays `trustedCaller`. */
      steerSenderOpenId?: string;
    })
  | (RemoteRunnerCommandBase & {
      /** The final of `turnId` is durably handed off; the provider may drop it. */
      type: 'final_ack';
      turnId: string;
    })
  | (RemoteRunnerCommandBase & { type: 'cancel' })
  | (RemoteRunnerCommandBase & { type: 'detach' })
  | (RemoteRunnerCommandBase & { type: 'reattach' })
  | (RemoteRunnerCommandBase & { type: 'status' })
  | (RemoteRunnerCommandBase & {
      type: 'outbound_message_result';
      operationId: string;
      turnId: string;
      generation: number;
      result: RemoteRunnerOutboundMessageResult;
    })
  | (RemoteRunnerCommandBase & {
      type: 'session_tool_result';
      operationId: string;
      turnId: string;
      generation: number;
      result: RemoteRunnerSessionToolResult;
    })
  | (RemoteRunnerCommandBase & { type: 'terminal_input'; generation: number; data: string })
  | (RemoteRunnerCommandBase & { type: 'terminal_resize'; generation: number; cols: number; rows: number });

interface RemoteRunnerEventBase {
  protocol: typeof REMOTE_RUNNER_PROTOCOL;
  version: typeof REMOTE_RUNNER_PROTOCOL_VERSION;
}

export type RemoteRunnerStatus =
  | 'starting'
  | 'ready'
  | 'busy'
  | 'closed'
  | 'detached'
  | 'error';

export type RemoteRunnerEvent =
  | (RemoteRunnerEventBase & {
      type: 'hello';
      requestId: string;
      provider: string;
      /** Unknown valid names are retained so older BotMux clients remain
       * forward-compatible with additive provider capabilities. */
      capabilities: string[];
    })
  | (RemoteRunnerEventBase & {
      type: 'ready';
      requestId: string;
      state: RemoteRunnerBackendState;
      recoveredTurn?: RemoteRunnerRecoveredTurn;
      orphanReconciliation?: RemoteRunnerOrphanVerdict;
      /** Finals emitted earlier that no host has confirmed yet (`final_ack`). */
      pendingFinals?: RemoteRunnerPendingFinal[];
    })
  | (RemoteRunnerEventBase & {
      type: 'progress';
      turnId: string;
      content: string;
    })
  | (RemoteRunnerEventBase & {
      type: 'outbound_message';
      operationId: string;
      turnId: string;
      generation: number;
      content: string;
      responseKind: RemoteRunnerOutboundResponseKind;
      mention: RemoteRunnerOutboundMention;
      mentions?: string[];
      images?: RemoteRunnerOutboundImage[];
      files?: RemoteRunnerOutboundFile[];
      scheduleRemoveSelf?: true;
    })
  | (RemoteRunnerEventBase & {
      type: 'session_tool';
      operationId: string;
      turnId: string;
      generation: number;
      request: RemoteRunnerSessionToolRequest;
      /** Effective human Actor selected by a trusted provider policy for a
       * bot-authored schedule mutation. The host freezes all other scope. */
      controllerOpenId?: string;
    })
  | (RemoteRunnerEventBase & {
      type: 'final';
      turnId: string;
      content: string;
      state?: RemoteRunnerBackendState;
      /** Optional additive v1 field. Older BotMux versions safely ignore it. */
      usage?: RemoteRunnerUsageReport;
      /** Optional provider codes still unresolved when the turn completed. */
      unresolvedCredentialErrors?: string[];
    })
  | (RemoteRunnerEventBase & {
      type: 'failure';
      requestId?: string;
      turnId?: string;
      code: string;
      message: string;
      status: 'failed' | 'ambiguous' | 'cancelled';
      retryable: boolean;
    })
  | (RemoteRunnerEventBase & {
      /** Display-only startup milestone. It never acknowledges a turn. */
      type: 'startup_progress';
      stage: string;
      /** Present while a turn is preparing; absent during start/resume. */
      turnId?: string;
    })
  | (RemoteRunnerEventBase & {
      /** The accepted `turnId` is waiting on a slow model (`turn_notice`). */
      type: 'turn_notice';
      turnId: string;
      notice: RemoteRunnerTurnNotice;
    })
  | (RemoteRunnerEventBase & {
      type: 'external_actor_authorization_requested';
      turnId: string;
    })
  | (RemoteRunnerEventBase & {
      type: 'turn_cot';
      turnId: string;
      dispatchAttempt?: number;
      entries: RemoteRunnerTurnCotEntry[];
    })
  | (RemoteRunnerEventBase & {
      /** The accepted `turnId` just made a tool call of this kind (`turn_activity`). */
      type: 'turn_activity';
      turnId: string;
      kind: RemoteRunnerTurnActivityKind;
    })
  | (RemoteRunnerEventBase & {
      /** Latest plan/TODO snapshot for the accepted `turnId` (`turn_todos`). */
      type: 'turn_todos';
      turnId: string;
      todos: RemoteRunnerTurnTodos;
    })
  | (RemoteRunnerEventBase & {
      type: 'access_url';
      url: string;
    })
  | (RemoteRunnerEventBase & {
      type: 'lineage_changed';
      state: RemoteRunnerBackendState;
    })
  | (RemoteRunnerEventBase & {
      type: 'terminal_screen';
      generation: number;
      sequence: number;
      cols: number;
      rows: number;
      snapshot: string;
    })
  | (RemoteRunnerEventBase & {
      /** Bounded ANSI scrollback snapshot of the latest turn (`terminal_history`). */
      type: 'terminal_history';
      generation: number;
      cols: number;
      rows: number;
      capturedAtMs: number;
      gzipBase64: string;
    })
  | (RemoteRunnerEventBase & {
      type: 'status';
      requestId: string;
      status: RemoteRunnerStatus;
      state?: RemoteRunnerBackendState;
    });

const CAPABILITY_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const PROVIDER_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;
const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ERROR_CODE_RE = /^[a-z][a-z0-9._-]{0,127}$/;
const CLI_FLAG_SHAPED_VALUE_RE = /^-/;
// eslint-disable-next-line no-control-regex
const ASCII_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/;

export function isCliFlagShapedRemoteRunnerValue(value: string): boolean {
  return CLI_FLAG_SHAPED_VALUE_RE.test(value.trim());
}

export const MAX_REMOTE_RUNNER_OUTBOUND_MESSAGE_BYTES = 32 * 1024;
export const MAX_REMOTE_RUNNER_OUTBOUND_IMAGES = 4;
export const MAX_REMOTE_RUNNER_OUTBOUND_IMAGE_BYTES = 2 * 1024 * 1024;
/** Host-file transfer bounds: Lark accepts images up to 10 MiB and files up
 * to 30 MiB; one outbound message carries at most 100 MiB in total. */
export const MAX_REMOTE_RUNNER_OUTBOUND_HOST_IMAGES = 9;
export const MAX_REMOTE_RUNNER_OUTBOUND_HOST_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_REMOTE_RUNNER_OUTBOUND_FILES = 5;
export const MAX_REMOTE_RUNNER_OUTBOUND_FILE_BYTES = 30 * 1024 * 1024;
export const MAX_REMOTE_RUNNER_OUTBOUND_HOST_FILES_TOTAL_BYTES = 100 * 1024 * 1024;
export const MAX_REMOTE_RUNNER_OUTBOUND_HOST_FILE_PATH_BYTES = 4096;
const MAX_REMOTE_RUNNER_OUTBOUND_HOST_FILE_PATH_DEPTH = 32;
export const MAX_REMOTE_RUNNER_SESSION_TOOL_TEXT_BYTES = 512 * 1024;
export const MAX_REMOTE_RUNNER_SESSION_TOOL_ATTACHMENT_BYTES = 512 * 1024;
export const MAX_REMOTE_RUNNER_SESSION_TOOL_FILE_ATTACHMENT_BYTES = 50 * 1024 * 1024;
export const MAX_REMOTE_RUNNER_SESSION_TOOL_FILE_ATTACHMENTS_TOTAL_BYTES = 100 * 1024 * 1024;
const SENSITIVE_STATE_KEY_PARTS = [
  'token',
  'secret',
  'password',
  'cookie',
  'credential',
  'authorization',
  'privatekey',
  'accesskey',
] as const;

const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_REMOTE_RUNNER_STATE_JSON_NODES = 4096;

function exactEnum<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? value as T
    : undefined;
}

function isValidSkillName(value: string): boolean {
  return SKILL_NAME_RE.test(value)
    && value !== '.'
    && value !== '..'
    && !value.includes('..');
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function validJson(
  value: unknown,
  depth = 0,
  budget: { remaining: number } = { remaining: MAX_REMOTE_RUNNER_STATE_JSON_NODES },
): value is JsonValue {
  if (depth > 16 || budget.remaining <= 0) return false;
  budget.remaining -= 1;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(item => validJson(item, depth + 1, budget));
  const object = record(value);
  if (!object) return false;
  if (Object.getOwnPropertyNames(object).some(key => FORBIDDEN_JSON_KEYS.has(key))) {
    return false;
  }
  return Object.entries(object).every(([key, item]) => {
    const normalizedKey = key.replace(/[^a-z0-9]/gi, '').toLowerCase();
    return key.length <= 256
      && !FORBIDDEN_JSON_KEYS.has(key)
      && !SENSITIVE_STATE_KEY_PARTS.some(part => normalizedKey.includes(part))
      && validJson(item, depth + 1, budget);
  });
}

function nonEmptyString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return undefined;
  return trimmed;
}

function optionalId(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  const id = nonEmptyString(value, 256);
  return id && ID_RE.test(id) ? id : null;
}

const DNS_HOST_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function webTerminalUrl(value: unknown): string | undefined {
  const raw = nonEmptyString(value, 512);
  if (!raw) return undefined;
  let url: URL;
  try { url = new URL(raw); } catch { return undefined; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port
      || url.pathname !== '/' || url.search || url.hash
      || !DNS_HOST_RE.test(url.hostname)) {
    return undefined;
  }
  return url.toString();
}

/** Invalid or foreign web terminal data is dropped, never fatal: the session
 * keeps working with the snapshot terminal. */
function normalizeWebTerminal(value: unknown): RemoteRunnerWebTerminal | undefined {
  const raw = record(value);
  if (!raw || raw.kind !== 'ttyd') return undefined;
  const writeUrl = webTerminalUrl(raw.writeUrl);
  const readUrl = webTerminalUrl(raw.readUrl);
  if (!writeUrl || !readUrl || writeUrl === readUrl) return undefined;
  return { kind: 'ttyd', writeUrl, readUrl };
}

export function normalizeRemoteRunnerBackendState(
  value: unknown,
): RemoteRunnerBackendState | undefined {
  const raw = record(value);
  if (!raw || raw.version !== REMOTE_RUNNER_PROTOCOL_VERSION) return undefined;
  const provider = nonEmptyString(raw.provider, 64);
  if (!provider || !PROVIDER_RE.test(provider)) return undefined;
  if (!Number.isSafeInteger(raw.generation) || Number(raw.generation) < 0) return undefined;
  const remoteSessionId = optionalId(raw.remoteSessionId);
  const agentThreadId = optionalId(raw.agentThreadId);
  if (remoteSessionId === null || agentThreadId === null) return undefined;

  let providerState: JsonObject | undefined;
  if (raw.providerState !== undefined) {
    const candidate = record(raw.providerState);
    if (!candidate) return undefined;
    let serialized: string;
    try {
      serialized = JSON.stringify(candidate);
    } catch {
      return undefined;
    }
    if (typeof serialized !== 'string'
        || Buffer.byteLength(serialized, 'utf8') > MAX_REMOTE_RUNNER_STATE_BYTES) {
      return undefined;
    }
    if (!validJson(candidate, 0, { remaining: MAX_REMOTE_RUNNER_STATE_JSON_NODES })) {
      return undefined;
    }
    providerState = candidate as JsonObject;
  }
  const webTerminal = remoteSessionId ? normalizeWebTerminal(raw.webTerminal) : undefined;

  return {
    version: REMOTE_RUNNER_PROTOCOL_VERSION,
    provider,
    generation: Number(raw.generation),
    ...(remoteSessionId ? { remoteSessionId } : {}),
    ...(agentThreadId ? { agentThreadId } : {}),
    ...(providerState ? { providerState } : {}),
    ...(webTerminal ? { webTerminal } : {}),
  };
}

/**
 * Which remote lineage a state names: provider, generation, remote session,
 * and agent thread. Two states with the same key point at the same remote
 * resources even when their JSON differs (key order after persistence, a
 * re-normalized or dropped web terminal, provider bookkeeping).
 */
export function remoteRunnerLineageKey(value: unknown): string {
  const state = normalizeRemoteRunnerBackendState(value);
  return JSON.stringify(state
    ? [state.provider, state.generation, state.remoteSessionId ?? null, state.agentThreadId ?? null]
    : null);
}

function validBase(raw: Record<string, unknown>): boolean {
  return raw.protocol === REMOTE_RUNNER_PROTOCOL
    && raw.version === REMOTE_RUNNER_PROTOCOL_VERSION;
}

function requestId(raw: Record<string, unknown>): string | undefined {
  const value = nonEmptyString(raw.requestId, 128);
  return value && REQUEST_ID_RE.test(value) ? value : undefined;
}

function stateField(raw: Record<string, unknown>): RemoteRunnerBackendState | undefined | null {
  if (raw.state === undefined) return undefined;
  return normalizeRemoteRunnerBackendState(raw.state) ?? null;
}

function nonNegativeInteger(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : undefined;
}

function normalizeBotOwner(value: unknown): RemoteRunnerTrustedCaller['botOwner'] | undefined | null {
  if (value === undefined) return undefined;
  const raw = record(value);
  const openId = nonEmptyString(raw?.openId, 256);
  const unionId = nonEmptyString(raw?.unionId, 256);
  const email = nonEmptyString(raw?.email, 320)?.toLowerCase();
  if (!raw || !openId?.startsWith('ou_') || !ID_RE.test(openId)
      || !unionId?.startsWith('on_') || !ID_RE.test(unionId)
      || !email || !email.includes('@') || ASCII_CONTROL_RE.test(email)
      || raw.source !== 'bot_config') return null;
  return { openId, unionId, email, source: 'bot_config' };
}

function normalizeRecoveredTurn(value: unknown): RemoteRunnerRecoveredTurn | undefined {
  const raw = record(value);
  if (!raw) return undefined;
  const turnId = nonEmptyString(raw.turnId, 256);
  const generation = nonNegativeInteger(raw.generation);
  const dispatchAttempt = raw.dispatchAttempt === undefined
    ? undefined
    : nonNegativeInteger(raw.dispatchAttempt);
  const startedAtMs = raw.startedAtMs === undefined
    ? undefined
    : nonNegativeInteger(raw.startedAtMs);
  if (!turnId || !ID_RE.test(turnId) || generation === undefined
      || (raw.dispatchAttempt !== undefined && dispatchAttempt === undefined)
      || (raw.startedAtMs !== undefined && startedAtMs === undefined)) return undefined;

  let trustedCaller: RemoteRunnerTrustedCaller | undefined;
  if (raw.trustedCaller !== undefined) {
    const caller = record(raw.trustedCaller);
    const openId = nonEmptyString(caller?.requestUserOpenId, 256);
    const appId = nonEmptyString(caller?.requestLarkAppId, 256);
    const senderType = exactEnum(caller?.senderType, ['user', 'bot'] as const);
    const botOwner = normalizeBotOwner(caller?.botOwner);
    if (!caller || !openId || !ID_RE.test(openId)
      || !appId || !ID_RE.test(appId)
      || !senderType
      || botOwner === null || (botOwner !== undefined && senderType !== 'bot')) {
      return undefined;
    }
    // botOwner is host-attested: the daemon mints it only for an outbound turn
    // command after roster + Contact API verification. A provider reporting it
    // back inside recoveredTurn cannot be the source of truth, so the field is
    // validated above (malformed shapes still reject the event) but never
    // carried into the recovered caller. The next outbound turn command sends a
    // freshly attested owner; host-side authorization never reads the field.
    trustedCaller = {
      requestUserOpenId: openId,
      requestLarkAppId: appId,
      senderType,
    };
  }
  return {
    turnId,
    generation,
    ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
    ...(trustedCaller ? { trustedCaller } : {}),
  };
}

function normalizeTokenPair(value: unknown): { in: number; out: number } | undefined {
  const raw = record(value);
  if (!raw) return undefined;
  const input = nonNegativeInteger(raw.in);
  const output = nonNegativeInteger(raw.out);
  if (input === undefined || output === undefined) return undefined;
  return { in: input, out: output };
}

/** Cumulative tokens: the in/out pair plus optional cache counters. A cache
 *  counter that is present must be a non-negative integer no larger than `in`;
 *  otherwise the whole snapshot is rejected, like any other malformed metric. */
function normalizeCumulativeTokens(value: unknown): RemoteRunnerUsageSnapshot['tokens'] | undefined {
  const tokens: RemoteRunnerUsageSnapshot['tokens'] | undefined = normalizeTokenPair(value);
  if (!tokens) return undefined;
  const raw = record(value)!;
  for (const key of ['cacheReadTokens', 'cacheCreateTokens'] as const) {
    if (raw[key] === undefined) continue;
    const count = nonNegativeInteger(raw[key]);
    if (count === undefined || count > tokens.in) return undefined;
    tokens[key] = count;
  }
  return tokens;
}

export function normalizeRemoteRunnerUsageReport(
  value: unknown,
): RemoteRunnerUsageReport | undefined {
  const raw = record(value);
  if (!raw) return undefined;
  const generation = nonNegativeInteger(raw.generation);
  const snapshotRaw = record(raw.snapshot);
  if (generation === undefined || !snapshotRaw) return undefined;

  let context: RemoteRunnerUsageSnapshot['context'];
  if (snapshotRaw.context === null) {
    context = null;
  } else {
    const contextRaw = record(snapshotRaw.context);
    const usedTokens = nonNegativeInteger(contextRaw?.usedTokens);
    if (!contextRaw || usedTokens === undefined) return undefined;
    const windowTokens = contextRaw.windowTokens === undefined
      ? undefined
      : nonNegativeInteger(contextRaw.windowTokens);
    if (contextRaw.windowTokens !== undefined
        && (windowTokens === undefined || windowTokens === 0)) return undefined;
    const percentUsed = contextRaw.percentUsed;
    if (percentUsed !== undefined
        && (typeof percentUsed !== 'number'
          || !Number.isFinite(percentUsed)
          || percentUsed < 0
          || percentUsed > 100)) return undefined;
    context = {
      usedTokens,
      ...(windowTokens !== undefined ? { windowTokens } : {}),
      ...(percentUsed !== undefined ? { percentUsed } : {}),
    };
  }

  let tokens: RemoteRunnerUsageSnapshot['tokens'];
  if (snapshotRaw.tokens === null) {
    tokens = null;
  } else {
    tokens = normalizeCumulativeTokens(snapshotRaw.tokens) ?? null;
    if (tokens === null) return undefined;
  }

  let turnTokens: RemoteRunnerUsageSnapshot['turnTokens'];
  if (snapshotRaw.turnTokens === null) {
    turnTokens = null;
  } else if (snapshotRaw.turnTokens !== undefined) {
    turnTokens = normalizeTokenPair(snapshotRaw.turnTokens);
    if (!turnTokens) return undefined;
  }

  const model = snapshotRaw.model === undefined
    ? undefined
    : nonEmptyString(snapshotRaw.model, 256);
  const attributionModel = snapshotRaw.attributionModel === undefined
    ? undefined
    : nonEmptyString(snapshotRaw.attributionModel, 256);
  if (snapshotRaw.attributionModel !== undefined && !attributionModel) return undefined;
  const modelAttributionIncomplete = snapshotRaw.modelAttributionIncomplete;
  if (modelAttributionIncomplete !== undefined && typeof modelAttributionIncomplete !== 'boolean') {
    return undefined;
  }
  const reasoningEffort = snapshotRaw.reasoningEffort === undefined
    ? undefined
    : nonEmptyString(snapshotRaw.reasoningEffort, 64);
  const modelBackendVariant = snapshotRaw.modelBackendVariant === undefined
    ? undefined
    : nonEmptyString(snapshotRaw.modelBackendVariant, 64);
  if ((snapshotRaw.model !== undefined && !model)
      || (snapshotRaw.reasoningEffort !== undefined && !reasoningEffort)
      || (snapshotRaw.modelBackendVariant !== undefined && !modelBackendVariant)) {
    return undefined;
  }

  const credits = snapshotRaw.credits;
  if (credits !== undefined
      && (typeof credits !== 'number'
        || !Number.isFinite(credits)
        || credits < 0)) {
    return undefined;
  }

  return {
    generation,
    snapshot: {
      context,
      tokens,
      ...(turnTokens !== undefined ? { turnTokens } : {}),
      ...(model ? { model } : {}),
      ...(attributionModel ? { attributionModel } : {}),
      ...(modelAttributionIncomplete === true ? { modelAttributionIncomplete: true } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(modelBackendVariant ? { modelBackendVariant } : {}),
      ...(credits !== undefined && credits > 0 ? { credits } : {}),
    },
  };
}

/** Preserve host-observed model history in the durable usage report. A switch
 * makes the cumulative snapshot unsuitable for single-model cost estimation.
 * Compute generations may change while native cumulative tokens continue, so
 * history is inherited across generations only when every token bucket is
 * monotonic; a regression proves a reset and starts a new attribution history. */
export function withRemoteRunnerModelAttribution(
  current: RemoteRunnerUsageReport,
  prior: RemoteRunnerUsageReport | undefined,
  effectiveModel: string | undefined,
): RemoteRunnerUsageReport {
  const sameGeneration = prior?.generation === current.generation;
  const before = prior?.snapshot.tokens;
  const after = current.snapshot.tokens;
  const continuousAcrossGeneration = !!prior && !sameGeneration && !!before && !!after
    && after.in >= before.in && after.out >= before.out
    && (after.cacheReadTokens ?? 0) >= (before.cacheReadTokens ?? 0)
    && (after.cacheCreateTokens ?? 0) >= (before.cacheCreateTokens ?? 0);
  const continuousHistory = sameGeneration || continuousAcrossGeneration;
  const previousModel = continuousHistory
    ? prior?.snapshot.attributionModel ?? prior?.snapshot.model : undefined;
  const currentModel = effectiveModel ?? current.snapshot.attributionModel ?? current.snapshot.model;
  const inheritedIncomplete = continuousHistory && prior?.snapshot.modelAttributionIncomplete === true;
  const modelSwitched = !!(previousModel && currentModel && previousModel !== currentModel);
  const modelAttributionIncomplete = inheritedIncomplete || modelSwitched
    || current.snapshot.modelAttributionIncomplete === true;
  const attributionModel = currentModel ?? previousModel;
  if (!modelAttributionIncomplete && attributionModel === current.snapshot.attributionModel) return current;
  return {
    ...current,
    snapshot: {
      ...current.snapshot,
      ...(attributionModel ? { attributionModel } : {}),
      ...(modelAttributionIncomplete ? { modelAttributionIncomplete: true } : {}),
    },
  };
}

function hasExactKeys(raw: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(raw).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length
    && actual.every((key, index) => key === expected[index]);
}

function boundedUtf8String(value: unknown, maxBytes: number, trim = false): string | undefined {
  if (typeof value !== 'string' || value.includes('\0')) return undefined;
  const normalized = trim ? value.trim() : value;
  if (!normalized.trim() || Buffer.byteLength(normalized, 'utf8') > maxBytes) return undefined;
  return normalized;
}

const SCHEDULE_TASK_ID_RE = /^[0-9a-f]{8}$/;
const LARK_OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{1,160}$/;

/** `turn_steer.steerSenderOpenId` as the host may send it: a bare Lark
 * open_id, untrimmed. Anything else is left out of the command. */
export function normalizeRemoteRunnerSteerSenderOpenId(value: unknown): string | undefined {
  return typeof value === 'string' && LARK_OPEN_ID_RE.test(value) ? value : undefined;
}

const SCHEDULE_REASONING_EFFORTS = [
  'low', 'medium', 'high', 'xhigh', 'max', 'ultra',
] as const;

const OUTBOUND_IMAGE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,122}\.(?:png|jpe?g|gif|webp)$/i;
const OUTBOUND_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
] as const);

function detectedImageMime(content: Buffer): RemoteRunnerOutboundImage['mimeType'] | undefined {
  if (content.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'image/png';
  }
  if (content.length >= 3 && content[0] === 0xff && content[1] === 0xd8 && content[2] === 0xff) {
    return 'image/jpeg';
  }
  if (content.subarray(0, 6).toString('ascii') === 'GIF87a'
      || content.subarray(0, 6).toString('ascii') === 'GIF89a') {
    return 'image/gif';
  }
  if (content.subarray(0, 4).toString('ascii') === 'RIFF'
      && content.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return undefined;
}

function imageNameMatchesMime(name: string, mimeType: string): boolean {
  const extension = name.toLowerCase().split('.').pop();
  if (mimeType === 'image/png') return extension === 'png';
  if (mimeType === 'image/jpeg') return extension === 'jpg' || extension === 'jpeg';
  if (mimeType === 'image/gif') return extension === 'gif';
  if (mimeType === 'image/webp') return extension === 'webp';
  return false;
}

function normalizeRemoteRunnerOutboundInlineImages(
  value: unknown[],
): RemoteRunnerOutboundInlineImage[] | undefined {
  if (value.length > MAX_REMOTE_RUNNER_OUTBOUND_IMAGES) return undefined;
  const images: RemoteRunnerOutboundInlineImage[] = [];
  const names = new Set<string>();
  let totalBytes = 0;
  for (const item of value) {
    const raw = record(item);
    if (!raw || !hasExactKeys(raw, ['name', 'mimeType', 'dataBase64'])) return undefined;
    const name = nonEmptyString(raw.name, 160);
    const mimeType = raw.mimeType;
    const dataBase64 = raw.dataBase64;
    if (!name || !OUTBOUND_IMAGE_NAME_RE.test(name) || names.has(name)
        || typeof mimeType !== 'string' || !OUTBOUND_IMAGE_MIME_TYPES.has(mimeType)
        || !imageNameMatchesMime(name, mimeType)
        || typeof dataBase64 !== 'string'
        || dataBase64.length > Math.ceil(MAX_REMOTE_RUNNER_OUTBOUND_IMAGE_BYTES / 3) * 4 + 4) {
      return undefined;
    }
    const content = Buffer.from(dataBase64, 'base64');
    if (content.length === 0 || content.toString('base64') !== dataBase64
        || detectedImageMime(content) !== mimeType) return undefined;
    totalBytes += content.length;
    if (totalBytes > MAX_REMOTE_RUNNER_OUTBOUND_IMAGE_BYTES) return undefined;
    names.add(name);
    images.push({
      name,
      mimeType: mimeType as RemoteRunnerOutboundImageMimeType,
      dataBase64,
    });
  }
  return images;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
// eslint-disable-next-line no-control-regex
const OUTBOUND_FILE_NAME_FORBIDDEN_RE = /[\u0000-\u001f\u007f/\\]/;

/** File names are shown to people in chat, so anything printable is fine
 * except path separators; at most 128 UTF-8 bytes and no leading dot. */
export function isValidRemoteRunnerOutboundFileName(name: string): boolean {
  return name.length > 0
    && Buffer.byteLength(name, 'utf8') <= 128
    && !name.startsWith('.')
    && name.trim() === name
    && !OUTBOUND_FILE_NAME_FORBIDDEN_RE.test(name);
}

/** `path` is relative to `<SESSION_DATA_DIR>/remote-outbound`; absolute
 * paths, `.`, `..` and empty segments are refused here and again on open. */
export function remoteRunnerOutboundHostFilePathParts(path: string): string[] | undefined {
  if (!path || path.startsWith('/') || path.includes('\\')
      || ASCII_CONTROL_RE.test(path)
      || WINDOWS_DRIVE_PREFIX_RE.test(path)
      || Buffer.byteLength(path, 'utf8') > MAX_REMOTE_RUNNER_OUTBOUND_HOST_FILE_PATH_BYTES) {
    return undefined;
  }
  const parts = path.split('/');
  if (parts.length > MAX_REMOTE_RUNNER_OUTBOUND_HOST_FILE_PATH_DEPTH
      || parts.some(part => part === '' || part === '.' || part === '..'
        || Buffer.byteLength(part, 'utf8') > 255)) {
    return undefined;
  }
  return parts;
}

function normalizeRemoteRunnerOutboundHostFile(
  value: unknown,
  maxBytes: number,
): RemoteRunnerOutboundHostFile | undefined {
  const raw = record(value);
  if (!raw || !hasExactKeys(raw, ['path', 'sizeBytes', 'sha256'])) return undefined;
  const { path, sizeBytes, sha256 } = raw;
  if (typeof path !== 'string' || !remoteRunnerOutboundHostFilePathParts(path)
      || !Number.isSafeInteger(sizeBytes) || Number(sizeBytes) <= 0
      || Number(sizeBytes) > maxBytes
      || typeof sha256 !== 'string' || !SHA256_HEX_RE.test(sha256)) {
    return undefined;
  }
  return { path, sizeBytes: Number(sizeBytes), sha256 };
}

function normalizeRemoteRunnerOutboundHostFileImages(
  value: unknown[],
): RemoteRunnerOutboundHostFileImage[] | undefined {
  if (value.length > MAX_REMOTE_RUNNER_OUTBOUND_HOST_IMAGES) return undefined;
  const images: RemoteRunnerOutboundHostFileImage[] = [];
  const names = new Set<string>();
  for (const item of value) {
    const raw = record(item);
    if (!raw || !hasExactKeys(raw, ['name', 'mimeType', 'hostFile'])) return undefined;
    const name = nonEmptyString(raw.name, 160);
    const mimeType = raw.mimeType;
    const hostFile = normalizeRemoteRunnerOutboundHostFile(
      raw.hostFile,
      MAX_REMOTE_RUNNER_OUTBOUND_HOST_IMAGE_BYTES,
    );
    if (!name || !OUTBOUND_IMAGE_NAME_RE.test(name) || names.has(name)
        || typeof mimeType !== 'string' || !OUTBOUND_IMAGE_MIME_TYPES.has(mimeType)
        || !imageNameMatchesMime(name, mimeType)
        || !hostFile) {
      return undefined;
    }
    names.add(name);
    images.push({ name, mimeType: mimeType as RemoteRunnerOutboundImageMimeType, hostFile });
  }
  return images;
}

function normalizeRemoteRunnerOutboundImages(
  value: unknown,
): RemoteRunnerOutboundImage[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return undefined;
  const first = record(value[0]);
  return first && 'hostFile' in first
    ? normalizeRemoteRunnerOutboundHostFileImages(value)
    : normalizeRemoteRunnerOutboundInlineImages(value);
}

function normalizeRemoteRunnerOutboundFiles(
  value: unknown,
): RemoteRunnerOutboundFile[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length === 0
      || value.length > MAX_REMOTE_RUNNER_OUTBOUND_FILES) return undefined;
  const files: RemoteRunnerOutboundFile[] = [];
  const names = new Set<string>();
  for (const item of value) {
    const raw = record(item);
    if (!raw || !hasExactKeys(raw, ['name', 'hostFile'])) return undefined;
    const name = raw.name;
    const hostFile = normalizeRemoteRunnerOutboundHostFile(
      raw.hostFile,
      MAX_REMOTE_RUNNER_OUTBOUND_FILE_BYTES,
    );
    if (typeof name !== 'string' || !isValidRemoteRunnerOutboundFileName(name)
        || names.has(name) || !hostFile) {
      return undefined;
    }
    names.add(name);
    files.push({ name, hostFile });
  }
  return files;
}

/** True when the message moves bytes as Host files. */
export function remoteRunnerOutboundUsesHostFiles(
  message: Pick<RemoteRunnerOutboundMessage, 'images' | 'files'>,
): boolean {
  return (message.files?.length ?? 0) > 0
    || (message.images ?? []).some(image => 'hostFile' in image);
}

export function normalizeRemoteRunnerSessionToolRequest(
  value: unknown,
): RemoteRunnerSessionToolRequest | undefined {
  const raw = record(value);
  if (!raw || typeof raw.tool !== 'string') return undefined;

  if (raw.tool === 'history') {
    const allowed = new Set(['tool', 'limit', 'scope', 'chatId', 'withCardJson', 'view', 'query', 'types', 'since', 'until']);
    if (Object.keys(raw).some(key => !allowed.has(key))) return undefined;
    const limit = raw.limit === undefined ? undefined : nonNegativeInteger(raw.limit);
    if (raw.limit !== undefined && (limit === undefined || limit < 1 || limit > 100)) {
      return undefined;
    }
    const scope = raw.scope === undefined
      ? undefined
      : exactEnum(raw.scope, ['session', 'thread', 'chat', 'ambient'] as const);
    if (raw.scope !== undefined && !scope) {
      return undefined;
    }
    const chatId = raw.chatId === undefined ? undefined : boundedUtf8String(raw.chatId, 160, true);
    if (raw.chatId !== undefined && (!chatId || !/^oc_[A-Za-z0-9_-]{1,128}$/.test(chatId))) {
      return undefined;
    }
    const filters = normalizeHistoryReadFilters(raw);
    if (!filters) return undefined;
    return {
      tool: 'history',
      ...(limit !== undefined ? { limit } : {}),
      ...(scope !== undefined ? { scope } : {}),
      ...(chatId !== undefined ? { chatId } : {}),
      ...filters,
    };
  }

  if (raw.tool === 'quoted') {
    const allowed = new Set(['tool', 'messageId', 'raw', 'download']);
    if (Object.keys(raw).some(key => !allowed.has(key))) return undefined;
    const messageId = nonEmptyString(raw.messageId, 256);
    if (!messageId || !/^om_[A-Za-z0-9_-]+$/.test(messageId)) return undefined;
    if (raw.raw !== undefined && typeof raw.raw !== 'boolean') return undefined;
    if (raw.download !== undefined && typeof raw.download !== 'boolean') return undefined;
    return {
      tool: 'quoted',
      messageId,
      ...(raw.raw !== undefined ? { raw: raw.raw } : {}),
      ...(raw.download !== undefined ? { download: raw.download } : {}),
    };
  }

  if (raw.tool === 'bots.list' || raw.tool === 'skill.list') {
    return hasExactKeys(raw, ['tool']) ? { tool: raw.tool } : undefined;
  }

  if (raw.tool === 'skill.show' || raw.tool === 'skill.resources') {
    if (!hasExactKeys(raw, ['tool', 'name'])
        || typeof raw.name !== 'string' || ASCII_CONTROL_RE.test(raw.name)) {
      return undefined;
    }
    const name = nonEmptyString(raw.name, 128);
    if (!name || !isValidSkillName(name)) return undefined;
    return { tool: raw.tool, name };
  }

  if (raw.tool === 'skill.read') {
    if (!hasExactKeys(raw, ['tool', 'name', 'path'])
        || typeof raw.name !== 'string' || ASCII_CONTROL_RE.test(raw.name)
        || typeof raw.path !== 'string' || ASCII_CONTROL_RE.test(raw.path)) {
      return undefined;
    }
    const name = nonEmptyString(raw.name, 128);
    const path = nonEmptyString(raw.path, 1024);
    if (!name || !isValidSkillName(name) || !path) {
      return undefined;
    }
    const normalizedPath = path.replace(/\\/g, '/');
    const parts = normalizedPath.split('/');
    if (normalizedPath.startsWith('/')
        || WINDOWS_DRIVE_PREFIX_RE.test(normalizedPath)
        || isCliFlagShapedRemoteRunnerValue(normalizedPath)
        || parts.some(part => !part || part === '.' || part === '..')) {
      return undefined;
    }
    return { tool: 'skill.read', name, path: normalizedPath };
  }

  if (raw.tool === 'schedule.list') {
    return hasExactKeys(raw, ['tool']) ? { tool: 'schedule.list' } : undefined;
  }

  if (raw.tool === 'schedule.add') {
    const allowed = new Set([
      'tool', 'schedule', 'prompt', 'name', 'chatId', 'position', 'bindSession', 'followActive',
      'topicTitle', 'silent', 'model', 'reasoningEffort', 'calendar',
      'calendarDayType',
    ]);
    if (Object.keys(raw).some(key => !allowed.has(key))) return undefined;
    const schedule = boundedUtf8String(raw.schedule, 512, true);
    const prompt = boundedUtf8String(raw.prompt, 32 * 1024);
    const name = raw.name === undefined ? undefined : boundedUtf8String(raw.name, 512, true);
    const chatId = raw.chatId === undefined ? undefined : boundedUtf8String(raw.chatId, 160, true);
    const position = raw.position === undefined
      ? undefined
      : exactEnum(raw.position, ['top-level', 'topic', 'new-topic'] as const);
    const topicTitle = raw.topicTitle === undefined
      ? undefined
      : boundedUtf8String(raw.topicTitle, 1024, true);
    const model = raw.model === undefined ? undefined : boundedUtf8String(raw.model, 256, true);
    const calendar = raw.calendar === undefined
      ? undefined
      : boundedUtf8String(raw.calendar, 256, true);
    const reasoningEffort = raw.reasoningEffort === undefined
      ? undefined
      : exactEnum(raw.reasoningEffort, SCHEDULE_REASONING_EFFORTS);
    const calendarDayType = raw.calendarDayType === undefined
      ? undefined
      : exactEnum(raw.calendarDayType, ['workday', 'restday'] as const);
    if (!schedule || !prompt
      || (raw.name !== undefined && !name)
      || (raw.chatId !== undefined && (!chatId || !/^oc_[A-Za-z0-9_-]{1,128}$/.test(chatId)))
      || (raw.position !== undefined && !position)
      || (raw.bindSession !== undefined && typeof raw.bindSession !== 'boolean')
      || (raw.followActive !== undefined && typeof raw.followActive !== 'boolean')
      || (raw.topicTitle !== undefined && !topicTitle)
      || (raw.silent !== undefined && typeof raw.silent !== 'boolean')
      || (raw.model !== undefined && (!model || !ID_RE.test(model)))
      || (raw.reasoningEffort !== undefined && !reasoningEffort)
      || (raw.calendar !== undefined && !calendar)
      || (raw.calendarDayType !== undefined && !calendarDayType)) {
      return undefined;
    }
    const resolvedPosition = position ?? 'top-level';
    if (raw.bindSession === true && resolvedPosition !== 'topic') return undefined;
    if (raw.bindSession === true && raw.followActive === true) return undefined;
    if (raw.followActive === true && resolvedPosition !== 'topic') return undefined;
    if (topicTitle && resolvedPosition !== 'new-topic') return undefined;
    if (topicTitle && Array.from(topicTitle).length > 200) return undefined;
    // A topic in another group cannot be named from here; only its top level or a new topic.
    if (chatId && resolvedPosition === 'topic') return undefined;
    return {
      tool: 'schedule.add',
      schedule,
      prompt,
      ...(name ? { name } : {}),
      ...(chatId ? { chatId } : {}),
      ...(position ? { position } : {}),
      ...(raw.bindSession !== undefined ? { bindSession: raw.bindSession } : {}),
      ...(raw.followActive !== undefined ? { followActive: raw.followActive } : {}),
      ...(topicTitle ? { topicTitle } : {}),
      ...(raw.silent !== undefined ? { silent: raw.silent } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(calendar ? { calendar } : {}),
      ...(calendarDayType ? { calendarDayType } : {}),
    };
  }

  if (raw.tool === 'schedule.update') {
    const allowed = new Set([
      'tool', 'taskId', 'schedule', 'prompt', 'name', 'chatId', 'model', 'silent',
      'calendar', 'calendarDayType',
    ]);
    if (Object.keys(raw).some(key => !allowed.has(key))) return undefined;
    const taskId = boundedUtf8String(raw.taskId, 8, true);
    const schedule = raw.schedule === undefined ? undefined : boundedUtf8String(raw.schedule, 512, true);
    const prompt = raw.prompt === undefined ? undefined : boundedUtf8String(raw.prompt, 32 * 1024);
    const name = raw.name === undefined ? undefined : boundedUtf8String(raw.name, 512, true);
    const chatId = raw.chatId === undefined ? undefined : boundedUtf8String(raw.chatId, 160, true);
    const model = raw.model === undefined || raw.model === null
      ? raw.model
      : boundedUtf8String(raw.model, 256, true);
    const calendar = raw.calendar === undefined || raw.calendar === null
      ? raw.calendar
      : boundedUtf8String(raw.calendar, 256, true);
    const calendarDayType = raw.calendarDayType === undefined
      ? undefined
      : exactEnum(raw.calendarDayType, ['workday', 'restday'] as const);
    if (!taskId || !SCHEDULE_TASK_ID_RE.test(taskId)
      || (raw.schedule !== undefined && !schedule)
      || (raw.prompt !== undefined && !prompt)
      || (raw.name !== undefined && !name)
      || (raw.chatId !== undefined && (!chatId || !/^oc_[A-Za-z0-9_-]{1,128}$/.test(chatId)))
      || (raw.model !== undefined && raw.model !== null && (!model || !ID_RE.test(model)))
      || (raw.silent !== undefined && typeof raw.silent !== 'boolean')
      || (raw.calendar !== undefined && raw.calendar !== null && !calendar)
      || (raw.calendarDayType !== undefined && !calendarDayType)
      || (schedule === undefined && prompt === undefined && name === undefined
        && chatId === undefined && raw.model === undefined && raw.silent === undefined
        && raw.calendar === undefined && calendarDayType === undefined)) {
      return undefined;
    }
    return {
      tool: 'schedule.update',
      taskId,
      ...(schedule !== undefined ? { schedule } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(chatId !== undefined ? { chatId } : {}),
      ...(raw.model !== undefined ? { model: model as string | null } : {}),
      ...(raw.silent !== undefined ? { silent: raw.silent } : {}),
      ...(raw.calendar !== undefined ? { calendar: calendar as string | null } : {}),
      ...(calendarDayType ? { calendarDayType } : {}),
    };
  }

  if (raw.tool === 'schedule.remove' || raw.tool === 'schedule.pause'
      || raw.tool === 'schedule.resume' || raw.tool === 'schedule.run') {
    const taskId = boundedUtf8String(raw.taskId, 8, true);
    if (!hasExactKeys(raw, ['tool', 'taskId']) || !taskId
      || (!SCHEDULE_TASK_ID_RE.test(taskId)
        && !(taskId === 'self' && (raw.tool === 'schedule.remove' || raw.tool === 'schedule.pause')))) {
      return undefined;
    }
    return { tool: raw.tool, taskId };
  }

  return undefined;
}

const MAX_TURN_COT_BYTES = 64 * 1024;
// Backstop for common accidental leaks. Providers must still redact before sending.
const COT_CREDENTIAL = /\bbearer\s+\S|\b(?:authorization|cookie|password|passwd|api[_-]?key|(?:access[_-]?)?token|secret)\b["']?\s*[:=]\s*\S|--(?:password|token|api-key)\s+\S|-----BEGIN [A-Z ]*PRIVATE KEY-----/i;

function publicCotString(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && !COT_CREDENTIAL.test(value)
    && !/[\x00-\x08\x0b\x0c\x0e-\x1f]|<\/?[a-z][^>]*>|!\[/i.test(value);
}

function validCotEntry(value: unknown): value is RemoteRunnerTurnCotEntry {
  const entry = record(value);
  if (!entry || typeof entry.id !== 'string' || !ID_RE.test(entry.id)) return false;
  switch (entry.kind) {
    case 'thinking':
      return hasExactKeys(entry, ['kind', 'id', 'text']) && publicCotString(entry.text, 2000) && !!entry.text.trim();
    case 'tool_call':
      return publicCotString(entry.name, 120) && !!entry.name.trim()
        && (hasExactKeys(entry, ['kind', 'id', 'name'])
          || (hasExactKeys(entry, ['kind', 'id', 'name', 'subject']) && publicCotString(entry.subject, 300)));
    case 'tool_result':
      return hasExactKeys(entry, ['kind', 'id'])
        || (hasExactKeys(entry, ['kind', 'id', 'result']) && publicCotString(entry.result, 2000));
    default:
      return false;
  }
}

function validCotSnapshot(entries: unknown): entries is RemoteRunnerTurnCotEntry[] {
  if (!Array.isArray(entries) || entries.length > 128) return false;
  const calls = new Set<string>();
  const pending = new Set<string>();
  for (const entry of entries) {
    if (!validCotEntry(entry)) return false;
    if (entry.kind === 'tool_call') {
      if (calls.has(entry.id)) return false;
      calls.add(entry.id);
      pending.add(entry.id);
    } else if (entry.kind === 'tool_result' && !pending.delete(entry.id)) {
      return false;
    }
  }
  return true;
}

export function parseRemoteRunnerEvent(value: unknown): RemoteRunnerEvent | undefined {
  const raw = record(value);
  if (!raw || !validBase(raw) || typeof raw.type !== 'string') return undefined;

  if (raw.type === 'hello') {
    const id = requestId(raw);
    const provider = nonEmptyString(raw.provider, 64);
    if (!id || !provider || !PROVIDER_RE.test(provider) || !Array.isArray(raw.capabilities)) {
      return undefined;
    }
    const capabilities = raw.capabilities.map(item => nonEmptyString(item, 64));
    if (capabilities.some(item => !item || !CAPABILITY_RE.test(item))
        || new Set(capabilities).size !== capabilities.length) {
      return undefined;
    }
    return { protocol: REMOTE_RUNNER_PROTOCOL, version: REMOTE_RUNNER_PROTOCOL_VERSION,
      type: 'hello', requestId: id, provider, capabilities: capabilities as string[] };
  }

  if (raw.type === 'ready' || raw.type === 'lineage_changed') {
    const state = normalizeRemoteRunnerBackendState(raw.state);
    if (!state) return undefined;
    if (raw.type === 'ready') {
      const id = requestId(raw);
      const recoveredTurn = raw.recoveredTurn === undefined
        ? undefined
        : normalizeRecoveredTurn(raw.recoveredTurn);
      if (!id || (raw.recoveredTurn !== undefined && !recoveredTurn)) return undefined;
      const orphanReconciliation = raw.orphanReconciliation === undefined
        ? undefined
        : normalizeRemoteRunnerOrphanVerdict(raw.orphanReconciliation);
      if (raw.orphanReconciliation !== undefined && !orphanReconciliation) return undefined;
      const pendingFinals = raw.pendingFinals === undefined
        ? undefined
        : normalizePendingFinals(raw.pendingFinals);
      if (raw.pendingFinals !== undefined && !pendingFinals) return undefined;
      return { protocol: REMOTE_RUNNER_PROTOCOL, version: REMOTE_RUNNER_PROTOCOL_VERSION,
        type: 'ready', requestId: id, state,
        ...(recoveredTurn ? { recoveredTurn } : {}),
        ...(orphanReconciliation ? { orphanReconciliation } : {}),
        ...(pendingFinals ? { pendingFinals } : {}) };
    }
    return { protocol: REMOTE_RUNNER_PROTOCOL, version: REMOTE_RUNNER_PROTOCOL_VERSION,
      type: 'lineage_changed', state };
  }

  if (raw.type === 'progress' || raw.type === 'final') {
    const turnId = nonEmptyString(raw.turnId, 256);
    if (!turnId || !ID_RE.test(turnId) || typeof raw.content !== 'string') return undefined;
    if (raw.type === 'progress') {
      return { protocol: REMOTE_RUNNER_PROTOCOL, version: REMOTE_RUNNER_PROTOCOL_VERSION,
        type: 'progress', turnId, content: raw.content };
    }
    const state = stateField(raw);
    if (state === null) return undefined;
    const usage = raw.usage === undefined
      ? undefined
      : normalizeRemoteRunnerUsageReport(raw.usage);
    if (raw.usage !== undefined && !usage) return undefined;
    const unresolvedCredentialErrors = Array.isArray(raw.unresolvedCredentialErrors)
      ? raw.unresolvedCredentialErrors.slice(0, 16).filter(
        (code): code is string => typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code),
      ) : [];
    return { protocol: REMOTE_RUNNER_PROTOCOL, version: REMOTE_RUNNER_PROTOCOL_VERSION,
      type: 'final', turnId, content: raw.content,
      ...(state ? { state } : {}), ...(usage ? { usage } : {}),
      ...(unresolvedCredentialErrors.length ? { unresolvedCredentialErrors } : {}) };
  }

  if (raw.type === 'outbound_message') {
    const operationId = nonEmptyString(raw.operationId, 256);
    const turnId = nonEmptyString(raw.turnId, 256);
    const images = normalizeRemoteRunnerOutboundImages(raw.images);
    const files = normalizeRemoteRunnerOutboundFiles(raw.files);
    const hostFileBytes = [
      ...(images ?? []).flatMap(image => ('hostFile' in image ? [image.hostFile.sizeBytes] : [])),
      ...(files ?? []).map(file => file.hostFile.sizeBytes),
    ].reduce((total, size) => total + size, 0);
    const mentions = raw.mentions === undefined
      ? []
      : (Array.isArray(raw.mentions)
        && raw.mentions.length > 0
        && raw.mentions.every(value => (
          typeof value === 'string'
          && value.trim() !== ''
          && !ASCII_CONTROL_RE.test(value)
          && !isCliFlagShapedRemoteRunnerValue(value)
        ))
        && Buffer.byteLength(raw.mentions.join('\0'), 'utf8')
          <= MAX_REMOTE_RUNNER_OUTBOUND_MESSAGE_BYTES
        ? raw.mentions as string[]
        : undefined);
    const responseKind = exactEnum(raw.responseKind, ['progress', 'auxiliary', 'final'] as const);
    const mention = exactEnum(raw.mention, ['none', 'requester', 'explicit'] as const);
    const mentionShapeValid = mention === 'explicit'
      ? mentions !== undefined && mentions.length > 0
      : mention !== undefined && raw.mentions === undefined;
    const scheduleRemoveSelf = raw.scheduleRemoveSelf === true
      ? true
      : raw.scheduleRemoveSelf === undefined
        ? undefined
        : null;
    if (!operationId || !ID_RE.test(operationId)
        || !turnId || !ID_RE.test(turnId)
        || !Number.isSafeInteger(raw.generation) || Number(raw.generation) < 0
        || typeof raw.content !== 'string'
        || !raw.content.trim()
        || Buffer.byteLength(raw.content, 'utf8') > MAX_REMOTE_RUNNER_OUTBOUND_MESSAGE_BYTES
        || !responseKind
        || !mention
        || !mentionShapeValid
        || scheduleRemoveSelf === null
        || (scheduleRemoveSelf === true && responseKind !== 'final')
        || images === undefined
        || files === undefined
        // Files only travel as Host files, so they never mix with inline images.
        || (files.length > 0 && images.some(image => !('hostFile' in image)))
        || hostFileBytes > MAX_REMOTE_RUNNER_OUTBOUND_HOST_FILES_TOTAL_BYTES) {
      return undefined;
    }
    return {
      protocol: REMOTE_RUNNER_PROTOCOL,
      version: REMOTE_RUNNER_PROTOCOL_VERSION,
      type: 'outbound_message',
      operationId,
      turnId,
      generation: Number(raw.generation),
      content: raw.content,
      responseKind,
      mention,
      ...(mention === 'explicit' ? { mentions } : {}),
      ...(images.length ? { images } : {}),
      ...(files.length ? { files } : {}),
      ...(scheduleRemoveSelf ? { scheduleRemoveSelf } : {}),
    };
  }

  if (raw.type === 'session_tool') {
    const operationId = nonEmptyString(raw.operationId, 256);
    const turnId = nonEmptyString(raw.turnId, 256);
    const request = normalizeRemoteRunnerSessionToolRequest(raw.request);
    const controllerOpenId = raw.controllerOpenId === undefined
      ? undefined
      : nonEmptyString(raw.controllerOpenId, 163);
    if (!operationId || !ID_RE.test(operationId)
        || !turnId || !ID_RE.test(turnId)
        || !Number.isSafeInteger(raw.generation) || Number(raw.generation) < 0
        || (raw.controllerOpenId !== undefined
          && (!controllerOpenId || !LARK_OPEN_ID_RE.test(controllerOpenId)))
        || !request) {
      return undefined;
    }
    return {
      protocol: REMOTE_RUNNER_PROTOCOL,
      version: REMOTE_RUNNER_PROTOCOL_VERSION,
      type: 'session_tool',
      operationId,
      turnId,
      generation: Number(raw.generation),
      request,
      ...(controllerOpenId ? { controllerOpenId } : {}),
    };
  }

  if (raw.type === 'failure') {
    const id = raw.requestId === undefined ? undefined : requestId(raw);
    const turnId = raw.turnId === undefined ? undefined : nonEmptyString(raw.turnId, 256);
    const code = nonEmptyString(raw.code, 128);
    const message = nonEmptyString(raw.message, 4096);
    const status = exactEnum(raw.status, ['failed', 'ambiguous', 'cancelled'] as const);
    if ((raw.requestId !== undefined && !id)
        || (raw.turnId !== undefined && (!turnId || !ID_RE.test(turnId)))
        || !code || !ERROR_CODE_RE.test(code) || !message
        || !status
        || typeof raw.retryable !== 'boolean') return undefined;
    return {
      protocol: REMOTE_RUNNER_PROTOCOL,
      version: REMOTE_RUNNER_PROTOCOL_VERSION,
      type: 'failure',
      ...(id ? { requestId: id } : {}),
      ...(turnId ? { turnId } : {}),
      code,
      message,
      status,
      retryable: raw.retryable,
    };
  }

  if (raw.type === 'startup_progress') {
    const stage = typeof raw.stage === 'string' && STARTUP_STAGE_RE.test(raw.stage) ? raw.stage : undefined;
    const turnId = raw.turnId === undefined ? undefined : nonEmptyString(raw.turnId, 256);
    if (!stage || (raw.turnId !== undefined && (!turnId || !ID_RE.test(turnId)))) return undefined;
    return { protocol: REMOTE_RUNNER_PROTOCOL, version: REMOTE_RUNNER_PROTOCOL_VERSION,
      type: 'startup_progress', stage, ...(turnId ? { turnId } : {}) };
  }

  if (raw.type === 'turn_notice') {
    const turnId = nonEmptyString(raw.turnId, 256);
    if (!turnId || !ID_RE.test(turnId)
        || !(REMOTE_RUNNER_TURN_NOTICES as readonly unknown[]).includes(raw.notice)) {
      return undefined;
    }
    return { protocol: REMOTE_RUNNER_PROTOCOL, version: REMOTE_RUNNER_PROTOCOL_VERSION,
      type: 'turn_notice', turnId, notice: raw.notice as RemoteRunnerTurnNotice };
  }

  if (raw.type === 'external_actor_authorization_requested') {
    const turnId = nonEmptyString(raw.turnId, 256);
    if (!turnId || !ID_RE.test(turnId)) return undefined;
    return { protocol: REMOTE_RUNNER_PROTOCOL, version: REMOTE_RUNNER_PROTOCOL_VERSION,
      type: 'external_actor_authorization_requested', turnId };
  }

  if (raw.type === 'turn_cot') {
    const { turnId, entries } = raw;
    const dispatchAttempt = nonNegativeInteger(raw.dispatchAttempt);
    if (typeof turnId !== 'string' || !ID_RE.test(turnId)
        || (raw.dispatchAttempt !== undefined && dispatchAttempt === undefined)
        || !validCotSnapshot(entries) || Buffer.byteLength(JSON.stringify(entries)) > MAX_TURN_COT_BYTES) return undefined;
    return { protocol: REMOTE_RUNNER_PROTOCOL, version: REMOTE_RUNNER_PROTOCOL_VERSION,
      type: 'turn_cot', turnId, entries, ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}) };
  }

  if (raw.type === 'turn_activity') {
    const turnId = nonEmptyString(raw.turnId, 256);
    if (!turnId || !ID_RE.test(turnId)
        || !(REMOTE_RUNNER_TURN_ACTIVITY_KINDS as readonly unknown[]).includes(raw.kind)) {
      return undefined;
    }
    return { protocol: REMOTE_RUNNER_PROTOCOL, version: REMOTE_RUNNER_PROTOCOL_VERSION,
      type: 'turn_activity', turnId, kind: raw.kind as RemoteRunnerTurnActivityKind };
  }

  if (raw.type === 'turn_todos') {
    const turnId = nonEmptyString(raw.turnId, 256);
    const todos = normalizeRemoteRunnerTurnTodos(raw.todos);
    if (!turnId || !ID_RE.test(turnId) || !todos) {
      return undefined;
    }
    return { protocol: REMOTE_RUNNER_PROTOCOL, version: REMOTE_RUNNER_PROTOCOL_VERSION,
      type: 'turn_todos', turnId, todos };
  }

  if (raw.type === 'access_url') {
    if (typeof raw.url !== 'string' || ASCII_CONTROL_RE.test(raw.url)) return undefined;
    const url = nonEmptyString(raw.url, 4096);
    if (!url) return undefined;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return undefined;
    }
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
        || parsed.username || parsed.password) {
      return undefined;
    }
    return {
      protocol: REMOTE_RUNNER_PROTOCOL,
      version: REMOTE_RUNNER_PROTOCOL_VERSION,
      type: 'access_url',
      url: parsed.toString(),
    };
  }

  if (raw.type === 'terminal_screen') {
    if (!Number.isSafeInteger(raw.generation) || Number(raw.generation) < 0
        || !Number.isSafeInteger(raw.sequence) || Number(raw.sequence) < 0
        || !Number.isSafeInteger(raw.cols) || Number(raw.cols) < 1 || Number(raw.cols) > 1000
        || !Number.isSafeInteger(raw.rows) || Number(raw.rows) < 1 || Number(raw.rows) > 1000
        || typeof raw.snapshot !== 'string'
        || Buffer.byteLength(raw.snapshot, 'utf8') > MAX_REMOTE_RUNNER_LINE_BYTES) {
      return undefined;
    }
    return {
      protocol: REMOTE_RUNNER_PROTOCOL,
      version: REMOTE_RUNNER_PROTOCOL_VERSION,
      type: 'terminal_screen',
      generation: Number(raw.generation),
      sequence: Number(raw.sequence),
      cols: Number(raw.cols),
      rows: Number(raw.rows),
      snapshot: raw.snapshot,
    };
  }

  if (raw.type === 'terminal_history') {
    for (const key of Object.keys(raw)) {
      if (key !== 'protocol' && key !== 'version' && key !== 'type'
          && key !== 'generation' && key !== 'cols' && key !== 'rows'
          && key !== 'capturedAtMs' && key !== 'gzipBase64') {
        return undefined;
      }
    }
    const normalized = normalizeRemoteRunnerTerminalHistorySnapshot(raw);
    if (!normalized) return undefined;
    return {
      protocol: REMOTE_RUNNER_PROTOCOL,
      version: REMOTE_RUNNER_PROTOCOL_VERSION,
      type: 'terminal_history',
      ...normalized,
    };
  }

  if (raw.type === 'status') {
    const id = requestId(raw);
    const status = exactEnum(raw.status, ['starting', 'ready', 'busy', 'closed', 'detached', 'error'] as const);
    if (!id || !status) {
      return undefined;
    }
    const state = stateField(raw);
    if (state === null) return undefined;
    return {
      protocol: REMOTE_RUNNER_PROTOCOL,
      version: REMOTE_RUNNER_PROTOCOL_VERSION,
      type: 'status',
      requestId: id,
      status,
      ...(state ? { state } : {}),
    };
  }

  return undefined;
}

export function parseRemoteRunnerEventLine(line: string): RemoteRunnerEvent | undefined;
export function parseRemoteRunnerEventLine(line: string, classifyDisplay: true): RemoteRunnerEvent | 'invalid_turn_cot' | undefined;
export function parseRemoteRunnerEventLine(line: string, classifyDisplay = false): RemoteRunnerEvent | 'invalid_turn_cot' | undefined {
  const bytes = Buffer.byteLength(line, 'utf8');
  if (bytes > MAX_REMOTE_RUNNER_LINE_BYTES) return undefined;
  try {
    const raw = record(JSON.parse(line));
    if (raw?.type === 'turn_cot' && validBase(raw)) {
      const event = bytes <= MAX_TURN_COT_BYTES ? parseRemoteRunnerEvent(raw) : undefined;
      return event ?? (classifyDisplay ? 'invalid_turn_cot' : undefined);
    }
    return parseRemoteRunnerEvent(raw);
  } catch {
    return undefined;
  }
}

export function encodeRemoteRunnerCommand(command: RemoteRunnerCommand): string {
  return `${JSON.stringify(command)}\n`;
}

export function remoteRunnerCommand<T extends RemoteRunnerCommand['type']>(
  type: T,
  body: Omit<Extract<RemoteRunnerCommand, { type: T }>, 'protocol' | 'version' | 'type'>,
): Extract<RemoteRunnerCommand, { type: T }> {
  return {
    protocol: REMOTE_RUNNER_PROTOCOL,
    version: REMOTE_RUNNER_PROTOCOL_VERSION,
    type,
    ...body,
  } as Extract<RemoteRunnerCommand, { type: T }>;
}
