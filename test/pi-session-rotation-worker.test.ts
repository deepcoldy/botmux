import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { decidePiSessionRotation, PiSessionPersistenceOwnerTracker, readPiSessionStateFile, resetPiPendingTurnState } from '../src/services/pi-transcript.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const SID_A = '11111111-1111-4111-8111-111111111111';
const SID_B = '22222222-2222-4222-8222-222222222222';
let root: string | undefined;
afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); root = undefined; });

function runLazyExistingAttach(sessionFileOffset?: number) {
  root = mkdtempSync(join(tmpdir(), 'botmux-pi-pending-mode-'));
  const target = join(root, `2026-12-16T00-00-00-000Z_${SID_B}.jsonl`);
  const stateFile = join(root, 'pi-active-session.json');
  const now = 1_000_000;
  writeFileSync(stateFile, JSON.stringify({
    sessionId: SID_B, sessionFile: target, sessionFileOffset, reason: 'resume', updatedAtMs: now,
  }));
  let tick: (() => void) | undefined;
  const attach = vi.fn();
  const scope: Record<string, unknown> = {
    Date: { now: () => now },
    setInterval: (callback: () => void, interval: number) => { expect(interval).toBe(1_000); tick = callback; return 1; },
    codexBridgeTimer: undefined,
    codexBridgeQueue: new CodexBridgeQueue(() => now),
    structuredBridgeIs: (id: string) => id === 'pi',
    lastInitConfig: { cliId: 'pi', cliSessionId: SID_A, adoptMode: false, workingDir: root },
    lastSpawnEffectiveAdapterSessionId: SID_A,
    lastSpawnEffectiveResume: true,
    lastSpawnPersistentReattach: false,
    piSpawnStartedAtMs: 0,
    piSessionStateHostFile: stateFile,
    piSessionStateScratchMappings: undefined,
    piBridgeSessionDir: undefined,
    codexBridgeRolloutPath: undefined,
    codexBridgePendingSessionId: undefined,
    piPendingSessionFile: undefined,
    piPendingSessionAttachMode: undefined,
    piPendingSessionOffset: undefined,
    piSessionPersistencePending: undefined,
    decidePiSessionRotation,
    readPiSessionStateFile,
    // The decision sees no file; the same callback then makes it visible. This
    // is the exact generic-late-attach race, with no sleeps or wall-clock timing.
    resolveFileBridgePath: () => {
      writeFileSync(target, JSON.stringify({ type: 'session', version: 3, id: SID_B, cwd: root }) + '\n');
      return undefined;
    },
    existsSync,
    codexBridgeAttach: attach,
    codexBridgeDetachFile: vi.fn(),
    flushPiSessionPersistencePending: vi.fn(),
    codexBridgeUsesSplitLiveAttach: () => false,
    codexBridgeIngest: vi.fn(),
    maybeFollowGrokSessionRotationViaPid: vi.fn(),
    maybeFollowCodebuddySessionRotation: vi.fn(),
    maybeFollowTraexSessionRotationViaPid: vi.fn(),
    maybeFollowOmpTranscriptRotation: vi.fn(),
    maybeFollowEbsdTranscriptRotation: vi.fn(),
    maybeFollowCodexRolloutRotation: vi.fn(),
    maybeFlushOmpTrailingFinalOnQuietTick: vi.fn(),
    maybeFlushAntigravityTrailingFinalOnQuietTick: vi.fn(),
    emitReadyCodexTurns: vi.fn(),
    pruneExpiredStructuredHeadsAndEmit: vi.fn(),
    maybeSettleMissingStructuredFinal: vi.fn(),
    flushMissingFinalNotices: vi.fn(),
    maybePollCodexCapacityRetry: vi.fn(),
    isPromptReady: false,
    log: vi.fn(),
  };
  scope.maybeFollowPiSessionRotation = loadWorkerFunction('maybeFollowPiSessionRotation', scope);
  const startTimer = loadWorkerFunction<() => void>('codexBridgeStartTimer', scope);
  scope.codexBridgeStartTimer = startTimer;
  startTimer();
  if (!tick) throw new Error('ticker not registered');
  tick();
  return { target, attach };
}

describe('Pi lazy existing-history attach', () => {
  it('uses the captured session_start offset when the file appears in the same tick', () => {
    const { target, attach } = runLazyExistingAttach(128);
    expect(attach).toHaveBeenCalledWith(target, 'fresh-empty', 128);
  });

  it('retains baseline-existing for a legacy state file without an offset', () => {
    const { target, attach } = runLazyExistingAttach();
    expect(attach).toHaveBeenCalledWith(target, 'baseline-existing', 0);
  });
});

describe('Pi same-millisecond rotation ownership', () => {
  it('uses the state-file mtime and wall receive time to preserve the incoming turn across runtimes', () => {
    const queue = new CodexBridgeQueue(() => 400);
    queue.mark('old-queued', 'old prompt', 400);
    queue.mark('incoming-same-ms', 'incoming prompt', 400);
    const [oldTurn, incomingTurn] = queue.peek();
    const wallTimes = new WeakMap<object, number>([[oldTurn, 400.4], [incomingTurn, 400.6]]);
    const terminals: string[] = [];
    const scope: Record<string, unknown> = {
      Date: { now: () => 400 },
      codexBridgeQueue: queue,
      codexBridgeIngest: () => {},
      emitReadyCodexTurns: () => queue.drainEmittable(),
      dropStructuredPendingTurn: (turnId: string, attempt?: number) => queue.dropPendingTurn(turnId, attempt),
      emitTurnTerminal: (turnId: string) => terminals.push(turnId),
      resetPiPendingTurnState,
      piTurnMarkWallTimeMs: wallTimes,
      log: vi.fn(),
    };
    const retire = loadWorkerFunction<(
      path: string,
      rotation: { updatedAtMs: number; stateFileMtimeMs: number },
    ) => boolean>('retirePiBridgeTurnBeforeRotation', scope);
    retire('/tmp/old.jsonl', { updatedAtMs: 400, stateFileMtimeMs: 400.5 });
    expect(queue.peek().map(turn => turn.turnId)).toEqual(['incoming-same-ms']);
    expect(terminals).toEqual(['old-queued']);
  });

  it('uses a legacy state-file mtime instead of lossy milliseconds when ns is absent', () => {
    const queue = new CodexBridgeQueue(() => 400);
    queue.mark('old-queued', 'old prompt', 400);
    queue.mark('incoming-same-ms', 'incoming prompt', 400);
    const [oldTurn, incomingTurn] = queue.peek();
    const wallTimes = new WeakMap<object, number>([[oldTurn, 400.4], [incomingTurn, 400.6]]);
    const terminals: string[] = [];
    const scope: Record<string, unknown> = {
      Date: { now: () => 400 },
      codexBridgeQueue: queue,
      codexBridgeIngest: () => {},
      emitReadyCodexTurns: () => queue.drainEmittable(),
      dropStructuredPendingTurn: (turnId: string, attempt?: number) => queue.dropPendingTurn(turnId, attempt),
      emitTurnTerminal: (turnId: string) => terminals.push(turnId),
      resetPiPendingTurnState,
      piTurnMarkWallTimeMs: wallTimes,
      log: vi.fn(),
    };
    const retire = loadWorkerFunction<(
      path: string,
      rotation: { updatedAtMs: number; stateFileMtimeMs: number },
    ) => boolean>('retirePiBridgeTurnBeforeRotation', scope);
    retire('/tmp/old.jsonl', { updatedAtMs: 400, stateFileMtimeMs: 400.5 });
    expect(queue.peek().map(turn => turn.turnId)).toEqual(['incoming-same-ms']);
    expect(terminals).toEqual(['old-queued']);
  });

  it('detaches an incoming mark before the old path can start it during the retirement drain', () => {
    const queue = new CodexBridgeQueue(() => 500);
    queue.mark('incoming', 'repeat', 500);
    const incoming = queue.peek()[0];
    const wallTimes = new WeakMap<object, number>([[incoming, 500.6]]);
    const markTimes = new WeakMap<object, number>([[incoming, 500]]);
    const terminals: string[] = [];
    const emitted: Array<{ turnId: string; finalText?: string; userUuid?: string }> = [];
    const scope: Record<string, unknown> = {
      Date: { now: () => 500 },
      codexBridgeQueue: queue,
      codexBridgeIngest: () => queue.ingest([{ kind: 'user', text: 'repeat', uuid: 'old-user', timestampMs: 600 }]),
      emitReadyCodexTurns: () => emitted.push(...queue.drainEmittable()),
      dropStructuredPendingTurn: (turnId: string, attempt?: number, allowStarted?: boolean) => queue.dropPendingTurn(turnId, attempt, allowStarted),
      emitTurnTerminal: (turnId: string) => terminals.push(turnId),
      resetPiPendingTurnState,
      piTurnMarkWallTimeMs: wallTimes,
      piTurnMarkTimeMs: markTimes,
      log: vi.fn(),
    };
    const retire = loadWorkerFunction<(
      path: string,
      rotation: { updatedAtMs: number; stateFileMtimeMs: number },
    ) => boolean>('retirePiBridgeTurnBeforeRotation', scope);
    retire('/tmp/old.jsonl', { updatedAtMs: 400, stateFileMtimeMs: 400.5 });
    expect(queue.peek().map(turn => turn.turnId)).toEqual(['incoming']);
    expect(queue.peek()[0].started).toBe(false);
    expect(terminals).toEqual([]);
    expect(emitted).toEqual([]);

    queue.ingest([{ kind: 'user', text: 'repeat', uuid: 'incoming-user', timestampMs: 700 }]);
    queue.ingest([{ kind: 'assistant_final', text: 'FRESH NEW ANSWER', uuid: 'incoming-final', timestampMs: 800 }]);
    expect(queue.drainEmittable().map(turn => ({ turnId: turn.turnId, finalText: turn.finalText, userUuid: turn.userUuid })))
      .toEqual([{ turnId: 'incoming', finalText: 'FRESH NEW ANSWER', userUuid: 'incoming-user' }]);
  });
});

describe('Pi raw /new persistence ownership', () => {
  it('keeps late native IDs on their original attempts in FIFO order', () => {
    const tracker = new PiSessionPersistenceOwnerTracker();
    tracker.arm({ turnId: 'om_attempt_1', dispatchAttempt: 1 });
    tracker.arm({ turnId: 'om_attempt_2', dispatchAttempt: 2 });
    expect(tracker.next('new')).toEqual({ inheritCurrentTurn: false, turnId: 'om_attempt_1', dispatchAttempt: 1 });
    expect(tracker.next('new')).toEqual({ inheritCurrentTurn: false, turnId: 'om_attempt_2', dispatchAttempt: 2 });
    expect(tracker.next('new')).toEqual({ inheritCurrentTurn: true });
  });

  it('consumes a competing /resume without lending it the pending /new owner', () => {
    const tracker = new PiSessionPersistenceOwnerTracker();
    tracker.arm({ turnId: 'om_attempt_1' });
    tracker.arm({ turnId: 'om_attempt_2' });
    expect(tracker.next('resume')).toEqual({ inheritCurrentTurn: false });
    expect(tracker.next('new')).toEqual({ inheritCurrentTurn: false, turnId: 'om_attempt_2' });
  });

  it('cancels a failed raw write without reordering older attempts', () => {
    const tracker = new PiSessionPersistenceOwnerTracker();
    tracker.arm({ turnId: 'om_attempt_1' });
    tracker.arm({ turnId: 'om_attempt_2' });
    tracker.cancel('om_attempt_2');
    expect(tracker.next('new')).toEqual({ inheritCurrentTurn: false, turnId: 'om_attempt_1' });
    expect(tracker.next('new')).toEqual({ inheritCurrentTurn: true });
  });

  it.each([
    ['new', { turnId: 'om_attempt_1', dispatchAttempt: 4 }],
    ['resume', {}],
  ] as const)('selects the explicit owner for a %s observation in the real rotation function', (reason, expectedOwner) => {
    const piSessionPersistenceOwners = new PiSessionPersistenceOwnerTracker();
    piSessionPersistenceOwners.arm({ turnId: 'om_attempt_1', dispatchAttempt: 4 });
    const flushPiSessionPersistencePending = vi.fn();
    const scope: Record<string, unknown> = {
      structuredBridgeIs: (id: string) => id === 'pi',
      piSessionStateHostFile: '/unused-pi-state',
      readPiSessionStateFile: () => ({ sessionId: SID_B, reason }),
      statSync: () => { throw new Error('no state stat'); },
      decidePiSessionRotation: () => ({ kind: 'none', persistSessionId: SID_B }),
      lastInitConfig: { cliId: 'pi', cliSessionId: SID_A },
      codexBridgeQueue: { peek: () => [] },
      codexBridgeRolloutPath: undefined,
      codexBridgePendingSessionId: undefined,
      piPendingSessionFile: undefined,
      piPendingSessionAttachMode: undefined,
      piPendingSessionOffset: undefined,
      piSessionStateScratchMappings: undefined,
      piSessionPersistenceOwners,
      piSessionPersistenceOwner: undefined,
      piSessionPersistencePending: undefined,
      flushPiSessionPersistencePending,
      log: vi.fn(),
    };
    const follow = loadWorkerFunction<() => void>('maybeFollowPiSessionRotation', scope);
    follow();
    expect(scope.piSessionPersistenceOwner).toEqual(expectedOwner);
    expect(scope.piSessionPersistencePending).toBe(SID_B);
    expect(flushPiSessionPersistencePending).toHaveBeenCalledOnce();
  });

  it('publishes the exact explicit owner and clears it only after publication', () => {
    const persistCliSessionId = vi.fn();
    const scope: Record<string, unknown> = {
      piSessionPersistencePending: SID_B,
      piSessionPersistenceOwner: { turnId: 'om_attempt_1', dispatchAttempt: 3 },
      persistCliSessionId,
      log: vi.fn(),
    };
    const flush = loadWorkerFunction<() => void>('flushPiSessionPersistencePending', scope);
    flush();
    expect(persistCliSessionId).toHaveBeenCalledWith(SID_B, { turnId: 'om_attempt_1', dispatchAttempt: 3 });
    expect(scope.piSessionPersistencePending).toBeUndefined();
    expect(scope.piSessionPersistenceOwner).toBeUndefined();
  });

  it('passes an explicit empty owner for a competing native rotation instead of inheriting the current turn', () => {
    const persistCliSessionId = vi.fn();
    const scope: Record<string, unknown> = {
      piSessionPersistencePending: SID_B,
      piSessionPersistenceOwner: {},
      persistCliSessionId,
      log: vi.fn(),
    };
    const flush = loadWorkerFunction<() => void>('flushPiSessionPersistencePending', scope);
    flush();
    expect(persistCliSessionId).toHaveBeenCalledWith(SID_B, {});
  });
});

describe('Pi raw import reconciliation', () => {
  it('reconciles /import <path> immediately without confusing selector-only commands', async () => {
    const maybeFollow = vi.fn();
    const targetBackend = {};
    const scope: Record<string, unknown> = {
      structuredBridgeIs: (id: string) => id === 'pi',
      piSessionStateHostFile: '/unused-pi-state',
      backend: targetBackend,
      maybeFollowPiSessionRotation: maybeFollow,
      readFreshPiSessionState: () => ({ sessionId: SID_B }),
      piSessionPersistencePending: undefined,
      redrivePiIdleAfterRotationRetirement: vi.fn(),
      scaleMs: (ms: number) => ms,
    };
    scope.isPiSessionSwitchRawCommand = loadWorkerFunction('isPiSessionSwitchRawCommand', scope);
    const reconcile = loadWorkerFunction<(
      command: string,
      previousId: string | undefined,
      backend: object,
    ) => Promise<void>>('reconcilePiSessionRotationAfterRawCommand', scope);
    await reconcile('/import /tmp/session.jsonl', SID_A, targetBackend);
    expect(maybeFollow).toHaveBeenCalledTimes(1);

    // These do not prove a native switch completed: bare import prints usage,
    // while /resume and /fork open selectors handled by the restart fence.
    for (const command of ['/import', '/resume', '/fork']) {
      await reconcile(command, SID_A, targetBackend);
    }
    expect(maybeFollow).toHaveBeenCalledTimes(1);
  });
});

describe('Pi native selector completion before restart', () => {
  it('reconciles the latest session_start before any restart teardown', async () => {
    const maybeFollow = vi.fn();
    const onOwnedRestartEpoch = vi.fn();
    const scope: Record<string, unknown> = {
      captureLaunchNoticeAttribution: vi.fn(() => ({})),
      codexAutoUpgrade: undefined,
      lastInitConfig: { cliId: 'pi' },
      queuedActivationReceipts: { size: () => 0 },
      closeRequested: false,
      structuredBridgeIs: (id: string) => id === 'pi',
      maybeFollowPiSessionRotation: maybeFollow,
      log: vi.fn(),
    };
    const restart = loadWorkerFunction<(
      reason: string,
      opts: { onOwnedRestartEpoch: (epoch: number) => void },
    ) => Promise<void>>('restartCliProcess', scope);
    // The reduced harness intentionally has no real backend, so it fails later
    // during teardown. What matters is the proven ordering before that failure.
    await expect(restart('probe-selector-completion', { onOwnedRestartEpoch })).rejects.toBeInstanceOf(Error);
    expect(maybeFollow).toHaveBeenCalledTimes(1);
    expect(onOwnedRestartEpoch).toHaveBeenCalledTimes(1);
    expect(maybeFollow.mock.invocationCallOrder[0]).toBeLessThan(onOwnedRestartEpoch.mock.invocationCallOrder[0]!);
  });

  it('reconciles before the unsettled-activation worker-recovery early return', async () => {
    const maybeFollow = vi.fn();
    const clearReceipts = vi.fn();
    const fatal = vi.fn(async () => {});
    const scope: Record<string, unknown> = {
      captureLaunchNoticeAttribution: vi.fn(() => ({})),
      codexAutoUpgrade: undefined,
      lastInitConfig: { cliId: 'pi' },
      queuedActivationReceipts: { size: () => 1, clear: clearReceipts },
      closeRequested: false,
      structuredBridgeIs: (id: string) => id === 'pi',
      maybeFollowPiSessionRotation: maybeFollow,
      sendFatalWorkerErrorAndExit: fatal,
      saveUnsentInputsForSuccessor: vi.fn(),
      log: vi.fn(),
    };
    const restart = loadWorkerFunction<(reason: string) => Promise<void>>('restartCliProcess', scope);
    await restart('probe-native-resume-complete');
    expect(maybeFollow).toHaveBeenCalledTimes(1);
    expect(clearReceipts).toHaveBeenCalledTimes(1);
    expect(fatal).toHaveBeenCalledTimes(1);
    expect(maybeFollow.mock.invocationCallOrder[0]).toBeLessThan(fatal.mock.invocationCallOrder[0]!);
  });
});
