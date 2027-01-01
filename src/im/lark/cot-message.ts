/**
 * Native CoT (thinking process) message — Feishu `im.v1 message_cot` bridge.
 *
 * Feishu renders `message_cot` messages as the NATIVE thinking bubble
 * (fixed-height, scrolling, collapsible — the same UI Feishu's own AI uses),
 * driven by AG-UI protocol events. Unified replies may also show in-card activity. If the
 * API fails (client < PC 7.70 / mobile 7.74 renders a plain post fallback,
 * tenants where the API is unavailable get errors), thinking is simply not
 * displayed for that turn — logged, never retried mid-turn.
 *
 * Lifecycle per turn, driven by the worker's `thinking_update` IPC:
 *
 *   1. First update (or a click on the Codex App status card when deferred)
 *      → POST create (chat-addressed; placement mirrors
 *      sessionReply's reply-target routing — thread targets create with
 *      `origin_message_id` + `reply_in_thread` so the bubble lands INSIDE the
 *      topic, see {@link cotPlacement}) → `{cot_id, message_id}` → push
 *      RUN_STARTED prologue.
 *   2. Subsequent updates → PUT AG-UI events. The worker sends the FULL
 *      cumulative ENTRY LIST (thinking paragraphs, mid-turn narration, and
 *      tool calls/results in transcript order, append-only); this module
 *      pushes each unseen entry as its own node — internal `thinking` as
 *      folded reasoning messages (REASONING_START + REASONING_MESSAGE_*),
 *      mid-turn assistant narration (`text`) as top-level exposed assistant
 *      text messages (TEXT_MESSAGE_* — closing any open reasoning span first
 *      so narration surfaces outside the thinking fold), tool calls as
 *      TOOL_CALL_START/ARGS/END (with parentMessageId pointing to the latest
 *      text or reasoning node; when thinking is enabled and a turn starts
 *      straight into tooling, one placeholder reasoning node is inserted
 *      first, see {@link thinkingPlaceholderEvents}), and tool output as
 *      TOOL_CALL_RESULT. The client does not render TOOL_CALL_ARGS (verified
 *      by live A/B: sending full args and sending none render identically),
 *      so the command line / file path travels in TOOL_CALL_START.title —
 *      see {@link toolTitleSubject}. Single in-flight PUT per session,
 *      latest-wins.
 *   3. Successful `turn_terminal` → final PUT: closing REASONING_END (when a
 *      reasoning span is open) / RUN_FINISHED.
 *      RUN_FINISHED auto-completes as Completed, including status=interrupted
 *      with matching thread/run IDs (verified against the live endpoint).
 *      Failed, cancelled, ambiguous and non-resumable disconnected streams use
 *      explicit error completion. A surviving plain agy/tmux task checkpoints
 *      its entity across observer replacement; its actual terminal settles it.
 *
 * Strictly cosmetic: every network call catches its own errors and never
 * touches turn settlement.
 *
 * Legacy native switch `cotEnabled` defaults ON; unified native switch
 * `replyCardNativeCot` defaults OFF and is independent of in-card activity.
 * Both honor the per-chat `/cot off` opt-out.
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { getBot, getBotClient } from '../../bot-registry.js';
import { boundSubjectForTitle, isCodemodeToolName, pathSubjectFromArgsString, pathSubjectFromInputObject, subjectFromArgsString, type ToolSubject } from '../../services/cot-subject.js';
import { stripTrailingMemoryCitation, stripTrailingMemoryCitationAndSentinel } from '../../services/bridge-fallback-gate.js';
import { fallbackTurnId, frozenReplyContextForTurn } from '../../core/reply-target.js';
import { isSilentScheduledTurn } from '../../core/silent-schedule-turns.js';
import { isSilentMessageListenerSession } from '../../core/message-listener-silence.js';
import { isGroupJoinStatusTurn } from '../../core/group-join-status-turn.js';
import { pendingStartingCardPublication } from '../../core/starting-card-publication.js';
import { TopicSendError } from '../../cli/topic-send-guard.js';
import { privateReplyEnabled } from '../../core/private-reply.js';
import { config } from '../../config.js';
import { logger } from '../../utils/logger.js';
import { withFileLockSync } from '../../utils/file-lock.js';
import { localeForBot, t } from '../../i18n/index.js';
import type { TurnReplyCardMode } from '../../services/turn-reply-card.js';
import { prepareLocalAddressContent, sanitizeLocalAddressText } from './local-address-policy.js';
import { withoutMessageSecrets, withoutReplySecrets } from '../../core/guest-guard/secret-redaction.js';
import { localAddressContextForBot } from './local-address-context.js';
import { readGlobalConfigBestEffort } from '../../global-config.js';
import { LARK_CODE_MESSAGE_DELETED, LARK_CODE_MESSAGE_WITHDRAWN } from './lark-errors.js';
import { normalizeBrand, type Brand } from './lark-hosts.js';
import { extractLarkBusinessCode } from './lark-errors.js';
import { protectCardMarkdownUrls } from './card-markdown-urls.js';
import type { CotEntry, WorkerToDaemon } from '../../types.js';
import { larkTransportEnabled, type DaemonSession } from '../../core/types.js';

/** Bounds every CoT HTTP call so a hung endpoint can't pin the pump. */
const COT_REQUEST_TIMEOUT_MS = 15_000;
/** Feishu `PUT /open-apis/im/v1/message_cot` caps each serialized event.content
 *  at 4096 bytes/chars. Chunk long deltas safely below that ceiling so large
 *  narration or thinking blocks never fail the turn with event-too-long. */
const COT_EVENT_CONTENT_MAX_BYTES = 3_600;

interface CotEvent {
  event_type: string;
  content: string;
  timestamp: number;
}

/** CoT is a separate provider surface. Its entries are complete text nodes;
 * only displayed fields are prose, while TOOL_CALL_ARGS and IDs are opaque. */
function prepareCotEvents(events: CotEvent[], appId: string, workingDir?: string): CotEvent[] {
  const context = localAddressContextForBot(appId, workingDir);
  return events.map(event => {
    const field = event.event_type === 'REASONING_MESSAGE_CONTENT'
      || event.event_type === 'TEXT_MESSAGE_CONTENT' ? 'delta'
      : event.event_type === 'TOOL_CALL_START' ? 'title'
        : event.event_type === 'TOOL_CALL_RESULT' ? 'content' : undefined;
    if (!field) return event;
    const content = JSON.parse(event.content);
    if (typeof content[field] !== 'string') return event;
    const clean = field === 'content'
      ? withoutMessageSecrets(appId, prepareLocalAddressContent(content[field], 'post', context), 'post')
      : withoutReplySecrets(appId, sanitizeLocalAddressText(content[field], context));
    return clean === content[field] ? event
      : { ...event, content: JSON.stringify({ ...content, [field]: clean }) };
  });
}

interface CotTimelineBinding {
  turnId: string;
  dispatchAttempt?: number;
  cotSegment?: number;
  /** Daemon-attested worker lifetime. Present only for rollover-capable CoT. */
  cotWorkerGeneration?: number;
}

type CotToolCallState = 'started' | 'completed' | 'suppressed';

interface CotState {
  /** A policy pause is not delivery proof; retain the existing restart marker. */
  retainOrphanMarker?: boolean;
  turnKey: string;
  turnId: string;
  /** create failed / a push failed → thinking display off for the turn. */
  disabled: boolean;
  settled: boolean;
  cotId?: string;
  messageId?: string;
  /** Entries already pushed, each as its own node. */
  sentCount: number;
  /** Latest full cumulative entry list awaiting push (latest-wins). */
  pendingEntries?: CotEntry[];
  /** messageId of the most recent reasoning node (used by interrupted notice IDs). */
  lastReasoningId?: string;
  /** messageId of the most recent text or reasoning node — parent for tool calls. */
  lastParentId?: string;
  /** messageId of the currently open REASONING_START span, if any. */
  reasoningOpenId?: string;
  /** toolCallId → highlight language, resolved when the CALL is seen (a
   *  tool_result entry has no tool name) and consumed by its result. */
  resultLanguages?: Map<string, string>;
  /** toolCallId → parentMessageId captured when TOOL_CALL_START is emitted,
   *  reused by TOOL_CALL_ARGS / TOOL_CALL_END / TOOL_CALL_RESULT so a tool
   *  stays attached to its originating parent across batches and restarts. */
  toolParentIds?: Map<string, string>;
  /** toolCallId → extracted codemode script, captured on tool_call and
   *  consumed on tool_result so TOOL_CALL_RESULT renders script + output. */
  toolCallScripts?: Map<string, string>;
  /** Unified native turns freeze the decision for each observed toolCallId:
   *  `started` must still receive its RESULT after the switch closes and then
   *  becomes `completed`; `suppressed` is retained for one explicit show replay. */
  toolCallStates?: Map<string, CotToolCallState>;
  /** v2 markers written before toolCallStates existed can contain already-visible
   *  calls. Keep their historical result behavior instead of stranding them. */
  legacyUnknownToolResults?: boolean;
  /** Last AG-UI event timestamp (ms) emitted for this CoT stream; guarantees
   *  strictly monotonic timestamps within a batch and across restarts. */
  lastEventTimestamp?: number;
  pumping: boolean;
  /** Unified replies publish this bubble before their answer card. */
  beforeReply?: boolean;
  /** Frozen publisher authority; a later runtime cannot inherit this stream. */
  owns?: () => boolean;
  publication?: Promise<void>;
  releasePublication?: () => void;
  /** Explicit /cot show replay of previously suppressed complete tool entries.
   * Kept separate from pendingEntries so the normal cumulative cursor never rewinds. */
  forcedToolReplay?: CotEntry[];
  /** Owner nonce for the pre-create decision checkpoint, when this state has one. */
  decisionOwner?: string;
  /** A failed checkpoint is a local tombstone: do not immediately resume the
   * stale decision that just failed to preserve the current call. */
  decisionCheckpointFailed?: boolean;
  /** Set when turn_terminal arrives; consumed by the pump's final flush. */
  finishStatus?: 'done' | 'interrupted';
  /** True once an interrupted notice PUT succeeded; prevents retry sweeps from
   *  re-appending duplicate notices or stray REASONING_END events. */
  noticeSent?: boolean;
  /** Worker loss is not evidence that an external adopted CLI stopped. */
  workerDisconnected?: boolean;
  /** A surviving native CLI owns the task; transport loss is not its terminal. */
  pausedForRestore?: boolean;
  /** Exact final is between its visible write and durable settlement commit. */
  finalSettlementInFlight?: number;
  /** Reasoning-node namespace already reserved by preceding worker segments. */
  nodeOffset?: number;
  reservedCount?: number;
  prologueStarted?: boolean;
  recovery?: CotRecoveryIdentity;
  /** Rollover stream lineage; persisted in markers and unresolved create intents. */
  workerGeneration?: number;
  resumeRequested?: boolean;
  createSuperseded?: boolean;
  /** Owner nonce of this state's in-flight create intent; prevents an older
   *  bubble's terminal checkpoint from deleting a successor's intent after
   *  rotation reuses the same deterministic intent path. */
  createOwner?: string;
  terminalCheckpointRetry?: ReturnType<typeof setTimeout>;
  /** A confirmed steer merged this turn's work into a newer turn: its display
   * ended without leaving any progress of its own to hand back. */
  mergedIntoNewerTurn?: boolean;
}

interface CotRecoveryIdentity {
  larkAppId: string;
  sessionId: string;
  chatId: string;
  nativeSessionId: string;
  targetKey: string;
}

interface CotRecoveryBinding extends CotRecoveryIdentity { turnId: string; turnKey?: string }

function cotCliId(ds: Pick<DaemonSession, 'session' | 'larkAppId'>) {
  return ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId ?? getBot(ds.larkAppId).config.cliId;
}

/** Persistent, non-isolated Antigravity and Codex sessions retain their native
 * task across worker replacement. Other CLI/backend lifecycles stay unchanged. */
export function canResumeCotMessage(ds: Pick<DaemonSession, 'session' | 'larkAppId'> & Partial<Pick<DaemonSession, 'initConfig'>>): boolean {
  if (isSilentMessageListenerSession(ds.session)) return false;
  try {
    const cfg = getBot(ds.larkAppId).config;
    const sandbox = ds.session.sandbox ?? ds.initConfig?.sandbox ?? cfg.sandbox;
    return ds.session.status === 'active'
      && ['antigravity', 'codex', 'codex-app'].includes(cotCliId(ds))
      && (ds.session.backendType === 'tmux' || ds.session.backendType === 'hc')
      && !ds.session.adoptedFrom && !ds.initConfig?.adoptMode
      && typeof ds.session.cliSessionId === 'string' && !!ds.session.cliSessionId
      && (!sandbox || sandbox === 'off')
      && !(ds.initConfig?.readIsolation ?? cfg.readIsolation) && !ds.session.suspendedColdResume;
  } catch { return false; }
}

// Stage with the ledger pop, so losing the worker before its terminal IPC
// cannot turn a committed success into an interruption. Never grants resume.
export function stageAppCotCompletion(ds: DaemonSession, turn: { turnId: string; dispatchAttempt?: number }): void {
  const nativeSessionId = ds.session.cliSessionId;
  if (!nativeSessionId) return;
  const turnKey = turnKeyOf(turn);
  const current = states.get(ds);
  const inMemoryRecovery = current?.turnKey === turnKey && current.recovery
    && recoveryIdentityMatches(ds, current.recovery);
  // A configuration change may revoke future resume while this exact final is
  // committing. The existing recovery state/marker still proves display identity;
  // completion only retires that display and never restores execution authority.
  if (!inMemoryRecovery && !cotRecoveryMarkers(ds).some(rec => rec.turnKey === turnKey)
    && !canResumeCotMessage(ds)) return;
  const receipt = { turnKey, nativeSessionId, targetKey: cotTargetKey(ds.session) };
  ds.session.codexAppCotCompletions = [...(ds.session.codexAppCotCompletions ?? []), receipt].slice(-RECENT_COT_STATES_MAX);
}

function appCotCompleted(ds: Pick<DaemonSession, 'session' | 'larkAppId'>, key?: string): boolean {
  return !!key && !!ds.session.codexAppCotCompletions?.some(r => r.turnKey === key
    && r.nativeSessionId === ds.session.cliSessionId && r.targetKey === cotTargetKey(ds.session));
}

/** Consume a durable completion only after its session commit succeeds. An
 * abort/shutdown may have paused the in-memory publisher before that commit. */
function settleStagedAppCotCompletion(ds: DaemonSession, turn: { turnId: string; dispatchAttempt?: number }): void {
  const turnKey = turnKeyOf(turn);
  const state = states.get(ds);
  if (!state?.pausedForRestore || state.turnKey !== turnKey || !state.recovery
    || !recoveryIdentityMatches(ds, state.recovery) || !appCotCompleted(ds, turnKey)) return;
  finalizeCotMessage(ds, state.turnId, 'completed', dispatchAttemptFromTurnKey(state.turnId, state.turnKey));
}

/** Fence only the exact in-memory recovery state whose visible final is in
 * flight. The counter is ephemeral; a process crash is already covered by the
 * durable marker plus the atomically committed completion receipt. */
export function trackAppCotFinalInFlight(ds: DaemonSession, turn: { turnId: string; dispatchAttempt?: number }): () => void {
  const turnKey = turnKeyOf(turn);
  const state = states.get(ds);
  if (state?.turnKey !== turnKey || !state.recovery || !recoveryIdentityMatches(ds, state.recovery)) return () => {};
  state.finalSettlementInFlight = (state.finalSettlementInFlight ?? 0) + 1;
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const remaining = (state.finalSettlementInFlight ?? 1) - 1;
    if (remaining > 0) state.finalSettlementInFlight = remaining;
    else delete state.finalSettlementInFlight;
    if (states.get(ds) !== state || remaining > 0 || !state.pausedForRestore) return;
    if (appCotCompleted(ds, turnKey)) settleStagedAppCotCompletion(ds, turn);
    else abortCotMessage(ds);
  };
}

export function cotSweepDisposition(
  ds: Pick<DaemonSession, 'session' | 'larkAppId'>,
  binding: CotRecoveryBinding,
): boolean | 'done' {
  if (cotRecoveryMatches(ds, binding)) return true;
  return recoveryIdentityMatches(ds, binding) && appCotCompleted(ds, binding.turnKey) ? 'done' : false;
}

export function cotRecoveryMatches(
  ds: Pick<DaemonSession, 'session' | 'larkAppId'> & Partial<Pick<DaemonSession, 'initConfig' | 'chatId'>>,
  binding: CotRecoveryIdentity & { turnKey?: string },
): boolean {
  if (!canResumeCotMessage(ds) || !recoveryIdentityMatches(ds, binding)) return false;
  // A native thread can outlive many App dispatches. Only an unfinished
  // reservation for this exact attempt can keep its bubble open at boot.
  if (cotCliId(ds) === 'codex-app') {
    return ds.session.codexAppDispatchLedger?.some(entry =>
      entry.state === 'prepared' && turnKeyOf(entry) === binding.turnKey) === true;
  }
  return true;
}

function recoveryIdentityMatches(
  ds: Pick<DaemonSession, 'session' | 'larkAppId'> & Partial<Pick<DaemonSession, 'chatId'>>,
  binding: CotRecoveryIdentity,
): boolean {
  return ds.larkAppId === binding.larkAppId && ds.session.sessionId === binding.sessionId
    && (ds.chatId ?? ds.session.chatId) === binding.chatId && ds.session.cliSessionId === binding.nativeSessionId
    && cotTargetKey(ds.session) === binding.targetKey;
}

function cotTargetKey(session: DaemonSession['session']): string {
  const target = session.persistentBackendTarget;
  if (target?.backendType === 'tmux') return JSON.stringify([target.sessionName, target.socketName ?? '']);
  if (target?.backendType === 'hc') return JSON.stringify([target.sessionName, target.hcSession, target.socket]);
  return JSON.stringify([`bmx-${session.sessionId.slice(0, 8)}`, '']);
}

const states = new WeakMap<DaemonSession, CotState>();
/** 最近几轮的 state，按 turnId 索引：一个 turn 的 thinking 已经把 `states` 换成
 *  新 turn 之后，旧 turn 的 turn_terminal 才姗姗来迟时，仍能找到并收尾它自己的气泡，
 *  而不是因 turnId 不匹配被忽略、让旧气泡永远转圈。有界（RECENT_COT_STATES_MAX）。 */
const recentStates = new WeakMap<DaemonSession, Map<string, CotState>>();
const RECENT_COT_STATES_MAX = 8;
const earlyTerminals = new WeakMap<DaemonSession, Map<string, 'done' | 'interrupted'>>();
const retiredKeys = new WeakMap<DaemonSession, string[]>();

/** Pending lazy CoT restart after a same-topic interruption or mid-turn /
 *  multi-file send pushed newer messages below the active CoT bubble.
 *  A fresh bubble is created ONLY if genuine unseen visible entries arrive
 *  after `sentCount` (skipping orphan `tool_result` entries whose matching
 *  `tool_call` lived in the rotated bubble). */
interface PendingCotRotation {
  turnKey: string;
  turnId: string;
  sentCount: number;
  nodeOffset: number;
}
const MAX_COT_INTERRUPT_ROTATIONS_PER_TURN = 6;
const pendingCotRotations = new WeakMap<DaemonSession, PendingCotRotation>();
const cotRotationCounts = new WeakMap<DaemonSession, Map<string, number>>();

/**
 * Gracefully close the active CoT bubble (status='done') and arm a lazy
 * restart below the interrupting message or dispatched files.
 *
 * Strictly cosmetic and idempotent:
 * - No-op if there is no live created bubble with pushed content (`sentCount > 0`),
 *   or if the turn uses unified beforeReply ordering, or once the per-turn
 *   rotation cap (`MAX_COT_INTERRUPT_ROTATIONS_PER_TURN`) is reached.
 * - Multiple rapid messages / multi-file uploads coalesce automatically: the
 *   first call closes bubble #1 and arms `pendingCotRotations`; subsequent
 *   calls before any new CoT bubble opens are no-ops.
 */
export function rotateCotMessageForInterruption(
  ds: DaemonSession,
  opts?: {
    turnId?: string;
    reason?: 'same_topic_message' | 'mid_turn_send' | 'multi_file_send';
  },
): boolean {
  const state = states.get(ds);
  if (!state || state.settled || state.disabled || state.pausedForRestore || state.finishStatus) return false;
  if (state.beforeReply) return false;
  if (!state.cotId || state.sentCount <= 0) return false;
  if (opts?.turnId && state.turnId !== opts.turnId) return false;
  if (state.recovery && !recoveryIdentityMatches(ds, state.recovery)) return false;

  // The cap is per logical turn, not per rollover segment / worker generation:
  // #6926 appends `#g`/`#s` suffixes to turnKey, and counting the full key would
  // grant a fresh six rotations after every segment rollover or replacement.
  const countKey = parseTurnKey(state.turnKey)?.turnBaseKey ?? state.turnKey;
  let counts = cotRotationCounts.get(ds);
  const used = counts?.get(countKey) ?? 0;
  if (used >= MAX_COT_INTERRUPT_ROTATIONS_PER_TURN) return false;
  if (!counts) {
    counts = new Map();
    cotRotationCounts.set(ds, counts);
  }
  counts.set(countKey, used + 1);
  while (counts.size > RECENT_COT_STATES_MAX) {
    const oldest = counts.keys().next().value;
    if (oldest === undefined) break;
    counts.delete(oldest);
  }

  // `reservedCount` is the frontier of the batch whose append is in flight
  // (set synchronously before the await). Rotation can land while that PUT is
  // still pending, so the watermark must include it; otherwise the next
  // cumulative snapshot replays that batch into the lazily created bubble #2.
  const watermark = Math.max(state.sentCount, state.reservedCount ?? 0);
  const nextOffset = (state.nodeOffset ?? 0) + watermark;
  pendingCotRotations.set(ds, {
    turnKey: state.turnKey,
    turnId: state.turnId,
    sentCount: watermark,
    nodeOffset: nextOffset,
  });

  state.finishStatus = 'done';
  state.pendingEntries = undefined;
  state.pausedForRestore = false;
  recordCotOrphanMarker(ds, state);
  states.delete(ds);
  recentStates.get(ds)?.delete(state.turnKey);
  logger.info(
    `[cot] rotated cot=${state.cotId} turn=${state.turnId.substring(0, 24)} `
    + `reason=${opts?.reason ?? 'same_topic_message'} watermark=${watermark}`,
  );
  void pump(ds, state);
  return true;
}

function retireKey(ds: DaemonSession, key: string): void {
  const keys = retiredKeys.get(ds) ?? [];
  if (!keys.includes(key)) keys.push(key);
  retiredKeys.set(ds, keys.slice(-RECENT_COT_STATES_MAX));
}

function rememberRecentState(ds: DaemonSession, state: CotState): void {
  let m = recentStates.get(ds);
  if (!m) { m = new Map(); recentStates.set(ds, m); }
  m.delete(state.turnKey);
  m.set(state.turnKey, state);
  while (m.size > RECENT_COT_STATES_MAX) {
    const oldest = m.keys().next().value;
    if (oldest === undefined) break;
    m.delete(oldest);
  }
}

/**
 * 新 turn 的 thinking 到来，或队列确认 steer 替换旧 turn 时，旧气泡若还活着，必须在这里
 * 主动收尾，而不是把 state 一丢了之：丢掉之后没有任何路径会再给它 RUN_FINISHED——
 * 它自己的 turn_terminal 已经（或将要）因 state 被替换而找不到对象，气泡就永远停在
 * 「执行中」。实测触发场景：上一轮跑得久，用户 type-ahead 发了下一条，Claude 无缝
 * 接着跑，两轮之间没有 idle 边沿。
 *
 * done 只表示旧时间线的展示结束，不证明旧任务执行成功；steer 会把工作合入新回合。
 * 若上一轮曾经推送失败（disabled），走显式 complete 让它停止转圈。
 */
function settleSupersededState(
  ds: DaemonSession,
  state: CotState,
  finishStatus: 'done' | 'interrupted' = 'done',
): void {
  if (state.settled) return;
  if (!state.cotId) clearCotDecisionCheckpoint(ds, state);
  if (state.disabled) {
    if (state.cotId) {
      state.finishStatus = finishStatus === 'interrupted' ? 'interrupted' : (state.recovery ? 'done' : 'interrupted');
      recordCotOrphanMarker(ds, state);
      state.settled = true;
      void completeAndClear(ds, state, state.finishStatus === 'done' ? 'done' : 'error');
    }
    return;
  }
  if (!state.finishStatus) {
    state.finishStatus = finishStatus;
    state.pausedForRestore = false;
    recordCotOrphanMarker(ds, state);
    logger.info(`[cot] superseded by a newer turn, finishing cot=${state.cotId ?? '(creating)'} turn=${state.turnId.substring(0, 24)} as ${finishStatus}`);
    void pump(ds, state);
  }
}

// ─── Orphan closure across daemon restarts ─────────────────────────────────
//
// CoT state is in-memory; a daemon restart mid-turn loses it, and the bubble
// created by the previous generation would spin on「执行中」forever (its
// turn_terminal lands in a process that no longer knows the cot_id). So every
// created bubble leaves a tiny marker file until it settles; the next daemon
// generation resumes v2 markers for the exact persistent native task, and closes
// other leftovers. UI delivery failures never settle the business turn.

function cotOrphanDir(): string {
  return join(config.session.dataDir, 'cot-orphans');
}

function recordCotOrphanMarker(ds: DaemonSession, state: CotState): boolean {
  if (!state.cotId || !state.messageId) return false;
  if (state.recovery && !recoveryIdentityMatches(ds, state.recovery)) return false;
  try {
    mkdirSync(cotOrphanDir(), { recursive: true });
    const path = join(cotOrphanDir(), `${state.cotId}.json`);
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({
      version: 2,
      larkAppId: ds.larkAppId,
      cotId: state.cotId,
      messageId: state.messageId,
      sessionId: ds.session.sessionId,
      chatId: ds.chatId,
      turnId: state.turnId,
      turnKey: state.turnKey,
      ...(state.workerGeneration !== undefined ? { workerGeneration: state.workerGeneration } : {}),
      nextNodeIndex: (state.nodeOffset ?? 0) + Math.max(1, state.sentCount, state.reservedCount ?? 0),
      resumable: !!state.recovery && !state.finishStatus,
      ...(state.recovery ? { nativeSessionId: state.recovery.nativeSessionId, targetKey: state.recovery.targetKey } : {}),
      prologueStarted: state.prologueStarted === true,
      lastReasoningId: state.lastReasoningId,
      lastParentId: state.lastParentId,
      reasoningOpenId: state.reasoningOpenId ?? null,
      resultLanguages: [...(state.resultLanguages ?? [])],
      toolParentIds: [...(state.toolParentIds ?? [])],
      toolCallScripts: [...(state.toolCallScripts ?? [])],
      toolCallStates: [...(state.toolCallStates ?? [])],
      ...(state.legacyUnknownToolResults ? { legacyUnknownToolResults: true } : {}),
      ...(validMarkerTimestamp(state.lastEventTimestamp) !== undefined ? { lastEventTimestamp: state.lastEventTimestamp } : {}),
      retiredKeys: retiredKeys.get(ds) ?? [],
      ...(state.finishStatus ? { finishStatus: state.finishStatus } : {}),
      ...(state.noticeSent ? { noticeSent: true } : {}),
    }), { mode: 0o600 });
    renameSync(tmp, path);
    clearCreateIntent(ds, state);
    clearCotDecisionCheckpoint(ds, state);
    return true;
  } catch { return false; /* cosmetic */ }
}

/** The API has no create idempotency key. Keep an unresolved intent instead of
 * creating a duplicate after losing the response containing the remote IDs. */
function createIntentPath(ds: DaemonSession, state: CotState): string {
  const hash = createHash('sha256').update(JSON.stringify([
    ds.larkAppId, ds.session.sessionId, ds.chatId, state.turnKey, state.recovery,
  ])).digest('hex');
  return join(cotOrphanDir(), `create-${hash}.json`);
}

/** Pre-create decisions are deliberately distinct from an unresolved POST intent.
 * They let a resumed worker honor already-hidden CALLs without pretending that a
 * remote bubble exists. A created orphan marker supersedes this checkpoint. */
function cotDecisionPath(ds: DaemonSession, state: CotState): string {
  const hash = createHash('sha256').update(JSON.stringify([
    ds.larkAppId, ds.session.sessionId, ds.chatId, state.turnKey, state.recovery,
  ])).digest('hex');
  return join(cotOrphanDir(), `decision-${hash}.json`);
}

function cotDecisionMarkers(ds: DaemonSession): Array<{ path: string; rec: any }> {
  const candidates: Array<{ path: string; rec: any }> = [];
  try {
    for (const file of readdirSync(cotOrphanDir())) {
      if (!/^decision-[a-f0-9]{64}\.json$/.test(file)) continue;
      try {
        const path = join(cotOrphanDir(), file);
        const rec = JSON.parse(readFileSync(path, 'utf8'));
        if (rec.version !== 2 || rec.decisionPending !== true || !recoveryIdentityMatches(ds, rec)
          || typeof rec.turnKey !== 'string' || rec.turnKey.lastIndexOf('|') <= 0
          || typeof rec.turnId !== 'string' || !rec.turnId
          || !Number.isSafeInteger(rec.sentCount) || rec.sentCount < 0
          || !Number.isSafeInteger(rec.nodeOffset) || rec.nodeOffset < 0) continue;
        candidates.push({ path, rec });
      } catch { /* uncertain decisions are never adopted */ }
    }
  } catch { /* no pending decisions */ }
  return candidates;
}

function recordCotDecisionCheckpoint(ds: DaemonSession, state: CotState): boolean {
  if (!state.beforeReply || !state.recovery || state.cotId) return true;
  if (!recoveryIdentityMatches(ds, state.recovery)) return false;
  state.decisionOwner ??= randomUUID();
  const path = cotDecisionPath(ds, state);
  try {
    let createdAt = Date.now();
    try {
      const prior = JSON.parse(readFileSync(path, 'utf8'));
      if (prior.owner !== state.decisionOwner) return false;
      if (typeof prior.createdAt === 'number') createdAt = prior.createdAt;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
    mkdirSync(cotOrphanDir(), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({
      version: 2,
      decisionPending: true,
      owner: state.decisionOwner,
      createdAt,
      ...state.recovery,
      turnId: state.turnId,
      turnKey: state.turnKey,
      ...(state.workerGeneration !== undefined ? { workerGeneration: state.workerGeneration } : {}),
      sentCount: state.sentCount,
      reservedCount: state.reservedCount ?? state.sentCount,
      nodeOffset: state.nodeOffset ?? 0,
      lastParentId: state.lastParentId,
      toolCallStates: [...(state.toolCallStates ?? [])],
      ...(state.legacyUnknownToolResults ? { legacyUnknownToolResults: true } : {}),
      retiredKeys: retiredKeys.get(ds) ?? [],
    }), { mode: 0o600 });
    renameSync(tmp, path);
    return true;
  } catch { return false; }
}

function clearCotDecisionCheckpoint(ds: DaemonSession, state: CotState, force = false): void {
  if (!state.recovery || (!force && !state.decisionOwner)) return;
  const path = cotDecisionPath(ds, state);
  try {
    const current = JSON.parse(readFileSync(path, 'utf8'));
    // Orphan adoption is the only force path: a real remote entity is stronger
    // evidence than any pre-create owner nonce for the same identity/turnKey.
    if (!force && current.owner !== state.decisionOwner) return;
    unlinkSync(path);
  } catch { /* missing or not ours */ }
}

function reserveCreateIntent(ds: DaemonSession, state: CotState): void {
  if (!state.recovery) return;
  state.createOwner = randomUUID();
  mkdirSync(cotOrphanDir(), { recursive: true });
  writeFileSync(createIntentPath(ds, state), JSON.stringify({
    version: 2, createPending: true, owner: state.createOwner, createdAt: Date.now(),
    ...state.recovery, turnKey: state.turnKey,
    ...(state.workerGeneration !== undefined ? { workerGeneration: state.workerGeneration } : {}),
  }), { flag: 'wx', mode: 0o600 });
}

function clearCreateIntent(ds: DaemonSession, state: CotState): void {
  if (!state.recovery) return;
  const path = createIntentPath(ds, state);
  // Rotation starts a successor bubble for the same turnKey and reuses this
  // deterministic path. An older bubble's terminal checkpoint must not unlink
  // the successor's still-pending create intent: verify the owner recorded in
  // the file. Files without an owner (written by older versions) keep the
  // historical unconditional cleanup.
  let owner: unknown;
  try {
    owner = JSON.parse(readFileSync(path, 'utf8'))?.owner;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    // Unreadable file: leave it for the recovery scanner rather than deleting
    // a possibly live successor's create evidence.
    return;
  }
  if (typeof owner === 'string' && owner && state.createOwner !== owner) return;
  try { unlinkSync(path); } catch { /* not pending */ }
}

/** Serialize the create ACK's checkpoint with a successor's display handoff.
 * No network operation runs under the lock. Unknown IDs keep their intent. */
function recordCreatedCot(ds: DaemonSession, state: CotState): boolean {
  if (!state.recovery) return recordCotOrphanMarker(ds, state);
  return withFileLockSync(createIntentPath(ds, state), () => {
    try {
      const intent = JSON.parse(readFileSync(createIntentPath(ds, state), 'utf8'));
      if (typeof intent.supersededBy === 'string' && intent.supersededBy !== state.turnKey) {
        state.createSuperseded = true;
        if (!state.finishStatus) state.finishStatus = 'done';
        state.pausedForRestore = false;
        state.pendingEntries = undefined;
      }
      if (intent.finishStatus === 'done' || intent.finishStatus === 'interrupted') {
        // terminal-before-ACK is durable execution evidence, not a successor
        // guess. Close the entity whose remote create just became known.
        state.createSuperseded = true;
        state.finishStatus = intent.finishStatus;
        state.pausedForRestore = false;
        state.pendingEntries = undefined;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return recordCotOrphanMarker(ds, state);
  }, { maxWaitMs: 1000 });
}

function cotCreateIntents(ds: DaemonSession): Array<{ path: string; rec: any }> {
  const intents: Array<{ path: string; rec: any }> = [];
  try {
    for (const file of readdirSync(cotOrphanDir())) {
      if (!/^create-[a-f0-9]{64}\.json$/.test(file)) continue;
      try {
        const path = join(cotOrphanDir(), file);
        const rec = JSON.parse(readFileSync(path, 'utf8'));
        if (rec.version !== 2 || !rec.createPending || !recoveryIdentityMatches(ds, rec)
          || typeof rec.turnKey !== 'string' || rec.turnKey.lastIndexOf('|') <= 0) continue;
        intents.push({ path, rec: { ...rec, turnId: rec.turnKey.slice(0, rec.turnKey.lastIndexOf('|')) } });
      } catch { /* never consume an uncertain intent */ }
    }
  } catch { /* missing directory */ }
  return intents;
}

function cotGenerationEnabled(ds: DaemonSession): boolean {
  const configured = ds.initConfig?.cotMaxSegments;
  return (typeof configured === 'number' && configured > 1)
    || states.get(ds)?.workerGeneration !== undefined
    || [...(recentStates.get(ds)?.values() ?? [])].some(state => state.workerGeneration !== undefined);
}

interface CotTerminalRecord {
  version: 2;
  terminalPending: true;
  larkAppId: string;
  sessionId: string;
  chatId: string;
  nativeSessionId: string;
  targetKey: string;
  turnId: string;
  turnKey: string;
  finishStatus: 'done' | 'interrupted';
}

function cotTerminalPath(ds: DaemonSession, baseKey: string): string {
  const hash = createHash('sha256').update(JSON.stringify([
    ds.larkAppId, ds.session.sessionId, ds.chatId, baseKey,
    ds.session.cliSessionId, cotTargetKey(ds.session),
  ])).digest('hex');
  return join(cotOrphanDir(), `terminal-${hash}.json`);
}

function readCotTerminal(ds: DaemonSession, baseKey: string): CotTerminalRecord | undefined {
  try {
    const rec = JSON.parse(readFileSync(cotTerminalPath(ds, baseKey), 'utf8'));
    if (rec.version !== 2 || rec.terminalPending !== true || rec.turnKey !== baseKey
      || (rec.finishStatus !== 'done' && rec.finishStatus !== 'interrupted')
      || !recoveryIdentityMatches(ds, rec)) return undefined;
    return rec as CotTerminalRecord;
  } catch { return undefined; }
}

function cotTerminalRecords(ds: DaemonSession): CotTerminalRecord[] {
  const records: CotTerminalRecord[] = [];
  try {
    for (const file of readdirSync(cotOrphanDir())) {
      if (!/^terminal-[a-f0-9]{64}\.json$/.test(file)) continue;
      try {
        const rec = JSON.parse(readFileSync(join(cotOrphanDir(), file), 'utf8'));
        if (rec.version !== 2 || rec.terminalPending !== true || typeof rec.turnKey !== 'string'
          || (rec.finishStatus !== 'done' && rec.finishStatus !== 'interrupted')
          || !recoveryIdentityMatches(ds, rec)) continue;
        records.push(rec as CotTerminalRecord);
      } catch { /* retain an unreadable terminal for its owning generation */ }
    }
  } catch { /* no terminal directory */ }
  return records;
}

const cotTerminalRetries = new WeakMap<DaemonSession, Map<string, ReturnType<typeof setTimeout>>>();

function queueCotTerminalRetry(ds: DaemonSession, baseKey: string): void {
  let retries = cotTerminalRetries.get(ds);
  if (!retries) { retries = new Map(); cotTerminalRetries.set(ds, retries); }
  if (retries.has(baseKey)) return;
  const timer = setTimeout(() => {
    retries.delete(baseKey);
    if (!settleCotTurnTerminal(ds, baseKey)) queueCotTerminalRetry(ds, baseKey);
  }, 1000);
  timer.unref?.();
  retries.set(baseKey, timer);
}

function queueCotTerminalWriteRetry(
  ds: DaemonSession, turnId: string, dispatchAttempt: number | undefined,
  finishStatus: 'done' | 'interrupted',
): void {
  const baseKey = baseTurnKeyOf({ turnId, dispatchAttempt });
  let retries = cotTerminalRetries.get(ds);
  if (!retries) { retries = new Map(); cotTerminalRetries.set(ds, retries); }
  if (retries.has(baseKey)) return;
  const timer = setTimeout(() => {
    retries.delete(baseKey);
    if (!persistCotTurnTerminal(ds, turnId, dispatchAttempt, finishStatus)) {
      queueCotTerminalWriteRetry(ds, turnId, dispatchAttempt, finishStatus);
    }
  }, 1000);
  timer.unref?.();
  retries.set(baseKey, timer);
}

interface CotCompletionClaim { path: string; token: string }
const COT_COMPLETION_CLAIM_MS = COT_REQUEST_TIMEOUT_MS + 5_000;

function acquireCotCompletionClaim(cotId: string): CotCompletionClaim | undefined {
  const path = join(cotOrphanDir(), `${cotId}.complete.lock`);
  const now = Date.now();
  try {
    const current = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof current.expiresAt === 'number' && current.expiresAt > now) return undefined;
    unlinkSync(path);
  } catch {
    try {
      if (statSync(path).mtimeMs + COT_COMPLETION_CLAIM_MS > now) return undefined;
      unlinkSync(path);
    } catch { /* no live claim */ }
  }
  try {
    mkdirSync(cotOrphanDir(), { recursive: true });
    const claim = { path, token: randomUUID() };
    writeFileSync(path, JSON.stringify({ owner: claim.token, expiresAt: now + COT_COMPLETION_CLAIM_MS }), { flag: 'wx', mode: 0o600 });
    return claim;
  } catch { return undefined; }
}

function releaseCotCompletionClaim(claim: CotCompletionClaim): void {
  try {
    const current = JSON.parse(readFileSync(claim.path, 'utf8'));
    if (current.owner === claim.token) unlinkSync(claim.path);
  } catch { /* expired/replaced claims are not ours to remove */ }
}


/** Persisted terminal drives every unresolved create/entity of one turn, and
 * outlives partial marker writes. The current in-memory entity is excluded:
 * finalizeCotMessage owns its pump and must not receive a duplicate terminal. */
function settleCotTurnTerminal(ds: DaemonSession, baseKey: string): boolean {
  const terminal = readCotTerminal(ds, baseKey);
  if (!terminal) return true;
  cotCreateAbandoned(ds, {
    turnId: terminal.turnId, dispatchAttempt: parseTurnKey(terminal.turnKey)?.attempt,
  });
  let drained = true;
  let abandoned = false;
  for (const { path, rec } of cotCreateIntents(ds)) {
    if (parseTurnKey(rec.turnKey)?.turnBaseKey !== baseKey) continue;
    if (rec.abandoned === true) { abandoned = true; continue; }
    drained = false;
    try {
      withFileLockSync(path, () => {
        let current: any;
        try { current = JSON.parse(readFileSync(path, 'utf8')); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
        const tmp = `${path}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify({ ...current, finishStatus: terminal.finishStatus }), { mode: 0o600 });
        renameSync(tmp, path);
      }, { maxWaitMs: 1000 });
    } catch { /* retain the active intent for the next retry */ }
  }
  let files: string[] = [];
  try { files = readdirSync(cotOrphanDir()); } catch { return false; }
  for (const file of files) {
    if (!file.endsWith('.json') || file.startsWith('create-') || file.startsWith('terminal-')) continue;
    let rec: any;
    try { rec = JSON.parse(readFileSync(join(cotOrphanDir(), file), 'utf8')); }
    catch { drained = false; continue; } // Uncertain input is never drain proof.
    if (rec.version !== 2 || !recoveryIdentityMatches(ds, rec)) continue;
    const parsed = parseTurnKey(rec.turnKey);
    if (!parsed || parsed.turnBaseKey !== baseKey) continue;
    if (rec.decisionPending === true) {
      // The terminal is already durable, so pre-create decisions can no longer
      // authorize a new bubble. Drop them atomically with terminal reconciliation.
      try { unlinkSync(join(cotOrphanDir(), file)); } catch { drained = false; }
      continue;
    }
    drained = false;
    if (typeof rec.cotId !== 'string' || typeof rec.messageId !== 'string') continue;
    if (states.get(ds)?.cotId === rec.cotId) continue;
    const state = recoveredCotState(rec);
    state.disabled = true;
    state.settled = true;
    state.finishStatus = rec.finishStatus === 'done' || rec.finishStatus === 'interrupted'
      ? rec.finishStatus : terminal.finishStatus;
    if (rec.resumable && !rec.finishStatus) {
      if (!recordCotOrphanMarker(ds, state)) continue;
      retireKey(ds, rec.turnKey);
      rememberRecentState(ds, state);
    }
    void completeAndClear(ds, state, state.finishStatus === 'done' ? 'done' : 'error');
  }
  // Abandonment is a bounded terminal state, not drain proof. Retain both the
  // intent and tombstone for later reconciliation, but stop automatic retries.
  if (drained && abandoned) return true;
  if (drained) {
    try { unlinkSync(cotTerminalPath(ds, baseKey)); } catch { /* already consumed */ }
    const retries = cotTerminalRetries.get(ds);
    const timer = retries?.get(baseKey);
    if (timer) clearTimeout(timer);
    retries?.delete(baseKey);
    return true;
  }
  return false;
}

function persistCotTurnTerminal(
  ds: DaemonSession, turnId: string, dispatchAttempt: number | undefined,
  finishStatus: 'done' | 'interrupted',
): boolean {
  const baseKey = baseTurnKeyOf({ turnId, dispatchAttempt });
  if (!cotGenerationEnabled(ds) || (!canResumeCotMessage(ds) && !states.get(ds)?.recovery)) return true;
  const path = cotTerminalPath(ds, baseKey);
  try {
    mkdirSync(cotOrphanDir(), { recursive: true });
    const existing = readCotTerminal(ds, baseKey);
    const rec: CotTerminalRecord = {
      version: 2, terminalPending: true,
      larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, chatId: ds.chatId,
      nativeSessionId: ds.session.cliSessionId!, targetKey: cotTargetKey(ds.session),
      turnId, turnKey: baseKey, finishStatus: existing?.finishStatus ?? finishStatus,
    };
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(rec), { mode: 0o600 });
    renameSync(tmp, path);
  } catch { return false; }
  if (!settleCotTurnTerminal(ds, baseKey)) queueCotTerminalRetry(ds, baseKey);
  return true;
}

function cotKeyPrecedes(priorKey: string, binding: CotTimelineBinding): boolean {
  const prior = parseTurnKey(priorKey);
  if (!prior || priorKey === turnKeyOf(binding)) return false;
  if (prior.turnId !== binding.turnId) return true;
  if (binding.dispatchAttempt !== undefined && prior.attempt !== undefined) {
    if (binding.dispatchAttempt > prior.attempt) return true;
    if (binding.dispatchAttempt < prior.attempt) return false;
  } else if (binding.dispatchAttempt !== prior.attempt) {
    return binding.dispatchAttempt !== undefined && prior.attempt === undefined;
  }
  const incomingGeneration = validWorkerGeneration(binding.cotWorkerGeneration) ?? 0;
  const generationDiff = incomingGeneration - (prior.workerGeneration ?? 0);
  if (generationDiff) return generationDiff > 0;
  const incomingSeg = typeof binding.cotSegment === 'number' && binding.cotSegment > 0 ? binding.cotSegment : 0;
  return binding.cotSegment !== undefined && incomingSeg > prior.segment;
}

/** Match ownership independently of the live dispatch: a real final can
 * arrive after ledger pop. Only resume requires a still-prepared attempt. */
function cotRecoveryMarkers(ds: DaemonSession): any[] {
  const candidates: any[] = [];
  try {
    for (const file of readdirSync(cotOrphanDir())) {
      if (!file.endsWith('.json') || file.startsWith('create-')) continue;
      try {
        const rec = JSON.parse(readFileSync(join(cotOrphanDir(), file), 'utf8'));
        if (rec.version !== 2 || !rec.resumable || rec.finishStatus
          || rec.larkAppId !== ds.larkAppId || rec.sessionId !== ds.session.sessionId || rec.chatId !== ds.chatId
          || !recoveryIdentityMatches(ds, rec)
          || typeof rec.cotId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(rec.cotId)
          || typeof rec.messageId !== 'string' || !rec.messageId
          || typeof rec.turnId !== 'string' || !rec.turnId || typeof rec.turnKey !== 'string'
          || !rec.turnKey.startsWith(`${rec.turnId}|`)
          || !Number.isSafeInteger(rec.nextNodeIndex) || rec.nextNodeIndex < 0) continue;
        candidates.push(rec);
      } catch { /* incomplete unrelated marker */ }
    }
  } catch { return []; }
  return candidates;
}

/** Select a unique latest stream of one turn/attempt. Generation takes
 * precedence over segment: a replacement's base is newer than every segment of
 * its predecessor. Duplicate latest entities and mixed base keys stay ambiguous. */
function selectCotRecoveryCandidate(candidates: any[]): any | undefined {
  if (candidates.length === 1) return candidates[0];
  if (candidates.length === 0) return undefined;
  const parsed = candidates.map(candidate => parseTurnKey(candidate.turnKey));
  const baseKeys = new Set(parsed.map(candidate => candidate?.turnBaseKey));
  if (baseKeys.size !== 1 || parsed.some(candidate => !candidate)) return undefined;
  let latestIndex = -1;
  for (let index = 0; index < candidates.length; index++) {
    const candidate = parsed[index]!;
    if (latestIndex < 0 || compareCotTimeline(candidate, parsed[latestIndex]!) > 0) latestIndex = index;
    else if (compareCotTimeline(candidate, parsed[latestIndex]!) === 0) return undefined;
  }
  return candidates[latestIndex];
}

/** A new worker-confirmed current turn is display-supersession evidence. Merely
 * losing a PID marker or waiting a long time does not prove task failure. */
function retireSupersededCotMarkers(ds: DaemonSession, binding: CotTimelineBinding, sameBaseOnly = false): void {
  if (!canResumeCotMessage(ds) || (!sameBaseOnly && ds.currentTurnId !== binding.turnId)) return;
  const key = turnKeyOf(binding);
  const turnBaseKey = baseTurnKeyOf(binding);
  const incomingSeg = typeof binding.cotSegment === 'number' && binding.cotSegment > 0 ? binding.cotSegment : 0;
  const intents = cotCreateIntents(ds);
  const records = [...cotRecoveryMarkers(ds), ...intents.map(item => item.rec)];
  if (records.some(rec => Array.isArray(rec.retiredKeys) && rec.retiredKeys.includes(key))) {
    retireKey(ds, key);
    return;
  }
  for (const rec of records) {
    if (sameBaseOnly && parseTurnKey(rec.turnKey)?.turnBaseKey !== turnBaseKey) continue;
    if (rec.turnKey === key) continue;
    if (rec.turnId === binding.turnId) {
      const parsed = parseTurnKey(rec.turnKey);
      const priorAttempt = parsed?.attempt;
      if (priorAttempt !== undefined
        && (binding.dispatchAttempt === undefined || binding.dispatchAttempt < priorAttempt)) {
        retireKey(ds, key);
        return;
      }
      if (priorAttempt === binding.dispatchAttempt && parsed) {
        const generationDiff = (validWorkerGeneration(binding.cotWorkerGeneration) ?? 0) - (parsed.workerGeneration ?? 0);
        if (generationDiff < 0) {
          retireKey(ds, key);
          return;
        }
        if (generationDiff === 0 && binding.cotSegment !== undefined) {
          if (incomingSeg < parsed.segment) {
            retireKey(ds, key);
            return;
          }
          if (incomingSeg === parsed.segment) continue;
        }
      } else if (binding.dispatchAttempt === undefined || priorAttempt === undefined
        || binding.dispatchAttempt <= priorAttempt) {
        continue;
      }
    }
  }
  // Mark unresolved POSTs before scanning known entities. If an ACK wins the
  // lock it publishes a known marker first; otherwise it observes this flag.
  // Thus an ACK arriving after the successor ended cannot resurrect old UI.
  for (const { path, rec } of intents) {
    if (sameBaseOnly && parseTurnKey(rec.turnKey)?.turnBaseKey !== turnBaseKey) continue;
    if (!cotKeyPrecedes(rec.turnKey, binding)) continue;
    try {
      withFileLockSync(path, () => {
        let current: any;
        try { current = JSON.parse(readFileSync(path, 'utf8')); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
        const tmp = `${path}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify({ ...current, supersededBy: key }), { mode: 0o600 });
        renameSync(tmp, path);
      }, { maxWaitMs: 1000 });
      retireKey(ds, rec.turnKey);
    } catch (error) {
      logger.warn(`[cot] create handoff retained for retry: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  for (const { path, rec } of cotDecisionMarkers(ds)) {
    if (rec.turnKey === key || !cotKeyPrecedes(rec.turnKey, binding)) continue;
    try { unlinkSync(path); } catch { /* stale decision remains isolated to its old turn */ }
  }
  for (const rec of cotRecoveryMarkers(ds)) {
    if (sameBaseOnly && parseTurnKey(rec.turnKey)?.turnBaseKey !== turnBaseKey) continue;
    if (rec.turnKey === key) continue;
    if (rec.turnId === binding.turnId && !cotKeyPrecedes(rec.turnKey, binding)) continue;
    if (states.get(ds)?.cotId === rec.cotId) continue;
    const state: CotState = {
      turnId: rec.turnId, turnKey: rec.turnKey, cotId: rec.cotId, messageId: rec.messageId,
      ...(typeof rec.workerGeneration === 'number' ? { workerGeneration: rec.workerGeneration } : {}),
      disabled: true, settled: true, pumping: false, sentCount: 0,
      nodeOffset: rec.nextNodeIndex, finishStatus: 'done',
      lastEventTimestamp: validMarkerTimestamp(rec.lastEventTimestamp),
      recovery: { larkAppId: rec.larkAppId, sessionId: rec.sessionId, chatId: rec.chatId,
        nativeSessionId: rec.nativeSessionId, targetKey: rec.targetKey },
    };
    // Persist terminal intent before touching the provider. On a failed request
    // the next sweep retries this same display result, never a new entity.
    if (!recordCotOrphanMarker(ds, state)) continue;
    retireKey(ds, rec.turnKey);
    rememberRecentState(ds, state);
    void completeAndClear(ds, state, 'done');
  }
}

function parseMarkerStringMap(raw: unknown): Map<string, string> {
  const map = new Map<string, string>();
  if (!Array.isArray(raw)) return map;
  for (const pair of raw) {
    if (Array.isArray(pair) && pair.length >= 2 && typeof pair[0] === 'string' && typeof pair[1] === 'string' && pair[0] && pair[1]) {
      map.set(pair[0], pair[1]);
    }
  }
  return map;
}

function parseMarkerToolCallStates(raw: unknown): Map<string, CotToolCallState> {
  const states = new Map<string, CotToolCallState>();
  if (!Array.isArray(raw)) return states;
  for (const pair of raw) {
    if (Array.isArray(pair) && pair.length >= 2 && typeof pair[0] === 'string' && pair[0]
      && (pair[1] === 'started' || pair[1] === 'completed' || pair[1] === 'suppressed')) states.set(pair[0], pair[1]);
  }
  return states;
}

function recoveredCotState(rec: any): CotState {
  const lastReasoningId = typeof rec.lastReasoningId === 'string' && rec.lastReasoningId.length > 0 ? rec.lastReasoningId : undefined;
  const lastParentId = typeof rec.lastParentId === 'string' && rec.lastParentId.length > 0 ? rec.lastParentId : lastReasoningId;
  const reasoningOpenId = markerReasoningOpenId(rec);
  return {
    turnKey: rec.turnKey, turnId: rec.turnId, cotId: rec.cotId, messageId: rec.messageId,
    ...(typeof rec.workerGeneration === 'number' ? { workerGeneration: rec.workerGeneration } : {}),
    disabled: false, settled: false, sentCount: 0, pumping: false, nodeOffset: rec.nextNodeIndex,
    prologueStarted: rec.prologueStarted === true,
    lastReasoningId,
    lastParentId,
    reasoningOpenId,
    resultLanguages: parseMarkerStringMap(rec.resultLanguages),
    toolParentIds: parseMarkerStringMap(rec.toolParentIds),
    toolCallScripts: parseMarkerStringMap(rec.toolCallScripts),
    toolCallStates: parseMarkerToolCallStates(rec.toolCallStates),
    legacyUnknownToolResults: rec.legacyUnknownToolResults === true || !Array.isArray(rec.toolCallStates),
    lastEventTimestamp: validMarkerTimestamp(rec.lastEventTimestamp),
    // Carry the delivered-notice flag across resume so re-recording the marker
    // (and a later sweep) does not duplicate an already-sent interruption notice.
    noticeSent: rec.noticeSent === true,
    recovery: { larkAppId: rec.larkAppId, sessionId: rec.sessionId, chatId: rec.chatId,
      nativeSessionId: rec.nativeSessionId, targetKey: rec.targetKey },
  };
}

function recoveredCotDecisionState(rec: any): CotState {
  return {
    turnKey: rec.turnKey,
    turnId: rec.turnId,
    ...(typeof rec.workerGeneration === 'number' ? { workerGeneration: rec.workerGeneration } : {}),
    disabled: false,
    settled: false,
    // A replacement reader starts a fresh segment, not the old array position.
    // Per-call states deduplicate replayed old entries; old sentCount would skip
    // a genuinely new CALL and could leave its RESULT orphaned.
    sentCount: 0,
    reservedCount: 0,
    nodeOffset: rec.nodeOffset,
    lastParentId: typeof rec.lastParentId === 'string' ? rec.lastParentId : undefined,
    toolCallStates: parseMarkerToolCallStates(rec.toolCallStates),
    legacyUnknownToolResults: rec.legacyUnknownToolResults === true,
    decisionOwner: typeof rec.owner === 'string' ? rec.owner : undefined,
    pumping: false,
    beforeReply: true,
    recovery: {
      larkAppId: rec.larkAppId, sessionId: rec.sessionId, chatId: rec.chatId,
      nativeSessionId: rec.nativeSessionId, targetKey: rec.targetKey,
    },
  };
}

/** Adopt only the exact native session and persistent target. A replacement
 * reader starts at EOF; its fresh segment reserves new reasoning node IDs.
 * An unacknowledged old batch may leave a display gap, but must not be replayed. */
export function resumeCotMessage(ds: DaemonSession, binding?: CotTimelineBinding): boolean {
  if (isSilentMessageListenerSession(ds.session) || !canResumeCotMessage(ds)) return false;
  // Terminal evidence is independent of the current rollover configuration.
  // Process it before adopting any in-memory or persisted stream.
  for (const terminal of cotTerminalRecords(ds)) {
    if (!settleCotTurnTerminal(ds, terminal.turnKey)) queueCotTerminalRetry(ds, terminal.turnKey);
  }
  const current = states.get(ds);
  if (current?.decisionCheckpointFailed) return false;
  const currentBase = current ? parseTurnKey(current.turnKey)?.turnBaseKey : undefined;
  if (currentBase && readCotTerminal(ds, currentBase)) return false;
  if (current && !current.pausedForRestore && (current.cotId || !current.disabled)) return !current.settled;
  if (current?.pumping) { current.resumeRequested = true; return false; }
  const candidates = cotRecoveryMarkers(ds).filter(rec => {
    if (!cotRecoveryMatches(ds, rec)) return false;
    if (ds.currentTurnId && rec.turnId !== ds.currentTurnId) return false;
    return !binding || matchesTurnBinding(rec.turnKey, binding);
  });
  const rec = selectCotRecoveryCandidate(candidates);
  if (!rec) {
    const decision = selectCotRecoveryCandidate(cotDecisionMarkers(ds).filter(item => {
      if (ds.currentTurnId && item.rec.turnId !== ds.currentTurnId) return false;
      return !binding || matchesTurnBinding(item.rec.turnKey, binding);
    }).map(item => item.rec));
    if (!decision) return false;
    const recovered = recoveredCotDecisionState(decision);
    if (current) current.pausedForRestore = true;
    states.set(ds, recovered);
    retiredKeys.set(ds, Array.isArray(decision.retiredKeys)
      ? decision.retiredKeys.filter((k: unknown) => typeof k === 'string').slice(-RECENT_COT_STATES_MAX) : []);
    rememberRecentState(ds, recovered);
    recordCotDecisionCheckpoint(ds, recovered);
    const parsed = parseTurnKey(decision.turnKey);
    if (parsed) retireSupersededCotMarkers(ds, {
      turnId: decision.turnId, dispatchAttempt: parsed.attempt,
      cotWorkerGeneration: parsed.workerGeneration, cotSegment: parsed.segment,
    }, true);
    return true;
  }
  const state = recoveredCotState(rec);
  if (current) current.pausedForRestore = true;
  states.set(ds, state);
  // A crash may leave both the stronger orphan marker and the older pre-create
  // decision. Adopting the remote entity must retire the stale decision even
  // though this recovered state never owned its nonce.
  clearCotDecisionCheckpoint(ds, state, true);
  retiredKeys.set(ds, Array.isArray(rec.retiredKeys) ? rec.retiredKeys.filter((k: unknown) => typeof k === 'string').slice(-RECENT_COT_STATES_MAX) : []);
  rememberRecentState(ds, state);
  recordCotOrphanMarker(ds, state);
  const recovered = parseTurnKey(rec.turnKey);
  if (recovered) {
    retireSupersededCotMarkers(ds, {
      turnId: rec.turnId, dispatchAttempt: recovered.attempt,
      cotWorkerGeneration: recovered.workerGeneration, cotSegment: recovered.segment,
    }, true);
  }
  return true;
}

function clearCotOrphanMarker(state: CotState): void {
  if (!state.cotId || state.retainOrphanMarker) return;
  try { unlinkSync(join(cotOrphanDir(), `${state.cotId}.json`)); } catch { /* already gone */ }
}

/** Do not publish a terminal that recovery would later mistake for live work.
 * A transient disk error keeps one retry while the owning process survives. */
function checkpointCotTerminal(ds: DaemonSession, state: CotState): boolean {
  if (recordCotOrphanMarker(ds, state) || !state.recovery || !state.cotId) {
    if (state.terminalCheckpointRetry) clearTimeout(state.terminalCheckpointRetry);
    state.terminalCheckpointRetry = undefined;
    return true;
  }
  if (!recoveryIdentityMatches(ds, state.recovery)) return false;
  if (!state.terminalCheckpointRetry) {
    state.terminalCheckpointRetry = setTimeout(() => {
      state.terminalCheckpointRetry = undefined;
      if (state.settled) return;
      if (!checkpointCotTerminal(ds, state)) return;
      state.pausedForRestore = false;
      if (state.disabled) {
        // The retry can fire a second after the checkpoint failure; the
        // publisher may have retired in that window, so the shared disabled
        // closer re-runs the ownership guard instead of trusting finishStatus.
        closeDisabledCot(ds, state);
      } else void pump(ds, state);
    }, 1000);
    state.terminalCheckpointRetry.unref?.();
  }
  return false;
}

/**
 * Mandatory pre-PUT checkpoint for a terminal batch whose clock has already
 * advanced. Unlike {@link checkpointCotTerminal}, a failed write blocks the
 * send for EVERY session (not just recovery): emitting terminal events with a
 * non-durable clock would let a crash reuse the terminal timestamps. On failure
 * arm the same bounded 1s retry and return false; the caller must not PUT.
 */
function persistTerminalClockOrRetry(ds: DaemonSession, state: CotState): boolean {
  if (recordCotOrphanMarker(ds, state)) {
    if (state.terminalCheckpointRetry) clearTimeout(state.terminalCheckpointRetry);
    state.terminalCheckpointRetry = undefined;
    return true;
  }
  // Identity changed: this state no longer owns the marker. Do not arm a retry
  // or let the pump re-enter; the finally condition also excludes mismatch.
  if (state.recovery && !recoveryIdentityMatches(ds, state.recovery)) return false;
  if (!state.terminalCheckpointRetry) {
    state.terminalCheckpointRetry = setTimeout(() => {
      state.terminalCheckpointRetry = undefined;
      if (state.settled) return;
      // Re-check ownership before re-entering the pump (identity may have changed).
      if (state.recovery && !recoveryIdentityMatches(ds, state.recovery)) return;
      state.pausedForRestore = false;
      if (state.disabled) closeDisabledCot(ds, state);
      else void pump(ds, state);
    }, 1000);
    state.terminalCheckpointRetry.unref?.();
  }
  return false;
}

/**
 * Close CoT bubbles orphaned by a previous daemon generation. Call once at
 * startup after this daemon's bot is registered (needs its client).
 *
 * `selfLarkAppId` scoping is load-bearing: per-bot PM2 daemons share one
 * dataDir, so cot-orphans/ holds every bot's markers and daemons restart
 * concurrently. Each daemon may only consume ITS OWN markers — touching a
 * sibling's would delete the marker without being able to close the bubble
 * (its client isn't registered here), recreating the forever-spinning bubble
 * this mechanism exists to prevent. Unreadable/incomplete markers are the one
 * exception: no daemon could ever act on them, so they're swept as garbage.
 */
export async function sweepOrphanCotMessages(
  selfLarkAppId: string,
  canResume?: (binding: CotRecoveryBinding) => boolean | 'done',
): Promise<void> {
  let files: string[];
  try { files = readdirSync(cotOrphanDir()); } catch { return; } // no dir → nothing pending
  for (const f of files) {
    const p = join(cotOrphanDir(), f);
    let parsedMarker = false;
    try {
      if (!f.endsWith('.json')) continue;
      const rec = JSON.parse(readFileSync(p, 'utf8')) as {
        larkAppId?: string; cotId?: string; messageId?: string; version?: number;
        resumable?: boolean; sessionId?: string; chatId?: string; turnId?: string; turnKey?: string; finishStatus?: string;
        createPending?: boolean; terminalPending?: boolean; decisionPending?: boolean; nativeSessionId?: string; targetKey?: string;
        prologueStarted?: boolean; lastReasoningId?: string; reasoningOpenId?: string | null;
        lastEventTimestamp?: unknown; noticeSent?: boolean;
      };
      parsedMarker = true;
      if (rec.terminalPending) continue; // consumed by the matching session's recovery path
      if (rec.decisionPending) continue; // pre-create decision: consumed by the matching session
      if (rec.createPending) continue; // unresolved POST: never create/complete speculatively
      if (rec.larkAppId && rec.cotId && rec.messageId) {
        if (rec.larkAppId !== selfLarkAppId) continue; // sibling daemon's marker — leave it
        if (rec.version === 2 && rec.resumable && !rec.finishStatus && rec.sessionId && rec.chatId && rec.turnId
          && rec.nativeSessionId && rec.targetKey) {
          const disposition = canResume?.({ larkAppId: rec.larkAppId, sessionId: rec.sessionId, chatId: rec.chatId,
            turnId: rec.turnId, turnKey: rec.turnKey, nativeSessionId: rec.nativeSessionId, targetKey: rec.targetKey });
          if (disposition === true) continue;
          if (disposition === 'done') {
            // A failed completion may outlive the bounded session receipts.
            // Preserve the terminal decision before the first network await.
            rec.finishStatus = 'done';
            rec.resumable = false;
            const tmp = `${p}.${process.pid}.tmp`;
            writeFileSync(tmp, JSON.stringify(rec), { mode: 0o600 });
            renameSync(tmp, p);
          }
        }
        const c = getBotClient(rec.larkAppId);
        if (rec.finishStatus !== 'done' && rec.noticeSent !== true) {
          // Annotate BEFORE terminating. Order is forced by the API, not a
          // preference: once a CoT is completed every later append is rejected
          // with "COT already in terminal state" (verified against the live
          // endpoint), so a note added after the complete would silently never
          // render. Best-effort — a failed note must still fall through to the
          // complete below, since an un-terminated bubble spins on「执行中」
          // forever, which is strictly worse than an unannotated one.
          //
          // Use the error completion endpoint after the notice. RUN_FINISHED
          // would label this abandoned progress stream as completed even though
          // the external CLI can still be executing the original task.
          try {
            if (getBot(rec.larkAppId)?.config?.topicUnavailablePolicy === 'stop') {
              const { assertMessageWriteAllowed } = await import('./client.js');
              await assertMessageWriteAllowed(rec.larkAppId, rec.messageId);
            }
            const orphanLastReasoningId = typeof rec.lastReasoningId === 'string' && rec.lastReasoningId.length > 0
              ? rec.lastReasoningId
              : undefined;
            const orphanClock: EventClock = {
              lastEventTimestamp: validMarkerTimestamp(rec.lastEventTimestamp),
            };
            const noticeEvents = prepareCotEvents(
              bracketedInterruptedNoticeEvents(
                rec.larkAppId,
                markerReasoningOpenId(rec),
                orphanLastReasoningId,
                'cot.interrupted',
                orphanClock,
              ),
              rec.larkAppId,
            );
            // Durably advance the clock BEFORE the PUT. This checkpoint is a
            // precondition for sending: if it cannot be written we must not PUT
            // unchecked events (otherwise an ACK loss would make the retry reuse
            // timestamps). A write/rename failure propagates to the outer catch,
            // which skips the PUT and still runs completion below. If the server
            // accepts the notice but the ACK is lost (or complete later fails),
            // the persisted clock makes the retry strictly monotonic. The span
            // stays open and noticeSent stays unset until explicit code===0.
            const advancedTimestamp = validMarkerTimestamp(orphanClock.lastEventTimestamp);
            if (advancedTimestamp !== undefined) {
              const preTmp = `${p}.${process.pid}.pretmp`;
              writeFileSync(preTmp, JSON.stringify({ ...rec, lastEventTimestamp: advancedTimestamp }), { mode: 0o600 });
              renameSync(preTmp, p);
            }
            const noticeResponse = await c.request({
              method: 'PUT',
              url: '/open-apis/im/v1/message_cot',
              data: {
                cot_id: rec.cotId,
                message_id: rec.messageId,
                events: noticeEvents,
              },
              timeout: COT_REQUEST_TIMEOUT_MS,
            } as any);
            if (cotAlreadyTerminal(noticeResponse)) {
              try { unlinkSync(p); } catch { /* retry on the next sweep */ }
              continue;
            }
            assertCotResponse(rec.larkAppId, noticeResponse);
            // Legacy mode tolerates non-zero business codes in assertCotResponse;
            // a notice that was not accepted must not be recorded as delivered,
            // otherwise a failed completion would make every later sweep skip it.
            if (noticeResponse?.code !== 0) {
              logger.warn(`[cot] orphan notice ${rec.cotId} not accepted (code=${noticeResponse?.code}); will retry`);
            } else {
            // Persist notice delivery + closed span after explicit acceptance.
            // The advanced clock was already checkpointed before the PUT.
            try {
              const tmp = `${p}.${process.pid}.tmp`;
              writeFileSync(tmp, JSON.stringify({
                ...rec,
                reasoningOpenId: null,
                noticeSent: true,
                ...(advancedTimestamp !== undefined
                  ? { lastEventTimestamp: advancedTimestamp }
                  : {}),
              }), { mode: 0o600 });
              renameSync(tmp, p);
            } catch { /* best-effort */ }
            }
          } catch (err) {
            if (err instanceof TopicSendError) throw err;
            logger.warn(`[cot] orphan notice ${rec.cotId}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        if (getBot(rec.larkAppId)?.config?.topicUnavailablePolicy === 'stop') {
          const { assertMessageWriteAllowed } = await import('./client.js');
          await assertMessageWriteAllowed(rec.larkAppId, rec.messageId);
        }
        const completionClaim = acquireCotCompletionClaim(rec.cotId);
        if (!completionClaim) continue;
        let completeResponse: any;
        try {
          completeResponse = await c.request({
            method: 'POST',
            url: `/open-apis/im/v1/message_cot/complete/${encodeURIComponent(rec.cotId)}`,
            params: { message_id: rec.messageId, reason: rec.finishStatus === 'done' ? 'done' : 'error' },
            timeout: COT_REQUEST_TIMEOUT_MS,
          } as any);
          if (!cotAlreadyTerminal(completeResponse)) {
            assertCotResponse(rec.larkAppId, completeResponse);
            const legacyInterruption = rec.finishStatus !== 'done'
              && !rec.resumable && !rec.nativeSessionId && !rec.targetKey;
            if (rec.version === 2 && cotCompletionRejected(completeResponse?.code, legacyInterruption)) {
              throw new Error(`CoT completion rejected: ${completeResponse.code}`);
            }
          }
        } finally {
          releaseCotCompletionClaim(completionClaim);
        }
        logger.info(`[cot] orphan closed cot=${rec.cotId}`);
      }
    } catch (err) {
      if (err instanceof TopicSendError) {
        logger.warn(`[cot] orphan retained while its topic is unavailable: ${err.message}`);
        continue;
      }
      logger.warn(`[cot] orphan sweep ${f}: ${err instanceof Error ? err.message : String(err)}`);
      // Invalid JSON has no usable identity; transport failures must retain it.
      if (parsedMarker || !(err instanceof SyntaxError)) continue;
    }
    try { unlinkSync(p); } catch { /* best-effort */ }
  }
}

function baseTurnKeyOf(msg: { turnId: string; dispatchAttempt?: number }): string {
  return `${msg.turnId}|${msg.dispatchAttempt ?? ''}`;
}

function validWorkerGeneration(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** Full rollover-stream base. The ungenerated base remains the turn/attempt
 * identity used by terminal and early-terminal bookkeeping. */
function streamBaseKeyOf(msg: CotTimelineBinding): string {
  const generation = validWorkerGeneration(msg.cotWorkerGeneration);
  return `${baseTurnKeyOf(msg)}${generation !== undefined ? `#g${generation}` : ''}`;
}

function turnKeyOf(msg: CotTimelineBinding): string {
  const base = streamBaseKeyOf(msg);
  return typeof msg.cotSegment === 'number' && Number.isInteger(msg.cotSegment) && msg.cotSegment > 0
    ? `${base}#s${msg.cotSegment}`
    : base;
}

interface ParsedCotTurnKey {
  turnId: string;
  attempt: number | undefined;
  workerGeneration: number | undefined;
  segment: number;
  /** Generation-scoped stream base, excluding only cotSegment. */
  baseKey: string;
  /** Generation-independent turn/attempt identity used by terminal. */
  turnBaseKey: string;
}

function parseTurnKey(turnKey: string): ParsedCotTurnKey | undefined {
  const sep = turnKey.lastIndexOf('|');
  if (sep <= 0) return undefined;
  const turnId = turnKey.slice(0, sep);
  const rest = turnKey.slice(sep + 1);
  const match = /^([^#]*)(?:#g(\d+))?(?:#s(\d+))?$/.exec(rest);
  if (!match) return undefined;
  const [, attemptStr, generationStr, segmentStr] = match;
  const workerGeneration = generationStr === undefined ? undefined : Number(generationStr);
  const segment = segmentStr === undefined ? 0 : Number(segmentStr);
  if ((workerGeneration !== undefined && (!Number.isSafeInteger(workerGeneration) || workerGeneration <= 0))
    || !Number.isSafeInteger(segment) || segment < 0) return undefined;
  const attempt = attemptStr === ''
    ? undefined
    : (/^\d+$/.test(attemptStr) && Number.isSafeInteger(Number(attemptStr)) ? Number(attemptStr) : undefined);
  const generationSuffix = workerGeneration !== undefined ? `#g${workerGeneration}` : '';
  return {
    turnId, attempt, workerGeneration, segment,
    baseKey: `${turnId}|${attemptStr}${generationSuffix}`,
    turnBaseKey: `${turnId}|${attemptStr}`,
  };
}

function dispatchAttemptFromTurnKey(turnId: string, turnKey: string): number | undefined {
  const parsed = parseTurnKey(turnKey);
  return parsed?.turnId === turnId ? parsed.attempt : undefined;
}

function matchesTurnBinding(turnKey: string, binding: CotTimelineBinding): boolean {
  if (binding.cotSegment !== undefined) return turnKey === turnKeyOf(binding);
  const parsed = parseTurnKey(turnKey);
  if (!parsed) return false;
  return validWorkerGeneration(binding.cotWorkerGeneration) !== undefined
    ? parsed.baseKey === streamBaseKeyOf(binding)
    : parsed.turnBaseKey === baseTurnKeyOf(binding);
}

function compareCotTimeline(left: ParsedCotTurnKey, right: ParsedCotTurnKey): number {
  const generationDiff = (left.workerGeneration ?? 0) - (right.workerGeneration ?? 0);
  return generationDiff || left.segment - right.segment;
}

function findLatestStateForTurn(
  ds: DaemonSession,
  binding: CotTimelineBinding,
): CotState | undefined {
  const current = states.get(ds);
  if (current && matchesTurnBinding(current.turnKey, binding)) return current;
  const recent = recentStates.get(ds);
  if (!recent) return undefined;
  if (binding.cotSegment !== undefined) return recent.get(turnKeyOf(binding));
  let matched: CotState | undefined;
  let parsedMatched: ParsedCotTurnKey | undefined;
  for (const state of recent.values()) {
    if (!matchesTurnBinding(state.turnKey, binding)) continue;
    const parsed = parseTurnKey(state.turnKey);
    if (parsed && (!parsedMatched || compareCotTimeline(parsed, parsedMatched) > 0)) {
      matched = state;
      parsedMatched = parsed;
    }
  }
  return matched;
}

/**
 * Whether an early-terminal late `msg` is an OLDER timeline than the live CoT
 * `state` it would replace. The unified-mode guard uses this to swallow stale
 * events while letting the current turn's / a newer attempt's terminal-injected
 * 补建 path run:
 * - Different turnId: direction follows the daemon's current-turn authority
 *   (`ds.currentTurnId`). A non-current incoming turn is stale; when
 *   currentTurnId is unknown the predicate stays conservative (block).
 * - Same turnId: direction follows dispatchAttempt ordering. An unmarked
 *   update is the legacy first dispatch (older than a numeric retry); a
 *   numeric attempt is newer than an unmarked live state. Equal attempts
 *   compare rolling `cotSegment`.
 */
function isStaleEarlyTerminalKey(
  ds: DaemonSession,
  msg: CotTimelineBinding,
  state: CotState,
): boolean {
  if (msg.turnId !== state.turnId) {
    return !ds.currentTurnId || ds.currentTurnId !== msg.turnId;
  }
  const incomingAttempt = msg.dispatchAttempt;
  const liveParsed = parseTurnKey(state.turnKey);
  const liveAttempt = liveParsed?.attempt;
  if (incomingAttempt !== liveAttempt) {
    if (incomingAttempt === undefined || liveAttempt === undefined) {
      return incomingAttempt === undefined && liveAttempt !== undefined;
    }
    return incomingAttempt < liveAttempt;
  }
  const incomingGeneration = validWorkerGeneration(msg.cotWorkerGeneration) ?? 0;
  const liveGeneration = liveParsed?.workerGeneration ?? 0;
  if (incomingGeneration !== liveGeneration) return incomingGeneration < liveGeneration;
  const incomingSeg = typeof msg.cotSegment === 'number' && msg.cotSegment > 0 ? msg.cotSegment : 0;
  return incomingSeg < (liveParsed?.segment ?? 0);
}

/** Effective per-session gate: the native switch for the accepted display mode
 *  (legacy cotEnabled defaults ON; unified replyCardNativeCot defaults OFF),
 *  AND the chat not opted out via
 *  `/cot off` (`noCotChats`). Read fresh from the in-memory registry so
 *  `/cot` toggles apply from the next update without a daemon restart.
 *  `/cot show` (`ds.cotForced`) overrides both switches for one turn —
 *  apiOnly and private replies stay hard blocks for this public channel. */
export function cotEnabled(ds: DaemonSession, mode: TurnReplyCardMode = 'legacy'): boolean {
  return cotAllowed(ds, mode, false);
}

// A click overrides only the bot's automatic display preference, never chat exclusions.
function cotAllowed(ds: DaemonSession, mode: TurnReplyCardMode, manual: boolean): boolean {
  if (isSilentMessageListenerSession(ds.session)) return false;
  // Native personal-substitute answers are sent as the owner. The selected Bot
  // is deliberately absent from these chats, so even a forced Bot CoT display
  // would only issue a doomed Bot-identity CreateCOT request.
  if (ds.session.nativeGroupSubstitute === true
      || (ds.chatType === 'p2p' && ds.session.substitutePersonalBridge === true)) return false;
  try {
    const cfg = getBot(ds.larkAppId).config;
    if (!larkTransportEnabled({ chatId: ds.chatId, apiOnly: cfg.apiOnly })) return false;
    if (privateReplyEnabled(ds.session)) return false;
    if (ds.cotForced) return true;
    return (mode === 'legacy' ? manual || cfg.cotEnabled !== false : cfg.replyCardNativeCot === true)
      && !(ds.chatId && cfg.noCotChats?.includes(ds.chatId));
  } catch {
    return false;
  }
}

/** 思考气泡是否附带工具输出（TOOL_CALL_RESULT 代码块）：bot 级
 *  `thinkingCardToolResult`，默认 ON，只有显式 false 关闭。每个 entry 现场读
 *  注册表，改配置下一批推送即生效；读不到 bot 按开处理，保持既有渲染。 */
export function cotToolResultEnabled(ds: DaemonSession): boolean {
  try {
    return getBot(ds.larkAppId).config.thinkingCardToolResult !== false;
  } catch {
    return true;
  }
}

/** 思考气泡是否显示内部 thinking 段落：bot 级 `cotShowThinking`，默认 ON，
 *  只有显式 false 隐藏。关闭时跳过 `thinking` 节点且不插入占位 reasoning，
 *  同时保留中间旁白（`text`）与工具调用/结果；每个 entry 现场读注册表，改配置即生效。 */
export function cotThinkingEnabled(ds: DaemonSession): boolean {
  try {
    return getBot(ds.larkAppId).config.cotShowThinking !== false;
  } catch {
    return true;
  }
}

/** Unified 回复轮的独立原生思考气泡是否显示工具节点：bot 级
 * `replyCardShowTools`，默认 ON。legacy 原生气泡不读取这个卡系开关。
 * `/cot show`（`ds.cotForced`）保持原生通道既有的单轮显式召唤行为。
 * 每个 entry 现场读注册表；已观察调用的配对决策由 CotState.toolCallStates 固定。 */
export function cotToolCallsEnabled(ds: DaemonSession, mode: TurnReplyCardMode = 'legacy'): boolean {
  if (mode === 'legacy' || ds.cotForced) return true;
  try {
    return getBot(ds.larkAppId).config.replyCardShowTools !== false;
  } catch {
    return true;
  }
}

function shouldStripCotSentinels(ds: Pick<DaemonSession, 'session'> & Partial<Pick<DaemonSession, 'initConfig'>>): boolean {
  return !ds.session.adoptedFrom && !ds.initConfig?.adoptMode;
}

/** Strip internal bridge sentinel lines (`BOTMUX_NOTHING_TO_SEND` / legacy
 *  `BOTMUX_NO_REPLY`) and trailing memory-citation envelopes from mid-turn
 *  narration before rendering so control tokens never leak into exposed CoT
 *  `TEXT_MESSAGE_*` nodes. In adopt mode the model is unaware of botmux, so
 *  literal tokens are preserved to stay consistent with the reply card. */
export function sanitizeCotText(text: string, stripSentinels = true): string {
  const cleaned = stripSentinels
    ? stripTrailingMemoryCitationAndSentinel(text)
    : stripTrailingMemoryCitation(text);
  return cleaned.trim().length > 0 ? cleaned : '';
}

/** 本轮还有没有能显示的内容。工具类 entry（tool_call / tool_result）只有在
 *  `replyCardShowTools !== false` 时才算可见。 */
function hasVisibleCotEntries(entries: readonly CotEntry[], showThinking: boolean, showTools: boolean, stripSentinels = true): boolean {
  return entries.some(entry => {
    if (entry.kind === 'thinking') {
      // The terminal cap ellipsis is a size-limit notice rather than private
      // reasoning: admit it even when thinking is hidden, otherwise a cap-only
      // snapshot creates no bubble and the renderer's visible-text fallback is
      // unreachable (old workers / a live `/cot thinking off`).
      return showThinking || entry.text === '…';
    }
    if (entry.kind === 'text') return sanitizeCotText(entry.text, stripSentinels).length > 0;
    return showTools;
  });
}

type EventClock = Pick<CotState, 'lastEventTimestamp'>;

function validMarkerTimestamp(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function nextEventTimestamp(clock: EventClock): number {
  const now = Date.now();
  const prev = validMarkerTimestamp(clock.lastEventTimestamp) ?? 0;
  const ts = Math.max(now, prev + 1);
  clock.lastEventTimestamp = ts;
  return ts;
}

function ev(eventType: string, content: unknown, clock: EventClock): CotEvent {
  return { event_type: eventType, content: JSON.stringify(content), timestamp: nextEventTimestamp(clock) };
}

function splitDeltaByUtf8Budget(text: string, budget: number): string[] {
  const chunks: string[] = [];
  let chunk = '';
  let chunkBytes = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(JSON.stringify(ch), 'utf8') - 2;
    if (chunk.length > 0 && chunkBytes + chBytes > budget) {
      chunks.push(chunk);
      chunk = '';
      chunkBytes = 0;
    }
    chunk += ch;
    chunkBytes += chBytes;
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

function chunkedDeltaEvents(
  eventType: 'REASONING_MESSAGE_CONTENT' | 'TEXT_MESSAGE_CONTENT' | 'TOOL_CALL_ARGS',
  baseFields: Record<string, unknown>,
  text: string,
  clock: EventClock,
): CotEvent[] {
  const whole = JSON.stringify({ ...baseFields, delta: text });
  if (Buffer.byteLength(whole, 'utf8') <= COT_EVENT_CONTENT_MAX_BYTES) {
    return [{ event_type: eventType, content: whole, timestamp: nextEventTimestamp(clock) }];
  }
  const baseBytes = Buffer.byteLength(JSON.stringify({ ...baseFields, delta: '' }), 'utf8');
  const budget = Math.max(64, COT_EVENT_CONTENT_MAX_BYTES - baseBytes);
  return splitDeltaByUtf8Budget(text, budget).map(delta =>
    ev(eventType, { ...baseFields, delta }, clock),
  );
}

/** Split a delta string into one or more *_CONTENT events so every serialized
 *  event payload stays under Feishu's 4096-byte single-event ceiling without
 *  splitting surrogate pairs. Normal entries fit in one event unchanged. */
function contentDeltaEvents(
  eventType: 'REASONING_MESSAGE_CONTENT' | 'TEXT_MESSAGE_CONTENT',
  messageId: string,
  text: string,
  clock: EventClock,
): CotEvent[] {
  return chunkedDeltaEvents(eventType, { messageId }, text, clock);
}

function toolCallArgsEvents(
  toolCallId: string,
  args: string,
  parentMessageId: string | undefined,
  clock: EventClock,
): CotEvent[] {
  if (args.length === 0) return [];
  return chunkedDeltaEvents(
    'TOOL_CALL_ARGS',
    { toolCallId, ...(parentMessageId ? { parentMessageId } : {}) },
    args,
    clock,
  );
}

/**
 * Visible notice for a progress stream abandoned during restart or worker loss.
 * RUN_FINISHED is deliberately omitted: even with matching thread/run IDs,
 * status=interrupted rendered as Completed in a live probe. Callers append this
 * notice before closing through the explicit error-completion endpoint.
 *
 * Shared by abandonment paths, with cause-specific copy:
 *   - graceful shutdown (still holds the in-memory state),
 *   - the next generation's orphan sweep (only has the marker file),
 *   - worker loss while the daemon stays alive.
 *
 * Callers MUST send this BEFORE terminating the CoT. Completing first is
 * irreversible: a later append is rejected with "COT already in terminal
 * state" (verified against the live endpoint), so the note would silently
 * never appear.
 */
function interruptedNoticeEvents(
  larkAppId: string,
  lastReasoningId: string | undefined,
  noticeKey: 'cot.interrupted' | 'cot.worker_disconnected',
  clock: EventClock,
): CotEvent[] {
  const mid = `reasoning-interrupted-${lastReasoningId ?? 'orphan'}`;
  return [
    ev('REASONING_MESSAGE_START', { messageId: mid, role: 'reasoning' }, clock),
    ev('REASONING_MESSAGE_CONTENT', { messageId: mid, delta: t(noticeKey, {}, localeForBot(larkAppId)) }, clock),
    ev('REASONING_MESSAGE_END', { messageId: mid }, clock),
  ];
}

/** Backwards-compatible recovery of whether a marker's reasoning span was open:
 *  - explicit non-empty string → that span is open
 *  - explicit null → span is closed
 *  - absent (pre-change marker) → old prologues opened reasoning right after RUN_STARTED */
function markerReasoningOpenId(rec: {
  reasoningOpenId?: unknown;
  prologueStarted?: unknown;
  lastReasoningId?: unknown;
  turnId?: unknown;
}): string | undefined {
  if (typeof rec.reasoningOpenId === 'string' && rec.reasoningOpenId.length > 0) {
    return rec.reasoningOpenId;
  }
  if (rec.reasoningOpenId === null) return undefined;
  const lastReasoningId = typeof rec.lastReasoningId === 'string' && rec.lastReasoningId.length > 0
    ? rec.lastReasoningId
    : undefined;
  if (rec.prologueStarted === true || lastReasoningId) {
    return lastReasoningId ?? (typeof rec.turnId === 'string' && rec.turnId ? `reasoning-${rec.turnId}-1` : 'reasoning-orphan');
  }
  return undefined;
}

/** Emit an interrupted notice inside a balanced REASONING_START / REASONING_END span. */
function bracketedInterruptedNoticeEvents(
  larkAppId: string,
  reasoningOpenId: string | undefined,
  lastReasoningId: string | undefined,
  noticeKey: 'cot.interrupted' | 'cot.worker_disconnected',
  clock: EventClock,
): CotEvent[] {
  const openId = reasoningOpenId ?? `reasoning-interrupted-${lastReasoningId ?? 'orphan'}`;
  return [
    ...(!reasoningOpenId ? [ev('REASONING_START', { messageId: openId }, clock)] : []),
    ...interruptedNoticeEvents(larkAppId, lastReasoningId, noticeKey, clock),
    ev('REASONING_END', { messageId: openId }, clock),
  ];
}

/**
 * Create-time placement, mirroring sessionReply's reply-target routing.
 *
 * `origin_message_id` alone only PARENTS the bubble (message.get shows
 * parent/root but no thread_id) — in a topic group it renders at CHAT level,
 * outside the topic. Landing inside requires `reply_in_thread: true` on the
 * create, same semantics as the ordinary reply API (verified empirically:
 * origin+flag → thread_id=omt_*, origin alone → none). So thread targets
 * (topic sessions, and chat-scope turns folded into a topic) set the flag on
 * their anchor; quote targets anchor without the flag; plain chat-scope turns
 * keep the old behavior — anchor to the triggering message when it is a real
 * Lark id (synthetic scheduler ids → bare chat-level bubble). The flag must
 * NEVER ride a plain-group anchor: reply_in_thread on a non-topic message
 * spawns a brand-new topic.
 *
 * Resolution goes through `frozenReplyContextForTurn × fallbackTurnId` — the
 * EXACT composition the streaming card uses (captureStreamingCardReplyTarget),
 * not the live `resolveSessionReplyTarget`. The two diverge on a busy session:
 * `replyTargets` is capped at 32 (REPLY_TARGETS_MAX) while `turnReplyContexts`
 * holds 256, so a turn registered at message-arrival can have its live entry
 * pruned before its first `thinking_update` creates the bubble — the frozen
 * context still says `{thread, om_fold}` where the live one has degraded to
 * `{plain}`. That would resurrect this very bug in the chat-scope fold-back
 * case. `fallbackTurnId` additionally covers entries with no turn context of
 * their own (`/cot show`), which then follow the session's current target.
 *
 * The `om_` shape check is a fuse, not decoration: `session.rootMessageId` is
 * NOT always a message id on a thread-scope session — a silent new-topic
 * schedule stores a virtual `schedule-run:<task>:<uuid>` anchor, chat-scope
 * keeps the chatId there as an audit seed, and `schedule add --topic
 * --root-msg-id <any string>` has no `om_` validation on the way in (the
 * cross-thread fire path at session-manager.ts:3255 anchors it verbatim
 * without ever probing it, so it does not self-heal). Feishu rejects a
 * non-`om_` origin, and a failed create disables thinking for the WHOLE turn —
 * strictly worse than a chat-level bubble. So degrade instead of throwing it
 * over the wire. (See the same constraint recorded in ask-card.ts:49.)
 */
function cotPlacement(ds: DaemonSession, state: Pick<CotState, 'turnId'>): { origin_message_id?: string; reply_in_thread?: boolean } {
  const target = frozenReplyContextForTurn(ds, fallbackTurnId(ds, state.turnId)).target;
  if (target.mode === 'thread' || target.mode === 'quote') {
    const anchor = target.rootMessageId;
    if (!anchor.startsWith('om_')) return {};
    return target.mode === 'thread'
      ? { origin_message_id: anchor, reply_in_thread: true }
      : { origin_message_id: anchor };
  }
  return state.turnId.startsWith('om_') ? { origin_message_id: state.turnId } : {};
}

async function assertCotWriteAllowed(ds: DaemonSession, state: CotState, messageId?: string): Promise<void> {
  try {
    const { assertMessageWriteAllowed } = await import('./client.js');
    await assertMessageWriteAllowed(ds.larkAppId, messageId);
    state.retainOrphanMarker = false;
  } catch (error) {
    if (error instanceof TopicSendError) state.retainOrphanMarker = true;
    throw error;
  }
}

function assertCotResponse(larkAppId: string, response: any, state?: CotState): void {
  if (response?.code == null || response.code === 0) return;
  if (getBot(larkAppId)?.config?.topicUnavailablePolicy === 'stop') {
    if (state) state.retainOrphanMarker = true;
    throw new TopicSendError(response.code === 230011 ? 'TOPIC_SEND_BLOCKED' : 'TOPIC_SEND_CHECK_FAILED',
      'CoT 写入未成功，保留恢复记录；不要更换目标。');
  }
  if (state?.recovery) throw new Error(`CoT request rejected: ${response.code}`);
  // Legacy keeps its existing response handling; strict business-code checks are opt-in.
}

/** Only the provider's explicit terminal-state receipt confirms an unknown
 * completion outcome. Do not guess undocumented numeric codes or accept a
 * transport exception merely because its message mentions terminal state. */
function cotAlreadyTerminal(response: any): boolean {
  return typeof response?.code === 'number' && response.code !== 0
    && typeof response.msg === 'string'
    && /^COT already in terminal state\.?$/i.test(response.msg.trim());
}

const DEFAULT_COT_APPEND_RETRY_DELAYS_MS: readonly number[] = [500, 1_500];
let cotAppendRetryDelaysMs: readonly number[] = DEFAULT_COT_APPEND_RETRY_DELAYS_MS;

/** Test seam for deterministic zero-delay retry assertions. */
export function setCotAppendRetryDelaysForTest(delays?: readonly number[]): void {
  cotAppendRetryDelaysMs = delays ?? DEFAULT_COT_APPEND_RETRY_DELAYS_MS;
}

const RETRYABLE_COT_TRANSPORT_CODES = new Set([
  'ECONNABORTED', 'ERR_SOCKET_CLOSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'UND_ERR_SOCKET',
]);
const RETRYABLE_COT_BUSINESS_CODES = new Set([10011, 99991400]);

function isRetryableCotAppendError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if (err instanceof TopicSendError) return false;
  const anyErr = err as { code?: unknown; status?: unknown; response?: { status?: unknown }; message?: unknown };
  if (typeof anyErr.code === 'string' && RETRYABLE_COT_TRANSPORT_CODES.has(anyErr.code)) return true;
  const httpStatus = typeof anyErr.status === 'number'
    ? anyErr.status
    : (typeof anyErr.response?.status === 'number' ? anyErr.response.status : undefined);
  if (httpStatus === 429 || (httpStatus !== undefined && httpStatus >= 502 && httpStatus <= 504)) return true;
  // Covers the legacy-gateway shape HTTP 400 + response.data.code (e.g. 99991400)
  // and a numeric top-level `code`; extractLarkBusinessCode also covers the
  // historical `(code: N)` message shape.
  const structuredCode = extractLarkBusinessCode(err);
  if (structuredCode !== undefined && RETRYABLE_COT_BUSINESS_CODES.has(structuredCode)) return true;
  const msg = typeof anyErr.message === 'string' ? anyErr.message : '';
  if (/timeout of \d+ms exceeded|socket is closed|ECONNABORTED|ERR_SOCKET_CLOSED|ECONNRESET|ETIMEDOUT/i.test(msg)) {
    return true;
  }
  const bizMatch = /^CoT request rejected:\s*(\d+)$/.exec(msg.trim());
  if (bizMatch && RETRYABLE_COT_BUSINESS_CODES.has(Number(bizMatch[1]))) return true;
  return false;
}

async function sleepRetryDelay(ms: number): Promise<void> {
  if (ms <= 0) {
    await Promise.resolve();
    return;
  }
  await new Promise<void>(resolve => setTimeout(resolve, ms));
}

async function apiCreate(ds: DaemonSession, state: CotState): Promise<void> {
  const placement = cotPlacement(ds, state);
  if (getBot(ds.larkAppId)?.config?.topicUnavailablePolicy === 'stop') {
    const target = frozenReplyContextForTurn(ds, fallbackTurnId(ds, state.turnId)).target;
    if (placement.origin_message_id || target.mode === 'thread' || target.mode === 'quote') {
      await assertCotWriteAllowed(ds, state, placement.origin_message_id);
    }
  }
  const c = getBotClient(ds.larkAppId);
  if (state.owns?.() === false) { clearCreateIntent(ds, state); return; }
  const res = await c.request({
    method: 'POST',
    url: '/open-apis/im/v1/message_cot',
    params: { receive_id_type: 'chat_id' },
    data: {
      receive_id: ds.chatId,
      ...placement,
    },
    timeout: COT_REQUEST_TIMEOUT_MS,
  } as any);
  try {
    assertCotResponse(ds.larkAppId, res, state);
  } catch (err) {
    // Feishu returned an explicit non-zero business code (e.g. 10001/10011):
    // unlike a dropped/timed-out request, we know no remote CoT was created,
    // so release the create-pending marker unless a stop-policy retained it.
    if (!state.retainOrphanMarker && typeof res?.code === 'number' && res.code !== 0) {
      clearCreateIntent(ds, state);
    }
    throw err;
  }
  const cotId = res?.data?.cot_id;
  const messageId = res?.data?.message_id;
  if (typeof cotId !== 'string' || typeof messageId !== 'string' || !cotId || !messageId) {
    throw new Error(`CreateCOT missing ids: ${JSON.stringify(res?.data ?? res).slice(0, 200)}`);
  }
  state.cotId = cotId;
  state.messageId = messageId;
}

async function apiAppend(
  ds: DaemonSession,
  state: CotState,
  events: CotEvent[],
  allowSettled = false,
): Promise<void> {
  if (events.length === 0) return;
  events = prepareCotEvents(events, ds.larkAppId, ds.workingDir ?? ds.session.workingDir);
  const c = getBotClient(ds.larkAppId);
  // PUT body caps events at 50 per call.
  for (let i = 0; i < events.length; i += 50) {
    const chunk = events.slice(i, i + 50);
    for (let attempt = 0; ; attempt++) {
      if (state.owns?.() === false || (!allowSettled && state.settled)) return;
      if (getBot(ds.larkAppId)?.config?.topicUnavailablePolicy === 'stop') {
        await assertCotWriteAllowed(ds, state, state.messageId);
      }
      if (state.pausedForRestore || state.owns?.() === false || (!allowSettled && state.settled)) return;
      try {
        const response = await c.request({
          method: 'PUT',
          url: '/open-apis/im/v1/message_cot',
          data: { cot_id: state.cotId, message_id: state.messageId, events: chunk },
          timeout: COT_REQUEST_TIMEOUT_MS,
        } as any);
        assertCotResponse(ds.larkAppId, response, state);
        // assertCotResponse only throws for recovery-bound turns or the stop
        // policy; legacy sessions deliberately tolerate a non-zero body code.
        // A known transient code still gets the bounded retry below; once the
        // budget is spent, keep the legacy best-effort tolerance and continue.
        const responseBizCode = extractLarkBusinessCode(response);
        if (responseBizCode !== undefined && RETRYABLE_COT_BUSINESS_CODES.has(responseBizCode)) {
          const delayMs = cotAppendRetryDelaysMs[attempt];
          if (delayMs !== undefined
            && !state.pausedForRestore
            && state.owns?.() !== false
            && (allowSettled || !state.settled)) {
            logger.warn(
              `[cot] transient append rejection for turn ${state.turnId.substring(0, 12)} `
              + `(retry ${attempt + 1}/${cotAppendRetryDelaysMs.length}, code=${responseBizCode})`,
            );
            await sleepRetryDelay(delayMs);
            continue;
          }
        }
        break;
      } catch (err) {
        const delayMs = cotAppendRetryDelaysMs[attempt];
        if (delayMs === undefined || !isRetryableCotAppendError(err)
          || state.pausedForRestore || state.owns?.() === false || (!allowSettled && state.settled)) {
          throw err;
        }
        logger.warn(
          `[cot] transient append failure for turn ${state.turnId.substring(0, 12)} (retry ${attempt + 1}/${cotAppendRetryDelaysMs.length}): ${err instanceof Error ? err.message : String(err)}`,
        );
        await sleepRetryDelay(delayMs);
      }
    }
  }
}

/**
 * Strict delivery for a terminal interrupted-notice bracket (always a handful
 * of events, so a single PUT). Unlike {@link apiAppend}, which keeps the
 * legacy best-effort chunk semantics for ordinary batches, this returns true
 * only when the endpoint explicitly accepted the notice (`code === 0`) or the
 * CoT is already terminal. A legacy-tolerated non-zero business code, an
 * ownership/paused short-circuit, or a network failure resolves/rejects as not
 * delivered so callers must not persist `noticeSent` or close the open span.
 */
async function deliverNoticeEvents(
  ds: DaemonSession,
  state: CotState,
  events: CotEvent[],
): Promise<boolean> {
  if (events.length === 0) return true;
  if (state.owns?.() === false || state.pausedForRestore) return false;
  const prepared = prepareCotEvents(events, ds.larkAppId, ds.workingDir ?? ds.session.workingDir);
  if (getBot(ds.larkAppId)?.config?.topicUnavailablePolicy === 'stop') {
    await assertCotWriteAllowed(ds, state, state.messageId);
  }
  if (state.owns?.() === false || state.pausedForRestore) return false;
  const c = getBotClient(ds.larkAppId);
  const response = await c.request({
    method: 'PUT',
    url: '/open-apis/im/v1/message_cot',
    data: { cot_id: state.cotId, message_id: state.messageId, events: prepared.slice(0, 50) },
    timeout: COT_REQUEST_TIMEOUT_MS,
  } as any);
  if (cotAlreadyTerminal(response)) return true;
  assertCotResponse(ds.larkAppId, response, state);
  return response?.code === 0;
}

/** Apply after the topic-policy check. A vanished bubble needs no further
 * interruption cleanup, but recovery-bound and successful closes stay strict. */
function cotCompletionRejected(code: unknown, legacyInterruption: boolean): boolean {
  if (code == null || code === 0) return false;
  return !legacyInterruption || (code !== LARK_CODE_MESSAGE_WITHDRAWN && code !== LARK_CODE_MESSAGE_DELETED);
}

/** Return false on a legacy business rejection: keep the orphan for the
 * next sweep without triggering the pump's immediate transport fallback. */
async function apiComplete(ds: DaemonSession, state: CotState, reason: 'done' | 'error'): Promise<boolean> {
  if (getBot(ds.larkAppId)?.config?.topicUnavailablePolicy === 'stop') {
    await assertCotWriteAllowed(ds, state, state.messageId);
  }
  const c = getBotClient(ds.larkAppId);
  const response = await c.request({
    method: 'POST',
    url: `/open-apis/im/v1/message_cot/complete/${encodeURIComponent(state.cotId!)}`,
    params: { message_id: state.messageId!, reason },
    timeout: COT_REQUEST_TIMEOUT_MS,
  } as any);
  if (cotAlreadyTerminal(response)) return true;
  assertCotResponse(ds.larkAppId, response, state);
  if (cotCompletionRejected(response?.code, reason === 'error' && !state.recovery)) {
    logger.warn(`[cot] completion rejected (code=${response.code}); retained for retry`);
    return false;
  }
  return true;
}

const cotCompletionPromises = new Map<string, Promise<boolean>>();

/** Remove a recovery marker only after a confirmed completion response. The
 * in-process key covers replacement DaemonSession objects; the persistent
 * lease also prevents two daemon processes from completing the same cotId. */
function completeAndClear(ds: DaemonSession, state: CotState, reason: 'done' | 'error'): Promise<boolean> {
  if (!state.cotId) return Promise.resolve(false);
  const key = `${ds.larkAppId}:${ds.session.sessionId}:${state.cotId}`;
  const existing = cotCompletionPromises.get(key);
  if (existing) return existing;
  const completion = (async (): Promise<boolean> => {
    const claim = acquireCotCompletionClaim(state.cotId!);
    if (!claim) return false;
    try {
      if (state.finishStatus && !checkpointCotTerminal(ds, state)) {
        state.settled = false;
        return false;
      }
      if (!(await apiComplete(ds, state, reason))) return false;
      clearCotOrphanMarker(state);
      return true;
    } catch (error) {
      logger.warn(`[cot] completion retained for retry: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    } finally {
      releaseCotCompletionClaim(claim);
    }
  })();
  cotCompletionPromises.set(key, completion);
  void completion.finally(() => {
    if (cotCompletionPromises.get(key) === completion) cotCompletionPromises.delete(key);
  });
  return completion;
}

/** One reasoning message (= one folded node) per thinking entry. */
function reasoningId(state: CotState, index: number): string {
  return `reasoning-${state.turnId}-${(state.nodeOffset ?? 0) + index + 1}`;
}

/** One assistant text message (= one exposed node) per mid-turn narration entry. */
function textId(state: CotState, index: number): string {
  return `text-${state.turnId}-${(state.nodeOffset ?? 0) + index + 1}`;
}

/** Built-in Feishu CoT icon + i18n label key for a CLI tool name. The label
 *  becomes the node's `title` (the bubble shows a readable category like
 *  「执行命令」 instead of `Bash ({"command":…})`; the concrete subject —
 *  command line, file path — is appended by {@link toolTitle}). Matches by
 *  lowercase substring so it works across Claude's Bash/Read/Grep and
 *  MCP-style names without a per-CLI table. */
function toolMeta(name: string): { icon: string; labelKey: string } {
  const n = name.toLowerCase();
  if (n.includes('bash') || n.includes('shell') || n.includes('command') || /(^|[^a-z])exec([^a-z]|$)/.test(n)) return { icon: 'bash', labelKey: 'cot.tool.bash' };
  if (n.includes('write') || n.includes('edit') || n.includes('patch')) return { icon: 'write', labelKey: 'cot.tool.write' };
  if (n.includes('read') || n.includes('notebook')) return { icon: 'read', labelKey: 'cot.tool.read' };
  if (n.includes('grep') || n.includes('glob') || n.includes('search') || n.includes('fetch')) return { icon: 'search', labelKey: 'cot.tool.search' };
  if (n.includes('subagent')) return { icon: 'task', labelKey: 'cot.tool.subagent' };
  if (n === 'swarm' || n.startsWith('swarm_') || n.endsWith('_swarm')) return { icon: 'task', labelKey: 'cot.tool.swarm' };
  if (n.includes('task') || n.includes('todo') || n.includes('plan')) return { icon: 'task', labelKey: 'cot.tool.task' };
  return { icon: 'default', labelKey: 'cot.tool.default' };
}

/**
 * The one-line subject for a tool call, in two forms.
 *
 * `full` is the whole single-line subject; `display` is `full` bounded to the
 * title's layout limit. They are separate because truncation is a RENDERING
 * concern and must not feed logic: resolving the highlight language off the
 * display string silently loses the extension of any path longer than the
 * cap (an 86-char `.ts` path degrades to plaintext), which is a bug reported
 * against the first version of this change.
 *
 * Why the subject lives in the title at all: Feishu's CoT renderer does NOT
 * draw TOOL_CALL_ARGS. Verified by a live A/B in a real chat — a node sending
 * the full JSON args and a control node sending no args event whatsoever
 * render identically, and reshaping the payload (bare string, `{type:'code'}`
 * envelope) changes nothing. A second TOOL_CALL_RESULT on the same call is
 * dropped too, so the title is the only surviving carrier. The args event is
 * still sent — it costs nothing and a future client may render it.
 *
 * `subject` 由转写层在 args 截断**之前**从完整 input 上提取（cot-subject.ts，
 * 与本模块共用同一份字段优先级），是首选载体——长命令 / heredoc / 大 content
 * 的 Write 都不会再丢主题。缺省时回退解析 `args`，兼容只发 args 的旧世代
 * worker：Claude 的 `{"command":…}` JSON、Codex custom_tool_call 的裸脚本、
 * 以及被 600 字符截断后靠正则回捞前导字段的 JSON。所有「拿不到主题」的路径
 * 都返回 ''，调用方保留裸类别标签——即改动前的渲染。
 */
function toolTitleSubject(entry: { args: string; subject?: string }): ToolSubject {
  return boundSubjectForTitle(entry.subject || subjectFromArgsString(entry.args));
}

/** Category label plus the concrete subject when one can be extracted. */
function toolTitle(ds: DaemonSession, entry: Extract<CotEntry, { kind: 'tool_call' }>, labelKey: string, subject: string): string {
  if (entry.compact && entry.name !== 'apply_patch') {
    if (entry.name === 'shell' && subject) return subject;
    if (entry.name !== 'shell') return subject ? `${entry.name} ${subject}` : entry.name;
  }
  const label = t(labelKey, { name: entry.name }, localeForBot(ds.larkAppId));
  return subject.length > 0 ? `${label} · ${subject}` : label;
}
/**
 * Syntax-highlighting language for a tool's output code block.
 *
 * Verified live: the renderer echoes `language` VERBATIM and performs no
 * auto-detection of its own — a made-up value renders as that literal string
 * in the block header, and unmistakably-Python content with no language set
 * still reads「plaintext」. So this must be a WHITELIST, never a passthrough
 * of the file extension: sending `mjs`/`yml`/`tsx` unmapped would print those
 * as the label. Anything unrecognised returns undefined → the field is
 * omitted → the block falls back to「plaintext」, i.e. today's rendering.
 */
const COT_EXT_LANGUAGES: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  py: 'python', rb: 'ruby', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin',
  c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', hpp: 'cpp', cs: 'csharp', swift: 'swift',
  php: 'php', sh: 'bash', bash: 'bash', zsh: 'bash', fish: 'bash',
  json: 'json', yaml: 'yaml', yml: 'yaml', toml: 'toml', xml: 'xml',
  html: 'html', css: 'css', scss: 'scss', sql: 'sql', md: 'markdown',
};

/** Extract the JS script body from a codemode tool call's JSON `args`,
 *  supporting both complete JSON and mid-string truncated JSON from older
 *  workers without ever leaking raw `{"code":` fragments. */
function extractCodemodeScript(args: string): string | undefined {
  const raw = args.trim();
  if (!raw.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const code = (parsed as Record<string, unknown>).code;
      if (typeof code === 'string' && code.trim().length > 0) {
        return code.replace(/^\n+|\s+$/g, '');
      }
      return undefined;
    }
  } catch { /* truncated JSON — try recovering `"code":"..."` below */ }
  const complete = raw.match(/"code"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (complete) {
    try {
      const decoded = JSON.parse(`"${complete[1]}"`);
      if (typeof decoded === 'string' && decoded.trim().length > 0) {
        return decoded.replace(/^\n+|\s+$/g, '');
      }
    } catch { /* invalid escape */ }
    return undefined;
  }
  const partial = raw.match(/"code"\s*:\s*"([\s\S]+)$/);
  if (!partial) return undefined;
  const rawBody = partial[1].endsWith('…') ? partial[1].slice(0, -1) : partial[1];
  // Single forward scan over JSON string tokens: stops cleanly before an
  // unescaped quote or an incomplete trailing escape (`\`, `\u12`), while
  // preserving valid escaped backslashes (`\\`) and literal `\\u12` sequences.
  let end = 0;
  while (end < rawBody.length) {
    const ch = rawBody[end];
    if (ch === '"') break;
    if (ch === '\\') {
      if (end + 1 >= rawBody.length) break;
      if (rawBody[end + 1] === 'u') {
        if (end + 6 > rawBody.length || !/^[0-9a-fA-F]{4}$/.test(rawBody.slice(end + 2, end + 6))) break;
        end += 6;
        continue;
      }
      end += 2;
      continue;
    }
    end += 1;
  }
  const body = rawBody.slice(0, end);
  if (!body) return undefined;
  try {
    let decoded = JSON.parse(`"${body}"`) as string;
    if (/[\uD800-\uDBFF]$/.test(decoded)) decoded = decoded.slice(0, -1);
    const cleaned = decoded.replace(/^\n+|\s+$/g, '');
    return cleaned.length > 0 ? `${cleaned}…` : undefined;
  } catch {
    return undefined;
  }
}

function doubleJsonUtf8Bytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(JSON.stringify(text)), 'utf8') - 6;
}

/** Truncate `text` by UTF-8 bytes of its double-JSON-encoded representation
 *  (TOOL_CALL_RESULT.content is a JSON string embedded inside event.content)
 *  without splitting UTF-16 surrogate pairs. */
function truncateForDoubleJsonBytes(text: string, maxBytes: number): string {
  if (doubleJsonUtf8Bytes(text) <= maxBytes) return text;
  const ellipsisBytes = doubleJsonUtf8Bytes('…');
  if (maxBytes <= ellipsisBytes) return '…';
  const budget = maxBytes - ellipsisBytes;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const chBytes = doubleJsonUtf8Bytes(ch);
    if (used + chBytes > budget) break;
    out += ch;
    used += chBytes;
  }
  return out.length > 0 ? `${out}…` : '…';
}

/** Truncate `text` to `maxBytes` while re-checking local-address sanitization
 *  so cutting a remote Markdown reference-link definition cannot trigger a
 *  post-truncation expansion past Feishu's 4096-byte ceiling in `prepareCotEvents`. */
function truncateSanitizedForDoubleJsonBytes(
  text: string,
  maxBytes: number,
  localCtx: ReturnType<typeof localAddressContextForBot>,
): string {
  let current = text;
  for (let pass = 0; pass < 3; pass++) {
    const cut = truncateForDoubleJsonBytes(current, maxBytes);
    if (cut === current) return cut;
    const rechecked = sanitizeLocalAddressText(cut, localCtx);
    if (rechecked === cut) return cut;
    current = rechecked;
  }
  return truncateForDoubleJsonBytes(current, maxBytes);
}

function buildToolCallResultContent(
  ds: DaemonSession,
  basePayload: Record<string, unknown>,
  script: string | undefined,
  entry: Extract<CotEntry, { kind: 'tool_result' }>,
  language: string | undefined,
  showToolResult: boolean,
): string {
  // Compact failures already carry the ✗ prefix in their result body. Adding
  // the localized failure label here would render two failure markers.
  // Compact failures already carry the ✗ prefix in their result body. Adding
  // the localized failure label here would render two failure markers.
  const resultText = entry.failed && !entry.compactStatus
    ? [t('cot.compact.failed', undefined, localeForBot(ds.larkAppId)), entry.result].filter(Boolean).join('\n')
    : entry.result;
  if (!showToolResult || (!script && resultText.length === 0)) {
    const marker = entry.failed || entry.compactStatus === 'failed' ? 'cot.compact.failed'
      : entry.compactStatus === 'unknown' ? 'cot.compact.unknown' : 'cot.tool.result_done';
    return JSON.stringify({ type: 'text', text: t(marker, undefined, localeForBot(ds.larkAppId)) });
  }
  const localCtx = localAddressContextForBot(ds.larkAppId, ds.workingDir ?? ds.session.workingDir);
  const safeScript = script ? sanitizeLocalAddressText(script, localCtx) : undefined;
  const safeResult = resultText.length > 0 ? sanitizeLocalAddressText(resultText, localCtx) : '';
  const budgetFor = (emptyBody: unknown): number => {
    const overhead = Buffer.byteLength(
      JSON.stringify({ ...basePayload, content: JSON.stringify(emptyBody) }),
      'utf8',
    );
    return Math.max(64, COT_EVENT_CONTENT_MAX_BYTES - overhead);
  };
  if (safeScript && safeResult.length > 0) {
    const totalBudget = budgetFor([
      { type: 'code', language: 'javascript', code: '' },
      { type: 'code', code: '' },
    ]);
    const scriptBytes = doubleJsonUtf8Bytes(safeScript);
    const resultBytes = doubleJsonUtf8Bytes(safeResult);
    let scriptBudget = scriptBytes;
    let resultBudget = resultBytes;
    if (scriptBytes + resultBytes > totalBudget) {
      const scriptShare = Math.floor(totalBudget * 0.65);
      if (scriptBytes <= scriptShare) {
        resultBudget = totalBudget - scriptBytes;
      } else if (resultBytes <= totalBudget - scriptShare) {
        scriptBudget = totalBudget - resultBytes;
      } else {
        scriptBudget = scriptShare;
        resultBudget = totalBudget - scriptShare;
      }
    }
    return JSON.stringify([
      { type: 'code', language: 'javascript', code: truncateSanitizedForDoubleJsonBytes(safeScript, scriptBudget, localCtx) },
      { type: 'code', code: truncateSanitizedForDoubleJsonBytes(safeResult, resultBudget, localCtx) },
    ]);
  }
  if (safeScript) {
    const budget = budgetFor({ type: 'code', language: 'javascript', code: '' });
    return JSON.stringify({
      type: 'code',
      language: 'javascript',
      code: truncateSanitizedForDoubleJsonBytes(safeScript, budget, localCtx),
    });
  }
  const emptyCode = { type: 'code', ...(language ? { language } : {}), code: '' };
  const budget = budgetFor(emptyCode);
  return JSON.stringify({
    type: 'code',
    ...(language ? { language } : {}),
    code: truncateSanitizedForDoubleJsonBytes(safeResult, budget, localCtx),
  });
}

/**
 * Path value used for syntax-highlight language. For structured JSON args the
 * source is known, so only path-like fields qualify — a `code`/`description`
 * value ending in `agent.py` must not tag stdout as python. For empty or
 * non-JSON args (legacy bare-string tools, or a transcript that supplied the
 * untruncated subject separately) fall back to that full subject so a long
 * path whose extension survives only in the full input is still highlighted.
 */
function languagePathForEntry(entry: { args: string; subject?: string }): string | undefined {
  const raw = (entry.args ?? '').trim();
  if (raw.startsWith('{')) {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      // Complete structured input: source is known, only path fields qualify.
      return pathSubjectFromInputObject(parsed) || undefined;
    }
    // Truncated JSON: recover a closed path field; if that fails (the path is
    // cut mid-value) fall back to the transcript's full-input subject so a long
    // path whose extension survives only in the full subject stays highlighted.
    return pathSubjectFromArgsString(raw) || (entry.subject ? toolTitleSubject(entry).full : undefined);
  }
  // Empty or bare (non-JSON) args: legacy behavior uses the args text itself
  // (e.g. a bare `/repo/bare.py`) or the transcript-provided full subject.
  if (entry.subject) return toolTitleSubject(entry).full;
  return raw ? subjectFromArgsString(raw) : undefined;
}

function resultLanguage(toolName: string | undefined, pathSubject: string | undefined): string | undefined {
  if (!toolName) return undefined;
  const n = toolName.toLowerCase();
  // Codemode output is execution stdout/JSON, never shell or the file extension
  // that happens to appear in the script (even if the tool name includes `exec`).
  if (isCodemodeToolName(n)) return undefined;
  // Shell output is shell-shaped regardless of what the command touched.
  // `exec` is matched as a WHOLE word, not a substring: `execute_sql` /
  // `execute_python` are ordinary tools whose output is not shell.
  if (n.includes('bash') || n.includes('shell') || n.includes('command') || /(^|[^a-z])exec([^a-z]|$)/.test(n)) return 'bash';
  // Search/fetch tools return matches or a rendered page — never the file the
  // subject names. Without this, a `.json` URL or a `readme\.md` grep pattern
  // would label prose or match-lists as that language. Mirrors the same family
  // that toolMeta groups under the search icon.
  if (n.includes('fetch') || n.includes('search') || n.includes('grep') || n.includes('glob')) return undefined;
  // File tools: the language is derived only from a path-like argument field
  // (never from the generic title subject, which may be a `code`/comment text
  // ending in e.g. `agent.py`). Paths may contain spaces (`my file.py`).
  const lastSegment = pathSubject?.split(/[/\\]/).pop() ?? '';
  const ext = /\.([A-Za-z0-9]+)$/.exec(lastSegment)?.[1]?.toLowerCase();
  return ext ? COT_EXT_LANGUAGES[ext] : undefined;
}

/**
 * The bubble's opening node for a turn that starts straight into tooling
 * (when thinking display is enabled).
 *
 * Extended thinking is OFF by default on Claude Code, so a plain turn ships
 * no `thinking` block at all — its first entry can be a tool_call. When no
 * real thinking or narration node has opened yet, one placeholder reasoning
 * node gives the bubble a readable opening and a parent for the tools.
 *
 * Inserted at most once per turn — `lastParentId` being unset IS the
 * "this turn has produced no text or reasoning node yet" test, so a turn whose
 * real thinking or narration arrives first never sees it. When `cotShowThinking`
 * is off, no placeholder reasoning node is emitted so hidden-thinking mode
 * stays strictly free of synthetic reasoning nodes.
 */
function thinkingPlaceholderEvents(ds: DaemonSession, state: CotState): CotEvent[] {
  const mid = reasoningId(state, 0);
  const events: CotEvent[] = [];
  if (!state.reasoningOpenId) {
    state.reasoningOpenId = mid;
    events.push(ev('REASONING_START', { messageId: mid }, state));
  }
  state.lastReasoningId = mid;
  state.lastParentId = mid;
  events.push(
    ev('REASONING_MESSAGE_START', { messageId: mid, role: 'reasoning' }, state),
    ...contentDeltaEvents('REASONING_MESSAGE_CONTENT', mid, t('cot.thinking_placeholder', undefined, localeForBot(ds.larkAppId)), state),
    ev('REASONING_MESSAGE_END', { messageId: mid }, state),
  );
  return events;
}

/** AG-UI events for one CoT entry:
 *  - `thinking` → folded reasoning message (REASONING_START + REASONING_MESSAGE_*),
 *    omitted completely when `cotShowThinking` is false;
 *  - `text` → exposed assistant message (TEXT_MESSAGE_*, closing any open
 *    reasoning span first so mid-turn narration surfaces outside the fold);
 *  - `tool_call` → START(+ARGS)+END mounted under the latest text/reasoning
 *    node (`parentMessageId`), preceded by the placeholder reasoning node only
 *    when thinking is enabled and no parent node exists yet;
 *  - `tool_result` → RESULT in code style (or compact completion marker). */
function rewriteCotSidebarLinks(text: string, larkAppId: string): string {
  const domains = readGlobalConfigBestEffort().dashboard?.sidebarLinkDomains;
  if (!domains?.length) return text;
  let brand: Brand = 'feishu';
  try { brand = normalizeBrand(getBot(larkAppId)?.config?.brand); } catch { /* unregistered in tests */ }
  return protectCardMarkdownUrls(text, { domains, brand, onlySidebar: true });
}

function entryEvents(ds: DaemonSession, state: CotState, entry: CotEntry, index: number): CotEvent[] {
  if (entry.kind === 'thinking') {
    if (!cotThinkingEnabled(ds)) {
      // Preserve the worker's terminal cap ellipsis even when internal thinking
      // is hidden (e.g. live `/cot thinking off` or older workers), so users
      // still see that the timeline reached its size cap instead of freezing silently.
      if (entry.text !== '…') return [];
      const mid = textId(state, index);
      const events: CotEvent[] = [];
      if (state.reasoningOpenId) {
        events.push(ev('REASONING_END', { messageId: state.reasoningOpenId }, state));
        state.reasoningOpenId = undefined;
      }
      state.lastParentId = mid;
      events.push(
        ev('TEXT_MESSAGE_START', { messageId: mid, role: 'assistant' }, state),
        ...contentDeltaEvents('TEXT_MESSAGE_CONTENT', mid, '…', state),
        ev('TEXT_MESSAGE_END', { messageId: mid }, state),
      );
      return events;
    }
    const mid = reasoningId(state, index);
    const events: CotEvent[] = [];
    if (!state.reasoningOpenId) {
      state.reasoningOpenId = mid;
      events.push(ev('REASONING_START', { messageId: mid }, state));
    }
    state.lastReasoningId = mid;
    state.lastParentId = mid;
    // Sanitize local addresses on the whole string BEFORE chunking so patterns
    // straddling the 3600-byte split point are still redacted and any label
    // expansion stays inside the 4096-byte single-event ceiling.
    const safeText = rewriteCotSidebarLinks(
      sanitizeLocalAddressText(
        entry.text,
        localAddressContextForBot(ds.larkAppId, ds.workingDir ?? ds.session.workingDir),
      ),
      ds.larkAppId,
    );
    events.push(
      ev('REASONING_MESSAGE_START', { messageId: mid, role: 'reasoning' }, state),
      ...contentDeltaEvents('REASONING_MESSAGE_CONTENT', mid, safeText, state),
      ev('REASONING_MESSAGE_END', { messageId: mid }, state),
    );
    return events;
  }
  if (entry.kind === 'text') {
    const text = sanitizeCotText(entry.text, shouldStripCotSentinels(ds));
    if (!text) return [];
    const mid = textId(state, index);
    const events: CotEvent[] = [];
    if (state.reasoningOpenId) {
      events.push(ev('REASONING_END', { messageId: state.reasoningOpenId }, state));
      state.reasoningOpenId = undefined;
    }
    state.lastParentId = mid;
    const safeText = rewriteCotSidebarLinks(
      sanitizeLocalAddressText(
        text,
        localAddressContextForBot(ds.larkAppId, ds.workingDir ?? ds.session.workingDir),
      ),
      ds.larkAppId,
    );
    events.push(
      ev('TEXT_MESSAGE_START', { messageId: mid, role: 'assistant' }, state),
      ...contentDeltaEvents('TEXT_MESSAGE_CONTENT', mid, safeText, state),
      ev('TEXT_MESSAGE_END', { messageId: mid }, state),
    );
    return events;
  }
  if (entry.kind === 'tool_call') {
    const tracked = state.beforeReply === true;
    const previous = tracked ? state.toolCallStates?.get(entry.id) : undefined;
    // A cumulative snapshot can revisit an ID only after an uncertain replay.
    // Its first decision owns the wire; never emit a second START on reopen.
    if (previous) return [];
    // unified native 通道才读取卡系工具开关。被抑制的 CALL 不补占位 reasoning，
    // 并记住 ID，配置重开后也不能让它的 RESULT 单独出现。
    if (!cotToolCallsEnabled(ds, tracked ? 'unified' : 'legacy')) {
      // A pre-toolCallStates marker cannot prove whether this CALL is old or new.
      // Keep its RESULT as a compact compatibility settlement instead of writing
      // suppressed and losing it forever. Never expand its result body while off.
      if (tracked && state.legacyUnknownToolResults) return [];
      if (tracked) state.toolCallStates?.set(entry.id, 'suppressed');
      state.resultLanguages?.delete(entry.id);
      state.toolCallScripts?.delete(entry.id);
      state.toolParentIds?.delete(entry.id);
      return [];
    }
    if (tracked) state.toolCallStates?.set(entry.id, 'started');
    // 必须在构造 TOOL_CALL_START 之前求值：开启 thinking 且尚无父节点时补占位，
    // 关闭 thinking 时不伪造占位 reasoning，让工具节点直接顶层展示。
    const placeholder = !state.lastParentId && cotThinkingEnabled(ds)
      ? thinkingPlaceholderEvents(ds, state)
      : [];
    const parentMessageId = state.lastParentId;
    if (parentMessageId) {
      if (!state.toolParentIds) state.toolParentIds = new Map();
      state.toolParentIds.set(entry.id, parentMessageId);
    } else {
      state.toolParentIds?.delete(entry.id);
    }
    const meta = toolMeta(entry.name);
    const subject = toolTitleSubject(entry);
    // A tool_result entry carries only {id, result} — no tool name — so the
    // language has to be resolved here, while the call's name is in hand, and
    // remembered for the matching result. Extension detection is source-aware:
    // structured args only contribute path-like fields (never `code`/comment
    // text); empty/non-JSON args (legacy bare strings or a transcript-provided
    // full subject) keep the full-subject extension behaviour.
    const lang = resultLanguage(entry.name, languagePathForEntry(entry));
    if (lang) {
      if (!state.resultLanguages) state.resultLanguages = new Map();
      state.resultLanguages.set(entry.id, lang);
    } else {
      state.resultLanguages?.delete(entry.id);
    }
    const script = isCodemodeToolName(entry.name) ? extractCodemodeScript(entry.args) : undefined;
    if (script) {
      if (!state.toolCallScripts) state.toolCallScripts = new Map();
      state.toolCallScripts.set(entry.id, script);
    } else {
      state.toolCallScripts?.delete(entry.id);
    }
    const parentField = parentMessageId ? { parentMessageId } : {};
    return [
      ...placeholder,
      ev('TOOL_CALL_START', {
        toolCallId: entry.id,
        icon: meta.icon,
        title: toolTitle(ds, entry, meta.labelKey, subject.display),
        toolCallName: entry.name,
        ...parentField,
      }, state),
      ...toolCallArgsEvents(entry.id, entry.args, parentMessageId, state),
      ev('TOOL_CALL_END', { toolCallId: entry.id, ...parentField }, state),
    ];
  }
  const tracked = state.beforeReply === true;
  const callState = tracked ? state.toolCallStates?.get(entry.id) : undefined;
  const toolsEnabled = cotToolCallsEnabled(ds, tracked ? 'unified' : 'legacy');
  if (tracked && callState === 'completed') return [];
  // 已发 START 的调用始终补 RESULT；已抑制的调用始终不发。只有升级前 marker
  // 里的未知调用保留旧行为，避免把升级前已展示的工具永久留在执行中。
  const suppressResult = callState === 'suppressed' || (tracked && callState !== 'started'
    && !toolsEnabled && !state.legacyUnknownToolResults);
  if (suppressResult) {
    state.resultLanguages?.delete(entry.id);
    state.toolCallScripts?.delete(entry.id);
    state.toolParentIds?.delete(entry.id);
    return [];
  }
  // TOOL_CALL_RESULT settles the tool node. Empty results still need a compact
  // completion marker so the Feishu renderer does not leave the node spinning.
  // If the switch closed after START, settle without revealing a new result body.
  const showToolResult = cotToolResultEnabled(ds) && (toolsEnabled || !tracked);
  const language = showToolResult && entry.result.length > 0 ? state.resultLanguages?.get(entry.id) : undefined;
  state.resultLanguages?.delete(entry.id);
  const script = showToolResult ? state.toolCallScripts?.get(entry.id) : undefined;
  state.toolCallScripts?.delete(entry.id);
  const parentMessageId = state.toolParentIds?.get(entry.id);
  state.toolParentIds?.delete(entry.id);
  if (tracked) state.toolCallStates?.set(entry.id, 'completed');
  const basePayload = {
    messageId: `tr-${entry.id}`,
    toolCallId: entry.id,
    role: 'tool',
    status: 'done',
    ...(parentMessageId ? { parentMessageId } : {}),
  };
  return [
    ev('TOOL_CALL_RESULT', {
      ...basePayload,
      content: buildToolCallResultContent(ds, basePayload, script, entry, language, showToolResult),
    }, state),
  ];
}

/** A retired publisher may close its own entity but never resume its stream. */
function stopUnownedCot(ds: DaemonSession, state: CotState): Promise<true> | undefined {
  if (state.owns?.() !== false) return undefined;
  state.disabled = true;
  state.pendingEntries = undefined;
  state.finishStatus = 'interrupted';
  if (!state.cotId) clearCotDecisionCheckpoint(ds, state);
  if (state.cotId && !state.settled) {
    state.settled = true;
    return completeAndClear(ds, state, 'error').then(() => true);
  }
  return Promise.resolve(true);
}

/**
 * Settle a turn whose pump already exited after a mid-turn write failure
 * (`state.disabled`). Both `finalizeCotMessage` and the terminal-checkpoint
 * retry reach this branch without the pump's catch-time ownership recheck, so
 * the retirement guard must run here too: a publisher that lost authority while
 * the checkpoint retry was pending must close its stale bubble as interrupted
 * rather than inherit the turn's recorded success outcome.
 */
function closeDisabledCot(ds: DaemonSession, state: CotState): void {
  if (state.settled) return;
  if (!state.cotId) {
    clearCotDecisionCheckpoint(ds, state);
    return;
  }
  const abandoned = stopUnownedCot(ds, state);
  if (abandoned) {
    void abandoned;
    return;
  }
  state.settled = true;
  void completeAndClear(ds, state, state.finishStatus === 'done' ? 'done' : 'error');
}

/** 原生通道当前还有没有能显示的内容。思考或工具可见时照旧建气泡（ordering barrier
 *  不变）；两者都被关掉时只剩旁白 —— 旁白还没到就不建气泡。答案卡尚未发布时可在
 *  第一段旁白到达后补建；答案卡已发布后由 core 的 handed-back 状态接管。 */
function cotChannelHasContent(ds: DaemonSession, state: CotState): boolean {
  if (state.forcedToolReplay?.length) return true;
  const showThinking = cotThinkingEnabled(ds);
  const showTools = cotToolCallsEnabled(ds, state.beforeReply === true ? 'unified' : 'legacy');
  const pending = state.pendingEntries ?? [];
  // The very first empty probe keeps the historical ordering barrier whenever a
  // content class is enabled. Once real entries were consumed, creation requires
  // a NEW visible suffix; reopening must not create a bubble for an old RESULT.
  if (pending.length === 0 && state.sentCount === 0 && !state.finishStatus && (showThinking || showTools)) return true;
  const stripSentinels = shouldStripCotSentinels(ds);
  for (let i = state.sentCount; i < pending.length; i++) {
    const entry = pending[i];
    // The terminal cap ellipsis is a size-limit notice rather than private
    // reasoning: `entryEvents` renders it as visible text even when thinking is
    // hidden, so it counts as content here too (mirrors hasVisibleCotEntries).
    // Otherwise a cap-only snapshot would create no bubble and the visible-text
    // fallback would be unreachable.
    if (entry.kind === 'thinking' && (showThinking || entry.text === '…')) return true;
    if (entry.kind === 'text' && sanitizeCotText(entry.text, stripSentinels)) return true;
    if (entry.kind === 'tool_call' || entry.kind === 'tool_result') {
      const decision = state.toolCallStates?.get(entry.id);
      if (decision === 'started') return true;
      if (decision !== 'suppressed' && showTools) return true;
    }
  }
  return false;
}

function prepareForcedToolReplay(ds: DaemonSession, state: CotState, entries: readonly CotEntry[]): void {
  if (!ds.cotForced || state.finishStatus) {
    state.forcedToolReplay = undefined;
    return;
  }
  const ids = new Set(entries.flatMap(entry => entry.kind === 'tool_call'
    && state.toolCallStates?.get(entry.id) === 'suppressed' ? [entry.id] : []));
  if (ids.size === 0) return;
  const replay = entries.flatMap(entry => (entry.kind === 'tool_call' || entry.kind === 'tool_result') && ids.has(entry.id) ? [entry] : []);
  // Replaying is a one-time transition to the normal publisher: these IDs become
  // started/completed below and therefore never replay again on later snapshots.
  for (const id of ids) state.toolCallStates?.delete(id);
  state.forcedToolReplay = replay;
}

/** Single publisher for creation, ordered process events and terminal cleanup. */
async function pump(ds: DaemonSession, state: CotState): Promise<void> {
  if (state.pumping) return;
  state.pumping = true;
  state.publication ??= new Promise<void>(resolve => { state.releasePublication = resolve; });
  try {
    while (!state.disabled && !state.pausedForRestore) {
      const abandoned = stopUnownedCot(ds, state);
      if (abandoned) { await abandoned; break; }
      if (!state.cotId) {
        if (state.beforeReply && state.finishStatus === 'interrupted') { state.disabled = true; break; }
        const startingCard = state.beforeReply ? undefined : pendingStartingCardPublication(ds);
        if (startingCard) {
          await startingCard;
          // A newer turn/stop can arrive during the POST. Never resurrect its
          // predecessor's not-yet-visible bubble below the current work card.
          if (state.disabled || state.settled || states.get(ds) !== state
            || state.finishStatus === 'interrupted'
            || (ds.currentTurnId && ds.currentTurnId !== state.turnId)) {
            state.disabled = true;
            break;
          }
        }
        // 通道里还没有能显示的内容（思考与工具都被关掉、旁白尚未到达）→ 不建气泡、
        // 不发 PUT。空探针因此不白烧飞书 API；若答案卡尚未发布，旁白到达后可补建。
        if (!cotChannelHasContent(ds, state)) {
          // Consume the invisible suffix before dropping it. In particular, a hidden
          // CALL keeps its suppressed identity if the switch reopens before any
          // bubble exists; its later RESULT must not become a new visible turn.
          const pending = state.pendingEntries ?? [];
          for (let i = state.sentCount; i < pending.length; i++) entryEvents(ds, state, pending[i], i);
          state.reservedCount = pending.length;
          state.sentCount = pending.length;
          state.pendingEntries = undefined;
          if (!recordCotDecisionCheckpoint(ds, state)) {
            state.decisionCheckpointFailed = true;
            state.disabled = true;
            state.releasePublication?.();
            logger.warn(`[cot] disabled for turn ${state.turnId.substring(0, 12)}: pre-create decision checkpoint unavailable`);
            break;
          }
          state.releasePublication?.();
          if (state.finishStatus) {
            // 本回合自始至终没有可见内容：直接收尾，不建消息也不发 PUT。
            state.settled = true;
            clearCotDecisionCheckpoint(ds, state);
            logger.info(`[cot] skipped empty cot turn=${state.turnId.substring(0, 24)}`);
          }
          break;
        }
        // A skipped empty probe may already have resolved the first publication.
        // A real create is a NEW ordering barrier: prepare must wait for this POST
        // and its prologue rather than reusing that resolved promise.
        state.publication = new Promise<void>(resolve => { state.releasePublication = resolve; });
        reserveCreateIntent(ds, state);
        await apiCreate(ds, state);
        // Record the orphan marker the moment the bubble exists — before the
        // prologue append. If the prologue fails (or the daemon restarts
        // before the turn settles), the next generation can still close it;
        // recording it after the append would leave a markerless window where
        // a created-but-never-settled bubble spins forever.
        if (!recordCreatedCot(ds, state) && canResumeCotMessage(ds)) throw new Error('CoT recovery checkpoint unavailable');
        const abandoned = stopUnownedCot(ds, state);
        if (abandoned) { await abandoned; break; }
        if (state.createSuperseded && !state.settled) {
          state.settled = true;
          await completeAndClear(ds, state, state.finishStatus === 'done' ? 'done' : 'error');
          break;
        }
        if (state.pausedForRestore) break;
      }
      if (!state.prologueStarted) {
        const prologue = [
          ev('RUN_STARTED', { threadId: ds.session.sessionId, runId: state.turnId }, state),
        ];
        state.prologueStarted = true;
        if (!recordCotOrphanMarker(ds, state) && state.recovery) throw new Error('CoT recovery checkpoint unavailable');
        await apiAppend(ds, state, prologue);
        const abandoned = stopUnownedCot(ds, state);
        if (abandoned) { await abandoned; break; }
        if (state.pausedForRestore) break;
        logger.info(`[cot] created cot=${state.cotId} msg=${state.messageId} turn=${state.turnId.substring(0, 24)}`);
      }
      state.releasePublication?.();
      const replay = state.forcedToolReplay;
      if (replay?.length) {
        state.forcedToolReplay = undefined;
        const batch: CotEvent[] = [];
        for (const entry of replay) batch.push(...entryEvents(ds, state, entry, 0));
        if (!recordCotOrphanMarker(ds, state) && canResumeCotMessage(ds)) throw new Error('CoT recovery checkpoint unavailable');
        if (batch.length > 0) {
          await apiAppend(ds, state, batch);
          const abandoned = stopUnownedCot(ds, state);
          if (abandoned) { await abandoned; break; }
          if (state.pausedForRestore) break;
        }
        continue;
      }
      const pending = state.pendingEntries;
      state.pendingEntries = undefined;
      if (pending && pending.length > state.sentCount) {
        // Entries are append-only (each transcript event arrives whole), so
        // everything past sentCount is new. Push each as a full node.
        const batch: CotEvent[] = [];
        for (let i = state.sentCount; i < pending.length; i++) {
          batch.push(...entryEvents(ds, state, pending[i], i));
        }
        state.reservedCount = pending.length;
        // Checkpoint even an entirely hidden batch: its per-ID suppression decisions
        // must survive restart just as visible START metadata does.
        if (!recordCotOrphanMarker(ds, state) && canResumeCotMessage(ds)) throw new Error('CoT recovery checkpoint unavailable');
        if (batch.length > 0) {
          await apiAppend(ds, state, batch);
          const abandoned = stopUnownedCot(ds, state);
          if (abandoned) { await abandoned; break; }
          if (state.pausedForRestore) break;
        }
        state.sentCount = pending.length;
        continue; // re-check for newer entries queued during the push
      }
      if (state.finishStatus && !state.settled) {
        if (!checkpointCotTerminal(ds, state)) break;
        const terminalEvents: CotEvent[] = [];
        if (state.workerDisconnected) {
          // Strict confirmation: only close the span / record noticeSent when
          // the bracket is accepted. A legacy business reject resolves false
          // (so the marker stays retryable); a transport/TopicSendError rejects
          // and is handled by the pump outer catch exactly as before.
          const noticeEvents = bracketedInterruptedNoticeEvents(
            ds.larkAppId,
            state.reasoningOpenId,
            state.lastReasoningId,
            'cot.worker_disconnected',
            state,
          );
          state.noticeSent = false;
          // The advanced clock must be durable before the notice PUT; a failed
          // checkpoint blocks the send and arms the bounded retry (break).
          if (!persistTerminalClockOrRetry(ds, state)) break;
          const delivered = await deliverNoticeEvents(ds, state, noticeEvents);
          if (delivered) {
            state.reasoningOpenId = undefined;
            state.noticeSent = true;
          }
          recordCotOrphanMarker(ds, state);
        } else if (state.reasoningOpenId) {
          terminalEvents.push(ev('REASONING_END', { messageId: state.reasoningOpenId }, state));
        }
        if (state.finishStatus === 'done') {
          terminalEvents.push(ev('RUN_FINISHED', { threadId: ds.session.sessionId, runId: state.turnId, status: 'done' }, state));
        }
        if (terminalEvents.length > 0) {
          // Checkpoint the advanced terminal clock BEFORE the PUT. If the write
          // fails, do not send unchecked terminal events; the helper arms a
          // bounded retry and this break lets the timer re-run the pump.
          if (!persistTerminalClockOrRetry(ds, state)) break;
          await apiAppend(ds, state, terminalEvents);
        }
        if (!state.workerDisconnected && state.reasoningOpenId) state.reasoningOpenId = undefined;
        const abandoned = stopUnownedCot(ds, state);
        if (abandoned) { await abandoned; break; }
        const closed = state.finishStatus !== 'interrupted' || await completeAndClear(ds, state, 'error');
        if (!closed) {
          state.disabled = true;
          if (!state.terminalCheckpointRetry) {
            state.terminalCheckpointRetry = setTimeout(() => {
              state.terminalCheckpointRetry = undefined;
              if (state.settled) return;
              state.disabled = false;
              if (!state.pausedForRestore) void pump(ds, state);
            }, 1000);
            state.terminalCheckpointRetry.unref?.();
          }
          break;
        }
        state.settled = true;
        clearCotOrphanMarker(state);
        logger.info(`[cot] finished cot=${state.cotId} turn=${state.turnId.substring(0, 24)} status=${state.finishStatus}`);
      }
      break;
    }
  } catch (err) {
    state.disabled = true;
    logger.warn(`[cot] disabled for turn ${state.turnId.substring(0, 12)}: ${err instanceof Error ? err.message : String(err)}`);
    const abandoned = stopUnownedCot(ds, state);
    if (abandoned) { await abandoned; return; }
    // If the terminal batch fails, close the existing bubble explicitly.
    // The recorded turn outcome also applies to bubbles without recovery bindings.
    if (state.cotId && state.finishStatus && !state.settled) {
      state.settled = true;
      void completeAndClear(ds, state, state.finishStatus === 'done' ? 'done' : 'error');
    }
  } finally {
    state.releasePublication?.();
    state.pumping = false;
    if (state.resumeRequested && state.pausedForRestore && !state.finishStatus) {
      state.resumeRequested = false;
      resumeCotMessage(ds);
    }
    replayDeferredThinkingUpdates(ds);
    // Work queued while we were failing/finishing a batch above. Do not re-enter
    // a state whose recovery identity has changed (the checkpoint helper also
    // refuses to arm a retry in that case); re-entering would recurse synchronously.
    const recoveryOwned = !state.recovery || recoveryIdentityMatches(ds, state.recovery);
    if (recoveryOwned && !state.disabled && !state.pausedForRestore && !state.terminalCheckpointRetry && (state.pendingEntries !== undefined || (state.finishStatus && !state.settled))) {
      void pump(ds, state);
    }
  }
}

type ThinkingUpdate = Extract<WorkerToDaemon, { type: 'thinking_update' }> & {
  /** Daemon-internal only; never accepted from the worker IPC envelope. */
  cotWorkerGeneration?: number;
};

interface DeferredThinkingUpdate {
  baseKey: string;
  msg: ThinkingUpdate;
  mode: TurnReplyCardMode;
  owns: (() => boolean) | undefined;
  explicit: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

/** One latest-wins deferred snapshot per turn/attempt. Unresolved create POSTs
 * are never duplicated, and unrelated turns cannot cancel each other's handoff. */
const deferredThinkingUpdates = new WeakMap<DaemonSession, Map<string, DeferredThinkingUpdate>>();
const COT_RECOVERY_RETRY_MS = 1_000;
/** Bounded fail-closed for a create whose remote outcome can never be learned.
 * The intent is retained for audit/reconciliation, never retried as a new POST. */
const COT_CREATE_ABANDON_AFTER_MS = 30_000;

function deferredThinkingUpdate(ds: DaemonSession, baseKey: string): DeferredThinkingUpdate | undefined {
  return deferredThinkingUpdates.get(ds)?.get(baseKey);
}

function cancelDeferredThinkingUpdate(ds: DaemonSession, binding?: { turnId: string; dispatchAttempt?: number }): void {
  const all = deferredThinkingUpdates.get(ds);
  if (!all) return;
  if (!binding) {
    for (const pending of all.values()) if (pending.timer) clearTimeout(pending.timer);
    deferredThinkingUpdates.delete(ds);
    return;
  }
  const baseKey = baseTurnKeyOf(binding);
  const pending = all.get(baseKey);
  if (pending?.timer) clearTimeout(pending.timer);
  all.delete(baseKey);
  if (all.size === 0) deferredThinkingUpdates.delete(ds);
}

function deferredUpdateIsSuperseded(ds: DaemonSession, msg: ThinkingUpdate): boolean {
  const pending = deferredThinkingUpdate(ds, baseTurnKeyOf(msg));
  return !!pending && (turnKeyOf(pending.msg) === turnKeyOf(msg) || cotKeyPrecedes(turnKeyOf(pending.msg), msg));
}

function deferThinkingUpdate(
  ds: DaemonSession, msg: ThinkingUpdate, mode: TurnReplyCardMode,
  owns: (() => boolean) | undefined, explicit: boolean,
): true {
  const baseKey = baseTurnKeyOf(msg);
  const existing = deferredThinkingUpdate(ds, baseKey);
  if (existing && !deferredUpdateIsSuperseded(ds, msg)) return true;
  cancelDeferredThinkingUpdate(ds, msg);
  let all = deferredThinkingUpdates.get(ds);
  if (!all) { all = new Map(); deferredThinkingUpdates.set(ds, all); }
  const pending: DeferredThinkingUpdate = { baseKey, msg, mode, owns, explicit };
  all.set(baseKey, pending);
  pending.timer = setTimeout(() => {
    const current = deferredThinkingUpdate(ds, baseKey);
    if (current !== pending) return;
    cancelDeferredThinkingUpdate(ds, msg);
    publishThinkingUpdate(ds, pending.msg, pending.mode, pending.owns, pending.explicit);
  }, COT_RECOVERY_RETRY_MS);
  pending.timer.unref?.();
  return true;
}

function replayDeferredThinkingUpdates(ds: DaemonSession): void {
  const pending = [...(deferredThinkingUpdates.get(ds)?.values() ?? [])];
  for (const item of pending) {
    if (deferredThinkingUpdate(ds, item.baseKey) !== item) continue;
    cancelDeferredThinkingUpdate(ds, item.msg);
    // Re-enter every ownership/switch/terminal/recovery gate after the ACK.
    publishThinkingUpdate(ds, item.msg, item.mode, item.owns, item.explicit);
  }
}

function cotCreateAbandoned(ds: DaemonSession, msg: { turnId: string; dispatchAttempt?: number }): boolean {
  if (!canResumeCotMessage(ds)) return false;
  const baseKey = baseTurnKeyOf(msg);
  let abandoned = false;
  for (const { path, rec } of cotCreateIntents(ds)) {
    if (parseTurnKey(rec.turnKey)?.turnBaseKey !== baseKey) continue;
    if (rec.abandoned === true) { abandoned = true; continue; }
    let createdAt = typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : 0;
    if (createdAt <= 0) {
      try { createdAt = statSync(path).mtimeMs; } catch { continue; }
    }
    if (Date.now() - createdAt < COT_CREATE_ABANDON_AFTER_MS) continue;
    try {
      withFileLockSync(path, () => {
        const current = JSON.parse(readFileSync(path, 'utf8'));
        if (current.abandoned !== true) {
          const tmp = `${path}.${process.pid}.tmp`;
          writeFileSync(tmp, JSON.stringify({ ...current, abandoned: true, abandonedAt: Date.now() }), { mode: 0o600 });
          renameSync(tmp, path);
        }
      }, { maxWaitMs: 1000 });
      abandoned = true;
      logger.warn(`[cot] create intent abandoned after unresolved timeout turn=${msg.turnId.substring(0, 24)}; automatic replacement stays disabled`);
    } catch { /* an uncertain intent stays pending for the next retry */ }
  }
  return abandoned;
}

function hasPendingCotCreate(ds: DaemonSession, msg: ThinkingUpdate): boolean {
  if (!canResumeCotMessage(ds)) return false;
  const baseKey = baseTurnKeyOf(msg);
  return cotCreateIntents(ds).some(({ rec }) => rec.abandoned !== true && parseTurnKey(rec.turnKey)?.turnBaseKey === baseKey);
}

// Keep just the current card's already bounded, cumulative snapshot. It
// outlives lastThinkingUpdate (cleared at terminal), never the daemon session.
interface AppDetails {
  opened?: boolean;
  /** A real card click authorized continued streaming while cotEnabled is off.
   *  Automatic display never sets this, so turning the switch off stops the
   * implicit pump even for a bubble the auto path created. */
  manual?: boolean;
  token: string;
  msg: ThinkingUpdate;
  generation: DaemonSession['workerGeneration'];
  cardTurn: number;
  sessionId: string;
  chatId: string;
  placement: string;
  count: number;
}
const appDetails = new WeakMap<DaemonSession, AppDetails>();

function staleDetailsUpdate(ds: DaemonSession, msg: ThinkingUpdate): boolean {
  const high = ds.turnDispatchAttemptHighWater;
  return (!!ds.currentTurnId && ds.currentTurnId !== msg.turnId)
    || (high?.turnId === msg.turnId && high.dispatchAttempt !== msg.dispatchAttempt);
}

function acceptsDetails(ds: DaemonSession, msg: ThinkingUpdate): boolean {
  if (!cotAllowed(ds, 'legacy', true)) return false;
  return (ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId ?? getBot(ds.larkAppId).config.cliId) === 'codex-app'
    && ds.session.status === 'active' && !ds.session.headless && !ds.adoptedFrom && !ds.session.adoptedFrom
    && !ds.initConfig?.adoptMode && msg.turnId.startsWith('om_')
    && !isSilentScheduledTurn(ds, msg.turnId) && !privateReplyEnabled(ds.session, msg.turnId)
    && !ds.session.hiddenThinkingTurns?.includes(msg.turnId);
}

function currentDetails(ds: DaemonSession): AppDetails | undefined {
  const details = appDetails.get(ds);
  if (details && details.sessionId === ds.session.sessionId && details.generation === ds.workerGeneration
    && details.chatId === ds.chatId && details.cardTurn === (ds.streamCardTurnGeneration ?? 0)
    && !staleDetailsUpdate(ds, details.msg) && acceptsDetails(ds, details.msg)
    && details.placement === JSON.stringify(cotPlacement(ds, details.msg))) return details;
}

export function deferCodexAppDetails(ds: DaemonSession, msg: ThinkingUpdate, waitingForCard = false): 'native' | 'refresh' | 'deferred' {
  if (staleDetailsUpdate(ds, msg)) return 'deferred';
  if (!acceptsDetails(ds, msg) || ds.cotForced) return 'native';
  const key = turnKeyOf(msg);
  // `earlyTerminals` is stored under the base turn key (see finalizeCotMessage),
  // so the terminal lookup must use the base key too: #6926 appends a `#s<seg>`
  // suffix to `turnKeyOf`, and a segment-scoped lookup would miss the tombstone.
  const baseKey = baseTurnKeyOf(msg);
  if (earlyTerminals.get(ds)?.has(baseKey) || retiredKeys.get(ds)?.includes(key)) return 'deferred';
  if (!hasVisibleCotEntries(msg.entries, cotThinkingEnabled(ds), true, shouldStripCotSentinels(ds))) return 'deferred';
  const previous = currentDetails(ds);
  if (!waitingForCard && cotEnabled(ds)) {
    if (!previous?.opened) appDetails.delete(ds);
    else if (previous.msg.entries.length) previous.msg = { ...msg, entries: [] };
    return 'native';
  }
  const count = msg.entries.filter(entry => entry.kind === 'tool_call').length;
  const opened = hasCotMessageForTurn(ds, msg);
  if (previous && turnKeyOf(previous.msg) === key) {
    previous.count = count;
    if (opened) {
      // The switch was turned off after an automatic bubble opened. The auto
      // path carries no click authority, so reveal the manual entry and repaint
      // the card instead of streaming implicitly (the publish gate rejects it).
      if (!cotEnabled(ds) && !previous.manual) {
        previous.msg = msg;
        return 'refresh';
      }
      return 'native';
    }
    previous.msg = msg;
    return 'deferred';
  }
  if (opened) {
    // The immediate auto path discarded the snapshot, but a native bubble already
    // exists. Rebuild the bounded snapshot so switching the master off still
    // leaves a clickable entry, and ask for a card repaint.
    if (!cotEnabled(ds)) {
      appDetails.set(ds, { msg, token: randomUUID(), count, opened: true, manual: false, generation: ds.workerGeneration, cardTurn: ds.streamCardTurnGeneration ?? 0,
        chatId: ds.chatId, sessionId: ds.session.sessionId, placement: JSON.stringify(cotPlacement(ds, msg)) });
      return 'refresh';
    }
    return 'native';
  }
  appDetails.set(ds, { msg, token: randomUUID(), count, generation: ds.workerGeneration, cardTurn: ds.streamCardTurnGeneration ?? 0,
    chatId: ds.chatId, sessionId: ds.session.sessionId, placement: JSON.stringify(cotPlacement(ds, msg)) });
  return 'refresh';
}

export function codexAppDetailsButton(ds: DaemonSession): { token: string; count: number } | undefined {
  const details = currentDetails(ds);
  if (details) return { token: details.token, count: details.count };
}

export function openCodexAppDetails(
  ds: DaemonSession, token: string, opts: { manual?: boolean } = {},
): 'unavailable' | 'existing' | 'opening' {
  // A real card click defaults to explicit authority; the starting-card
  // settlement auto-open passes { manual: false } and must not inherit it.
  const manual = opts.manual ?? true;
  const details = currentDetails(ds);
  if (!details || details.token !== token) return 'unavailable';
  const { msg } = details;
  const key = turnKeyOf(msg);
  const state = recentStates.get(ds)?.get(key);
  if (state) {
    if (state.disabled) return 'unavailable';
    // Clicking an already-open bubble still grants the off-switch continuation
    // authority; otherwise later implicit updates stay blocked.
    if (manual) {
      // The worker may be waiting on a long tool call. Drain the latest
      // cumulative snapshot into the live stream without waiting for more IPC.
      if (msg.entries.length && states.get(ds) === state && !state.settled && !state.finishStatus) {
        if (!publishThinkingUpdate(ds, msg, 'legacy', () => currentDetails(ds)?.token === token, true)) return 'unavailable';
        details.msg = { ...msg, entries: [] };
      }
      details.manual = true;
    }
    return 'existing';
  }
  if (retiredKeys.get(ds)?.includes(key)) return 'unavailable';
  // Only a click or the starting card settling with automatic display enabled
  // can open a terminal snapshot. Late worker events cannot.
  if (!publishThinkingUpdate(ds, msg, 'legacy', () => currentDetails(ds)?.token === token, true)) return 'unavailable';
  // The native pump now owns the entries. Only keep the button identity.
  details.opened = true;
  details.manual = manual;
  details.msg = { ...msg, entries: [] };
  return 'opening';
}

/**
 * Entry point for the worker's `thinking_update` IPC. The caller supplies the
 * accepted turn's effective reply mode, including legacy fallbacks. Returns true while the
 * native CoT message owns this turn's thinking channel; false when CoT is
 * off or disabled for the turn (thinking is then simply not displayed).
 */
export function handleCotThinkingUpdate(
  ds: DaemonSession,
  msg: ThinkingUpdate,
  mode: TurnReplyCardMode = 'legacy',
  owns?: () => boolean,
): boolean {
  return publishThinkingUpdate(ds, msg, mode, owns, false);
}

function publishThinkingUpdate(
  ds: DaemonSession, msg: ThinkingUpdate, mode: TurnReplyCardMode, owns: (() => boolean) | undefined, explicit: boolean,
): boolean {
  // Thinking bubbles are outbound messages too. Keep silent fires quiet even
  // when /cot show is armed, without suppressing another turn in this session.
  if (isGroupJoinStatusTurn(ds, msg.turnId)
    || isSilentScheduledTurn(ds, msg.turnId) || ds.session.hiddenThinkingTurns?.includes(msg.turnId)) return false;
  const key = turnKeyOf(msg);
  const baseKey = baseTurnKeyOf(msg);
  if (readCotTerminal(ds, baseKey)) {
    if (!settleCotTurnTerminal(ds, baseKey)) queueCotTerminalRetry(ds, baseKey);
    return false;
  }
  retireSupersededCotMarkers(ds, msg);
  if (!cotEnabled(ds, mode)) {
    const details = mode === 'legacy' && currentDetails(ds);
    if (!details || turnKeyOf(details.msg) !== key || (!explicit && !details.manual)) return false;
  }
  let state = states.get(ds);
  if (state?.turnKey !== key && (retiredKeys.get(ds)?.includes(key) || recentStates.get(ds)?.has(key))) return true;
  // A turn/attempt that already finalized before ever emitting thinking must
  // not spawn an uncloseable zombie bubble in legacy mode, nor replace a live
  // newer timeline. Only the current card's explicit replay may inject a
  // previously observed terminal into a new legacy message.
  // In unified mode the terminal-injected create path can safely 补建-and-close
  // the current turn's / a newer attempt's late update; the guard only swallows
  // updates that are older than the live state (cross-turn authority via
  // ds.currentTurnId, same-turn ordering via dispatchAttempt).
  if (state?.turnKey !== key && earlyTerminals.get(ds)?.has(baseKey)
    && ((mode === 'legacy' && !explicit)
      || (state && !state.settled && !state.finishStatus && isStaleEarlyTerminalKey(ds, msg, state)))) return false;
  if (canResumeCotMessage(ds) && ds.currentTurnId && ds.currentTurnId !== msg.turnId) return false;
  if (cotCreateAbandoned(ds, msg)) {
    cancelDeferredThinkingUpdate(ds, msg);
    return false;
  }
  if (hasPendingCotCreate(ds, msg)) return deferThinkingUpdate(ds, msg, mode, owns, explicit);
  if (deferredUpdateIsSuperseded(ds, msg)) cancelDeferredThinkingUpdate(ds, msg);
  if (!state || state.pausedForRestore || (state.disabled && !state.cotId)) {
    resumeCotMessage(ds);
    state = states.get(ds);
  }
  if (state?.pausedForRestore && state.pumping) return deferThinkingUpdate(ds, msg, mode, owns, explicit);
  if (state?.turnId === msg.turnId && state.recovery && !recoveryIdentityMatches(ds, state.recovery)) return false;
  if (state?.turnId === msg.turnId && state.turnKey !== key && isStaleEarlyTerminalKey(ds, msg, state)) return true;
  // On silent App restart a missing checkpoint can mean the old worker
  // already posted (or completed) the bubble. Never guess by posting again.
  if (!explicit && ds.suppressRecoveryCard && state?.turnKey !== key
    && cotCliId(ds) === 'codex-app') return false;
  if (state?.turnKey !== key && retiredKeys.get(ds)?.includes(key)) return true;
  if (state?.recovery && !recoveryIdentityMatches(ds, state.recovery)) {
    if (!state.cotId || state.turnKey === key) return false;
    // A created stream of a native task/target this session no longer runs
    // stays untouched for the next generation's orphan sweep (its marker keeps
    // that identity), but it must not keep every later turn without a stream.
    retireKey(ds, state.turnKey);
    state = undefined;
  }
  if (state && state.turnKey !== key) {
    // superseded turn：先把旧气泡收尾（见 settleSupersededState），再换新 state。
    retireKey(ds, state.turnKey);
    settleSupersededState(ds, state);
    state = undefined;
  }
  if (state?.disabled) return false;
  if (state?.pausedForRestore) return true;
  if (state?.settled) return true; // late updates after terminal: swallow
  if (!state) {
    const showThinking = cotThinkingEnabled(ds);
    const showTools = cotToolCallsEnabled(ds, mode);
    const stripSentinels = shouldStripCotSentinels(ds);
    let initialSentCount = 0;
    let initialNodeOffset: number | undefined;
    const pendingRotation = pendingCotRotations.get(ds);
    if (pendingRotation) {
      if (pendingRotation.turnKey === key) {
        if (msg.entries.length <= pendingRotation.sentCount) {
          return true;
        }
        // Skip leading orphan `tool_result` entries whose matching `tool_call`
        // belonged to the previous (rotated) bubble (e.g. the Bash tool_result
        // of `botmux send --files ...` itself). Only open a fresh bubble once
        // genuine new visible work arrives after the interruption / file send.
        let startIdx = pendingRotation.sentCount;
        while (startIdx < msg.entries.length && msg.entries[startIdx].kind === 'tool_result') {
          startIdx += 1;
        }
        const unseen = msg.entries.slice(startIdx);
        if (unseen.length === 0 || !hasVisibleCotEntries(unseen, showThinking, showTools, stripSentinels)) {
          return true;
        }
        pendingCotRotations.delete(ds);
        initialSentCount = startIdx;
        initialNodeOffset = pendingRotation.nodeOffset;
      } else {
        // A newer turn replaced the pending rotation from an earlier turn.
        pendingCotRotations.delete(ds);
      }
    }
    // Legacy ignores a real non-empty batch carrying only filtered entries.
    // Unified still allocates state even then: the pump consumes hidden CALL
    // decisions without creating a bubble, so reopening or /cot show cannot replay
    // them as if they were new. Empty probes allocate the same ordering state;
    // once an answer is published, the card owns late narration.
    if (mode === 'legacy' && initialSentCount === 0 && msg.entries.length > 0
      && !hasVisibleCotEntries(msg.entries, showThinking, showTools, stripSentinels)) {
      return false;
    }
    state = {
      turnKey: key,
      turnId: msg.turnId,
      ...(msg.cotWorkerGeneration !== undefined ? { workerGeneration: msg.cotWorkerGeneration } : {}),
      disabled: false,
      settled: false,
      sentCount: initialSentCount,
      ...(initialNodeOffset !== undefined ? { nodeOffset: initialNodeOffset } : {}),
      toolCallStates: new Map(),
      pumping: false,
      beforeReply: mode !== 'legacy',
      ...((explicit || mode !== 'legacy') && earlyTerminals.get(ds)?.has(baseKey) ? { finishStatus: earlyTerminals.get(ds)!.get(baseKey) } : {}),
      ...(canResumeCotMessage(ds) ? { recovery: {
        larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, chatId: ds.chatId,
        nativeSessionId: ds.session.cliSessionId!, targetKey: cotTargetKey(ds.session),
      } } : {}),
    };
    states.set(ds, state);
    rememberRecentState(ds, state);
  }
  // A recovered marker may carry noticeSent=true for the PREVIOUS closure. That
  // dedup must only cover a resume with no new work. Invalidate it only when the
  // update actually carries entries beyond what the pump has processed — an
  // empty unified barrier update (entries: []) or a duplicate cumulative
  // snapshot must preserve the old dedup state.
  if (state.noticeSent === true && msg.entries.length > state.sentCount) {
    state.noticeSent = false;
    recordCotOrphanMarker(ds, state);
  }
  // Rebind the accepted display mode after recovery too; recoveredCotState only
  // knows the remote entity, while this caller owns the turn's frozen mode.
  state.beforeReply = mode !== 'legacy';
  if (state.beforeReply) prepareForcedToolReplay(ds, state, msg.entries);
  state.pendingEntries = msg.entries;
  state.owns ??= owns;
  void pump(ds, state);
  return true;
}

/** The initial answer waits for native create + prologue (or its bounded failure).
 * Once started, keep waiting even when the operator turns the switch off.
 * Resolves true only when this turn's native thinking display actually exists
 * and is still accepting updates; a failed create, a disabled stream or a
 * switched-off channel resolves false so the answer card keeps carrying progress. */
export async function prepareCotMessageBeforeReply(
  ds: DaemonSession, binding: { turnId: string; dispatchAttempt?: number },
  owns?: () => boolean,
): Promise<boolean> {
  let state = findLatestStateForTurn(ds, binding);
  if (!state) {
    handleCotThinkingUpdate(ds, { type: 'thinking_update', ...binding, entries: [] }, 'unified', owns);
    state = findLatestStateForTurn(ds, binding);
  }
  if (!state) return false;
  await state.publication;
  return cotMessageCarriesTurn(ds, binding);
}

/** Whether this turn's native thinking display still carries its progress.
 * False once it failed or was never created, was retired before the turn's own
 * terminal (a newer turn's display replaced it, or the worker was lost), the
 * channel was switched off, or no display state survived a daemon restart.
 * Its own terminal closing the display is the normal end and stays true, as
 * does a steer that merged the turn's remaining work into a newer turn. */
export function cotMessageCarriesTurn(ds: DaemonSession, binding: { turnId: string; dispatchAttempt?: number }): boolean {
  const baseKey = baseTurnKeyOf(binding);
  const state = findLatestStateForTurn(ds, binding);
  if (state && state.mergedIntoNewerTurn) return true;
  if (!state || !state.cotId || state.disabled) return false;
  if (earlyTerminals.get(ds)?.has(baseKey)) return true;
  if (state.finishStatus || state.pausedForRestore || retiredKeys.get(ds)?.includes(state.turnKey)) return false;
  return cotEnabled(ds, 'unified');
}

export function hasCotMessageForTurn(ds: DaemonSession, binding: { turnId: string; dispatchAttempt?: number }): boolean {
  return findLatestStateForTurn(ds, binding) !== undefined;
}

/** Retire only the timeline that a confirmed steer replaced. The worker sends
 * its final cumulative update first, so the pump drains remaining results
 * before RUN_FINISHED. No new bubble is created and no task is settled here. */
export function handleCotThinkingSuperseded(
  ds: DaemonSession,
  msg: Extract<WorkerToDaemon, { type: 'thinking_superseded' }>,
  opts?: { finishStatus?: 'done' | 'interrupted' },
): boolean {
  if (msg.sessionId !== ds.session.sessionId) return false;
  const finishStatus = opts?.finishStatus ?? 'done';
  const baseKey = baseTurnKeyOf(msg);
  const pendingRotation = pendingCotRotations.get(ds);
  if (pendingRotation
    && parseTurnKey(pendingRotation.turnKey)?.turnBaseKey === baseKey) {
    pendingCotRotations.delete(ds);
  }
  retireKey(ds, baseKey);
  const details = appDetails.get(ds);
  if (details && baseTurnKeyOf(details.msg) === baseKey) appDetails.delete(ds);
  if (ds.lastThinkingUpdate && baseTurnKeyOf(ds.lastThinkingUpdate) === baseKey) {
    ds.lastThinkingUpdate = undefined;
  }
  const state = findLatestStateForTurn(ds, msg);
  if (!state) return false;
  if (state.turnKey !== baseKey) retireKey(ds, state.turnKey);
  if (finishStatus === 'done') state.mergedIntoNewerTurn = true;
  // Still close a created bubble if /cot was turned off after its last update.
  settleSupersededState(ds, state, finishStatus);
  return true;
}

/**
 * Checkpoint a surviving agy/tmux task; otherwise settle the disconnected
 * display during a GRACEFUL daemon shutdown. Awaitable: shutdown holds its budget
 * open until the note is actually delivered, unlike {@link abortCotMessage}
 * (fire-and-forget, used on the worker-exit path where nothing awaits).
 *
 * Why this exists on top of the orphan sweep: the sweep is the NEXT
 * generation's fallback and can only reach bubbles whose marker survived. It
 * cannot annotate anything the current process still owns in memory before
 * the marker is consumed, and it is skipped entirely when the daemon is
 * SIGKILLed after this point. Annotating here covers the common path; the
 * sweep covers SIGKILL / power loss.
 *
 * Clears the orphan marker on success so the next generation does not
 * annotate the same bubble twice.
 */
export async function settleCotMessageForShutdown(ds: DaemonSession): Promise<void> {
  pendingCotRotations.delete(ds);
  cancelDeferredThinkingUpdate(ds);
  const state = states.get(ds);
  if (!state || state.settled) return;
  if (state.recovery && !recoveryIdentityMatches(ds, state.recovery)) return;
  // A turn that is already finishing owns its own terminal batch: `pump` may be
  // parked on an await with its `!state.settled` check already passed, so
  // claiming the turn here would put a SECOND RUN_FINISHED on the wire (caught
  // by the shutdown-vs-finalize race test). The pump also clears the orphan
  // marker, so nothing is left spinning — leave it alone.
  if (state.finishStatus) return;
  if (state.recovery && appCotCompleted(ds, state.turnKey)) {
    finalizeCotMessage(ds, state.turnId, 'completed', dispatchAttemptFromTurnKey(state.turnId, state.turnKey));
    return;
  }
  if (state.recovery && (state.finalSettlementInFlight || cotRecoveryMatches(ds, { ...state.recovery, turnKey: state.turnKey }))) {
    state.pausedForRestore = true;
    recordCotOrphanMarker(ds, state);
    return;
  }
  if (!state.cotId) return;
  state.finishStatus = 'interrupted';
  state.settled = true; // claim it: a concurrent abort/finalize must not double-send
  if (!state.disabled) {
    const events = bracketedInterruptedNoticeEvents(
      ds.larkAppId,
      state.reasoningOpenId,
      state.lastReasoningId,
      'cot.interrupted',
      state,
    );
    // Persist finishStatus + advanced lastEventTimestamp before touching the wire,
    // while keeping reasoningOpenId unchanged until notice PUT actually succeeds.
    // A prior-generation noticeSent is invalidated for this new closure attempt so
    // a failed send is retried instead of being suppressed as already delivered.
    state.noticeSent = false;
    // The advanced clock must be durable before the notice PUT; if the
    // checkpoint fails, do not send unchecked events (the marker keeps the old
    // clock/open span for a later sweep).
    const clockCheckpointed = recordCotOrphanMarker(ds, state);
    try {
      const delivered = clockCheckpointed && await deliverNoticeEvents(ds, state, events);
      if (delivered) {
        state.reasoningOpenId = undefined;
        state.noticeSent = true;
      }
      recordCotOrphanMarker(ds, state);
    } catch {
      // Notice failed — fall through to explicit completion below while keeping
      // the open reasoningOpenId intact for any later orphan sweep retry.
      state.noticeSent = false;
      recordCotOrphanMarker(ds, state);
    }
  } else {
    recordCotOrphanMarker(ds, state);
  }
  await completeAndClear(ds, state, 'error');
}

/**
 * Worker loss pauses a surviving native/tmux stream for adoption. Other backends
 * keep their legacy best-effort close when no turn_terminal was delivered.
 * Idempotent; no-op when nothing is live.
 */
export function abortCotMessage(ds: DaemonSession): void {
  pendingCotRotations.delete(ds);
  cancelDeferredThinkingUpdate(ds);
  const state = states.get(ds);
  if (!state || state.settled) return;
  if (state.recovery && !recoveryIdentityMatches(ds, state.recovery)) return;
  if (!state.finishStatus && state.recovery && appCotCompleted(ds, state.turnKey)) {
    finalizeCotMessage(ds, state.turnId, 'completed', dispatchAttemptFromTurnKey(state.turnId, state.turnKey));
    return;
  }
  if (!state.finishStatus && state.recovery
    && (state.finalSettlementInFlight || cotRecoveryMatches(ds, { ...state.recovery, turnKey: state.turnKey }))) {
    state.pausedForRestore = true;
    recordCotOrphanMarker(ds, state);
    return;
  }
  if (state.disabled) {
    if (state.cotId) {
      state.settled = true;
      void completeAndClear(ds, state, state.recovery && state.finishStatus === 'done' ? 'done' : 'error');
    }
    return;
  }
  if (!state.finishStatus) {
    state.finishStatus = 'interrupted';
    state.workerDisconnected = true;
    void pump(ds, state);
  }
}

/** Terminal status already recorded for this exact turn/attempt, if any.
 *  Callers holding UI open for background work must not re-open a turn whose
 *  terminal was already finalized (especially after an interrupted CLI exit). */
export function cotMessageFinishStatus(
  ds: DaemonSession,
  binding: { turnId: string; dispatchAttempt?: number },
): 'done' | 'interrupted' | undefined {
  const baseKey = baseTurnKeyOf(binding);
  const early = earlyTerminals.get(ds)?.get(baseKey);
  if (early) return early;
  return findLatestStateForTurn(ds, binding)?.finishStatus;
}

/**
 * Settle the turn's CoT message, if this module owns it. Returns true when
 * owned. Idempotent.
 */
export function finalizeCotMessage(
  ds: DaemonSession,
  turnId: string,
  status: 'completed' | 'failed' | 'cancelled' | 'ambiguous',
  dispatchAttempt?: number,
): boolean {
  if (isSilentMessageListenerSession(ds.session)) return false;
  const finishStatus = status === 'completed' ? 'done' : 'interrupted';
  const baseKey = baseTurnKeyOf({ turnId, dispatchAttempt });
  if (!persistCotTurnTerminal(ds, turnId, dispatchAttempt, finishStatus)) {
    // Tombstone persistence is independent of the live entity's normal final
    // pump. Fence this process and retry the durable write without skipping
    // checkpointCotTerminal / RUN_FINISHED for the entity we already own.
    const terminals = earlyTerminals.get(ds) ?? new Map<string, 'done' | 'interrupted'>();
    if (!terminals.has(baseKey)) terminals.set(baseKey, finishStatus);
    earlyTerminals.set(ds, terminals);
    queueCotTerminalWriteRetry(ds, turnId, dispatchAttempt, finishStatus);
    logger.warn(`[cot] terminal tombstone checkpoint failed; retrying turn=${turnId.substring(0, 24)}`);
  }
  cancelDeferredThinkingUpdate(ds, { turnId, dispatchAttempt });
  if (!isSilentScheduledTurn(ds, turnId) && !ds.session.hiddenThinkingTurns?.includes(turnId)) {
    retireSupersededCotMarkers(ds, { turnId, dispatchAttempt });
  }
  const terminals = earlyTerminals.get(ds) ?? new Map<string, 'done' | 'interrupted'>();
  if (!terminals.has(baseKey)) terminals.set(baseKey, finishStatus);
  while (terminals.size > RECENT_COT_STATES_MAX) terminals.delete(terminals.keys().next().value!);
  earlyTerminals.set(ds, terminals);
  // 当前 state 不是这一轮（已被新 turn 替换）时，按 baseKey 找最近几轮（含续段）的 state：
  // 迟到的 terminal 仍要收尾它自己的气泡（通常 settleSupersededState 已先按 done
  // 收过，这里靠 finishStatus / settled 幂等）。
  let state = findLatestStateForTurn(ds, { turnId, dispatchAttempt });
  const pendingRotation = pendingCotRotations.get(ds);
  if (!state && pendingRotation
    && parseTurnKey(pendingRotation.turnKey)?.turnBaseKey === baseKey) {
    // Bubble #1 was already closed cleanly on rotation and no new visible
    // entries arrived afterward — clear the pending restart without opening
    // an empty trailing bubble.
    pendingCotRotations.delete(ds);
    return true;
  }
  if (!state && canResumeCotMessage(ds)) {
    const candidates = cotRecoveryMarkers(ds).filter(rec => parseTurnKey(rec.turnKey)?.turnBaseKey === baseKey);
    const rec = selectCotRecoveryCandidate(candidates);
    if (rec) {
      // A matching old terminal may arrive after a new current turn, without
      // any same-turn thinking. Close its own entity without replacing the
      // current display state or granting the old turn execution authority.
      state = recoveredCotState(rec);
      rememberRecentState(ds, state);
      retireKey(ds, state.turnKey);
    }
  }
  if (!state) return !!readCotTerminal(ds, baseKey);
  if (state.recovery && !recoveryIdentityMatches(ds, state.recovery)) return false;
  if (state.settled) return true;
  if (!state.finishStatus) state.finishStatus = finishStatus;
  state.pausedForRestore = false;
  if (!checkpointCotTerminal(ds, state)) return true;
  if (state.disabled) {
    // A mid-turn push failure left the bubble unfinished (disabled before
    // finishStatus was set). Close it here rather than letting it spin until
    // the next daemon restart's orphan sweep. The shared helper also runs the
    // publisher-retirement guard that the pump's catch path would have run.
    closeDisabledCot(ds, state);
    return false;
  }
  if (!state.settled) void pump(ds, state);
  return true;
}
