/**
 * Debounced admission for daemon-initiated native `/compact` turns.
 *
 * The coordinator deliberately knows nothing about workers, IM delivery, or
 * transcript formats.  Callers provide a fresh percentage read and a final
 * eligibility check at fire time, so a user turn admitted during the debounce
 * window always wins over maintenance work.
 */

export const AUTO_COMPACT_DEFAULT_DELAY_MS = 5_000;
export const AUTO_COMPACT_DEFAULT_COOLDOWN_MS = 10 * 60_000;
/** Cadence for bounded rechecks after a fire-time miss explained solely by
 *  self-clearing conditions. The initial check still uses
 *  {@link AUTO_COMPACT_DEFAULT_DELAY_MS}; the chain then performs at most
 *  {@link AUTO_COMPACT_DEFAULT_MAX_RETRIES} extra checks at this interval, so
 *  the whole window spans roughly 35s after the idle edge — long enough for
 *  delivery/turn/recap settlement, far shorter than the idle-TTL reclaim. */
export const AUTO_COMPACT_DEFAULT_RETRY_DELAY_MS = 10_000;
export const AUTO_COMPACT_DEFAULT_MAX_RETRIES = 3;
/** Backstop for a restart hold whose ready/release signal was lost: a restart
 *  window (including Codex upgrade restore passes) is far shorter than this. */
export const AUTO_COMPACT_RESTART_HOLD_MAX_MS = 10 * 60_000;

/** CLIs whose native command set is known to include `/compact` (interactive
 * TUI for claude-code/codex; framed ACP runners for atomcode/qodercli). Human
 * passthrough remains intentionally best-effort across a wider roster;
 * unattended maintenance is narrower because an unknown command would consume
 * a turn without doing useful work. */
const NATIVE_AUTO_COMPACT_CLIS = new Set(['claude-code', 'codex', 'codex-app', 'atomcode', 'qodercli']);

export function supportsNativeAutoCompact(cliId: string): boolean {
  return NATIVE_AUTO_COMPACT_CLIS.has(cliId);
}

/** Runtime capability for unattended native compaction.
 *
 * Codex needs a live terminal cursor + viewport snapshot for its positive
 * empty-composer proof. Only the tmux and hc backends expose that
 * authoritative input state today, and RPC-input sessions use the pane as a
 * viewer rather than an input surface. Claude keeps its existing renderer-based evidence. */
export function supportsNativeAutoCompactRuntime(
  cliId: string,
  backendType: string | undefined,
  codexRpcInput: boolean,
): boolean {
  if (!supportsNativeAutoCompact(cliId)) return false;
  if (cliId !== 'codex') return true;
  return (backendType === 'tmux' || backendType === 'hc') && !codexRpcInput;
}

export interface AutoCompactObservation {
  sessionId: string;
  idle: boolean;
  /** Worker generation owning the arm; used to reject stale generation teardown. */
  workerGeneration?: number;
  threshold: number | undefined;
  readThreshold: () => number | undefined;
  readPercent: () => number | undefined;
  /** Absolute used-token cap; the fire rule is percent OR tokens. Absent
   *  keeps the percent-only behavior exactly. */
  maxTokens?: number;
  readMaxTokens?: () => number | undefined;
  /** Fresh used-token read. Unknown (undefined) or non-positive means the
   *  cap is ignored for that check, never treated as zero usage. */
  readUsedTokens?: () => number | undefined;
  eligible: () => boolean;
  /** Structured gate projection read at every fire (initial check and bounded
   *  rechecks). Blocker names drive the skip log and the transient retry
   *  decision. The daemon always supplies it; callers using only the boolean
   *  {@link eligible} keep the original one-shot semantics. */
  blockers?: () => readonly AutoCompactBlocker[];
  /** Live worker generation read at each fire. When the armed generation
   *  (`state.generation`) differs, the stale arm is fenced off instead of
   *  evaluating the new generation's live gate. */
  readCurrentWorkerGeneration?: () => number | undefined;
  trigger: (threshold: number) => boolean;
  onError?: (error: unknown) => void;
  /** Invoked for every fire-time miss with the classified reason. The retry
   *  chain is bounded, so a quiet idle arm produces at most a handful of
   *  these lines. */
  onSkip?: (event: AutoCompactSkipEvent) => void;
}

export interface AutoCompactEligibilitySnapshot {
  sessionActive: boolean;
  workerAlive: boolean;
  workerReady: boolean;
  cliReady: boolean;
  idle: boolean;
  streamCardSettled: boolean;
  /** A turn was delivered and the screen has not gone busy for it yet. Optional
   *  for older producers. */
  turnStarting?: boolean;
  /** The idle sweep has claimed and delivered a compact whose terminal/idle
   *  settlement is still pending. The threshold path must not replace it. */
  idleCompactInFlight?: boolean;
  /** Someone has yet to answer an ask card this session sent. Optional for
   *  older producers, like the next one. */
  pendingAsk?: boolean;
  /** Someone has yet to complete an authorization this session asked for. */
  awaitingAuthorization?: boolean;
  transferring: boolean;
  protectedMutation: boolean;
  pendingTurns: boolean;
  pendingPrompt: boolean;
  pendingRawInput: boolean;
  pendingFollowUpInput: boolean;
  queuedActivationCount: number;
  cascadeInFlight: boolean;
  usageLimited: boolean;
  agentAttention: boolean;
  finalDeliveriesInFlight: number;
  backgroundTaskCount: number;
  /** Claude's one-shot away summary is waiting or blurred. Maintenance input
   *  must not restore focus and cancel it. Optional for older producers. */
  awaySummaryPending?: boolean;
  adopted: boolean;
  headless: boolean;
  vcMeetingReceiver: boolean;
  remoteRunner: boolean;
  supportsCompact: boolean;
}

/** One reason the fire-time gate says no, as it is logged. */
export type AutoCompactBlocker =
  | 'session_inactive' | 'no_worker' | 'worker_not_ready' | 'cli_not_ready' | 'not_idle'
  | 'stream_card_pending' | 'turn_starting' | 'idle_compact_in_flight' | 'pending_ask' | 'awaiting_authorization' | 'transferring' | 'protected_mutation' | 'pending_turns'
  | 'pending_prompt' | 'pending_raw_input' | 'pending_follow_up_input' | 'queued_activation'
  | 'cascade_in_flight' | 'usage_limited' | 'agent_attention' | 'final_delivery_in_flight'
  | 'background_tasks' | 'away_summary_pending' | 'adopted' | 'headless' | 'vc_meeting_receiver' | 'remote_runner'
  | 'compact_unsupported';

const AUTO_COMPACT_GATE: ReadonlyArray<readonly [AutoCompactBlocker, (s: AutoCompactEligibilitySnapshot) => boolean]> = [
  ['session_inactive', s => !s.sessionActive],
  ['no_worker', s => !s.workerAlive],
  ['worker_not_ready', s => !s.workerReady],
  ['cli_not_ready', s => !s.cliReady],
  ['not_idle', s => !s.idle],
  ['stream_card_pending', s => !s.streamCardSettled],
  ['turn_starting', s => s.turnStarting === true],
  ['idle_compact_in_flight', s => s.idleCompactInFlight === true],
  ['pending_ask', s => s.pendingAsk === true],
  ['awaiting_authorization', s => s.awaitingAuthorization === true],
  ['transferring', s => s.transferring],
  ['protected_mutation', s => s.protectedMutation],
  ['pending_turns', s => s.pendingTurns],
  ['pending_prompt', s => s.pendingPrompt],
  ['pending_raw_input', s => s.pendingRawInput],
  ['pending_follow_up_input', s => s.pendingFollowUpInput],
  ['queued_activation', s => s.queuedActivationCount !== 0],
  ['cascade_in_flight', s => s.cascadeInFlight],
  ['usage_limited', s => s.usageLimited],
  ['agent_attention', s => s.agentAttention],
  ['final_delivery_in_flight', s => s.finalDeliveriesInFlight !== 0],
  ['background_tasks', s => s.backgroundTaskCount !== 0],
  ['away_summary_pending', s => s.awaySummaryPending === true],
  ['adopted', s => s.adopted],
  ['headless', s => s.headless],
  ['vc_meeting_receiver', s => s.vcMeetingReceiver],
  ['remote_runner', s => s.remoteRunner],
  ['compact_unsupported', s => !s.supportsCompact],
];

/** Every exclusion the snapshot hits, in a fixed order; empty = eligible. */
export function autoCompactBlockers(input: AutoCompactEligibilitySnapshot): AutoCompactBlocker[] {
  return AUTO_COMPACT_GATE.filter(([, blocks]) => blocks(input)).map(([name]) => name);
}

/** Pure fire-time gate for daemon-initiated maintenance. Every field is
 * explicit so each exclusion remains independently testable. */
export function isAutoCompactEligible(input: AutoCompactEligibilitySnapshot): boolean {
  return autoCompactBlockers(input).length === 0;
}

/** Blockers that describe work still settling at the idle edge. Each clears on
 *  its own once the in-flight delivery / queued turn / one-shot recap finishes;
 *  losing the single 5s check to one of these discards the compact for the
 *  whole idle stretch. Every other blocker is a durable property of the
 *  session, its backend/CLI, its configuration, or a human/quota state and is
 *  therefore not retried inside the same idle arm. */
const TRANSIENT_AUTO_COMPACT_BLOCKERS: ReadonlySet<AutoCompactBlocker> = new Set<AutoCompactBlocker>([
  // Final output delivery promises are still draining.
  'final_delivery_in_flight',
  // A turn chain or accepted prompt/raw/follow-up input is queued or in flight.
  'pending_turns',
  'pending_prompt',
  'pending_raw_input',
  'pending_follow_up_input',
  'queued_activation',
  // The streaming card has not settled; the passthrough cascade is running.
  'stream_card_pending',
  'cascade_in_flight',
  // A delivered turn is about to show up on the screen.
  'turn_starting',
  // The other automatic compact path owns an unsettled native /compact.
  'idle_compact_in_flight',
  // A routing transfer or protected mutation (activation journal, Codex App
  // dispatch ledger) is finishing.
  'transferring',
  'protected_mutation',
  // CLI-reported background tasks may outlive the first check; the bounded
  // chain still grants them a short, capped window to clear.
  'background_tasks',
  // Claude's one-shot away summary is waiting or blurred.
  'away_summary_pending',
]);

export function isTransientAutoCompactBlocker(blocker: AutoCompactBlocker): boolean {
  return TRANSIENT_AUTO_COMPACT_BLOCKERS.has(blocker);
}

/** Structured reason a fire-time check did not admit the compact. */
export type AutoCompactSkipReason =
  | { kind: 'threshold_invalid'; threshold: number | undefined }
  | { kind: 'percent_below_threshold'; percent: number | undefined; threshold: number; usedTokens?: number; maxTokens?: number }
  | { kind: 'below_thresholds'; percent: number | undefined; threshold: number | undefined; usedTokens: number | undefined; maxTokens: number }
  | { kind: 'blocked'; blockers: AutoCompactBlocker[] }
  /** Boolean-only {@link AutoCompactObservation.eligible} contract without a
   *  blocker projection: the coordinator cannot classify it for retry. */
  | { kind: 'gate_closed' }
  /** The arm's worker generation was superseded by a lifecycle transition whose
   *  teardown hook was missed (defense-in-depth fence at fire time). */
  | { kind: 'generation_superseded'; armGeneration: number; currentGeneration: number };

/** One fire-time miss reported to the producer for diagnostics. */
export interface AutoCompactSkipEvent {
  /** 1-based check index inside the current idle-arm chain (initial = 1). */
  attempt: number;
  /** Maximum checks in this chain (1 initial + configured retries). */
  maxAttempts: number;
  reason: AutoCompactSkipReason;
  /** Whether another bounded recheck is scheduled after this miss. */
  retryScheduled: boolean;
  /** Delay of the scheduled recheck, present when {@link retryScheduled}. */
  retryDelayMs?: number;
}

export interface AutoCompactFireEvaluation {
  admitted: boolean;
  threshold?: number;
  maxTokens?: number;
  /** Which trigger admitted the compact. Absent when not admitted. */
  firedBy?: 'percent' | 'maxTokens' | 'both';
  reason?: AutoCompactSkipReason;
  /** True only when the miss is explained solely by self-clearing blockers. */
  retryable: boolean;
}

function isValidAutoCompactThreshold(threshold: number | undefined): threshold is number {
  return threshold !== undefined && Number.isFinite(threshold) && threshold >= 1 && threshold <= 100;
}

function isValidAutoCompactMaxTokens(maxTokens: number | undefined): maxTokens is number {
  return maxTokens !== undefined && Number.isSafeInteger(maxTokens) && maxTokens > 0;
}

/** Pure fire-time evaluation of the fresh threshold/percent/token reads and
 *  the gate. The compact fires on either trigger: context percent at or
 *  above the threshold, or used tokens at or above the absolute cap. An
 *  unknown or non-positive token read ignores the cap for that check. */
export function evaluateAutoCompactFire(input: {
  threshold: number | undefined;
  percent: number | undefined;
  maxTokens?: number;
  usedTokens?: number;
  eligible: boolean;
  /** Structured gate projection; omit for the legacy boolean-only contract. */
  blockers?: readonly AutoCompactBlocker[];
}): AutoCompactFireEvaluation {
  const { threshold, percent, maxTokens, usedTokens, eligible, blockers } = input;
  const thresholdValid = isValidAutoCompactThreshold(threshold);
  const maxValid = isValidAutoCompactMaxTokens(maxTokens);
  const percentFires = thresholdValid && percent !== undefined && percent >= threshold;
  const absoluteFires = maxValid
    && typeof usedTokens === 'number' && Number.isFinite(usedTokens) && usedTokens > 0
    && usedTokens >= maxTokens;
  if (!percentFires && !absoluteFires) {
    if (!thresholdValid && !maxValid) {
      return { admitted: false, retryable: false, reason: { kind: 'threshold_invalid', threshold } };
    }
    if (thresholdValid) {
      return {
        admitted: false,
        retryable: false,
        reason: maxValid
          ? { kind: 'percent_below_threshold', percent, threshold, usedTokens, maxTokens }
          : { kind: 'percent_below_threshold', percent, threshold },
      };
    }
    return {
      admitted: false,
      retryable: false,
      reason: { kind: 'below_thresholds', percent, threshold, usedTokens, maxTokens: maxTokens! },
    };
  }
  if (!eligible) {
    if (blockers === undefined) {
      return { admitted: false, retryable: false, reason: { kind: 'gate_closed' } };
    }
    const list = [...blockers];
    return {
      admitted: false,
      retryable: list.length > 0 && list.every(isTransientAutoCompactBlocker),
      reason: { kind: 'blocked', blockers: list },
    };
  }
  return {
    admitted: true,
    retryable: false,
    threshold,
    ...(maxValid ? { maxTokens } : {}),
    firedBy: percentFires && absoluteFires ? 'both' : absoluteFires ? 'maxTokens' : 'percent',
  };
}

function formatSkipNumber(value: number | undefined, suffix = ''): string {
  if (value === undefined || !Number.isFinite(value)) return `unknown${suffix}`;
  return `${Number.isInteger(value) ? String(value) : value.toFixed(1)}${suffix}`;
}

function maxTokensDetail(reason: { percent: number | undefined; threshold: number; usedTokens?: number; maxTokens?: number }): string | undefined {
  if (reason.maxTokens === undefined) return undefined;
  return `context percent ${formatSkipNumber(reason.percent, '%')} below threshold ${reason.threshold}%`
    + ` and used tokens ${formatSkipNumber(reason.usedTokens)} below cap ${reason.maxTokens}`;
}

/** Stable one-line diagnostic for a missed fire. The daemon prefixes its own
 *  `[session-tag]`; the line itself is greppable on the shared `Auto compact`
 *  prefix alongside the `Auto compact admitted` line. */
export function formatAutoCompactSkipLog(event: AutoCompactSkipEvent): string {
  const { reason, attempt, maxAttempts, retryScheduled, retryDelayMs } = event;
  let detail: string;
  switch (reason.kind) {
    case 'threshold_invalid':
      detail = `compact threshold unavailable (threshold=${formatSkipNumber(reason.threshold)})`;
      break;
    case 'percent_below_threshold':
      detail = maxTokensDetail(reason)
        ?? `context percent ${formatSkipNumber(reason.percent, '%')} below threshold ${reason.threshold}%`;
      break;
    case 'below_thresholds':
      detail = `used tokens ${formatSkipNumber(reason.usedTokens)} below cap ${reason.maxTokens}`
        + (reason.threshold !== undefined
          ? ` and context percent ${formatSkipNumber(reason.percent, '%')} below threshold ${reason.threshold}%`
          : '');
      break;
    case 'blocked':
      detail = reason.blockers.length > 0
        ? `blockers=${reason.blockers.join(',')}`
        : 'eligibility gate closed';
      break;
    case 'gate_closed':
      detail = 'eligibility gate closed';
      break;
    case 'generation_superseded':
      detail = `worker generation superseded (arm gen ${reason.armGeneration} -> current gen ${reason.currentGeneration})`;
      break;
  }
  let tail: string;
  if (retryScheduled) {
    tail = `recheck in ${retryDelayMs ?? 0}ms`;
  } else if (reason.kind === 'blocked'
    && reason.blockers.length > 0
    && reason.blockers.every(isTransientAutoCompactBlocker)) {
    tail = 'retry budget exhausted';
  } else {
    tail = 'no retry';
  }
  return `Auto compact check skipped: ${detail} (attempt ${attempt}/${maxAttempts}; ${tail})`;
}

export interface AutoCompactRefusalProjection {
  streamCardPending?: boolean;
  streamCardPendingTurnId?: string;
}

export interface AutoCompactMaintenanceMessage {
  type?: string;
  turnId?: string;
  requireSafeComposer?: true;
}

/** Both automatic compact paths carry an `auto-compact:` turn id and require a
 *  safe composer. While a one-shot recap is active, that maintenance input must
 *  be deferred BEFORE the worker restores terminal focus. Human passthrough
 *  deliberately does not match, even when it happens to use the same command. */
export function shouldDeferAutoCompactForAwaySummary(
  msg: AutoCompactMaintenanceMessage,
  awaySummaryPending: boolean,
): boolean {
  return awaySummaryPending
    && msg.type === 'raw_input'
    && msg.requireSafeComposer === true
    && msg.turnId?.startsWith('auto-compact:') === true;
}

export function isAutoCompactSafeComposerRefusal(
  terminal: { turnId: string; status: string; errorCode?: string },
): boolean {
  return terminal.turnId.startsWith('auto-compact:')
    && terminal.status === 'failed'
    && terminal.errorCode === 'safe_composer_required';
}

/** Clear the synthetic turn's pending-card marker after the worker rejects an
 * unattended write for missing live composer evidence. The refusal is an
 * expected fail-closed maintenance outcome, not a user turn that may remain
 * pending until the next message arrives. */
export function settleAutoCompactSafeComposerRefusal(
  state: AutoCompactRefusalProjection,
  terminal: { turnId: string; status: string; errorCode?: string },
): boolean {
  if (!isAutoCompactSafeComposerRefusal(terminal)) return false;
  if (state.streamCardPendingTurnId === terminal.turnId) {
    state.streamCardPending = false;
    state.streamCardPendingTurnId = undefined;
  }
  return true;
}

interface AutoCompactState {
  timer?: NodeJS.Timeout;
  lastAttemptAt?: number;
  /** Check index within the current idle-arm chain; 0 until the initial fire. */
  attempt: number;
  /** Monotonic token bumped on arm schedule/replacement/teardown/hold so
   *  synchronous reentrancy inside runCheck callbacks cannot leak orphan
   *  timers, clobber a newer timer, or dispatch after cancel/hold. */
  armToken: number;
  /** Worker generation that armed the current chain; matches teardown tokens. */
  generation?: number;
  /** Non-null while a CLI/worker restart window suppresses new arms. Set by
   *  restart-begin teardown and released at the matching ready/settled edge;
   *  auto-expires after {@link AUTO_COMPACT_RESTART_HOLD_MAX_MS}. */
  restartHold?: {
    reason: string;
    since: number;
    /** Generation of the restarting incarnation that owns this hold. Begin,
     *  release and teardown tokens must match it (monotonic supersession for
     *  newer begins). */
    ownerGeneration?: number;
    /** Stable worker-local restart-episode token (minted once per
     *  begin→ready/settled sequence, invariant across spawn-counter bumps) for
     *  same-daemon-worker-generation consecutive restarts; release edges must
     *  match it. Across worker generations the owner fence supersedes it. */
    episodeToken?: number;
    /** Set when a terminal-failed upgrade hold is reclassified to
     *  prompt_ready: the FAILED episode's own late prompt_ready must not
     *  release it. The hold stays blocking until a new recovery episode's
     *  restart-begin replaces it (or TTL/cancel/worker-exit clears it). */
    recoveryAwaitNewEpisode?: boolean;
    /** Set when the hold was opened/refreshed by an episode-LESS daemon choke
     *  begin (requestSessionRestart fires before the worker's episode-bearing
     *  cli_restart_begin). Until that worker episode begin refreshes the hold
     *  with a token, any same-generation prompt_ready/settled edge — including
     *  a queued old-CLI ready that predates the restart — must NOT release it.
     *  A token-bearing holdArm clears the flag; a cross-generation replacement
     *  ready still supersedes; the abort seam clears it authoritatively. */
    awaitWorkerEpisode?: boolean;
    /** 'prompt_ready' holds release on the replacement prompt_ready (ordinary
     *  restarts); 'settled' holds (Codex auto-upgrade with post-prompt
     *  runtime/thread verification) release only on the verified settled edge. */
    releaseOn: 'prompt_ready' | 'settled';
  };
  /** Backstop timer that expires a stuck hold and replays the last idle
   *  observation so auto-compact recovers without a new screen event. */
  holdTtlTimer?: NodeJS.Timeout;
  /** Most recent observation for TTL replay / release re-arm. */
  lastObservation?: AutoCompactObservation;
}

export interface AutoCompactRetryConfig {
  /** Delay between a missed check and the next bounded recheck (ms). */
  retryDelayMs?: number;
  /** Maximum rechecks after the initial debounce check. */
  maxRetries?: number;
}

interface ResolvedAutoCompactRetry {
  retryDelayMs: number;
  maxRetries: number;
}

/**
 * Decide whether a worker-exit teardown token is a STALE TAKEOVER exit that
 * must not clear the active auto-compact restart hold (R17 supplemental
 * P2-1). The pool captures `currentWorker = ds.worker === worker` before its
 * own exit teardown: for an old worker whose delayed exit arrives after a
 * replacement generation was installed, `currentWorker` is false and the
 * exiting generation is strictly older than the live `ds.workerGeneration`
 * (the stale-exit branch skips the pool's exit-generation fence bump). The
 * current worker's own exit (`currentWorker === true`) remains the
 * authoritative teardown even though the pool advances
 * `ds.workerGeneration` to a fenced value before invoking the callback.
 */
export function isStaleTakeoverExitToken(
  exitWorkerGeneration: number | undefined,
  currentWorker: boolean | undefined,
  liveWorkerGeneration: number | undefined,
): boolean {
  return currentWorker === false
    && exitWorkerGeneration !== undefined
    && liveWorkerGeneration !== undefined
    && exitWorkerGeneration < liveWorkerGeneration;
}

/**
 * Classify a holdArm `reason` as a WORKER-EMITTED restart begin. Worker IPC
 * reasons use the canonical prefixes `cli_restart:` (restartCliProcess) and
 * `codex_auto_upgrade` (auto-upgrade entry / restore passes). The daemon
 * lifecycle callback wraps every reason as `restart-begin:<source>`, so the
 * substring check matches both raw coordinator calls and the wired strings
 * (`restart-begin:cli_restart:…`, `restart-begin:codex_auto_upgrade…`).
 * The daemon-side choke begin uses an observer source (slash/card/operator/
 * cli_crash/…) and is not classified here.
 */
export function isWorkerEmittedRestartBeginReason(reason: string): boolean {
  return reason.includes('cli_restart:') || reason.includes('codex_auto_upgrade');
}

export class AutoCompactCoordinator {
  private readonly states = new Map<string, AutoCompactState>();
  private readonly retry: ResolvedAutoCompactRetry;

  constructor(
    private readonly delayMs = AUTO_COMPACT_DEFAULT_DELAY_MS,
    private readonly cooldownMs = AUTO_COMPACT_DEFAULT_COOLDOWN_MS,
    private readonly now: () => number = Date.now,
    retryConfig: AutoCompactRetryConfig = {},
  ) {
    this.retry = {
      retryDelayMs: retryConfig.retryDelayMs ?? AUTO_COMPACT_DEFAULT_RETRY_DELAY_MS,
      maxRetries: retryConfig.maxRetries ?? AUTO_COMPACT_DEFAULT_MAX_RETRIES,
    };
  }

  observe(input: AutoCompactObservation): void {
    const entryState = this.states.get(input.sessionId);
    // Monotonic worker-generation entry gate: a late observation from an older
    // worker generation must not clobber a newer generation's cached replay
    // snapshot, cancel its active arm via a stale busy frame, or overwrite its
    // pending timer / generation ownership.
    if (entryState && input.workerGeneration !== undefined) {
      const holdOwner = entryState.restartHold?.ownerGeneration;
      if ((holdOwner !== undefined && input.workerGeneration < holdOwner)
        || (entryState.generation !== undefined && input.workerGeneration < entryState.generation)) {
        return;
      }
    }
    // Cache the latest observation (including ones arriving during a hold) so
    // the hold TTL backstop can replay an idle arm without a new screen event.
    if (entryState) entryState.lastObservation = input;
    // Entry gate: while a restart hold is active, EVERY observation (including
    // busy / unknown-percent / below-threshold ones) is a no-op. Otherwise the
    // busy and percent-error paths would call cancelArm/cancel and clear the
    // hold, letting a late idle re-arm inside the restart window.
    if (entryState && this.restartHoldActive(entryState)) return;
    const threshold = input.threshold;
    let maxTokens = input.maxTokens;
    if (input.readMaxTokens) {
      try {
        maxTokens = input.readMaxTokens();
      } catch (error) {
        input.onError?.(error);
        this.cancel(input.sessionId);
        return;
      }
    }
    const thresholdValid = isValidAutoCompactThreshold(threshold);
    const maxValid = isValidAutoCompactMaxTokens(maxTokens);
    if (!thresholdValid && !maxValid) {
      this.cancel(input.sessionId);
      return;
    }
    if (!input.idle) {
      this.cancelArm(input.sessionId);
      return;
    }
    let initialPercent: number | undefined;
    try {
      initialPercent = input.readPercent();
    } catch (error) {
      input.onError?.(error);
      this.cancel(input.sessionId);
      return;
    }
    let initialUsedTokens: number | undefined;
    if (maxValid && input.readUsedTokens) {
      try {
        initialUsedTokens = input.readUsedTokens();
      } catch (error) {
        input.onError?.(error);
        this.cancel(input.sessionId);
        return;
      }
    }
    // Cancel only when every usable trigger is known not to fire. A
    // measurement that is still unknown may appear by fire time, so the
    // arm stays and the fire-time check decides. Without a cap, the old
    // rule stands: an unknown or below-threshold percent cancels.
    const percentDead = thresholdValid && initialPercent !== undefined && initialPercent < threshold;
    const absoluteDead = isValidAutoCompactMaxTokens(maxTokens) && typeof initialUsedTokens === 'number'
      && Number.isFinite(initialUsedTokens) && initialUsedTokens > 0 && initialUsedTokens < maxTokens;
    if (!maxValid) {
      if (initialPercent === undefined || initialPercent < threshold!) {
        this.cancel(input.sessionId);
        return;
      }
    } else if (absoluteDead && (!thresholdValid || percentDead)) {
      this.cancel(input.sessionId);
      return;
    }

    const state = this.states.get(input.sessionId) ?? { attempt: 0, armToken: 0 };
    if (state.timer) {
      // The single timer slot coalesces repeated observations of the SAME
      // worker generation (screen-status spam must not reset or postpone the
      // debounce). A different generation means a replacement worker took over
      // while the old arm's timer was still pending: merging that observation
      // into the old arm would leave state.generation at the old value, so the
      // stale generation's teardown (sweep result / old worker exit) would
      // delete the replacement's only check. Hand the slot to the new
      // generation: drop the old timer and arm the new observation below.
      const sameGeneration = input.workerGeneration === undefined
        || state.generation === undefined
        || input.workerGeneration === state.generation;
      if (sameGeneration) return;
      clearTimeout(state.timer);
      state.timer = undefined;
      state.attempt = 0;
      state.armToken += 1;
    }
    if (state.lastAttemptAt !== undefined
      && this.now() - state.lastAttemptAt < this.cooldownMs) return;

    // A fresh idle arm, or a cross-generation handoff, starts the initial
    // debounce with the full retry budget.
    state.attempt = 0;
    state.armToken += 1;
    const armToken = state.armToken;
    state.generation = input.workerGeneration;
    state.lastObservation = input;
    state.timer = this.scheduleCheck(input, state, this.delayMs, armToken);
    this.states.set(input.sessionId, state);
  }

  cancel(sessionId: string): void {
    const state = this.states.get(sessionId);
    if (state) {
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = undefined;
      }
      if (state.holdTtlTimer) {
        clearTimeout(state.holdTtlTimer);
        state.holdTtlTimer = undefined;
      }
      state.armToken += 1;
    }
    this.states.delete(sessionId);
  }

  /**
   * Open a restart-window hold for a session at restart-begin (daemon
   * requestSessionRestart choke or worker cli_restart_begin IPC, including
   * every auto-upgrade restore pass). Clears the pending arm and suppresses
   * any re-arm from late observations until {@link releaseArmHold} at the
   * matching ready/settled edge or the hold TTL backstop. Cooldown is
   * preserved. Repeated begin notifications re-set the window.
   *
   * `ownerGeneration` makes the hold ownership-scoped: a begin from a stale
   * worker generation (e.g. an old worker's late IPC after a replacement
   * re-armed under a new generation) must not suppress the current arm.
   */
  holdArm(
    sessionId: string,
    reason: string,
    ownerGeneration?: number,
    releaseOn: 'prompt_ready' | 'settled' = 'prompt_ready',
    episodeToken?: number,
  ): void {
    const state = this.states.get(sessionId) ?? { attempt: 0, armToken: 0 };
    const priorHold = state.restartHold;
    // A begin from an older worker generation (stale worker's late IPC) must
    // not replace/downgrade an active hold OR suppress a newer generation's
    // active arm. A newer generation supersedes.
    const activeGeneration =
      priorHold?.ownerGeneration !== undefined && state.generation !== undefined
        ? Math.max(priorHold.ownerGeneration, state.generation)
        : priorHold?.ownerGeneration ?? state.generation;
    if (ownerGeneration !== undefined
      && activeGeneration !== undefined
      && ownerGeneration < activeGeneration) {
      return;
    }
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    state.attempt = 0;
    state.armToken += 1;
    // R23 P2-1: an episode-LESS daemon choke begin (e.g. a /restart requested
    // while a worker-owned episode hold — an in-flight Codex upgrade with its
    // own token and settled edge — is active) must not replace that worker
    // hold with an await choke. The overlapping restart is folded/joined to
    // the worker episode; the worker hold keeps ownership and is released by
    // its own ready/settled edge (or the correlated success seam). Refresh
    // the backstop window only. A terminal-failed upgrade hold reclassified
    // for recovery (`recoveryAwaitNewEpisode`) is no longer an in-flight
    // upgrade and must let the recovery choke enter its await window so a
    // legacy/folded recovery completion can settle it.
    const incomingWorkerBegin = isWorkerEmittedRestartBeginReason(reason);
    const existingWorkerOwned = priorHold?.awaitWorkerEpisode === false
      && priorHold.episodeToken !== undefined
      && !priorHold.recoveryAwaitNewEpisode;
    // The ownership preservation and prior-hold inheritance are valid only
    // within the SAME worker generation: a begin from a newer generation
    // supersedes the old worker hold and must not inherit its worker-local
    // episode counter (which restarts per worker process on cold refork).
    const sameOwnerGeneration = priorHold?.ownerGeneration === undefined
      || ownerGeneration === undefined
      || priorHold.ownerGeneration === ownerGeneration;
    if (episodeToken === undefined && !incomingWorkerBegin && existingWorkerOwned && sameOwnerGeneration) {
      // Refresh the backstop window AND its origin timestamp so lazy TTL
      // expiry stays consistent with the reset timer (R23 review P2-3).
      priorHold.since = this.now();
      this.armHoldTtlTimer(sessionId, state, priorHold);
      this.states.set(sessionId, state);
      return;
    }
    // Scope prior-hold inheritance strictly to the same worker generation.
    // Across a newer worker generation (cold refork), the old worker's local
    // episode token, settled class, and recovery barrier are superseded.
    const existingHold = sameOwnerGeneration ? priorHold : undefined;
    // The identity of one restart episode is the composite (owner worker
    // generation, worker-local episode token): episode counters are per worker
    // process and restart from 0 on a cold refork, so the same numeric token
    // can occur under DIFFERENT owner generations. The stronger 'settled'
    // class is inherited only by a begin of the SAME owner generation AND the
    // SAME episode (e.g. another restore pass of one Codex upgrade, or a folded
    // begin sharing the episode). A newer generation or a new episode starts
    // with the new begin's release class. Missing tokens on either side (the
    // daemon choke begin carries no worker episode) keep tolerant matching
    // within the same owner.
    const sameEpisodeToken = existingHold?.episodeToken === undefined
      || episodeToken === undefined
      || existingHold.episodeToken === episodeToken;
    const sameOwnerEpisode = sameOwnerGeneration && sameEpisodeToken;
    const effectiveReleaseOn: 'prompt_ready' | 'settled' =
      existingHold?.releaseOn === 'settled' && sameOwnerEpisode ? 'settled' : releaseOn;
    const preserveRecoveryAwait = existingHold?.recoveryAwaitNewEpisode === true
      && episodeToken === undefined
      && !incomingWorkerBegin;
    // An episode-less begin (the daemon choke point fires before the worker's
    // restart IPC and carries no worker episode) must not wipe the existing
    // same-generation hold's token: the worker's follow-up begin carries the
    // NEW episode, and the composite identity must compare it against the
    // previous episode instead of matching an undefined token and inheriting
    // the old settled class (R17 supplemental P2-2).
    const nextHold: NonNullable<AutoCompactState['restartHold']> = {
      reason,
      since: this.now(),
      ownerGeneration,
      episodeToken: episodeToken ?? existingHold?.episodeToken,
      // The await barrier is specific to the episode-LESS DAEMON choke begin
      // (it precedes the worker's episode-bearing cli_restart_begin). Worker-
      // emitted begins — including legacy workers that send no episode token
      // (cli_restart:*/codex_auto_upgrade*) — keep the tolerant missing-token
      // release compatibility (R19 review 6210668190); arming the barrier for
      // them would strand their token-less prompt_ready until the TTL.
      awaitWorkerEpisode: episodeToken === undefined && !isWorkerEmittedRestartBeginReason(reason),
      ...(preserveRecoveryAwait ? { recoveryAwaitNewEpisode: true } : {}),
      releaseOn: effectiveReleaseOn,
    };
    state.restartHold = nextHold;
    // Proactive backstop: if the ready/settled release is lost, expire the hold
    // and replay the last idle observation so compaction recovers on a quiet
    // session without waiting for the next screen event.
    this.armHoldTtlTimer(sessionId, state, nextHold);
    this.states.set(sessionId, state);
  }

  /**
   * Reclassify a terminal-failed upgrade hold from verification-gated
   * ('settled') to an ordinary recovery hold ('prompt_ready') WITHOUT clearing
   * it: late idle observations stay blocked. The failed episode's own late
   * prompt_ready is barred by {@link AutoCompactState.restartHold.recoveryAwaitNewEpisode};
   * only a subsequent recovery /restart's begin (which replaces the hold with
   * a fresh episode token) opens the release path. Owner/episode must match.
   */
  reclassifyHoldForRecovery(sessionId: string, ownerGeneration?: number, episodeToken?: number): boolean {
    const state = this.states.get(sessionId);
    const hold = state?.restartHold;
    if (!hold || hold.releaseOn !== 'settled') return false;
    if (ownerGeneration !== undefined && hold.ownerGeneration !== undefined
      && ownerGeneration !== hold.ownerGeneration) return false;
    if (!this.episodeTokenMatchesHold(hold, ownerGeneration, episodeToken)) return false;
    hold.releaseOn = 'prompt_ready';
    hold.recoveryAwaitNewEpisode = true;
    return true;
  }

  /**
   * Episode-token ownership. Episode tokens are worker-local ids, so equality
   * is enforced only within one daemon worker generation: when the release
   * edge carries a NEWER worker generation (cold refork), the monotonic owner
   * fence already proves supersession and the replacement worker's local token
   * (often restarted at 0) must not be compared with the old worker's token.
   * A missing token on either side (legacy/daemon-side begin) skips the check.
   */
  private episodeTokenMatchesHold(
    hold: NonNullable<AutoCompactState['restartHold']>,
    ownerGeneration: number | undefined,
    episodeToken: number | undefined,
  ): boolean {
    if (episodeToken === undefined || hold.episodeToken === undefined) return true;
    if (ownerGeneration !== undefined && hold.ownerGeneration !== undefined
      && ownerGeneration !== hold.ownerGeneration) {
      return true;
    }
    return episodeToken === hold.episodeToken;
  }

  /** Clear the hold and its backstop timer; returns whether a hold was cleared. */
  private clearRestartHold(state: AutoCompactState): boolean {
    if (!state.restartHold) return false;
    state.restartHold = undefined;
    if (state.holdTtlTimer) {
      clearTimeout(state.holdTtlTimer);
      state.holdTtlTimer = undefined;
    }
    return true;
  }

  /** Arm/replace the TTL backstop timer bound to a specific hold instance. */
  private armHoldTtlTimer(
    sessionId: string,
    state: AutoCompactState,
    expectedHold: NonNullable<AutoCompactState['restartHold']>,
  ): void {
    if (state.holdTtlTimer) {
      clearTimeout(state.holdTtlTimer);
      state.holdTtlTimer = undefined;
    }
    state.holdTtlTimer = setTimeout(
      () => this.onHoldTtlExpired(sessionId, expectedHold),
      AUTO_COMPACT_RESTART_HOLD_MAX_MS,
    );
    state.holdTtlTimer.unref?.();
  }

  /** TTL backstop terminal: drop the hold and re-arm from the last idle obs. */
  private onHoldTtlExpired(
    sessionId: string,
    expectedHold: NonNullable<AutoCompactState['restartHold']>,
  ): void {
    const state = this.states.get(sessionId);
    if (!state || state.restartHold !== expectedHold) return; // released or replaced
    this.clearRestartHold(state);
    const cached = state.lastObservation;
    if (cached?.idle) {
      try {
        // The cached observation may carry a stale workerGeneration (e.g. a
        // gen-1 idle cached before a gen-2 hold). Refresh it from the live
        // generation reader so the replayed arm's fire-time fence matches.
        const liveGeneration = cached.readCurrentWorkerGeneration?.();
        // R22 P2-3: the cached scalar threshold may predate a config change;
        // rebuild it from the live reader so the replay gates on the current
        // configuration instead of the stale snapshot (a lowered threshold must
        // not cancel a still-eligible compact). Percent has no scalar field —
        // readPercent() is a live closure preserved by the spread.
        const refreshed: AutoCompactObservation = {
          ...cached,
          ...(liveGeneration !== undefined ? { workerGeneration: liveGeneration } : {}),
          threshold: cached.readThreshold ? cached.readThreshold() : cached.threshold,
          ...(cached.readMaxTokens ? { maxTokens: cached.readMaxTokens() } : {}),
        };
        if (this.states.get(sessionId) !== state) return;
        this.observe(refreshed);
      } catch (error) {
        // Timer callbacks are daemon background work: never let a transient
        // store/config reader failure escape as an uncaught exception.
        cached.onError?.(error);
      }
    }
  }

  /**
   * Release a restart hold at the matching edge. `mode` selects the release
   * class; `ownerGeneration` must be at least the hold owner (a ready/settled
   * edge from the same or a newer incarnation; a stale older worker's release
   * is ignored). Within one worker generation the stable episode token must
   * match (a stale episode's edge cannot release the current episode's hold).
   * Across a newer worker generation (cold refork) the new worker supersedes
   * the old hold regardless of its worker-local episode counter. A hold
   * reclassified from a failed upgrade additionally rejects prompt_ready
   * edges until a new recovery episode's begin replaces it. Returns whether
   * a hold was cleared.
   */
  releaseArmHold(
    sessionId: string,
    mode: 'prompt_ready' | 'settled' = 'prompt_ready',
    ownerGeneration?: number,
    episodeToken?: number,
  ): boolean {
    const state = this.states.get(sessionId);
    const hold = state?.restartHold;
    if (!state || !hold || hold.releaseOn !== mode) return false;
    if (ownerGeneration !== undefined
      && hold.ownerGeneration !== undefined
      && ownerGeneration < hold.ownerGeneration) {
      return false;
    }
    const crossWorkerGeneration = ownerGeneration !== undefined
      && hold.ownerGeneration !== undefined
      && ownerGeneration !== hold.ownerGeneration;
    // R19 P2-1: a hold awaiting the worker's episode-bearing begin must not
    // be released by a same-generation edge in the gap — notably a queued
    // prompt_ready from the OLD CLI that arrived before the worker's
    // cli_restart_begin. The worker episode begin replaces the hold with
    // awaitWorkerEpisode=false; a cross-generation replacement ready still
    // supersedes (cold refork has no in-worker episode begin).
    if (!crossWorkerGeneration && hold.awaitWorkerEpisode) {
      return false;
    }
    // Episode equality is scoped to one worker generation inside the helper;
    // across a newer generation the replacement worker supersedes the old
    // worker-local episode tokens (cold refork, local counter restarted at 0).
    if (!this.episodeTokenMatchesHold(hold, ownerGeneration, episodeToken)) {
      return false;
    }
    // A hold reclassified from a failed upgrade bars the FAILED episode's own
    // prompt_ready within the same worker generation; a cross-generation
    // replacement is a fresh worker and clears the stale barrier.
    if (!crossWorkerGeneration && hold.recoveryAwaitNewEpisode) {
      return false;
    }
    this.clearRestartHold(state);
    return true;
  }

  /**
   * Authoritative rollback of a restart hold when the attempt failed BEFORE
   * any worker episode took effect — the synchronous start-failure catch and
   * the correlated `restart_result failed+untouched` receipt both route here.
   * Unlike {@link releaseArmHold}, this clears an `awaitWorkerEpisode` hold
   * (there will be no worker episode begin) subject only to the monotonic
   * owner fence. Worker-owned episode holds (`awaitWorkerEpisode !== true`,
   * e.g. an in-flight Codex upgrade with its own settled edge) are NEVER
   * touched by an unrelated daemon pre-effect abort (R20 review P2-2).
   * Returns whether a hold was cleared.
   */
  abortRestartHold(sessionId: string, ownerGeneration?: number): boolean {
    const state = this.states.get(sessionId);
    const hold = state?.restartHold;
    if (!state || !hold) return false;
    if (ownerGeneration !== undefined
      && hold.ownerGeneration !== undefined
      && ownerGeneration < hold.ownerGeneration) {
      return false;
    }
    if (hold.awaitWorkerEpisode !== true) return false;
    // If this daemon choke was a recovery attempt on top of a terminal-failed
    // upgrade hold, rolling back the untouched attempt must only exit the
    // await window and keep the failed-upgrade protection barrier intact.
    if (hold.recoveryAwaitNewEpisode) {
      hold.awaitWorkerEpisode = false;
      return false;
    }
    this.clearRestartHold(state);
    return true;
  }

  /**
   * Settle an awaiting daemon-choke hold when the restart attempt reached a
   * correlated terminal SUCCESS (`restart_result succeeded`). Some legitimate
   * paths never produce an episode-bearing `cli_restart_begin` that clears
   * `awaitWorkerEpisode`: legacy workers without that IPC, or a folded restart
   * merged into an existing episode with no new begin. The authoritative
   * success receipt closes the window. Worker-owned episode holds
   * (`awaitWorkerEpisode !== true`) are left to their matching ready/settled
   * edges. Returns whether a hold was cleared.
   */
  settleAwaitingRestartHold(sessionId: string, ownerGeneration?: number): boolean {
    const state = this.states.get(sessionId);
    const hold = state?.restartHold;
    if (!state || !hold) return false;
    if (ownerGeneration !== undefined
      && hold.ownerGeneration !== undefined
      && ownerGeneration < hold.ownerGeneration) {
      return false;
    }
    if (hold.awaitWorkerEpisode !== true) return false;
    this.clearRestartHold(state);
    return true;
  }

  private restartHoldActive(state: AutoCompactState): boolean {
    const hold = state.restartHold;
    if (!hold) return false;
    if (this.now() - hold.since > AUTO_COMPACT_RESTART_HOLD_MAX_MS) {
      this.clearRestartHold(state);
      return false;
    }
    return true;
  }

  /** An away-summary refusal is a deferral, not a spent compact attempt. Clear
   *  only that attempt; the next eligible observation re-arms the normal
   *  debounce. Other safe-composer refusals keep their cooldown. */
  defer(sessionId: string): void {
    const state = this.states.get(sessionId);
    if (state) state.lastAttemptAt = undefined;
  }

  /**
   * Tear down the pending check arm at a lifecycle boundary (busy edge,
   * `onWorkerExit` for a dead Node worker, `onCliExit` for a CLI restart inside
   * a live worker, or idle-sweep suspension). Unlike {@link cancel}, this keeps
   * the state entry and the dispatch-claimed `lastAttemptAt` cooldown: a
   * replacement worker/CLI that re-idles inside the 10-minute cooldown must
   * not dispatch a second compact. The next idle observation arms a fresh chain.
   *
   * When `ownerGeneration` is supplied (the exiting worker/CLI generation), the
   * teardown is generation-matched: if the coordinator still holds that
   * generation's arm it is torn down; if a replacement generation has already
   * re-armed, the token mismatches and the new chain is kept. This makes every
   * exit ordering safe without a `currentWorker` gate — including a superseded
   * worker's delayed exit arriving after the replacement is assigned but before
   * its first idle observation (state still belongs to the old arm), and the
   * same-generation CLI-restart case where the generation is deliberately
   * unchanged and the token matches the old CLI's arm.
   */
  cancelArm(sessionId: string, ownerGeneration?: number): void {
    const state = this.states.get(sessionId);
    if (!state) return;
    // Arm-timer ownership and hold ownership are independent: a teardown
    // token that mismatches the ARM's generation must not remove a newer arm
    // timer, but the same token may still clear a HOLD owned by that teardown
    // generation (e.g. old arm gen1 + gen2 hold + gen2 exit).
    const armOwnerMatches = ownerGeneration === undefined
      || state.generation === undefined
      || state.generation === ownerGeneration;
    if (armOwnerMatches) {
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = undefined;
      }
      state.attempt = 0;
      state.armToken += 1;
    }
    // A worker-level teardown (worker exit / sweep suspension / transfer
    // detach) ends a restart hold when the token is at least the hold owner;
    // a stale older worker's teardown must not clear a newer generation hold.
    if (state.restartHold) {
      const holdOwner = state.restartHold.ownerGeneration;
      const holdMatches = ownerGeneration === undefined
        || holdOwner === undefined
        || ownerGeneration >= holdOwner;
      if (holdMatches) this.clearRestartHold(state);
    }
  }

  private isArmCurrent(
    sessionId: string,
    state: AutoCompactState,
    expectedToken: number,
  ): boolean {
    return this.states.get(sessionId) === state
      && state.armToken === expectedToken
      && !state.timer
      && !this.restartHoldActive(state);
  }

  private scheduleCheck(
    input: AutoCompactObservation,
    state: AutoCompactState,
    delayMs: number,
    expectedToken: number,
  ): NodeJS.Timeout {
    const timer = setTimeout(() => {
      if (this.states.get(input.sessionId) !== state || state.armToken !== expectedToken) return;
      state.timer = undefined;
      this.runCheck(input, state, expectedToken);
    }, delayMs);
    timer.unref?.();
    return timer;
  }

  private runCheck(
    input: AutoCompactObservation,
    state: AutoCompactState,
    expectedToken: number,
  ): void {
    if (!this.isArmCurrent(input.sessionId, state, expectedToken)) return;
    state.attempt += 1;
    const attempt = state.attempt;
    const maxAttempts = 1 + this.retry.maxRetries;
    try {
      // Defense-in-depth generation fence: if this arm was armed by a worker
      // generation that has since been replaced through a lifecycle entry whose
      // teardown hook was missed (e.g. routing transfer), do not evaluate the
      // new generation's live gate or dispatch on the old arm. End the chain
      // without rescheduling; the new generation's own observations arm it.
      const currentGeneration = input.readCurrentWorkerGeneration?.();
      if (!this.isArmCurrent(input.sessionId, state, expectedToken)) return;
      if (state.generation !== undefined
        && currentGeneration !== undefined
        && currentGeneration !== state.generation) {
        input.onSkip?.({
          attempt,
          maxAttempts,
          reason: {
            kind: 'generation_superseded',
            armGeneration: state.generation,
            currentGeneration,
          },
          retryScheduled: false,
        });
        return;
      }
      const evaluation = evaluateAutoCompactFire({
        threshold: input.readThreshold(),
        percent: input.readPercent(),
        maxTokens: input.readMaxTokens ? input.readMaxTokens() : input.maxTokens,
        usedTokens: input.readUsedTokens?.(),
        eligible: input.eligible(),
        blockers: input.blockers?.(),
      });
      if (!this.isArmCurrent(input.sessionId, state, expectedToken)) return;
      if (evaluation.admitted) {
        // Claim the cooldown before dispatch. Even a rejected worker send must
        // not create a tight retry loop on every idle/status observation.
        state.lastAttemptAt = this.now();
        input.trigger(evaluation.threshold as number);
        return;
      }
      const canRetry = evaluation.retryable && attempt < maxAttempts;
      input.onSkip?.({
        attempt,
        maxAttempts,
        reason: evaluation.reason as AutoCompactSkipReason,
        retryScheduled: canRetry,
        retryDelayMs: canRetry ? this.retry.retryDelayMs : undefined,
      });
      if (canRetry && this.isArmCurrent(input.sessionId, state, expectedToken)) {
        // Single timer slot per session: the previous timer already fired and
        // cleared state.timer, so this is the only pending check in the chain.
        state.timer = this.scheduleCheck(input, state, this.retry.retryDelayMs, expectedToken);
      }
    } catch (error) {
      // Timer callbacks are daemon background work. Never let a transient
      // registry/store failure escape as an uncaught exception and terminate
      // the process. A read/gate failure ends this chain; a later healthy
      // observation arms a new one.
      input.onError?.(error);
    }
  }
}

export interface AutoCompactAwaySummaryDeferralState {
  awaySummaryPending?: boolean;
  autoCompactAwaySummaryDeferred?: boolean;
}

/** Reconcile a threshold refusal after the recap settles. The worker may have
 *  refused before its pending frame reached the daemon, so the false frame must
 *  clear the spent attempt and let THIS observation re-arm the debounce. */
export function reconcileAutoCompactAwaySummaryDeferral(
  state: AutoCompactAwaySummaryDeferralState,
  coordinator: Pick<AutoCompactCoordinator, 'defer'>,
  sessionId: string,
): void {
  if (!state.autoCompactAwaySummaryDeferred || state.awaySummaryPending) return;
  state.autoCompactAwaySummaryDeferred = undefined;
  coordinator.defer(sessionId);
}
