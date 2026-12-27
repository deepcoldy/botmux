/**
 * Tests for the durable bridge-turn journal (restart recovery of interrupted
 * Lark turns) and the restore recipe worker.ts applies on top of it:
 *
 *   journal fs ops       — append / read / remove / clear, malformed input,
 *                          bounded growth
 *   restore filter       — same-jsonl scoping, age cap, mark-order sort
 *   restore semantics    — the exact sequence tryRestoreInterruptedBridgeTurns
 *                          performs (re-mark restored → split by cutoff →
 *                          absorb history / ingest live → drain at idle),
 *                          driven against the real BridgeTurnQueue + the real
 *                          send-marker gate for the four outcomes:
 *                            1. model already `botmux send`-ed before the kill
 *                               → suppressed (turn-sends markers persist)
 *                            2. model never sent → recovered text emitted,
 *                               turn flagged restoredFromJournal
 *                            3. partial output only → same as 2 (that IS the
 *                               recovery case)
 *                            4. no output / user line never landed → turn
 *                               never starts; pruneExpired retires it
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  antigravityCursorFromState,
  appendBridgeTurnJournalEntry,
  acknowledgeBridgeTurnNotice,
  stageBridgeTurnNotice,
  stageBridgeFinalOutput,
  acknowledgeBridgeFinalOutput,
  BRIDGE_TURN_RECOVERY_MAX_BYTES,
  BridgeRestoreGate,
  claimRetiredGenerationEntries,
  clearBridgeTurnJournal,
  entriesStillOwned,
  LIVE_CLI_START_TOLERANCE_MS,
  planBridgeTurnRecovery,
  readBridgeTurnJournal,
  removeBridgeTurnJournalEntry,
  selectRestorableBridgeTurns,
  writeBridgeTurnJournal,
  BRIDGE_TURN_RESTORE_MAX_AGE_MS,
  type BridgeTurnJournalEntry,
} from '../src/services/bridge-turn-journal.js';
import { BridgeTurnQueue, makeFingerprint, normaliseForFingerprint } from '../src/services/bridge-turn-queue.js';
import { shouldSuppressBridgeEmit, type BridgeSendMarker } from '../src/services/bridge-fallback-gate.js';
import { finalOutputSnapshot } from '../src/services/final-output-handoff.js';
import { logger } from '../src/utils/logger.js';
import { splitTranscriptEventsByCutoff, type TranscriptEvent } from '../src/services/claude-transcript.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

function user(uuid: string, content: string, timestampMs: number): TranscriptEvent {
  return { type: 'user', uuid, timestamp: new Date(timestampMs).toISOString(), message: { role: 'user', content } };
}
function assistant(uuid: string, text: string, timestampMs: number): TranscriptEvent {
  return {
    type: 'assistant',
    uuid,
    timestamp: new Date(timestampMs).toISOString(),
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  };
}

function entry(overrides: Partial<BridgeTurnJournalEntry> = {}): BridgeTurnJournalEntry {
  return {
    turnId: 'turn-1',
    markTimeMs: 1_000_000,
    jsonlPath: '/tmp/session.jsonl',
    offsetAtMark: 0,
    ...overrides,
  };
}

describe('bridge turn journal file ops', () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bridge-turn-journal-'));
    path = join(dir, 'turn-marks', 'session.json');
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('quarantines a corrupt journal as *.corrupt-* instead of overwriting it on the next append', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      mkdirSync(join(dir, 'turn-marks'), { recursive: true });
      const corrupt = '{"version":1,"pending":[{"turnId":"t_lost","markTimeMs":1';
      writeFileSync(path, corrupt);

      expect(readBridgeTurnJournal(path)).toEqual([]);
      appendBridgeTurnJournalEntry(path, entry({ turnId: 't_new', markTimeMs: 5 }));

      expect(readBridgeTurnJournal(path).map(e => e.turnId)).toEqual(['t_new']);
      const quarantined = readdirSync(join(dir, 'turn-marks')).filter(f => f.startsWith('session.json.corrupt-'));
      expect(quarantined).toHaveLength(1);
      expect(readFileSync(join(dir, 'turn-marks', quarantined[0]), 'utf8')).toBe(corrupt);
    } finally {
      warn.mockRestore();
    }
  });

  it('appends, reads back, removes per turn, and clears', () => {
    appendBridgeTurnJournalEntry(path, entry({
      turnId: 't1', markTimeMs: 1, linkRefMode: 'enabled',
    }));
    appendBridgeTurnJournalEntry(path, entry({ turnId: 't2', markTimeMs: 2, dispatchAttempt: 3 }));
    expect(readBridgeTurnJournal(path)).toMatchObject([
      { turnId: 't1', linkRefMode: 'enabled' },
      { turnId: 't2', dispatchAttempt: 3 },
    ]);

    removeBridgeTurnJournalEntry(path, 't1');
    expect(readBridgeTurnJournal(path).map(e => e.turnId)).toEqual(['t2']);

    // Removing the last entry deletes the file entirely.
    removeBridgeTurnJournalEntry(path, 't2', 3);
    expect(readBridgeTurnJournal(path)).toEqual([]);
    expect(existsSync(path)).toBe(false);

    appendBridgeTurnJournalEntry(path, entry({ turnId: 't3' }));
    clearBridgeTurnJournal(path);
    expect(readBridgeTurnJournal(path)).toEqual([]);
  });

  it('round-trips Doubao export anchors, reads legacy checkpoints, and drops only malformed optional state', () => {
    const doubaoExport = { trajectoryOffset: 123, calls: [
      { id: 'call-1', description: '描述一' },
      { id: 'call-2' },
      { id: 'call-3', description: '描述一' },
      { id: 'call-4', anchor: '已查找文件内容 "quota" in /workspace/demo/src' },
      { id: 'call-5', awaitingDeviceName: true as const },
    ] };
    appendBridgeTurnJournalEntry(path, entry({ doubaoExport }));
    expect(readBridgeTurnJournal(path)[0]?.doubaoExport).toEqual(doubaoExport);

    // Journals written before deterministic anchors contain only id/description.
    const legacy = { trajectoryOffset: 122, calls: [{ id: 'legacy' }, { id: 'legacy-desc', description: '旧描述' }] };
    writeFileSync(path, JSON.stringify({ version: 1, pending: [entry({ doubaoExport: legacy })] }));
    expect(readBridgeTurnJournal(path)[0]?.doubaoExport).toEqual(legacy);

    for (const call of [{ id: '' }, { id: 'bad-anchor', anchor: 42 }, { id: 'bad-pending', awaitingDeviceName: false }]) {
      const malformed = entry();
      writeFileSync(path, JSON.stringify({ version: 1, pending: [{
        ...malformed, doubaoExport: { trajectoryOffset: 123, calls: [call] },
      }] }));
      const recovered = readBridgeTurnJournal(path);
      expect(recovered).toHaveLength(1);
      expect(recovered[0]?.turnId).toBe('turn-1');
      expect(recovered[0]?.doubaoExport).toBeUndefined();
    }
  });

  describe('Antigravity restart cursor', () => {
    const cursor = { transcriptPath: 'transcript.jsonl', transcriptFileIdentity: 'file-1' };

    it('round-trips the restart boundary, command provenance and launch steps alongside legacy cursors', () => {
      const foldedCommandRuns = [
        { taskId: 'work/task-early', runningStep: 0, timerTaskKind: 'other' as const, description: 'temporary detail' },
        { taskId: 'work/task_later.2' },
        { taskId: 'agent-folded', kind: 'subagent' as const, runningStep: 2 },
        { taskId: 'agent-stepless', kind: 'subagent' as const, ownerStep: 0 },
      ];
      const backgroundLaunchSteps = { 'agent-1': 0, 'work/task-cron': 8 };
      writeBridgeTurnJournal(path, [
        entry({ turnId: 'legacy', antigravityCursor: cursor }),
        entry({ turnId: 'new', antigravityCursor: { ...cursor, lastServerRestartStep: 0, foldedCommandRuns, backgroundLaunchSteps } }),
      ]);
      expect(readBridgeTurnJournal(path).map(item => item.antigravityCursor)).toEqual([cursor, {
        ...cursor, lastServerRestartStep: 0, backgroundLaunchSteps,
        foldedCommandRuns: [
          { taskId: 'work/task-early', runningStep: 0, timerTaskKind: 'other' },
          { taskId: 'work/task_later.2' }, { taskId: 'agent-folded', kind: 'subagent', runningStep: 2 },
          { taskId: 'agent-stepless', kind: 'subagent', ownerStep: 0 },
        ],
      }]);
    });

    it('rejects malformed or oversized provenance as a cursor without losing the pending turn', () => {
      const tooMany = Array.from({ length: 257 }, (_, i) => [`task-${i}`, i] as const);
      const invalid = [
        { lastServerRestartStep: -1 }, { lastServerRestartStep: 1.5 }, { lastServerRestartStep: '2' },
        { foldedCommandRuns: {} }, { foldedCommandRuns: [null] },
        { foldedCommandRuns: [{ taskId: '' }] }, { foldedCommandRuns: [{ taskId: 'task with space' }] },
        { foldedCommandRuns: [{ taskId: 't'.repeat(513) }] },
        { foldedCommandRuns: [{ taskId: 'task-1', runningStep: -1 }] },
        { foldedCommandRuns: [{ taskId: 'task-1', runningStep: Number.MAX_SAFE_INTEGER + 1 }] },
        { foldedCommandRuns: [{ taskId: 'task-1', timerTaskKind: 'timer' }] },
        { foldedCommandRuns: [{ taskId: 'agent-child', kind: 'timer' }] },
        { foldedCommandRuns: [{ taskId: 'agent-child', kind: 'subagent', timerTaskKind: 'other' }] },
        { foldedCommandRuns: [{ taskId: 'work/task-child', kind: 'subagent' }] },
        { foldedCommandRuns: [{ taskId: 'agent-child', kind: 'subagent', runningStep: 2, ownerStep: 1 }] },
        { foldedCommandRuns: [{ taskId: 'agent-child', kind: 'subagent', ownerStep: -1 }] },
        { foldedCommandRuns: [{ taskId: 'work/task-child', ownerStep: 1 }] },
        { foldedCommandRuns: [{ taskId: 'task-1', runningStep: 1 }, { taskId: 'task-1', runningStep: 2 }] },
        { foldedCommandRuns: tooMany.map(([taskId]) => ({ taskId })) },
        { backgroundLaunchSteps: [] }, { backgroundLaunchSteps: { 'task?': 1 } },
        { backgroundLaunchSteps: { ['__proto__']: 1 } }, { backgroundLaunchSteps: { 'task-1': 2.5 } },
        { backgroundLaunchSteps: Object.fromEntries(tooMany) },
      ];
      mkdirSync(join(dir, 'turn-marks'), { recursive: true });
      const marks = invalid.map((_, i) => entry({ turnId: `turn-${i}` }));
      writeFileSync(path, JSON.stringify({ version: 1, pending: marks.map((mark, i) => ({
        ...mark, antigravityCursor: { ...cursor, ...invalid[i] },
      })) }));
      expect(readBridgeTurnJournal(path)).toEqual(marks);
    });

    it('captures bounded active launch steps and folded runs without invalidating the byte cursor', () => {
      const launches = Array.from({ length: 257 }, (_, i) => [`work/task-${i}`, i] as const);
      const state = {
        ...cursor, lastServerRestartStep: 0,
        foldedCommandRuns: [...launches.map(([taskId, runningStep]) => ({ taskId, runningStep })), { taskId: 'bad id' }],
        activeDaemonTaskIds: [...launches.map(([id]) => id), 'bad id'],
        pendingSubagentIds: ['agent-1'],
        backgroundLaunchSteps: { ...Object.fromEntries([...launches].reverse()), 'agent-1': 300, 'bad id': 400, inactive: 500 },
      };
      writeBridgeTurnJournal(path, [entry({ antigravityCursor: antigravityCursorFromState(state) })]);
      expect(readBridgeTurnJournal(path)[0]?.antigravityCursor).toEqual({
        ...cursor, lastServerRestartStep: 0,
        foldedCommandRuns: launches.slice(1).map(([taskId, runningStep]) => ({ taskId, runningStep })),
        backgroundLaunchSteps: { ...Object.fromEntries(launches.slice(2)), 'agent-1': 300 },
      });
    });
  });

  it('re-marking the same turnId+attempt replaces the old entry', () => {
    appendBridgeTurnJournalEntry(path, entry({ turnId: 't1', offsetAtMark: 10 }));
    appendBridgeTurnJournalEntry(path, entry({ turnId: 't1', offsetAtMark: 99 }));
    const entries = readBridgeTurnJournal(path);
    expect(entries).toHaveLength(1);
    expect(entries[0].offsetAtMark).toBe(99);
  });

  it('treats malformed or wrong-shape files as empty', () => {
    writeBridgeTurnJournal(path, [entry()]);
    writeFileSync(path, 'not json');
    expect(readBridgeTurnJournal(path)).toEqual([]);
    writeFileSync(path, JSON.stringify({ version: 99, pending: [entry()] }));
    expect(readBridgeTurnJournal(path)).toEqual([]);
    writeFileSync(path, JSON.stringify({ version: 1, pending: [{ turnId: 42 }] }));
    expect(readBridgeTurnJournal(path)).toEqual([]);
  });

  it('bounds journal growth by shedding oldest entries', () => {
    const many = Array.from({ length: 50 }, (_, i) => entry({ turnId: `t${i}`, markTimeMs: i }));
    writeBridgeTurnJournal(path, many);
    const kept = readBridgeTurnJournal(path);
    expect(kept.length).toBe(32);
    expect(kept[0].turnId).toBe('t18');
    expect(kept.at(-1)!.turnId).toBe('t49');
    // Sanity: the payload really is a single JSON object, not an append log.
    expect(JSON.parse(readFileSync(path, 'utf8')).version).toBe(1);
  });

  it.each(['notice-first', 'final-first'] as const)('settles combined final and notice obligations in %s ACK order across a restart', (order) => {
    const turnId = 'om_combined';
    const snapshot = finalOutputSnapshot('app_test', {
      sessionId: 'session', turnId, lastUuid: 'native-final', content: 'answer',
    });
    appendBridgeTurnJournalEntry(path, entry({ turnId, handoffVersion: 1 }));
    stageBridgeFinalOutput(path, snapshot);
    const noticeId = 'c'.repeat(32);
    stageBridgeTurnNotice(path, { turnId, noticeId, message: 'warning', createdAtMs: 2_000 });
    expect(readBridgeTurnJournal(path)[0]).toMatchObject({
      pendingFinal: { intentId: snapshot.intentId }, pendingNotice: { noticeId },
    });

    if (order === 'notice-first') {
      acknowledgeBridgeTurnNotice(path, turnId, noticeId);
      expect(readBridgeTurnJournal(path)[0]?.pendingFinal?.intentId).toBe(snapshot.intentId);
      expect(readBridgeTurnJournal(path)[0]?.pendingNotice).toBeUndefined();
    } else {
      acknowledgeBridgeFinalOutput(path, snapshot);
      expect(readBridgeTurnJournal(path)[0]?.pendingFinal).toBeUndefined();
      expect(readBridgeTurnJournal(path)[0]?.pendingNotice?.noticeId).toBe(noticeId);
    }

    // The journal has no process-local state: this disk round trip is the same
    // handoff a restarted worker performs before delivering the other ACK.
    writeBridgeTurnJournal(path, readBridgeTurnJournal(path));
    expect(readBridgeTurnJournal(path)).toHaveLength(1);

    if (order === 'notice-first') acknowledgeBridgeFinalOutput(path, snapshot);
    else acknowledgeBridgeTurnNotice(path, turnId, noticeId);
    expect(readBridgeTurnJournal(path)).toEqual([]);
  });

  it('pins a staged notice until exact ACK without ever restoring its business owner', () => {
    const noticeId = 'a'.repeat(32);
    appendBridgeTurnJournalEntry(path, entry({ turnId: 'om_notice', fingerprint: 'question',
      nativeUserProof: { uuid: 'native-user', hash: 'hash', timestampMs: 1_000_000, trajectoryOffset: 0 } }));
    stageBridgeTurnNotice(path, { turnId: 'om_notice', noticeId, message: 'Open the Web terminal', createdAtMs: 1_000_100 });
    expect(readBridgeTurnJournal(path)[0]?.pendingNotice).toEqual({
      noticeId, message: 'Open the Web terminal', createdAtMs: 1_000_100,
    });
    expect(readBridgeTurnJournal(path)[0]).toEqual({
      turnId: 'om_notice', markTimeMs: 1_000_000, jsonlPath: 'structured-notice', offsetAtMark: 0,
      pendingNotice: { noticeId, message: 'Open the Web terminal', createdAtMs: 1_000_100 },
    });
    expect(selectRestorableBridgeTurns(readBridgeTurnJournal(path), {
      currentJsonlPath: '/tmp/session.jsonl', nowMs: 1_000_100,
    })).toEqual([]);

    // Ordinary lifecycle rewrites cannot silently discard the owed notice.
    removeBridgeTurnJournalEntry(path, 'om_notice');
    clearBridgeTurnJournal(path);
    expect(readBridgeTurnJournal(path)[0]?.pendingNotice?.noticeId).toBe(noticeId);
    expect(() => stageBridgeTurnNotice(path, {
      turnId: 'om_notice', noticeId: 'b'.repeat(32), message: 'conflict', createdAtMs: 1_000_101,
    })).toThrow('bridge_notice_conflict');
    acknowledgeBridgeTurnNotice(path, 'om_notice', 'b'.repeat(32));
    expect(readBridgeTurnJournal(path)[0]?.pendingNotice?.noticeId).toBe(noticeId);

    acknowledgeBridgeTurnNotice(path, 'om_notice', noticeId);
    expect(readBridgeTurnJournal(path)).toEqual([]);
    expect(existsSync(path)).toBe(false);
  });
});

describe('selectRestorableBridgeTurns', () => {
  const now = 10_000_000;

  it('keeps only same-file, fresh entries, sorted by mark time', () => {
    const entries = [
      entry({ turnId: 'newer', jsonlPath: '/a.jsonl', markTimeMs: now - 1_000 }),
      entry({ turnId: 'rotated', jsonlPath: '/b.jsonl', markTimeMs: now - 1_000 }),
      entry({ turnId: 'older', jsonlPath: '/a.jsonl', markTimeMs: now - 5_000 }),
      entry({ turnId: 'stale', jsonlPath: '/a.jsonl', markTimeMs: now - BRIDGE_TURN_RESTORE_MAX_AGE_MS - 1 }),
    ];
    const restorable = selectRestorableBridgeTurns(entries, { currentJsonlPath: '/a.jsonl', nowMs: now });
    expect(restorable.map(e => e.turnId)).toEqual(['older', 'newer']);
  });

  it('excludes durable turns (dispatchAttempt set) — they self-recover, restoring would double-deliver', () => {
    // A durable turn has its own cross-restart recovery owner (daemon
    // queuedActivation* write-ahead + receipt auto-redispatch). Restoring it
    // from the journal too would post the recovered partial AND the
    // re-dispatched attempt (same turnId, different lastUuid → daemon dedupe
    // can't collapse them). The write side no longer journals durable turns;
    // this guards a journal left behind by a pre-fix build across an upgrade.
    const entries = [
      entry({ turnId: 'plain', jsonlPath: '/a.jsonl', markTimeMs: now - 1_000 }),
      entry({ turnId: 'durable', jsonlPath: '/a.jsonl', markTimeMs: now - 2_000, dispatchAttempt: 1 }),
    ];
    const restorable = selectRestorableBridgeTurns(entries, { currentJsonlPath: '/a.jsonl', nowMs: now });
    expect(restorable.map(e => e.turnId)).toEqual(['plain']);
  });
});

describe('restore scope against CLI generations (#2727)', () => {
  const now = 10_000_000;

  it('a re-attach restores only turns marked into the CLI that is still running', () => {
    // 15:04 turn written into a CLI that later crashed and was relaunched in
    // the same worker at 15:09; 10:06 turn written into the relaunched one.
    const cliStartedAt = now - 60_000;
    const entries = [
      entry({ turnId: 'before-relaunch', jsonlPath: '/a.jsonl', markTimeMs: cliStartedAt - 5 * 60_000 }),
      entry({ turnId: 'live', jsonlPath: '/a.jsonl', markTimeMs: cliStartedAt + 30_000 }),
    ];
    expect(selectRestorableBridgeTurns(entries, { currentJsonlPath: '/a.jsonl', nowMs: now, liveCliStartedAtMs: cliStartedAt })
      .map(e => e.turnId)).toEqual(['live']);
    // Without a surviving CLI (a cold start relaunches it) the scope is unchanged.
    expect(selectRestorableBridgeTurns(entries, { currentJsonlPath: '/a.jsonl', nowMs: now })
      .map(e => e.turnId)).toEqual(['before-relaunch', 'live']);
  });

  it('keeps a mark inside the start-time read slack', () => {
    const cliStartedAt = now - 60_000;
    const entries = [
      entry({ turnId: 'within', jsonlPath: '/a.jsonl', markTimeMs: cliStartedAt - LIVE_CLI_START_TOLERANCE_MS }),
      entry({ turnId: 'beyond', jsonlPath: '/a.jsonl', markTimeMs: cliStartedAt - LIVE_CLI_START_TOLERANCE_MS - 1 }),
    ];
    expect(selectRestorableBridgeTurns(entries, { currentJsonlPath: '/a.jsonl', nowMs: now, liveCliStartedAtMs: cliStartedAt })
      .map(e => e.turnId)).toEqual(['within']);
  });

  it('a turn the relaunched CLI claimed is restored on re-attach, at its original mark', () => {
    // Written into the crashed CLI; the relaunched one (still alive) claimed it
    // and was killed before writing the carry-over.
    const cliStartedAt = now - 60_000;
    const entries = [
      entry({ turnId: 'claimed', jsonlPath: '/a.jsonl', markTimeMs: cliStartedAt - 5 * 60_000, claimedAtMs: cliStartedAt + 500 }),
      entry({ turnId: 'unclaimed', jsonlPath: '/a.jsonl', markTimeMs: cliStartedAt - 5 * 60_000 }),
    ];
    const restorable = selectRestorableBridgeTurns(entries, { currentJsonlPath: '/a.jsonl', nowMs: now, liveCliStartedAtMs: cliStartedAt });
    expect(restorable.map(e => [e.turnId, e.markTimeMs])).toEqual([['claimed', cliStartedAt - 5 * 60_000]]);
  });

  it('a new CLI generation claims what the retired one left and drops nothing', () => {
    const retiredAt = 5_000;
    const entries = [
      entry({ turnId: 'old', markTimeMs: retiredAt - 1 }),
      entry({ turnId: 'at-retire', markTimeMs: retiredAt }),
      entry({ turnId: 'claimed-before', markTimeMs: 1_000, claimedAtMs: retiredAt - 10 }),
      entry({ turnId: 'new', markTimeMs: retiredAt + 1 }),
    ];
    const { entries: next, claimed } = claimRetiredGenerationEntries(entries, retiredAt, 9_000);
    expect(claimed).toBe(3);
    expect(next.map(e => [e.turnId, e.markTimeMs, e.claimedAtMs])).toEqual([
      ['old', retiredAt - 1, 9_000],
      ['at-retire', retiredAt, 9_000],
      ['claimed-before', 1_000, 9_000],
      ['new', retiredAt + 1, undefined],
    ]);
  });

  it('once the claiming generation writes, only claims still queued for it survive', () => {
    const entries = [
      entry({ turnId: 'live', markTimeMs: 9_500 }),
      entry({ turnId: 'queued', markTimeMs: 1_000, claimedAtMs: 9_000 }),
      entry({ turnId: 'nobody', markTimeMs: 1_100, claimedAtMs: 9_000 }),
    ];
    expect(entriesStillOwned(entries, new Set(['queued'])).map(e => e.turnId)).toEqual(['live', 'queued']);
  });

  it('reads a claim back, and drops a malformed one without losing the entry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-claim-'));
    try {
      const path = join(dir, 'turn-marks', 's.json');
      writeBridgeTurnJournal(path, [
        entry({ turnId: 'claimed', claimedAtMs: 7_000 }),
        { ...entry({ turnId: 'bad-claim' }), claimedAtMs: 'soon' } as unknown as BridgeTurnJournalEntry,
      ]);
      expect(readBridgeTurnJournal(path).map(e => [e.turnId, e.claimedAtMs])).toEqual([['claimed', 7_000], ['bad-claim', undefined]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('worker: settling takeover claims as the new CLI generation writes (#2727)', () => {
  it('keeps the claim of a turn still queued to be written, releases the rest, then that one once written', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-settle-'));
    try {
      const path = join(dir, 'turn-marks', 's.json');
      writeBridgeTurnJournal(path, [
        entry({ turnId: 'om_queued', markTimeMs: 1_000, claimedAtMs: 9_000 }),
        entry({ turnId: 'om_nobody', markTimeMs: 1_100, claimedAtMs: 9_000 }),
        entry({ turnId: 'om_live', markTimeMs: 9_500 }),
      ]);
      const scope: Record<string, unknown> = {
        journalHasTakeoverClaims: true,
        pendingMessages: [{ turnId: 'om_queued', content: 'carried over' }],
        readBridgeTurnJournal, writeBridgeTurnJournal, clearBridgeTurnJournal, entriesStillOwned,
        log: () => {},
      };
      const settle = loadWorkerFunction<(path: string) => void>('settleJournalTakeoverClaims', scope);
      settle(path);
      expect(readBridgeTurnJournal(path).map(e => e.turnId)).toEqual(['om_queued', 'om_live']);
      expect(scope.journalHasTakeoverClaims).toBe(true);
      // The carried-over turn was written (its re-mark replaces the claim in
      // production; here it simply leaves the queue unwritten-for).
      scope.pendingMessages = [];
      settle(path);
      expect(readBridgeTurnJournal(path).map(e => e.turnId)).toEqual(['om_live']);
      expect(scope.journalHasTakeoverClaims).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('planBridgeTurnRecovery', () => {
  it('rejects a legacy zero-offset recovery range larger than the bounded budget', () => {
    const fileSize = 1_627_904_136;
    expect(planBridgeTurnRecovery([entry({ offsetAtMark: 0 })], fileSize)).toEqual({
      kind: 'skip',
      reason: 'range-too-large',
      fromOffset: 0,
      recoveryBytes: fileSize,
      maxBytes: BRIDGE_TURN_RECOVERY_MAX_BYTES,
    });
  });

  it('recovers only the bounded tail when the journal captured the mark offset', () => {
    const fileSize = 1_627_904_136;
    const fromOffset = fileSize - 4_096;
    expect(planBridgeTurnRecovery([entry({ offsetAtMark: fromOffset })], fileSize)).toEqual({
      kind: 'recover',
      fromOffset,
      recoveryBytes: 4_096,
    });
  });

  it('uses the earliest offset across multiple pending turns', () => {
    expect(planBridgeTurnRecovery([
      entry({ turnId: 'later', offsetAtMark: 9_000 }),
      entry({ turnId: 'earlier', offsetAtMark: 1_000 }),
    ], 10_000, 9_000)).toEqual({
      kind: 'recover',
      fromOffset: 1_000,
      recoveryBytes: 9_000,
    });
  });

  it('accepts a range exactly at the byte budget and skips the next byte', () => {
    const atBoundary = entry({ offsetAtMark: 1_000 });
    expect(planBridgeTurnRecovery([atBoundary], 2_000, 1_000)).toMatchObject({
      kind: 'recover', recoveryBytes: 1_000,
    });
    expect(planBridgeTurnRecovery([atBoundary], 2_001, 1_000)).toMatchObject({
      kind: 'skip', reason: 'range-too-large', recoveryBytes: 1_001,
    });
  });

  it.each([Number.NaN, -1])('fails closed on invalid file size %s', fileSize => {
    expect(planBridgeTurnRecovery([entry()], fileSize)).toMatchObject({
      kind: 'skip', reason: 'invalid-file-size', recoveryBytes: 0,
    });
  });

  it('fails closed on offsets beyond a truncated rollout', () => {
    expect(planBridgeTurnRecovery([entry({ offsetAtMark: 101 })], 100)).toEqual({
      kind: 'skip',
      reason: 'invalid-offset',
      fromOffset: 100,
      recoveryBytes: 0,
      maxBytes: BRIDGE_TURN_RECOVERY_MAX_BYTES,
    });
  });
});

describe('BridgeRestoreGate (restore at most once, only on the first baseline)', () => {
  it('allows restore on the first baseline, refuses every later baseline', () => {
    const gate = new BridgeRestoreGate();
    // First baseline of a fresh worker process (daemon restart / crash) — the
    // one baseline with no competing recovery owner.
    expect(gate.mayRestoreOnThisBaseline()).toBe(true);
    // Peeking again without a generation retiring must NOT flip it: an empty
    // first baseline that never restored still needs to restore if the file
    // shows up on a lazy re-baseline within the same generation.
    expect(gate.mayRestoreOnThisBaseline()).toBe(true);
  });

  it('disarms after a CLI generation is retired (in-worker restart)', () => {
    const gate = new BridgeRestoreGate();
    // A watcher teardown ends the first CLI generation. Every baseline after
    // this is an in-worker restart whose carryover already re-delivers the
    // interrupted turn — restoring again would double-deliver.
    gate.markGenerationRetired();
    expect(gate.mayRestoreOnThisBaseline()).toBe(false);
    // Idempotent + terminal: further retirements keep it disarmed.
    gate.markGenerationRetired();
    expect(gate.mayRestoreOnThisBaseline()).toBe(false);
  });
});

describe('restore semantics against the real queue + gate', () => {
  // Timeline: an old completed turn, then the interrupted turn's user line and
  // partial assistant output, then the worker died. The new generation
  // re-marks from the journal and re-drains from the recorded offset.
  const markTimeMs = 1_700_000_000_000;
  const cutoffMs = markTimeMs - 5_000; // same guard the fingerprint switch uses
  const larkMessage = '@Bot 检查部署结果并汇报';

  function restoredQueueWithEvents(events: TranscriptEvent[]): BridgeTurnQueue {
    const q = new BridgeTurnQueue();
    q.mark(
      'turn-interrupted',
      makeFingerprint(larkMessage),
      markTimeMs,
      normaliseForFingerprint(larkMessage),
      undefined,
      { restoredFromJournal: true, linkRefMode: 'enabled' },
    );
    const { history, live } = splitTranscriptEventsByCutoff(events, cutoffMs);
    q.absorb(history);
    if (live.length > 0) q.ingest(live, '/tmp/session.jsonl');
    return q;
  }

  const oldTurnEvents = [
    user('old-u', '<user_message>早先的问题</user_message>', markTimeMs - 60_000),
    assistant('old-a', '早先的回答', markTimeMs - 55_000),
  ];
  const interruptedTurnEvents = [
    user('cur-u', `<user_message>${larkMessage}</user_message>`, markTimeMs + 1_000),
    assistant('cur-a', '部署已验证，fleet 全部在线。正准备汇报时被杀。', markTimeMs + 20_000),
  ];

  it('recovers the interrupted turn: history absorbed, live attributed, restored flag set', () => {
    const q = restoredQueueWithEvents([...oldTurnEvents, ...interruptedTurnEvents]);
    const ready = q.drainEmittable();
    expect(ready).toHaveLength(1);
    expect(ready[0].turnId).toBe('turn-interrupted');
    expect(ready[0].restoredFromJournal).toBe(true);
    expect(ready[0].linkRefMode).toBe('enabled');
    // Only the interrupted turn's assistant text — the old turn was absorbed.
    expect(ready[0].assistantUuids).toEqual(['cur-a']);
  });

  it('recovers a legacy journal mark with a literal line-ending backslash', () => {
    const legacyMessage = 'echo foo\\\nbar with enough content to identify the turn';
    // Freeze the pre-upgrade on-disk format explicitly. Re-normalising this
    // value cannot migrate it: its newline has already become a space.
    const legacyNormalized = legacyMessage.replace(/\s+/g, ' ').trim();
    const evidence: boolean[] = [];
    const q = new BridgeTurnQueue(undefined, undefined, (_turn, e) => evidence.push(e.fullContentMatch));
    q.mark('turn-legacy-journal', legacyNormalized.slice(0, 30), markTimeMs, legacyNormalized, undefined, {
      restoredFromJournal: true,
    });
    const { history, live } = splitTranscriptEventsByCutoff([
      ...oldTurnEvents,
      user('legacy-u', legacyMessage, markTimeMs + 1_000),
      assistant('legacy-a', 'recovered reply', markTimeMs + 2_000),
    ], cutoffMs);
    q.absorb(history);
    q.ingest(live, '/tmp/session.jsonl');

    const ready = q.drainEmittable();
    expect(ready.map(turn => turn.turnId)).toEqual(['turn-legacy-journal']);
    expect(ready[0].assistantUuids).toEqual(['legacy-a']);
    expect(ready[0].restoredFromJournal).toBe(true);
    expect(evidence).toEqual([true]);
  });

  it('suppresses the recovered turn when a persisted send marker already covers it (已 send)', () => {
    const q = restoredQueueWithEvents([...oldTurnEvents, ...interruptedTurnEvents]);
    const [turn] = q.drainEmittable();
    // turn-sends markers persist across restarts; the model sent this text
    // mid-turn before the kill.
    const markers: BridgeSendMarker[] = [{
      sentAtMs: markTimeMs + 15_000,
      contentLength: normaliseForFingerprint('部署已验证，fleet 全部在线。正准备汇报时被杀。').length,
    }];
    expect(shouldSuppressBridgeEmit(
      { markTimeMs: turn.markTimeMs, isLocal: turn.isLocal, finalText: '部署已验证，fleet 全部在线。正准备汇报时被杀。' },
      undefined,
      markers,
      false,
    )).toBe(true);
  });

  it('emits the recovered turn when nothing was sent (未 send / 部分输出)', () => {
    const q = restoredQueueWithEvents([...oldTurnEvents, ...interruptedTurnEvents]);
    const [turn] = q.drainEmittable();
    expect(shouldSuppressBridgeEmit(
      { markTimeMs: turn.markTimeMs, isLocal: turn.isLocal, finalText: '部署已验证，fleet 全部在线。正准备汇报时被杀。' },
      undefined,
      [],
      false,
    )).toBe(false);
  });

  it('holds a restored turn whose user line landed but produced no output yet, and prunes one whose user line never landed (无输出)', () => {
    // Case A: user line landed, no assistant text — started turn is held (not
    // popped, not pruned) so a post-restart continuation can still attach.
    const started = restoredQueueWithEvents([...oldTurnEvents, interruptedTurnEvents[0]]);
    expect(started.drainEmittable()).toHaveLength(0);
    expect(started.pruneExpired(1, markTimeMs + 10 * 60_000)).toHaveLength(0);
    expect(started.peek()[0]?.started).toBe(true);

    // Case B: the kill happened before Claude wrote the user line — the mark
    // never starts and the TTL sweep retires it.
    const neverStarted = restoredQueueWithEvents(oldTurnEvents);
    expect(neverStarted.drainEmittable()).toHaveLength(0);
    const expired = neverStarted.pruneExpired(1, markTimeMs + 10 * 60_000);
    expect(expired.map(t => t.turnId)).toEqual(['turn-interrupted']);
  });

  it('a stray prior-turn assistant tail after the cutoff only synthesizes a local turn, which the non-adopt gate suppresses', () => {
    // The previous turn's late assistant flush can land after cutoff without a
    // matching user line. It must not be attributed to the restored Lark turn,
    // and its synthesized local turn is always suppressed in non-adopt mode.
    const q = restoredQueueWithEvents([
      assistant('stray-a', '上一轮迟到的输出', markTimeMs - 2_000),
      ...interruptedTurnEvents,
    ]);
    const ready = q.drainEmittable();
    const larkTurn = ready.find(t => t.turnId === 'turn-interrupted');
    expect(larkTurn?.assistantUuids).toEqual(['cur-a']);
    for (const t of ready.filter(t => t.turnId !== 'turn-interrupted')) {
      expect(t.isLocal).toBe(true);
      expect(shouldSuppressBridgeEmit(
        { markTimeMs: t.markTimeMs, isLocal: t.isLocal },
        undefined,
        [],
        false,
      )).toBe(true);
    }
  });
});
