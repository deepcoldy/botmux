/**
 * Defensive boundary tests for #4960 (fingerprint-less pending FIFO head):
 *   1. Bounded `writeInFlight` hold (`WRITE_IN_FLIGHT_HOLD_MAX_MS`) so a leaked
 *      write hold cannot block strict FIFO expiry indefinitely.
 *   2. Per-turn `try/catch` around `send` inside `settleExpiredTurns` so a
 *      throwing IPC notification does not skip sibling turns or abort
 *      `bridgeIngest`.
 *   3. Finite & future-bounded `markTimeMs` in `bridge-turn-journal` and
 *      `BridgeTurnQueue` so non-finite or far-future timestamps cannot stall
 *      strict FIFO TTL expiry until wall clock catches up.
 */
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import {
  BRIDGE_TURN_MARK_MAX_FUTURE_SKEW_MS,
  BRIDGE_TURN_RESTORE_MAX_AGE_MS,
  BridgeRestoreGate,
  clearBridgeTurnJournal,
  planBridgeTurnRecovery,
  readBridgeTurnJournal,
  selectRestorableBridgeTurns,
  stageBridgeTurnNotice,
  writeBridgeTurnJournal,
  type BridgeTurnJournalEntry,
} from '../src/services/bridge-turn-journal.js';
import {
  BRIDGE_FINGERPRINT_FULL_SCAN_AFTER_MS,
  BRIDGE_FINGERPRINT_FULL_SCAN_INTERVAL_MS,
  BRIDGE_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
  BRIDGE_HELD_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
  BridgeTurnQueue,
  CLI_QUEUE_HOLD_MAX_MS,
  WRITE_IN_FLIGHT_HOLD_MAX_MS,
  isHeldPendingMark,
  makeFingerprint,
  normaliseForFingerprint,
} from '../src/services/bridge-turn-queue.js';
import { decideFingerprintSwitch, foreignNativeSessionIds } from '../src/services/bridge-rotation-policy.js';
import {
  drainTranscript,
  findJsonlContainingFingerprint,
  findJsonlsContainingExactContent,
  splitTranscriptEventsByCutoff,
  type TranscriptEvent,
} from '../src/services/claude-transcript.js';
import { baselineJsonlCursor } from '../src/services/jsonl-cursor.js';

const TTL = 120_000;
const tempDirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function userEvent(uuid: string, content: string, timestampMs: number): TranscriptEvent {
  return {
    type: 'user',
    uuid,
    timestamp: new Date(timestampMs).toISOString(),
    message: { role: 'user', content },
  };
}

function realExpiryHarness(
  queue: BridgeTurnQueue,
  dir: string,
  own: string,
  apply: (path: string) => void,
  opts: {
    send?: (msg: unknown) => void;
    journalBridgeTurnClear?: (turnId: string, dispatchAttempt?: number) => void;
    drainSecondaryPaths?: () => void;
    log?: (msg: string) => void;
  } = {},
) {
  const ownSid = '11111111-1111-4111-8111-111111111111';
  const send = opts.send ?? vi.fn();
  const journalBridgeTurnClear = opts.journalBridgeTurnClear ?? vi.fn();
  const drainSecondaryPaths = opts.drainSecondaryPaths ?? vi.fn();
  const log = opts.log ?? vi.fn();
  const scope: Record<string, unknown> = {
    bridgeJsonlDir: dir,
    bridgeJsonlPath: own,
    bridgeBaselineDone: true,
    bridgeOffset: 0,
    existsSyncSafe: () => true,
    bridgeQueue: queue,
    drainTranscript,
    BRIDGE_PENDING_TURN_TTL_MS: TTL,
    bridgeFingerprintScanLastMs: new Map<string, number>(),
    bridgeFingerprintLastFullScanMs: new Map<string, number>(),
    bridgeFingerprintLastAbstain: new Map<string, unknown>(),
    BRIDGE_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
    BRIDGE_FINGERPRINT_FULL_SCAN_AFTER_MS,
    BRIDGE_FINGERPRINT_FULL_SCAN_INTERVAL_MS,
    BRIDGE_HELD_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
    isHeldPendingMark,
    bridgeKnownSessionIds: new Set<string>(),
    bridgeCliProvenSessionIds: new Set<string>(),
    lastInitConfig: { sessionId: ownSid, larkAppId: 'cli_app' },
    sessionStore: { loadAllSessionsSnapshot: () => new Map([[ownSid, { sessionId: ownSid, status: 'active' }]]) },
    decideFingerprintSwitch,
    foreignNativeSessionIds,
    findJsonlContainingFingerprint,
    findJsonlsContainingExactContent,
    bridgeApplyFingerprintSwitch: apply,
    journalBridgeTurnClear,
    drainSecondaryPaths,
    bridgeProbeOpenSessionIds: () => {},
    maybeFollowSessionRotationViaPid: () => 'unavailable',
    shouldRunQuietRotation: () => false,
    noteFoldReadOffsets: () => {},
    updateProvisionalExitWatch: () => {},
    observeClaudeBackgroundTasks: () => {},
    modelRequestClock: { observe: () => {} },
    maybeEmitStructuredRateLimit: () => {},
    maybeFailWorkflowOnGoalAbort: () => {},
    observeModelFallbackEvents: () => {},
    observeCurrentCliRecap: () => undefined,
    claudeTranscriptTurnEnd: { observe: () => {}, endedForMs: () => undefined },
    emitReadyTurns: () => {},
    reconcileClaudeOpenTurnWatchdogAfterIngest: () => {},
    send,
    log,
  };
  scope.bridgeForeignSessionIds = loadWorkerFunction('bridgeForeignSessionIds', scope);
  scope.maybeSwitchBridgeJsonl = loadWorkerFunction('maybeSwitchBridgeJsonl', scope);
  return { scope, send, journalBridgeTurnClear, drainSecondaryPaths, log };
}

describe('#4960-1: writeInFlight max age bound', () => {
  it('shields a normal in-flight write across many ticks up to WRITE_IN_FLIGHT_HOLD_MAX_MS, then settles normally after release', () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const T = Date.now();
    const dir = makeTempDir('bridge-4960-write-normal-');
    const own = join(dir, 'own.jsonl');
    const targetB = join(dir, '55555555-5555-4555-8555-555555555555.jsonl');
    const textB = '<user_message>successor behind active writer 4960</user_message>';
    const userB = userEvent('u-b-normal', textB, T + 95_000);
    writeFileSync(own, '');
    writeFileSync(targetB, JSON.stringify(userB) + '\n');
    utimesSync(targetB, new Date(T - 6_000), new Date(T - 6_000));

    const queue = new BridgeTurnQueue();
    queue.mark('head-writing', undefined, T);
    queue.mark('successor', makeFingerprint(textB), T, normaliseForFingerprint(textB));
    queue.holdForWrite('head-writing', undefined, T);
    expect(queue.peek()[0]?.writeHoldStartedAtMs).toBe(T);

    const switches: string[] = [];
    const { scope, send } = realExpiryHarness(queue, dir, own, path => {
      switches.push(path);
      scope.bridgeJsonlPath = path;
      queue.ingest([userB]);
    });
    const ingest = loadWorkerFunction<() => void>('bridgeIngest', scope);

    // Advance across 20 ticks past TTL right up to the exact cap boundary.
    const stepMs = WRITE_IN_FLIGHT_HOLD_MAX_MS / 20;
    for (let i = 0; i < 20; i++) {
      vi.advanceTimersByTime(stepMs);
      ingest();
    }
    expect(Date.now()).toBe(T + WRITE_IN_FLIGHT_HOLD_MAX_MS);
    expect(switches).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    expect(queue.peek().map(t => t.turnId)).toEqual(['head-writing', 'successor']);

    // Release right at the boundary: TTL restarts from release time.
    const releaseAt = Date.now();
    queue.releaseWriteHold('head-writing', undefined, releaseAt);
    expect(queue.peek()[0]?.writeInFlight).toBeUndefined();
    expect(queue.peek()[0]?.writeHoldStartedAtMs).toBeUndefined();

    vi.advanceTimersByTime(TTL);
    ingest();
    expect(send).not.toHaveBeenCalled();
    expect(queue.peek().map(t => t.turnId)).toEqual(['head-writing', 'successor']);

    vi.advanceTimersByTime(1);
    ingest();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      type: 'turn_input_superseded',
      turnId: 'head-writing',
      reason: 'bridge_mark_expired',
      rememberTerminal: false,
    });
    expect(switches).toEqual([targetB]);
    expect(queue.peek().map(t => ({ turnId: t.turnId, started: t.started }))).toEqual([
      { turnId: 'successor', started: true },
    ]);
  });

  it('expires a leaked writeInFlight hold once past WRITE_IN_FLIGHT_HOLD_MAX_MS and unblocks strict FIFO rescue', () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const T = Date.now();
    const dir = makeTempDir('bridge-4960-write-leak-');
    const own = join(dir, 'own.jsonl');
    const targetB = join(dir, '66666666-6666-4666-8666-666666666666.jsonl');
    const textB = '<user_message>successor blocked by leaked write hold 4960</user_message>';
    const userB = userEvent('u-b-leaked', textB, T + 95_000);
    writeFileSync(own, '');
    writeFileSync(targetB, JSON.stringify(userB) + '\n');
    utimesSync(targetB, new Date(T - 6_000), new Date(T - 6_000));

    const queue = new BridgeTurnQueue();
    queue.mark('leaked-head', undefined, T);
    queue.mark('successor', makeFingerprint(textB), T, normaliseForFingerprint(textB));
    // Intentionally never call releaseWriteHold (simulates a leaked write hold).
    queue.holdForWrite('leaked-head', undefined, T);

    const switches: string[] = [];
    const { scope, send, journalBridgeTurnClear } = realExpiryHarness(queue, dir, own, path => {
      switches.push(path);
      scope.bridgeJsonlPath = path;
      queue.ingest([userB]);
    });
    const ingest = loadWorkerFunction<() => void>('bridgeIngest', scope);

    // At exact cap boundary: still held.
    vi.advanceTimersByTime(WRITE_IN_FLIGHT_HOLD_MAX_MS);
    expect(queue.peekExpired(TTL, Date.now()).map(t => t.turnId)).toEqual(['successor']);
    ingest();
    expect(switches).toEqual([]);
    expect(send).not.toHaveBeenCalled();

    // 1ms past cap: leaked write hold stops shielding, head settles, FIFO unblocks.
    vi.advanceTimersByTime(1);
    expect(queue.peekExpired(TTL, Date.now()).map(t => t.turnId)).toEqual(['leaked-head', 'successor']);
    ingest();
    expect(journalBridgeTurnClear).toHaveBeenCalledWith('leaked-head', undefined);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      type: 'turn_input_superseded',
      turnId: 'leaked-head',
      reason: 'bridge_mark_expired',
      rememberTerminal: false,
    });
    expect(switches).toEqual([targetB]);
    expect(queue.peek().map(t => ({ turnId: t.turnId, started: t.started }))).toEqual([
      { turnId: 'successor', started: true },
    ]);
  });

  it('anchors the write-hold cap to writeHoldStartedAtMs and falls through to normal maxAgeMs', () => {
    const T = Date.parse('2026-11-02T10:00:00Z');
    const q = new BridgeTurnQueue();
    q.mark('t-delayed-hold', undefined, T);
    const holdAt = T + 30_000;
    q.holdForWrite('t-delayed-hold', undefined, holdAt);

    // At T + cap + 1, hold age is only cap - 30s + 1 <= cap -> still held.
    expect(q.peekExpired(TTL, T + WRITE_IN_FLIGHT_HOLD_MAX_MS + 1)).toEqual([]);
    expect(q.pruneExpired(TTL, T + WRITE_IN_FLIGHT_HOLD_MAX_MS + 1)).toEqual([]);

    // At holdAt + cap + 1, if maxAgeMs exceeds elapsed age, stale hold clears
    // without prematurely bypassing maxAgeMs.
    const longTtl = WRITE_IN_FLIGHT_HOLD_MAX_MS + 120_000;
    expect(q.pruneExpired(longTtl, holdAt + WRITE_IN_FLIGHT_HOLD_MAX_MS + 1)).toEqual([]);
    expect(q.peek()[0]?.writeInFlight).toBeUndefined();
    expect(q.peek()[0]?.writeHoldStartedAtMs).toBeUndefined();

    // Once normal TTL is also exceeded, it expires.
    expect(q.pruneExpired(longTtl, T + longTtl + 1).map(t => t.turnId)).toEqual(['t-delayed-hold']);
  });
});

describe('#4960-2: per-turn try/catch in settleExpiredTurns', () => {
  it('continues notifying remaining conflict-group siblings and completes bridgeIngest when the first send throws', () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const T = Date.now();
    const dir = makeTempDir('bridge-4960-conflict-send-throw-');
    const own = join(dir, 'own.jsonl');
    writeFileSync(own, '');

    // Construct a real 2-turn residue conflict group so pruneExpired(onlyTurn=head)
    // atomically returns multiple turns to settleExpiredTurns in one batch.
    const textA = 'echo foo\nbar with enough content to identify the turn';
    const textB = 'echo foo\\\nbar with enough content to identify the turn';
    const withSoftNewlineResidue = (s: string) => s.replace(/\n/g, '\\\n');
    const queue = new BridgeTurnQueue();
    queue.mark('conflict-1', makeFingerprint(textA), T, normaliseForFingerprint(textA));
    queue.mark('conflict-2', makeFingerprint(textB), T + 1_000, normaliseForFingerprint(textB));
    queue.ingest([
      {
        type: 'queue-operation',
        operation: 'enqueue',
        timestamp: new Date(T + 1_500).toISOString(),
        content: withSoftNewlineResidue(textA),
      } as unknown as TranscriptEvent,
      {
        type: 'queue-operation',
        operation: 'enqueue',
        timestamp: new Date(T + 2_000).toISOString(),
        content: withSoftNewlineResidue(textB),
      } as unknown as TranscriptEvent,
    ]);
    // Sanity check: both marks are unstarted and bound in one atomic conflict group.
    expect(queue.peek().map(t => ({ turnId: t.turnId, started: t.started }))).toEqual([
      { turnId: 'conflict-1', started: false },
      { turnId: 'conflict-2', started: false },
    ]);
    expect(queue.peekExpired(TTL, T + TTL + 5_000)).toEqual([]);

    const attemptedTurnIds: string[] = [];
    const deliveredTurnIds: string[] = [];
    const logs: string[] = [];
    const send = vi.fn((msg: unknown) => {
      const m = msg as { type?: string; turnId?: string; reason?: string };
      if (m.type === 'turn_input_superseded' && m.turnId) {
        attemptedTurnIds.push(m.turnId);
        if (m.turnId === 'conflict-1') throw new Error('ipc channel closed');
        deliveredTurnIds.push(m.turnId);
      }
    });
    const { scope, journalBridgeTurnClear, drainSecondaryPaths } = realExpiryHarness(
      queue,
      dir,
      own,
      () => {},
      { send, log: msg => logs.push(msg) },
    );
    const ingest = loadWorkerFunction<() => void>('bridgeIngest', scope);

    vi.advanceTimersByTime(CLI_QUEUE_HOLD_MAX_MS + 5_000);
    expect(() => ingest()).not.toThrow();

    expect(attemptedTurnIds).toEqual(['conflict-1', 'conflict-2']);
    expect(deliveredTurnIds).toEqual(['conflict-2']);
    expect(journalBridgeTurnClear).toHaveBeenCalledWith('conflict-1', undefined);
    expect(journalBridgeTurnClear).toHaveBeenCalledWith('conflict-2', undefined);
    expect(logs.some(m => m.includes('conflict-1') && m.includes('ipc channel closed'))).toBe(true);
    expect(drainSecondaryPaths).toHaveBeenCalledTimes(1);
    expect(queue.peek()).toHaveLength(0);

    // Subsequent tick must not re-emit or resurrect any settled turn.
    ingest();
    expect(attemptedTurnIds).toEqual(['conflict-1', 'conflict-2']);
  });

  it('continues notifying remaining turns in a final-sweep batch when an earlier send throws', () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const T = Date.now();
    const dir = makeTempDir('bridge-4960-batch-send-throw-');
    const own = join(dir, 'own.jsonl');
    writeFileSync(own, '');

    const queue = new BridgeTurnQueue();
    queue.mark('batch-1', undefined, T);
    queue.mark('batch-2', undefined, T + 500);
    queue.mark('batch-3', undefined, T + 1_000);
    // Simulate a non-previewing queue so the final sweep settles all three in one batch.
    (queue as { peekExpired?: unknown }).peekExpired = undefined;

    const delivered: string[] = [];
    const logs: string[] = [];
    const send = vi.fn((msg: unknown) => {
      const m = msg as { type?: string; turnId?: string };
      if (m.turnId === 'batch-1') throw new Error('broken pipe');
      if (m.turnId) delivered.push(m.turnId);
    });
    const { scope, journalBridgeTurnClear, drainSecondaryPaths } = realExpiryHarness(
      queue,
      dir,
      own,
      () => {},
      { send, log: msg => logs.push(msg) },
    );
    const ingest = loadWorkerFunction<() => void>('bridgeIngest', scope);

    vi.advanceTimersByTime(TTL + 2_000);
    expect(() => ingest()).not.toThrow();

    expect(delivered).toEqual(['batch-2', 'batch-3']);
    expect(journalBridgeTurnClear).toHaveBeenCalledTimes(3);
    expect(logs.some(m => m.includes('batch-1') && m.includes('broken pipe'))).toBe(true);
    expect(drainSecondaryPaths).toHaveBeenCalledTimes(1);
    expect(queue.peek()).toHaveLength(0);
  });
});

describe('#4960-3: finite and future-bounded markTimeMs', () => {
  it('rejects non-finite markTimeMs and offsetAtMark from raw journal JSON (e.g. 1e309 / -1e309)', () => {
    const dir = makeTempDir('bridge-4960-journal-nonfinite-');
    const journalPath = join(dir, 'turn-marks', 'session.json');
    writeBridgeTurnJournal(journalPath, []);
    // RFC 8259 numbers like 1e309 / -1e309 parse in JS (both Node & Bun) to
    // Infinity / -Infinity where typeof === 'number' but Number.isFinite === false.
    const raw = `{"version":1,"pending":[`
      + `{"turnId":"good","markTimeMs":1700000000000,"jsonlPath":"/tmp/s.jsonl","offsetAtMark":0},`
      + `{"turnId":"pos-inf","markTimeMs":1e309,"jsonlPath":"/tmp/s.jsonl","offsetAtMark":0},`
      + `{"turnId":"neg-inf","markTimeMs":-1e309,"jsonlPath":"/tmp/s.jsonl","offsetAtMark":0},`
      + `{"turnId":"inf-offset","markTimeMs":1700000000000,"jsonlPath":"/tmp/s.jsonl","offsetAtMark":1e309}`
      + `]}`;
    writeFileSync(journalPath, raw);

    const loaded = readBridgeTurnJournal(journalPath);
    expect(loaded.map(e => e.turnId)).toEqual(['good']);
  });

  it('rejects non-finite markTimeMs but preserves far-future stamps as attribution evidence', () => {
    const now = Date.parse('2026-11-02T10:00:00Z');
    const entry = (overrides: Partial<BridgeTurnJournalEntry>): BridgeTurnJournalEntry => ({
      turnId: 't',
      markTimeMs: now - 1_000,
      jsonlPath: '/tmp/session.jsonl',
      offsetAtMark: 0,
      ...overrides,
    });

    const selected = selectRestorableBridgeTurns([
      entry({ turnId: 'nan-mark', markTimeMs: Number.NaN }),
      entry({ turnId: 'pos-inf', markTimeMs: Number.POSITIVE_INFINITY }),
      entry({ turnId: 'neg-inf', markTimeMs: Number.NEGATIVE_INFINITY }),
      entry({ turnId: 'within-skew', markTimeMs: now + BRIDGE_TURN_MARK_MAX_FUTURE_SKEW_MS }),
      entry({ turnId: 'far-future', markTimeMs: now + 3_600_000 }),
      entry({ turnId: 'far-future-claimed', markTimeMs: now - 2_000, claimedAtMs: now + 3_600_000 }),
      entry({ turnId: 'stale', markTimeMs: now - BRIDGE_TURN_RESTORE_MAX_AGE_MS - 1 }),
    ], { currentJsonlPath: '/tmp/session.jsonl', nowMs: now });

    // The selector is a pure filter: future timestamps stay verbatim so every
    // consumer (Claude attribution cutoff, Codex future gate) keeps the original
    // evidence boundary. Expiry clamping lives in the queue's expiryAnchorMs.
    expect(selected.map(e => [e.turnId, e.markTimeMs, e.claimedAtMs])).toEqual([
      ['far-future-claimed', now - 2_000, now + 3_600_000],
      ['within-skew', now + BRIDGE_TURN_MARK_MAX_FUTURE_SKEW_MS, undefined],
      ['far-future', now + 3_600_000, undefined],
    ]);
  });

  it('clamps a far-future restored journal head end-to-end in tryRestoreInterruptedBridgeTurns so FIFO expires after 1 TTL', () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const T = Date.now();
    const dir = makeTempDir('bridge-4960-restore-future-');
    const own = join(dir, 'own.jsonl');
    const targetB = join(dir, '77777777-7777-4777-8777-777777777777.jsonl');
    const journalPath = join(dir, 'turn-marks', 'session.json');
    const textB = '<user_message>successor behind far-future restored head 4960</user_message>';
    const userB = userEvent('u-b-future', textB, T + 95_000);
    writeFileSync(own, '');
    writeFileSync(targetB, JSON.stringify(userB) + '\n');
    utimesSync(targetB, new Date(T - 6_000), new Date(T - 6_000));

    // Persist a tampered / clock-jumped journal entry 1 hour in the future.
    writeBridgeTurnJournal(journalPath, [{
      turnId: 'future-head',
      markTimeMs: T + 3_600_000,
      jsonlPath: own,
      offsetAtMark: 0,
    }]);

    const queue = new BridgeTurnQueue();
    const restoreScope: Record<string, unknown> = {
      bridgeRestoreGate: new BridgeRestoreGate(),
      bridgeTurnJournalFilePath: () => journalPath,
      bridgeJsonlPath: own,
      bridgeLiveCliStartedAtMs: undefined,
      bridgeQueue: queue,
      bridgeOffset: 0,
      bridgeBaselineDone: false,
      readBridgeTurnJournal,
      selectRestorableBridgeTurns,
      writeBridgeTurnJournal,
      clearBridgeTurnJournal,
      BRIDGE_TURN_MARK_MAX_FUTURE_SKEW_MS,
      planBridgeTurnRecovery,
      baselineJsonlCursor,
      statSync,
      drainTranscript,
      splitTranscriptEventsByCutoff,
      rememberTurnLinkRefMode: () => {},
      backgroundTaskTracker: { liveSinceMsValue: () => 0 },
      observeModelFallbackEvents: () => {},
      send: vi.fn(),
      log: vi.fn(),
    };
    const restore = loadWorkerFunction<() => boolean>('tryRestoreInterruptedBridgeTurns', restoreScope);
    expect(restore()).toBe(true);

    // The original future attribution stamp is PRESERVED in memory and on disk
    // (it bounds fingerprint scans / replay cutoff); expiry uses a separate
    // latched anchor at restore time T so FIFO still unblocks after one TTL.
    expect(queue.peek()[0]?.turnId).toBe('future-head');
    expect(queue.peek()[0]?.markTimeMs).toBe(T + 3_600_000);
    expect(queue.peek()[0]?.expiryAnchorMs).toBe(T);
    expect(readBridgeTurnJournal(journalPath)[0]?.markTimeMs).toBe(T + 3_600_000);

    // Enqueue a normal successor behind the restored fingerprint-less head.
    queue.mark('successor', makeFingerprint(textB), T, normaliseForFingerprint(textB));

    const switches: string[] = [];
    const { scope, send } = realExpiryHarness(queue, dir, own, path => {
      switches.push(path);
      scope.bridgeJsonlPath = path;
      queue.ingest([userB]);
    });
    const ingest = loadWorkerFunction<() => void>('bridgeIngest', scope);

    // After 1 normal TTL (+1ms) — NOT 1 hour + TTL — future-head expires and unblocks FIFO!
    vi.advanceTimersByTime(TTL + 1);
    ingest();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      type: 'turn_input_superseded',
      turnId: 'future-head',
      reason: 'bridge_mark_expired',
      rememberTerminal: false,
    });
    expect(switches).toEqual([targetB]);
    expect(queue.peek().map(t => ({ turnId: t.turnId, started: t.started }))).toEqual([
      { turnId: 'successor', started: true },
    ]);
  });

  it('guards in-memory BridgeTurnQueue against backwards clock jumps and non-finite markTimeMs', () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const T = Date.now();
    const q = new BridgeTurnQueue();

    // Non-finite markTimeMs normalizes cleanly to Date.now() instead of NaN.
    q.mark('t-nan', undefined, Number.NaN);
    expect(Number.isFinite(q.peek()[0]?.markTimeMs)).toBe(true);
    expect(q.peek()[0]?.markTimeMs).toBe(T);
    q.dropPendingTurn('t-nan');

    // Simulate a host clock jump backwards by 1 hour after mark().
    q.mark('t-clock-jump', undefined, T + 3_600_000);
    // First prune at T latches a separate expiry anchor at T and keeps the turn
    // for 1 TTL, but the original attribution markTimeMs is preserved untouched.
    expect(q.pruneExpired(TTL, T)).toEqual([]);
    expect(q.peek()[0]?.markTimeMs).toBe(T + 3_600_000);
    expect(q.peek()[0]?.expiryAnchorMs).toBe(T);
    expect(q.pruneExpired(TTL, T + TTL)).toEqual([]);
    // Expires promptly after 1 normal TTL rather than waiting 1 hour.
    expect(q.pruneExpired(TTL, T + TTL + 1).map(t => t.turnId)).toEqual(['t-clock-jump']);
  });
});

describe('#4960-4: every TTL anchor timestamp is future-clamped', () => {
  const T = Date.parse('2026-11-02T10:00:00Z');
  const FAR_FUTURE = T + 3_600_000;

  function headTurn(q: BridgeTurnQueue): Record<string, unknown> {
    const queue = (q as unknown as { queue: Array<Record<string, unknown>> }).queue;
    return queue[0];
  }

  it.each([
    ['writeSettledAtMs'],
    ['cliQueueReleasedAtMs'],
    ['heldWhileBusyAtMs'],
  ] as const)('clamps a far-future %s so the mark expires after one normal TTL', field => {
    const q = new BridgeTurnQueue();
    q.mark('t-anchor', undefined, T);
    headTurn(q)[field] = FAR_FUTURE;

    // The first sweep clamps the corrupt anchor to now and grants one fresh TTL.
    expect(q.pruneExpired(TTL, T)).toEqual([]);
    expect(headTurn(q)[field]).toBe(T);
    expect(q.pruneExpired(TTL, T + TTL)).toEqual([]);
    // Without the clamp Math.max would keep TTL start an hour in the future.
    expect(q.pruneExpired(TTL, T + TTL + 1).map(t => t.turnId)).toEqual(['t-anchor']);
  });

  it('clamps a far-future writeHoldStartedAtMs so the 10-minute hold cap still fires', () => {
    const q = new BridgeTurnQueue();
    q.mark('t-hold-anchor', undefined, T);
    q.holdForWrite('t-hold-anchor', undefined, T);
    headTurn(q).writeHoldStartedAtMs = FAR_FUTURE;

    // First sweep clamps the hold anchor to now; the hold is still active at T.
    expect(q.pruneExpired(TTL, T)).toEqual([]);
    expect(headTurn(q).writeHoldStartedAtMs).toBe(T);
    // Cap boundary still shields; one millisecond past it the stale hold clears
    // and the old mark (already past TTL) settles in the same sweep.
    expect(q.pruneExpired(TTL, T + WRITE_IN_FLIGHT_HOLD_MAX_MS)).toEqual([]);
    expect(q.pruneExpired(TTL, T + WRITE_IN_FLIGHT_HOLD_MAX_MS + 1).map(t => t.turnId))
      .toEqual(['t-hold-anchor']);
  });

  it('clamps a transcript-stamped far-future cliQueuedAtMs so the 30-minute CLI hold cap is not stretched', () => {
    const q = new BridgeTurnQueue();
    q.mark('t-cli-queue-anchor', 'fp', T, 'normalized content for the cli queue probe');
    // cliQueuedAtMs is parsed from the CLI transcript timestamp, not the worker
    // clock: a clock jump can leave it an hour in the future.
    headTurn(q).cliQueuedAtMs = FAR_FUTURE;

    // First sweep clamps the anchor to now and the CLI-queue hold starts fresh.
    expect(q.pruneExpired(TTL, T)).toEqual([]);
    expect(headTurn(q).cliQueuedAtMs).toBe(T);
    expect(q.pruneExpired(TTL, T + CLI_QUEUE_HOLD_MAX_MS)).toEqual([]);
    // One ms past the 30-minute cap the hold releases and the old mark expires.
    expect(q.pruneExpired(TTL, T + CLI_QUEUE_HOLD_MAX_MS + 1).map(t => t.turnId))
      .toEqual(['t-cli-queue-anchor']);
  });

  it('treats a non-finite cliQueuedAtMs consistently in read-only peek and mutating prune', () => {
    const q = new BridgeTurnQueue();
    q.mark('t-nan-queue', 'fp', T, 'normalized content for the nan queue probe');
    headTurn(q).cliQueuedAtMs = Number.NaN;
    const now = T + CLI_QUEUE_HOLD_MAX_MS + 1;
    // peek cannot clamp: holdAnchorAgeMs reads a non-finite anchor as age 0 so it
    // stays held instead of producing a negative/NaN age that could expire early.
    expect(q.peekExpired(TTL, now)).toEqual([]);
    // prune clamps the corrupt anchor to `now` and grants one fresh cap window.
    expect(q.pruneExpired(TTL, now)).toEqual([]);
    expect(headTurn(q).cliQueuedAtMs).toBe(now);
  });

  it('clamps a far-future residue-conflict sinceMs so the atomic group cap is not stretched', () => {
    const q = new BridgeTurnQueue();
    const textA = 'echo foo\nbar with enough content to identify the turn';
    const textB = 'echo foo\\\nbar with enough content to identify the turn';
    const withSoftNewlineResidue = (s: string) => s.replace(/\n/g, '\\\n');
    q.mark('cf-1', makeFingerprint(textA), T, normaliseForFingerprint(textA));
    q.mark('cf-2', makeFingerprint(textB), T + 1_000, normaliseForFingerprint(textB));
    // Queue-operation timestamps carry the fast clock's far-future time; the
    // conflict group's sinceMs is the min of these.
    q.ingest([
      { type: 'queue-operation', operation: 'enqueue', timestamp: new Date(FAR_FUTURE + 500).toISOString(), content: withSoftNewlineResidue(textA) } as unknown as TranscriptEvent,
      { type: 'queue-operation', operation: 'enqueue', timestamp: new Date(FAR_FUTURE + 1_000).toISOString(), content: withSoftNewlineResidue(textB) } as unknown as TranscriptEvent,
    ]);
    const groups = (q as unknown as { residueConflictGroups: Array<{ sinceMs: number }> }).residueConflictGroups;
    expect(groups).toHaveLength(1);
    expect(groups[0]?.sinceMs).toBe(FAR_FUTURE + 500);

    // Even at T + the normal 30-minute cap the future anchor still reads as a
    // negative age; the first sweep clamps it and grants one fresh cap window.
    const now1 = T + CLI_QUEUE_HOLD_MAX_MS;
    expect(q.peekExpired(TTL, now1)).toEqual([]);
    expect(q.pruneExpired(TTL, now1)).toEqual([]);
    expect(groups[0]?.sinceMs).toBe(now1);
    // Past the fresh cap the whole atomic group drops together.
    expect(q.pruneExpired(TTL, now1 + CLI_QUEUE_HOLD_MAX_MS + 1).map(t => t.turnId).sort())
      .toEqual(['cf-1', 'cf-2']);
  });

  it('drops a non-finite claimedAtMs during reader normalization but keeps the entry', () => {
    const dir = makeTempDir('bridge-4960-claim-inf-');
    const p = join(dir, 'session.json');
    writeBridgeTurnJournal(p, [{
      turnId: 'inf-claim', markTimeMs: 1700000000000, jsonlPath: '/tmp/s.jsonl', offsetAtMark: 0,
      claimedAtMs: Number.POSITIVE_INFINITY,
    }]);
    const loaded = readBridgeTurnJournal(p);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.claimedAtMs).toBeUndefined();
  });

  it('keeps a pinned notice readable when its markTimeMs is non-finite (R2 P2-2)', () => {
    const dir = makeTempDir('bridge-4960-notice-inf-');
    const p = join(dir, 'turn-marks', 'session.json');
    stageBridgeTurnNotice(p, {
      turnId: 'om_notice_1', noticeId: 'a'.repeat(32), message: 'a pinned notice', createdAtMs: 1700000000000,
    });
    // Inject the literal token 1e309 (JSON.parse → Infinity); JSON.stringify would
    // instead emit null, which is a different corruption.
    const rawText = readFileSync(p, 'utf8').replace(/"markTimeMs":\s*-?[0-9.eE+]+/, '"markTimeMs":1e309');
    expect(rawText).toContain('"markTimeMs":1e309');
    writeFileSync(p, rawText);
    const loaded = readBridgeTurnJournal(p);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.pendingNotice?.noticeId).toBe('a'.repeat(32));
  });

  it('keeps raw future timestamps by default so Codex/structured consumers can reject them', () => {
    // Regression for the shared-selector clamp: Codex adopt recovery gates on
    // `entry.markTimeMs <= nowMs`. Clamping before that gate erased the
    // future-ness and wrongly restored a future checkpoint.
    const now = Date.parse('2026-11-02T10:00:00Z');
    const future = now + 3_600_000;
    const selected = selectRestorableBridgeTurns([
      { turnId: 'future-mark', markTimeMs: future, jsonlPath: '/tmp/s.jsonl', offsetAtMark: 0 },
      { turnId: 'future-claim', markTimeMs: now - 1_000, jsonlPath: '/tmp/s.jsonl', offsetAtMark: 0, claimedAtMs: future },
    ], { currentJsonlPath: '/tmp/s.jsonl', nowMs: now });
    expect(selected.map(e => [e.turnId, e.markTimeMs, e.claimedAtMs])).toEqual([
      ['future-claim', now - 1_000, future],
      ['future-mark', future, undefined],
    ]);
    // The Codex caller's own validity gate then rejects the future mark.
    expect(selected.filter(e => Number.isFinite(e.markTimeMs) && e.markTimeMs <= now)).toHaveLength(1);
  });
});
