import { compareClaudeTranscriptActivity, type ClaudeTranscriptActivity } from './claude-transcript-activity.js';

/**
 * Pure rotation-policy gate for the Claude bridge watcher.
 *
 * Lives outside `worker.ts` so tests can import without dragging worker-level
 * fs / IPC side-effects.
 */

export type PidFollowResult = 'unavailable' | 'same' | 'switched';

/**
 * Decide whether `bridgeIngest` should fall through to the directory-mtime
 * `maybeFollowQuietRotation` heuristic this tick.
 *
 * Inputs:
 *   - `pidFollow`: result of the authoritative pid-state probe
 *     (`maybeFollowSessionRotationViaPid`). `'switched'` means it already
 *     moved us; `'same'` means the pid file's `sessionId` matches our
 *     current path; `'unavailable'` means the pid file was unreadable
 *     (non-Linux, no `~/.claude/sessions/<pid>.json`, validation failure).
 *   - `switched`: whether ANY earlier rotation step (pid resolver OR
 *     fingerprint fallback) already moved the watcher this tick.
 *
 * Returns true only when there was no earlier switch AND the pid resolver
 * gave no opinion.
 *
 * Trade-off: pid resolver `'same'` is NOT proof that no rotation happened
 * — Claude Code 2.1.123 writes `sessionId` ONCE at process start and the
 * in-pane `/clear` path does not refresh it. We still skip the mtime
 * heuristic on `'same'` because the alternative is sibling-pane hijack:
 * any other Claude pane in the same cwd gets a busier jsonl and the
 * heuristic picks it. The cost is that a pure-local `/clear` with no
 * pending Lark turn won't auto-follow until the user sends a Lark
 * message (which arms fingerprint fallback). The Lark-message path is
 * the dominant /clear recovery flow in practice; sibling-pane
 * corruption would silently break every multi-pane adopt setup.
 *
 * `--resume` is a fresh spawn and rewrites the pid file's sessionId, so
 * it surfaces here as `'switched'`, not `'same'` — it's not affected by
 * this gate.
 */
export function shouldRunQuietRotation(
  pidFollow: PidFollowResult,
  switched: boolean,
): boolean {
  if (switched) return false;
  return pidFollow === 'unavailable';
}

// ─── Pid-resolver pull-back suppression ────────────────────────────────────

export interface PidResolverPullbackInput {
  /** sessionId reported by the pid file this tick. */
  resolvedCliSessionId: string;
  /** The pid file's full jsonl path (derived from sessionId + cwd). */
  resolvedPath: string;
  /** Current bridge jsonl path. */
  currentBridgeJsonlPath: string | undefined;
  /** Current and candidate file activity, when the caller can stat them. Used
   *  only for duplicate paths of the SAME session id; a native session rotation
   *  must never be held back merely because its target has less history. */
  currentBridgeActivity?: ClaudeTranscriptActivity | null;
  resolvedActivity?: ClaudeTranscriptActivity | null;
  /** Sid recorded as "stale" by the fingerprint fallback the last time it
   *  accepted a candidate the pid file disagreed about. Undefined when no
   *  fingerprint accept has overridden the pid file. */
  stalePidStateSessionId: string | undefined;
}

export interface PidResolverPullbackDecision {
  /** True ⇒ pid resolver should report 'same' rather than rotate the
   *  watcher back to `resolvedPath`. */
  suppress: boolean;
  /** True ⇒ caller should clear `stalePidStateSessionId`: a fresh sid
   *  (different from the stale one) appeared in the pid file, meaning a
   *  real rotation has happened (`--resume` / fresh spawn) and the prior
   *  fingerprint accept is no longer relevant. */
  clearStale: boolean;
}

/**
 * Decide whether the pid resolver should pull the watcher back to a path
 * that disagrees with the current bridgeJsonlPath, given the worker's
 * staleness bookkeeping.
 *
 * Rules:
 * - The current path is the SAME sid and strictly more active than the
 *   candidate ⇒ suppress: duplicate buckets left by cwd/worktree restores must
 *   not pull a growing transcript back to a frozen copy. Exact ties are not
 *   suppressed, so the resolver's cwd tie-break can still heal a wrong bucket.
 * - No `stalePidStateSessionId` recorded ⇒ otherwise honour pid resolver.
 * - Recorded sid matches pid file's current sid ⇒ suppress: this is the
 *   spawn-time sid that fingerprint fallback already overrode for an
 *   in-pane /clear that pid file can't see.
 * - Recorded sid differs from pid file's current sid ⇒ a NEW rotation has
 *   happened (`--resume` / fresh spawn / Claude restart with new pid file
 *   contents). Clear the stale flag and let pid resolver switch normally.
 */
export function evaluatePidResolverPullback(
  input: PidResolverPullbackInput,
): PidResolverPullbackDecision {
  const clearStale = input.stalePidStateSessionId !== undefined
    && input.resolvedCliSessionId !== input.stalePidStateSessionId;
  const currentSid = input.currentBridgeJsonlPath
    ? sessionIdFromJsonlPath(input.currentBridgeJsonlPath)
    : '';
  if (
    currentSid === input.resolvedCliSessionId
    && input.currentBridgeActivity
    && (!input.resolvedActivity
      || compareClaudeTranscriptActivity(input.currentBridgeActivity, input.resolvedActivity) > 0)
  ) {
    return { suppress: true, clearStale };
  }
  if (input.stalePidStateSessionId === undefined) {
    return { suppress: false, clearStale: false };
  }
  if (input.resolvedCliSessionId === input.stalePidStateSessionId) {
    return { suppress: true, clearStale: false };
  }
  return { suppress: false, clearStale: true };
}

// ─── Pid-state switch history cutoff ───────────────────────────────────────

/** Skew allowed between a Lark mark and Claude's write of that user line —
 *  the same bound the fingerprint switch scans and splits with. */
export const PENDING_MARK_SKEW_MS = 5_000;

export interface PidRotationCutoffInput {
  /** Last moment the bridge's current path was confirmed: bridge attach, the
   *  previous switch, or a pid-resolver tick that reported `'same'`. */
  confirmedAtMs: number;
  /** Mark times of Lark turns whose user line has not been read yet. */
  unstartedMarkTimesMs: readonly number[];
}

/**
 * Where a pid-state switch splits the transcript it moves onto: events at or
 * before the returned time are absorbed as history, later ones are ingested.
 *
 * The pid-state record names the transcript Claude writes NOW, not since when.
 * The last confirmation of the previous path bounds that from below: whatever
 * was written after it may belong to a turn the bridge has not read; whatever
 * was written before was read from the previous path or predates this worker.
 * The target is often not a new file — an in-pane `/resume` returns to an old
 * conversation, and a daemon restart that missed a `/clear` finds hours of
 * turns in the post-clear file — so reading it from offset 0 would replay them.
 *
 * A Lark mark still waiting for its user line pulls the cutoff earlier so that
 * line stays live (strictly older than the fingerprint scan's floor).
 */
export function pidRotationHistoryCutoffMs(input: PidRotationCutoffInput): number {
  let cutoff = input.confirmedAtMs;
  for (const markMs of input.unstartedMarkTimesMs) {
    cutoff = Math.min(cutoff, markMs - PENDING_MARK_SKEW_MS - 1);
  }
  return cutoff;
}

// ─── Recording the conversation Claude moved to ────────────────────────────

export interface PidStateSessionRecordInput {
  /** Session id Claude's pid-state record names, for the transcript the bridge
   *  reads now. */
  observedSessionId: string;
  /** What a cold start would resume: the recorded CLI session id, else the
   *  botmux session id the CLI was launched with. */
  resumeSessionId: string;
  /** An adopted CLI: botmux never relaunches it (the session closes when its
   *  pane goes away), so there is no resume target to keep current. */
  adopted: boolean;
  /** Whether the observed session's transcript holds a conversation
   *  `--resume` can open. Reads the file, so it is asked last. */
  transcriptResumable: () => boolean;
}

/**
 * Should the worker record the session id Claude's pid-state record names as
 * the one to resume?
 *
 * Claude 2.1.305+ rewrites `sessions/<pid>.json` the moment it moves to
 * another conversation — `/clear`, an in-pane `/resume`, `/branch` (`/compact`
 * stays in the same one). Otherwise the id is reported only around a Lark
 * message's submit, so after a `/clear` followed by local turns alone the next
 * cold start (`--resume <recorded id>`) brought back the conversation the user
 * had just cleared.
 *
 * Only once its transcript holds a conversation: `--resume` of an id without
 * one makes Claude exit ("No conversation found"). A `--fork-session` launch
 * names its new id before the file exists, and the file starts out as a few
 * metadata records before the conversation lands in it (2.1.308). Until then
 * the recorded id stays what it was — which is what the next start resumes, or
 * forks from again.
 */
export function shouldRecordPidStateSessionId(input: PidStateSessionRecordInput): boolean {
  if (input.adopted || input.observedSessionId === input.resumeSessionId) return false;
  return input.transcriptResumable();
}

// ─── Two-phase fingerprint-fallback decision ───────────────────────────────

/** UUID-shaped Claude jsonl filename (sessionId.jsonl). Duplicated from
 *  `src/adapters/cli/claude-code.ts:SESSION_UUID_RE` to keep this module
 *  free of adapter imports. Keep the two patterns in sync; both gate
 *  trust-set membership and fingerprint-fallback candidate eligibility. */
export const SESSION_ID_FILENAME_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Extract the sessionId portion of a `<sid>.jsonl` path (basename minus
 *  the `.jsonl` extension). Returns the empty string when the path lacks
 *  the expected suffix; callers should treat that as "untrusted". */
export function sessionIdFromJsonlPath(path: string): string {
  const base = path.split('/').pop() ?? '';
  return base.endsWith('.jsonl') ? base.slice(0, -'.jsonl'.length) : '';
}

export interface FingerprintSwitchInput {
  /** Substring fingerprint to feed Phase 1's scanner. Required. */
  contentFingerprint: string;
  /** Full normalised content of the Lark turn. Phase 2 (unknown-sid
   *  exact-content recovery) is skipped when this is missing or empty —
   *  short content can't anchor a recovery without ambiguity. */
  contentNormalized?: string;
  /** Trust set populated from initial attach, pid resolver hits, fd probes. */
  knownSessionIds: ReadonlySet<string>;
  /** Known ids this CLI's own pid state or open files proved it writes. A
   *  known id NOT in here (the spawn-time guess, or one taken by a fingerprint
   *  switch) is dropped by Phase 1 once another live botmux session claims it:
   *  a fork child starts on its parent's id, and one wrong switch must not
   *  keep pulling the bridge back. Omitted: every known id counts as proven. */
  cliProvenSessionIds?: ReadonlySet<string>;
  /** Reads the native session ids owned by OTHER live botmux sessions on this
   *  machine. Read at most once, and only when a candidate needs it. When one
   *  broadcast reaches several topics, each sibling's transcript is an
   *  exact-content match; adopting one binds this turn to the wrong
   *  conversation. A sibling's id after its own `/clear` may not be published
   *  yet, so an unclaimed match next to a claimed one is still ambiguous. */
  readForeignSessionIds?: () => ReadonlySet<string>;
  /** Phase 1 scanner: substring fingerprint search. Caller wires it to
   *  `findJsonlContainingFingerprint`; this helper only sees the result. */
  findSubstring: (acceptCandidate: (path: string) => boolean) => string | null;
  /** Phase 2 scanner: exact-content search returning ALL matches in
   *  mtime-descending order. Caller wires it to
   *  `findJsonlsContainingExactContent`. */
  findExact: (acceptCandidate: (path: string) => boolean) => string[];
  /** Current pinned path and an optional ALL-matches scanner for the same sid
   *  across sibling project buckets. Cross-bucket recovery is deliberately
   *  narrower than Phase 1: a sid is not a path-level ownership proof, so a
   *  foreign-owned sid disables it and multiple matches need a unique activity
   *  winner. */
  currentPath?: string;
  findSameSidAcrossProjects?: (acceptCandidate: (path: string) => boolean) => string[];
  readActivity?: (path: string) => ClaudeTranscriptActivity | null;
}

/** Native Claude session ids owned by OTHER active botmux sessions: their
 *  botmux session id (Claude is spawned with it), the CLI session id they last
 *  published, and the id of the pane they adopted. An id a session has not
 *  published yet is not here.
 *
 *  Known over-inclusion, deliberately kept: while a fork child's first spawn
 *  is pending (`Session.pendingForkSession`), its published `cliSessionId` is
 *  the PARENT's native id — the child resumes it and forks forward. From the
 *  parent's row that id then looks foreign. The damage cannot reach a switch:
 *  both scanners exclude the bridge's current path, which is the parent's own
 *  file, and once the child's fd probes prove its own new id the borrowed id
 *  stops mattering. The only effect is that a parent ALREADY switched off its
 *  file cannot be pulled back to it during that window, which is the intended
 *  "one wrong switch must not stick" behaviour. Skipping the borrowed id would
 *  require this helper to know about `pendingForkSession` and would let two
 *  live CLIs follow the same transcript again. */
export function foreignNativeSessionIds(
  sessions: Iterable<{ sessionId: string; status?: string; cliSessionId?: string; adoptedFrom?: { sessionId?: string } }>,
  ownSessionId: string | undefined,
): Set<string> {
  const ids = new Set<string>();
  // Without our own id every row would look foreign, our own included.
  if (!ownSessionId) return ids;
  for (const session of sessions) {
    if (session.status !== 'active' || session.sessionId === ownSessionId) continue;
    ids.add(session.sessionId);
    if (session.cliSessionId) ids.add(session.cliSessionId);
    // An adopted pane's Claude id: such rows do not publish cliSessionId.
    if (session.adoptedFrom?.sessionId) ids.add(session.adoptedFrom.sessionId);
  }
  return ids;
}

export type FingerprintSwitchDecision =
  | { action: 'switch'; path: string; reason: 'known-sid-substring' | 'unknown-sid-exact' | 'same-sid-cross-project' }
  | { action: 'abstain'; reason: 'multiple-unknown-exact' | 'beside-other-session' | 'ambiguous-same-sid-buckets'; candidates: string[] }
  | { action: 'no-match' };

/**
 * Two-phase candidate selection for the bridge fingerprint fallback.
 *
 * Phase 1 (known-sid substring): the cheap path. Run the substring
 * fingerprint scanner with an acceptCandidate predicate that requires
 * `(UUID-shaped sid) AND (sid in knownSessionIds)`. Sibling panes are
 * UUID-shaped but not in our trust set — their fingerprint hits are
 * rejected. UUID gate also blocks accidental non-Claude jsonls.
 *
 * Phase 2 (unknown-sid exact-content recovery): only runs when
 * `contentNormalized` is non-empty. Fires when Phase 1 found no match,
 * which is the worst-case in-pane `/clear` scenario where the new sid
 * never reaches our trust set (pid file lags, fd probe missed the open
 * window). Run the exact-content scanner with predicate
 * `(UUID-shaped sid) AND (sid NOT in knownSessionIds)`, then sets aside
 * files owned by another live botmux session. Decision:
 *   - 0 matches → no-match
 *   - 1 match  → switch (the post-/clear file we couldn't otherwise see)
 *   - ≥2 matches → abstain; multiple untrusted files normalise to the
 *     same Lark content, so we cannot pick one without further evidence.
 *     Caller is expected to log and surface a diagnostic.
 *
 * Pure: never touches fs / IPC / module state. Tests inject fakes for
 * `findSubstring` and `findExact` to exercise every branch.
 */
export function decideFingerprintSwitch(
  input: FingerprintSwitchInput,
): FingerprintSwitchDecision {
  let foreign: ReadonlySet<string> | undefined;
  const isForeign = (sid: string): boolean =>
    (foreign ??= input.readForeignSessionIds?.() ?? new Set<string>()).has(sid);
  const matchedKnown = input.findSubstring((path) => {
    const sid = sessionIdFromJsonlPath(path);
    return SESSION_ID_FILENAME_RE.test(sid) && input.knownSessionIds.has(sid)
      && (!input.cliProvenSessionIds || input.cliProvenSessionIds.has(sid) || !isForeign(sid));
  });
  if (matchedKnown) {
    return { action: 'switch', path: matchedKnown, reason: 'known-sid-substring' };
  }
  const exact = input.contentNormalized
    ? input.findExact((path) => {
        const sid = sessionIdFromJsonlPath(path);
        return SESSION_ID_FILENAME_RE.test(sid) && !input.knownSessionIds.has(sid);
      })
    : [];
  if (exact.length > 0) {
    const unclaimed = exact.filter(path => !isForeign(sessionIdFromJsonlPath(path)));
    if (unclaimed.length === 0) return { action: 'no-match' };
    if (unclaimed.length < exact.length) {
      return { action: 'abstain', reason: 'beside-other-session', candidates: exact };
    }
    if (exact.length > 1) {
      return { action: 'abstain', reason: 'multiple-unknown-exact', candidates: exact };
    }
    return { action: 'switch', path: exact[0], reason: 'unknown-sid-exact' };
  }

  // Phase 3: a pending line can prove that a duplicate of the CURRENT sid in
  // another bucket is live, but it cannot prove that sid belongs only to this
  // botmux session. Refuse the whole cross-bucket path when another live
  // session claims it; cliProvenSessionIds intentionally does not override that
  // boundary here. Multiple copies require one strict activity winner.
  const currentSid = input.currentPath ? sessionIdFromJsonlPath(input.currentPath) : '';
  if (!input.findSameSidAcrossProjects || !SESSION_ID_FILENAME_RE.test(currentSid)) {
    return { action: 'no-match' };
  }
  const candidates = input.findSameSidAcrossProjects(path => {
    const sid = sessionIdFromJsonlPath(path);
    return sid === currentSid && path !== input.currentPath;
  }).filter(path => sessionIdFromJsonlPath(path) === currentSid && path !== input.currentPath);
  if (candidates.length === 0 || isForeign(currentSid)) return { action: 'no-match' };
  if (candidates.length === 1) {
    return { action: 'switch', path: candidates[0]!, reason: 'same-sid-cross-project' };
  }
  const withActivity = candidates.flatMap(path => {
    const activity = input.readActivity?.(path);
    return activity ? [{ path, activity }] : [];
  }).sort((a, b) => compareClaudeTranscriptActivity(b.activity, a.activity) || a.path.localeCompare(b.path));
  if (withActivity.length === 0) return { action: 'no-match' };
  if (withActivity.length > 1
    && compareClaudeTranscriptActivity(withActivity[0]!.activity, withActivity[1]!.activity) === 0) {
    return { action: 'abstain', reason: 'ambiguous-same-sid-buckets', candidates };
  }
  return { action: 'switch', path: withActivity[0]!.path, reason: 'same-sid-cross-project' };
}

// ─── Absent-baseline self-heal ─────────────────────────────────────────────

export interface AbsentBaselineHealInput {
  /** Whether the bridge has already completed baseline (gate already open). */
  baselineDone: boolean;
  /** Whether a `bridgeJsonlPath` is currently pinned. */
  hasJsonlPath: boolean;
  /** Whether that pinned path currently exists on disk. */
  jsonlFileExists: boolean;
}

/**
 * Decide whether a pending Lark turn arriving against a not-yet-baselined
 * bridge should SELF-HEAL by arming fresh-empty readiness, instead of being
 * dropped with "baseline not ready".
 *
 * Background: in `baseline-existing` (resume / restart-restore) mode the
 * worker pins `bridgeJsonlPath` to `<sessionId>.jsonl` and waits for that
 * file to appear before baselining. If Claude wrote its transcript under a
 * DIFFERENT sessionId than the one we guessed — `--session-id` not honoured,
 * a stale resume id, or an /adopt sid persisted as the botmux sid — the
 * guessed file never appears, `baselineDone` stays false forever, and every
 * turn is dropped ("baseline not ready"). The bridge is then permanently
 * stuck on a path that does not exist (the user-reported "message went into
 * the PTY but final_output was never attributed" symptom). The pid-state
 * resolver that would normally correct this needs a live CLI pid, which is
 * often missing on restart-restore — so the only recovery path that still
 * works is the exact-content fingerprint scan, and IT is starved because no
 * turn is ever marked.
 *
 * An ABSENT file has no prior history to absorb, so it is safe to declare
 * fresh-empty readiness (offset 0, baseline done) here: the pending turn
 * then gets marked, which arms the per-tick exact-content fingerprint
 * recovery (`decideFingerprintSwitch`) to discover the jsonl Claude actually
 * appended this message to and switch the bridge onto it — no dependence on
 * Claude's internal pid-state / tasks files, so it is Claude-version-robust.
 *
 * Returns true ONLY when baseline isn't done, a path is pinned, and that
 * path is absent. When the file EXISTS (the genuine slow-resume-with-history
 * case), this returns false so normal lazy-baseline runs instead and prior
 * turns are absorbed rather than re-emitted.
 */
export function shouldHealAbsentBaseline(input: AbsentBaselineHealInput): boolean {
  if (input.baselineDone) return false;
  if (!input.hasJsonlPath) return false;
  return !input.jsonlFileExists;
}
