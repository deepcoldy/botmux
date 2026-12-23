import { normalizeSessionWaiting, type SessionWaiting } from '../core/session-wait-state.js';

// Canonical worker/session observe projection.
//
// The `botmux observe` CLI uses this shape as the single, machine-readable fact
// source about a botmux session's runtime. CLI output resolves through the same
// normalizer so command code does not re-derive liveness/turn/phase/queued from
// raw SessionRow fields.
//
// The normalizer is pure: it takes a raw daemon `SessionRow` (from
// GET /api/sessions{,/:id}) plus an observation timestamp and emits an
// `ObserveSession`. Probe failures never fall back to older cached facts —
// callers surface an envelope with `probe.status !== 'ok'` and no sessions,
// or (for session-level lookups) an `ObserveSession` whose `probe.status` is
// `not_found`/`unauthorized`/`unreachable`.
//
// Design intent:
// - liveness only asserts `alive`/`closed` when we can prove it. `dormant`
//   (cap-suspended, park, or persisted-active with unproven teardown) maps to
//   `not_running` — the CLI worker is not resident but the on-disk transcript
//   is resumable. Anything unrecognized is `unknown`.
// - phase is always `unknown`: idle-detector only publishes screen-derived
//   working/idle edges, which are not a reliable thinking/tool/input source.
// - queued is the legacy parked-session flag, not the execution-capacity queue.
//   executionCapacity carries the daemon's separate durable projection; count
//   waiting_for_capacity sessions there without filtering dormant sessions.
// - queue exposes per-session pending entry queue state: `{ status: 'known',
//   pendingCount, oldestEnqueuedAt }` when proven from live worker telemetry,
//   or `{ status: 'unknown', pendingCount: 'unknown', oldestEnqueuedAt: 'unknown' }`
//   when unavailable — never synthesizing 0.
// - rawStatus/raw fields let diagnostics keep the original SessionRow view
//   without any consumer re-inferring canonical fields.

import {
  deriveSessionTaskStatus,
  type NeedsYouReason,
  type SessionTaskKind,
} from '../core/session-task-status.js';
import { normalizeExecutionActivity, type ExecutionActivity } from '../core/execution-activity.js';
import {
  normalizeSessionQueueState,
  UNKNOWN_SESSION_QUEUE_STATE,
  type SessionQueueState,
} from '../core/session-queue-state.js';

export const OBSERVE_SCHEMA_VERSION = 1 as const;

export type ObserveLiveness = 'alive' | 'not_running' | 'closed' | 'unknown';

export type ObserveTurn =
  | 'working'
  | 'idle'
  | 'starting'
  | 'analyzing'
  | 'limited'
  | 'stalled'
  | 'interrupted'
  | 'unknown';

export type ObservePhase = 'unknown';

export type ObserveQueued = boolean | 'unknown';
export type ObserveQueueState = SessionQueueState;
export const UNKNOWN_OBSERVE_QUEUE_STATE: ObserveQueueState = UNKNOWN_SESSION_QUEUE_STATE;
/** JSON consumers must compare these with `=== true` / `=== false`; truthiness
 *  treats the string `'unknown'` as true and turns unknown facts into false
 *  positives. */
export type ObserveBoolean = boolean | 'unknown';

export type ObserveProbeStatus =
  | 'ok'
  | 'unauthorized'
  | 'unreachable'
  | 'not_found'
  | 'daemon_offline'
  /** 指定的 Bot 不在本机 bots.json 里（多半在 federation 的另一台机器上）。
   *  本机观察不到它，不代表它离线。 */
  | 'not_hosted_here';

export interface ObserveProbe {
  status: ObserveProbeStatus;
  source: 'daemon-ipc';
  larkAppId?: string;
  error?: string;
}

/** How full the session's context is right now. The whole block is absent
 *  when it cannot be proven — never 0, never inferred from a model name.
 *  - `usedTokens`: prompt size of the LATEST request (not a cumulative total),
 *    or `0` for ratio-only measurements when `percentUsed` is reported natively.
 *  - `windowTokens`: the CLI's own reported window; null when unknown.
 *  - `percentUsed`: native context occupancy percentage (0–100) for CLIs that
 *    report ratio-only occupancy without exposing token counts (e.g. Qoder hosted models).
 *  - `compactions`: how many times the context was compacted; null = unknown.
 *  - `measuredAt`: epoch ms of the native measurement (or file-mtime bound).
 *  - `source`: 'claude-transcript' | 'codex-rollout' | 'atomcode-index' | 'qoder-jsonl' | 'minimax-sqlite' | 'kimi-wire' | 'pi-jsonl' | 'traex-jsonl'. */
export interface ObserveContext {
  usedTokens: number;
  windowTokens: number | null;
  percentUsed?: number;
  compactions: number | null;
  measuredAt: number;
  source: string;
}

/** Task status from `deriveSessionTaskStatus()` (core/session-task-status.ts),
 *  the same derivation the Dashboard board, table and decision board use.
 *  Only fields that apply to `kind` are present:
 *  - needs_you: `reason`, optional `detail` (raise reason or error code) and `at`;
 *  - working: optional `busySinceAt`;
 *  - delivered: `at` and optional `summary` (first line of the final reply);
 *  - unfinished: `remaining` open TODOs;
 *  - closed: optional `at` (closedAt). */
export interface ObserveTask {
  kind: SessionTaskKind;
  reason?: NeedsYouReason;
  detail?: string;
  at?: number;
  busySinceAt?: number;
  summary?: string;
  background?: number;
  remaining?: number;
}

export interface ObserveSession {
  /** Capacity responsibility is independent of CLI liveness and legacy queued.
   * Missing means unavailable, not an empty queue. Never exposes owner tokens. */
  executionCapacity?: {
    phase: string;
    held: boolean;
    pendingInputs: number;
    queuedAt?: number;
    /** Position recorded on enqueue, not a live FIFO rank: scheduling is fair
     * across initiators. Present only while waiting for capacity. */
    enqueuePosition?: number;
    reason?: string;
  };
  waiting?: SessionWaiting;
  executionActivity?: ExecutionActivity;
  schemaVersion: typeof OBSERVE_SCHEMA_VERSION;
  observedAt: number;
  probe: ObserveProbe;
  identity: {
    sessionId: string;
    larkAppId?: string;
    chatId?: string;
    chatType?: 'group' | 'p2p';
    rootMessageId?: string;
    scope?: 'thread' | 'chat';
    threadId?: string;
    botName?: string;
    feishuChatLink?: string;
    feishuThreadLink?: string;
  };
  cli: {
    id?: string;
    runtimeId?: string;
    runtimeDisplayName?: string;
    version?: string;
    instanceId?: string;
  };
  backend: {
    type?: string;
    sessionName?: string;
    /** boolean | 'unknown'; use strict equality, never truthiness. */
    adopted: ObserveBoolean;
    workerPid?: number;
    adoptCliPid?: number;
  };
  liveness: ObserveLiveness;
  turn: ObserveTurn;
  phase: ObservePhase;
  queued: ObserveQueued;
  /** Per-session pending input queue state. Reports `unknown` (never `0`)
   *  whenever queue telemetry is unavailable (failed probe, closed/parked
   *  session, unreported worker, or older daemon). Dormant sessions stay unknown
   *  except for a daemon-owned pendingRepo opening whose count is explicit. */
  queue: ObserveQueueState;
  /** True while a live worker owns input its CLI has not accepted yet. This is
   * orthogonal to `queued`, which retains its parked-session/liveness meaning. */
  inputPending?: boolean;
  /** True only while an active/dormant session holds an unsettled durable
   *  queued-activation journal awaiting adapter submission ACK. Omitted when
   *  inactive, closed, or probe failed. */
  queuedActivationPending?: boolean;
  /** Count of same-anchor turns currently buffered behind the queued-activation
   *  gate. Omitted when 0, closed, or probe failed. */
  queuedActivationTailCount?: number;
  /** Background tasks still running after the main turn ended (alive sessions
   *  only). Absent is not proof of zero. */
  backgroundTaskCount?: number;
  pendingRepo?: boolean;
  tuiPromptActive?: boolean;
  attention?: { kind: string; reason: string; at: number };
  lastActivityAt?: number;
  workingDirectory?: string;
  /** boolean | 'unknown'; use strict equality, never truthiness. */
  parkedOrSuspended: ObserveBoolean;
  /** boolean | 'unknown'; use strict equality, never truthiness. */
  closed: ObserveBoolean;
  /** Closed sessions only: a new message in the topic resumes this session
   *  (true) or starts a fresh one (false, see resumeBlockedReason). */
  resumable?: boolean;
  resumeBlockedReason?: string;
  /** How this session relates to an earlier closed one in the same topic:
   *  resumed it, or started fresh (and why). Absent for a first session. */
  continuity?: { mode: string; previousSessionId?: string; reason?: string; at?: string };
  /** Present only for a single-session probe (`--session`) of a supported CLI
   *  session (Claude Code, Codex, AtomCode, Qoder CLI, MiniMax, Kimi, Pi, TraeX)
   *  whose transcript has a usable measurement; bulk listings skip transcript
   *  scans and therefore never carry it. */
  context?: ObserveContext;
  /** Cumulative provider credit consumption (e.g. Qoder hosted subscription
   *  models), present only when reported for a single-session probe and > 0. */
  credits?: number;
  /** Present only when requested (`--include-task`) and the daemon answered
   *  with a known runtime status. */
  task?: ObserveTask;
  /** Opt-in only; never included in the raw session row or a bulk listing. */
  terminalTail?: { status: 'ok'; lines: string[] } | { status: 'unavailable' };
  rawStatus?: string;
  raw?: unknown;
}

export interface ObserveDaemonEnvelope {
  larkAppId?: string;
  probe: ObserveProbe;
  sessions: ObserveSession[];
}

export interface ObserveSnapshot {
  schemaVersion: typeof OBSERVE_SCHEMA_VERSION;
  observedAt: number;
  daemons: ObserveDaemonEnvelope[];
}

const ROW_TURN_STATUSES = new Set<ObserveTurn>([
  'working',
  'idle',
  'starting',
  'analyzing',
  'limited',
  'stalled',
  'interrupted',
]);

const ROW_RUNTIME_STATUSES = new Set<string>([
  ...ROW_TURN_STATUSES,
  'dormant',
  'closed',
]);

function positiveFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function validPercentUsed(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100
    ? value
    : undefined;
}

/** Validate the daemon-computed `contextUsage` field. Anything short of a fully
 *  well-formed measurement drops the whole block (no partial/zeroed fallback).
 *  Ratio-only measurements (`usedTokens === 0` with a valid finite `percentUsed`
 *  in [0, 100], e.g. Qoder hosted models) are preserved; token-based rows with
 *  `usedTokens <= 0` and no valid `percentUsed` are still dropped. */
function normalizeContext(raw: unknown): ObserveContext | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const c = raw as Record<string, unknown>;
  const positiveUsedTokens = positiveFinite(c.usedTokens);
  const percentUsed = validPercentUsed(c.percentUsed);
  const usedTokens = positiveUsedTokens !== undefined
    ? positiveUsedTokens
    : (c.usedTokens === 0 && percentUsed !== undefined ? 0 : undefined);
  const measuredAt = positiveFinite(c.measuredAt);
  if (usedTokens === undefined || measuredAt === undefined) return undefined;
  if (typeof c.source !== 'string' || !c.source) return undefined;
  const windowTokens = positiveFinite(c.windowTokens) ?? null;
  const compactions = typeof c.compactions === 'number' && Number.isInteger(c.compactions) && c.compactions >= 0
    ? c.compactions
    : null;
  return {
    usedTokens,
    windowTokens,
    // percentUsed is the ratio-only channel: attach it only for the admitted
    // usedTokens===0 measurement. Token rows keep their historical shape even
    // if a wire row carries a percent, so this IPC boundary enforces the same
    // contract as buildContextUsage (HELP_TEXT: percent only without token count).
    ...(usedTokens === 0 && percentUsed !== undefined ? { percentUsed } : {}),
    compactions,
    measuredAt,
    source: c.source,
  };
}

/** Project the shared task-status derivation; no re-derivation here. */
export function observeTaskFromRow(row: RawSessionRow, now: number): ObserveTask {
  const status = deriveSessionTaskStatus(row, now);
  switch (status.kind) {
    case 'needs_you':
      return {
        kind: status.kind,
        reason: status.reason,
        ...(status.detail ? { detail: status.detail } : {}),
        ...(status.at !== undefined ? { at: status.at } : {}),
      };
    case 'working':
      return { kind: status.kind, ...(status.since !== undefined ? { busySinceAt: status.since } : {}) };
    case 'delivered':
      return {
        kind: status.kind,
        at: status.at,
        ...(status.summary ? { summary: status.summary } : {}),
        ...(status.background !== undefined ? { background: status.background } : {}),
      };
    case 'unfinished':
      return { kind: status.kind, remaining: status.remaining };
    case 'closed':
      return { kind: status.kind, ...(status.at !== undefined ? { at: status.at } : {}) };
    case 'idle':
      return { kind: status.kind };
  }
}

/** `--active` / `--since`: not closed, and either resident or active within the window. */
export function isRecentlyActiveObserveSession(session: ObserveSession, cutoff: number): boolean {
  if (session.closed === true) return false;
  if (session.executionCapacity?.held || session.executionCapacity?.phase === 'waiting_for_capacity') return true;
  if (session.liveness === 'alive') return true;
  return session.lastActivityAt !== undefined && session.lastActivityAt >= cutoff;
}

/**
 * Normalize a raw daemon SessionRow (whatever shape `GET /api/sessions` emits)
 * into the canonical ObserveSession. Never inspects live processes, backends,
 * or transcripts — the daemon has already resolved that on our behalf, and any
 * downstream re-derivation would defeat the "single fact source" contract.
 *
 * `probe` defaults to `{status:'ok', source:'daemon-ipc'}` because the input
 * is by definition the daemon's already-computed row. Session-level failure
 * modes (`not_found`) are set by the caller before this normalizer runs on a
 * synthesized minimal row.
 */
export function normalizeSessionRow(
  row: RawSessionRow,
  options: { observedAt: number; probe?: ObserveProbe; includeRaw?: boolean; includeTask?: boolean },
): ObserveSession {
  const probe = options.probe ?? { status: 'ok', source: 'daemon-ipc' };
  const hasRuntimeFacts = probe.status === 'ok';
  // Non-ok rows reach this normalizer only in defensive/test paths. Production
  // fetch failures are emitted by synthesizeMissingSession(), so preserving
  // durable identity here must not be read as a currently reachable failure row.
  const status = typeof row.status === 'string' ? row.status : undefined;
  const hasKnownStatus = hasRuntimeFacts && status !== undefined && ROW_RUNTIME_STATUSES.has(status);
  const closed: ObserveBoolean = hasKnownStatus ? status === 'closed' : 'unknown';
  const dormant = status === 'dormant';
  const queuedFlag = row.queued;
  const queued: ObserveQueued = hasRuntimeFacts && typeof queuedFlag === 'boolean' ? queuedFlag : 'unknown';

  const liveness: ObserveLiveness = !hasRuntimeFacts
    ? 'unknown'
    : closed === true
    ? 'closed'
    : dormant || queued === true
      ? 'not_running'
      : status && ROW_TURN_STATUSES.has(status as ObserveTurn)
        ? 'alive'
        : 'unknown';

  const turn: ObserveTurn = !hasRuntimeFacts || closed === true || dormant
    ? 'unknown'
    : queued === true
      ? 'idle'
      : status && ROW_TURN_STATUSES.has(status as ObserveTurn)
        ? (status as ObserveTurn)
        : 'unknown';

  const identity: ObserveSession['identity'] = { sessionId: String(row.sessionId ?? '') };
  if (typeof row.larkAppId === 'string' && row.larkAppId) identity.larkAppId = row.larkAppId;
  if (typeof row.chatId === 'string' && row.chatId) identity.chatId = row.chatId;
  if (row.chatType === 'group' || row.chatType === 'p2p') identity.chatType = row.chatType;
  if (typeof row.rootMessageId === 'string' && row.rootMessageId) identity.rootMessageId = row.rootMessageId;
  if (row.scope === 'thread' || row.scope === 'chat') identity.scope = row.scope;
  if (typeof row.threadId === 'string' && row.threadId) identity.threadId = row.threadId;
  if (typeof row.botName === 'string' && row.botName) identity.botName = row.botName;
  if (typeof row.feishuChatLink === 'string' && row.feishuChatLink) identity.feishuChatLink = row.feishuChatLink;
  if (typeof row.feishuThreadLink === 'string' && row.feishuThreadLink) identity.feishuThreadLink = row.feishuThreadLink;

  const cli: ObserveSession['cli'] = {};
  // Durable CLI identity is a persisted fact stamped at spawn time. It stays
  // meaningful even when the daemon probe fails (unauthorized/unreachable/
  // not_found/daemon_offline) — masking it would erase identity we can still
  // prove. Only truly realtime status (workerPid, adoption liveness) is gated
  // behind hasRuntimeFacts below.
  if (typeof row.cliId === 'string' && row.cliId && row.cliId !== 'unknown') cli.id = row.cliId;
  if (typeof row.runtimeId === 'string' && row.runtimeId) cli.runtimeId = row.runtimeId;
  if (typeof row.runtimeDisplayName === 'string' && row.runtimeDisplayName) {
    cli.runtimeDisplayName = row.runtimeDisplayName;
  }
  if (typeof row.cliVersion === 'string' && row.cliVersion) cli.version = row.cliVersion;
  if (typeof row.cliInstanceId === 'string' && row.cliInstanceId) cli.instanceId = row.cliInstanceId;

  const backend: ObserveSession['backend'] = {
    adopted: hasRuntimeFacts && typeof row.adopt === 'boolean' ? row.adopt : 'unknown',
  };
  // backend.type and backend.sessionName are durable identity: they identify
  // the persisted host multiplexer the session is bound to, not its liveness.
  if (typeof row.backendType === 'string' && row.backendType) backend.type = row.backendType;
  if (typeof row.backendSessionName === 'string' && row.backendSessionName) {
    backend.sessionName = row.backendSessionName;
  }
  // workerPid / adoptCliPid describe an actively running process — realtime.
  if (hasRuntimeFacts && typeof row.workerPid === 'number' && Number.isFinite(row.workerPid)) {
    backend.workerPid = row.workerPid;
  }
  if (hasRuntimeFacts && typeof row.adoptCliPid === 'number' && Number.isFinite(row.adoptCliPid)) {
    backend.adoptCliPid = row.adoptCliPid;
  }

  // Pending-repo input is daemon-owned and can be known before a worker exists.
  // Other dormant/parked/closed sessions retain the conservative unknown gate.
  const queue: ObserveQueueState = hasRuntimeFacts && (liveness === 'alive' || row.pendingRepo === true)
    ? normalizeSessionQueueState(row.queueState)
    : UNKNOWN_OBSERVE_QUEUE_STATE;

  const observe: ObserveSession = {
    schemaVersion: OBSERVE_SCHEMA_VERSION,
    observedAt: options.observedAt,
    probe,
    identity,
    cli,
    backend,
    liveness,
    turn,
    phase: 'unknown',
    queued,
    queue,
    parkedOrSuspended: queued === true ? true : hasKnownStatus ? dormant : 'unknown',
    closed,
  };

  if (hasRuntimeFacts && row.executionCapacity && typeof row.executionCapacity === 'object') {
    const capacity = row.executionCapacity as Record<string, unknown>;
    const phases = ['reserved', 'executing', 'waiting_for_capacity', 'idle', 'reconciliation_required', 'cancelled', 'rejected'];
    if (typeof capacity.phase === 'string' && phases.includes(capacity.phase)
      && typeof capacity.pendingInputs === 'number' && Number.isSafeInteger(capacity.pendingInputs)
      && capacity.pendingInputs >= 0) {
      observe.executionCapacity = {
        phase: capacity.phase,
        held: typeof capacity.token === 'string' && capacity.token.length > 0,
        pendingInputs: capacity.pendingInputs,
      };
      if (typeof capacity.reason === 'string') observe.executionCapacity.reason = capacity.reason;
      if (capacity.phase === 'waiting_for_capacity') {
        if (typeof capacity.queuedAt === 'number' && Number.isFinite(capacity.queuedAt) && capacity.queuedAt > 0)
          observe.executionCapacity.queuedAt = capacity.queuedAt;
        if (typeof capacity.queuePosition === 'number' && Number.isSafeInteger(capacity.queuePosition) && capacity.queuePosition > 0)
          observe.executionCapacity.enqueuePosition = capacity.queuePosition;
      }
    }
  }

  if (hasRuntimeFacts && closed !== true) {
    if (row.inputPending === true) observe.inputPending = true;
    if (row.queuedActivationPending === true) observe.queuedActivationPending = true;
    if (typeof row.queuedActivationTailCount === 'number'
      && Number.isInteger(row.queuedActivationTailCount)
      && row.queuedActivationTailCount > 0) {
      observe.queuedActivationTailCount = row.queuedActivationTailCount;
    }
  }
  if (hasRuntimeFacts && typeof row.pendingRepo === 'boolean') observe.pendingRepo = row.pendingRepo;
  if (hasRuntimeFacts && typeof row.tuiPromptActive === 'boolean') observe.tuiPromptActive = row.tuiPromptActive;
  if (hasKnownStatus && status !== 'closed') {
    const waiting = normalizeSessionWaiting(row.waiting, options.observedAt);
    if (waiting) observe.waiting = waiting;
  }
  if (hasRuntimeFacts && row.agentAttention && typeof row.agentAttention === 'object') {
    const att = row.agentAttention as { kind?: unknown; reason?: unknown; at?: unknown };
    if (typeof att.kind === 'string' && typeof att.reason === 'string' && typeof att.at === 'number') {
      observe.attention = { kind: att.kind, reason: att.reason, at: att.at };
    }
  }
  if (typeof row.lastMessageAt === 'number' && row.lastMessageAt > 0) {
    observe.lastActivityAt = row.lastMessageAt;
  }
  // workingDirectory is the session's spawn-time workspace path — durable
  // identity/history that outlives probe failure. Keep it visible so probe
  // errors do not erase the fact of where this session lives on disk.
  if (typeof row.workingDir === 'string' && row.workingDir) {
    observe.workingDirectory = row.workingDir;
  }
  if (hasRuntimeFacts) {
    const context = normalizeContext(row.contextUsage);
    if (context) observe.context = context;
    const credits = positiveFinite(row.credits);
    if (credits !== undefined) observe.credits = credits;
    const activity = normalizeExecutionActivity(row.executionActivity);
    if (liveness === 'alive' && turn === 'working' && activity) observe.executionActivity = activity;
    const backgroundTaskCount = row.backgroundTaskCount;
    if (liveness === 'alive' && typeof backgroundTaskCount === 'number'
      && Number.isSafeInteger(backgroundTaskCount) && backgroundTaskCount >= 0) {
      observe.backgroundTaskCount = backgroundTaskCount;
    }
  }
  if (closed === true && typeof row.resumable === 'boolean') {
    observe.resumable = row.resumable;
    if (!row.resumable && typeof row.resumeBlockedReason === 'string') observe.resumeBlockedReason = row.resumeBlockedReason;
  }
  if (row.continuity && typeof row.continuity === 'object') {
    const c = row.continuity as { mode?: unknown; previousSessionId?: unknown; reason?: unknown; at?: unknown };
    if (typeof c.mode === 'string') {
      observe.continuity = {
        mode: c.mode,
        ...(typeof c.previousSessionId === 'string' ? { previousSessionId: c.previousSessionId } : {}),
        ...(typeof c.reason === 'string' ? { reason: c.reason } : {}),
        ...(typeof c.at === 'string' ? { at: c.at } : {}),
      };
    }
  }
  if (options.includeTask && hasKnownStatus) observe.task = observeTaskFromRow(row, options.observedAt);
  if (hasRuntimeFacts && status) observe.rawStatus = status;
  if (hasRuntimeFacts && options.includeRaw) observe.raw = row;

  return observe;
}

export interface RawSessionRow {
  waiting?: unknown;
  executionActivity?: unknown;
  sessionId?: unknown;
  larkAppId?: unknown;
  botName?: unknown;
  chatId?: unknown;
  chatType?: unknown;
  rootMessageId?: unknown;
  scope?: unknown;
  threadId?: unknown;
  feishuChatLink?: unknown;
  feishuThreadLink?: unknown;
  status?: unknown;
  cliId?: unknown;
  runtimeId?: unknown;
  runtimeDisplayName?: unknown;
  cliVersion?: unknown;
  cliInstanceId?: unknown;
  backendType?: unknown;
  backendSessionName?: unknown;
  workerPid?: unknown;
  adoptCliPid?: unknown;
  adopt?: unknown;
  queued?: unknown;
  queueState?: unknown;
  inputPending?: unknown;
  queuedActivationPending?: unknown;
  queuedActivationTailCount?: unknown;
  backgroundTaskCount?: unknown;
  backgroundOnly?: unknown;
  pendingRepo?: unknown;
  tuiPromptActive?: unknown;
  agentAttention?: unknown;
  lastMessageAt?: unknown;
  workingDir?: unknown;
  contextUsage?: unknown;
  credits?: unknown;
  resumable?: unknown;
  resumeBlockedReason?: unknown;
  continuity?: unknown;
  [key: string]: unknown;
}
