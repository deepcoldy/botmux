import { resolveSessionModelPinView } from './session-model.js';
import type { modelPinView } from './model-pin.js';
import type { WorkspaceMetadata } from './workspace-metadata.js';
// src/core/dashboard-rows.ts
//
// Pure-data row composers shared between the dashboard IPC server (which
// serves /api/sessions) and the worker-pool publishers (which emit
// `session.spawned` / `session.update` lifecycle events).  Lives in its own
// module so worker-pool can import the composer without pulling in the IPC
// server (which itself imports worker-pool — that would be a cycle).
import type { DaemonSession } from './types.js';
import { sessionWaiting, type SessionWaiting } from './session-waiting.js';
import type { SessionLastTurn } from './session-task-status.js';
import type { CodexAppDispatchLedgerEntry, ReplyTargetEntry, Session, StreamStatus } from '../types.js';
import type { CliId } from '../adapters/cli/types.js';
import { hasNativeSessionWebLink } from './native-session-web.js';
import { topicResumeBlockReason } from './topic-session-continuity.js';
import { basename } from 'node:path';
import { getTerminalAdvertisedPort } from './terminal-url.js';
import { getBot, getBotBrand } from '../bot-registry.js';
import { sessionSandboxDrift, type SandboxMode } from '../adapters/cli/sandbox-mode.js';
import { type Brand, chatAppLink, threadAppLink } from '../im/lark/lark-hosts.js';
import { getSessionUsageWithContext, type SessionTokenUsage } from './cost-calculator.js';
import { buildContextUsage } from './session-context-usage.js';
import { sanitizeSessionUsageCredits } from './dashboard-usage-patch.js';
import { mergeAtomcodeLiveUsageWithRowUsage } from '../services/atomcode-live-notifications.js';
import {
  boundQoderAvailableCommands,
  mergeQoderLiveUsageWithRowUsage,
  sanitizeQoderRuntimeMode,
  type QoderAvailableCommandSummary,
} from '../services/qoder-live-notifications.js';
import type { ObserveContext } from '../services/session-observe.js';
import { readStatuslineSnapshot } from '../services/statusline-snapshot.js';
import { sessionTraexHome, traexHomeFromSpawn } from '../services/transcript-resolver.js';
import { config } from '../config.js';
import { readSessionOpenTodos } from '../services/todo-state.js';
import { normalizeRemoteRunnerTurnTodos } from '../adapters/backend/remote-runner-protocol.js';
import { getIdentity } from '../im/lark/identity-cache.js';
import { safeSessionPreviewTarget, type SessionPreviewTarget } from './session-preview.js';
import {
  buildSessionMessagePreview,
  type SessionMessagePreview,
} from './session-message-preview.js';
import { isSuspendableBackendType, resolvePersistentBackendTarget } from './persistent-backend.js';
import { isNativeTopicId } from './native-topic-id.js';
import { sessionExecutionActivity } from './session-execution-activity.js';
import type { ExecutionActivity } from './execution-activity.js';
import { supportsSessionPrivateGuidance } from '../utils/duty-turn.js';
import { isActiveTurnSilentSchedule } from './silent-schedule-turns.js';
import { listPendingAsks } from './ask-broker.js';
import type { PendingAsk } from './ask-types.js';
import { isPermissionApprovalAsk } from './ask-hook/types.js';
import { hasReportedCliInputBacklog } from './cli-input-backlog.js';
import { composeSessionQueueState, type SessionQueueState } from './session-queue-state.js';
import { sessionDisplayPreview } from './session-display-preview.js';
import type { SessionDisplayFields } from './session-display-title.js';
import { getSessionHistoryRevision } from '../dashboard/session-history-live-bridge.js';

export interface SessionRow extends SessionMessagePreview {
  /** Authenticated display data. The anonymous projector drops preview* on both snapshots and SSE. */
  previewCliTitle?: string | null;
  previewFixedTitle?: boolean;
  previewTaskSince?: number;
  nativeSessionTitleUserDefined?: boolean;
  previewRuntime?: SessionDisplayFields['previewRuntime'];
  waiting?: SessionWaiting | null;
  /** Current-turn execution observation (working rows only). */
  executionActivity?: ExecutionActivity;
  /** Display-only latest activity: the last routed input or a later real CLI
   *  progress event. Kept apart from `lastMessageAt`, which stays the last
   *  routed input — unread markers, sorting and the group secretary's
   *  human-activity check read that one. */
  lastActivityAt?: number;
  modelPin?: ReturnType<typeof modelPinView>;
  /** Closed rows only: whether a new message in the topic will resume this session. */
  resumable?: boolean;
  /** Closed rows only: why it will not be resumed (e.g. user_closed). */
  resumeBlockedReason?: string;
  /** See Session.continuity. */
  continuity?: Session['continuity'];
  /** Present only when the session's frozen sandbox mode differs from what the
   *  bot's CURRENT config would give a new session (dashboard badge). */
  sandboxDrift?: { session: SandboxMode; current: SandboxMode };
  cliInstanceId?: string;
  cliInstanceSource?: string;
  /** Native CLI session id, when known. Lets IPC-spawned CLI consumers read
   *  transcripts deterministically instead of reverse-mapping via the CLI's
   *  state DB; omitted when the session has no native id yet. */
  cliSessionId?: string;
  /** Distinguishes managed import usage from retained old-worker adoption. */
  projectImportSource?: Session['projectImportSource'];
  creationSource?: string;
  workspace?: WorkspaceMetadata | null;
  sessionId: string;
  larkAppId: string;
  botName: string;
  cliId: CliId | 'unknown';
  requestedLaunch?: NonNullable<Session['dispatchLaunchSpec']>['requested'];
  /** Only populated once the worker has actually observed the runtime (i.e. the
   *  session carries dispatchLaunchSpec.effectiveRuntime). No synthetic
   *  "requested-as-effective" fallback: consumers that need pre-observation
   *  intent must read requestedLaunch. */
  effectiveRuntime?: {
    model: string; reasoningEffort?: string;
    workerGeneration?: number; observedAt?: string;
  };
  /** Concrete distribution identity frozen on the session. Older path-only
   * sessions expose a basename-derived legacy identity. */
  runtimeId?: string;
  runtimeDisplayName?: string;
  /** Live permission/execution mode reported by the executor (e.g. Qoder ACP `currentModeId`). */
  runtimeMode?: string;
  /** True for Qoder sessions where `disableCliBypass` blocks switching into `yolo` mode. */
  qoderModeBypassBlocked?: boolean;
  /** Live CLI-native ACP slash commands advertised by Qoder CLI (`available_commands_update`). */
  qoderAvailableCommands?: QoderAvailableCommandSummary[];
  entryAgent?: NonNullable<Session['cliLaunchSnapshot']>['entryAgent'];
  entryAgentHit?: Session['entryAgentHit'];
  status: StreamStatus | 'closed' | 'dormant';
  adopt: boolean;
  /**
   * Daemon-resolved TraeX child data root for CLI consumers. The daemon holds
   * the authoritative launch/adoption facts (`adoptedFrom`,
   * `cliLaunchSnapshot`/skipBotSet) that the compact IPC row omits; a short-lived
   * CLI re-resolving TRAE_HOME from a second store lookup can miss and fall
   * back to the bot one-shot env. Only present for TraeX sessions.
   */
  traeHome?: string;
  spawnedAt: number;
  lastMessageAt: number;
  /** Advances on live history writes, including edits/recalls/card-only updates. */
  historyRevision?: number;
  closedAt?: number;
  workingDir?: string;
  chatId: string;
  chatType?: 'group' | 'p2p';
  chatDisplayName?: string;
  rootMessageId: string;
  threadId?: string;
  /** Whether the most recent inbound turn was authored by another Bot.
   *  This is deliberately latest-turn provenance, not durable collaboration
   *  ancestry: the persisted quote target is overwritten on every inbound
   *  message. Dashboard labels derived from it must therefore say inferred. */
  lastInputFromBot?: boolean;
  /** Conversation unit ('thread' = topic-anchored, 'chat' = plain chat scope).
   *  Drives the board's locate button: chat-scope sessions have no topic to
   *  locate, so the dashboard offers "open chat" (feishuChatLink) instead.
   *  Absent on rows from older daemons → callers keep the locate behavior. */
  scope?: 'thread' | 'chat';
  /** Explicit whiteboard binding; absent when the session is unbound. */
  whiteboardId?: Session['whiteboardId'];
  headless?: Session['headless'];
  title?: string;
  titleUpdatedAt?: string;
  /** Informational only; callers must not treat it as authenticated identity. */
  titleSource?: Session['titleSource'];
  /** Backend stamped at spawn time. Exposed so external surfaces can filter zmx/tmux/etc. */
  backendType?: Session['backendType'];
  privateGuidanceAllowed?: boolean;
  /** Persisted backing multiplexer host name, not proof the target is currently live. */
  backendSessionName?: string;
  /** 看板视图的手动放置（列 id / 列内排序位置），用户拖拽后持久化在 Session 上。
   *  未设置时前端按运行状态推导默认列。 */
  kanbanColumn?: string;
  /** 手动放置列的时刻；之后任务状态变化即失效（见 web/kanban-model.ts）。 */
  kanbanColumnAt?: number;
  kanbanPosition?: number;
  /** Locked sessions are protected from dashboard idle cleanup. */
  locked?: boolean;
  ownerOpenId?: string;
  webPort: number | null;
  nativeSessionWeb?: true;
  /** Owning daemon's advertised reverse-proxy port — WEB_EXTERNAL_PORT + botIndex
   *  when configured, else the bound proxy port (0/undefined if the proxy isn't
   *  up). When set, the terminal is reachable at {host}:{proxyPort}/s/{sessionId}.
   *  Mirrors the port buildTerminalUrl puts in card links so both agree. */
  proxyPort?: number;
  /** Internal daemon→dashboard routing data. The central browser projection
   * removes it and emits only `preview: { path, registeredAt }`. */
  previewTarget?: SessionPreviewTarget;
  cliVersion?: string;
  hasHistory?: boolean;
  feishuChatLink: string;
  /** Direct AppLink to the session topic. It exists only when the native
   *  `omt_...` id is known; the `om_...` routing root is not interchangeable. */
  feishuThreadLink?: string;
  /** Repo-selection card is waiting for a click — the CLI has not spawned yet.
   *  Feeds the board view's needs-you column. */
  pendingRepo?: boolean;
  /** Dashboard「创建会话」入待办池：会话已建但 CLI 未起（parked），等激活才开跑。
   *  前端据此在卡片上显示「待开始 / 开始」入口、并把卡片钉在待办池列。 */
  queued?: boolean;
  /** The live worker owns input that its CLI has not accepted yet (for example,
   * behind native /rename). Unlike `queued`, this never means parked/not-running. */
  inputPending?: boolean;
  /** Per-session pending input queue telemetry from the live worker (plus any
   *  buffered queued-activation tail entries). Absent when queue telemetry is
   *  unavailable — consumers must project `unknown`, never `0`. */
  queueState?: SessionQueueState;
  executionCapacity?: Session['executionCapacity'];
  /** Live or dormant row waiting for its opening / promoted-tail submission ACK
   *  to clear the durable queued-activation gate. Omitted once settled. */
  queuedActivationPending?: boolean;
  /** Number of same-anchor turns currently buffered in queuedActivationTail
   *  behind the activation gate. Omitted when 0. Never exposes raw prompt text. */
  queuedActivationTailCount?: number;
  /** A TUI prompt card is open and waiting for the user's choice.
   *  Feeds the board view's needs-you column. */
  tuiPromptActive?: boolean;
  /** A native permission card (PermissionRequest hook) is waiting for the
   *  user; the worker suppresses the TUI notice meanwhile, so tuiPromptActive
   *  stays false. Feeds the needs-you column too. */
  permissionPromptActive?: boolean;
  /** The agent raised a hand (`botmux send --attention`) — it hit a blocker
   *  needing human intervention. Carries the human-readable reason so the
   *  board/overview can show *why* at a glance, plus `at` (epoch ms when it
   *  was raised) so the UI shows a true "waiting since" time — NOT lastMessageAt,
   *  which a silent raise never bumps. Feeds the needs-you column. */
  agentAttention?: { kind: string; reason: string; at: number; source?: 'agent' };
  /** 最近一轮的结果（core/session-task-status.ts）。缺失 = 读不到，前端归空闲。 */
  lastTurn?: SessionLastTurn;
  /** Durable agent blockers used to restore needs-you before a terminal exists. */
  turnDeliveryBlocks?: Session['turnDeliveryBlocks'];
  /** Main turn ended but this many background tasks are still running (live rows only). */
  backgroundTaskCount?: number;
  /** True only when the live busy status is held solely by background tasks after
   *  the latest managed turn completed, with no newer managed turn or direct/wake
   *  live-work episode open. */
  backgroundOnly?: boolean;
  /** True only while a live busy turn is proven to be a silent scheduled run
   *  (no newer non-silent turn has opened on this session). */
  activeTurnSilentSchedule?: boolean;
  /** 当前忙碌段的起点（进入 starting/working/analyzing 的边沿），只在活跃会话上有。 */
  busySinceAt?: number;
  /** 任务态（会话状态重设计 P2）：从 CLI transcript 读到的当前 TODO 完成度。
   *  与运行态正交——「运行态=空闲 + 有未完成 todo」正是要抓的「机器停了活没干完」。
   *  仅 Claude / Codex 家族能提取；其它 CLI、无 transcript、从未建 todo 时为 undefined
   *  （= 未知/不支持，前端不据此判「已交付」）。 */
  openTodos?: { total: number; done: number; remaining: number; hasInProgress: boolean; items: Array<{ status: string; text: string }> };
  /** Native Agent CLI token usage for this session. Null means unavailable. */
  tokenUsage?: SessionTokenUsage | null;
  /** Cumulative provider credit consumption (e.g. Qoder hosted subscription
   *  models). Omitted when unavailable, non-billable, or zero. */
  credits?: number;
  /** How full the context is right now (latest request's prompt size, window,
   *  compactions, or native `percentUsed` for ratio-only models). Computed
   *  together with `tokenUsage` from the same transcript read, so it is absent
   *  whenever token scans are skipped (bulk lists) or the CLI/transcript cannot
   *  prove a measurement. Feeds `botmux observe`. */
  contextUsage?: ObserveContext;
  /** Worker process PID, active rows only. Used by dashboard resource attribution. */
  workerPid?: number;
  /** Persisted row intentionally kept active but detached from daemon routing
   *  because exact backing teardown could not be proven. It is rendered as
   *  dormant (never closed) and remains explicitly closeable for a retry. */
  quarantined?: boolean;
  /** This daemon failed to register the row during its last startup restore. Display only. */
  restoreFailed?: true;
  /** Adopted external CLI PID, active rows only when the source backend exposed it. */
  adoptCliPid?: number;
  /** Riff AIO Sandbox web terminal link. When set, the dashboard "Web终端"
   *  button opens this URL directly instead of building a local port link. */
  riffAccessUrl?: string;
  /** Presentation enrichment stamped by the central dashboard read-model:
   *  bot avatar URL from the live daemon descriptor.
   *  Absent on older daemons — consumers must fall back. */
  botAvatarUrl?: string;
  /** Repo top-level dir name of workingDir, when it is a git repo. */
  repoName?: string;
  /** Current branch of workingDir; absent for detached HEAD / non-repo. */
  gitBranch?: string;
  /** Per-turn reply anchors — `botmux send` prefers these over the topic root. */
  replyTargets?: Record<string, ReplyTargetEntry>;
  /** Retained incoming-message contexts; `botmux send --reply-to` accepts only these ids. */
  turnReplyContexts?: Session['turnReplyContexts'];
  currentReplyTarget?: Session['currentReplyTarget'];
  quoteTargetId?: string;
  quoteTargetSenderOpenId?: string;
  quoteTargetSenderIsBot?: boolean;
  lastCallerOpenId?: string;
  codexAppDispatchLedger?: CodexAppDispatchLedgerEntry[];
}

export function queuedActivationRowFields(
  s: Pick<Session, 'queuedActivationPending' | 'queuedActivationTail'>,
): Pick<SessionRow, 'queuedActivationPending' | 'queuedActivationTailCount'> {
  const tailCount = s.queuedActivationTail?.length ?? 0;
  return {
    ...(s.queuedActivationPending === true ? { queuedActivationPending: true } : {}),
    ...(tailCount > 0 ? { queuedActivationTailCount: tailCount } : {}),
  };
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/** Re-validate Riff AIO Sandbox URLs at the row projection boundary.
 *  Fail-closed: only http/https URLs without control chars or userinfo
 *  credentials are allowed through. */
export function safeRiffAccessUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (CONTROL_CHAR_RE.test(raw)) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  if (parsed.username !== '' || parsed.password !== '') return undefined;
  if (!parsed.hostname) return undefined;
  return trimmed;
}

function finiteTimestampMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function nonNegativeTimestampMs(value: unknown): number {
  const ms = finiteTimestampMs(value);
  return ms !== undefined && ms >= 0 ? ms : 0;
}

function clonePlainData<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  try {
    return structuredClone(value);
  } catch {
    if (Array.isArray(value)) {
      return value.map(item => clonePlainData(item)) as unknown as T;
    }
    const copy: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      copy[key] = clonePlainData(entry);
    }
    return copy as T;
  }
}

function composeSendRoutingFields(
  s: Session,
  runtimeCurrentReplyTarget?: Session['currentReplyTarget'],
  opts?: DashboardRowOptions,
): Pick<
  SessionRow,
  | 'replyTargets'
  | 'turnReplyContexts'
  | 'currentReplyTarget'
  | 'quoteTargetId'
  | 'quoteTargetSenderOpenId'
  | 'quoteTargetSenderIsBot'
  | 'lastCallerOpenId'
  | 'codexAppDispatchLedger'
> {
  const currentReplyTarget = runtimeCurrentReplyTarget ?? s.currentReplyTarget;
  return {
    ...(s.replyTargets ? { replyTargets: clonePlainData(s.replyTargets) } : {}),
    ...(opts?.includeTurnReplyContexts !== false && s.turnReplyContexts
      ? { turnReplyContexts: clonePlainData(s.turnReplyContexts) }
      : {}),
    ...(currentReplyTarget ? { currentReplyTarget: clonePlainData(currentReplyTarget) } : {}),
    ...(s.quoteTargetId ? { quoteTargetId: s.quoteTargetId } : {}),
    ...(s.quoteTargetSenderOpenId ? { quoteTargetSenderOpenId: s.quoteTargetSenderOpenId } : {}),
    ...(s.quoteTargetSenderIsBot !== undefined ? { quoteTargetSenderIsBot: s.quoteTargetSenderIsBot } : {}),
    ...(s.lastCallerOpenId ? { lastCallerOpenId: s.lastCallerOpenId } : {}),
    ...(s.codexAppDispatchLedger ? { codexAppDispatchLedger: clonePlainData(s.codexAppDispatchLedger) } : {}),
  };
}

export function feishuChatLink(chatId: string, brand: Brand = 'feishu'): string {
  return chatAppLink(chatId, brand);
}

function sessionThreadLink(
  session: Pick<Session, 'chatId' | 'scope' | 'larkThreadId'>,
  brand: Brand,
): string | undefined {
  if (session.scope !== 'thread' || !isNativeTopicId(session.larkThreadId)) return undefined;
  return threadAppLink(session.chatId, session.larkThreadId, brand);
}

// The native Lark topic id is a durable identity fact for thread-scope sessions.
// Row producers publish it so downstream normalizers (including botmux observe)
// can surface `identity.threadId` without re-deriving the validation rule.
function sessionThreadId(
  session: Pick<Session, 'scope' | 'larkThreadId'>,
): string | undefined {
  if (session.scope !== 'thread' || !isNativeTopicId(session.larkThreadId)) return undefined;
  return session.larkThreadId;
}

function sessionFeishuChatLink(session: Pick<Session, 'chatId' | 'headless'>, brand: Brand): string {
  if (session.headless && !session.headless.boundChatId) return '';
  return session.headless?.boundChatId
    ? feishuChatLink(session.headless.boundChatId, brand)
    : feishuChatLink(session.chatId, brand);
}

// Boot-local evidence, separate from durable quarantine, which reserves a route.
export const MAX_FAILED_RESTORE_ROWS = 4096;
const failedRestoreRows = new Set<string>();
export function setDashboardRestoreFailure(sessionId: string, failed: boolean): void {
  if (typeof sessionId !== 'string') return;
  const normalized = sessionId.trim();
  if (!normalized) return;
  if (failed) {
    if (failedRestoreRows.has(normalized)) {
      failedRestoreRows.delete(normalized);
    }
    failedRestoreRows.add(normalized);
    while (failedRestoreRows.size > MAX_FAILED_RESTORE_ROWS) {
      const oldest = failedRestoreRows.values().next().value;
      if (oldest === undefined) break;
      failedRestoreRows.delete(oldest);
    }
  } else {
    failedRestoreRows.delete(normalized);
  }
}

let cachedBotName = '';
export function setBotName(name: string): void { cachedBotName = name; }
export function getBotName(): string { return cachedBotName; }

function parseSessionTime(iso: string | undefined): number | undefined {
  if (typeof iso !== 'string' || !iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

function sessionCreatedAtMs(s: Session): number {
  return parseSessionTime(s.createdAt) ?? 0;
}

export function sessionLastActivityAtMs(s: Session): number {
  return parseSessionTime(s.lastMessageAt) ?? sessionCreatedAtMs(s);
}

interface SessionRowUsage {
  tokenUsage: SessionTokenUsage | null;
  credits?: number;
  contextUsage?: ObserveContext;
}

/** One transcript read (via the shared stat/incremental cache) feeds both the
 *  cumulative token totals and the context gauge — never two scans. */
function readSessionRowUsage(
  s: Session,
  workingDir?: string,
  opts?: DashboardRowOptions,
  ds?: DaemonSession,
): SessionRowUsage {
  // A Remote Runner transcript lives behind the provider boundary; the
  // daemon-host resolver would be reading the wrong filesystem. Short-circuit
  // BEFORE touching any host transcript/home resolver so local host files can
  // never leak into a remote-runner row.
  if (s.backendType === 'remote-runner') return { tokenUsage: null };

  const cliId = s.cliId ?? 'unknown';
  const nativeSessionId = effectiveNativeSessionId(s, ds?.adoptedFrom);
  const traeHome = cliId === 'traex'
    ? traexHomeRowField({
        cliId,
        session: s,
        cwd: workingDir ?? s.workingDir ?? s.adoptedFrom?.cwd ?? ds?.adoptedFrom?.cwd,
        adopted: Boolean(ds?.adoptedFrom || s.adoptedFrom || ds?.initConfig?.adoptMode),
        confirmedTraeHome: ds?.confirmedTraeHome,
        spawnInit: ds?.initConfig,
        allowSpawnInitFallback: ds
          ? !ds.persistentReattachUnconfirmedTraeHome && !ds.inPlaceRestartTurnTerminalPending
          : false,
      }).traeHome
    : undefined;

  let usageResult: ReturnType<typeof getSessionUsageWithContext>;
  try {
    usageResult = getSessionUsageWithContext({
      cliId,
      sessionId: s.sessionId,
      cliSessionId: nativeSessionId,
      cwd: workingDir ?? s.workingDir,
      larkAppId: s.larkAppId,
      ...(traeHome !== undefined ? { traeHome } : {}),
      ...(opts?.fresh !== undefined ? { fresh: opts.fresh } : {}),
    });
  } catch {
    return { tokenUsage: null };
  }

  const snapshot = usageResult?.snapshot;
  const contextObservation = usageResult?.contextObservation;
  if (!snapshot) return { tokenUsage: null };

  let statuslineWindowTokens: number | undefined;
  if (cliId === 'claude-code') {
    // Claude's transcript only names the model, never its window; the window is
    // whatever the statusline last reported (undefined once that is stale).
    try { statuslineWindowTokens = readStatuslineSnapshot(config.session.dataDir, s.sessionId)?.contextWindowTokens; }
    catch { /* best-effort: the window is optional */ }
  }
  let credits: number | undefined;
  try {
    credits = sanitizeSessionUsageCredits(snapshot.credits);
  } catch {
    credits = undefined;
  }
  let contextUsage: ObserveContext | undefined;
  try {
    contextUsage = buildContextUsage({ snapshot, contextObservation, statuslineWindowTokens });
  } catch {
    contextUsage = undefined;
  }
  return {
    tokenUsage: snapshot.tokens ?? null,
    ...(credits !== undefined ? { credits } : {}),
    ...(contextUsage ? { contextUsage } : {}),
  };
}

const observedTodos = new WeakMap<Session, SessionRow['openTodos']>();

function sessionOpenTodos(
  s: Session,
  workingDir?: string,
  opts?: DashboardRowOptions,
  ds?: DaemonSession,
): SessionRow['openTodos'] {
  let remotePersisted: SessionRow['openTodos'];
  try {
    remotePersisted = normalizeRemoteRunnerTurnTodos(s.openTodos);
  } catch {
    remotePersisted = undefined;
  }
  if (remotePersisted) return clonePlainData(remotePersisted);
  // Remote Runner transcripts live behind the provider boundary; never fall
  // through to the daemon host transcript reader when persisted remote TODOs
  // are absent.
  if (s.backendType === 'remote-runner') return undefined;
  if (opts?.includeTranscriptTodos === false) return clonePlainData(observedTodos.get(s));
  try {
    const todos = readSessionOpenTodos({
      cliId: s.cliId ?? 'unknown',
      sessionId: s.sessionId,
      cliSessionId: effectiveNativeSessionId(s, ds?.adoptedFrom),
      cwd: workingDir ?? s.workingDir,
      larkAppId: s.larkAppId,
      fresh: opts?.fresh,
    }) ?? undefined;
    observedTodos.set(s, todos);
    return clonePlainData(todos);
  } catch {
    return clonePlainData(observedTodos.get(s));
  }
}

function directChatDisplayName(s: Session, larkAppId?: string): string | undefined {
  if (s.chatType !== 'p2p') return undefined;
  const persisted = String(s.chatDisplayName ?? '').trim();
  if (persisted) return persisted;
  // Cross-chat relay writes an explicit empty tombstone. The retained owner /
  // creator / caller ids still authorize the session, but their cached names
  // belong to the source chat and must not repopulate the destination row.
  if (s.chatDisplayName !== undefined) return undefined;
  const appId = larkAppId ?? s.larkAppId;
  if (!appId) return undefined;
  for (const openId of [s.ownerOpenId, s.creatorOpenId, s.lastCallerOpenId]) {
    if (!openId) continue;
    const name = String(getIdentity(appId, openId)?.name ?? '').trim();
    if (name) return name;
  }
  return undefined;
}

function backendSessionNameForRow(s: Session): string | undefined {
  const backendType = s.backendType;
  if (s.adoptedFrom || !isSuspendableBackendType(backendType)) return undefined;
  try {
    return resolvePersistentBackendTarget(
      backendType,
      s.sessionId,
      s.persistentBackendTarget,
    ).sessionName;
  } catch {
    return undefined;
  }
}

function closedResumabilityFields(s: Session): Pick<SessionRow, 'resumable' | 'resumeBlockedReason'> {
  const blocked = s.scope === 'chat' ? 'chat_scope' : topicResumeBlockReason(s);
  return blocked ? { resumable: false, resumeBlockedReason: blocked } : { resumable: true };
}

function sanitizeLegacyRuntimeName(cliPathOverride: string): string | undefined {
  if (CONTROL_CHAR_RE.test(cliPathOverride)) return undefined;
  const trimmedPath = cliPathOverride.trim();
  if (!trimmedPath) return undefined;
  const normalized = trimmedPath.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return undefined;
  const legacyName = basename(normalized).trim();
  if (!legacyName || legacyName === '.' || legacyName === '..' || CONTROL_CHAR_RE.test(legacyName)) {
    return undefined;
  }
  return legacyName;
}

function sessionRuntimeFields(s: Session): Pick<SessionRow, 'runtimeId' | 'runtimeDisplayName'> {
  if (s.cliRuntime) {
    return { runtimeId: s.cliRuntime.id, runtimeDisplayName: s.cliRuntime.displayName };
  }
  if (s.cliPathOverride) {
    const legacyName = sanitizeLegacyRuntimeName(s.cliPathOverride);
    if (legacyName) return { runtimeId: legacyName, runtimeDisplayName: legacyName };
  }
  return {};
}

/** Authoritative native CLI session id for IPC row projection.
 *
 *  An adopted session's external target id beats any stale managed id, EXCEPT
 *  when a managed resume-import is active or pending (the worker owns the CLI
 *  rather than observing an external adopt target). */
function effectiveNativeSessionId(
  session: Session,
  liveAdoptedFrom?: DaemonSession['adoptedFrom'],
): string | undefined {
  if (session.pendingSharedResumeImport || session.projectImportSource === 'resume_import') {
    return session.cliSessionId ?? session.pendingSharedResumeImport;
  }
  return session.adoptedFrom?.sessionId ?? liveAdoptedFrom?.sessionId ?? session.cliSessionId;
}

/** Authoritative TraeX home for the compact IPC row.
 *
 *  For a LIVE daemon session, prefer `confirmedTraeHome` (updated only on
 *  confirmed spawn `ready` or correlated `restart_result: succeeded`, never
 *  optimistically on restart IPC send). Adopted sessions bypass `spawnInit`'s
 *  bot-env overlay because `pinWorkerTraeHome` is a no-op for `adoptMode:true`.
 *  Warm persistent reattach without a prior confirmed home also refuses to
 *  treat the reattaching request's `initConfig` as proof of the surviving CLI.
 *  For dormant/persisted/closed rows there is no live generation; resolve from
 *  persisted launch facts + current bot config (same best-effort as the other
 *  usage producers). Never throws: a failure omits the field and the CLI falls
 *  back to its local resolution. */
function traexHomeRowField(input: {
  cliId?: string;
  session: Session;
  cwd?: string;
  adopted?: boolean;
  confirmedTraeHome?: string;
  spawnInit?: DaemonSession['initConfig'];
  allowSpawnInitFallback?: boolean;
}): Pick<SessionRow, 'traeHome'> | Record<string, never> {
  if (input.cliId !== 'traex') return {};
  // Remote Runner state lives behind the provider boundary. Its TraeX home
  // must never be resolved on the daemon host or projected to the row, even
  // though the usage/TODO readers short-circuit separately.
  if (input.session.backendType === 'remote-runner') return {};
  try {
    // While an import is deferred (or its native-id receipt beat ready), the
    // confirmed home and adopt init still belong to the old external worker.
    // Usage addresses the selected managed target instead. Ready commits the
    // replacement's confirmed home and clears adoption in the same update.
    const managedImportAwaitingHandoff = input.session.projectImportSource === 'resume_import'
      && (input.adopted === true || Boolean(input.session.adoptedFrom) || input.spawnInit?.adoptMode === true);
    if (input.confirmedTraeHome && !managedImportAwaitingHandoff) {
      return { traeHome: input.confirmedTraeHome };
    }
    const isAdopted = input.session.projectImportSource !== 'resume_import'
      && (input.adopted === true
        || Boolean(input.session.adoptedFrom)
        || input.spawnInit?.adoptMode === true);
    if (!isAdopted && !managedImportAwaitingHandoff && input.allowSpawnInitFallback !== false) {
      const init = input.spawnInit;
      if (init && (init.env || init.envUnset || init.envPolicy)) {
        return {
          traeHome: traexHomeFromSpawn({
            env: init.env,
            envUnset: init.envUnset,
            envPolicy: init.envPolicy,
            cwd: input.cwd,
          }),
        };
      }
    }
    return {
      traeHome: sessionTraexHome(input.session.sessionId, input.session.larkAppId, input.cwd, {
        adopted: isAdopted || undefined,
        session: input.session,
      }),
    };
  } catch {
    return {};
  }
}

/** Current live-generation TraeX home for every daemon-side read projection.
 *  This deliberately reuses the row composer's confirmed/spawn/adopt ordering. */
export function liveTraexHomeForDaemonSession(ds: DaemonSession): string | undefined {
  const cliId = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId ?? ds.initConfig?.cliId;
  if (cliId !== 'traex') return undefined;
  return traexHomeRowField({
    cliId,
    session: ds.session,
    cwd: ds.workingDir ?? ds.session.workingDir ?? ds.session.adoptedFrom?.cwd ?? ds.adoptedFrom?.cwd,
    adopted: Boolean(ds.adoptedFrom || ds.session.adoptedFrom || ds.initConfig?.adoptMode),
    confirmedTraeHome: ds.confirmedTraeHome,
    spawnInit: ds.initConfig,
    allowSpawnInitFallback: !ds.persistentReattachUnconfirmedTraeHome && !ds.inPlaceRestartTurnTerminalPending,
  }).traeHome;
}

function isQoderBypassBlockedForRow(ds: DaemonSession): boolean {
  if (ds.initConfig?.disableCliBypass === true) return true;
  try {
    return getBot(ds.larkAppId).config.disableCliBypass === true;
  } catch {
    return false;
  }
}

function qoderLiveMetadataFields(
  ds: DaemonSession,
): Pick<SessionRow, 'runtimeMode' | 'qoderAvailableCommands' | 'qoderModeBypassBlocked'> {
  const cliId = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId;
  if (cliId && cliId !== 'qodercli') return {};
  const out: Pick<SessionRow, 'runtimeMode' | 'qoderAvailableCommands' | 'qoderModeBypassBlocked'> = {};
  const mode = sanitizeQoderRuntimeMode(ds.activeRuntimeMode);
  if (mode !== undefined) out.runtimeMode = mode;
  if (Array.isArray(ds.qoderAvailableCommands)) {
    const bounded = boundQoderAvailableCommands(ds.qoderAvailableCommands);
    if (bounded !== undefined) out.qoderAvailableCommands = bounded;
  }
  if (cliId === 'qodercli' && isQoderBypassBlockedForRow(ds)) {
    out.qoderModeBypassBlocked = true;
  }
  return out;
}

function modelPinField(s: Session, ds?: DaemonSession): Pick<SessionRow, 'modelPin'> {
  if (!s.modelPin) return {};
  let cfg: { cliId?: string } | undefined;
  try { cfg = getBot(s.larkAppId!).config; } catch { /* orphan */ }
  return { modelPin: resolveSessionModelPinView(ds ?? { session: s }, cfg as Parameters<typeof resolveSessionModelPinView>[1]) };
}

function sandboxDriftField(s: Session): Pick<SessionRow, 'sandboxDrift'> {
  if (s.sandbox === undefined || !s.larkAppId) return {};
  let botCfg: Parameters<typeof sessionSandboxDrift>[1];
  try { botCfg = getBot(s.larkAppId).config; } catch { return {}; }
  const drift = sessionSandboxDrift(s.sandbox, botCfg);
  return drift ? { sandboxDrift: drift } : {};
}

function privateGuidanceAllowed(s: Session): boolean {
  try {
    return s.larkAppId ? supportsSessionPrivateGuidance(s, getBot(s.larkAppId).config) : false;
  } catch { return false; }
}

export interface DashboardRowOptions {
  fresh?: boolean;
  /**
   * Expensive native transcript/token scan. Dashboard list snapshots can contain
   * thousands of historical rows, so callers that only need routing/status
   * metadata should leave this off and use the per-session detail endpoint for
   * on-demand usage.
   */
  includeTokenUsage?: boolean;
  includeTranscriptTodos?: boolean;
  /** Per-turn frozen reply contexts (up to 256 entries/session); needed by
   *  `GET /api/sessions/:id` (`botmux send`), omitted on bulk list snapshots. */
  includeTurnReplyContexts?: boolean;
  /** Optional pre-fetched pending asks snapshot so bulk callers can avoid
   *  calling `listPendingAsks()` once per active row (O(N×M) deep copies). */
  pendingAsks?: readonly PendingAsk[];
}

function hasPendingPermissionAsk(
  larkAppId: string,
  sessionId: string,
  pendingAsks?: readonly PendingAsk[],
): boolean {
  try {
    const asks = pendingAsks ?? listPendingAsks();
    if (!Array.isArray(asks)) return false;
    return asks.some(ask =>
      Boolean(ask)
      && ask.larkAppId === larkAppId
      && ask.sessionId === sessionId
      && isPermissionApprovalAsk(ask),
    );
  } catch {
    return false;
  }
}

/** A fleet snapshot may contain thousands of cold sessions. Read transcripts
 * only when composing an individual session's live update or detail. */
export const bulkDashboardRowOptions = {
  includeTokenUsage: false,
  includeTranscriptTodos: false,
  includeTurnReplyContexts: false,
} as const;

function maybeSessionRowUsage(
  s: Session,
  workingDir: string | undefined,
  opts?: DashboardRowOptions,
  opts2?: { usePersistedSnapshot?: boolean },
  ds?: DaemonSession,
): SessionRowUsage {
  if (opts2?.usePersistedSnapshot && s.tokenUsage !== undefined) {
    return { tokenUsage: clonePlainData(s.tokenUsage) };
  }
  if (opts?.includeTokenUsage === false) return { tokenUsage: null };
  const base = readSessionRowUsage(s, workingDir, opts, ds);
  const nativeSessionId = effectiveNativeSessionId(s, ds?.adoptedFrom);
  if (ds?.qoderLiveUsage && (!s.cliId || s.cliId === 'qodercli')) {
    try {
      return mergeQoderLiveUsageWithRowUsage(base, ds.qoderLiveUsage, nativeSessionId);
    } catch {
      return base;
    }
  }
  if (ds?.atomcodeLiveUsage && (!s.cliId || s.cliId === 'atomcode')) {
    try {
      return mergeAtomcodeLiveUsageWithRowUsage(base, ds.atomcodeLiveUsage, nativeSessionId);
    } catch {
      return base;
    }
  }
  return base;
}

function sessionHistoryRevisionField(sessionId: string): Pick<SessionRow, 'historyRevision'> {
  return { historyRevision: getSessionHistoryRevision(sessionId) ?? 0 };
}

export function composeRowFromActive(ds: DaemonSession, opts?: DashboardRowOptions): SessionRow {
  const brand = getBotBrand(ds.larkAppId);
  const topicLink = sessionThreadLink(ds.session, brand);
  const topicId = sessionThreadId(ds.session);
  const executionActivity = sessionExecutionActivity(ds);
  const waiting = sessionWaiting(ds);
  const sessionLastMessageAt = sessionLastActivityAtMs(ds.session);
  const lastMessageAt = sessionLastMessageAt > 0
    ? sessionLastMessageAt
    : nonNegativeTimestampMs(ds.lastMessageAt);
  const lastActivityAt = Math.max(
    lastMessageAt,
    nonNegativeTimestampMs(executionActivity?.lastProgressAtMs),
  );
  const sessionSpawnedAt = sessionCreatedAtMs(ds.session);
  const spawnedAt = sessionSpawnedAt > 0
    ? sessionSpawnedAt
    : nonNegativeTimestampMs(ds.spawnedAt);
  const busySinceAt = finiteTimestampMs(ds.busySinceAt);
  const workerResident = !ds.session.queued && Boolean(ds.worker && !ds.worker.killed);
  const workerPid = workerResident && Number.isSafeInteger(ds.worker?.pid) && (ds.worker?.pid as number) > 0
    ? ds.worker!.pid
    : undefined;
  const isAdopted = ds.session.projectImportSource !== 'resume_import'
    && Boolean(ds.adoptedFrom || ds.session.adoptedFrom);
  const status: SessionRow['status'] = ds.session.queued
    ? 'idle'
    : (!workerResident
        ? 'dormant'
        : (ds.lastScreenStatus ?? (ds.workerReady === true ? 'working' : 'starting')));
  const activeTurnSilentSchedule = isActiveTurnSilentSchedule(ds, status);
  const queueState = composeSessionQueueState(ds);
  const nativeSessionId = effectiveNativeSessionId(ds.session, ds.adoptedFrom);
  return {
    sessionId: ds.session.sessionId,
    larkAppId: ds.larkAppId,
    botName: cachedBotName,
    cliId: ds.session.cliId ?? 'unknown',
    ...(ds.session.continuity ? { continuity: clonePlainData(ds.session.continuity) } : {}),
    ...(ds.session.dispatchLaunchSpec ? {
      requestedLaunch: clonePlainData(ds.session.dispatchLaunchSpec.requested),
      ...(ds.session.dispatchLaunchSpec.effectiveRuntime
        ? { effectiveRuntime: clonePlainData(ds.session.dispatchLaunchSpec.effectiveRuntime) }
        : {}),
    } : {}),
    cliInstanceId: ds.session.cliInstanceBinding?.instanceId ?? undefined,
    cliInstanceSource: ds.session.cliInstanceBinding?.source,
    ...(ds.session.projectImportSource ? { projectImportSource: ds.session.projectImportSource } : {}),
    // For an adopted session the adopted target's native id is authoritative,
    // except while a managed resume-import supersedes it.
    ...(nativeSessionId ? { cliSessionId: nativeSessionId } : {}),
    creationSource: ds.session.creationSource,
    entryAgent: ds.session.entryAgentHit?.agent ?? ds.session.cliLaunchSnapshot?.entryAgent,
    entryAgentHit: clonePlainData(ds.session.entryAgentHit),
    ...sessionRuntimeFields(ds.session),
    ...sessionDisplayPreview(ds.session, ds),
    ...qoderLiveMetadataFields(ds),
    ...modelPinField(ds.session, ds),
    // 待办池(queued)会话 CLI 没起，不该算「忙」——报 'idle' 免得 overview 的忙碌
    // 计数/小圆点把它当在跑。看板列由 deriveKanbanColumn 按手动 backlog 定，不受此影响。
    // For every other session, process residency is authoritative: suspension
    // clears ds.worker but intentionally preserves the logical active session.
    // Never let a stale pre-suspend status make it look resident after hydrate.
    // No screen status yet + worker init complete = the CLI is executing its
    // first turn (screen updates are suppressed until the first idle prompt).
    // Long first turns — e.g. meeting agents fed a transcript delivery right at
    // spawn — previously sat in「启动中」for minutes; project them as working.
    status,
    adopt: isAdopted,
    // traeHome resolution does synchronous env/config work; only the
    // per-session detail path (opts unset) needs it. Bulk list snapshots pass
    // includeTokenUsage:false and must not pay one config read per row.
    ...(opts?.includeTokenUsage !== false
      ? traexHomeRowField({
          cliId: ds.session.projectImportSource === 'resume_import'
            ? ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId
            : ds.session.adoptedFrom?.cliId
              ?? ds.adoptedFrom?.cliId
              ?? ds.session.cliLaunchSnapshot?.cliId
              ?? ds.session.cliId,
          session: ds.session,
          cwd: ds.workingDir ?? ds.session.workingDir ?? ds.session.adoptedFrom?.cwd ?? ds.adoptedFrom?.cwd,
          adopted: Boolean(ds.adoptedFrom || ds.session.adoptedFrom || ds.initConfig?.adoptMode),
          confirmedTraeHome: ds.confirmedTraeHome,
          spawnInit: ds.initConfig,
          allowSpawnInitFallback: !ds.persistentReattachUnconfirmedTraeHome && !ds.inPlaceRestartTurnTerminalPending,
        })
      : {}),
    spawnedAt,
    lastMessageAt,
    ...sessionHistoryRevisionField(ds.session.sessionId),
    ...(lastActivityAt > 0 ? { lastActivityAt } : {}),
    ...(executionActivity ? { executionActivity } : {}),
    waiting: waiting ?? null,
    workingDir: ds.workingDir,
    chatId: ds.chatId,
    chatType: ds.chatType,
    chatDisplayName: directChatDisplayName(ds.session, ds.larkAppId),
    rootMessageId: ds.session.rootMessageId,
    lastInputFromBot: ds.session.quoteTargetSenderIsBot === true,
    scope: ds.session.scope,
    whiteboardId: ds.session.whiteboardId,
    headless: clonePlainData(ds.session.headless),
    title: ds.session.title,
    titleUpdatedAt: ds.session.titleUpdatedAt,
    titleSource: ds.session.titleSource,
    backendType: ds.session.backendType,
    privateGuidanceAllowed: !isAdopted && privateGuidanceAllowed(ds.session),
    backendSessionName: backendSessionNameForRow(ds.session),
    kanbanColumn: ds.session.kanbanColumn,
    kanbanColumnAt: ds.session.kanbanColumnAt,
    kanbanPosition: ds.session.kanbanPosition,
    locked: !!ds.session.locked,
    // Read from the persisted Session — single source of truth.
    // ds.ownerOpenId is a parallel in-memory copy that gets cleared on
    // restoreActiveSessions (which builds a fresh DaemonSession from disk
    // without copying this field). Reading session.ownerOpenId works for
    // both fresh and restored sessions.
    ownerOpenId: ds.session.ownerOpenId,
    webPort: workerResident ? (ds.workerPort ?? null) : null,
    ...(hasNativeSessionWebLink(ds) ? { nativeSessionWeb: true as const } : {}),
    proxyPort: getTerminalAdvertisedPort() || undefined,
    previewTarget: safeSessionPreviewTarget(ds.session.previewTarget),
    riffAccessUrl: safeRiffAccessUrl(ds.riffAccessUrl),
    cliVersion: ds.cliVersion,
    hasHistory: ds.hasHistory,
    feishuChatLink: sessionFeishuChatLink(ds.session, brand),
    ...(topicLink ? { feishuThreadLink: topicLink } : {}),
    ...(topicId ? { threadId: topicId } : {}),
    pendingRepo: !!ds.pendingRepo,
    queued: !!ds.session.queued,
    ...(hasReportedCliInputBacklog(ds) ? { inputPending: true as const } : {}),
    ...(queueState ? { queueState } : {}),
    executionCapacity: clonePlainData(ds.session.executionCapacity),
    ...queuedActivationRowFields(ds.session),
    tuiPromptActive: !!ds.tuiPromptCardId || ds.stuckWarningNonce !== undefined,
    permissionPromptActive: hasPendingPermissionAsk(ds.larkAppId, ds.session.sessionId, opts?.pendingAsks),
    agentAttention: ds.agentAttention
      ? {
          kind: ds.agentAttention.kind,
          reason: ds.agentAttention.reason,
          at: ds.agentAttention.at,
          ...(ds.agentAttention.source ? { source: ds.agentAttention.source } : {}),
        }
      : undefined,
    ...(ds.session.lastTurn ? { lastTurn: clonePlainData(ds.session.lastTurn) } : {}),
    ...(ds.session.turnDeliveryBlocks ? { turnDeliveryBlocks: clonePlainData(ds.session.turnDeliveryBlocks) } : {}),
    ...(ds.backgroundTaskCount !== undefined ? { backgroundTaskCount: ds.backgroundTaskCount } : {}),
    ...(ds.backgroundOnly === true ? { backgroundOnly: true } : {}),
    ...(activeTurnSilentSchedule ? { activeTurnSilentSchedule: true } : {}),
    ...(busySinceAt !== undefined ? { busySinceAt } : {}),
    ...maybeSessionRowUsage(ds.session, ds.workingDir, opts, undefined, ds),
    openTodos: sessionOpenTodos(ds.session, ds.workingDir, opts, ds),
    ...(workerPid !== undefined ? { workerPid } : {}),
    ...(ds.adoptedFrom?.originalCliPid !== undefined ? { adoptCliPid: ds.adoptedFrom.originalCliPid } : {}),
    ...sandboxDriftField(ds.session),
    ...buildSessionMessagePreview(ds.session),
    ...composeSendRoutingFields(ds.session, ds.currentReplyTarget, opts),
  };
}

export function composeRowFromClosed(s: Session, opts?: DashboardRowOptions): SessionRow {
  const brand = getBotBrand(s.larkAppId ?? '');
  const topicLink = sessionThreadLink(s, brand);
  const topicId = sessionThreadId(s);
  const closedAtMs = parseSessionTime(s.closedAt);
  const nativeSessionId = effectiveNativeSessionId(s);
  return {
    sessionId: s.sessionId,
    larkAppId: s.larkAppId ?? '',
    botName: cachedBotName,
    cliId: s.cliId ?? 'unknown',
    ...(s.dispatchLaunchSpec ? {
      requestedLaunch: clonePlainData(s.dispatchLaunchSpec.requested),
      ...(s.dispatchLaunchSpec.effectiveRuntime
        ? { effectiveRuntime: clonePlainData(s.dispatchLaunchSpec.effectiveRuntime) }
        : {}),
    } : {}),
    cliInstanceId: s.cliInstanceBinding?.instanceId ?? undefined,
    cliInstanceSource: s.cliInstanceBinding?.source,
    ...(s.projectImportSource ? { projectImportSource: s.projectImportSource } : {}),
    // Adopted target id wins over a stale pre-adopt managed cliSessionId,
    // except when a managed resume-import supersedes it.
    ...(nativeSessionId ? { cliSessionId: nativeSessionId } : {}),
    creationSource: s.creationSource,
    entryAgent: s.entryAgentHit?.agent ?? s.cliLaunchSnapshot?.entryAgent,
    entryAgentHit: clonePlainData(s.entryAgentHit),
    ...sessionRuntimeFields(s),
    ...sessionDisplayPreview(s),
    ...modelPinField(s),
    status: 'closed',
    ...closedResumabilityFields(s),
    ...(s.continuity ? { continuity: clonePlainData(s.continuity) } : {}),
    adopt: s.projectImportSource !== 'resume_import' && Boolean(s.adoptedFrom),
    ...(opts?.includeTokenUsage !== false
      ? traexHomeRowField({
          cliId: s.projectImportSource === 'resume_import'
            ? s.cliLaunchSnapshot?.cliId ?? s.cliId
            : s.adoptedFrom?.cliId ?? s.cliLaunchSnapshot?.cliId ?? s.cliId,
          session: s,
          cwd: s.workingDir ?? s.adoptedFrom?.cwd,
        })
      : {}),
    spawnedAt: sessionCreatedAtMs(s),
    lastMessageAt: closedAtMs ?? sessionLastActivityAtMs(s),
    ...sessionHistoryRevisionField(s.sessionId),
    closedAt: closedAtMs,
    workingDir: s.workingDir,
    chatId: s.chatId,
    chatType: s.chatType,
    chatDisplayName: directChatDisplayName(s, s.larkAppId),
    rootMessageId: s.rootMessageId,
    lastInputFromBot: s.quoteTargetSenderIsBot === true,
    scope: s.scope,
    whiteboardId: s.whiteboardId,
    headless: clonePlainData(s.headless),
    title: s.title,
    titleUpdatedAt: s.titleUpdatedAt,
    titleSource: s.titleSource,
    backendType: s.backendType,
    privateGuidanceAllowed: privateGuidanceAllowed(s),
    backendSessionName: backendSessionNameForRow(s),
    kanbanColumn: s.kanbanColumn,
    kanbanColumnAt: s.kanbanColumnAt,
    kanbanPosition: s.kanbanPosition,
    locked: !!s.locked,
    ownerOpenId: s.ownerOpenId,
    webPort: s.webPort ?? null,
    previewTarget: safeSessionPreviewTarget(s.previewTarget),
    feishuChatLink: sessionFeishuChatLink(s, brand),
    ...(topicLink ? { feishuThreadLink: topicLink } : {}),
    ...(topicId ? { threadId: topicId } : {}),
    ...maybeSessionRowUsage(s, undefined, opts, { usePersistedSnapshot: true }),
    ...buildSessionMessagePreview(s),
    ...composeSendRoutingFields(s, undefined, opts),
  };
}

/**
 * Project a persisted active row that currently has no DaemonSession runtime.
 *
 * This is deliberately not composeRowFromClosed(): `status='active'` remains
 * the ownership truth when a persistent-backend kill was inconclusive. The
 * dashboard presents it as dormant, with no terminal port, so operators can
 * see and explicitly retry closing it without an unsafe resume affordance.
 */
export function composeRowFromPersistedActive(s: Session, opts?: DashboardRowOptions): SessionRow {
  const brand = getBotBrand(s.larkAppId ?? '');
  const topicLink = sessionThreadLink(s, brand);
  const topicId = sessionThreadId(s);
  const nativeSessionId = effectiveNativeSessionId(s);
  return {
    sessionId: s.sessionId,
    larkAppId: s.larkAppId ?? '',
    botName: cachedBotName,
    cliId: s.cliId ?? 'unknown',
    ...(s.dispatchLaunchSpec ? {
      requestedLaunch: clonePlainData(s.dispatchLaunchSpec.requested),
      ...(s.dispatchLaunchSpec.effectiveRuntime
        ? { effectiveRuntime: clonePlainData(s.dispatchLaunchSpec.effectiveRuntime) }
        : {}),
    } : {}),
    cliInstanceId: s.cliInstanceBinding?.instanceId ?? undefined,
    cliInstanceSource: s.cliInstanceBinding?.source,
    ...(s.projectImportSource ? { projectImportSource: s.projectImportSource } : {}),
    // Adopted target id wins over a stale pre-adopt managed cliSessionId,
    // except when a managed resume-import supersedes it.
    ...(nativeSessionId ? { cliSessionId: nativeSessionId } : {}),
    creationSource: s.creationSource,
    entryAgent: s.entryAgentHit?.agent ?? s.cliLaunchSnapshot?.entryAgent,
    entryAgentHit: clonePlainData(s.entryAgentHit),
    ...sessionRuntimeFields(s),
    ...sessionDisplayPreview(s),
    ...modelPinField(s),
    status: s.queued ? 'idle' : 'dormant',
    adopt: s.projectImportSource !== 'resume_import' && Boolean(s.adoptedFrom),
    ...(opts?.includeTokenUsage !== false
      ? traexHomeRowField({
          cliId: s.projectImportSource === 'resume_import'
            ? s.cliLaunchSnapshot?.cliId ?? s.cliId
            : s.adoptedFrom?.cliId ?? s.cliLaunchSnapshot?.cliId ?? s.cliId,
          session: s,
          cwd: s.workingDir ?? s.adoptedFrom?.cwd,
        })
      : {}),
    spawnedAt: sessionCreatedAtMs(s),
    lastMessageAt: sessionLastActivityAtMs(s),
    ...sessionHistoryRevisionField(s.sessionId),
    workingDir: s.workingDir,
    chatId: s.chatId,
    chatType: s.chatType,
    chatDisplayName: directChatDisplayName(s, s.larkAppId),
    rootMessageId: s.rootMessageId,
    lastInputFromBot: s.quoteTargetSenderIsBot === true,
    scope: s.scope,
    whiteboardId: s.whiteboardId,
    headless: clonePlainData(s.headless),
    title: s.title,
    titleUpdatedAt: s.titleUpdatedAt,
    titleSource: s.titleSource,
    backendType: s.backendType,
    privateGuidanceAllowed: privateGuidanceAllowed(s),
    backendSessionName: backendSessionNameForRow(s),
    kanbanColumn: s.kanbanColumn,
    kanbanColumnAt: s.kanbanColumnAt,
    kanbanPosition: s.kanbanPosition,
    locked: !!s.locked,
    ownerOpenId: s.ownerOpenId,
    webPort: null,
    feishuChatLink: sessionFeishuChatLink(s, brand),
    ...(topicLink ? { feishuThreadLink: topicLink } : {}),
    ...(topicId ? { threadId: topicId } : {}),
    queued: !!s.queued,
    executionCapacity: clonePlainData(s.executionCapacity),
    ...queuedActivationRowFields(s),
    ...(s.lastTurn ? { lastTurn: clonePlainData(s.lastTurn) } : {}),
    ...(s.turnDeliveryBlocks ? { turnDeliveryBlocks: clonePlainData(s.turnDeliveryBlocks) } : {}),
    hasHistory: !!(s.cliId || s.lastCliInput || s.backendType || s.adoptedFrom),
    quarantined: !!s.restoreQuarantinedAt,
    ...(failedRestoreRows.has(s.sessionId.trim()) ? { restoreFailed: true as const } : {}),
    ...sandboxDriftField(s),
    ...maybeSessionRowUsage(s, undefined, opts),
    ...buildSessionMessagePreview(s),
    ...composeSendRoutingFields(s, undefined, opts),
  };
}
