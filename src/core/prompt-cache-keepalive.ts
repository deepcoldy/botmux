import { InternalParentWaitStore } from './internal-parent-wait.js';
/**
 * Daemon side of the Claude Code prompt-cache keep-alive (policy and decision
 * rules live in services/prompt-cache-policy.ts).
 *
 * The daemon's 60s idle sweep asks, per live session, whether a keep-alive is
 * due; if so it sends the worker a `prompt_cache_keepalive` with the one-line
 * prompt. The worker types it into the idle CLI with no botmux turn identity
 * (so no reply card, reaction or final delivery is attributed to it) and acks.
 *
 * The keep-alive's own working→idle edge must not look like user activity: it
 * would restart the per-bot idle-suspend clock and reset the ping budget. So the
 * screen-status hook below recognises an in-flight keep-alive and restores the
 * idle stretch's original `idleSinceAt`; any other busy edge ends the stretch.
 * Its idle→busy edge is not a new round either: worker-pool leaves
 * `busySinceAt` unset for it, so a raised hand or a manual board column
 * survives the ping.
 */
import type { DaemonSession } from './types.js';
import type { BotConfig } from '../bot-registry.js';
import { readGlobalConfig } from '../global-config.js';
import {
  classifyStatuslineClaudeSession,
  readStatuslineSnapshot,
  type StatuslineClaudeSessionIdentity,
} from '../services/statusline-snapshot.js';
import { dashboardEventBus } from './dashboard-events.js';
import { BUSY_RUNTIME_STATUSES } from './session-task-status.js';
import { hasBackgroundActivity } from './background-activity.js';
import {
  KEEPALIVE_IN_FLIGHT_STALE_MS,
  buildPromptCacheKeepalivePrompt,
  decidePromptCacheKeepalive,
  resolvePromptCachePolicy,
  type PromptCacheTtl,
  type ResolvedPromptCachePolicy,
} from '../services/prompt-cache-policy.js';

/** Backends whose CLI runs in a local pane the worker can type into AND whose
 *  viewport the worker treats as authoritative (zmx can carry stale scrollback,
 *  so the keep-alive write gate could not trust it). */
const LOCAL_BACKENDS = new Set(['tmux', 'herdr', 'zellij', 'hc']);

export function botPromptCachePolicy(bot: Pick<BotConfig, 'promptCache'>): ResolvedPromptCachePolicy {
  return resolvePromptCachePolicy(readGlobalConfig().promptCache, bot.promptCache);
}

export function resolvedPromptCacheTtl(bot: Pick<BotConfig, 'promptCache'>): PromptCacheTtl | undefined {
  return botPromptCachePolicy(bot).ttl;
}

/** Why a session can never take a keep-alive right now; undefined = eligible. */
export function promptCacheKeepaliveIneligibility(ds: DaemonSession): string | undefined {
  const init = ds.initConfig;
  if (!ds.worker || ds.worker.killed || !ds.workerReady) return 'no_worker';
  if (!init || init.cliId !== 'claude-code') return 'not_claude_code';
  if (init.adoptMode) return 'adopted';
  // Zero-prompt sessions carry no botmux system prompt, so the model has no
  // reason to honour BOTMUX_NOTHING_TO_SEND, and their local-turn finals are
  // forwarded to the chat: a keep-alive could post into the topic.
  if (init.promptInjection === 'none') return 'zero_prompt';
  if (!LOCAL_BACKENDS.has(init.backendType)) return 'remote_backend';
  if (ds.lastScreenStatus !== 'idle') return 'not_idle';
  // Background tasks report back into the conversation on their own; a
  // keep-alive turn would only interleave with them. The zero-count cotHold
  // channel covers a bounded Monitor / suppressed monitor wake.
  if (hasBackgroundActivity(ds)) return 'background_tasks';
  // A failed turn waits for the provider and its continuation refreshes the
  // cache. A keep-alive turn finishing in that wait would read as someone
  // taking over in the web terminal, and cancel the continuation.
  if (ds.session.ordinaryTurnRecovery?.status === 'backoff') return 'recovery_wait';
  return undefined;
}

/** Context size from the Claude Code statusline snapshot; undefined when absent/stale.
 *  Returns 0 on an explicit empty/reset context (`contextEmpty` or a rotated `/clear` session
 *  whose placeholder-zero frame no longer matches the previous native session) so callers like
 *  idle auto-compact do not fall through to a stale pre-`/clear` transcript. */
export function statuslineContextTokens(
  dataDir: string,
  sessionId: string,
  now: number,
  opts?: { claudeSession?: StatuslineClaudeSessionIdentity },
): number | undefined {
  const snap = readStatuslineSnapshot(dataDir, sessionId, { now });
  if (!snap) return undefined;
  if (snap.contextEmpty) return 0;
  if (snap.contextUsedTokens !== undefined && snap.contextUsedTokens > 0) return snap.contextUsedTokens;
  if (snap.contextPercent !== undefined && snap.contextWindowTokens !== undefined) {
    return Math.round(snap.contextPercent * snap.contextWindowTokens / 100);
  }
  if (
    snap.contextPlaceholderZero
    && opts?.claudeSession
    && classifyStatuslineClaudeSession(snap, opts.claudeSession) === 'mismatch'
  ) {
    return 0;
  }
  return undefined;
}

export interface PromptCacheKeepaliveSweepOptions {
  bot: Pick<BotConfig, 'promptCache'>;
  dataDir: string;
  /** Deliver the IPC; false when the worker is gone / mid-transfer. */
  send(ds: DaemonSession, text: string): boolean;
  log(message: string): void;
  now?: Date;
}

/** One sweep over a bot's sessions. Returns how many keep-alives were sent. */
export function runPromptCacheKeepaliveSweep(
  sessions: Iterable<DaemonSession>,
  opts: PromptCacheKeepaliveSweepOptions,
): number {
  const policy = botPromptCachePolicy(opts.bot);
  if (!policy.keepalive.enabled) return 0;
  const date = opts.now ?? new Date();
  const now = date.getTime();
  const minuteOfDay = date.getHours() * 60 + date.getMinutes();
  let sent = 0;
  // A corrupt wait record makes the directory scan throw before the process-local
  // index is installed. Without sharing that failure across this sweep, every
  // session would re-run the same synchronous readdir/parse for its own check.
  // Skip the rest of this round after the first failure; the next timer retries.
  let waitRecordsUnreadable = false;
  for (const ds of sessions) {
    if (waitRecordsUnreadable) continue;
    let waiting: boolean;
    try {
      waiting = new InternalParentWaitStore(opts.dataDir).sessionWaiting(ds.larkAppId, ds.session.sessionId);
    } catch (error) {
      waitRecordsUnreadable = true;
      opts.log(`[prompt-cache] internal wait records unreadable this round; skipping keep-alive: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (waiting) continue;
    if (promptCacheKeepaliveIneligibility(ds)) continue;
    const sessionId = ds.session.sessionId;
    const verdict = decidePromptCacheKeepalive(policy, {
      now,
      minuteOfDay,
      idleSinceAt: ds.idleSinceAt,
      state: ds.promptCacheKeepalive,
      contextTokens: statuslineContextTokens(opts.dataDir, sessionId, now),
    });
    if (!verdict.due) continue;
    const text = buildPromptCacheKeepalivePrompt(ds.initConfig?.locale);
    const workerGeneration = ds.workerGeneration;
    if (!opts.send(ds, text)) continue;
    const state = ds.promptCacheKeepalive ?? { pings: 0, idleSinceAt: ds.idleSinceAt! };
    ds.promptCacheKeepalive = { ...state, inFlightSince: now, inFlightWorkerGeneration: workerGeneration };
    sent += 1;
    opts.log(
      `[prompt-cache] keep-alive ${state.pings + 1}/${policy.keepalive.maxPings} → ${sessionId.slice(0, 8)} `
      + `(idle ${Math.round((now - (state.lastPingAt ?? state.idleSinceAt)) / 60_000)}m, ttl ${policy.ttl ?? 'cli-default'})`,
    );
  }
  return sent;
}

/** Worker ack: the prompt was queued into the CLI (counts) or refused (retry
 *  on a later sweep while the cache is still alive). */
export function notePromptCacheKeepaliveResult(ds: DaemonSession, injected: boolean): void {
  const state = ds.promptCacheKeepalive;
  if (!state || state.inFlightSince === undefined) return;
  if (injected) {
    ds.promptCacheKeepalive = { ...state, pings: state.pings + 1, lastPingAt: state.inFlightSince };
  } else {
    const { inFlightSince: _dropped, ...rest } = state;
    ds.promptCacheKeepalive = rest.pings === 0 && rest.lastPingAt === undefined ? undefined : rest;
  }
}

/** A keep-alive prompt was typed and its busy period has not ended yet. */
export function promptCacheKeepaliveInFlight(ds: DaemonSession, now = Date.now()): boolean {
  const state = ds.promptCacheKeepalive;
  // The sweep still observes its cooldown if delivery was never acknowledged.
  // Only the receiving worker can attribute a busy screen to that ping.
  return state?.inFlightSince !== undefined && state.inFlightWorkerGeneration === ds.workerGeneration
    && now - state.inFlightSince < KEEPALIVE_IN_FLIGHT_STALE_MS;
}

/** A replacement worker proved it reattached the same persistent CLI, so the
 *  keep-alive that CLI is still running belongs to this worker generation too.
 *  Without this evidence the generation fence stays in force: a cold-spawned
 *  CLI's real work must not inherit the previous CLI's in-flight marker. */
export function notePromptCacheKeepalivePersistentReattach(
  ds: DaemonSession,
  persistentReattach: boolean | undefined,
): void {
  if (!persistentReattach) return;
  const state = ds.promptCacheKeepalive;
  if (!state || state.inFlightSince === undefined || state.inFlightWorkerGeneration === ds.workerGeneration) return;
  ds.promptCacheKeepalive = { ...state, inFlightWorkerGeneration: ds.workerGeneration };
}

/**
 * A real turn started: the idle stretch (and its ping budget) is over. A busy
 * screen without `busySinceAt` is a keep-alive's busy period (or one the worker
 * refused to type into); it now belongs to the real turn, so stamp it here
 * instead of waiting for the next screen update.
 */
export function resetPromptCacheKeepalive(ds: DaemonSession, now = Date.now()): void {
  ds.promptCacheKeepalive = undefined;
  if (ds.busySinceAt !== undefined || !BUSY_RUNTIME_STATUSES.has(ds.lastScreenStatus ?? '')) return;
  ds.busySinceAt = now;
  dashboardEventBus.publish({
    type: 'session.update',
    body: { sessionId: ds.session.sessionId, patch: { busySinceAt: now } },
  });
}

/**
 * A botmux turn is starting: it ends the idle stretch the keep-alive was
 * extending. Except an unattended maintenance write (auto / idle /compact):
 * the worker may still refuse it before typing anything, and resetting here
 * would make the keep-alive fire again at once over a stretch nothing
 * touched. If it does run, its busy edge ends the stretch in
 * notePromptCacheKeepaliveScreenStatus. With a keep-alive in flight it resets
 * as before: that busy edge would otherwise be taken for the keep-alive's.
 */
export function notePromptCacheKeepaliveTurnStarted(
  ds: DaemonSession,
  opts: { unattended?: boolean } = {},
  now = Date.now(),
): void {
  if (opts.unattended && !promptCacheKeepaliveInFlight(ds, now)) return;
  resetPromptCacheKeepalive(ds, now);
}

/**
 * Screen-status hook, called right after `ds.lastScreenStatus` changes and the
 * idle stamp has been applied. A keep-alive in flight keeps the stretch alive
 * across its own busy period and gets the original idle start restored on its
 * idle edge; any other busy edge means real activity and ends the stretch.
 */
export function notePromptCacheKeepaliveScreenStatus(
  ds: DaemonSession,
  prev: DaemonSession['lastScreenStatus'],
  now = Date.now(),
): void {
  const state = ds.promptCacheKeepalive;
  if (!state || prev === ds.lastScreenStatus) return;
  if (!promptCacheKeepaliveInFlight(ds, now)) {
    if (ds.lastScreenStatus !== 'idle') ds.promptCacheKeepalive = undefined;
    return;
  }
  if (ds.lastScreenStatus === 'idle') {
    ds.idleSinceAt = state.idleSinceAt;
    const { inFlightSince: _done, ...rest } = state;
    ds.promptCacheKeepalive = rest;
  }
}
