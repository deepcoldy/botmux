import { describe, it, expect } from 'vitest';
import {
  shouldRunQuietRotation,
  evaluatePidResolverPullback,
  decideFingerprintSwitch,
  foreignNativeSessionIds,
  shouldHealAbsentBaseline,
  sessionIdFromJsonlPath,
  pidRotationHistoryCutoffMs,
  shouldRecordPidStateSessionId,
  PENDING_MARK_SKEW_MS,
} from '../src/services/bridge-rotation-policy.js';
import { splitTranscriptEventsByCutoff } from '../src/services/claude-transcript.js';

describe('shouldRunQuietRotation', () => {
  it('skips when an earlier rotation step already switched (regardless of pidFollow)', () => {
    expect(shouldRunQuietRotation('unavailable', true)).toBe(false);
    expect(shouldRunQuietRotation('same', true)).toBe(false);
    expect(shouldRunQuietRotation('switched', true)).toBe(false);
  });

  it("skips when pid resolver actively switched the path", () => {
    expect(shouldRunQuietRotation('switched', false)).toBe(false);
  });

  it("skips when pid resolver confirmed 'same' (sibling-pane hijack guard)", () => {
    // 'same' is NOT proof that no rotation happened — Claude Code
    // 2.1.123 doesn't refresh pid file's sessionId on /clear. We still
    // skip the mtime heuristic because sibling-pane hijack is worse
    // than missing pure-local /clear without a pending Lark turn (the
    // user can unstick that case by sending one Lark message, which
    // arms fingerprint fallback). This test locks in the trade-off.
    expect(shouldRunQuietRotation('same', false)).toBe(false);
  });

  it("runs only when pid resolver was unavailable AND no earlier switch", () => {
    expect(shouldRunQuietRotation('unavailable', false)).toBe(true);
  });
});

describe('evaluatePidResolverPullback', () => {
  const SPAWN_SID = 'aaaaaaaa-1111-4222-8333-444444444444';
  const FRESH_CLEAR_SID = 'bbbbbbbb-2222-4333-8444-555555555555';
  const RESUME_SID = 'cccccccc-3333-4444-8555-666666666666';
  const SPAWN_PATH = `/projects/foo/${SPAWN_SID}.jsonl`;
  const RESUME_PATH = `/projects/foo/${RESUME_SID}.jsonl`;
  const CURRENT_PATH = `/projects/foo/${FRESH_CLEAR_SID}.jsonl`;

  it('no stale recorded ⇒ honour pid resolver', () => {
    const r = evaluatePidResolverPullback({
      resolvedCliSessionId: SPAWN_SID,
      resolvedPath: SPAWN_PATH,
      currentBridgeJsonlPath: CURRENT_PATH,
      stalePidStateSessionId: undefined,
    });
    expect(r).toEqual({ suppress: false, clearStale: false });
  });

  it('pid file still reports stale spawn-time sid ⇒ suppress pull-back', () => {
    // Watcher already moved to the post-/clear jsonl via fingerprint
    // accept; pid resolver wants to pull back to the spawn-time path.
    // We must say `same` to break the flap loop.
    const r = evaluatePidResolverPullback({
      resolvedCliSessionId: SPAWN_SID,
      resolvedPath: SPAWN_PATH,
      currentBridgeJsonlPath: CURRENT_PATH,
      stalePidStateSessionId: SPAWN_SID,
    });
    expect(r).toEqual({ suppress: true, clearStale: false });
  });

  it('pid file reports a NEW sid (fresh --resume / spawn) ⇒ clear stale, follow rotation', () => {
    const r = evaluatePidResolverPullback({
      resolvedCliSessionId: RESUME_SID,
      resolvedPath: RESUME_PATH,
      currentBridgeJsonlPath: CURRENT_PATH,
      stalePidStateSessionId: SPAWN_SID,
    });
    expect(r).toEqual({ suppress: false, clearStale: true });
  });

  it('same sid in another bucket ⇒ does not pull an actively newer transcript back to a frozen copy', () => {
    const r = evaluatePidResolverPullback({
      resolvedCliSessionId: FRESH_CLEAR_SID,
      resolvedPath: `/projects/old/${FRESH_CLEAR_SID}.jsonl`,
      currentBridgeJsonlPath: CURRENT_PATH,
      currentBridgeActivity: { mtimeMs: 2_000, size: 100 },
      resolvedActivity: { mtimeMs: 1_000, size: 500 },
      stalePidStateSessionId: undefined,
    });
    expect(r).toEqual({ suppress: true, clearStale: false });
  });

  it('same sid with a more active resolved copy ⇒ allows the self-healing switch', () => {
    const r = evaluatePidResolverPullback({
      resolvedCliSessionId: FRESH_CLEAR_SID,
      resolvedPath: `/projects/active/${FRESH_CLEAR_SID}.jsonl`,
      currentBridgeJsonlPath: CURRENT_PATH,
      currentBridgeActivity: { mtimeMs: 1_000, size: 100 },
      resolvedActivity: { mtimeMs: 2_000, size: 100 },
      stalePidStateSessionId: undefined,
    });
    expect(r).toEqual({ suppress: false, clearStale: false });
  });

  it('same sid and identical file activity ⇒ leaves the resolver tie-break free to self-heal', () => {
    const activity = { mtimeMs: 1_000, size: 100 };
    const r = evaluatePidResolverPullback({
      resolvedCliSessionId: FRESH_CLEAR_SID,
      resolvedPath: `/projects/expected/${FRESH_CLEAR_SID}.jsonl`,
      currentBridgeJsonlPath: CURRENT_PATH,
      currentBridgeActivity: activity,
      resolvedActivity: activity,
      stalePidStateSessionId: undefined,
    });
    expect(r).toEqual({ suppress: false, clearStale: false });
  });
});

describe('sessionIdFromJsonlPath', () => {
  it('extracts the basename without .jsonl', () => {
    expect(
      sessionIdFromJsonlPath('/foo/bar/abcdefab-1234-5678-9abc-deadbeef0000.jsonl'),
    ).toBe('abcdefab-1234-5678-9abc-deadbeef0000');
  });

  it('returns empty string when the suffix is missing', () => {
    expect(sessionIdFromJsonlPath('/foo/bar/no-suffix')).toBe('');
  });
});

describe('foreignNativeSessionIds', () => {
  it('collects session and published CLI ids of other active sessions only', () => {
    const ids = foreignNativeSessionIds([
      { sessionId: 'own', status: 'active', cliSessionId: 'own-after-clear' },
      { sessionId: 'sibling', status: 'active' },
      { sessionId: 'cleared-sibling', status: 'active', cliSessionId: 'cleared-sibling-new' },
      { sessionId: 'closed', status: 'closed', cliSessionId: 'closed-cli' },
    ], 'own');
    expect([...ids].sort()).toEqual(['cleared-sibling', 'cleared-sibling-new', 'sibling']);
  });

  it('includes the pane id of an adopted sibling, which publishes no cliSessionId', () => {
    const ids = foreignNativeSessionIds([
      { sessionId: 'adopter', status: 'active', adoptedFrom: { sessionId: 'adopted-pane' } },
    ], 'own');
    expect([...ids].sort()).toEqual(['adopted-pane', 'adopter']);
  });

  it('excludes nothing when the own session id is unknown', () => {
    expect(foreignNativeSessionIds([{ sessionId: 'sibling', status: 'active' }], undefined).size).toBe(0);
  });
});

describe('decideFingerprintSwitch', () => {
  // Stable sids the tests can expect by string match.
  const SPAWN_SID = 'aaaaaaaa-1111-4222-8333-444444444444';
  const POST_CLEAR_SID = 'bbbbbbbb-2222-4333-8444-555555555555';
  const SIBLING_SID = 'cccccccc-3333-4444-8555-666666666666';
  const ANOTHER_UNKNOWN_SID = 'dddddddd-4444-4555-8666-777777777777';
  const SPAWN_PATH = `/projects/foo/${SPAWN_SID}.jsonl`;
  const POST_CLEAR_PATH = `/projects/foo/${POST_CLEAR_SID}.jsonl`;
  const SIBLING_PATH = `/projects/foo/${SIBLING_SID}.jsonl`;
  const ANOTHER_UNKNOWN_PATH = `/projects/foo/${ANOTHER_UNKNOWN_SID}.jsonl`;
  const NON_UUID_PATH = '/projects/foo/not-a-uuid.jsonl';

  function makeInput(opts: {
    knownSessionIds?: ReadonlySet<string>;
    cliProvenSessionIds?: ReadonlySet<string>;
    foreignSessionIds?: ReadonlySet<string>;
    contentNormalized?: string;
    substringMatch?: { path: string };
    exactMatches?: string[];
  }) {
    const accept = {
      substringFilter: undefined as ((p: string) => boolean) | undefined,
      exactFilter: undefined as ((p: string) => boolean) | undefined,
      foreignReads: 0,
    };
    return {
      input: {
        contentFingerprint: 'who are you',
        contentNormalized: opts.contentNormalized,
        knownSessionIds: opts.knownSessionIds ?? new Set<string>(),
        ...(opts.cliProvenSessionIds ? { cliProvenSessionIds: opts.cliProvenSessionIds } : {}),
        ...(opts.foreignSessionIds ? {
          readForeignSessionIds: () => { accept.foreignReads += 1; return opts.foreignSessionIds!; },
        } : {}),
        findSubstring: (acceptCandidate: (p: string) => boolean) => {
          accept.substringFilter = acceptCandidate;
          if (!opts.substringMatch) return null;
          return acceptCandidate(opts.substringMatch.path) ? opts.substringMatch.path : null;
        },
        findExact: (acceptCandidate: (p: string) => boolean) => {
          accept.exactFilter = acceptCandidate;
          return (opts.exactMatches ?? []).filter((p) => acceptCandidate(p));
        },
      },
      accept,
    };
  }

  it('Phase 1 hit: substring match in known sid → switch (skips Phase 2)', () => {
    const { input, accept } = makeInput({
      knownSessionIds: new Set([SPAWN_SID]),
      substringMatch: { path: SPAWN_PATH },
      exactMatches: [POST_CLEAR_PATH], // would also match Phase 2; must NOT be reached
    });
    const r = decideFingerprintSwitch(input);
    expect(r).toEqual({ action: 'switch', path: SPAWN_PATH, reason: 'known-sid-substring' });
    expect(accept.substringFilter?.(SPAWN_PATH)).toBe(true);
    // Phase 2 finder shouldn't even have been consulted on accepted sid sets
    // (decideFingerprintSwitch returns immediately on Phase 1 hit).
    expect(accept.exactFilter).toBeUndefined();
  });

  it('Phase 1 reject sibling: substring match in non-known sid → falls through to Phase 2', () => {
    // Replicates the original sibling-pane hijack scenario: sibling has a
    // substring fingerprint hit but is not in the trust set, so Phase 1
    // ignores it. Without exact recovery this returns no-match.
    const { input, accept } = makeInput({
      knownSessionIds: new Set([SPAWN_SID]),
      // findSubstring's accept predicate filters out sibling, so even if a
      // sibling exists in the dir, the scanner won't return it. Simulate
      // by leaving substringMatch undefined.
      contentNormalized: 'who are you',
    });
    const r = decideFingerprintSwitch(input);
    expect(r).toEqual({ action: 'no-match' });
    // Phase 1 was tried (predicate registered), then Phase 2 ran with its own
    // predicate filtering OUT known-set members — covered below.
    expect(typeof accept.substringFilter).toBe('function');
  });

  it('Phase 2 unique unknown exact match → switch (in-pane /clear recovery)', () => {
    // The exact failure case Codex flagged: pid file stale, baseline locked
    // on old sid; the real adopted pane writes "who are you" to a new
    // post-/clear sid that's not in the trust set. Phase 1 finds nothing
    // (sibling guard), Phase 2 finds exactly one unknown exact match → switch.
    const { input } = makeInput({
      knownSessionIds: new Set([SPAWN_SID]),
      contentNormalized: 'who are you',
      exactMatches: [POST_CLEAR_PATH],
    });
    const r = decideFingerprintSwitch(input);
    expect(r).toEqual({ action: 'switch', path: POST_CLEAR_PATH, reason: 'unknown-sid-exact' });
  });

  it('Phase 2 skips transcripts owned by other live botmux sessions (same text broadcast to many topics)', () => {
    // One bot posts the same text to several topics at once. This session's
    // own line has not landed yet, while a sibling session's transcript
    // already holds the identical user record: that is not our conversation.
    const { input } = makeInput({
      knownSessionIds: new Set([SPAWN_SID]),
      foreignSessionIds: new Set([SIBLING_SID]),
      contentNormalized: 'who are you',
      exactMatches: [SIBLING_PATH],
    });
    expect(decideFingerprintSwitch(input)).toEqual({ action: 'no-match' });
  });

  it('Phase 2 abstains when an unclaimed match sits beside one owned by another session', () => {
    // A sibling that just ran /clear has not published its new id: its file is
    // as unclaimed as our own post-/clear file would be, so neither is safe.
    const { input } = makeInput({
      knownSessionIds: new Set([SPAWN_SID]),
      foreignSessionIds: new Set([SIBLING_SID]),
      contentNormalized: 'who are you',
      exactMatches: [SIBLING_PATH, POST_CLEAR_PATH],
    });
    expect(decideFingerprintSwitch(input)).toEqual({
      action: 'abstain', reason: 'beside-other-session', candidates: [SIBLING_PATH, POST_CLEAR_PATH],
    });
  });

  it('Phase 1 stops following a known id this CLI never proved once another session claims it', () => {
    // A fork child starts on its parent's id; a wrong switch adds a sibling's.
    const unproven = makeInput({
      knownSessionIds: new Set([SPAWN_SID, SIBLING_SID]),
      cliProvenSessionIds: new Set([SPAWN_SID]),
      foreignSessionIds: new Set([SIBLING_SID]),
      substringMatch: { path: SIBLING_PATH },
    });
    expect(decideFingerprintSwitch(unproven.input)).toEqual({ action: 'no-match' });
    // Proven by this CLI's pid state or open files: kept even if claimed.
    const proven = makeInput({
      knownSessionIds: new Set([SPAWN_SID, SIBLING_SID]),
      cliProvenSessionIds: new Set([SPAWN_SID, SIBLING_SID]),
      foreignSessionIds: new Set([SIBLING_SID]),
      substringMatch: { path: SIBLING_PATH },
    });
    expect(decideFingerprintSwitch(proven.input)).toEqual({
      action: 'switch', path: SIBLING_PATH, reason: 'known-sid-substring',
    });
    expect(proven.accept.foreignReads).toBe(0);
  });

  it('reads other sessions only when a candidate needs it, and at most once', () => {
    const phase1 = makeInput({
      knownSessionIds: new Set([SPAWN_SID]),
      foreignSessionIds: new Set([SIBLING_SID]),
      substringMatch: { path: SPAWN_PATH },
      contentNormalized: 'who are you',
    });
    decideFingerprintSwitch(phase1.input);
    expect(phase1.accept.foreignReads).toBe(0);
    const noCandidate = makeInput({
      knownSessionIds: new Set([SPAWN_SID]),
      foreignSessionIds: new Set([SIBLING_SID]),
      contentNormalized: 'who are you',
    });
    decideFingerprintSwitch(noCandidate.input);
    expect(noCandidate.accept.foreignReads).toBe(0);
    const twoCandidates = makeInput({
      knownSessionIds: new Set([SPAWN_SID]),
      foreignSessionIds: new Set([SIBLING_SID]),
      contentNormalized: 'who are you',
      exactMatches: [SIBLING_PATH, POST_CLEAR_PATH],
    });
    decideFingerprintSwitch(twoCandidates.input);
    expect(twoCandidates.accept.foreignReads).toBe(1);
  });

  it('Phase 2 multiple unknown exact matches → abstain with diagnostic', () => {
    const { input } = makeInput({
      knownSessionIds: new Set([SPAWN_SID]),
      contentNormalized: 'hello',
      exactMatches: [POST_CLEAR_PATH, SIBLING_PATH, ANOTHER_UNKNOWN_PATH],
    });
    const r = decideFingerprintSwitch(input);
    expect(r.action).toBe('abstain');
    if (r.action === 'abstain') {
      expect(r.reason).toBe('multiple-unknown-exact');
      expect(r.candidates).toEqual([POST_CLEAR_PATH, SIBLING_PATH, ANOTHER_UNKNOWN_PATH]);
    }
  });

  it('Phase 2 skipped when contentNormalized is empty / missing', () => {
    expect(
      decideFingerprintSwitch({
        ...makeInput({
          knownSessionIds: new Set(),
          exactMatches: [POST_CLEAR_PATH],
        }).input,
        contentNormalized: undefined,
      }),
    ).toEqual({ action: 'no-match' });
    expect(
      decideFingerprintSwitch({
        ...makeInput({
          knownSessionIds: new Set(),
          exactMatches: [POST_CLEAR_PATH],
        }).input,
        contentNormalized: '',
      }),
    ).toEqual({ action: 'no-match' });
  });

  it('non-UUID candidate filenames are filtered out by Phase 1 predicate', () => {
    // Even if a non-UUID jsonl is in the trust set (shouldn't happen, but
    // defensive), the substring predicate rejects it via the regex gate.
    const { input } = makeInput({
      knownSessionIds: new Set(['not-a-uuid']),
      substringMatch: { path: NON_UUID_PATH },
    });
    const r = decideFingerprintSwitch(input);
    expect(r).toEqual({ action: 'no-match' });
  });

  it('non-UUID candidate filenames are filtered out by Phase 2 predicate', () => {
    // Defends against accidentally-dropped non-Claude `.jsonl` files in
    // the project dir taking over the watcher when their content happens
    // to match the user's Lark message.
    const { input } = makeInput({
      knownSessionIds: new Set([SPAWN_SID]),
      contentNormalized: 'who are you',
      exactMatches: [NON_UUID_PATH],
    });
    const r = decideFingerprintSwitch(input);
    expect(r).toEqual({ action: 'no-match' });
  });

  it('Phase 2 predicate excludes known sids: only untrusted exact matches count', () => {
    // Belt-and-suspenders: even if the exact-content scanner returned a
    // path with a sid that's actually in the trust set (shouldn't happen
    // because Phase 1 should have caught it, but verifies the predicate
    // is rigorous), the Phase 2 predicate filters it out.
    const { input } = makeInput({
      knownSessionIds: new Set([SPAWN_SID, POST_CLEAR_SID]),
      contentNormalized: 'who are you',
      exactMatches: [POST_CLEAR_PATH], // POST_CLEAR_SID is in known-set
    });
    const r = decideFingerprintSwitch(input);
    expect(r).toEqual({ action: 'no-match' });
  });
});

describe('cross-project same-session fingerprint recovery', () => {
  const SID = 'aaaaaaaa-1111-4222-8333-444444444444';
  const CURRENT = `/projects/current/${SID}.jsonl`;
  const FROZEN = `/projects/a-frozen/${SID}.jsonl`;
  const ACTIVE = `/projects/b-active/${SID}.jsonl`;
  const base = {
    contentFingerprint: 'pending worktree turn',
    contentNormalized: 'pending worktree turn',
    knownSessionIds: new Set([SID]),
    cliProvenSessionIds: new Set([SID]),
    currentPath: CURRENT,
    findSubstring: () => null,
    findExact: () => [],
  };

  it('chooses the unique most-active duplicate instead of the first bucket name', () => {
    const decision = decideFingerprintSwitch({
      ...base,
      findSameSidAcrossProjects: () => [FROZEN, ACTIVE],
      readActivity: path => path === ACTIVE
        ? { mtimeMs: 2_000, size: 120 }
        : { mtimeMs: 1_000, size: 100 },
    });
    expect(decision).toEqual({ action: 'switch', path: ACTIVE, reason: 'same-sid-cross-project' });
  });

  it('abstains when equal-activity duplicates have no safe unique winner', () => {
    const decision = decideFingerprintSwitch({
      ...base,
      findSameSidAcrossProjects: () => [FROZEN, ACTIVE],
      readActivity: () => ({ mtimeMs: 1_000, size: 100 }),
    });
    expect(decision).toEqual({
      action: 'abstain', reason: 'ambiguous-same-sid-buckets', candidates: [FROZEN, ACTIVE],
    });
  });

  it('does not let a cli-proven sid override another live session\'s ownership across buckets', () => {
    let scans = 0;
    const decision = decideFingerprintSwitch({
      ...base,
      readForeignSessionIds: () => new Set([SID]),
      findSameSidAcrossProjects: () => { scans += 1; return [ACTIVE]; },
    });
    expect(decision).toEqual({ action: 'no-match' });
    expect(scans).toBe(1);
  });

  it('does not read foreign ownership when no cross-bucket candidate exists', () => {
    let foreignReads = 0;
    const decision = decideFingerprintSwitch({
      ...base,
      readForeignSessionIds: () => { foreignReads += 1; return new Set(); },
      findSameSidAcrossProjects: () => [],
    });
    expect(decision).toEqual({ action: 'no-match' });
    expect(foreignReads).toBe(0);
  });
});

describe('shouldHealAbsentBaseline', () => {
  it('heals when baseline not done, a path is pinned, and the file is absent', () => {
    // The user-reported stuck case: resume/restore guessed <botmux-sid>.jsonl,
    // Claude wrote under a different sessionId, so the guessed file never
    // appears. An absent file has no history to absorb → safe to arm
    // fresh-empty readiness so the turn gets marked and fingerprint recovery
    // can find the real transcript.
    expect(shouldHealAbsentBaseline({
      baselineDone: false,
      hasJsonlPath: true,
      jsonlFileExists: false,
    })).toBe(true);
  });

  it('does NOT heal when the pinned file exists (slow-resume-with-history)', () => {
    // The genuine resume case: the file exists with prior turns. Healing here
    // (offset 0) would re-emit history as live turns. Defer to normal
    // lazy-baseline instead.
    expect(shouldHealAbsentBaseline({
      baselineDone: false,
      hasJsonlPath: true,
      jsonlFileExists: true,
    })).toBe(false);
  });

  it('does NOT heal once baseline is already done', () => {
    expect(shouldHealAbsentBaseline({
      baselineDone: true,
      hasJsonlPath: true,
      jsonlFileExists: false,
    })).toBe(false);
    expect(shouldHealAbsentBaseline({
      baselineDone: true,
      hasJsonlPath: true,
      jsonlFileExists: true,
    })).toBe(false);
  });

  it('does NOT heal when no path is pinned (nothing to recover onto)', () => {
    expect(shouldHealAbsentBaseline({
      baselineDone: false,
      hasJsonlPath: false,
      jsonlFileExists: false,
    })).toBe(false);
  });
});

describe('pidRotationHistoryCutoffMs', () => {
  const at = (ms: number) => ({ timestamp: new Date(ms).toISOString(), uuid: String(ms) });
  const split = (cutoff: number, ...ms: number[]) => {
    const { history, live } = splitTranscriptEventsByCutoff(ms.map(at), cutoff);
    return { history: history.map(e => Number(e.uuid)), live: live.map(e => Number(e.uuid)) };
  };

  it('absorbs what the new transcript held when the previous one was last confirmed', () => {
    // An in-pane /resume back to an old conversation, or the post-/clear file a
    // restored worker missed: its turns up to the confirmation are history.
    const confirmed = 1_000_000;
    expect(split(pidRotationHistoryCutoffMs({ confirmedAtMs: confirmed, unstartedMarkTimesMs: [] }),
      confirmed - 60_000, confirmed, confirmed + 1)).toEqual({ history: [confirmed - 60_000, confirmed], live: [confirmed + 1] });
  });

  it('keeps an unread Lark prompt line live even when written before the confirmation', () => {
    const confirmed = 1_000_000;
    const mark = confirmed - 1_000;
    const cutoff = pidRotationHistoryCutoffMs({ confirmedAtMs: confirmed, unstartedMarkTimesMs: [mark] });
    // The fingerprint scan accepts a line from `mark - skew` on; split must agree.
    expect(split(cutoff, mark - PENDING_MARK_SKEW_MS, mark).live).toEqual([mark - PENDING_MARK_SKEW_MS, mark]);
    // A mark newer than the confirmation does not move the cutoff later.
    expect(pidRotationHistoryCutoffMs({ confirmedAtMs: confirmed, unstartedMarkTimesMs: [confirmed + 60_000] })).toBe(confirmed);
  });
});

describe('shouldRecordPidStateSessionId', () => {
  const base = { resumeSessionId: 'pre-clear', adopted: false };
  const resumable = () => true;

  it('records the conversation Claude moved to once its transcript holds one', () => {
    expect(shouldRecordPidStateSessionId({ ...base, observedSessionId: 'post-clear', transcriptResumable: resumable })).toBe(true);
  });

  it('keeps the recorded id while the new conversation cannot be resumed yet', () => {
    // A --fork-session child names its id before its file holds a conversation;
    // resuming it now would make Claude exit with "No conversation found".
    expect(shouldRecordPidStateSessionId({ ...base, observedSessionId: 'fork', transcriptResumable: () => false })).toBe(false);
  });

  it('records nothing, and reads no transcript, while Claude stays in the conversation a cold start resumes', () => {
    let probed = 0;
    const probe = () => { probed++; return true; };
    expect(shouldRecordPidStateSessionId({ ...base, observedSessionId: base.resumeSessionId, transcriptResumable: probe })).toBe(false);
    expect(probed).toBe(0);
  });

  it('records nothing for an adopted CLI, which botmux never relaunches', () => {
    expect(shouldRecordPidStateSessionId({ ...base, adopted: true, observedSessionId: 'post-clear', transcriptResumable: resumable })).toBe(false);
  });
});
