import { describe, expect, it } from 'vitest';
import {
  isColdResumeDormant,
  isPruneProtectedSession,
  isRealManagedSession,
  isWithinScratchPruneGrace,
  SCRATCH_PRUNE_GRACE_MS,
  sessionListDisposition,
} from '../src/cli/session-list-liveness.js';

describe('botmux list session liveness', () => {
  it('keeps a deliberate cold-resume suspension without a pid or backing session', () => {
    const session = { suspendedColdResume: true, cliId: 'codex', lastCliInput: 'hello' };

    expect(sessionListDisposition(session, { hasPid: false, hasBackingSession: false })).toBe('keep');
    expect(isColdResumeDormant(session)).toBe(true);
  });

  it('keeps a real managed session with no pid and no backing (host reboot) — dormant, never pruned', () => {
    // The reboot fix: restoreActiveSessions keeps these rows worker-less, and a
    // subsequent `botmux list` (a READ command) must not re-close them. Whether
    // the CLI merely exited or a host reboot wiped the backing pane, the on-disk
    // transcript still cold-resumes on the next message.
    expect(sessionListDisposition(
      { cliId: 'codex', lastCliInput: 'hello' },
      { hasPid: false, hasBackingSession: false },
    )).toBe('keep');
    expect(sessionListDisposition(
      { cliId: 'codex' },
      { hasPid: false, hasBackingSession: false },
    )).toBe('keep');
  });

  it('never auto-prunes an unsettled Codex App owner with no process markers', () => {
    expect(sessionListDisposition(
      { codexAppDispatchLedger: [{ state: 'prepared' }] },
      { hasPid: false, hasBackingSession: false },
    )).toBe('keep');
  });

  it('keeps empty headless sessions before their first worker turn', () => {
    expect(sessionListDisposition(
      { headless: { id: 'hl_1' } },
      { hasPid: false, hasBackingSession: false },
    )).toBe('keep');
  });

  it('still prunes a never-started scratch row (no real-CLI markers, no pid/backing) silently', () => {
    expect(sessionListDisposition({}, { hasPid: false, hasBackingSession: false })).toBe('prune_scratch');
  });

  it('keeps a freshly created session inside the cold-start grace window even before pid/cliId/lastCliInput are populated', () => {
    const nowMs = Date.parse('2026-12-08T04:00:00.000Z');
    const freshCreatedAt = new Date(nowMs - 3_000).toISOString();
    expect(isWithinScratchPruneGrace({ createdAt: freshCreatedAt }, nowMs)).toBe(true);
    expect(sessionListDisposition(
      { createdAt: freshCreatedAt },
      { hasPid: false, hasBackingSession: false },
      nowMs,
    )).toBe('keep');

    // Recent inbound activity also extends the grace window even if createdAt is old.
    expect(sessionListDisposition(
      {
        createdAt: new Date(nowMs - 10 * 60_000).toISOString(),
        lastMessageAt: new Date(nowMs - 5_000).toISOString(),
      },
      { hasPid: false, hasBackingSession: false },
      nowMs,
    )).toBe('keep');

    expect(sessionListDisposition(
      {
        createdAt: new Date(nowMs - 10 * 60_000).toISOString(),
        lastActivityAt: nowMs - 2_000,
      },
      { hasPid: false, hasBackingSession: false },
      nowMs,
    )).toBe('keep');

    // Slight clock skew (timestamp slightly ahead of nowMs) fails closed to keep.
    expect(sessionListDisposition(
      { createdAt: new Date(nowMs + 2_000).toISOString() },
      { hasPid: false, hasBackingSession: false },
      nowMs,
    )).toBe('keep');
  });

  it('prunes a disposable scratch once its createdAt / activity is past the cold-start grace window', () => {
    const nowMs = Date.parse('2026-12-08T04:00:00.000Z');
    const atBoundary = new Date(nowMs - SCRATCH_PRUNE_GRACE_MS).toISOString();
    const stale = new Date(nowMs - SCRATCH_PRUNE_GRACE_MS - 5_000).toISOString();

    expect(isWithinScratchPruneGrace({ createdAt: atBoundary }, nowMs)).toBe(false);
    expect(sessionListDisposition(
      { createdAt: atBoundary },
      { hasPid: false, hasBackingSession: false },
      nowMs,
    )).toBe('prune_scratch');
    expect(sessionListDisposition(
      { createdAt: stale, lastMessageAt: stale },
      { hasPid: false, hasBackingSession: false },
      nowMs,
    )).toBe('prune_scratch');
    // Unparseable timestamp falls back to non-grace so legacy/corrupt rows remain prunable.
    expect(sessionListDisposition(
      { createdAt: 'not-a-timestamp' },
      { hasPid: false, hasBackingSession: false },
      nowMs,
    )).toBe('prune_scratch');
  });

  it('keeps live/backed sessions regardless of the real-vs-scratch markers', () => {
    expect(sessionListDisposition({}, { hasPid: true, hasBackingSession: false })).toBe('keep');
    expect(sessionListDisposition({}, { hasPid: false, hasBackingSession: true })).toBe('keep');
    // A real managed session with a surviving backing pane is kept too.
    expect(sessionListDisposition({ cliId: 'codex' }, { hasPid: false, hasBackingSession: true })).toBe('keep');
  });

  it('isRealManagedSession distinguishes transcript-backed rows from disposable scratch', () => {
    expect(isRealManagedSession({ cliId: 'codex' })).toBe(true);
    expect(isRealManagedSession({ lastCliInput: 'hi' })).toBe(true);
    expect(isRealManagedSession({ adoptedFrom: { source: 'tmux' } })).toBe(true);
    expect(isRealManagedSession({ headless: { id: 'hl_1' } })).toBe(true);
    // The narrow transcript-backed predicate must NOT inherit the deferred
    // launch intent: the interactive picker's wake/attach eligibility
    // (canWakeDormantBackendForAttach via cli.ts buildRows) consumes this
    // predicate, and a pending /cli snapshot has no backend target to wake.
    expect(isRealManagedSession({ cliLaunchSnapshot: { state: 'pending', cliId: 'codex' } })).toBe(false);
    expect(isRealManagedSession({})).toBe(false);
  });

  it('isPruneProtectedSession covers transcript-backed rows AND pending launch selections', () => {
    // Maintenance prune/sweep must protect both classes; this is the broad
    // discriminator the offline guard, disposition, stopped sweep and
    // `delete stopped` use — distinct from the narrow wake predicate.
    expect(isPruneProtectedSession({ cliId: 'codex' })).toBe(true);
    expect(isPruneProtectedSession({ lastCliInput: 'hi' })).toBe(true);
    expect(isPruneProtectedSession({ adoptedFrom: { source: 'tmux' } })).toBe(true);
    expect(isPruneProtectedSession({ headless: { id: 'hl_1' } })).toBe(true);
    expect(isPruneProtectedSession({ cliLaunchSnapshot: { state: 'pending', cliId: 'codex' } })).toBe(true);
    expect(isPruneProtectedSession({ cliLaunchSnapshot: { state: 'resolved', cliId: 'codex' } })).toBe(true);
    expect(isPruneProtectedSession({})).toBe(false);
  });

  it('keeps a row carrying a pending cliLaunchSnapshot past the grace window (offline /cli selection)', () => {
    const nowMs = Date.parse('2026-12-08T04:00:00.000Z');
    const oldCreatedAt = new Date(nowMs - 10 * 60_000).toISOString();
    const snapshot = { state: 'pending', cliId: 'codex' };
    // Past the 60s grace and with no top-level cliId/pid, the snapshot marker
    // alone must still classify the row as keep so `botmux list` never sends a
    // prune that the offline layer would apply.
    expect(sessionListDisposition(
      { createdAt: oldCreatedAt, cliLaunchSnapshot: snapshot },
      { hasPid: false, hasBackingSession: false },
      nowMs,
    )).toBe('keep');
  });
});
