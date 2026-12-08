export interface SessionListMarkers {
  headless?: unknown;
  suspendedColdResume?: boolean;
  cliId?: unknown;
  lastCliInput?: unknown;
  adoptedFrom?: unknown;
  codexAppDispatchLedger?: readonly unknown[];
  /** Persisted per-session CLI launch selection (`state: 'pending'` before the
   *  worker forks and promotes the top-level `cliId`). A deliberate `/cli`
   *  choice or entry-agent selection is deferred user intent, not a disposable
   *  picker scratch, so prune/disposition/sweep must keep the row. */
  cliLaunchSnapshot?: unknown;
  createdAt?: string | number;
  lastMessageAt?: string | number;
  lastActivityAt?: string | number;
}

export type SessionListDisposition = 'keep' | 'prune_scratch';

/**
 * Cold-start grace window during which `botmux list` (and the daemon's `/prune`
 * route / offline prune) must never classify a row as a disposable scratch.
 *
 * A brand-new session writes its durable row to `sessions.db` before its forked
 * worker finishes spawning the CLI and persisting `pid`, `cliId`,
 * `lastCliInput`, or a backing pane. Pruning inside this window kills the live
 * booting session and drops the user's opening message.
 */
export const SCRATCH_PRUNE_GRACE_MS = 60_000;

function parseTimestampMs(value: string | number | undefined): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim().length > 0) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : undefined;
  }
  return undefined;
}

/**
 * True when the session row was created or had inbound activity within
 * `graceMs` of `nowMs`. Missing or unparseable timestamps return `false` so
 * legacy rows and minimal unit-test fixtures without timestamps stay
 * backward-compatible.
 */
export function isWithinScratchPruneGrace(
  session: Pick<SessionListMarkers, 'createdAt' | 'lastMessageAt' | 'lastActivityAt'>,
  nowMs: number = Date.now(),
  graceMs: number = SCRATCH_PRUNE_GRACE_MS,
): boolean {
  if (!Number.isFinite(nowMs) || graceMs <= 0) return false;
  let latestMs: number | undefined;
  for (const candidate of [
    parseTimestampMs(session.createdAt),
    parseTimestampMs(session.lastMessageAt),
    parseTimestampMs(session.lastActivityAt),
  ]) {
    if (candidate !== undefined && (latestMs === undefined || candidate > latestMs)) {
      latestMs = candidate;
    }
  }
  if (latestMs === undefined) return false;
  return nowMs - latestMs < graceMs;
}

/**
 * A "real" managed session is one that ever ran a CLI (frozen `cliId`), took a
 * turn (`lastCliInput`), or adopted a foreign process (`adoptedFrom`). Its CLI
 * transcript on disk is resumable, so the daemon can always cold-resume it and,
 * if the transcript is genuinely gone, fall back to a fresh session with a
 * user-visible notice — never a dead end. A row with none of these markers
 * never became a real CLI session (an unconfirmed /adopt picker, /help, an
 * abandoned /relay picker): it is a disposable scratch, safe to prune silently.
 *
 * This is the TRANSCRIPT-BACKED discriminator. The interactive picker's
 * wake/attach eligibility (`canWakeDormantBackendForAttach`) consumes it: a
 * pre-launch `/cli` selection (`cliLaunchSnapshot` pending) has no transcript
 * and no backend target, so it must NOT count as wakeable here. Maintenance
 * prune/sweep protection uses the broader {@link isPruneProtectedSession}.
 */
export function isRealManagedSession(session: SessionListMarkers): boolean {
  return !!(session.headless || session.cliId || session.lastCliInput || session.adoptedFrom);
}

/**
 * Rows an automatic scratch prune / stopped sweep must never close: the
 * transcript-backed managed sessions above PLUS rows carrying a persisted but
 * not-yet-launched CLI launch selection (`cliLaunchSnapshot`, e.g. a `/cli <id>`
 * chosen before the first business turn while the snapshot is still
 * `state: 'pending'` and the top-level `cliId` is not promoted). That snapshot
 * is deferred user intent (the same class `isRelayableRealSession` /
 * `isDisposableCommandScratch` in worker-pool already protect), not a disposable
 * picker scaffold.
 *
 * Deliberately broader than {@link isRealManagedSession}: list disposition,
 * the offline prune transaction, the host-overload stopped sweep and
 * `botmux delete stopped` use this; the picker wake path keeps the narrow
 * predicate.
 */
export function isPruneProtectedSession(session: SessionListMarkers): boolean {
  return isRealManagedSession(session) || !!session.cliLaunchSnapshot;
}

/**
 * Decide whether `botmux list` may auto-prune a non-adopt session whose
 * process/backing-session probes have already been evaluated by the caller.
 *
 * The invariant (shared with the server-side `isSessionStopped` sweep): a
 * missing pid/backing is NEVER, on its own, grounds to permanently close a real
 * managed session. Whether the CLI process merely exited, the idle-worker
 * sweeper reclaimed it (cap-suspend), or a whole-host reboot wiped every backing
 * pane at once, the on-disk transcript is still resumable — so the row is kept
 * dormant and cold-resumes on the next message. `list` is a READ command and
 * must not double as a destructive sweep that undoes what restore just kept.
 *
 * Only two things are pruned: a deliberate cap-suspension is redundant to keep
 * distinct here (already `keep` via the marker below), and a disposable scratch
 * that never became a real CLI session is closed silently. Explicit teardown
 * (`botmux delete <id>` / `delete stopped` / `/close`) is a separate, intended
 * path and is unaffected.
 */
export function sessionListDisposition(
  session: SessionListMarkers,
  runtime: { hasPid: boolean; hasBackingSession: boolean },
  nowMs: number = Date.now(),
): SessionListDisposition {
  if (runtime.hasPid || runtime.hasBackingSession) return 'keep';
  if (session.suspendedColdResume === true) return 'keep';
  // PR #597: a Codex App session with an in-flight dispatch ledger is kept even
  // before it qualifies as a "real managed" session below — the accepted→
  // prepared→settled FIFO is the authoritative in-flight-turn signal and must
  // beat the generic prune so a mid-dispatch owner is never abandoned.
  if ((session.codexAppDispatchLedger?.length ?? 0) > 0) return 'keep';
  // A real managed session with neither a live pid nor a surviving backing pane
  // is dormant, not a zombie: keep it for lazy cold-resume instead of pruning.
  // This is the host-reboot fix — `restoreActiveSessions` keeps these rows, and
  // a subsequent `botmux list` must not re-close them (the co-tenant-poisoned
  // "is the backing gone?" signal is no longer a close trigger anywhere).
  if (isPruneProtectedSession(session)) return 'keep';
  // Cold-start grace: a brand-new or recently active row may still be booting
  // its worker and CLI before pid/backing/cliId/lastCliInput are persisted.
  if (isWithinScratchPruneGrace(session, nowMs)) return 'keep';
  return 'prune_scratch';
}

export function isColdResumeDormant(session: SessionListMarkers): boolean {
  return session.suspendedColdResume === true;
}
