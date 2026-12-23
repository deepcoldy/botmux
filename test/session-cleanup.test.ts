import { describe, expect, it } from 'vitest';
import {
  IDLE_CLEANUP_HOUR_OPTIONS,
  AUTO_CLEANUP_HOUR_OPTIONS,
  cleanupIdleSessions,
  idleCleanupCutoffMs,
  idleCleanupHoursLabel,
  isDormantCleanupCandidate,
  parseIdleCleanupHours,
  selectCleanupCandidates,
  selectIdleCleanupCandidates,
} from '../src/dashboard/session-cleanup.js';
import { SESSION_CLEANUP_HOUR_OPTIONS } from '../src/global-config.js';

const NOW = Date.UTC(2026, 5, 22, 12, 0, 0);
const hour = 60 * 60 * 1000;

function row(id: string, patch: Record<string, unknown> = {}) {
  return {
    sessionId: id,
    status: 'idle',
    lastMessageAt: NOW - 25 * hour,
    ...patch,
  };
}

describe('dashboard idle session cleanup selection', () => {
  it('accepts only the supported cleanup thresholds', () => {
    expect(AUTO_CLEANUP_HOUR_OPTIONS).toEqual(SESSION_CLEANUP_HOUR_OPTIONS);
    expect(IDLE_CLEANUP_HOUR_OPTIONS).toEqual([1, 24, 72, 168, 336, 720, 0]);
    // Lock the option table to the parser: a new option added without updating
    // the string whitelist must not silently parse to null in the UI.
    for (const hours of IDLE_CLEANUP_HOUR_OPTIONS) {
      expect(parseIdleCleanupHours(hours)).toBe(hours);
    }
    expect(parseIdleCleanupHours(1)).toBe(1);
    expect(parseIdleCleanupHours('1')).toBe(1);
    expect(parseIdleCleanupHours(0)).toBe(0);
    expect(parseIdleCleanupHours('all')).toBe(0);
    expect(parseIdleCleanupHours(24)).toBe(24);
    expect(parseIdleCleanupHours('72')).toBe(72);
    expect(parseIdleCleanupHours('7d')).toBe(168);
    expect(parseIdleCleanupHours('168')).toBe(168);
    expect(parseIdleCleanupHours(336)).toBe(336);
    expect(parseIdleCleanupHours('336')).toBe(336);
    expect(parseIdleCleanupHours('14d')).toBe(336);
    expect(parseIdleCleanupHours(720)).toBe(720);
    expect(parseIdleCleanupHours('30d')).toBe(720);

    expect(parseIdleCleanupHours(12)).toBeNull();
    expect(parseIdleCleanupHours(100)).toBeNull();
    expect(parseIdleCleanupHours('100')).toBeNull();
    expect(parseIdleCleanupHours('24h')).toBeNull();
    expect(parseIdleCleanupHours('bad')).toBeNull();
    for (const invalid of [undefined, null, false, true, '', ' ', [], {}, -1]) {
      expect(parseIdleCleanupHours(invalid)).toBeNull();
    }
  });
  it('selects only sessions idle for more than one hour', () => {
    expect(selectIdleCleanupCandidates([
      row('older', { lastMessageAt: NOW - 2 * hour }),
      row('boundary', { lastMessageAt: NOW - hour }),
      row('recent', { lastMessageAt: NOW - hour / 2 }),
    ], 1, NOW).map(s => s.sessionId)).toEqual(['older']);
  });
  it('all removes only the age filter, preserving idle and dormant protections', async () => {
    const rows = [
      row('recent', { lastMessageAt: NOW }),
      row('unknown-time', { lastMessageAt: undefined }),
      row('dormant', { status: 'dormant', lastMessageAt: undefined }),
      row('queued-fresh', { queued: true, lastMessageAt: NOW }),
      row('working', { status: 'working' }),
      row('starting', { status: 'starting' }),
      row('closed', { status: 'closed' }),
      row('locked', { locked: true }),
      row('repo', { pendingRepo: true }),
      row('prompt', { tuiPromptActive: true }),
      row('attention', { agentAttention: { kind: 'blocked' } }),
      row('served-dormant', { status: 'dormant', webPort: 1234 }),
    ];
    const closed: string[] = [];
    const result = await cleanupIdleSessions(rows, 0, async s => {
      closed.push(s.sessionId); return { sessionId: s.sessionId, ok: true };
    }, NOW);
    expect(closed).toEqual(['recent', 'unknown-time', 'dormant']);
    expect(result.matched).toBe(3); expect(result.olderThanHours).toBe(0);
  });

  it('never sweeps restored unresolved blockers, but resolved rows remain eligible', async () => {
    const blocked = (id: string, status: 'idle' | 'dormant') => row(id, {
      status, lastMessageAt: NOW - 25 * hour,
      lastTurn: { turnId: 't0', outcome: 'delivered', at: NOW - 26 * hour },
      turnDeliveryBlocks: { t1: { at: NOW - 2 * hour, reason: '仍缺权限' } },
    });
    const closed: string[] = [];
    const result = await cleanupIdleSessions([
      blocked('idle-blocked', 'idle'), blocked('dormant-blocked', 'dormant'),
      row('resolved', {
        turnDeliveryBlocks: { t1: { at: NOW - 2 * hour, resolvedBy: 'redacted' } },
      }),
    ], 0, async candidate => {
      closed.push(candidate.sessionId);
      return { sessionId: candidate.sessionId, ok: true };
    }, NOW);
    expect(closed).toEqual(['resolved']);
    expect(result.matched).toBe(1);
  });

  it('never sweeps queued backlog rows at any threshold', () => {
    // dashboard-rows projects queued sessions as status 'idle'; their parked
    // queuedPrompt draft must keep them out of every sweep, including 1H and
    // the age-less 0 / "all" mode.
    const parked = row('queued-old', { queued: true, lastMessageAt: NOW - 30 * 24 * hour });
    expect(selectIdleCleanupCandidates([parked], 0, NOW)).toEqual([]);
    expect(selectIdleCleanupCandidates([parked], 1, NOW)).toEqual([]);
    expect(selectIdleCleanupCandidates([parked], 24, NOW)).toEqual([]);
    expect(selectCleanupCandidates([parked], 0, NOW)).toEqual({ idle: [], dormant: [] });
  });

  it('selects idle sessions older than the threshold and skips unsafe statuses', () => {
    const candidates = selectIdleCleanupCandidates([
      row('old-idle'),
      row('new-idle', { lastMessageAt: NOW - 23 * hour }),
      row('working', { status: 'working', lastMessageAt: NOW - 48 * hour }),
      row('starting', { status: 'starting', lastMessageAt: NOW - 48 * hour }),
      row('closed', { status: 'closed', lastMessageAt: NOW - 48 * hour }),
      row('locked', { locked: true, lastMessageAt: NOW - 48 * hour }),
      row('pending-repo', { pendingRepo: true, lastMessageAt: NOW - 48 * hour }),
      row('tui-prompt', { tuiPromptActive: true, lastMessageAt: NOW - 48 * hour }),
      row('agent-attention', { agentAttention: { kind: 'blocked', reason: 'needs input', at: NOW - 48 * hour } }),
      row('missing-time', { lastMessageAt: undefined }),
    ], 24, NOW);

    expect(candidates.map(s => s.sessionId)).toEqual(['old-idle']);
  });

  it('labels the day-sized options in days', () => {
    expect(idleCleanupHoursLabel(168)).toBe('7d');
    expect(idleCleanupHoursLabel(336)).toBe('14d');
    expect(idleCleanupHoursLabel(720)).toBe('30d');
    expect(idleCleanupHoursLabel(72)).toBe('72H');
    expect(idleCleanupHoursLabel(0)).toBe('All');
  });

  it('treats the fourteen-day option as 336 hours', () => {
    const candidates = selectIdleCleanupCandidates([
      row('thirteen-days', { lastMessageAt: NOW - 13 * 24 * hour }),
      row('fifteen-days', { lastMessageAt: NOW - 15 * 24 * hour }),
    ], 336, NOW);

    expect(candidates.map(s => s.sessionId)).toEqual(['fifteen-days']);
  });

  it('treats the seven-day option as 168 hours', () => {
    const candidates = selectIdleCleanupCandidates([
      row('six-days', { lastMessageAt: NOW - 6 * 24 * hour }),
      row('eight-days', { lastMessageAt: NOW - 8 * 24 * hour }),
    ], 168, NOW);

    expect(candidates.map(s => s.sessionId)).toEqual(['eight-days']);
  });

  it('closes only selected cleanup candidates and reports partial failures', async () => {
    const closed: string[] = [];
    const result = await cleanupIdleSessions([
      row('old-idle'),
      row('new-idle', { lastMessageAt: NOW - 2 * hour }),
      row('old-working', { status: 'working', lastMessageAt: NOW - 48 * hour }),
      row('fails', { lastMessageAt: NOW - 48 * hour }),
    ], 24, async (candidate) => {
      if (candidate.sessionId === 'fails') return { sessionId: candidate.sessionId, ok: false, error: 'close_failed' };
      closed.push(candidate.sessionId);
      return { sessionId: candidate.sessionId, ok: true };
    }, NOW);

    expect(closed).toEqual(['old-idle']);
    expect(result).toEqual({
      ok: false,
      olderThanHours: 24,
      cutoffMs: NOW - 24 * hour,
      matched: 2,
      closed: 1,
      failed: 1,
      residual: 0,
      archiveFailed: 0,
      results: [
        { sessionId: 'old-idle', ok: true },
        { sessionId: 'fails', ok: false, error: 'close_failed' },
      ],
    });
  });

  it('uses a strict cutoff — exactly-at-cutoff is excluded, one ms older is included', () => {
    const cutoff = idleCleanupCutoffMs(24, NOW);
    const candidates = selectIdleCleanupCandidates([
      row('at-cutoff', { lastMessageAt: cutoff }),
      row('one-ms-older', { lastMessageAt: cutoff - 1 }),
      row('one-ms-newer', { lastMessageAt: cutoff + 1 }),
    ], 24, NOW);

    expect(candidates.map(s => s.sessionId)).toEqual(['one-ms-older']);
  });

  it('rejects non-positive / non-numeric lastMessageAt timestamps', () => {
    const candidates = selectIdleCleanupCandidates([
      row('epoch-zero', { lastMessageAt: 0 }),
      row('negative', { lastMessageAt: -5 }),
      row('nan', { lastMessageAt: Number.NaN }),
      // The dashboard row shape carries a numeric epoch; a raw ISO string (the
      // persisted Session shape) is intentionally dropped rather than parsed.
      row('iso-string', { lastMessageAt: new Date(NOW - 48 * hour).toISOString() }),
    ], 24, NOW);

    expect(candidates).toEqual([]);
  });

  it('reports all-success and zero-candidate runs as ok', async () => {
    const allOk = await cleanupIdleSessions([
      row('a'),
      row('b'),
    ], 24, async (candidate) => ({ sessionId: candidate.sessionId, ok: true }), NOW);
    expect(allOk).toEqual({
      ok: true,
      olderThanHours: 24,
      cutoffMs: NOW - 24 * hour,
      matched: 2,
      closed: 2,
      failed: 0,
      residual: 0,
      archiveFailed: 0,
      results: [
        { sessionId: 'a', ok: true },
        { sessionId: 'b', ok: true },
      ],
    });

    let called = false;
    const none = await cleanupIdleSessions([
      row('working-only', { status: 'working', lastMessageAt: NOW - 48 * hour }),
    ], 24, async (candidate) => { called = true; return { sessionId: candidate.sessionId, ok: true }; }, NOW);
    expect(called).toBe(false);
    expect(none).toEqual({
      ok: true,
      olderThanHours: 24,
      cutoffMs: NOW - 24 * hour,
      matched: 0,
      closed: 0,
      failed: 0,
      residual: 0,
      archiveFailed: 0,
      results: [],
    });
  });
  it('counts a residual close separately from a clean one', () => {
    // An idle/workerless mojo row can carry a parked lineage, so this path really
    // does produce residuals. Folding them into `closed` reports "closed N,
    // failed 0" while remote sessions keep running with their credential.
    const rows = [
      row('a', { lastMessageAt: NOW - 30 * hour }),
      row('b', { lastMessageAt: NOW - 40 * hour }),
    ];
    const result = cleanupIdleSessions(rows, 24, async candidate => (
      candidate.sessionId === 'a'
        ? { sessionId: 'a', ok: true }
        : {
          sessionId: 'b',
          ok: true,
          residual: { reason: 'mojo_lineage_quarantined', taskId: 'mojo-parked-9' },
        }
    ), NOW);
    return result.then(r => {
      expect(r.closed).toBe(2);
      expect(r.failed).toBe(0);
      expect(r.residual).toBe(1);
    });
  });

  describe('dormant (workerless) cleanup candidates', () => {
    const dormant = (id: string, patch: Record<string, unknown> = {}) =>
      row(id, { status: 'dormant', lastMessageAt: NOW - 48 * hour, ...patch });

    it('selects a dormant row older than the threshold with no terminal port', () => {
      expect(isDormantCleanupCandidate(dormant('old-dormant'), 24, NOW)).toBe(true);
    });

    it('rejects a dormant row newer than the threshold', () => {
      expect(isDormantCleanupCandidate(dormant('new-dormant', { lastMessageAt: NOW - 2 * hour }), 24, NOW)).toBe(false);
    });

    it('rejects a dormant row that still advertises a live terminal port', () => {
      expect(isDormantCleanupCandidate(dormant('with-port', { webPort: 41235 }), 24, NOW)).toBe(false);
    });

    it('rejects dormant rows that are locked or carry pending work / attention', () => {
      expect(isDormantCleanupCandidate(dormant('locked', { locked: true }), 24, NOW)).toBe(false);
      expect(isDormantCleanupCandidate(dormant('pending-repo', { pendingRepo: true }), 24, NOW)).toBe(false);
      expect(isDormantCleanupCandidate(dormant('tui-prompt', { tuiPromptActive: true }), 24, NOW)).toBe(false);
      expect(isDormantCleanupCandidate(
        dormant('agent-attention', { agentAttention: { kind: 'blocked', reason: 'needs input', at: NOW - 48 * hour } }),
        24, NOW,
      )).toBe(false);
    });

    it('splits idle and dormant rows in the categorized selector', () => {
      const selected = selectCleanupCandidates([
        row('old-idle'),
        dormant('old-dormant'),
        row('new-idle', { lastMessageAt: NOW - 2 * hour }),
        dormant('dormant-with-port', { webPort: 41235 }),
        row('working', { status: 'working', lastMessageAt: NOW - 48 * hour }),
      ], 24, NOW);

      expect(selected.idle.map(s => s.sessionId)).toEqual(['old-idle']);
      expect(selected.dormant.map(s => s.sessionId)).toEqual(['old-dormant']);
    });

    it('closes the union of idle and dormant candidates row by row', async () => {
      const closed: string[] = [];
      const result = await cleanupIdleSessions([
        row('old-idle'),
        dormant('old-dormant'),
        dormant('dormant-fails'),
        dormant('dormant-with-port', { webPort: 41235 }),
        row('working', { status: 'working', lastMessageAt: NOW - 48 * hour }),
      ], 24, async (candidate) => {
        if (candidate.sessionId === 'dormant-fails') {
          return { sessionId: candidate.sessionId, ok: false, error: 'close_failed' };
        }
        closed.push(candidate.sessionId);
        return { sessionId: candidate.sessionId, ok: true };
      }, NOW);

      expect(closed).toEqual(['old-idle', 'old-dormant']);
      expect(result.matched).toBe(3);
      expect(result.closed).toBe(2);
      expect(result.failed).toBe(1);
      expect(result.results.map(r => r.sessionId)).toEqual(['old-idle', 'old-dormant', 'dormant-fails']);
    });

    it('never sweeps idle or dormant rows with queuedActivationPending or buffered queuedActivationTailCount', () => {
      const idlePending = row('idle-act-pending', { queuedActivationPending: true, lastMessageAt: NOW - 48 * hour });
      const idleTail = row('idle-act-tail', { queuedActivationTailCount: 3, lastMessageAt: NOW - 48 * hour });
      const dormantPending = dormant('dormant-act-pending', { queuedActivationPending: true });
      const dormantTail = dormant('dormant-act-tail', { queuedActivationTailCount: 1 });
      for (const hours of [0, 24] as const) {
        expect(selectCleanupCandidates([idlePending, idleTail, dormantPending, dormantTail], hours, NOW))
          .toEqual({ idle: [], dormant: [] });
        expect(isDormantCleanupCandidate(dormantPending, hours, NOW)).toBe(false);
        expect(isDormantCleanupCandidate(dormantTail, hours, NOW)).toBe(false);
      }
    });
  });
});
