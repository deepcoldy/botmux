import type { TurnSpeaker } from './turn-speakers.js';
import { personalSubstituteSessionRoutingAnchor } from './personal-substitute-session-lane.js';
import { botReadOnlySessionRoutingAnchor } from './bot-read-only-admission.js';
import type { TypeAheadDeliveryReceipt } from './session-wait-state.js';
import type { ChildProcess } from 'node:child_process';
import type {
  CodexAppTurnInput,
  CliTurnPayload,
  AcceptedCommandInput,
  ChatContext,
  CotEntry,
  Session,
  DaemonToWorker,
  WorkerToDaemon,
  LarkAttachment,
  LarkMention,
  ModelFallbackState,
  DisplayMode,
  StreamStatus,
  TrustedCaller,
  VcMeetingImTurnOrigin,
} from '../types.js';
import type { CliUsageLimitState } from '../utils/cli-usage-limit.js';
import type { CodexServiceTierSnapshot } from '../services/codex-service-tier.js';
import type { TurnSendKind } from '../services/turn-send-ledger.js';
import type {
  RemoteRunnerOrphanVerdict,
  RemoteRunnerTurnTodos,
} from '../adapters/backend/remote-runner-protocol.js';

/** Frozen card state — cached content for historical streaming cards that can still be toggled. */
export interface FrozenCard {
  messageId: string;      // Lark message_id for PATCHing
  /** Stable visible destination of this card (`plain:oc_*`, `thread:om_*`, or
   *  `quote:om_*`). Chat-scope sessions can move between multiple Lark topics;
   *  cleanup must only withdraw predecessors from the same destination. */
  replyTargetKey?: string;
  content: string;        // frozen text snapshot — kept so "导出文字" still works on historical cards
  title: string;          // turn title at freeze time
  /** Legacy boolean expand/collapse — kept for migrating old persisted cards. */
  expanded?: boolean;
  /** Display mode at freeze time. If absent, derived from `expanded`. */
  displayMode?: DisplayMode;
  /** Latest uploaded image_key for the frozen card (only when displayMode === 'screenshot'). */
  imageKey?: string;
  /** Rendered service-tier badge (`⚡ priority`) captured at freeze time so a
   *  recalled Codex card keeps its per-turn tier instead of being re-decorated
   *  with the session's current tier. Absent = no badge. */
  codexServiceTierBadge?: string;
  /** Whether this historical turn deliberately completed with no reply. The
   *  value belongs to this frozen card, not to the session's latest turn. */
  silentIdle?: boolean;
  /** 冻结时的 idle 卡头标签：'silent' = 判定无需回复；'completed' = transcript
   *  模式下最终回复卡已投递。新写入以此为准，`silentIdle` 仅为读旧盘保留。 */
  idleLabel?: 'silent' | 'completed' | 'failed';
  /** Exact owner-authored delivery outcome captured when this card was frozen. */
  ownerDelivery?: { status: 'delivered' | 'failed'; reason?: string };
}

/** Resolve effective display mode for a frozen card.
 *  Legacy persisted values (e.g. `'text'` from pre-v2.4 cards) map to
 *  `'screenshot'` so old cards still render meaningfully. */
export function frozenDisplayMode(fc: FrozenCard): DisplayMode {
  if (fc.displayMode === 'screenshot' || fc.displayMode === 'hidden') return fc.displayMode;
  return fc.expanded ? 'screenshot' : 'hidden';
}

export interface GroupJoinContext {
  event: 'chat.bot_added';
  larkAppId: string;
  chatId: string;
  turnId: string;
  operatorOpenId?: string;
  gateMatched: boolean;
}

export type TurnTerminalCarrierKind = 'standard_reply_card' | 'non_patchable';

/** Last user-visible output carrier observed for each in-flight turn. The
 *  worker reconstructs explicit-send entries from the durable turn-sends
 *  journal before publishing turn_terminal; daemon-owned fallback output is
 *  recorded directly after Lark accepts it. Retained in a bounded map so a
 *  duplicate terminal can safely retry after an unconfirmed provider error. */
export type TurnTerminalCarrier = {
  messageId: string;
  kind: TurnTerminalCarrierKind;
  /** Explicit send classification. `progress` / `auxiliary` are visible
   *  interim output and must never be promoted to a completed-turn carrier.
   *  Undefined is retained for rolling compatibility with older workers. */
  responseKind?: TurnSendKind;
};

/** Core session state — IM-agnostic.
 *  IM-specific rendering state (ImRenderState) is stored separately
 *  in the ImAdapter implementation (e.g. Map<string, ImRenderState>
 *  inside LarkImAdapter), NOT on this type. */
export interface DaemonSession {
  /** In-memory environment overrides supplied by the authenticated trigger client. */
  triggerEnv?: Record<string, string>;
  session: Session;
  /** Last session-tag sequence whose compact related-topic catalog was offered.
   * In-memory only: a daemon restart may show the catalog once more. */
  lastInjectedRelatedTopicsTagSeq?: number;
  worker: ChildProcess | null;   // fork'd worker process
  /** User-visible final replies that the daemon accepted from a worker but has
   * not finished delivering yet. Graceful remote shutdown keeps the exact
   * worker generation fenced until these promises settle, so a provider final
   * cannot be lost between remote turn completion and daemon exit. In-memory
   * only; entries are registered and removed by the final-output delivery
   * pipeline. */
  finalOutputDeliveriesInFlight?: Set<Promise<void>>;
  /** Same delivery registrations grouped by their exact turn. Terminal-state
   * receipts wait on only their own turn, so a slow sibling cannot reorder the
   * visible answer/receipt pair or block an unrelated completion marker. */
  finalOutputDeliveriesByTurn?: Map<string, Set<Promise<void>>>;
  /** Re-delivered Remote Runner finals whose `final_ack` has not yet been
   * reported back by the worker. Managed only by `remote-final-redelivery-ack.ts`. */
  remoteFinalRedeliveryAcks?: Map<string, { settled: Promise<void>; settle: () => void }>;
  /** Exact persistAckRequestId → daemon delivery outcome. Independent of the
   * provider ack Map so a same-turn replacement cannot misattribute persistence. */
  remoteFinalRedeliveryPersistence?: Map<string, {
    turnId: string;
    settled: Promise<boolean>;
    settle: (ok: boolean) => void;
  }>;
  /** True after the current worker generation has completed init. Kept
   * separate from workerPort because backends without a Web Terminal still
   * emit screen/idle/screenshot updates and support native local attach. */
  workerReady?: boolean;
  /** Current worker generation's auto-title polling control. In-memory only;
   *  config changes trigger (or invalidate) it without restarting the worker.
   *  The exit handler clears it only when it still owns this exact handle. */
  cliAutoTitleControl?: { trigger(): void; dispose(): void };
  /** True while the CURRENT CLI generation's prompt is known idle/ready.
   *  Set by the worker's `prompt_ready` IPC; cleared on spawn / restart /
   *  `claude_exit` / worker retirement, and when a MiniMax compact card request
   *  is accepted for delivery. A false value can therefore also mean a pending
   *  or in-flight compact on a live worker. Deliberately NOT cleared by the
   *  worker's `ready` IPC: `prompt_ready` frequently arrives BEFORE `ready`
   *  (riff / mojo synthesize the first one inside spawnCli, fast TUIs under
   *  Herdr do too), so clearing on `ready` would erase a just-set value.
   *  In-memory only — never persisted; a daemon restart re-derives it from the
   *  respawned worker's `prompt_ready`.
   *  COVERAGE BOUNDARY: only daemon-initiated CLI restarts clear this. A CLI
   *  restart the worker starts on its own (codex-app RPC recovery, stale runner
   *  reload, …) is invisible to the daemon, so during that window `cliReady`
   *  can stay a stale `true`. Consumers MUST tolerate that false positive —
   *  treat it as a hint, never as proof that the prompt is live.
   *  See docs/design/2026-09-11-command-router.md §5 (SessionPhase). */
  cliReady?: boolean;
  /** Monotonic count of `prompt_ready` observations for this session within one
   *  daemon boot. NEVER cleared (a clear of `cliReady` leaves it untouched), so
   *  a waiter can capture it and wait for the NEXT set rather than observing a
   *  stale `cliReady === true`. Needed by the runtime cascade sequencer:
   *  a `raw_input` sent while the CLI is busy is queued into the composer, and
   *  the `prompt_ready` that follows belongs to the PREVIOUS turn — a boolean
   *  cannot tell the two apart.
   *  See docs/design/2026-09-11-command-router.md §5 / §6. */
  cliReadyGeneration?: number;
  /** The raw passthrough (`raw_input`) the worker accepted last. Such a
   *  command leaves no accepted-input record and the screen still shows the
   *  previous idle frame, so the daemon tracks it here until it has settled
   *  (see rawInputSettled): a terminal naming its turn or its bundled
   *  follow-up ends it (a refused or failed write ends with a terminal and no
   *  new prompt); otherwise it needs a `prompt_ready` received after the
   *  worker reported writing it (`turn_execution_started`), because a ready
   *  received between the send and the write can still be the previous
   *  turn's. Also set (`holding`) while a raw input held for the CLI's
   *  prompt is on its way to the worker; that one is cleared by its owner.
   *  Read by liveSessionAtTurnBoundary before the daemon types anything of
   *  its own. In-memory only. */
  /** Launch key (`off` / `on:<model>` / `default`) of the saved Advisor choice
   *  whose one in-place reload was already requested (core/claude-advisor-apply.ts).
   *  A new pick, or the pending one picked again, clears it. In-memory only:
   *  after a daemon restart a still-pending choice gets one reload again. */
  claudeAdvisorReloadRequested?: string;
  rawInputFence?: {
    /** `cliReadyGeneration` when the input was handed to the worker. */
    readyGeneration: number;
    turnId?: string;
    /** The bundled follow-up's turn; a failed write is reported under it. */
    followUpTurnId?: string;
    /** When the input was handed to the worker (start-report grace). */
    sentAtMs?: number;
    /** `cliReadyGeneration` when the worker first reported writing it. */
    startedAtGeneration?: number;
    /** A held start-up input on its way to the worker; its owner clears it. */
    holding?: true;
  };
  /** Daemon→worker queue ownership transfer awaiting a correlated worker
   *  queue report. Until the id matches, cached reports are stale and observe
   *  must remain unknown. In-memory only; never exposed on observe payloads. */
  queueHandoff?: { id: string; worker: ChildProcess };
  /** In-turn controls the live Remote Runner provider negotiated, as reported
   * by that worker's `active_turn_controls`. Bound to the worker object so a
   * respawned worker never inherits the previous generation's answer. */
  activeTurnControls?: { worker: unknown; steer: boolean; interrupt: boolean };
  /** Accepted steered follow-ups waiting to queue their acceptance notice. */
  steeredInputTurnIds?: Set<string>;
  /** Follow-ups the worker handed back while a given turn was active. */
  handedBackSteers?: { activeTurnId: string; turnIds: Set<string> };
  /** runtime 级联定序器（daemon 的 runPassthroughCascade）在飞：同 anchor 后到的普通消息 /
   *  单条透传排进 `cascadeDeferred`，定序器收尾时按到达顺序重入 handleThreadReply；第二条级联
   *  fail closed。`parsed` / `resources` 是首过 preamble（parse、merge_forward 展开、语音转写）
   *  之后的快照，重入用它代替重新 parse。In-memory only. */
  cascadeInFlight?: boolean;
  cascadeDeferred?: Array<{ data: unknown; ctx: unknown; parsed?: unknown; resources?: unknown; botSteerRequested?: boolean }>;
  workerPort: number | null;     // HTTP port for xterm.js
  workerToken: string | null;    // write token for xterm.js
  /** Most recent successful deliberate suspend reason. In-memory only: restored
   * sessions intentionally show the common-possibilities page after a restart. */
  lastSuspendReason?: string;
  /** Independent read-only xterm capability. Optional for hydrated/legacy
   * sessions; live workers publish it with their ready event. */
  workerViewToken?: string | null;
  /** Read-only capability placed in long-lived Lark cards. Unlike
   * workerViewToken it remains stable across worker replacement within the
   * same logical session lifecycle. */
  workerCardViewToken?: string | null;
  /** Latest process identity reported over the trusted worker IPC channel.
   * Used to quiesce legacy unconfined CLIs before device credentials exist. */
  localProcessAttestation?: {
    backendType: import('../adapters/backend/types.js').BackendType;
    credentialIsolated: boolean;
    cliPid?: number;
    cliProcStart?: string;
    /** Actual running executable image (Linux `/proc/<pid>/exe`). Absent when
     * unknown; an unknown identity never authorizes an automatic reclaim. */
    cliExe?: import('../services/cli-install-identity.js').ExecutableIdentity;
    /** Configured install entry the operator/bot selected (the mutable path a
     *  version upgrade rewrites). It is NOT the snapshot the process may exec. */
    cliInstallEntry?: string;
    /** What `cliInstallEntry` resolved to right before this CLI spawn. Compared
     *  against a later resolution of the same configured entry to detect an
     *  upgrade; it need not equal `cliExe` when the launch used a frozen copy. */
    cliInstallAtSpawn?: import('../services/cli-install-identity.js').ExecutableIdentity;
    /** The exact object this generation exec'd (snapshot copy or pinned path). */
    cliLaunchTarget?: string;
    /** Identity of `cliLaunchTarget` right after materialisation, before exec.
     *  A proven launch means `cliExe` is this very object. */
    cliLaunchTargetIdentity?: import('../services/cli-install-identity.js').ExecutableIdentity;
    /** Content combination key of the exec'd object. */
    cliLaunchComboKey?: string;
    /** Private snapshot directory backing `cliLaunchTarget`, when one was used. */
    cliSnapshotDir?: string;
    /** Worker-local CLI spawn counter that produced `cliExe`. */
    cliSpawnGeneration?: number;
    enginePid?: number;
    engineProcStart?: string;
    /** Actual app-server image, distinct from the RPC viewer's `cliExe`. */
    engineExe?: import('../services/cli-install-identity.js').ExecutableIdentity;
    /** Mutable install entry selected for this app-server spawn. */
    engineInstallEntry?: string;
    /** `engineInstallEntry` resolved immediately before app-server start. */
    engineInstallAtSpawn?: import('../services/cli-install-identity.js').ExecutableIdentity;
    workerGeneration?: number;
    /** Last applied private IPC observation; deferred startup frames may replay later. */
    ipcSequence?: number;
    /** This exact worker generation rejects ownerless native wakes before any
     * readiness/hold/direct-submit side effect when its own authority is live. */
    nativeWakeOwnerlessFence?: true;
  };
  /** Per-worker-generation HMAC key for the protected local-service proxy.
   * It exists only in daemon/worker memory and crosses only their private IPC. */
  protectedLoopbackProxyAttestation?: {
    secret: string;
    workerGeneration: number;
  };
  /** Monotonic within one daemon boot. Captured by durable delivery receipts
   *  so a terminal/exit from a replaced worker cannot settle a newer attempt. */
  workerGeneration?: number;
  /** Liveness proof for the exact worker + RPC generation. This proves only
   * that continuation delivery will use the same live thread; it grants no
   * permissions and carries no provider capability assumptions. */
  taskContinuationRpcProof?: {
    workerGeneration: number;
    rpcGeneration: string;
    checkedAt: number;
  };
  larkAppId: string;
  chatId: string;
  /**
   * Daemon-internal routing identity for a validated principal lane or a
   * privilege-separated personal-substitute lane.
   *
   * Principal-lane values are populated only after durable authority checks;
   * personal values follow the authenticated admission's frozen launch policy.
   * It may be a virtual value, so it must never be handed to a Lark send API.
   * `sessionAnchorId()` remains the visible delivery anchor; registry/lock/
   * worker-liveness ownership uses `runtimeSessionAnchorId()` instead.
   */
  runtimeRoutingAnchor?: string;
  chatType: 'group' | 'p2p';    // p2p chats need reply_in_thread to create topics
  /** Routing scope:
   *   'thread' → routing key = session.rootMessageId, replies use reply_in_thread=true
   *   'chat'   → routing key = chatId, replies are plain chat messages
   *  Must be set explicitly at session creation (no implicit default — every
   *  caller decides based on event context). Restored sessions without a
   *  persisted scope fall back to 'thread' in the restore path. */
  scope: 'thread' | 'chat';
  spawnedAt: number;
  cliVersion: string;
  lastMessageAt: number;
  /** Epoch ms of the last HUMAN input routed here (see Session.lastHumanMessageAt). */
  lastHumanMessageAt?: number;
  hasHistory: boolean;   // true after CLI has run at least once for this session
  /**
   * This session already received its ONE "resume fell back to a fresh
   * session" notice.
   *
   * Daemon-side on purpose: `/restart` forks a new worker, so a worker-level
   * latch would re-post the notice on every restart. The worker reports the
   * demotion fact each time (and the daemon logs every report); only the
   * user-visible notice is spent once. In-memory only — a daemon restart is a
   * new conversation surface as far as this once-per-session courtesy goes.
   */
  resumeFreshFallbackNotified?: boolean;
  /** Version-gated launch notices whose visible delivery is owned by the daemon.
   * Suppressed reports stay pending for the next visible input; only a settled
   * visible handoff forms the delivered latch. These fields are in-memory only. */
  cliLaunchNoticePending?: import('../services/cli-launch-notice-delivery.js').CliLaunchNoticeSessionState['cliLaunchNoticePending'];
  cliLaunchNoticeDelivered?: import('../services/cli-launch-notice-delivery.js').CliLaunchNoticeSessionState['cliLaunchNoticeDelivered'];
  cliLaunchNoticeInFlight?: import('../services/cli-launch-notice-delivery.js').CliLaunchNoticeSessionState['cliLaunchNoticeInFlight'];
  cliLaunchNoticeVisibleAttribution?: import('../services/cli-launch-notice-delivery.js').CliLaunchNoticeSessionState['cliLaunchNoticeVisibleAttribution'];
  cliLaunchNoticeLatest?: import('../services/cli-launch-notice-delivery.js').CliLaunchNoticeSessionState['cliLaunchNoticeLatest'];
  workingDir?: string;
  initConfig?: Extract<DaemonToWorker, { type: 'init' }>;   // stored for restart
  /** Native identity whose daemon persistence last failed. The worker may already
   * have advanced even when the store rolled session/init back to the old id. */
  nativeCliSessionIdPersistenceFailed?: string;
  /** Actual turn-terminal capability reported by a correlated, successful
   *  in-place restart. Scoped to that worker generation: a refork invalidates
   *  the report automatically, while an in-place respawn keeps the generation.
   *  Before the first such report the fork-time initConfig is sufficient; while
   *  workerReady is false the current capability is unknown and consumers must
   *  fail closed rather than reuse this attestation. */
  inPlaceRestartTurnTerminal?: { workerGeneration: number; reliableTurnTerminal: boolean };
  /** A live restart has invalidated the previous attestation and no correlated
   *  success has confirmed the replacement yet. Kept after failure/timeout and
   *  across parked prompt_ready recovery; only an untouched receipt may restore
   *  the previous state. A worker exit/refork makes this generation stale. */
  inPlaceRestartTurnTerminalPending?: { workerGeneration: number | undefined; attemptId: string };
  /** 当前会话进程还没报 ready 时，先记下这期间的重启和停止。 */
  startingWorker?: import('./starting-worker-controls.js').StartingWorkerControls;
  /** 会话进程新起的 CLI 还没画出第一个输入框（接回还活着的、接管外面在跑的都不算）。 */
  firstPromptPending?: boolean;
  /** Last confirmed TraeX home of the running CLI generation (memory-only,
   *  never persisted). Updated only on confirmed spawn (`ready`) or correlated
   *  `restart_result: succeeded`, never optimistically on restart IPC send. */
  confirmedTraeHome?: string;
  /** True when this live worker reattached to a pre-existing persistent CLI
   *  without a prior confirmed home or worker attestation, so optimistic
   *  `initConfig` env must not be projected as the surviving CLI's TRAE_HOME. */
  persistentReattachUnconfirmedTraeHome?: boolean;
  /**
   * Unprovable launcher-env keys this worker generation was ever HANDED, kept as
   * a monotonically growing set for the life of the generation.
   *
   * `initConfig.env` is only written at spawn/refork, and a live `/restart`
   * updates the worker's own copy without touching it — so neither the spawn-time
   * snapshot nor the current live bot config can answer "what is the running
   * child actually executing?". Three-phase counter-example: start clean → add
   * `LD_PRELOAD` and `/restart` (child now hooked) → clear the config WITHOUT
   * restarting. Both observable layers read clean while the child stays hooked,
   * and the device-isolation proof wrongly returned safe_remote.
   *
   * Monotonic on purpose: a value is only ever removed by starting a brand-new
   * worker generation (spawn/refork clears it). Clearing it when a *clean*
   * restart is merely SENT would reintroduce the same amnesia, because a restart
   * can fail or be coalesced and leave the dangerous child running.
   *
   * Only key NAMES are stored — never values — since the proof inspects names
   * only and these keys can carry credentials.
   */
  mojoAppliedUnprovableEnvKeys?: string[];
  /**
   * Same ledger, inherited from EVERY previous generation of this session.
   *
   * `forkWorker`'s double-fork guard sends `close` + `kill()` and then continues
   * synchronously to spawn the replacement — it never awaits the old worker's
   * exit. And even that exit would not be enough: the dangerous env acts on the
   * mojo CLI *child*, whose `kill()` is a bare SIGTERM with no escalation and no
   * wait, which a trapping/detached child survives (its descendants too). So no
   * observable exit signal proves the injected process is gone.
   *
   * Therefore monotonic for the life of the DaemonSession: parked on every
   * generation boundary, never released. Being in-memory, it disappears only when
   * the session ends or the daemon restarts. Cost: a session ever handed a
   * dangerous launcher env stays unprovable until it ends — an availability
   * trade, not a credential leak.
   */
  mojoRetiringUnprovableEnvKeys?: string[];
  /** Per-session snapshot of the final-answer feedback policy. New config takes
   * effect on the next new/restarted session, matching sandbox send-cred state. */
  feedbackPolicy?: import('../services/feedback-policy.js').FeedbackPolicy;
  /** Explicit per-trigger model override (trigger API `options.model`, codex
   *  family only). Outranks the bot's configured model at spawn; everything
   *  else resolves the model from the LIVE bot config on every spawn (see
   *  sessionAgentConfig), so a dashboard edit reaches long sessions.
   *
   *  **In-memory only, deliberately.** The public contract is per-trigger /
   *  fresh-spawn ("ignored when folding into an existing worker"), so it must
   *  not outlive this daemon's view of the session: persisting it — which is
   *  what the old `session.model` freeze did — turned a one-shot caller choice
   *  into a permanent override that a later dashboard change could not undo.
   *  Kept (not cleared after the first spawn) so a spawn retry or an in-boot
   *  re-fork of the same session launches identically. */
  spawnModelOverride?: string;
  /** Ownership of a temporary capacity override; survives turn settlement so
   * a later explicit pin can remove only this fallback, not a trigger choice. */
  codexCapacityOverride?: { model: string; previousSpawnModelOverride?: string };
  /** Formerly pinned workers must also clear their effort launch snapshot. */
  modelPinCleared?: boolean;
  /** In-memory only. Set when a respawn patch explicitly cleared the worker's
   *  Antigravity effort because the final model was a `-thinking` id that rejects
   *  --effort. The next patch for a model that supports effort again must
   *  re-assert the durable row value once instead of returning the usual empty
   *  patch (which would retain the cleared worker snapshot). Cleared on that
   *  re-assertion. Antigravity has no terminal effort writeback, so the row is
   *  the canonical value. */
  antigravityEffortClearedForRespawn?: boolean;
  /** True while this session's worker sits in the crash-loop park state: its CLI
   *  is dead, a diagnostic shell is parked, and the NEXT message makes the worker
   *  respawn the CLI itself from its own `lastInitConfig` snapshot — a launch with
   *  no restart IPC to refresh it. While set, message IPCs carry the freshly
   *  resolved launch model so that recovery does not relaunch on a stale one.
   *  Cleared when a worker generation reports ready. In-memory only. */
  crashDiagnosticParked?: boolean;
  /** Safe startup circuit reason; cleared only when a new launch is attempted. */
  cliStartupFailureReason?: string;
  /** Daemon-side bounded auto-retry state for TRANSIENT worker startup
   *  failures (e.g. "spawnSync tmux ETIMEDOUT" during a post-outage restart
   *  storm — see worker-startup-retry.ts). `attempts` counts the current
   *  failing streak; `timer` is the pending blank re-fork. Reset (timer
   *  cleared) when a worker generation reaches `ready`. In-memory only. */
  startupAutoRetry?: { attempts: number; timer?: NodeJS.Timeout };
  /** Dashboard「复现命令」：worker 在 `ready` 时上报的、该 session 本次冷启的近似
   *  可复现 CLI 调用（bin + argv + cwd + 权威注入 env）。**只驻内存、绝不落盘**
   *  ——命令含 provider token / 凭证 env，写进默认 0644 的 sessions-*.json 会让同机
   *  其他用户直接读到（绕过 dashboard cookie + loopback-HMAC）。worker 每次 ready
   *  都会重报，daemon 重启后自愈。仅有写权限的 dashboard 视图经 spawn-command 接口取。 */
  spawnCommand?: string;
  pendingRepo?: boolean;         // waiting for repo selection before spawning CLI
  /** One in-memory owner is preparing the pending repo's first worker. Kept
   *  separate from worktreeCreating because plain select, skip, and /repo can
   *  also await prompt context before the fork. */
  pendingRepoCommitInFlight?: boolean;
  /** A fresh live-route owner has been published but its opening input has not
   * reached the first fork yet. Same-anchor turns must buffer into the opening
   * input instead of reforking worker:null and overtaking it. In-memory only. */
  initialStartPending?: boolean;
  /** Restore quarantine: a durable activation-tail promotion failed transiently
   * during restoreActiveSessions, so the row was registered with its tail
   * un-promoted. The next fork boundary (toReattach blank fork / daemon inbound
   * refork) must retry the promotion BEFORE forking and skip a blank fork if it
   * still fails — never leave a live worker beside an unpromoted tail. Cleared
   * once promotion succeeds. In-memory only. */
  quarantinedActivationTailPromotion?: boolean;
  /** Cancellation tombstone could not be persisted. Promotion must stay blocked
   * until a retry records it; unlike generic promotion quarantine, this is NOT
   * cleared by an offline recovery attempt. In-memory only. */
  activationCancellationPending?: boolean;
  /** Generation token for the handler that atomically reserved a worker:null
   * refork. Later same-anchor handlers may prepare concurrently, but only this
   * owner may cross the fork boundary; followers buffer behind its gate. */
  initialStartClaimToken?: string;
  /** Retry timer for a route release whose durable promotion failed while the
   * route was still held. Ordering between a follower still being built and
   * the opening's release is the session turn queue's job
   * (core/session-turn-queue.ts), not a field here. */
  queuedActivationTailReleaseRetryTimer?: ReturnType<typeof setTimeout>;
  repoCardMessageId?: string;    // message_id of the repo selection card — for withdrawal
  /** Visible repository choices on the current confirmation card, in order.
   * Numeric `/repo N` uses these in confirmation mode. Updated only after
   * the replacement card becomes authoritative; in-memory only. */
  topicStartRepoChoices?: Array<import('../services/project-scanner.js').ProjectInfo>;
  /**
   * Repo-select card message ids already consumed by a successful pending→worker
   * transition (or an explicit mid-session card switch). Stale clicks on these
   * cards must not be treated as a new mid-session switch that kills the just-
   * started worker — Feishu card withdraw is best-effort and may lag or fail.
   * In-memory only; not persisted.
   */
  consumedRepoCardMessageIds?: string[];
  /**
   * The session's working directory was gone when a CLI start was attempted
   * (forkWorker refuses instead of starting it elsewhere), and a recovery card
   * was published for it. `cardMessageId` is unset while that card is still
   * being built. `rebuild` is where the deleted worktree came from, when git
   * still knows. In-memory only: after a restart the next refused start
   * publishes a fresh card.
   */
  workingDirRecovery?: {
    path: string;
    cardMessageId?: string;
    rebuild?: { repo: string; branch: string };
  };
  worktreeCreating?: boolean;    // a worktree-open is in flight — dedups repeated card clicks / `/repo wt`
  /** In-memory cancellation state for a pending pre-worker opening request
   *  stopped during `worktreeCreating` / `pendingRepoCommitInFlight`. */
  pendingOpeningStop?: import('./pending-opening-stop.js').PendingOpeningStopState;
  /** Per-stop pre-admission receipts preserved across clearing `pendingOpeningStop`
   *  when the commit settles or takeover clears pendingRepo before blocked stop
   *  handlers acquire admission. */
  pendingOpeningStopReceipt?: import('./pending-opening-stop.js').PendingOpeningStopReceipt[];
  pendingPrompt?: string;        // original user message to send after repo is selected
  /** First admission time of the pending opening/coalesced follow-up batch.
   *  In-memory only; restored legacy buffers without a stamp report null oldest. */
  pendingPromptEnqueuedAt?: number;
  /** Exact structured scheduled input (content + trustedCaller/linkRefs) built
   *  for a fresh scheduled fire. A refused durable admission keeps it here so
   *  the same run/turn retry re-sends the ORIGINAL payload instead of only its
   *  text. In-memory only; a restart rebuilds it from the frozen task identity. */
  scheduledStagedInput?: import('../types.js').CliTurnPayload;
  /** Exact Lark message id whose user input is waiting for the first worker
   *  spawn. This is intentionally in-memory and must come from the accepted
   *  inbound event: restoring a session must never recover per-turn authority
   *  from an older persisted quote target. */
  pendingTurnId?: string;
  /** Pinned-working-dir initial opening cancelled before its fork helper could
   *  start a worker (e.g. the opening message was recalled). Consumed by the
   *  fork helper so the cancelled turn never reaches the CLI. In-memory only. */
  cancelledInitialOpeningTurnId?: string;
  /** Clean Codex App text/context retained alongside pendingPrompt while repo
   * selection delays the first turn. The legacy enriched prompt remains the
   * compatibility source for every other CLI. */
  pendingCodexAppText?: string;
  pendingAcceptedInput?: AcceptedCommandInput;
  /** Trusted, Botmux-authored instructions held out of the visible Codex App
   * user message while the first turn waits for repo selection/worktree setup. */
  pendingCodexAppApplicationContext?: string;
  pendingCodexAppMessageContext?: string;
  /** 入群自动开工首轮使用的群元数据；repo 选择或 auto-worktree 延迟启动时保留。 */
  pendingChatContext?: ChatContext;
  /** Host-authored provenance for a real Lark bot-added lifecycle turn. Unlike
   *  chat metadata this is trusted routing context and cannot be reconstructed
   *  from group text. In-memory only; cleared with the opening buffers. */
  pendingGroupJoinContext?: GroupJoinContext;
  groupJoinStatusCard?: {
    turnId: string;
    /** Durable intent identity, used to fence retries and receipt cleanup. */
    uuid?: string;
    /** First observed terminal outcome; retained even if its SQLite write fails. */
    outcome?: 'completed' | 'incomplete';
    delivery?: Promise<string | undefined>;
    /** The terminal PATCH is currently in flight; a failure releases this. */
    settlement?: Promise<void>;
    retryTimer?: ReturnType<typeof setTimeout>;
    retryAttempts?: number;
    /** Set only after a confirmed terminal write, or to veto pre-publication. */
    settled?: true;
  };
  /** Exact host-signed caller paired with pendingGroupJoinContext while repo or
   *  worktree setup delays the first fork. Never persisted or reconstructed. */
  pendingTrustedCaller?: TrustedCaller;
  /** One-shot CLI slash command to send literally after the worker reports
   *  prompt_ready. Used when a new topic starts with an adapter-default
   *  passthrough command such as `/goal`: the CLI must see raw `/...`, not a
   *  botmux-wrapped `<user_message>`. In-memory only to avoid replaying after
   *  daemon restart. */
  pendingRawInput?: string;
  /** Admission time of the daemon-owned raw input, retained until prompt_ready. */
  pendingRawInputEnqueuedAt?: number;
  /** Exact accepted turn for pendingRawInput. Kept until prompt_ready delivers
   *  the literal command. Raw cold-start workers deliberately spawn without
   *  human turn authority; the worker rotates this turn immediately before
   *  the command is written to the CLI. */
  pendingRawTurnId?: string;
  /** The pending literal command belongs to a durable-primary ingress attempt.
   *  Used only to retain same-turn IPC acceptance evidence after the one-shot
   *  buffer dequeues; never projected as native/provider submission proof. */
  pendingRawDurablePrimary?: true;
  /** The fork owning this exact pending raw turn reached terminal `accepted`.
   *  A same-turn durable retry may cold-resume an orphaned buffer only when this
   *  is set; a deferred or still-preparing fork retains ownership and must not
   *  be raced by a second fork. In-memory only, like the raw buffer itself. */
  pendingRawInputForkAccepted?: true;
  /** A durable raw command dequeued by prompt_ready but not yet accepted by
   *  worker IPC. Published before the first preparation await so a same-turn
   *  Inbox retry waits instead of falling through to live delivery. This is
   *  in-flight identity only, never accepted/native/provider commit evidence. */
  durableRawInputPreparation?: {
    turnId: string;
    workerGeneration: number;
    durablePrimary: true;
  };
  /** Bounded in-memory turn → worker-generation history for durable raw IPC
   *  accepts. Unlike pendingRawInput, this survives prompt_ready dequeue so an
   *  Inbox retry cannot type the same command into the same live worker twice. */
  durableRawInputDispatches?: Map<string, number>;
  /** Wrapped prompt for messages buffered while a pendingRawInput session
   *  waited for repo selection (pendingFollowUps / attachments). Built at the
   *  fork site (where prompt-building context lives) and delivered right
   *  after the raw input on prompt_ready, so the buffered messages queue as
   *  the next turn instead of being dropped. In-memory only, like
   *  pendingRawInput. */
  pendingFollowUpInput?: {
    compactRole?: CliTurnPayload['compactRole'];
    displayText?: string;
    userPrompt: string;
    cliInput: string;
    /** Earliest admission time of the opening/follow-up batch folded here. */
    enqueuedAt?: number;
    turnId?: string;
    codexAppInput?: CodexAppTurnInput;
    localImages?: string[];
    /** The clean-input feature gate was evaluated when this follow-up was
     * staged; prompt_ready must not re-read a later config value. */
    codexAppInputGateFrozen?: true;
  };
  pendingAttachments?: LarkAttachment[];
  pendingAttachmentRefusals?: import('./session-manager.js').ResourceDownloadRefusal[];
  pendingInlineMention?: true;          // Opening post directly addressed this bot in its inline at nodes.
  pendingMentions?: LarkMention[];    // @mentions from initial message, used when building prompt after repo selection
  pendingSubstituteTrigger?: import('../types.js').SubstituteTrigger;
  /** Sender (open_id + type + resolved name/email) of the initial message — stashed
   *  so the deferred spawn after repo-selection still injects a <sender> tag
   *  matching the original caller, not the user who clicked the card. */
  pendingSender?: import('../im/lark/identity-cache.js').ResolvedSender;
  /** Frozen plain-human steer authorization for a NEW-TOPIC opening (R5-B1-1).
   * Set by the auto-create admission; buildReservedInitialInput COPIES it onto
   * the opening CliTurnPayload. Only `true`; forkReservedInitialSession (shared by
   * bot-added / scheduler / system bootstrap) never infers it. */
  pendingCodexAppSteerable?: true;
  pendingCodexAppReceiveSteer?: true;
  pendingCodexAppSubstituteKey?: string;
  /** LinkRef mode frozen when a pending-repository opening was admitted. */
  pendingLinkRefMode?: import('../services/link-ref-types.js').LinkRefMode;
  pendingFollowUps?: string[];         // buffered follow-up messages (enriched) sent while waiting for repo selection
  /** Exact turn for a same-caller pendingRawInput follow-up batch. Cleared on
   *  mixed callers so the combined prompt fails closed instead of borrowing. */
  pendingFollowUpTurnId?: string;
  pendingFollowUpTurnIds?: string[];   // matching inbound ids; last id attributes a folded buffered batch
  pendingStructuredOpeningTurnId?: string;
  pendingCodexAppFollowUps?: string[]; // matching raw user texts for clean Codex App materialization
  pendingCodexAppFollowUpContexts?: string[]; // matching metadata-only context; never duplicates the raw follow-up text
  /** Arrival-time clean-input decisions matching pendingCodexAppFollowUps.
   * Used only when a literal raw cold start must fold followers onto the same
   * text→Enter IPC boundary. */
  pendingCodexAppFollowUpGateAccepted?: boolean[];
  /** Daemon-selected, app-scoped session owner. Frozen for the worker lifetime;
   *  not the current-turn sender. Absent for ownerless/foreign-bot sessions. */
  ownerOpenId?: string;          // receives owner-only links and controls write-enabled access
  streamCardId?: string;         // message_id of the streaming card in group (PATCHed with live output)
  replyEffortTarget?: {
    messageId: string;
    nonce: string;
    workerGeneration?: number;
    nativeId?: string;
    /** First-attempt delivery order; retries inherit it via the message object. */
    sequence?: number;
  };
  streamCardNonce?: string;       // unique nonce for the current streaming card — embedded in button values to distinguish old vs current card
  /** Whether the streaming card's terminal-key grid is expanded. Daemon-owned
   *  and carried through every card PATCH so streaming refreshes keep it open. */
  keysPanelOpen?: boolean;
  /** Visible Lark destination of the live streaming card. Unlike
   * currentReplyTarget this remains bound to the card after a newer turn is
   * accepted, so parking cannot attribute the predecessor to the new topic. */
  streamCardReplyTargetKey?: string;
  streamCardPending?: boolean;    // true while the newest turn still needs its own streaming card
  /** Incremented for every worker status observation, including same-value
   *  edges. A screen update can land while the Feishu starting-card POST is
   *  in flight; the revision lets the POST completion distinguish that from
   *  the pre-turn cached idle state and immediately reconcile the new card. */
  streamCardStatusRevision?: number;
  /** Monotonic in-memory generation for accepted user turns. Card POST
   * completions use it to avoid clearing a newer turn's pending state. */
  streamCardTurnGeneration?: number;
  /** Exact newest turn awaiting its own streaming card. In-memory only. */
  streamCardPendingTurnId?: string;
  /** Stable bot/chat card-off configuration captured by advancePendingStreamingCardTurn
   *  for this same pending turn. Prevents a later config toggle from reviving a
   *  cardless past turn; an actual card POST sentinel still closes the gate. */
  streamCardPendingConfigSuppressed?: boolean;
  /** In-memory proof of the last streaming card this daemon itself published
   * (successful POST behind the publication fence, or a verified PATCH of the
   * persisted current card). Recorded only by worker-pool publication paths —
   * never derived from a card callback or a frozen-card self-heal, because an
   * old card that self-healed carries the current nonce/session_id too. Used
   * solely to prove that a clicked message may be re-bound as the current card
   * after the runtime card id was lost. */
  lastPublishedStreamingCardIdentity?: {
    messageId: string;
    nonce: string;
    sessionId: string;
    larkAppId: string;
    anchorId: string;
    runtimeKey: string;
    turnGeneration: number;
  };
  pendingLocalCliButtonRefresh?: boolean; // true when cli_session_id arrived while the streaming card POST was in flight
  pendingRiffUrlCardRefresh?: boolean; // true when riff_access_url arrived while the streaming card POST was in flight
  /** Remote Runner startup stage while preparing a turn before busy ack. */
  remoteStartupStage?: {
    stage: string;
    turnId?: string;
    dispatchAttempt?: number;
    workerGeneration?: number;
    since: number;
    previous?: { stage: string; ms: number };
  };
  /** Remote Runner busy acknowledgement timestamp for elapsed timer on live card. */
  remoteWorkingSince?: { turnId?: string; dispatchAttempt?: number; workerGeneration?: number; since: number };
  /** Remote Runner slow/retrying model notice for the active turn. */
  remoteTurnNotice?: { turnId?: string; notice: 'model_slow' | 'model_retrying' };
  /** Remote Runner latest tool call activity category and receive timestamp. */
  remoteTurnActivity?: { turnId?: string; kind: string; at: number };
  /** Remote Runner latest plan/TODO snapshot for live card display. */
  remoteTurnTodos?: { turnId?: string; todos: RemoteRunnerTurnTodos; updatedAt: number };
  remoteTurnTodosPatchedAt?: number;
  remoteTurnTodosPendingPatch?: boolean;
  /** Follow-up queued behind an active remote turn (not steered). */
  remoteFollowUpQueued?: { turnId: string };
  /** Last elapsed/stage card patch timestamp for throttling. */
  remoteElapsedPatchedAt?: number;
  localActivityPatchedAt?: number;
  /** Set on sessions restored after a daemon restart: suppresses the automatic
   *  card post/patch from the recovery re-fork so a restart stays silent in the
   *  group (the owner gets a private DM summary instead). Cleared on the first
   *  real non-silent CLI input (rememberLastCliInput) or deduplicated human
   *  terminal submission — the next turn posts a card normally. Silent
   *  scheduled cold-resumes preserve the fence.
   *  In-memory only. See core/restart-report.ts. */
  suppressRecoveryCard?: boolean;
  /** Until when a durable primary message is waiting on this Session; idle
   * retirement leaves it alone meanwhile. In-memory only. */
  durableIngressWaitingUntil?: number;
  /** Maximum deadline of live external-authorization continuations. Restored
   * from durable waits; automatic reclaim and hidden-run settlement must not
   * discard the session before this deadline. In-memory only. */
  authorizationContinuationUntil?: number;
  /** Maximum per-actor ingress hold deadline for this session. Kept separate
   * from Runner waits so either path can clear its own contribution safely. */
  authorizationIngressContinuationUntil?: number;
  authorizationIngressHolds?: Map<string, number>;
  /** The continuation turn and the original admitted turn whose reply target,
   * caller, and scheduled/document context it inherits. In-memory only. */
  authorizationContinuation?: { turnId: string; admittedTurnId: string };
  /** Reply-card bookkeeping for turns waiting on external authorization. */
  authorizationWaitTurns?: Set<string>;
  authorizationWaitSettled?: Map<string, 'authorized' | 'completed'>;
  authorizationWaitCards?: Map<string, string>;
  /** Set by an `orphan-reconcile` provider that proved this Session is not an
   * orphan. In-memory only: lets the durable orphan control settle. */
  remoteOrphanVerdict?: RemoteRunnerOrphanVerdict;
  /** Recovered turn id reported by a newly attached Remote Runner worker. */
  recoveredTurnId?: string;
  /** Turn-exact ids for silent scheduled fires. Every worker→Lark output path
   *  checks its own turn id against this bounded in-memory registry, so a
   *  queued normal user turn cannot un-hush the schedule (or inherit its hush).
   *  Entries outlive turn_terminal briefly to cover trailing worker events and
   *  are pruned by age/size when new silent turns are armed. */
  silentScheduledTurns?: Map<string, number>;
  /** The hidden schedule run's turn whose prompt the worker reported the CLI
   *  never recorded; its settlement reports the run instead of closing it
   *  quietly. In-memory: a restart closes unmaterialized hidden runs anyway. */
  deferredScheduleUndeliveredTurnId?: string;
  /** The turn a task-position hidden run was re-fired to before it materialized,
   *  until a worker frame carries that id. Until then an unattributed frame may
   *  be the previous turn's tail and must not settle the new turn. In-memory,
   *  like deferredScheduleUndeliveredTurnId. */
  deferredScheduleUnconfirmedTurnId?: string;
  /** Turn-exact ids for loud external triggers whose connector opted into
   *  suppressFinalOutput. Only the daemon-rendered final_output reply is dropped
   *  (the streaming card / start notice still show); keyed on the trigger turn
   *  id so a normal user turn on the same session is unaffected. Bounded +
   *  age-pruned like silentScheduledTurns. */
  suppressedTriggerFinalTurns?: Map<string, number>;
  /** Session-scoped override: when true, the streaming card is posted/patched
   *  even if the bot has `disableStreamingCard` set. Flipped on by the `/card`
   *  command so a user can manually summon a live card in an otherwise-quiet
   *  session. In-memory only (resets on daemon restart). */
  streamingCardForced?: boolean;
  /** One-shot override for the native CoT (thinking process) message: when
   *  true, the bubble renders for the current/next turn even if the chat is
   *  in `noCotChats` or the bot-level `cotEnabled` switch is off. Flipped on
   *  by `/cot show`; auto-cleared when that turn settles (turn_terminal), so
   *  it is a single peek, not a toggle. In-memory only. */
  cotForced?: boolean;
  /** Latest `thinking_update` of the RUNNING turn, cached regardless of the
   *  CoT switches so `/cot show` can summon the bubble mid-turn with all
   *  thinking accumulated so far (the worker only emits on NEW entries — a
   *  bare force flag could otherwise miss a turn whose thinking already
   *  ended). Cleared on turn_terminal: a bubble created after its turn
   *  settled would never receive RUN_FINISHED and spin forever. */
  lastThinkingUpdate?: { entries: CotEntry[]; turnId: string; dispatchAttempt?: number; cotSegment?: number; cotWorkerGeneration?: number; workerGeneration?: number; heading?: string; liveActivity?: import('../services/task-progress-activity.js').LiveActivitySnapshot };
  /** Ephemeral native gateway projection; never promotes an old worker/turn snapshot. */
  lastNativeGatewayGoal?: { goal: import('../services/native-goal-state.js').NativeGoalState | null; turnId: string; dispatchAttempt?: number; workerGeneration: number };
  /** Bounded per-turn admission times for reply timing and Codex task progress. */
  turnReceivedAtMs?: Map<string, number>;
  /** Dispatch observations only. Prompt builders never consult outstanding turns. */
  compactRoleObservations?: Map<string, NonNullable<CliTurnPayload['compactRole']>>;
  /** Native write observations, scoped to the worker generation and exact attempt. */
  replyExecutionStarts?: Map<string, {
    startedAtMs: number; workerGeneration: number;
    /** Earliest start seen for this exact turn. A replayed start moves the clock above,
     *  but steps finished before it still belong to the turn. */
    firstStartedAtMs?: number;
    /** Execution retired (terminal, superseded, or screen-idle on non-terminal CLI);
     *  retain timing for reply rendering, suppress reminders. */
    completed?: boolean;
    /** True only when retired by an authoritative terminal/supersede edge (not
     *  heuristic screen-idle), permanently preventing same-attempt revival. */
    completedByTerminal?: boolean;
    stage?: 'model_output' | 'tool_started' | 'tool_returned';
    lastProgressAtMs?: number;
    /** Display only, scoped to the live worker and exact attempt. */
    toolActivity?: import('../services/task-progress-activity.js').ToolActivity;
    toolActivityDetail?: string;
    /** Worker call id of the current running tool; lets the card reject a
     *  rich snapshot that lags behind the structured category update. */
    toolActivityId?: string;
    /** Bounded recent structured actions for the live progress fallback. */
    recentTools?: import('../services/task-progress-activity.js').ToolProgressFact[];
    commentary?: { chatId: string; anchor: string; notes: string[] };
    /** Ephemeral Dashboard publication throttle, scoped to this exact turn. */
    lastDashboardPublishedAtMs?: number;
  }>;
  /** Bounded terminal facts keyed by worker generation, turn and exact attempt.
   * Values are receipt epoch milliseconds, also fencing older legacy starts
   * when a compatibility terminal omitted its attempt before any start arrived. */
  replyExecutionTerminals?: Map<string, number>;
  /** Exact terminal-like supersessions keyed by worker generation and turn for
   *  attempt-less starts only. Kept separate from legacy null terminal facts so
   *  numeric retries of the same logical turn remain reconfirmable. */
  replyExecutionAttemptlessSupersessions?: Map<string, number>;
  /** Two-phase turn reactions (auto-on for card-off sessions, i.e. streaming
   *  card disabled). The bot reacts 冲! on each user message the moment it's accepted for the session
   *  (bound to the message, NOT a worker status edge — so type-ahead / busy-
   *  batched messages each get their own reaction). Every pending ✋ here is
   *  flipped to ✅ when the turn returns to idle. In-memory only (a daemon
   *  restart mid-turn just leaves a stale ✋ — purely cosmetic). */
  pendingAckReactions?: Array<{
    messageId: string;
    reactionId?: string;
    /** Creation may still be in flight when a deferred opening finishes. */
    pendingReactionId?: Promise<string | undefined>;
    owns?: () => boolean;
    turnId?: string;
    /** Frozen private-Bot owner reaction policy snapshot so settlement/cleanup
     *  never falls back to Bot identity even if replyTargets evicts the turn. */
    nativePolicy?: { openId: string; unionId?: string; emojiType: string; doneEmojiType: string | null };
  }>;
  /** In-memory proof of confirmed owner-final delivery for native personal-substitute
   *  turns (non-failed, non-cancelled, non-empty). Used to prevent screen-only
   *  idle edges from adding a DONE reaction without a delivered reply. */
  deliveredNativeOwnerTurns?: Set<string>;
  /** Originating turns that yielded with `outputDisposition: 'scheduled_wait'`
   *  and no explicit final yet, mapped to their `dispatchAttempt`. Consumed once
   *  when the anchored `scheduled-*` wakeup (or an explicit final) delivers so
   *  TurnResult and outcome-based reactions close cleanly and never double-fire. */
  scheduledWaitTurns?: Map<string, number | undefined>;
  /** Card body display mode. Default 'hidden'. When user clicks 显示输出, defaults to 'screenshot'. */
  displayMode?: DisplayMode;
  /** Latest uploaded screenshot image_key for the streaming card. */
  currentImageKey?: string;
  /** In-memory provenance of `currentImageKey` (the worker turn/attempt that
   * captured it). Trusted only while `imageKey === currentImageKey`; a cache
   * restored from disk has no provenance and is treated as legacy. */
  currentImageSource?: { imageKey: string; turnId?: string; dispatchAttempt?: number };
  /** Read-only preview shown while the card's own turn is waiting for the
   * previous turn to finish. It is deliberately separate from currentImageKey:
   * never persisted, never treated as this card turn's frame, and cleared as
   * soon as the target turn activates or the worker generation changes. */
  waitingTurnPreview?: { imageKey: string; turnId?: string; dispatchAttempt?: number };
  /** The worker's actual screenshot capture identity, from capture_identity
   * events emitted at real CLI write points (never from input ACKs). Scoped to
   * one worker generation: once a generation announced it, that generation's
   * frames must carry a matching revision + full tuple. `lastSource` is the
   * last non-empty tuple — clearing to (undefined, undefined) does not clear
   * the terminal's pixels, so suppression of that source still applies.
   * In-memory only. */
  captureIdentity?: {
    workerGeneration: number;
    revision: number;
    turnId?: string;
    dispatchAttempt?: number;
    /** Mirror of `retainedCaptureSource` at commit time (see below). */
    lastSource?: { turnId?: string; dispatchAttempt?: number };
  };
  /** Last NON-EMPTY capture tuple ever written to this session's terminal —
   * evidence of whose pixels may still be on screen. Deliberately NOT scoped
   * to a worker generation: a worker restart/reattach keeps the persistent
   * terminal's pixels, and an initial empty identity from the replacement
   * does not prove the screen was cleared. Replaced only by a new non-empty
   * write. Grants no execution or frame-sending authority; it only restricts
   * what may be displayed. In-memory only. */
  retainedCaptureSource?: { turnId?: string; dispatchAttempt?: number };
  /** Display target of the current streaming card, bound to its exact
   * messageId and publication sequence. `waiting-exact-turn` accepts only
   * frames positively matching `turnId`; it flips to `follow-live` (CAS on
   * messageId + publication) once that turn's capture identity is observed.
   * Revision ordering alone never proves target ownership. In-memory only. */
  streamCardDisplayTarget?: {
    messageId: string;
    publication: number;
    mode: 'waiting-exact-turn' | 'follow-live';
    turnId?: string;
  };
  /** Highest dispatch attempt the daemon has observed for one turn (from
   * managed_turn_origin publications and accepted frames). Monotonic per
   * turn and deliberately NOT cleared with managedTurnOrigin at a worker
   * generation change: it grants no authority, it only lets the screenshot
   * fence reject a frame from an older attempt of the same turn. In-memory. */
  turnDispatchAttemptHighWater?: { turnId: string; dispatchAttempt: number };
  /** Exact authenticated hosted interaction for each live turn. Opaque refs only;
   * proof/grant material stays in HostedTurnProvenanceStore. In-memory only. */
  hostedTurnSourceRefs?: Map<string, string>;
  lastScreenContent?: string;    // last screen_update content — used to freeze card at idle
  lastScreenStatus?: StreamStatus;  // last screen_update status
  /** 最近一次忙碌 screen_update 绑定的实际执行回合及其 worker 代际（内存态）。
   *  用于判断当前活跃执行是否纯属静默定时巡检，并在 worker 替换/退闲后自动失效。 */
  lastScreenTurnId?: string;
  lastScreenTurnGeneration?: number;
  /** 最近一次发布到 dashboardEventBus 的 activeTurnSilentSchedule 值，用于避免漏发或重复发 SSE patch。 */
  lastPublishedActiveTurnSilentSchedule?: boolean;
  /** 会话内回合准入与人工介入的单调序号，用于区分“巡检前的旧真人 currentTurnId”与“巡检期间的新插话/终端直连输入”。 */
  turnOrderSeq?: number;
  lastNonSilentTurnSeq?: number;
  silentScheduledTurnMeta?: Map<string, { seq: number; currentTurnIdAtArm?: string }>;
  latestSilentScheduledTurn?: { turnId: string; seq: number };
  /** `backgroundTasks` of the last working/idle screen_update: the main turn
   *  ended while this many background tasks kept running. Card label (see
   *  streamCardLabel) and a suspend guard (idle-worker-sweeper: the tasks die
   *  with the CLI). In-memory only. */
  backgroundTaskCount?: number;
  /** Live Antigravity one-shot `schedule(DurationSeconds)` timer count reported
   *  by `antigravity_oneshot_timers_sync`. Strictly display-only for the idle
   *  streaming card header (see streamCardLabel); never blocks execution
   *  capacity, idle suspend, or close-busy checks. In-memory only. */
  activeOneShotTimerCount?: number;
  /** In-memory latch set while a one-shot timer count is live and the card may
   *  show the timer-wait header. Survives settleBackgroundStateOnCliLoss
   *  clearing the count during a clean claude_exit, so the worker-exit /
   *  retirement generation that follows can still repaint the card. Cleared
   *  on a zero-count sync or after the teardown repaint is scheduled. */
  oneShotTimerLossPaintPending?: boolean;
  /** 主回合已结束且无新托管回合或终端直连/自唤醒续跑，仅剩后台任务维持忙碌态（内存态，随 SSE 补丁同步）。 */
  backgroundOnly?: boolean;
  /** In-memory timestamp (ms) of the latest meaningful execution activity
   *  (screen content/status change, tool/input/reply/terminal event). Used by
   *  the level-triggered capacity reconciler without adding SQLite writes. */
  lastExecutionActivityAt?: number;
  /** Short digest/length signature of the last observed screen content to tell
   *  real viewport progress apart from unchanged heartbeat frames. */
  lastScreenContentSignature?: string;
  /** A completed turn whose CoT message is left open while background tasks
   *  run; closing it renders 「任务已完成」. See finalizeOrHoldCotMessage. */
  cotHeldForBackground?: { turnId: string; dispatchAttempt?: number };
  /** Working→idle deferred the ✋→✅ reaction swap because background tasks
   *  were still running at that edge. The exact ack batch and its worker
   *  turn/attempt/generation are captured together: old-turn frames cannot
   *  evict or widen the snapshot, and a replacement generation cannot settle
   *  it. Cleared on a proven newer working turn, CLI loss, or snapshot drain. */
  turnReactionsDeferredForBackground?: {
    ackMessageIds: string[];
    turnId?: string;
    dispatchAttempt?: number;
    workerGeneration: number;
  };
  /** Last raw screen frame's cotHoldForBackground, used to avoid releasing a
   * background-reaction deferral at new-turn admission while a Monitor hold is
   * still being reported. Transient presentation state. */
  lastScreenCotHoldForBackground?: boolean;
  /** answerRequired turns need two independent settlement facts. A map avoids
   * a newer terminal evicting an older turn whose durable reply is still due. */
  requiredReplyCotHolds?: Map<string, {
    turnId: string;
    dispatchAttempt?: number;
    finishStatus: 'completed' | 'failed';
    replyPending: boolean;
    backgroundPending: boolean;
  }>;
  /** Per-turn in-memory continuations for required-reply-missing notices. */
  pendingRequiredReplyMissingReceipts?: Map<string, {
    turnId: string;
    dispatchAttempt?: number;
    publish: () => void;
  }>;
  /** Last screen_update's away-summary state (waiting or blurred). Automatic
   *  compact must not restore focus and cancel Claude's one-shot recap.
   *  In-memory; absent from older workers means unknown/false. */
  awaySummaryPending?: boolean;
  /** Threshold auto-compact was refused only because the one-shot recap was
   *  active. Cleared by observeAutoCompact once pending is false, allowing the
   *  normal debounce to re-arm instead of leaving a spent cooldown. In-memory. */
  autoCompactAwaySummaryDeferred?: boolean;
  /** Wall-clock of the most recent `turn_terminal` observed for this session,
   *  and the turn it named. The terminal edge is the daemon's authority that a
   *  turn is over, so these drive the post-terminal display settle (see
   *  schedulePostTerminalStatusSettle) and the periodic stale-card self-heal.
   *  In-memory only. */
  lastTurnTerminalAt?: number;
  lastTurnTerminalTurnId?: string;
  lastTurnTerminalDispatchAttempt?: number;
  /** Wall-clock of the first genuine LIVE-work signal observed after the last
   *  completed terminal, when that work has no managed turn of its own (Web
   *  Terminal / sandbox direct-submit). Managed turns and retry attempts are
   *  recognized via currentTurnId / the dispatch high-water instead. This epoch
   *  keeps the post-terminal settle and self-heal from re-idling a card that a
   *  direct-submit episode legitimately put back to work. Reset on every
   *  turn_terminal so a fresh post-terminal window starts clean. In-memory only. */
  postTerminalLiveWorkAt?: number;
  lastTurnTerminalStatus?: Extract<import('../types.js').WorkerToDaemon, { type: 'turn_terminal' }>['status'];
  /** Execution-host provenance for the last completed terminal turn when that
   *  turn was absorbed mid-flight into a running host (e.g. visible user turn
   *  absorbed into a silent scheduled host). In-memory only; prevents residual
   *  host frames from being misclassified as new post-terminal live work. */
  lastTurnTerminalExecutionHost?: {
    turnId: string;
    hostTurnId: string;
    hostDispatchAttempt?: number;
    hwTransition?: number;
  };
  /** Whether the latest `lastScreenStatus` update came from a card-suppressed
   *  frame (managed/silent/substitute/disabled). Prevents suppressed frames
   *  from forging visible busy card provenance on an untracked/restored card. */
  lastScreenStatusFromSuppressedFrame?: boolean;
  /**
   * Timestamp (ms) since which the session has CONTINUOUSLY been `idle`
   * (stamped on the non-idle → idle edge, cleared on any other status). Drives
   * the per-bot `idleSuspendMinutes` TTL. In-memory only, never persisted: a
   * session restored after a daemon restart has no stamp and is not TTL-suspended
   * until its next real idle edge.
   */
  idleSinceAt?: number;
  /** Prompt-cache keep-alive bookkeeping for the current idle stretch
   *  (core/prompt-cache-keepalive.ts). In-memory only; cleared by any real
   *  turn or busy edge that is not a keep-alive. */
  promptCacheKeepalive?: import('../services/prompt-cache-policy.js').PromptCacheKeepaliveState;
  /** Idle auto-compact topic notice waiting for the next sweep tick: posted
   *  only once the compact's own busy→idle edge (or the worker's refusal) is
   *  seen, so the topic never claims a compact that did not run
   *  (core/idle-auto-compact.ts). In-memory only. */
  idleAutoCompactPendingNotice?: import('./idle-auto-compact.js').IdleAutoCompactPendingNotice;
  /** TurnId of the idle auto-compact this process itself dispatched. In-memory
   *  ONLY (never persisted): a marker inherited from a restarted daemon folded
   *  as handled must not be announced as a successful compact, because this
   *  process never saw it run. Cleared on the finishing edge / terminal. */
  idleAutoCompactDispatchedTurnId?: string;
  /** Start of the current warm idle stretch for idle auto-compact: the idle
   *  edge that followed the last botmux turn (core/idle-auto-compact.ts).
   *  Undefined = no stretch is known to follow a model request (cold). Tracked
   *  while the feature is off too. In-memory; mirrored to the row while on. */
  idleAutoCompactWarmSince?: number;
  /** A botmux turn started and its idle edge has not been seen yet
   *  (core/idle-auto-compact.ts). In-memory; mirrored to the row while on. */
  idleAutoCompactArm?: import('./idle-auto-compact.js').IdleAutoCompactArm;
  /** Native Claude session that owns the two transcript clocks below. A
   *  changed identity resets both before their monotonic merge. In-memory only. */
  modelRequestSessionId?: string;
  /** Start (epoch ms) of the main conversation's latest served model request,
   *  as the worker read it from the Claude transcript (`lastModelRequestAt` on
   *  screen_update). The idle auto-compact's cache window counts from this real
   *  request start. Never moves back within one native session. In-memory only. */
  lastModelRequestAt?: number;
  /** Completion (epoch ms) of the latest served response, leaving out idle
   *  upkeep — botmux's keep-alive, a plugin's prompt (`lastActivityRequestAt`
   *  on screen_update; wire name kept for compatibility). The idle auto-compact
   *  counts idle time from this response completion, not its request start.
   *  Never moves back within one native session. In-memory only. */
  lastActivityRequestAt?: number;
  /** Non-keep-alive busy observed before this idle compact settles. This
   *  in-memory witness survives session-store's durable-row rollback on a
   *  failed save; the persisted inFlight flag is the restart-safe counterpart. */
  idleAutoCompactBusyBeforeSettledTurnId?: string;
  /** Completed terminal observed for this idle compact. Kept after settlement
   *  so a durable-row rollback cannot split warm/notice state from the row or
   *  allow a later duplicate compact. In-memory only; reconciled before sweep. */
  idleAutoCompactCompletedTurnId?: string;
  /** Direct Web-terminal submit armed a user turn while this compact was
   *  unsettled. In-memory witness paired with inFlight.directInputArmed: unlike
   *  the nested flag it survives session-store's durable-row rollback. Kept
   *  after settlement for the same rollback reconciliation as completedTurnId. */
  idleAutoCompactDirectInputTurnId?: string;
  /** A locally answered CLI turn whose own busy repaint must not cancel an
   *  idle-compact retry. In-memory only; cleared by its terminal or idle edge. */
  idleAutoCompactLocalTurn?: { turnId: string; since: number };
  /** turnIds whose triggering Lark message explicitly @-mentioned this bot.
   *  Only positives are stored (absent === not mentioned), so the bounded FIFO
   *  (see recordTurnExplicitMention) is spent entirely on turns that can still
   *  owe a receipt — a long queue of un-@'d turns cannot evict a live one.
   *  Read at turn_terminal to decide whether a deliberately-silent turn owes an
   *  auto receipt. In-memory only: a daemon restart mid-turn skips the receipt. */
  turnExplicitMentions?: Set<string>;
  /** Turns a person addressed to this bot directly: an @, or a DM with it.
   *  An un-@'d topic message does not count: several bots in that topic may
   *  all receive it. Written next to turnExplicitMentions, so
   *  only model turns of inbound IM messages are in it; a stop drops it. Read
   *  by silentTurnRecheck (core/silent-turn-recheck.ts). In-memory only. */
  directlyAddressedTurns?: Set<string>;
  /** The session's latest silent-turn recheck (silentTurnRecheck). Until its turn
   *  is submitted, `cancel` drops it; once `abandoned`, its identity preparation
   *  must not publish. In-memory only. */
  silentRecheck?: { turnId: string; abandoned: () => boolean; cancel: () => void };
  /** Set when the LAST completed turn ended as deliberate silence (worker
   *  terminal outputDisposition 'nothing_to_send'). Drives the idle-card label
   *  「已处理 · 判定无需回复」 instead of 「等待输入」 so users can tell "chose
   *  silence" from "stuck". Cleared by every new-turn entry point
   *  (beginNewTurn and both worker-exited re-fork branches). In-memory only. */
  silentIdleTurnId?: string;
  /** transcript 模式（replyDelivery=transcript）下最终回复卡已投递成功的轮次：
   *  idle 时卡头显示「已完成」而非「等待输入」。清理点与 `silentIdleTurnId`
   *  完全一致（每个新轮次入口）。内存态，不落盘。 */
  completedIdleTurnId?: string;
  /** Exact personal-owner delivery outcome for the current owner-DM live card.
   * Set only after the owner-authored final send settles, never from CLI idle. */
  personalOwnerDmDelivery?: {
    turnId: string;
    status: 'delivered' | 'failed';
    reason?: string;
    ownerOpenId: string;
    cardId?: string;
    cardNonce?: string;
  };
  failedIdleTurnId?: string;
  /** Last user-visible output carrier observed for each in-flight turn. The
   *  worker reconstructs explicit-send entries from the durable turn-sends
   *  journal before publishing turn_terminal; daemon-owned fallback output is
   *  recorded directly after Lark accepts it. Retained in a bounded map so a
   *  duplicate terminal can safely retry after an unconfirmed provider error. */
  turnTerminalCarriers?: Map<string, TurnTerminalCarrier>;
  /** turnId of the most recently STARTED turn (beginNewTurn and both
   *  worker-exited re-fork branches). Lineage anchor for `silentIdleTurnId`: a
   *  turn_terminal that lands after a NEWER turn already opened — the normal
   *  type-ahead ordering, since the follow-up is admitted while the previous
   *  turn is still running — belongs to the PREVIOUS turn and must not relabel
   *  the live card. Left undefined for sessions driven only by HTTP/async
   *  triggers, where an unknown-lineage turn stays trusted. In-memory only. */
  currentTurnId?: string;
  /** In-memory dedup witness for consecutive rapid group-topic `@mention`
   *  context hints. Tracks the turn that most recently emitted (or continued a
   *  busy burst after) a topic-context hint so back-to-back `@mention`s before
   *  the bot settles do not repeat the hint. Re-arms automatically once the
   *  turn completes/idles or the worker exits. Never persisted. */
  topicContextHintPending?: { turnId: string; at: number };
  /** Display only. The opening @ may be a reply inside an existing thread.
   * Unlike pendingTurnId this survives dequeue, without changing reply routing. */
  openingDisplayTurnId?: string;
  /** Exact user-typed terminal turn reported by this worker generation. Unlike
   *  currentTurnId, local-* turns advance this identity; permission cards use
   *  it to prevent a previous terminal turn's approval reaching the next one. */
  activeTerminalLocalTurn?: { turnId: string; workerGeneration: number };
  /** Successful listener terminal evidence; idle alone never authorizes closing. */
  messageListenerCompletedTurnId?: string;
  /** A raw command has no replay payload. Its listener receipt supersedes only
   * the business input that was current when the worker accepted the command. */
  messageListenerPassthrough?: { turnId: string; previousInputTurnId?: string; workerGeneration?: number };
  /** Actual input-committed turn for the managed reply card's Stop control. */
  replyCardRunningTurnId?: string;
  codexAppInterruptTarget?: Extract<WorkerToDaemon, { type: 'codex_app_interrupt_target' }>['target'];
  /**
   * Authenticated human principal that owns the currently executing interactive
   * turn. Set only after a worker accepts the turn and cleared by its exact
   * terminal. A different human's message cannot mutate this task directly;
   * it is staged as a suggestion for this owner to approve after completion.
   * In-memory only.
   */
  activeInteractiveTurn?: {
    turnId: string;
    caller: import('../types.js').TrustedCaller;
    /** Business prompt before daemon-owned quote/application wrappers. Kept
     * only in memory so an approved XPI suggestion can replay the owner's
     * actual request instead of duplicating transport context. */
    userPrompt?: string;
    /** Stable authenticated task/session owner, when distinct from the caller
     * that happened to start the current CLI turn. */
    controller?: import('../types.js').TrustedCaller;
  };
  /** Exact caller exposed only while daemon-owned turn identity preparation is
   * running. In-memory only. */
  preparingInteractiveTurn?: {
    turnId: string;
    caller: import('../types.js').TrustedCaller;
    /** Canonical bot-owner proof completed for this exact preparation. */
    identityRebound?: true;
    userPrompt?: string;
  };
  /** Exact scheduled turns accepted by this worker generation. */
  scheduledRunTurnIds?: Set<string>;
  /** Daemon-authenticated scheduled creator identities waiting for the worker
   * to publish the matching managed-turn capability. Keyed by the exact
   * daemon-minted schedule turn id and never persisted. The worker can name a
   * turn id but cannot add or change the identity behind it. */
  scheduledTurnCallers?: Map<string, TrustedCaller>;
  /** Exact-turn controller identity exposed only to tool credential publication
   * and `botmux actor current` for a bounded schedule child. Unlike
   * scheduledTurnCallers, this does not authorize workflow or schedule
   * mutations and is never persisted. */
  scheduledToolActors?: Map<string, { openId: string; unionId: string }>;
  /** 原生 scheduled turn 的已核验控制人，仅用于 Actor/操作权限证明，不用于个人凭据。 */
  scheduledControlActors?: Map<string, { openId: string; unionId: string }>;
  /** Exact principal-lane turn/generation that still owns the worker until a
   * matching terminal or proven worker exit. Unlike activeInteractiveTurn,
   * the worker's earlier managed-origin revoke must not clear this FIFO fence,
   * and a delayed callback from a retired generation must not release it. */
  principalLaneRunningTurn?: {
    turnId: string;
    workerGeneration: number;
  };
  /** Runtime-only wake-up for a durable principal-lane FIFO head whose worker
   * fork was rejected before IPC. The turn id fences a stale timer from
   * dispatching a successor after the queue head changes. */
  principalLaneDispatchRetry?: {
    turnId: string;
    attempt: number;
    timer?: ReturnType<typeof setTimeout>;
  };
  /** Host-owned classification/approval driver currently attached to disk state. */
  crossPrincipalInterruptionDriving?: boolean;
  /** Runtime wake-up for the bounded wait until the current owner turn ends. */
  crossPrincipalWaitTimer?: NodeJS.Timeout;
  /** Transitional runtime queue retained until the durable classifier replaces
   * every old call site. Never persisted; do not add new producers. */
  pendingCrossPrincipalSuggestions?: Array<{
    turnId: string;
    ownerTurnId: string;
    owner: TrustedCaller;
    text: string;
    userPrompt: string;
    cliInput: CliTurnPayload;
    proposer: TrustedCaller;
    proposerName?: string;
    replyRootId?: string;
    inThread?: boolean;
    approved?: boolean;
  }>;
  crossPrincipalSuggestionConfirming?: boolean;
  /** replyDelivery=transcript 下本轮是否 solo 会话（只有 owner 与本 bot：私聊，或
   *  仅 owner + 本 bot 的普通群）。solo 时逐轮信封去壳：裸文本、无 <sender/>。
   *  daemon 在构建 CLI 输入前按轮重算（resolveSoloSessionForTurn）；send 模式恒为
   *  false 且不发额外 API。内存态，不持久化——重启后首轮重算即可。 */
  soloSession?: boolean;
  /** Backward-compatible dedupe for old sessions that lack a frozen per-turn
   *  Lark reply context and therefore still use the legacy explicit-@ silent
   *  receipt. New ordinary Lark turns use terminalReceiptTurnIds instead. */
  silentReceiptTurnIds?: Set<string>;
  /** Dedupe guard for the independent terminal-state strip. Claimed before
   *  waiting for the answer delivery and retained when a newer turn supersedes
   *  it; released only after all bounded send attempts fail. */
  terminalReceiptTurnIds?: Set<string>;
  /** Current native Pi transcript published by the attached worker. In-memory
   *  and generation-scoped: null is an explicit detach/rotation gap and must
   *  not fall back to the original adopt identity. */
  piTranscriptRuntime?: {
    path: string | null;
    writableTreeRoot?: string;
    workerGeneration: number;
  };
  /** Latest model reported by the live executor. In-memory and rehydrated from
   *  the CLI transcript after worker restart; unlike Session.model it follows
   *  in-session `/model` switches. */
  activeModel?: string;
  /** Only the matching restart observer may use this live snapshot as a switch receipt. */
  codexAppRestartRuntime?: { attemptId: string; model: string; reasoningEffort?: string };
  /** True when `activeModel` was only re-seeded from pre-spawn transcript/DB
   *  history (not a live post-spawn turn), so statusline validation prefers the
   *  new launch model over the historical seed. */
  activeModelFromSeed?: boolean;
  /** Floor timestamp (ms) for accepting on-disk statusline quota snapshots:
   *  advanced when launch model or CLI launch generation changes so a
   *  pre-switch snapshot cannot bleed into the new launch. */
  statuslineNotBeforeMs?: number;
  /** Expected per-spawn statusline generation token (`BOTMUX_STATUSLINE_GEN`)
   *  for the current CLI process; rejects late writes from a dying prior CLI. */
  statuslineLaunchGen?: string;
  /** True after a launch-model / CLI restart invalidation until the new
   *  generation publishes a fresh live `activeModel`, so statusline model
   *  checks compare against the new launch model instead of a pre-restart `activeModel`. */
  statuslineActiveModelStale?: boolean;
  /** Worker generation + CLI spawn generation of the latest NON-seeded live
   *  model proof. A late attestation for the same spawn must not re-raise the
   *  stale fence after that proof already cleared it (attestation/proof
   *  reordering on delayed native-relay / zellij PID discovery). */
  modelLiveProofWorkerGeneration?: number;
  modelLiveProofSpawnGeneration?: number;
  /** Native Claude session id of the latest non-seeded live model proof. A
   *  proof for one native episode must not exempt a late attestation after a
   *  /clear or /resume moved the session to another id. */
  modelLiveProofClaudeSessionId?: string;
  /** State captured before a speculative launch generation is assigned. A real
   * fresh-spawn attestation discards it; a folded restart or warm reattach
   * restores the last attested generation and time/model fences instead of
   * clearing them. */
  statuslineLaunchFenceRollback?: {
    launchGen?: string;
    notBeforeMs?: number;
    activeModelStale?: boolean;
    activeModelFromSeed?: boolean;
  };
  /** Latest reasoning effort reported by the live executor. */
  activeReasoningEffort?: string;
  /** Antigravity non-seeded runtime observations, including same-value edges.
   * Used to fence an in-place restart's older active-effort snapshot. */
  activeRuntimeObservationRevision?: number;
  /** Whether the current Antigravity effort came from a historical seed.
   * A same-value live event clears this marker even when nothing else changes. */
  activeReasoningEffortFromSeed?: boolean;
  /** Latest runtime permission/execution mode reported by the live executor (e.g. Qoder ACP `currentModeId`). */
  activeRuntimeMode?: string;
  /** Latest live usage observation pushed by Qoder ACP `usage_update` notifications. */
  qoderLiveUsage?: import('../services/qoder-live-notifications.js').QoderLiveUsageState;
  /** Latest live native ACP slash-command list pushed by Qoder ACP `available_commands_update`. */
  qoderAvailableCommands?: import('../services/qoder-live-notifications.js').QoderAvailableCommandSummary[];
  /** Native current selection, separate from the last executed turn_context. */
  nativeReasoningObservation?: import('../services/native-reasoning-observation.js').NativeReasoningObservation & { workerGeneration: number };
  /** Accepted thread settings can differ from the currently executing step. */
  codexAppEffortConfirmed?: { effort: string; workerGeneration?: number; nativeId?: string; model?: string };
  /** A confirmed native-menu preference awaiting its first new turn. */
  codexCliEffortConfirmed?: { effort: string; workerGeneration?: number };
  /** Undefined means no observation; null means native/default context. */
  activeModelBackendVariant?: 'standard' | 'max' | null;
  /** Claude model fallback still in effect, reported by the worker from the
   *  session transcript. Mirrored to Session.modelFallback so a card rebuilt
   *  without a live worker keeps the notice. Unlike the other runtime facts it
   *  is NOT owned by a worker generation and survives every respawn: it is
   *  bound to a Claude session id instead, and only positive evidence moves it
   *  — a reply served by a different model, a newer switch record, a message
   *  from another Claude session, or a role switch away from claude-code. */
  modelFallback?: ModelFallbackState;
  /** Runtime change arrived while a streaming-card POST was in flight. */
  pendingActiveRuntimeCardRefresh?: boolean;
  /** Latest live usage observation pushed by AtomCode ACP `usage_update` notifications. */
  atomcodeLiveUsage?: import('../services/atomcode-live-notifications.js').AtomcodeLiveUsageState;
  /** Queued suspend: the request arrived while the session was producing
   *  (working/analyzing), where killing the worker would drop that turn's reply.
   *  Record the reason instead and cash it in once screen_update settles into
   *  idle/limited (see worker-pool.ts runPendingSuspendIfSettled). In-memory
   *  only: lost on daemon restart, and the next `suspend all` cycle re-queues
   *  it — the cost is one cycle of delay, not a missed session. */
  pendingSuspendReason?: string;
  /** Worker generation that owned the queued suspend above. A claim is only
   *  ever about the generation that was producing when the request arrived, so
   *  it must not outlive it: once that worker is suspended (by ANY path) or
   *  exits, the goal state is reached and the claim is consumed. Without this,
   *  a claim whose fulfilment checkpoint never ran (worker crashed, or `/cd` /
   *  read-isolation switch suspended first) survives into the NEXT generation
   *  and suspends it on its first idle. See clearPendingSuspendClaim. */
  pendingSuspendGeneration?: number;
  /** Exact running CLI an install-change reclaim was requested for. The claim
   *  is re-validated immediately before the suspend: an in-worker CLI restart
   *  (same worker generation, new spawn), a reverted install entry, or an
   *  unprovable identity must not consume it against the replacement.
   *  In-memory only, like the queued suspend it belongs to. */
  pendingSuspendInstallClaim?: {
    entry: string;
    running: import('../services/cli-install-identity.js').ExecutableIdentity;
    installAtSpawn: import('../services/cli-install-identity.js').ExecutableIdentity;
    /** Frozen object actually exec'd when it differs from the source install. */
    launchTargetIdentity?: import('../services/cli-install-identity.js').ExecutableIdentity;
    /** Legacy snapshot attestation: source release identity frozen at claim time. */
    sourceReleaseDir?: string;
    sourceSignature?: string;
    /** Reattached managed snapshot whose selected content must be re-proven. */
    snapshotContentKey?: string;
    workerGeneration: number;
    cliSpawnGeneration?: number;
    cliPid?: number;
    cliProcStart?: string;
  };
  /** Turns a live worker has ACCEPTED but not yet finished, keyed by
   *  `turnId + dispatchAttempt`. `turn_input_committed` only proves the worker
   *  queue took ownership — the native PTY flush is asynchronous and the turn
   *  has not run yet. Keeping this responsibility until the EXACT execution
   *  reaches a terminal/rejection stops an install-change reclaim from
   *  destroying accepted work while the screen still shows a cached idle.
   *  Cleared when the worker generation ends. */
  acceptedInputTurns?: Map<string, {
    workerGeneration: number;
    turnId: string;
    dispatchAttempt?: number;
    phase: 'queue-commit' | 'native-submit';
    at: number;
    /** First-acceptance order in the session-local usage-limit recovery ledger.
     *  Optional only for legacy/test-restored entries; absent never proves recovery. */
    order?: number;
  }>;
  /** Executions that already reached a terminal/rejection in this generation,
   *  keyed the same way. The worker deliberately re-ACKs a committed duplicate
   *  (`worker.ts` re-sends `turn_input_committed` without re-queueing), so a
   *  late duplicate ACK is a transport retry, not new work: it must not revive
   *  an obligation that will never terminal again. Bounded LRU of settled
   *  dedupe facts only — never an unresolved obligation. */
  settledInputTurns?: Map<string, number>;
  /** Key (in acceptedInputTurns) of the input this generation accepted last.
   *  The idle reclaim hold waits on that turn only: an earlier one that never
   *  reported a terminal is over once a later input was accepted. */
  latestAcceptedInputKey?: string;
  /** Conservative overflow latch. When more unresolved obligations exist than
   *  the ledger tracks, an automatic reclaim stays blocked for the rest of the
   *  generation instead of silently dropping an unresolved obligation. */
  acceptedInputOverflow?: boolean;
  /** Executor-observed Codex settings for this worker/rollout generation. */
  codexServiceTier?: CodexServiceTierSnapshot;
  /** Tier change arrived while a card POST was in-flight. */
  pendingCodexTierCardRefresh?: boolean;
  /** The currently referenced card has been frozen/parked for handoff. Tier
   * updates belong to the successor card and must not rewrite this snapshot. */
  parkedStreamCardNonce?: string;
  /** Riff AIO Sandbox web terminal link. When set, buildTerminalUrl returns
   *  this URL directly (bypassing the local terminal proxy) so the dashboard
   *  "Web终端" button opens the riff sandbox. In-memory only — re-sent by the
   *  worker on each task. */
  riffAccessUrl?: string;
  /** Remote explicit-close transaction: while present, no new input may be
   * admitted until cancellation commits or admission restoration is ACKed. */
  remoteCloseState?: {
    phase: 'preparing' | 'prepared' | 'abort_restored' | 'uncertain';
    requestId: string;
    taskId?: string;
    /** LOCAL subtree residual carried by a `prepared` proof, so a retry after a
     *  failed durable commit republishes the SAME residual close instead of
     *  degrading it to a plain `closed` (see Session.mojoCloseJournal). */
    localResidual?: 'local_subtree_unprovable_on_platform' | 'local_subtree_boundary_unproven';
  };
  /** Graceful-shutdown transaction for the exact remote worker generation. */
  remoteShutdownState?: {
    phase: 'preparing' | 'prepared';
    requestId: string;
    taskId?: string | null;
  };
  usageLimit?: CliUsageLimitState;
  antigravityQuotaHistory?: readonly CliUsageLimitState[];
  /** Mirrored single-source Antigravity recovery cursor from worker. */
  antigravityQuotaCursor?: import('../services/antigravity-quota-state.js').AntigravityQuotaRecoveryCursor;
  /** Logical turn / direct-input scope that produced `ds.usageLimit` (in-memory only). */
  usageLimitTurnScope?: string;
  /** Daemon clock when the current `usageLimit` episode was first recorded
   *  (or restored). Diagnostic only: wall-clock ties are not ordering evidence. */
  usageLimitRecordedAtMs?: number;
  /** Last allocated session-local recovery event order. In-memory only; a
   *  restored limit takes the next order so later inputs sort after it. */
  usageLimitEventOrder?: number;
  /** Order assigned when the current limit episode was recorded/restored. */
  usageLimitRecordedOrder?: number;
  /** Immutable origin of the current Antigravity native episode. Ordinary
   *  `usageLimitTurnScope` may follow re-reports; this scope may not. */
  usageLimitNativeOriginScope?: string;
  /** Direct submissions observed from this worker generation, keyed by an
   *  opaque worker-issued ID. Entries double as replay tombstones until LRU
   *  eviction, so a duplicate submit cannot become new recovery evidence. */
  directInputSubmissions?: Map<string, { order: number; at: number }>;
  /** Daemon clock of the latest direct (pane / Web Terminal) submission.
   *  Diagnostic only; never compare this session-wide timestamp to a local turn. */
  lastDirectSubmitSeenAtMs?: number;
  /** `usageLimitStateKey` of the limit a completed turn just cleared. An
   *  identical report before the next turn is accepted is a replay from a
   *  worker that predates the worker-side fix (in-memory only). */
  usageLimitClearedReplayKey?: string;
  /** Monotonic counter incremented on each direct Web Terminal `submitted=true` input. */
  directInputEpoch?: number;
  /** Latest timestamp of a direct Web Terminal submission (cancels pending recovery/replay). */
  lastDirectTerminalInputAt?: number;
  /** Structured usage / rate limit a native gateway may show for one exact turn (rememberCoreOnlyLimit). */
  nativeGatewayLimit?: {
    turnId: string;
    workerGeneration: number;
    dispatchAttempt?: number;
    key: string;
    kind: 'usage' | 'rate';
    retryAtMs: number;
  };
  /** A failed persistence must be retried even if the next frame is identical. */
  usageLimitPersistPending?: boolean;
  usageLimitRetryTimer?: NodeJS.Timeout;
  /** Latch for the proactive rate/usage-limit owner notification: the
   *  usageLimitStateKey of the limit episode we already posted about. Exactly
   *  one owner notification per episode; reset to undefined by
   *  clearUsageLimitState (limit self-heal / turn end) so the next episode can
   *  notify again. In-memory only. */
  rateLimitNotifiedKey?: string;
  /** Independent latch for Antigravity pool-exhausted / turn-budget-exhausted
   *  alerts so generic->native confirmation still surfaces pool exhaustion ETA
   *  once without duplicating the generic `@owner` ping. In-memory only. */
  antigravityExhaustedNotifiedKey?: string;
  /** Unique claim for the current handoff attempt. Guards an asynchronous
   * target lookup from posting after this episode cleared and a same-key later
   * episode started. Cross-session duplicate events use a daemon-wide TTL. */
  quotaFallbackAttemptToken?: string;
  /** A same-bot quota fallback chain switch is in flight. In-memory only. */
  quotaFallbackChainSwitching?: boolean;
  /** Per-attempt handle for the in-flight same-bot quota fallback chain switch,
   *  used to cancel before the commit point without releasing the in-flight
   *  ownership latch early. In-memory only. */
  quotaFallbackChainSwitch?: {
    sourceTurnId: string;
    worker: ChildProcess;
    cancelled: boolean;
    committed: boolean;
  };
  /** Inbound `/stop` message id that pre-cancelled an in-flight quota fallback
   *  switch before admission, consumed when `handleCommand('/stop')` replies. */
  quotaFallbackChainSwitchCancelledMessageId?: string;
  /** Latest swallowed limit episode's guarded fallback, settled if the switch declines. */
  quotaFallbackChainSwitchFallThrough?: () => void;
  /** Same-CLI retries spent on one logical turn's transient rate limits before
   * the chain switches. Source turn and worker prevent stale timers from owning
   * a manual recovery or a replacement generation. In-memory only. */
  quotaFallbackChainRetries?: {
    logicalTurnId: string;
    sourceTurnId: string;
    worker: ChildProcess;
    attempts: number;
    timer?: NodeJS.Timeout;
    /** Timer fire does not end ownership; the recovery Promise may still be in flight. */
    inFlight?: boolean;
    /** Latest duplicate edge's guarded fallback while this attempt is waiting or in flight. */
    fallThrough?: () => void;
  };
  /** Host-managed Antigravity account alias active when this session's CLI spawned. */
  antigravityAccountId?: string;
  /** In-flight and per-turn state for Antigravity quota-limit auto-rotation. */
  antigravityRotation?: import('./antigravity-rotation.js').AntigravitySessionRotationState;
  /** Daemon-managed backoff + single-session restart + fresh-turn replay for Antigravity Eligibility Check failures. */
  antigravityEligibilityRecovery?: import('../services/antigravity-eligibility-recovery.js').AntigravityEligibilityDaemonRecovery<{
    readonly sourceTurnId?: string;
    readonly cliInput: string;
    readonly userPrompt: string;
    readonly isFollowUp?: true;
    readonly silent?: true;
    readonly attachments?: NonNullable<import('../types.js').FailedTurnRecord['attachments']>;
    readonly localImages?: readonly string[];
    readonly caller?: import('../types.js').TrustedCaller;
  }>;
  /** In-flight and per-turn confirmation state for Codex model-capacity downgrade. */
  codexCapacityFallback?: import('./codex-capacity-fallback.js').CodexCapacityFallbackState;
  /** Shared bounded interval for live-card usage and waiting-time PATCHes.
   *  Eligibility is independent; simultaneous needs share the same timer. */
  usageRefreshTimer?: NodeJS.Timeout;
  lastUserPrompt?: string;
  lastCliInput?: string;
  /** Whether lastCliInput was built as a slim follow-up and therefore needs
   *  its declarations restored at a cold fork. */
  lastCliInputIsFollowUp?: true;
  /** Exact dispatch turn that owns lastCliInput; absent inputs cannot be replayed automatically. */
  lastCliInputTurnId?: string;
  /** 仅本 daemon 进程内的 Super-Agent 交接去重；重启只采信 Worker 的持久 commit 收据。 */
  superAgentAcceptedTurnIds?: Set<string>;
  /** Inputs sent with a failed-turn rewind directive, until the worker says
   *  whether it cut the failed turn (`failed_turn_rewind`). Keyed by the
   *  input's turn id; bounded, in-memory (a dead worker never reports). */
  pendingFailedTurnRewinds?: Map<string, {
    failedTurnId: string;
    mode: 'merge' | 'resend' | 'edit';
    content: string;
    /** Envelope that will remain sidecar-injected in the final rewritten input;
     * absent when the directive restored it inline. */
    hookEnvelope?: string;
    failedUserPrompt: string;
    /** The worker process that was asked; another one never answers. */
    worker: DaemonSession['worker'];
  }>;
  lastCodexAppInput?: CodexAppTurnInput;
  lastHookEnvelope?: string;
  replyThreadAliases?: { [rootMessageId: string]: { createdAt: string; lastUsedAt: string } };
  currentReplyTarget?: { rootMessageId: string; turnId: string; updatedAt: string; quoteOnly?: boolean; substitute?: boolean };
  /** Lark turns that a still-running Claude background task was launched
   *  from, as last reported by THIS worker generation
   *  (`background_task_pins_sync`). Their replyTargets records are exempt from
   *  eviction like a live CronCreate task's (see replyTargetPinnedTurnIds), so
   *  the task's wake answer still finds its topic after many newer turns.
   *  In-memory only and cleared when the worker exits: the anchors live in
   *  the worker's memory, so a new worker never forwards an older one's wake. */
  backgroundTaskPinnedTurnIds?: readonly string[];
  /** One-shot runtime flag set by the daemon when creating a substitute
   *  (分身) session. The worker-pool consumes and clears it once the worker
   *  reports ready, triggering a one-time substitute control card post so the
   *  new session is immediately controllable. In-memory only (resets on daemon
   *  restart). See core/worker-pool.ts and the substitute session creation path. */
  pendingSubstituteControlCard?: boolean;
  currentTurnTitle?: string;      // title for the current turn's streaming card
  cardPatchInFlight?: boolean;    // true while a card PATCH is in-flight
  /** Exact message id targeted by the in-flight PATCH (pendingCardId is cleared
   * before the HTTP request completes, so it cannot identify this). Cleared in
   * the same finally that clears cardPatchInFlight. In-memory only. */
  cardPatchInFlightMessageId?: string;
  pendingCardJson?: string;       // queued card JSON — flushed when in-flight PATCH completes (latest wins)
  pendingCardId?: string;         // card message_id captured at schedule time — prevents stale reads when streamCardId changes between schedule and flush
  pendingCardUserInitiated?: boolean; // latest queued PATCH came from an explicit card action; failures are surfaced at warn level
  lastStreamingCardPatchWarnAt?: number; // in-memory warning throttle for repeated user-visible PATCH failures
  frozenCards?: Map<string, FrozenCard>;  // nonce → FrozenCard (historical cards' cached state for toggle)
  /** Wait Mode / HTTP Sync integration: pending Promise handlers for synchronous
   *  webhook triggers waiting for a response in this session. Key is turnId. */
  pendingWaitPromises?: Map<string, {
    resolve: (text: string) => void;
    reject?: (err: Error) => void;
    createdAt?: number;
    /** Mark a duty turn active when its worker starts. Only synchronous callers
     *  with a deadline also start a response timer. */
    start?: () => void;
    started?: boolean;
    /** The synchronous caller timed out, but the exact duty turn is still live;
     *  resolve/reject now persist its late outcome instead of answering HTTP. */
    expired?: boolean;
  }>;
  /** Bounded HTTP terminal tombstones: late outputs cannot fall through to IM. */
  settledHttpTerminalTurns?: Set<string>;
  /** Codex recovery (runtime only): failure codes the current logical turn's
   *  recovery owns, fixed from the switches on at its admission. A failure
   *  reaches the daemon as two IPCs in either order; a switch flipped between
   *  them must not make one IPC see the failure as owned and the other not
   *  (no card, or two). Switch changes apply to ownership from the next turn;
   *  turning one off still stops continuing the current failure. */
  codexRecoveryOwnedCodes?: Set<string>;
  /** Async webhook trigger state keyed by triggerId. `sessionId` polling reads
   *  `latestAsyncTriggerId`; callers that need exact-match semantics can also
   *  pass the triggerId returned by the initial async activation response. */
  asyncTriggerResults?: Map<string, {
    status: 'pending' | 'completed' | 'failed' | 'interrupted';
    createdAt: number;
    completedAt?: number;
    failedAt?: number;
    content?: string;
    errorCode?: 'trigger_failed';
    terminalErrorCode?: string;
    /** Fresh virtual HTTP admission has deferred, and no worker owns the input yet. */
    awaitingWorkerAdmission?: true;
    /** The native gateway that dispatched this turn shows its asks
     *  (options.nativeGatewayShowsAsks). In memory only. */
    nativeGatewayShowsAsks?: true;
    /** A pre-spawn host-memory rejection awaiting its durable terminal write. */
    hostMemoryRejectedAt?: number;
    /** A deferred worker launch failure (marginal re-entry throw or refusal)
     *  awaiting its durable `dispatch_unknown` terminal write. */
    deferredLaunchFailedAt?: number;
    /** In memory only (never in the durable async store): the provider's raw
     *  error text and the screen tail the worker's failed terminal carried,
     *  masked and clipped (services/turn-failure-diagnostics). */
    terminalErrorDetail?: string;
    terminalScreenTail?: string;
    interruptedAt?: number;
    usage?: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreateTokens: number };
  }>;
  latestAsyncTriggerId?: string;
  /** Boot-local proof of the one fresh turn owned by a gateway schedule.
   * Kept through admission rejection until the disposable session closes. */
  nativeScheduleRegistration?: { idempotencyKey: string; triggerId: string };
  /** Set on a fresh async virtual turn dispatched under an at-most-once
   *  idempotency lease (options.idempotencyKey). Lets the worker-exit handler
   *  converge an INCOMPLETE idempotent async turn to a durable
   *  `dispatch_unknown` terminal: a worker that dies with no final_output leaves
   *  ds.worker=null but keeps the session in activeSessions + the async record
   *  `pending`, which would otherwise poll `running` forever and let a same-key
   *  retry reuse the dead session until the next daemon reconcile (codex #776
   *  round-6 finding #1). Keyed by triggerId so MULTIPLE concurrent keyed turns
   *  on ONE shared session each get their own convergence stamp — a single slot
   *  let a later turn's stamp clobber an earlier turn's, stranding the earlier
   *  turn `pending` forever on worker exit (codex #818 P1-1). Each entry is
   *  removed once its OWN turn completes (final_output / nothing-to-send) or is
   *  converged on worker exit; a fresh-session turn is just the 1-entry case. */
  idempotentAsyncTurns?: Map<string, {
    ownerLarkAppId: string;
    key: string;
    /** Store domain of the lease key (fresh async-virtual vs follow-up turn) so
     *  convergence looks the lease up under the correct unforgeable namespace. */
    kind: 'fresh' | 'turn';
    /** The worker generation this turn was dispatched on. The exit handler only
     *  converges when the DYING generation is this one (a later generation that
     *  completed and moved on must not be retro-failed). */
    workerGeneration: number;
    /** Set when a post-barrier fault occurred (a throw between the
     *  reserved→attempting barrier and a proven dispatch) AND the durable
     *  terminalize write itself then failed — so the lease is `attempting`, no
     *  durable async result exists, and NOTHING actually dispatched. For a LIVE
     *  shared-session turn the worker never exits, so worker-exit convergence
     *  never fires; the ONLY recovery is a same-key retry (or poll) re-attempting
     *  the strict terminalize. Marks this entry as "terminal write owed" so the
     *  retry pre-check reruns recordFailedStrict instead of `reuse`-ing forever
     *  (codex #818 P1-8). Absent = a normally-dispatched turn (converge on exit). */
    postBarrierFault?: true;
  }>;
  /** Stable turn ids whose automatic transcript fallback is capture/discard.
   *  turn_terminal clears the entry; bounded in trigger-session for crash
   *  paths that never produce a terminal. */
  suppressedFinalOutputTurns?: Map<string, number>;
  /** Bounded per-turn cache of native CLI session identifiers observed via
   *  `native_input_consumed`. Unlike the current global session, this preserves
   *  the transcript that owns each exact turn/attempt across native rotation. */
  turnNativeSessionIds?: Map<string, string>;
  /** Bounded per-turn cache of opaque native CLI turn identifiers observed via
   *  `native_input_consumed` (keyed by `turnId` or `turnId\0dispatchAttempt`). */
  turnNativeTurnIds?: Map<string, string>;
  /** Worker-issued live turn registry used to authorize daemon-mediated exits
   * (ask/relay) that cannot trust a long-lived CLI's spawn-time env. */
  managedTurnOrigin?: {
    capability: string;
    /** Session-lifetime runtime-policy lookup authority. */
    policyCapability?: string;
    /** Unguessable Seatbelt pane/profile authority channel. */
    originChannelId?: string;
    turnId?: string;
    identityTurnId?: string;
    dispatchAttempt?: number;
    trustedCaller?: TrustedCaller | null;
    /** Humans whose messages are in the running turn, in order of their latest
     * message (the last one spoke last). Worker-reported, never CLI-supplied. */
    speakers?: TurnSpeaker[];
    /** Worker cannot prove the complete input history (a non-speaker adoption or
     * PID-marker recovery). Owner fallback stays disabled for this execution. */
    provenanceIncomplete?: true;
    /** Admission-frozen LinkRef mode. Absence is the byte-compatible disabled mode. */
    linkRefMode?: 'observe' | 'enabled';
    /** Current human caller, carried over private worker IPC from the
     * daemon-authenticated input envelope. Never sourced from CLI env/files. */
    callerOpenId?: string;
    /** Linux pid:starttime identities already present in the CLI subtree when
     * this turn authority was published. Actor callers may not traverse one of
     * these old descendants; the long-lived CLI root itself is the exception. */
    preexistingProcessIdentities?: string[];
  };
  /** Daemon-local successor epoch, advanced only by a distinct turn-bearing
   * execution publication. Anonymous rotations/revokes do not change it. */
  managedTurnEpoch?: import('./managed-turn-epoch.js').ManagedTurnEpoch;
  /** Authenticated managed-origin events between ingest and actual delivery
   * (including deferred replay). Keyed by contract eventId when available and
   * pruned whenever the worker generation changes. */
  managedTurnOriginPending?: Map<unknown, import('./managed-turn-epoch.js').ManagedTurnPending>;
  /** Bounded per-worker-generation tombstone set of revoked managed-origin
   *  capabilities. Prevents an async-delayed `managed_turn_origin` from
   *  reinstalling a capability whose `managed_turn_origin_revoked` already
   *  processed (for example via fail-closed backstop). */
  revokedManagedOriginCapabilities?: {
    workerGeneration: number;
    tokens: Set<string>;
  };
  /** Authenticated managed-origin publication/revoke order for one worker
   * generation. The session-contract sequence is worker-wide, so the global
   * publication high-water also fences delayed older turns. Per-execution
   * publication/revoke evidence distinguishes a current revoke from an old-token
   * revoke; eviction promotes that evidence into the global fail-closed fence. */
  managedTurnOriginContractOrder?: {
    workerGeneration: number;
    highestSequence: number;
    /** Latest publication observed for an execution before primary-flush
     * admission, plus its newest proven live-revoke boundary. The global
     * high-water preserves the ordering guarantee when this map evicts. */
    publications: Map<string, { capability: string; sequence: number; revokedSequence?: number }>;
    current?: {
      capability: string;
      turnId?: string;
      dispatchAttempt?: number;
      sequence: number;
    };
  };
  /** Turns the worker typed behind the running turn (type-ahead), oldest
   *  first. Prompt-context claims evaluate them together with the managed
   *  origin and only consume a globally unique match. */
  typeAheadPromptTurnIds?: string[];
  /** Live type-ahead turns whose prompt-context sidecar has already been
   *  claimed by the CLI's UserPromptSubmit hook. Kept separate from unclaimed
   *  claim candidates so hook claim never drops a pending `type_ahead_delivered`
   *  receipt or reverts the card's Steer/Queued projection back to Pending. */
  typeAheadClaimedTurnIds?: Set<string>;
  /** Current physical write identity per queued turn. A new pre-write token
   * invalidates the previous token's delivery receipt, even for the same turn. */
  typeAheadWriteIdByTurnId?: Map<string, string>;
  /** Actual completed-write evidence for the queued turns above. In-memory only;
   * absence means Pending even when a pre-write queue observation exists. */
  typeAheadDeliveryByTurnId?: Map<string, TypeAheadDeliveryReceipt>;
  /** Worker-reported identity storage decision for the CURRENT worker
   *  generation. Only the worker knows the effective spawn shape (the
   *  BOTMUX_SANDBOX override, remote-backend bypass, whether bwrap/Seatbelt
   *  really engaged, and whether the daemon loopback is reachable inside the
   *  spawn), so the daemon publishes identity material per this report instead
   *  of deriving sandbox facts itself. Absent (nothing reported yet, or after a
   *  daemon restart) is consumed fail-closed: publication uses the legacy
   *  'single' shape and the proven content route refuses. `conflict` marks a
   *  report the daemon's structural binding check cannot honor (e.g. binding
   *  disabled after restart): identity publication is withheld on both models
   *  until a live worker reports again. */
  reportedIdentityModel?: {
    attestedLoopback?: boolean;
    cliExecution?: import('./cli-execution-mode.js').WorkerCliExecution;
    model: import('./lark-tool-binding.js').IdentityStorageModel;
    sandboxEngaged: boolean;
    loopbackShared: boolean;
    workerPid: number;
    workerGeneration: number;
    reportedAt: number;
    conflict?: string;
  };
  /** Model used by the daemon's LAST actual identity publication for this
   *  session (in-memory; absent before the first publish or after restart).
   *  This — not the previous report value — is the flip baseline: after a
   *  daemon restart the accept-time publication is written single before the
   *  worker re-reports proven, and that must still count as a real flip even
   *  though no prior report exists. */
  lastPublishedIdentityModel?: import('./lark-tool-binding.js').IdentityStorageModel;
  /** Monotonic ownership token for {@link lastPublishedIdentityModel}. Bumped
   *  on every publication-baseline write so a stale preparation that settles
   *  after a newer turn published cannot clear the newer baseline. In-memory
   *  like the model field; a restart starts a fresh token. */
  lastPublishedIdentityToken?: number;
  /** Last replay outcome of the identity-decision flip handler. A successful
   *  replay moves the publication baseline (so identical reports stop
   *  flipping); recording `ok:false` lets a later report of the OTHER model
   *  heal the purge a failed attempt performed. */
  lastIdentityDecisionRepublish?: {
    model: import('./lark-tool-binding.js').IdentityStorageModel;
    turnId: string;
    ok: boolean;
  };
  /** Bounded set of turns the CURRENT worker generation has already sent
   *  turn_terminal for. Refuses an identity-decision flip replay for a turn
   *  that is over: a late spawn decision must not resurrect a terminal turn's
   *  credentials or pin its proven material against GC. FIFO-trimmed. */
  terminalIdentityTurnIds?: Set<string>;
  /** Authority snapshot captured when an explicit Lark IM message was
   * deterministically routed into this dedicated meeting receiver. */
  vcMeetingImTurnOrigin?: VcMeetingImTurnOrigin;
  /** message_id of the TUI prompt interactive card (if active) */
  tuiPromptCardId?: string;
  /** A final ScreenAnalyzer TUI answer has been dispatched and is waiting for
   * the worker's resolved/failed ACK. Claimed synchronously by card-handler so
   * duplicate clicks cannot inject a second key sequence into the same CLI. */
  tuiPromptProcessing?: boolean;
  /** turnId of the last stuck_warning posted — dedup so we don't spam the
   *  thread with repeated warnings for the same unresolved turn. */
  stuckWarningTurnId?: string;
  /** message_id of the stuck_warning interactive card (if active) */
  stuckWarningCardId?: string;
  /** Daemon-side monotonic counter for stuck_warning nonces. NEVER cleared —
   *  even when the active warning authority is dropped, the counter keeps
   *  climbing so a late POST result / ACK from a previous warning (nonce=N)
   *  can never match a newer warning that happened to reuse N after a clear.
   *  stuckWarningNonce (below) is the active warning's nonce and may clear. */
  stuckWarningNonceCounter?: number;
  /** Daemon-side monotonic nonce for the active stuck_warning. Bumped on every
   *  new warning so a late POST result or stale card click from a previous
   *  warning (or a previous worker generation) cannot resurrect authority. */
  stuckWarningNonce?: number;
  /** Page type of the active stuck-warning card ('hook review level 1' or
   *  'hook review level 2') — forwarded to the worker on card click so it can
   *  re-verify the current screen before injecting keys. */
  stuckWarningPageType?: string;
  /** When true, a card click has been dispatched to the worker and we are
   *  waiting for the tui_keys_delivered / stuck_warning_expired ACK. Blocks
   *  duplicate clicks from injecting keys twice. */
  stuckWarningProcessing?: boolean;
  /** Worker's cliLifetimeNonce at the time the stuck_warning was posted.
   *  Forwarded back to the worker in tui_keys so it can verify the backend
   *  hasn't been replaced within the same worker process. */
  stuckWarningCliLifetime?: number;
  /** Turn initiator frozen when the active stuck-warning card was posted
   *  (same rule as the recovery-retry card: daemon-authenticated caller or a
   *  reply-registry entry proving a human sender). They may press the card's
   *  `initiator` keys; undefined = operators only. */
  stuckWarningInitiatorOpenId?: string;
  /** Cached TUI prompt options — for dedup and for resolving after click */
  tuiPromptOptions?: Array<{ label?: string; text: string; selected: boolean; type?: string; keys?: string[] }>;
  tuiPromptMultiSelect?: boolean;
  tuiToggledIndices?: number[];  // tracks toggled options for multi-select card PATCH
  /** Agent-raised "needs human" signal (`botmux send --attention`). Non-blocking:
   *  the agent flags it hit a blocker only a human can clear (authorization,
   *  an irreversible decision, missing access) and goes on to end its turn.
   *  Feeds the dashboard needs-you column with the human-readable `reason`.
   *  Cleared when the user next replies to the session or when the session
   *  closes. Distinct from tuiPromptCardId (which is a
   *  rendered TUI menu detected by screen-analyzer) — this is deliberate,
   *  agent-initiated, and carries no rendered options. `source: 'agent'` marks
   *  the agent's own raise; daemon-raised failure notices leave it unset.
   *  `turnId`: the turn that raised it; a later auxiliary result of that turn
   *  also clears it. */
  agentAttention?: { kind: string; reason: string; at: number; source?: 'agent'; turnId?: string; dispatchAttempt?: number };
  /** Start of the current busy stretch (edge into starting/working/analyzing/
   *  active). A prompt-cache keep-alive's own busy period is not stamped. */
  busySinceAt?: number;
  /** 文档评论入口（/watch-comment / /subscribe-lark-doc）：本会话「来自文档评论的轮」的回复落点
   *  映射。key = turnId（= 触发评论的 reply_id/comment_id，随消息传给 worker 再
   *  随 final_output 传回）；value = 该回哪个文档的哪条评论。deliverFinalOutput
   *  命中后把正文发表为文档评论而非飞书卡片，并删除该项。仅内存（轮是瞬时的）。 */
  docCommentTurns?: Map<string, { fileToken: string; fileType: string; commentId: string; replyToOpenId?: string; replyToName?: string; replyId?: string; reactionId?: string; reactionType?: string; reactionIdentity?: 'tenant' | 'user' }>;
  /** Last scoped dedupe key emitted via the bridge final_output pipeline.
   *  Format is `${sessionId}:${lastUuid || turnId}` so different sessions can
   *  never suppress each other's final_output payloads. */
  lastBridgeEmittedUuid?: string;
  /** Native Hermes messages.session_id values bound by this worker after
   *  seeing botmux-injected `<session_id>...` markers in Hermes state.db.
   *  Hermes `/clear` can rebind to a new native session while a completed
   *  turn from the previous source is still queued for emission, so the
   *  daemon keeps every source announced by the current worker. */
  hermesBridgeSourceSessionIds?: Set<string>;
  /** Flag flipped once this process lifecycle has already been reflected on the
   *  dashboard. A real close publishes `session.exited`; a deliberate suspend
   *  publishes `status=dormant`. The later child-process exit must not emit a
   *  second, contradictory close event. Reset when a new process is forked. */
  exitEventEmitted?: boolean;
  /** Present when this session was created via /adopt (shared observation mode).
   *  The source-specific tmux, Zellij, Herdr, or Orca identity is set. */
  adoptedFrom?: {
    /** Source backend of the external session. Absent means legacy tmux metadata. */
    source?: 'tmux' | 'herdr' | 'zellij' | 'orca';
    tmuxTarget?: string;       // e.g. "0:2.0" — user's original tmux pane
    zellijSession?: string;    // zellij session name (zellij backend)
    zellijPaneId?: string;     // e.g. "terminal_1" — observe/drive target
    herdrSessionName?: string;
    herdrTarget?: string;
    herdrPaneId?: string;
    herdrAgentName?: string;
    herdrTerminalId?: string;
    orcaTerminalHandle?: string;
    /** Display snapshot from adoption; the handle remains the stable identity. */
    orcaTerminalTitle?: string;
    /** Orca control route; absent = desktop relay for legacy rows. */
    orcaInstance?: import('../services/orca-cli.js').OrcaInstance;
    orcaPtyId?: string;
    orcaIncarnationId?: string;
    orcaExecutionHostId?: string;
    orcaWorktreeId?: string;
    orcaAgentIdentity?: string;
    orcaPaneSizeVerified?: boolean;
    originalCliPid?: number;   // CLI process PID in the user's pane, when the source exposes one
    sessionId?: string;       // CLI session ID (for takeover/resume)
    cliId?: import('../adapters/cli/types.js').CliId;  // recognized CLI type
    cwd: string;              // CLI working directory
    paneCols?: number;        // pane width at adopt time
    paneRows?: number;        // pane height at adopt time
  };
}

/** A non-null value means this remote generation is deliberately rejecting new
 * input until a close commit, remote shutdown commit, or ACKed admission restore. */
export function remoteRetirementAdmissionPhase(ds: DaemonSession): string | null {
  if (ds.remoteShutdownState) return `shutdown-${ds.remoteShutdownState.phase}`;
  if (ds.remoteCloseState) return `close-${ds.remoteCloseState.phase}`;
  if (ds.session.mojoCloseJournal) return `close-${ds.session.mojoCloseJournal.phase}`;
  return null;
}

/** Composite key for activeSessions — allows multiple bots to have independent
 *  sessions anchored on the same id. The first arg is the **routing anchor**:
 *  - thread-scope → rootMessageId
 *  - chat-scope   → chatId
 *  Lark message ids start with `om_` and chat ids with `oc_`, so collisions
 *  between the two address spaces are not possible. */
export function sessionKey(anchorId: string, larkAppId: string): string {
  return `${anchorId}::${larkAppId}`;
}

const CONSUMED_REPO_CARD_CAP = 16;

/** Record a repo-select card as already consumed. Correctness for stale clicks
 *  depends on this local mark — not on Feishu deleteMessage succeeding. */
export function markRepoCardConsumed(ds: DaemonSession, cardMessageId: string | undefined): void {
  if (!cardMessageId) return;
  const ids = ds.consumedRepoCardMessageIds ?? (ds.consumedRepoCardMessageIds = []);
  if (!ids.includes(cardMessageId)) ids.push(cardMessageId);
  if (ids.length > CONSUMED_REPO_CARD_CAP) ids.splice(0, ids.length - CONSUMED_REPO_CARD_CAP);
}

export function isRepoCardConsumed(ds: DaemonSession, cardMessageId: string | undefined): boolean {
  return !!cardMessageId && !!ds.consumedRepoCardMessageIds?.includes(cardMessageId);
}

/**
 * Whether a card callback may drive repo selection for this session.
 * Only the currently posted card (`ds.repoCardMessageId`) is valid — after it
 * is claimed/cleared, or after a daemon restart (field is in-memory), stale
 * Feishu cards must not mid-session-switch. Previously-consumed ids are also
 * rejected while the process is still up.
 */
export function isActiveRepoCard(ds: DaemonSession, cardMessageId: string | undefined): boolean {
  if (!cardMessageId) return false;
  if (isRepoCardConsumed(ds, cardMessageId)) return false;
  return ds.repoCardMessageId === cardMessageId;
}

/** Resolve the visible delivery anchor for an active session — chatId for
 * chat-scope sessions, rootMessageId for thread-scope. Principal lanes may use
 * a different runtime ownership anchor; never infer registry ownership from
 * this value. */
export function sessionAnchorId(
  ds: Pick<DaemonSession, 'session' | 'scope' | 'chatId'>,
): string {
  const deferredAnchor = ds.session.deferredScheduleRun?.routingAnchor;
  if (deferredAnchor) return deferredAnchor;
  return ds.scope === 'chat' ? ds.chatId : ds.session.rootMessageId;
}

/** Resolve a persisted session's daemon routing anchor without first building
 * a DaemonSession. Deferred schedule runs are isolated even though their
 * visible delivery surface is a chat. */
export function storedSessionAnchorId(
  session: Pick<Session, 'scope' | 'chatId' | 'rootMessageId' | 'deferredScheduleRun'>,
): string {
  return session.deferredScheduleRun?.routingAnchor
    ?? (session.scope === 'chat' ? session.chatId : session.rootMessageId);
}

/** Resolve a persisted personal-substitute session's internal routing identity
 * without constructing a DaemonSession. Principal lanes deliberately keep the
 * legacy stored anchor here: their virtual runtime authority must be hydrated
 * and validated before it can be installed on DaemonSession.
 * This function never returns a visible Lark destination for a personal lane. */
export function storedRuntimeSessionAnchorId(
  session: Pick<Session, 'scope' | 'chatId' | 'rootMessageId' | 'deferredScheduleRun' | 'personalSubstituteSessionLane' | 'readOnlySessionLane'>,
): string {
  const visibleAnchor = storedSessionAnchorId(session);
  if (session.readOnlySessionLane) return botReadOnlySessionRoutingAnchor(visibleAnchor, session.readOnlySessionLane);
  return session.personalSubstituteSessionLane
    ? personalSubstituteSessionRoutingAnchor(visibleAnchor, session.personalSubstituteSessionLane)
    : visibleAnchor;
}

/** Principal-lane-only routing identity. Do not use this as a Lark send target:
 * the value may be virtual and has no corresponding message/chat in Lark. */
export function principalLaneRoutingAnchorId(
  session: Pick<Session, 'scope' | 'chatId' | 'rootMessageId' | 'deferredScheduleRun' | 'principalLane'>,
): string {
  return session.principalLane?.routingAnchor ?? storedSessionAnchorId(session);
}

/** Resolve the daemon's live ownership anchor. Principal-lane sessions receive
 * an explicit virtual anchor only after their durable authority is validated;
 * personal-substitute lanes derive theirs from the persisted privilege marker.
 * Every other session falls back byte-for-byte to sessionAnchorId().
 * Never use this return value as a Lark reply/send target. */
export function runtimeSessionAnchorId(
  ds: Pick<DaemonSession, 'runtimeRoutingAnchor' | 'session' | 'scope' | 'chatId'>,
): string {
  const visibleAnchor = sessionAnchorId(ds);
  return ds.runtimeRoutingAnchor ?? (ds.session.readOnlySessionLane
    ? botReadOnlySessionRoutingAnchor(visibleAnchor, ds.session.readOnlySessionLane)
    : ds.session.personalSubstituteSessionLane
      ? personalSubstituteSessionRoutingAnchor(visibleAnchor, ds.session.personalSubstituteSessionLane)
      : visibleAnchor);
}

/** Storage key for the daemon-owned activeSessions map. A validated principal
 * lane uses its explicit runtime anchor; every other session keeps the existing
 * visible `(anchor, appId)` key. A VC meeting agent remains an ordinary
 * chat-scope session in its listener group. */
export function activeSessionKey(ds: DaemonSession): string {
  return sessionKey(runtimeSessionAnchorId(ds), ds.larkAppId);
}

/** A session whose only IM surface is a Feishu document comment thread.
 * `doc:` is an internal virtual address, not a real Lark chat_id, so rich
 * cards and other chat API calls must never target it. */
export function isDocNativeSession(ds: Pick<DaemonSession, 'scope' | 'chatId'>): boolean {
  return ds.scope === 'chat' && ds.chatId.startsWith('doc:');
}

/** A session created by the HTTP control API (`waitForFinalOutput` /
 * `asyncReturnSessionId`) whose `chatId` is a synthetic `http_async_*`,
 * `http_wait_*`, or `headless_*` address, NOT a real Lark chat. Any Feishu chat API call
 * targeting it (sendMessage / card / reply / roster probe) would fail — these
 * sessions are request/response only and must never touch Lark transport.
 * Tolerates a nullish chatId (returns false — a missing surface is not an
 * HTTP virtual chat), so callers converging onto this predicate can pass an
 * optional chatId without a separate `?.` guard. */
export const HEADLESS_CHAT_PREFIX = 'headless_';

export function isHeadlessSessionChatId(chatId: string | undefined | null): boolean {
  return !!chatId && chatId.startsWith(HEADLESS_CHAT_PREFIX);
}

export function isHttpVirtualSession(chatId: string | undefined | null): boolean {
  if (!chatId) return false;
  return chatId.startsWith('http_async_')
    || chatId.startsWith('http_wait_')
    || isHeadlessSessionChatId(chatId);
}

/** Scheduler execution addresses never identify a Feishu chat. */
export function isSchedulePrivateSessionChatId(chatId: string | undefined | null): boolean {
  return chatId === 'schedule-private' || !!chatId?.startsWith('schedule-private:');
}

/** Central Lark-transport capability gate for a live session. Returns false —
 * meaning "no Feishu chat UI is available for this session" — when either
 * the owning bot is core-only (`apiOnly`, never connected to Feishu) OR the
 * session's surface is a synthetic HTTP or private scheduler chat. Every auxiliary-UI /
 * reply / card / roster seam should fail-closed on `!larkTransportEnabled(...)`
 * instead of re-deriving the condition, so a new no-Feishu surface is covered
 * everywhere by construction. Private scheduled results use their explicit
 * recipient route and retain managed tool identity. `doc:` sessions keep their own dedicated routing
 * (comment API), so they are intentionally NOT folded in here.
 *
 * `chatId` is REQUIRED-but-nullable on purpose: a caller holding an optional
 * chatId may pass `undefined`/`null` (tolerated — see isHttpVirtualSession),
 * but OMITTING the key entirely stays a compile error. This is a fail-closed
 * gate, and a forgotten `chatId` would land on the permissive side (an
 * apiOnly-less object would read as "transport enabled"), so the missing-key
 * case must not typecheck. Do not relax to `chatId?:`. */
export function larkTransportEnabled(
  ds: { chatId: string | null | undefined; apiOnly?: boolean },
): boolean {
  if (ds.apiOnly === true) return false;
  if (isHttpVirtualSession(ds.chatId)) return false;
  if (isSchedulePrivateSessionChatId(ds.chatId)) return false;
  return true;
}
