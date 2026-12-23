import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadWorkerFunction, loadWorkerMessageHandler } from './helpers/worker-function-harness.js';
import {
  BridgeTurnQueue,
  type BridgePendingTurn,
  type BridgeTurnStartEvidence,
  BRIDGE_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
  BRIDGE_FINGERPRINT_FULL_SCAN_AFTER_MS,
  BRIDGE_FINGERPRINT_FULL_SCAN_INTERVAL_MS,
  BRIDGE_HELD_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
  CLI_QUEUE_HOLD_MAX_MS,
  isHeldInCliQueue,
  isHeldPendingMark,
  makeFingerprint,
  normaliseForFingerprint,
} from '../src/services/bridge-turn-queue.js';
import { decideFingerprintSwitch, foreignNativeSessionIds } from '../src/services/bridge-rotation-policy.js';
import type { BridgeSendMarker } from '../src/services/bridge-fallback-gate.js';
import {
  ClaudeGoalAbortWatch,
  drainTranscript,
  findJsonlContainingFingerprint,
  findJsonlsContainingExactContent,
  splitTranscriptEventsByCutoff,
  type TranscriptEvent,
} from '../src/services/claude-transcript.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import { SessionEventGateway } from '../src/core/session-event-gateway.js';
import { admitSessionCommand } from '../src/services/session-command-gateway.js';
import { createCliAdapterSync } from '../src/adapters/cli/registry.js';
import type { CliId } from '../src/adapters/cli/types.js';
import { IdleDetector } from '../src/utils/idle-detector.js';
import { shouldWriteNow } from '../src/utils/input-gate.js';
import { pendingInputAllowsTypeAhead, visibleTurnInputAllowsTypeAhead } from '../src/utils/pending-input-queue.js';
import { isTypeAheadBlockedByBypass, resolvePtyInputPolicy } from '../src/utils/pty-input-policy.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import { busyProbeRegion } from '../src/utils/busy-probe.js';
import { BusyReadyFallbackGate } from '../src/utils/busy-ready-fallback.js';
import type { WorkerToDaemon } from '../src/types.js';

const tempDirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('worker fingerprint fallback and queue hold events', () => {
  const TEXT = '<user_message>continue the task in this topic</user_message>';

  function heldFixture(held: boolean) {
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const queue = new BridgeTurnQueue();
    queue.mark('t1', makeFingerprint(TEXT), Date.now(), normaliseForFingerprint(TEXT));
    if (held) {
      queue.ingest([{ type: 'queue-operation', operation: 'enqueue', timestamp: new Date().toISOString(), content: TEXT } as unknown as TranscriptEvent]);
    }
    expect(isHeldInCliQueue(queue.peek()[0])).toBe(held);
    let scans = 0;
    const scope: Record<string, unknown> = {
      bridgeJsonlDir: '/nowhere', bridgeJsonlPath: '/nowhere/own.jsonl', bridgeQueue: queue,
      bridgeFingerprintScanLastMs: new Map<string, number>(),
      bridgeFingerprintLastFullScanMs: new Map<string, number>(),
      bridgeFingerprintLastAbstain: new Map(),
      BRIDGE_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
      BRIDGE_FINGERPRINT_FULL_SCAN_AFTER_MS,
      BRIDGE_FINGERPRINT_FULL_SCAN_INTERVAL_MS,
      BRIDGE_HELD_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
      isHeldPendingMark, bridgeKnownSessionIds: new Set<string>(),
      decideFingerprintSwitch: () => { scans += 1; return { action: 'no-match' }; },
      findJsonlContainingFingerprint: () => null, findJsonlsContainingExactContent: () => [],
      bridgeApplyFingerprintSwitch: () => {}, log: () => {},
    };
    const scan = loadWorkerFunction<() => boolean>('maybeSwitchBridgeJsonl', scope);
    return { scanFor: (ms: number) => { for (let t = 0; t <= ms; t += 1_000) { scan(); vi.advanceTimersByTime(1_000); } return scans; } };
  }

  function heldQueue(markAt = Date.now()): BridgeTurnQueue {
    const queue = new BridgeTurnQueue();
    queue.mark('t1', makeFingerprint(TEXT), markAt, normaliseForFingerprint(TEXT));
    queue.ingest([{ type: 'queue-operation', operation: 'enqueue', timestamp: new Date(markAt + 1_000).toISOString(), content: TEXT } as unknown as TranscriptEvent]);
    expect(isHeldInCliQueue(queue.peek()[0])).toBe(true);
    return queue;
  }

  it('scans a held input once a minute instead of every 10 seconds', () => {
    expect(heldFixture(true).scanFor(120_000)).toBe(3);
    expect(heldFixture(false).scanFor(120_000)).toBe(13);
  });

  it('keeps the held interval strictly wider than the normal interval', () => {
    expect(BRIDGE_HELD_FINGERPRINT_SCAN_MIN_INTERVAL_MS)
      .toBeGreaterThan(BRIDGE_FINGERPRINT_SCAN_MIN_INTERVAL_MS);
  });

  it('bounds the full-directory fallback with an mtime floor so stale jsonls are never opened', () => {
    // Regression: maybeSwitchBridgeJsonl used to pass only minEventTimestampMs.
    // The scanner applies that floor AFTER reading+parsing each file's 1MB tail,
    // so every jsonl in a long-lived project dir was opened on each scan. The
    // mtime floor must track the event floor exactly; the 5s skew itself is an
    // internal constant pinned elsewhere by the cutoff-boundary tests.
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const markTimeMs = Date.now() - 2_000;
    const queue = new BridgeTurnQueue();
    queue.mark('t1', makeFingerprint(TEXT), markTimeMs, normaliseForFingerprint(TEXT));
    const substringOpts: unknown[] = [];
    const exactOpts: unknown[] = [];
    const scope: Record<string, unknown> = {
      bridgeJsonlDir: '/proj', bridgeJsonlPath: '/proj/own.jsonl', bridgeQueue: queue,
      bridgeFingerprintScanLastMs: new Map<string, number>(),
      bridgeFingerprintLastFullScanMs: new Map<string, number>(),
      bridgeFingerprintLastAbstain: new Map(),
      BRIDGE_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
      BRIDGE_FINGERPRINT_FULL_SCAN_AFTER_MS,
      BRIDGE_FINGERPRINT_FULL_SCAN_INTERVAL_MS,
      BRIDGE_HELD_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
      isHeldPendingMark, bridgeKnownSessionIds: new Set<string>(),
      // Drive both finders the way the real policy does so we can inspect the
      // options the worker builds, while keeping the decision a non-switch.
      decideFingerprintSwitch: (input: {
        findSubstring: (accept: (p: string) => boolean) => unknown;
        findExact: (accept: (p: string) => boolean) => unknown;
      }) => { input.findSubstring(() => true); input.findExact(() => true); return { action: 'no-match' }; },
      findJsonlContainingFingerprint: (_d: string, _f: string, opts: unknown) => {
        substringOpts.push(opts); return null;
      },
      findJsonlsContainingExactContent: (_d: string, _n: string, opts: unknown) => {
        exactOpts.push(opts); return [];
      },
      bridgeApplyFingerprintSwitch: () => {}, log: () => {},
    };
    loadWorkerFunction<() => boolean>('maybeSwitchBridgeJsonl', scope)();
    expect(substringOpts).toHaveLength(1);
    expect(exactOpts).toHaveLength(1);
    for (const opts of [substringOpts[0], exactOpts[0]] as Array<Record<string, unknown>>) {
      expect(typeof opts.minEventTimestampMs).toBe('number');
      expect(opts.minMtimeMs).toBe(opts.minEventTimestampMs);
    }
  });

  it('alternates cheap mtime-bounded scans with periodic unbounded completeness sweeps', () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const markTimeMs = Date.now();
    const queue = new BridgeTurnQueue();
    queue.mark('turn-cadence', makeFingerprint(TEXT), markTimeMs, normaliseForFingerprint(TEXT));
    const substringOpts: Array<Record<string, unknown>> = [];
    const lastFull = new Map<string, number>();
    const scope: Record<string, unknown> = {
      bridgeJsonlDir: '/proj', bridgeJsonlPath: '/proj/own.jsonl', bridgeQueue: queue,
      bridgeFingerprintScanLastMs: new Map<string, number>(),
      bridgeFingerprintLastFullScanMs: lastFull,
      bridgeFingerprintLastAbstain: new Map(),
      BRIDGE_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
      BRIDGE_FINGERPRINT_FULL_SCAN_AFTER_MS,
      BRIDGE_FINGERPRINT_FULL_SCAN_INTERVAL_MS,
      BRIDGE_HELD_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
      isHeldPendingMark, bridgeKnownSessionIds: new Set<string>(),
      decideFingerprintSwitch: (input: { findSubstring: (a: (p: string) => boolean) => unknown }) => {
        input.findSubstring(() => true);
        return { action: 'no-match' };
      },
      findJsonlContainingFingerprint: (_d: string, _f: string, opts: Record<string, unknown>) => {
        substringOpts.push(opts); return null;
      },
      findJsonlsContainingExactContent: () => [],
      bridgeApplyFingerprintSwitch: () => {}, log: () => {},
    };
    const scan = loadWorkerFunction<() => boolean>('maybeSwitchBridgeJsonl', scope);
    const bounded = (o: Record<string, unknown>) => typeof o.minMtimeMs === 'number';
    scan(); // age 0 -> bounded
    vi.advanceTimersByTime(BRIDGE_FINGERPRINT_SCAN_MIN_INTERVAL_MS + 1_000);
    scan(); // age 11s -> still before first-full age -> bounded
    vi.advanceTimersByTime(20_000); // age ~31s -> first unbounded sweep
    scan();
    vi.advanceTimersByTime(BRIDGE_FINGERPRINT_SCAN_MIN_INTERVAL_MS + 1_000); // 11s after full
    scan(); // within full interval -> bounded again
    vi.advanceTimersByTime(BRIDGE_FINGERPRINT_FULL_SCAN_INTERVAL_MS + 1_000); // past interval
    scan(); // periodic unbounded sweep
    expect(substringOpts).toHaveLength(5);
    expect(substringOpts.map(o => o.minMtimeMs === undefined)).toEqual([false, false, true, false, true]);
    expect(lastFull.has('turn-cadence')).toBe(true);
    // Every bounded scan still carries the event floor.
    for (const o of substringOpts) expect(typeof o.minEventTimestampMs).toBe('number');
  });

  it('keeps sweeping for a late-written cross-clock event after the first full scan found nothing', () => {
    // R2 P2-1: the first full sweep can precede the event write. A later event
    // with a large server-clock lag must still be recovered by a periodic full
    // sweep rather than being permanently hidden by the mtime floor.
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const now = Date.now();
    const markTimeMs = now;
    const lateText = 'late event charlie delta cross clock 4927';
    const dir = mkdtempSync(join(tmpdir(), 'bridge-p2-1-'));
    tempDirs.push(dir);
    const target = join(dir, '11111111-2222-3333-4444-555555555555.jsonl');
    const own = join(dir, 'own.jsonl');
    writeFileSync(own, '');
    const queue = new BridgeTurnQueue();
    queue.mark('t-late', makeFingerprint(lateText), markTimeMs, normaliseForFingerprint(lateText));
    let appliedPath: string | undefined;
    const scope: Record<string, unknown> = {
      bridgeJsonlDir: dir, bridgeJsonlPath: own, bridgeQueue: queue,
      bridgeFingerprintScanLastMs: new Map<string, number>(),
      bridgeFingerprintLastFullScanMs: new Map<string, number>(),
      bridgeFingerprintLastAbstain: new Map(),
      BRIDGE_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
      BRIDGE_FINGERPRINT_FULL_SCAN_AFTER_MS,
      BRIDGE_FINGERPRINT_FULL_SCAN_INTERVAL_MS,
      BRIDGE_HELD_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
      isHeldPendingMark, bridgeKnownSessionIds: new Set<string>(),
      bridgeCliProvenSessionIds: new Set<string>(),
      decideFingerprintSwitch, findJsonlContainingFingerprint, findJsonlsContainingExactContent,
      bridgeApplyFingerprintSwitch: (p: string) => { appliedPath = p; }, log: () => {},
    };
    const scan = loadWorkerFunction<() => boolean>('maybeSwitchBridgeJsonl', scope);
    // First full sweep at age 30s: no event on disk yet.
    vi.advanceTimersByTime(BRIDGE_FINGERPRINT_FULL_SCAN_AFTER_MS + 1_000);
    expect(scan()).toBe(false);
    // Event lands at ~31s with a 37s server lag -> mtime T-6s < floor T-5s.
    writeFileSync(target, JSON.stringify({
      type: 'user', timestamp: new Date(markTimeMs + 31_000).toISOString(),
      message: { role: 'user', content: lateText },
    }) + '\n');
    utimesSync(target, new Date(markTimeMs - 6_000), new Date(markTimeMs - 6_000));
    // Bounded ticks miss it (advance past rate gap but not full interval).
    vi.advanceTimersByTime(BRIDGE_FINGERPRINT_SCAN_MIN_INTERVAL_MS + 1_000);
    expect(scan()).toBe(false);
    expect(appliedPath).toBeUndefined();
    // Next periodic full sweep recovers it.
    vi.advanceTimersByTime(BRIDGE_FINGERPRINT_FULL_SCAN_INTERVAL_MS);
    expect(scan()).toBe(true);
    expect(appliedPath).toBe(target);
  });

  it('verifies a bounded unknown-sid exact switch against the full directory to preserve abstention', () => {
    // R2 P2-2: two unknown-sid transcripts hold the same text; the mtime floor
    // hides the lagging one on a young scan, so the bounded decision would
    // wrongly switch to the visible sibling. A full re-scan before applying
    // must see both and abstain.
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const now = Date.now();
    const text = 'ambiguous shared phrase alpha bravo 4927';
    const dir = mkdtempSync(join(tmpdir(), 'bridge-p2-2-'));
    tempDirs.push(dir);
    const lagging = join(dir, '11111111-2222-3333-4444-555555555555.jsonl');
    const fresh = join(dir, '66666666-7777-8888-9999-aaaaaaaaaaaa.jsonl');
    for (const p of [lagging, fresh]) {
      writeFileSync(p, JSON.stringify({
        type: 'user', timestamp: new Date(now + 1_000).toISOString(),
        message: { role: 'user', content: text },
      }) + '\n');
    }
    utimesSync(lagging, new Date(now - 9_000), new Date(now - 9_000));
    utimesSync(fresh, new Date(now + 1_000), new Date(now + 1_000));
    const own = join(dir, 'own.jsonl'); writeFileSync(own, '');
    const queue = new BridgeTurnQueue();
    queue.mark('t-amb', makeFingerprint(text), now, normaliseForFingerprint(text));
    let appliedPath: string | undefined;
    const logs: string[] = [];
    const scope: Record<string, unknown> = {
      bridgeJsonlDir: dir, bridgeJsonlPath: own, bridgeQueue: queue,
      bridgeFingerprintScanLastMs: new Map<string, number>(),
      bridgeFingerprintLastFullScanMs: new Map<string, number>(),
      bridgeFingerprintLastAbstain: new Map(),
      BRIDGE_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
      BRIDGE_FINGERPRINT_FULL_SCAN_AFTER_MS,
      BRIDGE_FINGERPRINT_FULL_SCAN_INTERVAL_MS,
      BRIDGE_HELD_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
      isHeldPendingMark, bridgeKnownSessionIds: new Set<string>(),
      bridgeCliProvenSessionIds: new Set<string>(),
      decideFingerprintSwitch, findJsonlContainingFingerprint, findJsonlsContainingExactContent,
      bridgeApplyFingerprintSwitch: (p: string) => { appliedPath = p; },
      log: (m: string) => logs.push(m),
    };
    expect(loadWorkerFunction<() => boolean>('maybeSwitchBridgeJsonl', scope)()).toBe(false);
    expect(appliedPath).toBeUndefined();
    expect(logs.some(m => m.includes('ABSTAINED'))).toBe(true);
  });

  it('runs a forced mtime-unbounded rescue scan for a turn the TTL sweep is about to drop', () => {
    // R4 P2-1: event lands late and its file mtime is skewed far behind the
    // event clock, so every bounded scan misses it and the 120s prune would
    // remove the mark before the next periodic full sweep. peekExpired must
    // select it and the forced rescue scan must still switch to the file.
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const T = Date.now();
    const lateText = 'expiry rescue final window phrase golf 4927';
    const dir = mkdtempSync(join(tmpdir(), 'bridge-p2-1-rescue-'));
    tempDirs.push(dir);
    const target = join(dir, '11111111-2222-3333-4444-555555555555.jsonl');
    const own = join(dir, 'own.jsonl');
    writeFileSync(own, '');
    const queue = new BridgeTurnQueue();
    queue.mark('t-expiry', makeFingerprint(lateText), T, normaliseForFingerprint(lateText));
    // Advance to just past the base TTL, then write the late event (T+95s) with
    // a 101s server-clock lag -> mtime T-6s, older than the T-5s floor.
    vi.advanceTimersByTime(120_001);
    writeFileSync(target, JSON.stringify({
      type: 'user', timestamp: new Date(T + 95_000).toISOString(),
      message: { role: 'user', content: lateText },
    }) + '\n');
    utimesSync(target, new Date(T - 6_000), new Date(T - 6_000));

    const expiring = queue.peekExpired(120_000);
    expect(expiring.some(t => t.turnId === 't-expiry')).toBe(true);

    let appliedPath: string | undefined;
    const scope: Record<string, unknown> = {
      bridgeJsonlDir: dir, bridgeJsonlPath: own, bridgeQueue: queue,
      bridgeFingerprintScanLastMs: new Map<string, number>(),
      // A full sweep ran 10s ago, so the normal 30s cadence would NOT scan
      // unbounded now; only the forced expiry rescue does.
      bridgeFingerprintLastFullScanMs: new Map<string, number>([['t-expiry', T + 110_000]]),
      bridgeFingerprintLastAbstain: new Map<string, unknown>(),
      BRIDGE_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
      BRIDGE_FINGERPRINT_FULL_SCAN_AFTER_MS,
      BRIDGE_FINGERPRINT_FULL_SCAN_INTERVAL_MS,
      BRIDGE_HELD_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
      isHeldPendingMark, bridgeKnownSessionIds: new Set<string>(),
      bridgeCliProvenSessionIds: new Set<string>(),
      decideFingerprintSwitch, findJsonlContainingFingerprint, findJsonlsContainingExactContent,
      bridgeApplyFingerprintSwitch: (p: string) => { appliedPath = p; }, log: () => {},
    };
    const scan = loadWorkerFunction<(c?: unknown, force?: boolean) => boolean>('maybeSwitchBridgeJsonl', scope);
    const candidate = expiring.find(t => t.turnId === 't-expiry')!;
    // Without forceFullScan the recent full sweep makes this a bounded scan,
    // which prunes the skewed file and misses; the rescue forces the full one.
    expect(scan(candidate, false)).toBe(false);
    expect(appliedPath).toBeUndefined();
    expect(scan(candidate, true)).toBe(true);
    expect(appliedPath).toBe(target);
  });

  it('does not let a future-mark TTL latch move the attribution scan bound and switch to an old sibling (R2 P2-1)', () => {
    // A fast host clock stamped the mark at T+1h; the sibling user line was
    // written 60s BEFORE that mark in the same clock domain, so the correct
    // attribution lower bound (fastMark - 5s) excludes it. The TTL fix must use
    // a separate expiry anchor and must NOT rewrite markTimeMs, otherwise the
    // bound moves to T-5s and the stale sibling event is re-included, causing a
    // wrong jsonl switch.
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const T = Date.now();
    const fastMark = T + 3_600_000;
    const siblingText = 'future clock sibling attribution boundary phrase 4960';
    const dir = mkdtempSync(join(tmpdir(), 'bridge-p2-1-attrib-'));
    tempDirs.push(dir);
    const sibling = join(dir, '22222222-3333-4444-5555-666666666666.jsonl');
    const own = join(dir, 'own.jsonl');
    writeFileSync(own, '');
    writeFileSync(sibling, JSON.stringify({
      type: 'user',
      timestamp: new Date(fastMark - 60_000).toISOString(),
      message: { role: 'user', content: siblingText },
    }) + '\n');

    const queue = new BridgeTurnQueue();
    queue.mark('t-future-mark', makeFingerprint(siblingText), fastMark, normaliseForFingerprint(siblingText));
    // First TTL sweep at the corrected clock T latches an expiry anchor.
    expect(queue.pruneExpired(120_000, T)).toEqual([]);
    // The attribution stamp is untouched.
    expect(queue.peek()[0]?.markTimeMs).toBe(fastMark);

    let appliedPath: string | undefined;
    const scope: Record<string, unknown> = {
      bridgeJsonlDir: dir, bridgeJsonlPath: own, bridgeQueue: queue,
      bridgeFingerprintScanLastMs: new Map<string, number>(),
      bridgeFingerprintLastFullScanMs: new Map<string, number>(),
      bridgeFingerprintLastAbstain: new Map<string, unknown>(),
      BRIDGE_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
      BRIDGE_FINGERPRINT_FULL_SCAN_AFTER_MS,
      BRIDGE_FINGERPRINT_FULL_SCAN_INTERVAL_MS,
      BRIDGE_HELD_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
      isHeldPendingMark, bridgeKnownSessionIds: new Set<string>(),
      bridgeCliProvenSessionIds: new Set<string>(),
      decideFingerprintSwitch, findJsonlContainingFingerprint, findJsonlsContainingExactContent,
      bridgeApplyFingerprintSwitch: (p: string) => { appliedPath = p; }, log: () => {},
    };
    const scan = loadWorkerFunction<(c?: unknown, force?: boolean) => boolean>('maybeSwitchBridgeJsonl', scope);
    const candidate = queue.peek()[0]!;
    expect(scan(candidate, true)).toBe(false);
    expect(appliedPath).toBeUndefined();
  });

  it('runs the expiry rescue before pruneExpired in bridgeIngest', () => {
    const queue = new BridgeTurnQueue();
    queue.mark('t-wired', makeFingerprint('wired rescue prompt'), Date.now() - 300_000, 'wired rescue prompt');
    const order: string[] = [];
    const rescue = vi.fn((_t: unknown, force?: boolean) => { if (force) order.push('rescue'); return false; });
    const originalPrune = queue.pruneExpired.bind(queue);
    queue.pruneExpired = ((...args: unknown[]) => { order.push('prune'); return originalPrune(...(args as [number, number?])); }) as typeof queue.pruneExpired;
    const scope: Record<string, unknown> = {
      bridgeQueue: queue,
      BRIDGE_PENDING_TURN_TTL_MS: 120_000,
      bridgeFingerprintScanLastMs: new Map(),
      bridgeFingerprintLastFullScanMs: new Map(),
      bridgeFingerprintLastAbstain: new Map(),
      journalBridgeTurnClear: vi.fn(),
      drainSecondaryPaths: vi.fn(),
      bridgeProbeOpenSessionIds: vi.fn(),
      maybeFollowSessionRotationViaPid: () => 'unavailable',
      maybeSwitchBridgeJsonl: rescue,
      shouldRunQuietRotation: () => false,
      bridgeJsonlPath: undefined,
      send: vi.fn(),
      log: vi.fn(),
    };
    loadWorkerFunction<() => void>('bridgeIngest', scope)();
    expect(order.slice(0, 2)).toEqual(['rescue', 'prune']);
    expect(queue.peek()).toHaveLength(0);
    expect(rescue).toHaveBeenCalledWith(expect.objectContaining({ turnId: 't-wired' }), true);
  });

  function realExpiryHarness(
    queue: BridgeTurnQueue,
    dir: string,
    own: string,
    apply: (path: string) => void,
    send = vi.fn(),
  ) {
    const ownSid = '11111111-1111-4111-8111-111111111111';
    const scope: Record<string, unknown> = {
      bridgeJsonlDir: dir,
      bridgeJsonlPath: own,
      bridgeBaselineDone: false,
      existsSyncSafe: () => false,
      bridgeQueue: queue,
      drainTranscript,
      BRIDGE_PENDING_TURN_TTL_MS: 120_000,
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
      journalBridgeTurnClear: () => {},
      drainSecondaryPaths: () => {},
      bridgeProbeOpenSessionIds: () => {},
      maybeFollowSessionRotationViaPid: () => 'unavailable',
      shouldRunQuietRotation: () => false,
      send,
      log: () => {},
    };
    scope.bridgeForeignSessionIds = loadWorkerFunction('bridgeForeignSessionIds', scope);
    scope.maybeSwitchBridgeJsonl = loadWorkerFunction('maybeSwitchBridgeJsonl', scope);
    return { scope, send };
  }

  function enableAuthoritativeDrain(scope: Record<string, unknown>): void {
    Object.assign(scope, {
      bridgeBaselineDone: true,
      bridgeOffset: 0,
      existsSyncSafe: () => true,
      drainTranscript,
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
    });
  }

  it('rejects forced expiry candidates that started or left the queue after preview', () => {
    const T = Date.parse('2026-11-02T10:00:00Z');
    const queue = new BridgeTurnQueue();
    const text = 'stale forced candidate guard';
    const event = {
      type: 'user', uuid: 'u-stale', timestamp: new Date(T + 1_000).toISOString(),
      message: { role: 'user', content: text },
    };
    queue.mark('t-started', makeFingerprint(text), T, normaliseForFingerprint(text));
    const started = queue.peek()[0];
    queue.ingest([event] as never);
    queue.mark('t-removed', makeFingerprint('removed candidate'), T, normaliseForFingerprint('removed candidate'));
    const removed = queue.peek().find(t => t.turnId === 't-removed')!;
    queue.dropPendingTurn('t-removed');

    const dir = mkdtempSync(join(tmpdir(), 'bridge-stale-forced-'));
    tempDirs.push(dir);
    const { scope } = realExpiryHarness(queue, dir, join(dir, 'own.jsonl'), () => {});
    let finderCalls = 0;
    scope.findJsonlContainingFingerprint = () => { finderCalls++; return null; };
    scope.findJsonlsContainingExactContent = () => { finderCalls++; return []; };
    const scan = scope.maybeSwitchBridgeJsonl as (candidate?: unknown, force?: boolean) => boolean;

    expect(started.started).toBe(true);
    expect(scan(started, true)).toBe(false);
    expect(scan(removed, true)).toBe(false);
    expect(finderCalls).toBe(0);
  });

  it('re-reads the queue after a successful rescue instead of switching a stale started preview', () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const T = Date.now();
    const textA = '<user_message>first expired broadcast input</user_message>';
    const textB = '<user_message>second expired broadcast input</user_message>';
    const dir = mkdtempSync(join(tmpdir(), 'bridge-multi-rescue-'));
    tempDirs.push(dir);
    const target = join(dir, '44444444-4444-4444-8444-444444444444.jsonl');
    const sibling = join(dir, '55555555-5555-4555-8555-555555555555.jsonl');
    const userA = { type: 'user', uuid: 'u-a', timestamp: new Date(T + 95_000).toISOString(), message: { role: 'user', content: textA } };
    const userB = { type: 'user', uuid: 'u-b', timestamp: new Date(T + 95_000).toISOString(), message: { role: 'user', content: textB } };
    const assistantA = {
      type: 'assistant', uuid: 'a-a', timestamp: new Date(T + 96_000).toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text: 'answer A' }] },
    };
    writeFileSync(target, [userA, assistantA, userB].map(ev => JSON.stringify(ev)).join('\n') + '\n');
    writeFileSync(sibling, JSON.stringify(userB) + '\n');
    utimesSync(target, new Date(T - 6_000), new Date(T - 6_000));
    utimesSync(sibling, new Date(T + 95_000), new Date(T + 95_000));

    const queue = new BridgeTurnQueue();
    queue.mark('turn-a', makeFingerprint(textA), T, normaliseForFingerprint(textA));
    queue.mark('turn-b', makeFingerprint(textB), T, normaliseForFingerprint(textB));
    const switches: string[] = [];
    const { scope, send } = realExpiryHarness(queue, dir, join(dir, 'own.jsonl'), path => {
      switches.push(path);
      scope.bridgeJsonlPath = path;
      queue.ingest((path === target ? [userA, assistantA, userB] : [userB]) as never);
    });
    vi.advanceTimersByTime(120_001);
    loadWorkerFunction<() => void>('bridgeIngest', scope)();

    expect(switches).toEqual([target]);
    expect(queue.peek().map(t => ({ turnId: t.turnId, started: t.started }))).toEqual([
      { turnId: 'turn-a', started: true }, { turnId: 'turn-b', started: true },
    ]);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    { scanMs: 0, perTick: 4, nextExpired: true },
    { scanMs: 25, perTick: 2, nextExpired: true },
    { scanMs: 1_100, perTick: 1, nextExpired: true },
    { scanMs: 1_100, perTick: 1, nextExpired: false },
  ])('defers fingerprint scans after $perTick rescues at $scanMs ms per scan (next expired: $nextExpired)', ({ scanMs, perTick, nextExpired }) => {
    const queue = new BridgeTurnQueue();
    const now = Date.now();
    const ids = Array.from({ length: perTick }, (_, i) => `expired-${i}`);
    for (const id of ids) queue.mark(id, makeFingerprint(id), now - 300_000, id);
    queue.mark('next', makeFingerprint('next'), now - (nextExpired ? 300_000 : 60_000), 'next');
    const { scope, send } = realExpiryHarness(queue, '', '', vi.fn());
    let elapsed = 0;
    scope.performance = { now: () => elapsed };
    scope.shouldRunQuietRotation = () => true;
    scope.maybeFollowQuietRotation = vi.fn();
    const scans: string[] = [];
    scope.maybeSwitchBridgeJsonl = (turn?: BridgePendingTurn) => {
      const head = turn ?? queue.peek()[0];
      if (head) scans.push(head.turnId);
      elapsed += scanMs;
      return false;
    };
    const ingest = loadWorkerFunction<() => void>('bridgeIngest', scope);

    ingest();
    expect(scans).toEqual(ids);
    expect(scope.maybeFollowQuietRotation).not.toHaveBeenCalled();
    expect(queue.peek().map(t => t.turnId)).toEqual(['next']);
    expect(send.mock.calls.map(([event]) => event.turnId)).toEqual(ids);

    ingest();
    expect(scans).toEqual([...ids, 'next']);
    expect(queue.peek().map(t => t.turnId)).toEqual(nextExpired ? [] : ['next']);
    expect(send.mock.calls.map(([event]) => event.turnId)).toEqual(nextExpired ? [...ids, 'next'] : ids);
  });

  it('settles an unmatched expiry head before rescuing the next FIFO mark', () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const T = Date.now();
    const text1 = '<user_message>first expired input with no transcript match</user_message>';
    const text2 = '<user_message>second expired input with one transcript match</user_message>';
    const dir = mkdtempSync(join(tmpdir(), 'bridge-fifo-rescue-'));
    tempDirs.push(dir);
    const target = join(dir, '44444444-4444-4444-8444-444444444444.jsonl');
    const event2 = {
      type: 'user', uuid: 'u-second', timestamp: new Date(T + 95_000).toISOString(),
      message: { role: 'user', content: text2 },
    };
    writeFileSync(target, JSON.stringify(event2) + '\n');
    utimesSync(target, new Date(T - 6_000), new Date(T - 6_000));

    const queue = new BridgeTurnQueue();
    queue.mark('turn-first-unmatched', makeFingerprint(text1), T, normaliseForFingerprint(text1));
    queue.mark('turn-second-matched', makeFingerprint(text2), T, normaliseForFingerprint(text2));
    const switches: string[] = [];
    const { scope, send } = realExpiryHarness(queue, dir, join(dir, 'own.jsonl'), path => {
      switches.push(path);
      scope.bridgeJsonlPath = path;
      queue.ingest([event2] as never);
    });
    vi.advanceTimersByTime(120_001);
    loadWorkerFunction<() => void>('bridgeIngest', scope)();

    expect(switches).toEqual([target]);
    expect(queue.peek().map(t => ({ turnId: t.turnId, started: t.started }))).toEqual([
      { turnId: 'turn-second-matched', started: true },
    ]);
    expect(queue.peek().some(t => t.isLocal)).toBe(false);
    expect(send).toHaveBeenCalledWith({
      type: 'turn_input_superseded', turnId: 'turn-first-unmatched',
      reason: 'bridge_mark_expired', rememberTerminal: false,
    });
  });

  it('settles an expired legacy mark without a fingerprint before rescuing the next turn', () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const T = Date.now();
    const text2 = '<user_message>second expired input with one transcript match</user_message>';
    const dir = mkdtempSync(join(tmpdir(), 'bridge-no-fp-head-rescue-'));
    tempDirs.push(dir);
    const target = join(dir, '44444444-4444-4444-8444-444444444444.jsonl');
    const event2 = {
      type: 'user', uuid: 'u-second', timestamp: new Date(T + 95_000).toISOString(),
      message: { role: 'user', content: text2 },
    };
    writeFileSync(target, JSON.stringify(event2) + '\n');
    utimesSync(target, new Date(T - 6_000), new Date(T - 6_000));

    const queue = new BridgeTurnQueue();
    queue.mark('legacy-no-fingerprint-head', undefined, T);
    queue.mark('turn-second-matched', makeFingerprint(text2), T, normaliseForFingerprint(text2));
    const switches: string[] = [];
    const { scope, send } = realExpiryHarness(queue, dir, join(dir, 'own.jsonl'), path => {
      switches.push(path);
      scope.bridgeJsonlPath = path;
      queue.ingest([event2] as never);
    });
    vi.advanceTimersByTime(120_001);
    loadWorkerFunction<() => void>('bridgeIngest', scope)();

    expect(switches).toEqual([target]);
    expect(queue.peek().map(t => ({ turnId: t.turnId, started: t.started }))).toEqual([
      { turnId: 'turn-second-matched', started: true },
    ]);
    expect(queue.peek().some(t => t.isLocal)).toBe(false);
    expect(send).toHaveBeenCalledWith({
      type: 'turn_input_superseded', turnId: 'legacy-no-fingerprint-head',
      reason: 'bridge_mark_expired', rememberTerminal: false,
    });
  });

  it('does not rescue behind a write-held legacy mark without a fingerprint', () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const T = Date.now();
    const textB = '<user_message>expired successor behind a legacy writer</user_message>';
    const dir = mkdtempSync(join(tmpdir(), 'bridge-no-fp-write-held-'));
    tempDirs.push(dir);
    const targetB = join(dir, '55555555-5555-4555-8555-555555555555.jsonl');
    const userB = {
      type: 'user', uuid: 'u-b-legacy-writer', timestamp: new Date(T + 95_000).toISOString(),
      message: { role: 'user', content: textB },
    };
    writeFileSync(targetB, JSON.stringify(userB) + '\n');
    utimesSync(targetB, new Date(T - 6_000), new Date(T - 6_000));

    const queue = new BridgeTurnQueue();
    queue.mark('legacy-write-held', undefined, T);
    queue.mark('later-expired', makeFingerprint(textB), T, normaliseForFingerprint(textB));
    queue.holdForWrite('legacy-write-held');
    const switches: string[] = [];
    const { scope } = realExpiryHarness(queue, dir, join(dir, 'own.jsonl'), path => {
      switches.push(path);
      scope.bridgeJsonlPath = path;
      queue.ingest([userB] as never);
    });
    vi.advanceTimersByTime(120_001);
    const ingest = loadWorkerFunction<() => void>('bridgeIngest', scope);
    ingest();

    expect(switches).toEqual([]);
    expect(queue.peek().map(t => t.turnId)).toEqual(['legacy-write-held', 'later-expired']);

    queue.dropPendingTurn('legacy-write-held');
    ingest();
    expect(switches).toEqual([targetB]);
    expect(queue.peek().map(t => ({ turnId: t.turnId, started: t.started }))).toEqual([
      { turnId: 'later-expired', started: true },
    ]);
  });

  it('drains the current transcript before settling an expired fingerprint-less head', () => {
    // Drain-ordering regression (review P2): the legacy head's user/assistant
    // records are already written to the current path but not yet consumed by
    // this tick's end-of-tick drain. Settling the head first used to emit
    // bridge_mark_expired and let the late records synthesise a local turn.
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const T = Date.now();
    const dir = mkdtempSync(join(tmpdir(), 'bridge-no-fp-drain-before-settle-'));
    tempDirs.push(dir);
    const oldPath = join(dir, 'own.jsonl');
    const target = join(dir, '66666666-6666-4666-8666-666666666666.jsonl');

    const legacyText = '<user_message>legacy input already on the current transcript</user_message>';
    const successorText = '<user_message>successor fingerprint in the rotated transcript</user_message>';
    const legacyUser = {
      type: 'user', uuid: 'u-legacy-drain', timestamp: new Date(T + 95_000).toISOString(),
      message: { role: 'user', content: legacyText },
    };
    const legacyAssistant = {
      type: 'assistant', uuid: 'a-legacy-drain', timestamp: new Date(T + 96_000).toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text: 'legacy answer' }] },
    };
    writeFileSync(oldPath, [JSON.stringify(legacyUser), JSON.stringify(legacyAssistant)].join('\n') + '\n');
    utimesSync(oldPath, new Date(T - 6_000), new Date(T - 6_000));

    const successorUser = {
      type: 'user', uuid: 'u-successor-drain', timestamp: new Date(T + 95_000).toISOString(),
      message: { role: 'user', content: successorText },
    };
    writeFileSync(target, JSON.stringify(successorUser) + '\n');
    utimesSync(target, new Date(T - 6_000), new Date(T - 6_000));

    const queue = new BridgeTurnQueue();
    queue.mark('legacy-head', undefined, T);
    queue.mark('later-fp', makeFingerprint(successorText), T, normaliseForFingerprint(successorText));
    const switches: string[] = [];
    const { scope, send } = realExpiryHarness(queue, dir, oldPath, matched => {
      // Mirror bridgeApplyFingerprintSwitch: drain the old path first, then
      // pivot and ingest the matched rotated path.
      const prev = scope.bridgeJsonlPath as string;
      if (prev) {
        const drainedOld = drainTranscript(prev, (scope.bridgeOffset as number) ?? 0);
        scope.bridgeOffset = drainedOld.newOffset;
        queue.ingest(drainedOld.events, prev);
      }
      switches.push(matched);
      scope.bridgeJsonlPath = matched;
      const drainedNew = drainTranscript(matched, 0);
      scope.bridgeOffset = drainedNew.newOffset;
      queue.ingest(drainedNew.events, matched);
    });
    enableAuthoritativeDrain(scope);

    vi.advanceTimersByTime(120_001);
    const ingest = loadWorkerFunction<() => void>('bridgeIngest', scope);
    ingest();

    // The primary record is attributed before expiry; the rotated successor
    // can then be rescued in the same tick without synthesising a local turn.
    expect(switches).toEqual([target]);
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({
      type: 'turn_input_superseded', turnId: 'legacy-head', reason: 'bridge_mark_expired',
    }));
    const legacy = queue.peek().find(t => t.turnId === 'legacy-head');
    expect(legacy?.started).toBe(true);
    expect(legacy?.isLocal).toBeFalsy();
    expect(queue.peek().some(t => typeof t.turnId === 'string' && t.turnId.startsWith('local-'))).toBe(false);
    expect(queue.peek().find(t => t.turnId === 'later-fp')?.started).toBe(true);
  });

  it('settles an expired legacy zombie without stealing a fresh successor current-path turn', () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const T = Date.now();
    const dir = mkdtempSync(join(tmpdir(), 'bridge-no-fp-mixed-expiry-'));
    tempDirs.push(dir);
    const own = join(dir, 'own.jsonl');
    const freshText = '<user_message>fresh successor record already on the current transcript</user_message>';
    const freshUser = {
      type: 'user', uuid: 'u-fresh-successor', timestamp: new Date(T + 118_500).toISOString(),
      message: { role: 'user', content: freshText },
    };
    const freshAssistant = {
      type: 'assistant', uuid: 'a-fresh-successor', timestamp: new Date(T + 119_000).toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text: 'fresh successor answer' }] },
    };
    writeFileSync(own, [freshUser, freshAssistant].map(event => JSON.stringify(event)).join('\n') + '\n');
    utimesSync(own, new Date(T - 6_000), new Date(T - 6_000));

    const queue = new BridgeTurnQueue();
    queue.mark('legacy-head', undefined, T);
    queue.mark('fresh-fp', makeFingerprint(freshText), T + 118_000, normaliseForFingerprint(freshText));
    const switches: string[] = [];
    const { scope, send } = realExpiryHarness(queue, dir, own, path => switches.push(path));
    enableAuthoritativeDrain(scope);
    vi.advanceTimersByTime(120_001);
    loadWorkerFunction<() => void>('bridgeIngest', scope)();

    expect(switches).toEqual([]);
    expect(send.mock.calls.map(([message]) => message).filter(message =>
      message.type === 'turn_input_superseded' && message.turnId === 'legacy-head')).toHaveLength(1);
    expect(queue.peek().map(turn => ({ turnId: turn.turnId, started: turn.started }))).toEqual([
      { turnId: 'fresh-fp', started: true },
    ]);
  });

  it('leaves an expired current-path successor for authoritative drain after settling the legacy zombie', () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const T = Date.now();
    const dir = mkdtempSync(join(tmpdir(), 'bridge-no-fp-current-successor-expiry-'));
    tempDirs.push(dir);
    const own = join(dir, 'own.jsonl');
    const successorText = '<user_message>expired successor record already on the current transcript</user_message>';
    const successorUser = {
      type: 'user', uuid: 'u-expired-current-successor', timestamp: new Date(T + 95_000).toISOString(),
      message: { role: 'user', content: successorText },
    };
    const successorAssistant = {
      type: 'assistant', uuid: 'a-expired-current-successor', timestamp: new Date(T + 96_000).toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text: 'expired successor answer' }] },
    };
    writeFileSync(own, [successorUser, successorAssistant].map(event => JSON.stringify(event)).join('\n') + '\n');
    utimesSync(own, new Date(T - 6_000), new Date(T - 6_000));

    const queue = new BridgeTurnQueue();
    queue.mark('legacy-head', undefined, T);
    queue.mark('expired-current-fp', makeFingerprint(successorText), T, normaliseForFingerprint(successorText));
    const switches: string[] = [];
    const { scope, send } = realExpiryHarness(queue, dir, own, path => switches.push(path));
    enableAuthoritativeDrain(scope);
    vi.advanceTimersByTime(120_001);
    loadWorkerFunction<() => void>('bridgeIngest', scope)();

    expect(switches).toEqual([]);
    expect(send.mock.calls.map(([message]) => message).filter(message =>
      message.type === 'turn_input_superseded' && message.turnId === 'legacy-head')).toHaveLength(1);
    expect(send.mock.calls.map(([message]) => message).filter(message =>
      message.type === 'turn_input_superseded' && message.turnId === 'expired-current-fp')).toHaveLength(0);
    expect(queue.peek().map(turn => ({ turnId: turn.turnId, started: turn.started }))).toEqual([
      { turnId: 'expired-current-fp', started: true },
    ]);
  });

  it('attributes primary evidence before secondary paths during legacy expiry drain', () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const T = Date.now();
    const dir = mkdtempSync(join(tmpdir(), 'bridge-no-fp-primary-before-secondary-'));
    tempDirs.push(dir);
    const own = join(dir, 'own.jsonl');
    const secondary = join(dir, 'secondary.jsonl');
    const legacyText = '<user_message>legacy primary record must be attributed first</user_message>';
    const successorText = '<user_message>fresh successor record on the secondary path</user_message>';
    const legacyUser = {
      type: 'user', uuid: 'u-primary-before-secondary', timestamp: new Date(T + 95_000).toISOString(),
      message: { role: 'user', content: legacyText },
    };
    const legacyAssistant = {
      type: 'assistant', uuid: 'a-primary-before-secondary', timestamp: new Date(T + 96_000).toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text: 'legacy primary answer' }] },
    };
    const successorUser = {
      type: 'user', uuid: 'u-secondary-successor', timestamp: new Date(T + 118_500).toISOString(),
      message: { role: 'user', content: successorText },
    };
    writeFileSync(own, [legacyUser, legacyAssistant].map(event => JSON.stringify(event)).join('\n') + '\n');
    writeFileSync(secondary, JSON.stringify(successorUser) + '\n');
    utimesSync(own, new Date(T - 6_000), new Date(T - 6_000));

    const queue = new BridgeTurnQueue();
    queue.mark('legacy-primary', undefined, T);
    queue.mark('fresh-secondary', makeFingerprint(successorText), T + 118_000, normaliseForFingerprint(successorText));
    const { scope, send } = realExpiryHarness(queue, dir, own, () => {});
    enableAuthoritativeDrain(scope);
    scope.drainSecondaryPaths = () => {
      const drained = drainTranscript(secondary, 0);
      queue.ingest(drained.events, secondary);
    };
    vi.advanceTimersByTime(120_001);
    loadWorkerFunction<() => void>('bridgeIngest', scope)();

    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({
      type: 'turn_input_superseded', turnId: 'legacy-primary', reason: 'bridge_mark_expired',
    }));
    expect(queue.peek().find(turn => turn.turnId === 'legacy-primary')?.sourceJsonlPath).toBe(own);
    expect(queue.peek().find(turn => turn.turnId === 'fresh-secondary')).toMatchObject({
      started: true, sourceJsonlPath: secondary,
    });
    expect(queue.peek().some(turn => turn.turnId.startsWith('local-'))).toBe(false);
  });

  it('does not let a later fingerprint match bypass an intervening FIFO successor', () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const T = Date.now();
    const dir = mkdtempSync(join(tmpdir(), 'bridge-no-fp-intervening-fifo-'));
    tempDirs.push(dir);
    const own = join(dir, 'own.jsonl');
    const blockerText = '<user_message>intervening fresh fingerprint does not match this record</user_message>';
    const thirdText = '<user_message>third fingerprint record cannot bypass the intervening FIFO mark</user_message>';
    writeFileSync(own, JSON.stringify({
      type: 'user', uuid: 'u-third-fp', timestamp: new Date(T + 118_500).toISOString(),
      message: { role: 'user', content: thirdText },
    }) + '\n');
    utimesSync(own, new Date(T - 6_000), new Date(T - 6_000));

    const queue = new BridgeTurnQueue();
    queue.mark('legacy-first', undefined, T);
    queue.mark('intervening-fp', makeFingerprint(blockerText), T + 118_000, normaliseForFingerprint(blockerText));
    queue.mark('third-fp', makeFingerprint(thirdText), T + 118_000, normaliseForFingerprint(thirdText));
    const { scope, send } = realExpiryHarness(queue, dir, own, () => {});
    enableAuthoritativeDrain(scope);
    vi.advanceTimersByTime(120_001);
    loadWorkerFunction<() => void>('bridgeIngest', scope)();

    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({
      type: 'turn_input_superseded', turnId: 'legacy-first', reason: 'bridge_mark_expired',
    }));
    expect(queue.peek().map(turn => ({ turnId: turn.turnId, started: turn.started }))).toEqual([
      { turnId: 'legacy-first', started: true },
      { turnId: 'intervening-fp', started: false },
      { turnId: 'third-fp', started: false },
    ]);
    expect(queue.peek().some(turn => turn.turnId.startsWith('local-'))).toBe(false);
  });

  it('applies an unread dequeue before expiring a successor past the CLI hold cap', () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const T = Date.now();
    const dir = mkdtempSync(join(tmpdir(), 'bridge-no-fp-dequeue-hold-cap-'));
    tempDirs.push(dir);
    const own = join(dir, 'own.jsonl');
    const queuedText = '<user_message>queued successor released just before the hold cap expiry tick</user_message>';
    const queue = new BridgeTurnQueue();
    queue.mark('legacy-head', undefined, T);
    queue.mark('queued-at-cap', makeFingerprint(queuedText), T, normaliseForFingerprint(queuedText));
    queue.ingest([{
      type: 'queue-operation', operation: 'enqueue', timestamp: new Date(T + 1_000).toISOString(), content: queuedText,
    }] as TranscriptEvent[]);
    const dequeueAt = T + CLI_QUEUE_HOLD_MAX_MS + 1_000;
    writeFileSync(own, JSON.stringify({
      type: 'queue-operation', operation: 'dequeue', timestamp: new Date(dequeueAt).toISOString(), content: '',
    }) + '\n');
    utimesSync(own, new Date(T - 6_000), new Date(T - 6_000));
    const { scope, send } = realExpiryHarness(queue, dir, own, () => {});
    enableAuthoritativeDrain(scope);

    vi.advanceTimersByTime(CLI_QUEUE_HOLD_MAX_MS + 1_001);
    loadWorkerFunction<() => void>('bridgeIngest', scope)();

    const queued = queue.peek().find(turn => turn.turnId === 'queued-at-cap');
    expect(queued?.cliQueueReleasedAtMs).toBe(dequeueAt);
    expect(queued).toBeDefined();
    expect(send.mock.calls.map(([message]) => message).filter(message =>
      message.type === 'turn_input_superseded' && message.turnId === 'queued-at-cap')).toHaveLength(0);
  });

  it('keeps current-path successor attribution when a post-drain phase throws and retries', () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const T = Date.now();
    const dir = mkdtempSync(join(tmpdir(), 'bridge-no-fp-post-drain-retry-'));
    tempDirs.push(dir);
    const own = join(dir, 'own.jsonl');
    const successorText = '<user_message>current-path successor survives a later phase exception</user_message>';
    const successorUser = {
      type: 'user', uuid: 'u-post-drain-successor', timestamp: new Date(T + 95_000).toISOString(),
      message: { role: 'user', content: successorText },
    };
    const successorAssistant = {
      type: 'assistant', uuid: 'a-post-drain-successor', timestamp: new Date(T + 96_000).toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text: 'current-path successor answer' }] },
    };
    writeFileSync(own, [successorUser, successorAssistant].map(event => JSON.stringify(event)).join('\n') + '\n');
    utimesSync(own, new Date(T - 6_000), new Date(T - 6_000));
    const queue = new BridgeTurnQueue();
    queue.mark('legacy-head', undefined, T);
    queue.mark('post-drain-fp', makeFingerprint(successorText), T, normaliseForFingerprint(successorText));
    const { scope, send } = realExpiryHarness(queue, dir, own, () => {});
    enableAuthoritativeDrain(scope);
    let throwOnce = true;
    scope.bridgeProbeOpenSessionIds = () => {
      if (throwOnce) {
        throwOnce = false;
        throw new Error('injected post-drain failure');
      }
    };
    const ingest = loadWorkerFunction<() => void>('bridgeIngest', scope);
    vi.advanceTimersByTime(120_001);

    expect(() => ingest()).toThrow('injected post-drain failure');
    expect(() => ingest()).not.toThrow();
    expect(queue.peek().find(turn => turn.turnId === 'post-drain-fp')?.started).toBe(true);
    expect(send.mock.calls.map(([message]) => message).filter(message =>
      message.type === 'turn_input_superseded' && message.turnId === 'post-drain-fp')).toHaveLength(0);
    expect(queue.peek().some(turn => turn.turnId.startsWith('local-'))).toBe(false);
  });

  it('finishes assistant attribution and zombie settlement when a native receipt observer throws', () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const T = Date.now();
    const dir = mkdtempSync(join(tmpdir(), 'bridge-no-fp-native-receipt-retry-'));
    tempDirs.push(dir);
    const own = join(dir, 'own.jsonl');
    const successorText = '<user_message>successor suffix survives native receipt IPC failure</user_message>';
    const successorUser = {
      type: 'user', uuid: 'u-native-receipt-retry', timestamp: new Date(T + 95_000).toISOString(),
      message: { role: 'user', content: successorText },
    };
    const successorAssistant = {
      type: 'assistant', uuid: 'a-native-receipt-retry', timestamp: new Date(T + 96_000).toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text: 'assistant suffix after receipt failure' }] },
    };
    writeFileSync(own, [successorUser, successorAssistant].map(event => JSON.stringify(event)).join('\n') + '\n');
    utimesSync(own, new Date(T - 6_000), new Date(T - 6_000));

    let nativeReceiptCalls = 0;
    const authorityObserver = vi.fn();
    const safeTurnStartObserver = loadWorkerFunction<(
      turn: BridgePendingTurn,
      evidence: BridgeTurnStartEvidence,
    ) => void>('notifyClaudeLarkTurnStartedSafely', {
      directSubmitBindingTracker: { noteManagedTurn: vi.fn() },
      notifyNativeTranscriptConsumedLarkTurn: () => {
        nativeReceiptCalls += 1;
        throw new Error('injected native receipt IPC failure');
      },
      observeAuthoritativeClaudeTurnStart: authorityObserver,
      log: vi.fn(),
    });
    const queue = new BridgeTurnQueue(undefined, undefined, safeTurnStartObserver);
    queue.mark('legacy-head', undefined, T);
    queue.mark('native-receipt-fp', makeFingerprint(successorText), T, normaliseForFingerprint(successorText));
    const { scope, send } = realExpiryHarness(queue, dir, own, () => {});
    enableAuthoritativeDrain(scope);
    const ingest = loadWorkerFunction<() => void>('bridgeIngest', scope);
    vi.advanceTimersByTime(120_001);

    expect(() => ingest()).not.toThrow();
    expect(() => ingest()).not.toThrow();
    const successor = queue.peek().find(turn => turn.turnId === 'native-receipt-fp');
    expect(successor?.assistantUuids).toEqual(['a-native-receipt-retry']);
    expect(queue.peek().find(turn => turn.turnId === 'legacy-head')).toBeUndefined();
    expect(nativeReceiptCalls).toBe(1);
    expect(authorityObserver).toHaveBeenCalledTimes(1);
    expect(send.mock.calls.map(([message]) => message).filter(message =>
      message.type === 'turn_input_superseded' && message.turnId === 'native-receipt-fp')).toHaveLength(0);
  });

  it('does not replay one dequeue across preview and authoritative drains', () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const T = Date.now();
    const dir = mkdtempSync(join(tmpdir(), 'bridge-no-fp-dequeue-replay-'));
    tempDirs.push(dir);
    const own = join(dir, 'own.jsonl');
    const textA = '<user_message>first mirrored CLI queue input with enough identity</user_message>';
    const textB = '<user_message>second mirrored CLI queue input with enough identity</user_message>';
    const queue = new BridgeTurnQueue();
    queue.mark('legacy-head', undefined, T);
    queue.mark('queued-a', makeFingerprint(textA), T, normaliseForFingerprint(textA));
    queue.mark('queued-b', makeFingerprint(textB), T, normaliseForFingerprint(textB));
    queue.ingest([
      { type: 'queue-operation', operation: 'enqueue', timestamp: new Date(T + 1_000).toISOString(), content: textA },
      { type: 'queue-operation', operation: 'enqueue', timestamp: new Date(T + 2_000).toISOString(), content: textB },
    ] as TranscriptEvent[]);
    expect(queue.peek().slice(1).map(isHeldInCliQueue)).toEqual([true, true]);
    writeFileSync(own, JSON.stringify({
      type: 'queue-operation', operation: 'dequeue', timestamp: new Date(T + 119_000).toISOString(), content: '',
    }) + '\n');
    utimesSync(own, new Date(T - 6_000), new Date(T - 6_000));

    const { scope, send } = realExpiryHarness(queue, dir, own, () => {});
    enableAuthoritativeDrain(scope);
    const backgroundObserver = vi.fn();
    scope.observeClaudeBackgroundTasks = backgroundObserver;
    const ingest = loadWorkerFunction<() => void>('bridgeIngest', scope);
    vi.advanceTimersByTime(120_001);
    ingest();

    expect(backgroundObserver).toHaveBeenCalledTimes(1);
    const a = queue.peek().find(turn => turn.turnId === 'queued-a');
    const b = queue.peek().find(turn => turn.turnId === 'queued-b');
    expect(a?.cliQueueReleasedAtMs).toBe(T + 119_000);
    expect(b?.cliQueueReleasedAtMs).toBeUndefined();
    expect(b ? isHeldInCliQueue(b) : false).toBe(true);

    vi.advanceTimersByTime(120_001);
    ingest();
    expect(send.mock.calls.map(([message]) => message).filter(message =>
      message.type === 'turn_input_superseded' && message.turnId === 'queued-b')).toHaveLength(0);
    expect(queue.peek().find(turn => turn.turnId === 'queued-b')).toBeDefined();
  });

  it('keeps later expired marks after a queue-only rescue until the held head settles', () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const T = Date.now();
    // Whole-exact native enqueue intentionally survives the hold cap. Keep this
    // fixture on the bounded soft-newline-residue path to exercise FIFO rescue.
    const textA = '<user_message>queue only rescued head\nwith bounded native queue residue</user_message>';
    const textB = '<user_message>later expired user turn</user_message>';
    const dir = mkdtempSync(join(tmpdir(), 'bridge-queue-only-final-prune-'));
    tempDirs.push(dir);
    const targetA = join(dir, '44444444-4444-4444-8444-444444444444.jsonl');
    const targetB = join(dir, '55555555-5555-4555-8555-555555555555.jsonl');
    const queueA = {
      type: 'queue-operation', operation: 'enqueue', uuid: 'queue-a',
      timestamp: new Date(T + 95_000).toISOString(), content: textA.replace(/\r?\n/g, lineBreak => `\\${lineBreak}`),
    };
    const userB = {
      type: 'user', uuid: 'u-b', timestamp: new Date(T + 95_000).toISOString(),
      message: { role: 'user', content: textB },
    };
    writeFileSync(targetA, JSON.stringify(queueA) + '\n');
    writeFileSync(targetB, JSON.stringify(userB) + '\n');
    utimesSync(targetA, new Date(T - 6_000), new Date(T - 6_000));
    utimesSync(targetB, new Date(T - 6_000), new Date(T - 6_000));

    const queue = new BridgeTurnQueue();
    queue.mark('turn-a', makeFingerprint(textA), T, normaliseForFingerprint(textA));
    queue.mark('turn-b', makeFingerprint(textB), T, normaliseForFingerprint(textB));
    const switches: string[] = [];
    const { scope, send } = realExpiryHarness(queue, dir, join(dir, 'own.jsonl'), path => {
      switches.push(path);
      scope.bridgeJsonlPath = path;
      queue.ingest((path === targetA ? [queueA] : [userB]) as never);
    });
    vi.advanceTimersByTime(120_001);
    const ingest = loadWorkerFunction<() => void>('bridgeIngest', scope);
    ingest();

    expect(switches).toEqual([targetA]);
    expect(queue.peek().map(t => ({ turnId: t.turnId, started: t.started }))).toEqual([
      { turnId: 'turn-a', started: false }, { turnId: 'turn-b', started: false },
    ]);
    expect(send).not.toHaveBeenCalled();

    // Settle the held head out of the queue; the preserved B can then be rescued.
    queue.dropPendingTurn('turn-a');
    ingest();
    expect(switches).toEqual([targetA, targetB]);
    expect(queue.peek().map(t => ({ turnId: t.turnId, started: t.started }))).toEqual([
      { turnId: 'turn-b', started: true },
    ]);
    expect(send).not.toHaveBeenCalled();
  });

  it('settles a queue-only head whose hold cap expired before rescuing the next mark', () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const T = Date.now();
    // Use bounded residue rather than whole-exact acceptance, which is
    // intentionally retained beyond the native queue hold cap.
    const textA = '<user_message>queue only head beyond hold cap\nwith bounded native queue residue</user_message>';
    const textB = '<user_message>successor after capped queue head</user_message>';
    const dir = mkdtempSync(join(tmpdir(), 'bridge-capped-queue-only-'));
    tempDirs.push(dir);
    const targetA = join(dir, '44444444-4444-4444-8444-444444444444.jsonl');
    const targetB = join(dir, '55555555-5555-4555-8555-555555555555.jsonl');
    const queueA = {
      type: 'queue-operation', operation: 'enqueue', uuid: 'queue-cap-a',
      timestamp: new Date(T + 95_000).toISOString(), content: textA.replace(/\r?\n/g, lineBreak => `\\${lineBreak}`),
    };
    const userB = {
      type: 'user', uuid: 'u-cap-b', timestamp: new Date(T + 95_000).toISOString(),
      message: { role: 'user', content: textB },
    };
    writeFileSync(targetA, JSON.stringify(queueA) + '\n');
    writeFileSync(targetB, JSON.stringify(userB) + '\n');
    utimesSync(targetA, new Date(T - 6_000), new Date(T - 6_000));
    utimesSync(targetB, new Date(T - 6_000), new Date(T - 6_000));

    const queue = new BridgeTurnQueue();
    queue.mark('turn-a', makeFingerprint(textA), T, normaliseForFingerprint(textA));
    queue.mark('turn-b', makeFingerprint(textB), T, normaliseForFingerprint(textB));
    const switches: string[] = [];
    const { scope, send } = realExpiryHarness(queue, dir, join(dir, 'own.jsonl'), path => {
      switches.push(path);
      scope.bridgeJsonlPath = path;
      queue.ingest((path === targetA ? [queueA] : [userB]) as never);
    });
    const attempts: string[] = [];
    const realScan = scope.maybeSwitchBridgeJsonl as (candidate?: unknown, force?: boolean) => boolean;
    scope.maybeSwitchBridgeJsonl = (candidate?: unknown, force?: boolean) => {
      if (force) attempts.push((candidate as { turnId: string }).turnId);
      return realScan(candidate, force);
    };
    vi.advanceTimersByTime(CLI_QUEUE_HOLD_MAX_MS + 120_001);
    loadWorkerFunction<() => void>('bridgeIngest', scope)();

    expect(attempts).toEqual(['turn-a', 'turn-b']);
    expect(switches).toEqual([targetA, targetB]);
    expect(queue.peek().map(t => ({ turnId: t.turnId, started: t.started }))).toEqual([
      { turnId: 'turn-b', started: true },
    ]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      type: 'turn_input_superseded', turnId: 'turn-a',
      reason: 'bridge_mark_expired', rememberTerminal: false,
    });
  });

  it('does not rescue or batch-expire a later mark behind a write-held FIFO head', () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const T = Date.now();
    const dir = mkdtempSync(join(tmpdir(), 'bridge-write-held-head-'));
    tempDirs.push(dir);
    const targetB = join(dir, '55555555-5555-4555-8555-555555555555.jsonl');
    const textB = '<user_message>expired successor behind writer</user_message>';
    const userB = {
      type: 'user', uuid: 'u-b-writer', timestamp: new Date(T + 95_000).toISOString(),
      message: { role: 'user', content: textB },
    };
    writeFileSync(targetB, JSON.stringify(userB) + '\n');
    utimesSync(targetB, new Date(T - 6_000), new Date(T - 6_000));

    const queue = new BridgeTurnQueue();
    queue.mark('head-writing', makeFingerprint('head still writing'), T, normaliseForFingerprint('head still writing'));
    queue.mark('later-expired', makeFingerprint(textB), T, normaliseForFingerprint(textB));
    queue.holdForWrite('head-writing');
    const switches: string[] = [];
    const { scope, send } = realExpiryHarness(queue, dir, join(dir, 'own.jsonl'), path => {
      switches.push(path);
      scope.bridgeJsonlPath = path;
      queue.ingest([userB] as never);
    });
    vi.advanceTimersByTime(120_001);
    const ingest = loadWorkerFunction<() => void>('bridgeIngest', scope);
    ingest();

    expect(switches).toEqual([]);
    expect(queue.peek().map(t => t.turnId)).toEqual(['head-writing', 'later-expired']);
    expect(send).not.toHaveBeenCalled();

    queue.dropPendingTurn('head-writing');
    ingest();
    expect(switches).toEqual([targetB]);
    expect(queue.peek().map(t => ({ turnId: t.turnId, started: t.started }))).toEqual([
      { turnId: 'later-expired', started: true },
    ]);
    expect(send).not.toHaveBeenCalled();
  });

  it('uses one expiry timestamp for preview and prune so boundary turns survive until the next tick', () => {
    const T = Date.parse('2026-11-02T10:00:00Z');
    const queue = new BridgeTurnQueue();
    queue.mark('turn-clock-race', makeFingerprint('clock race prompt'), T, normaliseForFingerprint('clock race prompt'));
    const send = vi.fn();
    const scan = vi.fn(() => false);
    const scope: Record<string, unknown> = {
      bridgeQueue: queue,
      BRIDGE_PENDING_TURN_TTL_MS: 120_000,
      bridgeFingerprintScanLastMs: new Map(),
      bridgeFingerprintLastFullScanMs: new Map(),
      bridgeFingerprintLastAbstain: new Map(),
      journalBridgeTurnClear: () => {},
      drainSecondaryPaths: () => {},
      bridgeProbeOpenSessionIds: () => {},
      maybeFollowSessionRotationViaPid: () => 'unavailable',
      maybeSwitchBridgeJsonl: scan,
      shouldRunQuietRotation: () => false,
      bridgeJsonlPath: undefined,
      send,
      log: () => {},
    };
    const ingest = loadWorkerFunction<() => void>('bridgeIngest', scope);
    const nowSpy = vi.spyOn(Date, 'now')
      .mockReturnValueOnce(T + 119_999)
      .mockReturnValueOnce(T + 120_001);
    try {
      ingest();
      expect(nowSpy).toHaveBeenCalledTimes(1);
    } finally {
      nowSpy.mockRestore();
    }
    expect(queue.peek().map(t => t.turnId)).toEqual(['turn-clock-race']);
    expect(send).not.toHaveBeenCalled();
    expect(scan).toHaveBeenCalledWith();
  });

  it('reuses a recent full-scan abstain instead of re-scanning the full directory every tick', () => {
    // R4 P2-2: persistent ambiguity must throttle the full verification to the
    // cadence window rather than paying two full reads on every 10s tick.
    const now = Date.now();
    const text = 'persistent ambiguity echo foxtrot throttle 4927';
    const dir = mkdtempSync(join(tmpdir(), 'bridge-p2-2-throttle-'));
    tempDirs.push(dir);
    const lagging = join(dir, '11111111-2222-3333-4444-555555555555.jsonl');
    const fresh = join(dir, '66666666-7777-8888-9999-aaaaaaaaaaaa.jsonl');
    for (const p of [lagging, fresh]) {
      writeFileSync(p, JSON.stringify({
        type: 'user', timestamp: new Date(now + 1_000).toISOString(),
        message: { role: 'user', content: text },
      }) + '\n');
    }
    utimesSync(lagging, new Date(now - 9_000), new Date(now - 9_000));
    utimesSync(fresh, new Date(now + 1_000), new Date(now + 1_000));
    writeFileSync(join(dir, 'own.jsonl'), '');

    const queue = new BridgeTurnQueue();
    queue.mark('t-throttle', makeFingerprint(text), now, normaliseForFingerprint(text));
    const rateMap = new Map<string, number>();
    let unboundedFinderCalls = 0;
    const countSubstring = ((d: string, f: string, opts: Record<string, unknown>) => {
      if (opts?.minMtimeMs === undefined) unboundedFinderCalls++;
      return findJsonlContainingFingerprint(d, f, opts);
    }) as typeof findJsonlContainingFingerprint;
    const countExact = ((d: string, n: string, opts: Record<string, unknown>) => {
      if (opts?.minMtimeMs === undefined) unboundedFinderCalls++;
      return findJsonlsContainingExactContent(d, n, opts);
    }) as typeof findJsonlsContainingExactContent;
    const scope: Record<string, unknown> = {
      bridgeJsonlDir: dir, bridgeJsonlPath: join(dir, 'own.jsonl'), bridgeQueue: queue,
      bridgeFingerprintScanLastMs: rateMap,
      bridgeFingerprintLastFullScanMs: new Map<string, number>(),
      bridgeFingerprintLastAbstain: new Map<string, unknown>(),
      BRIDGE_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
      BRIDGE_FINGERPRINT_FULL_SCAN_AFTER_MS,
      BRIDGE_FINGERPRINT_FULL_SCAN_INTERVAL_MS,
      BRIDGE_HELD_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
      isHeldPendingMark, bridgeKnownSessionIds: new Set<string>(),
      bridgeCliProvenSessionIds: new Set<string>(),
      decideFingerprintSwitch,
      findJsonlContainingFingerprint: countSubstring,
      findJsonlsContainingExactContent: countExact,
      bridgeApplyFingerprintSwitch: () => {}, log: () => {},
    };
    const scan = loadWorkerFunction<() => boolean>('maybeSwitchBridgeJsonl', scope);
    for (let tick = 0; tick < 4; tick++) {
      expect(scan()).toBe(false); // always abstain, never switch
      rateMap.clear(); // simulate the next 10s rate-window opening
    }
    // Only the first tick's switch-verification ran an unbounded full scan
    // (two finders); the following ticks reused the cached abstain.
    expect(unboundedFinderCalls).toBe(2);
  });

  it('retires per-turn full-scan/abstain bookkeeping when a ready turn is drained', () => {
    // Human review P3: normal drainEmittable() pop must release the turnId-keyed
    // maps so a long-lived worker doesn't accumulate keys (abstain retains paths).
    const queue = new BridgeTurnQueue();
    const turnId = 'om_drained_turn';
    queue.mark(turnId, makeFingerprint('drained prompt cleanup 4927'), 100, normaliseForFingerprint('drained prompt cleanup 4927'));
    queue.ingest([
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'drained prompt cleanup 4927' } },
      { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }] } },
      { type: 'system', subtype: 'turn_duration', uuid: 'd1' },
    ] as never[], '/tmp/claude.jsonl');
    // Sanity: the turn is emittable before emitReadyTurns runs.
    expect(queue.drainEmittable({ terminalBoundary: true }).map(t => t.turnId)).toContain(turnId);
    // Re-arm the same ready turn for emitReadyTurns to pop and settle.
    queue.mark(turnId, makeFingerprint('drained prompt cleanup 4927'), 100, normaliseForFingerprint('drained prompt cleanup 4927'));
    queue.ingest([
      { type: 'user', uuid: 'u2', message: { role: 'user', content: 'drained prompt cleanup 4927' } },
      { type: 'assistant', uuid: 'a2', message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }] } },
      { type: 'system', subtype: 'turn_duration', uuid: 'd2' },
    ] as never[], '/tmp/claude.jsonl');

    const fullScan = new Map<string, number>([[turnId, Date.now()]]);
    const abstain = new Map<string, unknown>([[turnId, { at: Date.now(), reason: 'multiple-unknown-exact', candidates: ['/a.jsonl'] }]]);
    const scope: Record<string, unknown> = {
      bridgeQueue: queue,
      bridgeFingerprintScanLastMs: new Map(),
      bridgeFingerprintLastFullScanMs: fullScan,
      bridgeFingerprintLastAbstain: abstain,
      journalBridgeTurnClear: () => {},
      dropQueuedTurnRecord: vi.fn(() => false),
      writeCliPidMarker: vi.fn(),
      lastInitConfig: { adoptMode: false, cliId: 'claude-code' },
      workerFinalOutputHandoff: undefined,
      bridgeTurnJournalFilePath: () => undefined,
      readBridgeTurnJournal: () => [],
      finalHandoffAdmissionEnabled: false,
      universalOutputHandoff: undefined,
      readSendMarkers: () => [],
      rememberTurnLinkRefMode: vi.fn(),
      zeroPromptTerminalSync: () => false,
      replyDeliveryMode: () => 'send',
      shouldSuppressBridgeEmit: () => false,
      attributableExplicitReplyMarkersForTurnWindow: () => [],
      isFinalBridgeSendMarker: () => false,
      notifyExplicitRepliesObserved: vi.fn(),
      drainTranscript: () => ({ events: [] }),
      followUpReplyEnabled: () => false,
      joinAssistantText: () => '',
      trailingAssistantText: () => '',
      isClaudeMemoryToolUse: () => false,
      hasTrailingBridgeSentinelLine: () => false,
      bridgeGateInputForTurn: () => ({}),
      usageLimitTracker: { noteTurnCompleted: vi.fn() },
      isBridgeNothingToSendFinal: () => false,
      bridgePostText: vi.fn(),
      noteHostFinalCarried: vi.fn(),
      liveFoldedReplyUuids: new Set(),
      emitTurnTerminal: vi.fn(),
      send: vi.fn(),
      log: vi.fn(),
    };
    loadWorkerFunction<() => void>('emitReadyTurns', scope)();
    expect(fullScan.has(turnId)).toBe(false);
    expect(abstain.has(turnId)).toBe(false);
  });


  it('recovers a fresh event whose file mtime lags the event clock on a cross-clock filesystem', () => {
    // P2 regression: NFS/SSHFS may assign mtime from a server clock behind the
    // Claude-process clock that stamps `timestamp`. The tight mtime floor then
    // prunes the only valid post-/clear transcript on routine scans; the one
    // mtime-unbounded scan after the flush window must still switch to it.
    vi.useFakeTimers({ now: Date.parse('2026-11-02T10:00:00Z') });
    const now = Date.now();
    const markTimeMs = now;
    const crossClockText = 'cross clock recovery unique phrase alpha 4927 zulu';
    const dir = mkdtempSync(join(tmpdir(), 'bridge-cross-clock-'));
    tempDirs.push(dir);
    const uuid = '11111111-2222-3333-4444-555555555555';
    const target = join(dir, `${uuid}.jsonl`);
    writeFileSync(target, JSON.stringify({
      type: 'user',
      timestamp: new Date(markTimeMs + 1_000).toISOString(),
      message: { role: 'user', content: crossClockText },
    }) + '\n');
    // Server clock 10s behind: mtime T-9s is older than the T-5s floor.
    utimesSync(target, new Date(markTimeMs - 9_000), new Date(markTimeMs - 9_000));
    const own = join(dir, 'own-current.jsonl');
    writeFileSync(own, JSON.stringify({
      type: 'user',
      timestamp: new Date(markTimeMs - 60_000).toISOString(),
      message: { role: 'user', content: 'old unrelated line' },
    }) + '\n');

    const queue = new BridgeTurnQueue();
    queue.mark('t-cross', makeFingerprint(crossClockText), markTimeMs, normaliseForFingerprint(crossClockText));
    let appliedPath: string | undefined;
    const scope: Record<string, unknown> = {
      bridgeJsonlDir: dir,
      bridgeJsonlPath: own,
      bridgeQueue: queue,
      bridgeFingerprintScanLastMs: new Map<string, number>(),
      bridgeFingerprintLastFullScanMs: new Map<string, number>(),
      bridgeFingerprintLastAbstain: new Map(),
      BRIDGE_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
      BRIDGE_FINGERPRINT_FULL_SCAN_AFTER_MS,
      BRIDGE_FINGERPRINT_FULL_SCAN_INTERVAL_MS,
      BRIDGE_HELD_FINGERPRINT_SCAN_MIN_INTERVAL_MS,
      isHeldPendingMark,
      bridgeKnownSessionIds: new Set<string>(),
      bridgeCliProvenSessionIds: new Set<string>(),
      decideFingerprintSwitch,
      findJsonlContainingFingerprint,
      findJsonlsContainingExactContent,
      bridgeApplyFingerprintSwitch: (p: string) => { appliedPath = p; },
      log: () => {},
    };
    const scan = loadWorkerFunction<() => boolean>('maybeSwitchBridgeJsonl', scope);
    // While young, the routine mtime-bounded scan prunes the lagging file.
    expect(scan()).toBe(false);
    expect(appliedPath).toBeUndefined();
    // Past the flush window (and the scan rate gap), the one unbounded scan
    // finds the same valid transcript and switches to it.
    vi.advanceTimersByTime(BRIDGE_FINGERPRINT_FULL_SCAN_AFTER_MS + 5_000);
    expect(scan()).toBe(true);
    expect(appliedPath).toBe(target);
  });

  it('ends queue hold when Claude returns to its prompt', () => {
    const bridgeQueue = heldQueue();
    const stop = new Error('stop after the bridge step');
    const scope: Record<string, unknown> = {
      idleDetector: undefined, traexFirstPromptViewportRejects: () => false,
      remoteRunnerRecoveredTurnInFlight: false, bareShellLaunchBlocked: false,
      currentInputDeliveryQuarantine: () => undefined, currentPostTerminalInputFence: () => undefined,
      isPromptReady: false, stopStructuredStartGraceRecheck: () => {}, isCodexAppCliId: () => false,
      lastInitConfig: { cliId: 'claude-code' }, cliRestartInProgress: false, replacementSpawnInProgress: false,
      probeStartupBlocker: () => false, stopBusyPatternIdleProbe: () => {}, readyGate: { shouldHold: () => false },
      awaitingPostSessionStartPromptEvidence: false, isSettlingFirstFlush: false,
      freshnessInputQueue: { onPromptReady: () => 'proceed' }, spawnArgvTurnStartGateHolds: () => false,
      backgroundTaskTracker: { pendingTurnAgents: () => 0 },
      hasStructuredLifecycleBlock: () => false, structuredRejectedReadyEvidenceGeneration: undefined,
      queuedTurnAdvanceConsumedForPrompt: undefined, decideQueuedReadyTransition: () => ({}),
      ptyOutputGeneration: { snapshot: () => 0 }, durableTurnInFlight: false,
      preserveActiveTurnAuthorityForReady: false, queuedTypeAheadTurns: [], releaseActiveTurnAuthority: () => {},
      promptReadyEdges: 0, judgeClaudeBridgeTurn: () => {}, bridgeQueue,
      settleSessionRenameOnPrompt: () => { throw stop; },
      log: () => {},
    };
    scope.nativeSessionForkPending = loadWorkerFunction('nativeSessionForkPending', scope);
    scope.holdForNativeSessionFork = loadWorkerFunction('holdForNativeSessionFork', scope);
    scope.releaseInterruptedStructuredBridgeOnFirstPrompt
      = loadWorkerFunction('releaseInterruptedStructuredBridgeOnFirstPrompt', scope);
    expect(() => loadWorkerFunction<() => void>('markPromptReady', scope)()).toThrow(stop);
    expect(isHeldInCliQueue(bridgeQueue.peek()[0])).toBe(false);
  });

  it('ends queue hold on a transcript switch', () => {
    const bridgeQueue = heldQueue();
    const scope: Record<string, unknown> = {
      disarmProvisionalExitWatch: () => {}, bridgeQueue, bridgeTranscriptGeneration: 0,
    };
    loadWorkerFunction<() => void>('beginNewBridgeTranscriptGeneration', scope)();
    expect(isHeldInCliQueue(bridgeQueue.peek()[0])).toBe(false);
  });

  it('ends queue hold when restoring turns from the journal after a worker restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-hold-restore-'));
    tempDirs.push(dir);
    const path = join(dir, 'aaaaaaaa-1111-4222-8333-444444444444.jsonl');
    const markTimeMs = Date.now() - 60_000;
    appendFileSync(path, JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: new Date(markTimeMs + 1_000).toISOString(), content: TEXT }) + '\n');
    const bridgeQueue = new BridgeTurnQueue();
    const entry = {
      turnId: 't1', fingerprint: makeFingerprint(TEXT), markTimeMs, contentNormalized: normaliseForFingerprint(TEXT),
    };
    const scope: Record<string, unknown> = {
      bridgeRestoreGate: { mayRestoreOnThisBaseline: () => true }, bridgeTurnJournalFilePath: () => join(dir, 'journal'),
      bridgeJsonlPath: path, readBridgeTurnJournal: () => [entry], selectRestorableBridgeTurns: (e: unknown[]) => e,
      writeBridgeTurnJournal: () => {}, statSync,
      planBridgeTurnRecovery: () => ({ kind: 'recover', fromOffset: 0, recoveryBytes: 1 }),
      drainTranscript, splitTranscriptEventsByCutoff, rememberTurnLinkRefMode: () => {},
      bridgeQueue, bridgeOffset: 0, bridgeBaselineDone: false, observeModelFallbackEvents: () => {}, log: () => {},
    };
    expect(loadWorkerFunction<() => boolean>('tryRestoreInterruptedBridgeTurns', scope)()).toBe(true);
    const restored = bridgeQueue.peek()[0];
    expect(restored.cliQueuedAtMs).toBeDefined();
    expect(isHeldInCliQueue(restored)).toBe(false);
  });
});

describe('worker MCP LinkRef resolve wiring', () => {
  it('carries the trusted delivery response kind to the daemon request', async () => {
    const pending = new Map<string, {
      resolve(value: { text: string; refCount: number }): void;
      reject(error: unknown): void;
    }>();
    const sent: Array<Record<string, unknown>> = [];
    const resolveThroughHost = loadWorkerFunction<(input: {
      identity: { turnId: string; dispatchAttempt: number; linkRefMode: 'enabled' };
      payload: { text: string };
      responseKind: 'final' | 'auxiliary';
    }) => Promise<{ text?: string; refCount: number }>>('resolveMcpLinkRefsThroughHost', {
      assertBoundedLinkRefIpcValue: vi.fn(),
      LINK_REF_RESOLVE_MAX_BODY_BYTES: 1024,
      randomUUID: () => 'request-id',
      pendingLinkRefResolutions: pending,
      sessionId: 'session-id',
      send: (message: Record<string, unknown>) => {
        sent.push(message);
        queueMicrotask(() => pending.get('request-id')!.resolve({ text: 'resolved', refCount: 1 }));
      },
    });

    await expect(resolveThroughHost({
      identity: { turnId: 'turn-id', dispatchAttempt: 3, linkRefMode: 'enabled' },
      payload: { text: 'draft' },
      responseKind: 'final',
    })).resolves.toEqual({ text: 'resolved', refCount: 1 });
    expect(sent).toEqual([expect.objectContaining({
      type: 'link_ref_resolve',
      requestId: 'request-id',
      sessionId: 'session-id',
      turnId: 'turn-id',
      dispatchAttempt: 3,
      responseKind: 'final',
      payload: { text: 'draft' },
    })]);
  });
});

describe('Hook review input hold', () => {
  // 源码结构护栏(K2)：Codex Hook 审核菜单接管 Enter/方向键时，自动投递的远程输入会误选
  // 「Trust all」（越过 hook 信任审批）或被菜单吞掉。菜单识别（shouldHoldInputForHookReview）
  // 在 test/stuck-detector.test.ts 有行为测试，但「写入前必须先查 hold」的闸口在 worker.ts
  // 闭包里（普通队列 flush 与绕过队列直写的 raw_input 两条路径），没有行为 seam。来历：#976。
  it('re-checks the hold right before both literal-write paths and parks input while it is set', () => {
    const worker = readFileSync(new URL('../src/worker.ts', import.meta.url), 'utf8');
    const flushStart = worker.indexOf('async function flushPending(): Promise<void>');
    expect(flushStart).toBeGreaterThanOrEqual(0);
    const flush = worker.slice(flushStart, worker.indexOf('\n}\n', flushStart));
    expect(flush).toMatch(/if \(hookReviewHoldsQueuedWrite\(\)\) return;/);

    const rawStart = worker.indexOf("case 'raw_input': {");
    expect(rawStart).toBeGreaterThanOrEqual(0);
    const raw = worker.slice(rawStart, worker.indexOf("case 'rename_session':", rawStart));
    const rawGate = raw.slice(0, raw.indexOf('deliverRawInput('));
    expect(rawGate).toMatch(/refreshHookReviewInputHold\([\s\S]*\bhookReviewInputHold\b[\s\S]*\.enqueueRaw\(/);
  });

  it('wires disableCliBypass and sharedServer.transport directly into resolvePtyInputPolicy', () => {
    for (const disableCliBypass of [true, false]) {
      const policyArgs: unknown[][] = [];
      const cliAdapter = { id: 'codex' };
      const runtimePtyInputPolicy = loadWorkerFunction<() => unknown>('runtimePtyInputPolicy', {
        cliAdapter,
        lastInitConfig: { cliId: 'codex', disableCliBypass },
        backendScreenEvidenceIsAuthoritativeForMutation: () => true,
        codexAppRuntimeTypeAheadReady: () => false,
        traexAutoModelInputHold: () => false,
        resolvePtyInputPolicy: (...args: unknown[]) => { policyArgs.push(args); return 'policy'; },
      });
      expect(runtimePtyInputPolicy()).toBe('policy');
      expect(policyArgs[0]?.[0]).toBe(cliAdapter);
      expect(policyArgs[0]?.[3]).toEqual({ disableCliBypass, sharedServerTransport: undefined });
    }
  });

  it.each([true, false])('serializes PTY writes only while Auto holds a capacity transition (%s)', hold => {
    const runtimePtyInputPolicy = loadWorkerFunction<() => unknown>('runtimePtyInputPolicy', {
      cliAdapter: { id: 'traex' },
      lastInitConfig: { cliId: 'traex' },
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      codexAppRuntimeTypeAheadReady: () => false,
      traexAutoModelInputHold: () => hold,
      resolvePtyInputPolicy: () => ({ supportsTypeAhead: true, allowBackToBackWrites: true, preferPromptReady: true }),
    });
    expect(runtimePtyInputPolicy()).toEqual({
      supportsTypeAhead: !hold, allowBackToBackWrites: !hold, preferPromptReady: true,
    });
  });

  it.each([
    { label: 'shared agy-connect', sharedServer: { transport: 'agy-connect' as const, serverFile: '~/.gemini/antigravity-cli/daemon/cli-server.json', home: '/tmp/agy' }, expectedTypeAhead: false, expectedBackToBack: false },
    { label: 'standalone', sharedServer: undefined, expectedTypeAhead: true, expectedBackToBack: true },
  ])('forces strict serial PTY delivery for Antigravity $label without affecting standalone', ({ sharedServer, expectedTypeAhead, expectedBackToBack }) => {
    const runtimePtyInputPolicy = loadWorkerFunction<() => { supportsTypeAhead: boolean; allowBackToBackWrites: boolean }>('runtimePtyInputPolicy', {
      cliAdapter: createCliAdapterSync('antigravity', '/bin/agy'),
      lastInitConfig: { cliId: 'antigravity', disableCliBypass: false, ...(sharedServer ? { sharedServer } : {}) },
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      codexAppRuntimeTypeAheadReady: () => false,
      traexAutoModelInputHold: () => false,
      resolvePtyInputPolicy,
    });
    expect(runtimePtyInputPolicy()).toEqual({
      supportsTypeAhead: expectedTypeAhead,
      allowBackToBackWrites: expectedBackToBack,
    });
  });

  it('queues incoming messages while Antigravity shared Server is busy instead of type-ahead flushing, while standalone still flushes', () => {
    const runSendToPtyWhileBusy = (sharedServer?: { transport: 'agy-connect'; serverFile: string; home: string }) => {
      const pendingMessages: Array<{ content: string; turnId?: string }> = [];
      const flushPending = vi.fn();
      const cliAdapter = createCliAdapterSync('antigravity', '/bin/agy');
      const scope: Record<string, unknown> = {
        fatalWorkerErrorPending: false,
        rememberTurnLinkRefMode: () => {},
        inputForcesSerialTurn: () => false,
        parseScheduledTurnId: () => undefined,
        cancelledQueuedTurnIds: new Set<string>(),
        initPromptMaterialized: true,
        traexAutoModelController: null,
        commandLineWritesPending: 0,
        backend: {},
        cliAdapter,
        lastInitConfig: { cliId: 'antigravity', disableCliBypass: false, ...(sharedServer ? { sharedServer } : {}) },
        backendScreenEvidenceIsAuthoritativeForMutation: () => true,
        codexAppRuntimeTypeAheadReady: () => false,
        traexAutoModelInputHold: () => false,
        isTypeAheadBlockedByBypass,
        resolvePtyInputPolicy,
        pendingInputAllowsTypeAhead,
        visibleTurnInputAllowsTypeAhead,
        shouldWriteNow,
        durableTurnInFlight: false,
        directRpcTurnBlocksTypeAhead: () => false,
        programStatusBlockedHoldsTypeAhead: () => false,
        activeTurnBlocks: () => false,
        visibleTurnClosed: () => false,
        lastSpawnPersistentReattach: false,
        traexAutoModelRuntimeEligible: () => false,
        isPromptReady: false,
        isFlushing: false,
        awaitingFirstPrompt: false,
        idleDetector: { isStartupComplete: () => true },
        codexRunnerFreshness: 'fresh',
        shouldHoldCodexRunnerInput: () => false,
        piSubmitReadyGate: { shouldHold: () => false },
        pendingMessages,
        freshnessInputQueue: { enqueueNormal: (item: { content: string; turnId?: string }) => pendingMessages.push(item) },
        coalescePendingScheduledInputs: () => {},
        preemptActiveTurnForNewMessage: () => false,
        tuiPromptBlocking: false,
        effectiveBackendType: 'tmux',
        pendingCodexUpgradeSteer: () => false,
        recoverSessionRenameAfterPersistentReattach: () => false,
        sessionRenameInFlight: () => false,
        activeTurnAuthority: { snapshot: () => undefined },
        flushPending,
        cliName: () => 'Antigravity',
        scheduleBusyPatternIdleProbe: () => {},
        traexQuestionDraftWaiting: false,
        hookReviewInputHold: null,
        log: () => {},
        send: () => {},
      };
      scope.runtimePtyInputPolicy = loadWorkerFunction('runtimePtyInputPolicy', scope);
      const sendToPty = loadWorkerFunction<(content: string, turnId?: string, opts?: Record<string, unknown>) => boolean>('sendToPty', scope);
      const accepted = sendToPty('queued turn 2', 'om_turn_2', {});
      return { accepted, pendingMessages, flushCalls: flushPending.mock.calls.length };
    };

    const sharedResult = runSendToPtyWhileBusy({
      transport: 'agy-connect',
      serverFile: '~/.gemini/antigravity-cli/daemon/cli-server.json',
      home: '/tmp/agy',
    });
    expect(sharedResult.accepted).toBe(true);
    expect(sharedResult.pendingMessages).toHaveLength(1);
    expect(sharedResult.flushCalls).toBe(0);

    const standaloneResult = runSendToPtyWhileBusy(undefined);
    expect(standaloneResult.accepted).toBe(true);
    expect(standaloneResult.pendingMessages).toHaveLength(1);
    expect(standaloneResult.flushCalls).toBe(1);
  });

  it('drives real IdleDetector external working/idle before the first BotMux write on Antigravity shared Server while preserving boot filtering', () => {
    const adapter = createCliAdapterSync('antigravity', '/bin/agy');
    const sharedDetector = new IdleDetector(adapter, undefined, {
      programStatusExternalTurnsAfterFirstReady: true,
    });
    const busyEvents: number[] = [];
    const idleEvents: string[] = [];
    sharedDetector.onBusy(() => busyEvents.push(Date.now()));
    sharedDetector.onIdle(source => idleEvents.push(source));

    // 1) Startup phase (before first valid ready): boot-time working/idle MUST still be ignored.
    sharedDetector.observeProgramStatus({ state: 'working' });
    expect(sharedDetector.programStatusHeldWorking()).toBe(false);
    expect(busyEvents).toHaveLength(0);
    sharedDetector.observeProgramStatus({ state: 'idle' });
    expect(idleEvents).toEqual([]);

    // 2) Screen confirms first valid ready — still NO BotMux write yet (`inputCycleStarted === false`).
    sharedDetector.adoptPromptReady();
    expect(sharedDetector.isIdleNow()).toBe(true);

    // Child subtask working before first write does not engage root cycle.
    sharedDetector.observeProgramStatus({ state: 'working', id: 'child-1' });
    expect(sharedDetector.programStatusHeldWorking()).toBe(false);

    // 3) External WebUI turn starts and reports top-level `working` -> engages authority and fires onBusy.
    sharedDetector.observeProgramStatus({ state: 'working' });
    expect(sharedDetector.programStatusActive()).toBe(true);
    expect(sharedDetector.programStatusHeldWorking()).toBe(true);
    expect(sharedDetector.programStatusHeldBusy()).toBe(true);
    expect(busyEvents).toHaveLength(1);

    // 4) External WebUI turn finishes -> reports top-level `idle` -> fires onIdle('program-status').
    sharedDetector.observeProgramStatus({ state: 'idle' });
    expect(sharedDetector.programStatusHeldWorking()).toBe(false);
    expect(idleEvents).toEqual(['program-status']);

    // Standalone Antigravity without shared-server opt-in keeps ignoring pre-write working.
    const standaloneDetector = new IdleDetector(adapter);
    standaloneDetector.adoptPromptReady();
    standaloneDetector.observeProgramStatus({ state: 'working' });
    expect(standaloneDetector.programStatusHeldWorking()).toBe(false);
  });

  it('retains a scheduled Antigravity shared-server write when external working arrives during async admission and flushes once after idle', async () => {
    const sharedServer = {
      transport: 'agy-connect' as const,
      serverFile: '~/.gemini/antigravity-cli/daemon/cli-server.json',
      home: '/tmp/agy',
    };
    const agyAdapter = createCliAdapterSync('antigravity', '/bin/agy');

    for (const pauseOnCall of [1, 2] as const) {
      const detector = new IdleDetector(agyAdapter, undefined, {
        programStatusExternalTurnsAfterFirstReady: true,
      });
      detector.adoptPromptReady();

      const h = workerSubmitHarness();
      const scheduledItem = { turnId: `schedule:task-${pauseOnCall}`, content: `scheduled prompt ${pauseOnCall}` };
      h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, scheduledItem);
      const writeInput = vi.fn(async (_pty: unknown, _content: string, ctx?: { beforeSubmit?: () => boolean }) => {
        if (ctx?.beforeSubmit?.() === false) {
          return { submitted: false, submissionDisposition: 'untouched' as const };
        }
        return { submitted: true };
      });
      let admissionCalls = 0;
      let resolvePausedAdmission: ((decision: 'allow' | 'retain' | 'reject') => void) | undefined;

      Object.assign(h.scope, {
        lastInitConfig: { cliId: 'antigravity', disableCliBypass: false, sharedServer },
        cliAdapter: { ...agyAdapter, writeInput },
        idleDetector: detector,
        isPromptReady: true,
        promptReadinessRevision: 0,
        effectiveBackendType: 'tmux',
        isRemoteBackendType: () => false,
        resolveAntigravityProofTranscriptPath: () => undefined,
        resolveAntigravityTranscriptPath: () => undefined,
        armAntigravityCotForTurn: vi.fn(),
        recordStructuredInput: vi.fn(),
        acknowledgeTurnInputCommitted: vi.fn(),
        structuredTurnsWithSubmitNotice: new Set<string>(),
        parseScheduledTurnId: (id: string) => (id.startsWith('schedule:') ? { taskId: id.slice('schedule:'.length) } : undefined),
        automaticScheduledInputTask: () => undefined,
        scheduledAdmissionWasStopped: () => false,
        scheduledAdmissionWasLiteralInvalidated: () => false,
        cancelScheduledAdmissionRetry: vi.fn(),
        scheduleScheduledAdmissionRetry: vi.fn(),
        discardUnwrittenScheduledInput: vi.fn(),
        settleScheduledCliInputHold: (_item: unknown, decision: 'reject' | 'retain', onHold: (d: 'reject' | 'retain') => void) => {
          onHold(decision);
        },
        scheduledCliInputWriteHold: (item: unknown, isCurrent: () => boolean) => {
          if (!isCurrent()) return 'retain';
          return h.scope.cliSubmissionInFlight?.item !== item ? 'retain' : undefined;
        },
        requestScheduledWriteAdmission: vi.fn(async () => {
          admissionCalls++;
          // Pause either call 1 (pre-dequeue admission) or call 2 (write-edge
          // admission inside runScheduledCliInputWrite after beginCliWriteCycle
          // cleared isPromptReady) so an external `working` arrives mid-await.
          if (admissionCalls === pauseOnCall) {
            return new Promise<'allow' | 'retain' | 'reject'>(resolve => {
              resolvePausedAdmission = resolve;
            });
          }
          return 'allow';
        }),
        restoreSessionRenameReadiness: vi.fn(() => {
          if (detector.programStatusHeldBusy() || h.scope.antigravitySharedServerBusy()) return;
          h.scope.isPromptReady = true;
        }),
        beginCliWriteCycle: vi.fn(() => { h.scope.isPromptReady = false; }),
        resolvePtyInputPolicy,
        traexAutoModelInputHold: () => false,
        codexAppRuntimeTypeAheadReady: () => false,
        hasAntigravityPendingTasks: () => false,
        antigravityFooterSubagents: 0,
        structuredBridgeDriverState: {},
      });
      h.scope.antigravitySharedServerBusy = loadWorkerFunction('antigravitySharedServerBusy', h.scope);
      h.scope.runtimePtyInputPolicy = loadWorkerFunction('runtimePtyInputPolicy', h.scope);
      h.scope.runScheduledCliInputWrite = loadWorkerFunction('runScheduledCliInputWrite', h.scope);
      h.scope.flushPending = loadWorkerFunction('flushPending', h.scope);

      // 1) Start flush while ready -> enters async admission after beginCliWriteCycle().
      const firstFlush = h.scope.flushPending();
      await vi.waitFor(() => { expect(resolvePausedAdmission).toBeDefined(); });
      expect(h.scope.isPromptReady).toBe(false);

      // 2) External WebUI turn starts while admission is pending -> IdleDetector enters working!
      detector.observeProgramStatus({ state: 'working' });
      expect(detector.programStatusHeldWorking()).toBe(true);
      expect(h.scope.antigravitySharedServerBusy()).toBe(true);

      // 3) Daemon resolves admission with 'allow', but shared-server busy check vetoes before prepare/write!
      resolvePausedAdmission!('allow');
      await firstFlush;
      expect(writeInput).not.toHaveBeenCalled();
      expect(h.scope.pendingMessages).toEqual([scheduledItem]);
      expect(h.scope.isPromptReady).toBe(false);

      // 4) External WebUI turn finishes -> IdleDetector emits program-status idle ->
      //    auto-redrives flushPending and writes ONCE!
      let idleRedrive: Promise<void> | undefined;
      detector.onIdle(source => {
        if (source === 'program-status') {
          h.scope.isPromptReady = true;
          idleRedrive = h.scope.flushPending();
        }
      });
      detector.observeProgramStatus({ state: 'idle' });
      expect(h.scope.antigravitySharedServerBusy()).toBe(false);
      expect(idleRedrive).toBeDefined();
      await idleRedrive;
      expect(writeInput).toHaveBeenCalledTimes(1);
      expect(h.scope.pendingMessages).toEqual([]);
    }
  });

  it('retains a real Antigravity adapter write when external working arrives during proactive-feedback await before submit and flushes once after idle', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'botmux-agy-presubmit-'));
    tempDirs.push(stateDir);
    const historyPath = join(stateDir, 'history.jsonl');
    writeFileSync(historyPath, '', 'utf8');

    const conversationId = '11111111-2222-4333-8444-555555555555';
    const sharedServer = {
      transport: 'agy-connect' as const,
      serverFile: join(stateDir, 'cli-server.json'),
      home: stateDir,
    };
    const agyAdapter = createCliAdapterSync('antigravity', '/bin/agy');
    expect(agyAdapter.writeInputDefersPreparation).toBe(true);
    agyAdapter.buildArgs({
      sessionId: 'test-session',
      resume: true,
      resumeSessionId: conversationId,
      cliVersion: '1.6.0',
      antigravitySharedServer: true,
      antigravityStateDir: stateDir,
    });
    agyAdapter.applySpawnOutcome?.({ reattach: false, cliVersion: '1.6.0' });

    const surveyBanner = [
      '────────────────────────────────────────────────────────────',
      "How's the CLI experience so far? Help us improve:",
      '  [1] Bad   [2] Fine   [3] Good   [0] Dismiss',
      '────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────',
      '? for shortcuts',
    ].join('\n');
    const idleScreen = '>\n? for shortcuts\n';
    let currentScreen = surveyBanner;

    const detector = new IdleDetector(agyAdapter, undefined, {
      programStatusExternalTurnsAfterFirstReady: true,
    });
    detector.adoptPromptReady();

    const pastedPayloads: string[] = [];
    const specialKeys: string[] = [];
    const ptyBackend = {
      captureCurrentScreen: () => currentScreen,
      sendSpecialKeys: (key: string) => {
        specialKeys.push(key);
        if (key === 'Escape') {
          currentScreen = idleScreen;
          // Simulate an external WebUI turn starting while writeInput awaits
          // its post-Escape 50ms delay before submitting the paste frame.
          detector.observeProgramStatus({ state: 'working' });
        }
        return true;
      },
      submitBracketedPaste: (text: string) => {
        pastedPayloads.push(text);
        appendFileSync(historyPath, `${JSON.stringify({
          display: text,
          timestamp: Date.now(),
          workspace: stateDir,
          conversationId,
        })}\n`);
        return true;
      },
      write: vi.fn(),
    };

    const h = workerSubmitHarness();
    const queuedItem = { turnId: 'turn-feedback-race', dispatchAttempt: 1, content: 'feedback-race prompt' };
    h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, queuedItem);
    const submitFailureNotify = vi.fn();
    Object.assign(h.scope, {
      backend: ptyBackend,
      lastInitConfig: {
        cliId: 'antigravity',
        cliSessionId: conversationId,
        disableCliBypass: false,
        sharedServer,
      },
      cliAdapter: agyAdapter,
      idleDetector: detector,
      isPromptReady: true,
      promptReadinessRevision: 0,
      effectiveBackendType: 'tmux',
      isRemoteBackendType: () => false,
      resolveAntigravityProofTranscriptPath: () => undefined,
      resolveAntigravityTranscriptPath: () => undefined,
      armAntigravityCotForTurn: vi.fn(),
      recordStructuredInput: vi.fn(),
      acknowledgeTurnInputCommitted: vi.fn(),
      shouldPreserveAntigravitySubmittedTurn: () => false,
      applyAuthoritativeAntigravitySessionId: vi.fn(),
      structuredTurnsWithSubmitNotice: new Set<string>(),
      scheduleBusyPatternIdleProbe: vi.fn(),
      scheduleSubmitFailureNotify: submitFailureNotify,
      beginCliWriteCycle: vi.fn(() => { h.scope.isPromptReady = false; }),
      resolvePtyInputPolicy,
      traexAutoModelInputHold: () => false,
      codexAppRuntimeTypeAheadReady: () => false,
      hasAntigravityPendingTasks: () => false,
      antigravityFooterSubagents: 0,
      structuredBridgeDriverState: {},
    });
    h.scope.antigravitySharedServerBusy = loadWorkerFunction('antigravitySharedServerBusy', h.scope);
    h.scope.runtimePtyInputPolicy = loadWorkerFunction('runtimePtyInputPolicy', h.scope);
    h.scope.flushPending = loadWorkerFunction('flushPending', h.scope);

    // Wire real IdleDetector onIdle -> restores readiness and re-drives flushPending automatically.
    let idleRedrivePromise: Promise<void> | undefined;
    detector.onIdle(source => {
      if (source === 'program-status') {
        h.scope.isPromptReady = true;
        idleRedrivePromise = h.scope.flushPending();
      }
    });

    // 1) Initial flush hits real Antigravity writeInput -> dismisses survey with Escape
    //    -> external working arrives during await delay(50) -> beforeSubmit vetoes!
    await h.scope.flushPending();
    expect(specialKeys).toEqual(['Escape']);
    expect(pastedPayloads).toEqual([]);
    expect(ptyBackend.write).not.toHaveBeenCalled();
    expect(h.scope.noteCliInputWritten).not.toHaveBeenCalled();
    expect(h.scope.markActiveTurnStarted).not.toHaveBeenCalled();
    expect(h.scope.emitTurnTerminal).not.toHaveBeenCalled();
    expect(submitFailureNotify).not.toHaveBeenCalled();
    expect(h.scope.pendingMessages).toEqual([queuedItem]);
    expect(h.scope.isPromptReady).toBe(false);

    // 2) External WebUI turn finishes -> IdleDetector emits program-status idle ->
    //    auto-redrives flushPending and submits the exact payload ONCE.
    detector.observeProgramStatus({ state: 'idle' });
    expect(idleRedrivePromise).toBeDefined();
    await idleRedrivePromise;
    expect(pastedPayloads).toEqual(['feedback-race prompt']);
    expect(h.scope.noteCliInputWritten).toHaveBeenCalledTimes(1);
    expect(h.scope.pendingMessages).toEqual([]);
    expect(submitFailureNotify).not.toHaveBeenCalled();
  });

  it('refuses unverified legacy fallback on shared-server reattach, preserves queue and respawns thin client (and fails closed without loop on unverified fresh spawn)', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'botmux-agy-reattach-paste-'));
    tempDirs.push(stateDir);
    const conversationId = '22222222-3333-4444-8555-666666666666';
    const sharedServer = {
      transport: 'agy-connect' as const,
      serverFile: join(stateDir, 'cli-server.json'),
      home: stateDir,
    };

    // Case 1: reattach with missing persisted reattachCliVersion and a live PID
    // whose executable does not match `/bin/agy` -> live-binary proof returns false.
    {
      const agyAdapter = createCliAdapterSync('antigravity', '/bin/agy');
      agyAdapter.buildArgs({
        sessionId: 'test-session',
        resume: true,
        resumeSessionId: conversationId,
        reattach: true,
        cliVersion: '1.6.0',
        antigravitySharedServer: true,
        antigravityStateDir: stateDir,
      });
      agyAdapter.applySpawnOutcome?.({
        reattach: true,
        cliVersion: '1.6.0',
        reattachCliVersion: undefined,
      });

      const ptyBackend = {
        cliPid: process.pid,
        captureCurrentScreen: () => '>\n? for shortcuts\n',
        sendSpecialKeys: vi.fn(() => true),
        sendText: vi.fn(() => true),
        sendLines: vi.fn(() => true),
        submitBracketedPaste: vi.fn(() => true),
        write: vi.fn(),
      };

      const h = workerSubmitHarness();
      const queuedItem = { turnId: 'turn-reattach-unverified', dispatchAttempt: 1, content: 'line1\nline2' };
      h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, queuedItem);
      const restartCliProcess = vi.fn(async () => {});
      const submitFailureNotify = vi.fn();
      Object.assign(h.scope, {
        backend: ptyBackend,
        lastInitConfig: {
          cliId: 'antigravity',
          cliSessionId: conversationId,
          disableCliBypass: false,
          sharedServer,
        },
        cliAdapter: agyAdapter,
        isPromptReady: true,
        lastSpawnPersistentReattach: true,
        effectiveBackendType: 'tmux',
        isRemoteBackendType: () => false,
        restartCliProcess,
        scheduleSubmitFailureNotify: submitFailureNotify,
        resolveAntigravityProofTranscriptPath: () => undefined,
        resolveAntigravityTranscriptPath: () => undefined,
        armAntigravityCotForTurn: vi.fn(),
        recordStructuredInput: vi.fn(),
        acknowledgeTurnInputCommitted: vi.fn(),
        structuredTurnsWithSubmitNotice: new Set<string>(),
        scheduleBusyPatternIdleProbe: vi.fn(),
        beginCliWriteCycle: vi.fn(() => { h.scope.isPromptReady = false; }),
        resolvePtyInputPolicy,
        traexAutoModelInputHold: () => false,
        codexAppRuntimeTypeAheadReady: () => false,
        hasAntigravityPendingTasks: () => false,
        antigravityFooterSubagents: 0,
        structuredBridgeDriverState: {},
      });
      h.scope.antigravitySharedServerBusy = loadWorkerFunction('antigravitySharedServerBusy', h.scope);
      h.scope.runtimePtyInputPolicy = loadWorkerFunction('runtimePtyInputPolicy', h.scope);
      h.scope.flushPending = loadWorkerFunction('flushPending', h.scope);

      await h.scope.flushPending();
      expect(ptyBackend.submitBracketedPaste).not.toHaveBeenCalled();
      expect(ptyBackend.sendLines).not.toHaveBeenCalled();
      expect(ptyBackend.sendText).not.toHaveBeenCalled();
      expect(ptyBackend.sendSpecialKeys).not.toHaveBeenCalled();
      expect(ptyBackend.write).not.toHaveBeenCalled();
      expect(h.scope.noteCliInputWritten).not.toHaveBeenCalled();
      expect(h.scope.markActiveTurnStarted).not.toHaveBeenCalled();
      expect(submitFailureNotify).not.toHaveBeenCalled();
      expect(h.scope.pendingMessages).toEqual([queuedItem]);
      expect(restartCliProcess).toHaveBeenCalledTimes(1);
      expect(restartCliProcess).toHaveBeenCalledWith(
        expect.stringContaining('bracketed paste'),
        expect.objectContaining({
          immediate: true,
          preservePending: true,
          restartSharedClient: true,
        }),
      );
    }

    // Case 2: fresh spawn with unverified cliVersion (undefined) must NOT loop
    // restartCliProcess; it refuses without PTY writes, removes the queue head,
    // and surfaces an explicit failure notification.
    {
      const agyAdapter = createCliAdapterSync('antigravity', '/bin/agy');
      agyAdapter.buildArgs({
        sessionId: 'test-session',
        resume: true,
        resumeSessionId: conversationId,
        reattach: false,
        cliVersion: undefined,
        antigravitySharedServer: true,
        antigravityStateDir: stateDir,
      });
      agyAdapter.applySpawnOutcome?.({
        reattach: false,
        cliVersion: undefined,
        reattachCliVersion: undefined,
      });

      const ptyBackend = {
        captureCurrentScreen: () => '>\n? for shortcuts\n',
        sendSpecialKeys: vi.fn(() => true),
        sendText: vi.fn(() => true),
        sendLines: vi.fn(() => true),
        submitBracketedPaste: vi.fn(() => true),
        write: vi.fn(),
      };

      const h = workerSubmitHarness();
      const queuedItem = { turnId: 'turn-fresh-unverified', dispatchAttempt: 1, content: 'line1\nline2' };
      h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, queuedItem);
      const restartCliProcess = vi.fn(async () => {});
      const submitFailureNotify = vi.fn();
      Object.assign(h.scope, {
        backend: ptyBackend,
        lastInitConfig: {
          cliId: 'antigravity',
          cliSessionId: conversationId,
          disableCliBypass: false,
          sharedServer,
        },
        cliAdapter: agyAdapter,
        isPromptReady: true,
        lastSpawnPersistentReattach: false,
        effectiveBackendType: 'tmux',
        isRemoteBackendType: () => false,
        restartCliProcess,
        scheduleSubmitFailureNotify: submitFailureNotify,
        resolveAntigravityProofTranscriptPath: () => undefined,
        resolveAntigravityTranscriptPath: () => undefined,
        armAntigravityCotForTurn: vi.fn(),
        recordStructuredInput: vi.fn(),
        acknowledgeTurnInputCommitted: vi.fn(),
        structuredTurnsWithSubmitNotice: new Set<string>(),
        scheduleBusyPatternIdleProbe: vi.fn(),
        beginCliWriteCycle: vi.fn(() => { h.scope.isPromptReady = false; }),
        resolvePtyInputPolicy,
        traexAutoModelInputHold: () => false,
        codexAppRuntimeTypeAheadReady: () => false,
        hasAntigravityPendingTasks: () => false,
        antigravityFooterSubagents: 0,
        structuredBridgeDriverState: {},
      });
      h.scope.antigravitySharedServerBusy = loadWorkerFunction('antigravitySharedServerBusy', h.scope);
      h.scope.runtimePtyInputPolicy = loadWorkerFunction('runtimePtyInputPolicy', h.scope);
      h.scope.flushPending = loadWorkerFunction('flushPending', h.scope);

      await h.scope.flushPending();
      expect(ptyBackend.submitBracketedPaste).not.toHaveBeenCalled();
      expect(ptyBackend.sendLines).not.toHaveBeenCalled();
      expect(ptyBackend.sendText).not.toHaveBeenCalled();
      expect(ptyBackend.sendSpecialKeys).not.toHaveBeenCalled();
      expect(ptyBackend.write).not.toHaveBeenCalled();
      expect(h.scope.noteCliInputWritten).not.toHaveBeenCalled();
      expect(restartCliProcess).not.toHaveBeenCalled();
      expect(h.scope.pendingMessages).toEqual([]);
      expect(submitFailureNotify).toHaveBeenCalledTimes(1);
      expect(submitFailureNotify.mock.calls[0]?.[4]).toBe('antigravity_shared_server_paste_unverified');
    }
  });

  it('does not resurrect, restart, or double-settle a queued item cancelled while shared-server reattach awaits live-binary proof', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'botmux-agy-reattach-cancel-'));
    tempDirs.push(stateDir);
    const conversationId = '33333333-4444-4555-8666-777777777777';
    const sharedServer = {
      transport: 'agy-connect' as const,
      serverFile: join(stateDir, 'cli-server.json'),
      home: stateDir,
    };

    const agyAdapter = createCliAdapterSync('antigravity', '/bin/agy');
    agyAdapter.buildArgs({
      sessionId: 'test-session',
      resume: true,
      resumeSessionId: conversationId,
      reattach: true,
      cliVersion: '1.6.0',
      antigravitySharedServer: true,
      antigravityStateDir: stateDir,
    });
    agyAdapter.applySpawnOutcome?.({
      reattach: true,
      cliVersion: '1.6.0',
      reattachCliVersion: undefined,
    });

    const h = workerSubmitHarness();
    const cancelledItem = { turnId: 'turn-cancelled-mid-proof', dispatchAttempt: 1, content: 'line1\nline2' };
    h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, cancelledItem);
    let cancelledDuringProof = false;
    const ptyBackend = {
      get cliPid() {
        // Triggered right before `await antigravityLiveBinaryIsOnDiskReady(...)`:
        // cancel/remove the queue-owned item while the async proof is suspended.
        if (!cancelledDuringProof) {
          cancelledDuringProof = true;
          queueMicrotask(() => {
            const idx = h.scope.pendingMessages.indexOf(cancelledItem);
            if (idx >= 0) h.scope.pendingMessages.splice(idx, 1);
          });
        }
        return process.pid;
      },
      captureCurrentScreen: () => '>\n? for shortcuts\n',
      sendSpecialKeys: vi.fn(() => true),
      sendText: vi.fn(() => true),
      sendLines: vi.fn(() => true),
      submitBracketedPaste: vi.fn(() => true),
      write: vi.fn(),
    };

    const restartCliProcess = vi.fn(async () => {});
    const submitFailureNotify = vi.fn();
    Object.assign(h.scope, {
      backend: ptyBackend,
      lastInitConfig: {
        cliId: 'antigravity',
        cliSessionId: conversationId,
        disableCliBypass: false,
        sharedServer,
      },
      cliAdapter: agyAdapter,
      isPromptReady: true,
      lastSpawnPersistentReattach: true,
      effectiveBackendType: 'tmux',
      isRemoteBackendType: () => false,
      restartCliProcess,
      scheduleSubmitFailureNotify: submitFailureNotify,
      resolveAntigravityProofTranscriptPath: () => undefined,
      resolveAntigravityTranscriptPath: () => undefined,
      armAntigravityCotForTurn: vi.fn(),
      recordStructuredInput: vi.fn(),
      acknowledgeTurnInputCommitted: vi.fn(),
      structuredTurnsWithSubmitNotice: new Set<string>(),
      scheduleBusyPatternIdleProbe: vi.fn(),
      beginCliWriteCycle: vi.fn(() => { h.scope.isPromptReady = false; }),
      resolvePtyInputPolicy,
      traexAutoModelInputHold: () => false,
      codexAppRuntimeTypeAheadReady: () => false,
      hasAntigravityPendingTasks: () => false,
      antigravityFooterSubagents: 0,
      structuredBridgeDriverState: {},
    });
    h.scope.antigravitySharedServerBusy = loadWorkerFunction('antigravitySharedServerBusy', h.scope);
    h.scope.runtimePtyInputPolicy = loadWorkerFunction('runtimePtyInputPolicy', h.scope);
    h.scope.flushPending = loadWorkerFunction('flushPending', h.scope);

    await h.scope.flushPending();
    expect(cancelledDuringProof).toBe(true);
    expect(h.scope.pendingMessages).toEqual([]);
    expect(ptyBackend.submitBracketedPaste).not.toHaveBeenCalled();
    expect(ptyBackend.sendLines).not.toHaveBeenCalled();
    expect(ptyBackend.sendText).not.toHaveBeenCalled();
    expect(ptyBackend.sendSpecialKeys).not.toHaveBeenCalled();
    expect(ptyBackend.write).not.toHaveBeenCalled();
    expect(h.scope.noteCliInputWritten).not.toHaveBeenCalled();
    expect(h.scope.markActiveTurnStarted).not.toHaveBeenCalled();
    expect(restartCliProcess).not.toHaveBeenCalled();
    expect(submitFailureNotify).not.toHaveBeenCalled();
    expect(h.scope.emitTurnTerminal).not.toHaveBeenCalled();
    expect(h.scope.isPromptReady).toBe(true);
  });
});

describe('workflow worker on a cleared Claude goal', () => {
  const cleared = {
    type: 'system', subtype: 'informational',
    content: 'Goal cleared after an unrecoverable error (model unavailable): "Read $BOTMUX_GOAL_PATH…".',
  } as TranscriptEvent;

  function goalHarness(opts: { workflow: boolean; finalOutputSent?: boolean }) {
    const messages: WorkerToDaemon[] = [];
    const scope = {
      isWorkflowWorker: () => opts.workflow,
      workflowFinalOutputSent: opts.finalOutputSent === true,
      workflowGoalAbortWatch: new ClaudeGoalAbortWatch(),
      log: () => {},
      send: (event: WorkerToDaemon) => messages.push(event),
    };
    const ingest = loadWorkerFunction<(events: readonly TranscriptEvent[]) => void>('maybeFailWorkflowOnGoalAbort', scope);
    return { messages, ingest };
  }

  it('reports a worker error once so the node fails now', () => {
    const { messages, ingest } = goalHarness({ workflow: true });
    ingest([cleared]);
    ingest([cleared]);
    expect(messages).toEqual([{ type: 'error', message: (cleared as any).content, goalAborted: true }]);
  });

  it('leaves ordinary chat sessions alone', () => {
    const { messages, ingest } = goalHarness({ workflow: false });
    ingest([cleared]);
    expect(messages).toEqual([]);
  });

  it('does not fail a node whose final output was already delivered', () => {
    const { messages, ingest } = goalHarness({ workflow: true, finalOutputSent: true });
    ingest([cleared]);
    expect(messages).toEqual([]);
  });
});

describe('worker explicit reply evidence forwarding', () => {
  it('preserves dispatch attempt, destination and delivery evidence on the daemon IPC wire', () => {
    const sent: unknown[] = [];
    const notify = loadWorkerFunction<(turnId: string, markers: readonly BridgeSendMarker[], resultDispatchAttempt?: number) => void>(
      'notifyExplicitRepliesObserved', { send: (message: unknown) => { sent.push(message); } },
    );
    const marker: BridgeSendMarker = {
      sentAtMs: 100, sessionId: 'sid', turnId: 'om_turn', messageId: 'om_detoured',
      deliveryKind: 'detoured_send', contentLength: 4, responseKind: 'final', dispatchAttempt: 3,
      attachmentsExpected: 1,
      deliveryReceipt: { status: 'partial', messages: [{ messageId: 'om_detoured', kind: 'primary' }] },
      targetChatId: 'oc_other', targetRootMessageId: 'om_other', targetSessionId: 'sid_target',
      replyCardResponseKind: 'final', terminalCarrier: 'standard_reply_card',
    };
    notify('om_turn', [marker, { ...marker, responseKind: 'progress', terminalIndependent: true }], 3);
    expect(sent).toEqual([
      {
        type: 'explicit_reply_observed', turnId: 'om_turn', messageId: 'om_detoured',
        attachmentsExpected: 1,
        deliveryReceipt: { status: 'partial', messages: [{ messageId: 'om_detoured', kind: 'primary' }] },
        dispatchAttempt: 3, deliveryKind: 'detoured_send', targetChatId: 'oc_other',
        targetRootMessageId: 'om_other', targetSessionId: 'sid_target',
        replyCardResponseKind: 'final', responseKind: 'final', terminalCarrier: 'standard_reply_card',
      },
      {
        type: 'explicit_reply_observed', turnId: 'om_turn', messageId: 'om_detoured',
        attachmentsExpected: 1,
        deliveryReceipt: { status: 'partial', messages: [{ messageId: 'om_detoured', kind: 'primary' }] },
        dispatchAttempt: 3, deliveryKind: 'detoured_send', targetChatId: 'oc_other',
        targetRootMessageId: 'om_other', targetSessionId: 'sid_target', terminalIndependent: true,
        replyCardResponseKind: 'final', responseKind: 'progress', terminalCarrier: 'standard_reply_card',
      },
    ]);
  });

  it.each([undefined, 1])('projects a borrowed folded final onto the complete successor identity (attempt=%s)', attempt => {
    const sent: any[] = [];
    const notify = loadWorkerFunction<(turnId: string, markers: readonly BridgeSendMarker[], resultDispatchAttempt?: number) => void>(
      'notifyExplicitRepliesObserved', { send: (message: unknown) => { sent.push(message); } },
    );
    const predecessor: BridgeSendMarker = {
      sentAtMs: 100, sessionId: 'sid', turnId: 'om_predecessor', messageId: 'om_predecessor_answer',
      deliveryKind: 'current_session_send', responseKind: 'final', dispatchAttempt: 0,
      attachmentsExpected: 0, targetChatId: 'oc_source', targetRootMessageId: 'om_root', targetSessionId: 'sid',
    };
    notify('om_successor', [predecessor], attempt);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'explicit_reply_observed', turnId: 'om_successor' });
    if (attempt === undefined) expect(sent[0]).not.toHaveProperty('dispatchAttempt');
    else expect(sent[0].dispatchAttempt).toBe(attempt);
  });

  it('projects an older attempt onto the current result even when the turnId is unchanged', () => {
    const sent: any[] = [];
    const notify = loadWorkerFunction<(turnId: string, markers: readonly BridgeSendMarker[], resultDispatchAttempt?: number) => void>(
      'notifyExplicitRepliesObserved', { send: (message: unknown) => { sent.push(message); } },
    );
    notify('om_successor', [{
      sentAtMs: 100, sessionId: 'sid', turnId: 'om_successor', messageId: 'om_previous_attempt',
      deliveryKind: 'current_session_send', responseKind: 'final', dispatchAttempt: 0, attachmentsExpected: 0,
    }], 1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'explicit_reply_observed', turnId: 'om_successor', dispatchAttempt: 1 });
  });

  it('forwards task-delivery markers only for the exact turn they belong to', () => {
    const sent: any[] = [];
    const notify = loadWorkerFunction<(turnId: string, markers: readonly BridgeSendMarker[], resultDispatchAttempt?: number) => void>(
      'notifyExplicitRepliesObserved', { send: (message: unknown) => { sent.push(message); } },
    );
    const blocker: BridgeSendMarker = {
      sentAtMs: 1000, sessionId: 'sid', turnId: 'om_turn', messageId: 'om_block',
      deliveryKind: 'current_session_send', responseKind: 'progress', taskDelivery: 'blocked',
      previewText: '缺生产库权限', contentLength: 6,
    };
    const result: BridgeSendMarker = {
      sentAtMs: 2000, sessionId: 'sid', turnId: 'om_turn', messageId: 'om_result',
      deliveryKind: 'current_session_send', responseKind: 'auxiliary', taskDelivery: 'result',
      previewText: '权限已补，迁移跑完', contentLength: 10,
    };
    const borrowed: BridgeSendMarker = {
      sentAtMs: 1500, sessionId: 'sid', turnId: 'om_other_turn', messageId: 'om_other_block',
      deliveryKind: 'current_session_send', responseKind: 'progress', taskDelivery: 'blocked',
      previewText: '别的轮的阻碍', contentLength: 8,
    };
    notify('om_turn', [blocker, result, borrowed]);
    expect(sent).toHaveLength(3);
    expect(sent[0]).toMatchObject({
      type: 'explicit_reply_observed', turnId: 'om_turn', messageId: 'om_block',
      taskDelivery: 'blocked', sentAtMs: 1000, previewText: '缺生产库权限',
    });
    expect(sent[1]).toMatchObject({
      type: 'explicit_reply_observed', turnId: 'om_turn', messageId: 'om_result',
      taskDelivery: 'result', sentAtMs: 2000, previewText: '权限已补，迁移跑完',
    });
    expect(sent[2]).toMatchObject({ type: 'explicit_reply_observed', turnId: 'om_turn', messageId: 'om_other_block' });
    expect(sent[2]).not.toHaveProperty('taskDelivery');
    expect(sent[2]).not.toHaveProperty('sentAtMs');
    expect(sent[2]).not.toHaveProperty('previewText');
  });

  it('does not forward task delivery from an older attempt of the same turn', () => {
    const sent: any[] = [];
    const notify = loadWorkerFunction<(turnId: string, markers: readonly BridgeSendMarker[], resultDispatchAttempt?: number) => void>(
      'notifyExplicitRepliesObserved', { send: (message: unknown) => { sent.push(message); } },
    );
    const marker = (dispatchAttempt: number | undefined, messageId: string): BridgeSendMarker => ({
      sentAtMs: 1000, sessionId: 'sid', turnId: 'om_turn', messageId, dispatchAttempt,
      deliveryKind: 'current_session_send', responseKind: 'progress', taskDelivery: 'blocked',
      previewText: '缺权限', contentLength: 3,
    });
    notify('om_turn', [marker(2, 'om_current'), marker(1, 'om_old'), marker(undefined, 'om_legacy')], 2);
    expect(sent[0]).toMatchObject({ messageId: 'om_current', dispatchAttempt: 2, taskDelivery: 'blocked' });
    expect(sent[1]).toMatchObject({ messageId: 'om_old', dispatchAttempt: 2 });
    expect(sent[1]).not.toHaveProperty('taskDelivery');
    expect(sent[1]).not.toHaveProperty('previewText');
    // Legacy evidence without an attempt remains compatible with the observer.
    expect(sent[2]).toMatchObject({ messageId: 'om_legacy', dispatchAttempt: 2, taskDelivery: 'blocked' });
  });
});

describe('native goal observer runtime scope', () => {
  it('accepts goal acknowledgements as receipts without executor privileges', () => {
    expect(admitSessionCommand('goal_update_ack', undefined)).toEqual({ allowed: true });
  });

  it('publishes the current physical runtime from an old timer context and retries until ACK', async () => {
    const ref = { appId: 'app', sessionId: 'session' };
    const worker = { workerId: 'worker', generation: 1 };
    const eventScope = new WorkerSessionEventScope(ref, worker);
    const a = eventScope.beginRuntime(undefined, 'physicalA');
    eventScope.assign(a.bindingId, { runtimeId: 'runtimeA', epoch: 1 });
    const events: any[] = [];
    let now = 10_000;
    const scope: any = { createHash, workerSessionEventScope: eventScope, nativeGoalGeneration: 2, cliSpawnGeneration: 2,
      nativeGoalPhysicalId: 'physicalB', nativeGoalPendingSignature: undefined, nativeGoalOrigin: undefined,
      nativeGoalSourcePath: 'sourceB', nativeGoalReadAt: 0, nativeGoalSignature: undefined,
      backend: {}, cliRestartInProgress: false, Date: { now: () => now }, structuredBridgeIs: () => true,
      traexSessionIdFromRolloutPath: (path: string) => path, codexGenerationSessionIdFromRolloutPath: (path: string) => path,
      readNativeGoalForRollout: () => ({ goalId: 'g1', objective: 'goal', status: 'complete', createdAt: 100, updatedAt: 103, timeUsedSeconds: 9 }),
      currentBotmuxTurnId: undefined, currentBotmuxDispatchAttempt: undefined, lastInitConfig: { goalStatusCard: true } };
    scope.nativeGoalCardEnabled = loadWorkerFunction('nativeGoalCardEnabled', scope);
    scope.publishNativeGoal = loadWorkerFunction('publishNativeGoal', scope);
    scope.sessionEventMetadata = loadWorkerFunction('sessionEventMetadata', scope);
    scope.send = (message: any) => events.push(scope.sessionEventMetadata(message));
    const observe = loadWorkerFunction('observeNativeGoal', scope);
    let tick!: () => void;
    eventScope.run(a, () => { tick = eventScope.bind(observe); });
    const b = eventScope.beginRuntime(undefined, 'physicalB');
    const runtimeB = { runtimeId: 'runtimeB', epoch: 2 };
    eventScope.assign(b.bindingId, runtimeB);
    now += 3000; tick();
    const gateway = new SessionEventGateway({ read: () => ({ worker, activeRuntime: runtimeB, lifecycle: 'active' }),
      authorizedProducer: () => true, authorizedExecutionObserver: () => false, continuedExecution: () => false } as any, ref);
    expect(gateway.admit('goal_update', events[0].sessionContract, worker).kind).toBe('current');
    expect(events[0].sessionContract.scope.runtime).toEqual(runtimeB);
    now += 3000; tick(); expect(events).toHaveLength(2);
    await loadWorkerMessageHandler('goal_update_ack', scope)({ type: 'goal_update_ack', signature: events.at(-1).signature });
    now += 3000; tick(); expect(events).toHaveLength(2);
  });

  it('does not read a previous physical generation after replacement', () => {
    const read = vi.fn();
    const scope: any = { structuredBridgeIs: () => true, nativeGoalGeneration: 1, cliSpawnGeneration: 2,
      nativeGoalSourcePath: 'old', nativeGoalTimer: undefined, readNativeGoalForRollout: read, lastInitConfig: { goalStatusCard: true } };
    scope.nativeGoalCardEnabled = loadWorkerFunction('nativeGoalCardEnabled', scope);
    loadWorkerFunction('observeNativeGoal', scope)();
    expect(read).not.toHaveBeenCalled();
    expect(scope.nativeGoalSourcePath).toBeUndefined();
  });

  it('does not poll the native goal store when the bot switch was off at worker start', () => {
    const read = vi.fn(() => null);
    const timer = setInterval(() => {}, 60_000);
    const scope: any = { structuredBridgeIs: () => true, nativeGoalGeneration: 2, cliSpawnGeneration: 2,
      nativeGoalSourcePath: 'current', nativeGoalTimer: timer, nativeGoalReadAt: 0, backend: {}, cliRestartInProgress: false,
      Date: { now: () => 10_000 }, traexSessionIdFromRolloutPath: (path: string) => path, codexGenerationSessionIdFromRolloutPath: (path: string) => path,
      readNativeGoalForRollout: read, publishNativeGoal: vi.fn(), lastInitConfig: { cliId: 'codex' } };
    scope.nativeGoalCardEnabled = loadWorkerFunction('nativeGoalCardEnabled', scope);
    loadWorkerFunction('observeNativeGoal', scope)();
    expect(read).not.toHaveBeenCalled();
    expect(scope.nativeGoalTimer).toBeUndefined();
    expect(scope.nativeGoalSourcePath).toBeUndefined();
    scope.lastInitConfig = { cliId: 'codex', goalStatusCard: true };
    scope.nativeGoalSourcePath = 'current';
    loadWorkerFunction('observeNativeGoal', scope)();
    expect(read).toHaveBeenCalledOnce();
    clearInterval(timer);
  });
});

describe('replaying a prompt-ready deferred by an in-flight write', () => {
  const CLAUDE_WORKING_WITHOUT_BUSY_FOOTER = [
    ' ✳ Cogitating…',
    '─'.repeat(60),
    '❯ ',
    '─'.repeat(60),
    '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
    '  botmux · session 9b5984ae',
  ].join('\n');
  const PI_AT_PROMPT = ['> tool output', '', '─'.repeat(40), '> ', '─'.repeat(40), ' ~/repo  claude-sonnet'].join('\n');

  function redriveWorker(cliId: CliId, screen: string) {
    const adapter = createCliAdapterSync(cliId);
    const detector = new IdleDetector(adapter);
    const idleEdges: string[] = [];
    detector.onIdle(source => { idleEdges.push(source); });
    const markPromptReady = vi.fn(() => { scope.isPromptReady = true; });
    const backend = { captureCurrentScreen: () => screen };
    const scope: Record<string, unknown> = {
      structuredRejectedReadyEvidenceGeneration: 1,
      ptyOutputGeneration: { isCurrent: () => false },
      backend,
      isPromptReady: false,
      idleDetector: detector,
      cliAdapter: adapter,
      sessionId: 'sid-9b5984ae',
      lastSpawnEffectiveCliSessionId: undefined,
      lastInitConfig: { cliId },
      backendScreenRevision: 1,
      bridgeJsonlPath: undefined,
      hasStructuredLifecycleBlock: () => false,
      codexBridgeQueue: { preStartLeaseRemainingMs: () => undefined },
      stopStructuredStartGraceRecheck: () => {},
      scheduleStructuredStartGraceRecheck: () => {},
      pruneExpiredStructuredHeadsAndEmit: () => false,
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      canCaptureBusyPatternScreen: () => true,
      captureBackendScreen: (be: typeof backend) => be.captureCurrentScreen(),
      cliProcessAliveProbe: () => () => true,
      cliProcessAliveFromBackend: () => true,
      busyProbeRegion,
      stripAnsiScreenText: (text: string) => text,
      reattachedTurnStillOpen: () => false,
      busyPatternIdleProbeTimer: null,
      IDLE_PROBE_INTERVAL_MS: 3_500,
      busyReadyFallbackGate: new BusyReadyFallbackGate(() => ({ fallbackMs: 17_500, stableScreenMs: 7_000 })),
      markPromptReady,
      log: () => {},
    };
    for (const name of ['probeBusyPatternIdle', 'stopBusyPatternIdleProbe', 'maybeForceReadyOnStaleBusyMarker',
      'scheduleBusyPatternIdleProbe']) {
      scope[name] = loadWorkerFunction(name, scope);
    }
    const redrive = loadWorkerFunction<() => void>('redriveRejectedStructuredReady', scope);
    return { detector, idleEdges, markPromptReady, redrive, scope };
  }

  it('does not mark a turn ready that the CLI reported working after the deferral', () => {
    const { detector, idleEdges, markPromptReady, redrive, scope } = redriveWorker('claude-code', CLAUDE_WORKING_WITHOUT_BUSY_FOOTER);
    detector.observeProgramStatus({ state: 'working' });
    redrive();
    expect(markPromptReady).not.toHaveBeenCalled();
    expect(scope.structuredRejectedReadyEvidenceGeneration).toBeUndefined();
    expect(idleEdges).toEqual([]);
    detector.observeProgramStatus({ state: 'idle' });
    expect(idleEdges).toEqual(['program-status']);
  });

  it('does not mark it ready while the CLI waits on a permission prompt either', () => {
    const { detector, markPromptReady, redrive } = redriveWorker('claude-code', CLAUDE_WORKING_WITHOUT_BUSY_FOOTER);
    detector.observeProgramStatus({ state: 'blocked', kind: 'permission' });
    redrive();
    expect(markPromptReady).not.toHaveBeenCalled();
  });

  it('still replays it when the CLI reported no work since', () => {
    const { detector, markPromptReady, redrive } = redriveWorker('claude-code', CLAUDE_WORKING_WITHOUT_BUSY_FOOTER);
    detector.observeProgramStatus({ state: 'working' });
    detector.observeProgramStatus({ state: 'idle' });
    redrive();
    expect(markPromptReady).toHaveBeenCalledTimes(1);
  });

  it('still replays it for a CLI that reports no program status', () => {
    const { markPromptReady, redrive } = redriveWorker('claude-code', CLAUDE_WORKING_WITHOUT_BUSY_FOOTER);
    redrive();
    expect(markPromptReady).toHaveBeenCalledTimes(1);
  });

  it('leaves a Pi session whose idle report was lost to the post-submit probe, which still releases it', () => {
    vi.useFakeTimers();
    const { detector, markPromptReady, redrive, scope } = redriveWorker('pi', PI_AT_PROMPT);
    detector.observeProgramStatus({ state: 'working', app: 'pi' });
    (scope.scheduleBusyPatternIdleProbe as (source: string) => void)('pi post-submit');
    redrive();
    expect(markPromptReady).not.toHaveBeenCalled();
    vi.advanceTimersByTime((scope.IDLE_PROBE_INTERVAL_MS as number) + 100);
    expect(markPromptReady).toHaveBeenCalledTimes(1);
  });
});
