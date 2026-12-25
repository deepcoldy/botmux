import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAntigravityAdapter } from '../src/adapters/cli/antigravity.js';
import {
  BusyReadyDeferralTracker,
  IDLE_PROBE_SKIP_LOG_INTERVAL_MS,
  IdleProbeSkipLogThrottle,
} from '../src/utils/busy-ready-deferral.js';
import { BusyReadyFallbackGate } from '../src/utils/busy-ready-fallback.js';
import { IdleDetector } from '../src/utils/idle-detector.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
describe('IdleProbeSkipLogThrottle', () => {
  it('emits immediately on first skip, suppresses repeats within 60s, and emits heartbeat with count after 60s', () => {
    let now = 1_000_000;
    const throttle = new IdleProbeSkipLogThrottle({ now: () => now });

    expect(throttle.record('s\u0000program-status:working\u0000t1\u00001')).toEqual({ emit: true, suppressed: 0 });

    // Repeats inside the 60s window are suppressed and counted
    now += 3_500;
    expect(throttle.record('s\u0000program-status:working\u0000t1\u00001')).toEqual({ emit: false, suppressed: 1 });
    now += 3_500;
    expect(throttle.record('s\u0000program-status:working\u0000t1\u00001')).toEqual({ emit: false, suppressed: 2 });
    now = 1_000_000 + IDLE_PROBE_SKIP_LOG_INTERVAL_MS - 1;
    expect(throttle.record('s\u0000program-status:working\u0000t1\u00001')).toEqual({ emit: false, suppressed: 3 });

    // At exactly +60s, emit one heartbeat reporting the 3 suppressed ticks
    now = 1_000_000 + IDLE_PROBE_SKIP_LOG_INTERVAL_MS;
    expect(throttle.record('s\u0000program-status:working\u0000t1\u00001')).toEqual({ emit: true, suppressed: 3 });

    // Window restarts cleanly with suppressed=0
    now += 3_500;
    expect(throttle.record('s\u0000program-status:working\u0000t1\u00001')).toEqual({ emit: false, suppressed: 1 });
  });

  it('emits immediately on state/source/turn change, explicit reset, or backward clock jump', () => {
    let now = 5_000_000;
    const throttle = new IdleProbeSkipLogThrottle({ now: () => now });

    expect(throttle.record('post-submit\u0000program-status:working\u0000t1\u00001')).toEqual({ emit: true, suppressed: 0 });
    now += 3_000;
    expect(throttle.record('post-submit\u0000program-status:working\u0000t1\u00001')).toEqual({ emit: false, suppressed: 1 });

    // Reason changed: working -> blocked
    now += 3_000;
    expect(throttle.record('post-submit\u0000program-status:blocked\u0000t1\u00001')).toEqual({ emit: true, suppressed: 0 });

    // Turn changed -> emits immediately even if reason stays blocked
    now += 3_000;
    expect(throttle.record('post-submit\u0000program-status:blocked\u0000t2\u00001')).toEqual({ emit: true, suppressed: 0 });

    // Explicit reset clears state so same key emits verbatim again
    now += 1_000;
    expect(throttle.record('post-submit\u0000program-status:blocked\u0000t2\u00001')).toEqual({ emit: false, suppressed: 1 });
    throttle.reset();
    now += 1_000;
    expect(throttle.record('post-submit\u0000program-status:blocked\u0000t2\u00001')).toEqual({ emit: true, suppressed: 0 });

    // Backward clock jump does not silence future logs
    now -= 10_000;
    expect(throttle.record('post-submit\u0000program-status:blocked\u0000t2\u00001')).toEqual({ emit: true, suppressed: 0 });
  });
});

describe('worker probeBusyPatternIdle skip-log throttling', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('throttles repeated Antigravity program-status skip logs to once per 60s and emits immediately on state or turn change', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);

    const agyAdapter = createAntigravityAdapter('/bin/agy');
    const detector = new IdleDetector(agyAdapter);
    detector.reset({ inputCycle: true });
    detector.observeProgramStatus({ state: 'working', app: 'antigravity' });

    const logs: string[] = [];
    const scope: Record<string, any> = {
      cliAdapter: { ...agyAdapter, isSessionBusy: () => false },
      idleDetector: detector,
      backend: { captureCurrentScreen: () => '────────\r\n>\r\n────────\r\n? for shortcuts\r\n' },
      isPromptReady: false,
      awaitingFirstPrompt: false,
      cliSpawnGeneration: 1,
      currentBotmuxTurnId: 'turn-1',
      currentBotmuxDispatchAttempt: 1,
      busyReadyDeferral: new BusyReadyDeferralTracker(),
      busyReadyFallbackGate: new BusyReadyFallbackGate(() => ({ fallbackMs: 2_000, stableScreenMs: 1_000 })),
      busyPatternIdleProbeTimer: null,
      cursorIdleProbeConfirmTimer: null,
      IDLE_PROBE_INTERVAL_MS: 3_500,
      STALE_PROGRAM_STATUS_QUIET_MS: 600_000,
      lastPtyOutputAtMs: Date.now(),
      lastWebTerminalInputAtMs: 0,
      lastRawInputWriteAtMs: 0,
      backendScreenRevision: 1,
      log: (msg: string) => { logs.push(msg); },
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      canCaptureBusyPatternScreen: () => true,
      captureBackendScreen: () => '────────\r\n>\r\n────────\r\n? for shortcuts\r\n',
      hasLiveAntigravityPendingTasks: () => false,
      traexQuestionHoldsIdle: () => false,
      maybeForceReadyOnStaleBusyMarker: () => false,
      cliProcessAliveProbe: () => () => true,
    };
    scope.stopBusyPatternIdleProbe = loadWorkerFunction('stopBusyPatternIdleProbe', scope);
    scope.probeBusyPatternIdle = loadWorkerFunction('probeBusyPatternIdle', scope);
    scope.scheduleBusyPatternIdleProbe = loadWorkerFunction('scheduleBusyPatternIdleProbe', scope);

    scope.scheduleBusyPatternIdleProbe('Antigravity post-submit');

    // Over 55 seconds (~15 probe ticks at 3.5s), only the first verbatim log should emit
    await vi.advanceTimersByTimeAsync(55_000);
    const skipLogs55 = logs.filter(l => l.includes('Antigravity post-submit idle probe skipped: program status authoritatively reports working'));
    expect(skipLogs55).toEqual([
      'Antigravity post-submit idle probe skipped: program status authoritatively reports working',
    ]);

    // Advancing past 60s from the first emission (t=3.5s -> t=66.5s) triggers exactly one throttled heartbeat with repeat count
    await vi.advanceTimersByTimeAsync(12_000);
    const skipLogs67 = logs.filter(l => l.includes('Antigravity post-submit idle probe skipped: program status authoritatively reports working'));
    expect(skipLogs67).toHaveLength(2);
    expect(skipLogs67[1]).toMatch(/\(suppressed \d+ repeats\)$/);

    // State change (`working` -> `blocked`) emits immediately without waiting another 60s
    detector.observeProgramStatus({ state: 'blocked', app: 'antigravity', reason: 'approval' });
    await vi.advanceTimersByTimeAsync(3_500);
    const blockedLogs = logs.filter(l => l.includes('Antigravity post-submit idle probe skipped: program status authoritatively reports blocked'));
    expect(blockedLogs).toEqual([
      'Antigravity post-submit idle probe skipped: program status authoritatively reports blocked',
    ]);

    // Returning to `working` emits verbatim again immediately
    detector.observeProgramStatus({ state: 'working', app: 'antigravity' });
    await vi.advanceTimersByTimeAsync(3_500);
    const workingAgainLogs = logs.filter(l => l === 'Antigravity post-submit idle probe skipped: program status authoritatively reports working');
    expect(workingAgainLogs).toHaveLength(2);

    scope.stopBusyPatternIdleProbe();
  });

  it('throttles pending-task skip logs when the probe self-rearms through scheduleBusyPatternIdleProbe', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);

    const agyAdapter = createAntigravityAdapter('/bin/agy');
    const logs: string[] = [];
    const scope: Record<string, any> = {
      cliAdapter: { ...agyAdapter, isSessionBusy: () => false },
      idleDetector: undefined,
      backend: { captureCurrentScreen: () => 'screen' },
      isPromptReady: false,
      awaitingFirstPrompt: false,
      cliSpawnGeneration: 1,
      currentBotmuxTurnId: 'turn-1',
      currentBotmuxDispatchAttempt: 1,
      busyReadyDeferral: new BusyReadyDeferralTracker(),
      busyReadyFallbackGate: new BusyReadyFallbackGate(() => ({ fallbackMs: 2_000, stableScreenMs: 1_000 })),
      busyPatternIdleProbeTimer: null,
      cursorIdleProbeConfirmTimer: null,
      IDLE_PROBE_INTERVAL_MS: 3_500,
      lastPtyOutputAtMs: Date.now(),
      lastWebTerminalInputAtMs: 0,
      lastRawInputWriteAtMs: 0,
      backendScreenRevision: 1,
      log: (msg: string) => { logs.push(msg); },
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      canCaptureBusyPatternScreen: () => true,
      hasLiveAntigravityPendingTasks: () => true,
      traexQuestionHoldsIdle: () => false,
      deferBusyReady: () => {},
      maybeForceReadyOnStaleBusyMarker: () => false,
      cliProcessAliveProbe: () => () => true,
    };
    scope.stopBusyPatternIdleProbe = loadWorkerFunction('stopBusyPatternIdleProbe', scope);
    scope.probeBusyPatternIdle = loadWorkerFunction('probeBusyPatternIdle', scope);
    scope.scheduleBusyPatternIdleProbe = loadWorkerFunction('scheduleBusyPatternIdleProbe', scope);

    // Every tick nulls the timer before probing; the pending-task branch then
    // self-rearms via scheduleBusyPatternIdleProbe. That must not reset the
    // throttle on every tick (which would make the log flood unthrottled).
    scope.scheduleBusyPatternIdleProbe('Antigravity post-submit');
    await vi.advanceTimersByTimeAsync(55_000);
    const skipLogs55 = logs.filter(l => l.includes('background task(s)/subagent(s) pending'));
    expect(skipLogs55).toEqual([
      'Antigravity post-submit idle probe skipped: Antigravity background task(s)/subagent(s) pending',
    ]);

    await vi.advanceTimersByTimeAsync(12_000);
    const skipLogs67 = logs.filter(l => l.includes('background task(s)/subagent(s) pending'));
    expect(skipLogs67).toHaveLength(2);
    expect(skipLogs67[1]).toMatch(/\(suppressed \d+ repeats\)$/);

    scope.stopBusyPatternIdleProbe();
  });

  it('emits the same skip reason verbatim again after a healthy probe path resets the throttle', () => {
    let hold: 'blocked' | undefined = 'blocked';
    let sessionBusy = false;
    const logs: string[] = [];
    const message = 'test idle probe skipped: program status authoritatively reports blocked';
    const scope: Record<string, any> = {
      cliAdapter: {
        id: 'generic-test-cli',
        busyPattern: /busy/,
        isSessionBusy: () => sessionBusy,
      },
      backend: { captureCurrentScreen: () => 'busy glyph' },
      sessionId: 'sess-1',
      lastSpawnEffectiveCliSessionId: 'cid-1',
      cliSpawnGeneration: 1,
      currentBotmuxTurnId: 'turn-1',
      currentBotmuxDispatchAttempt: 1,
      isPromptReady: false,
      awaitingFirstPrompt: false,
      backendScreenRevision: 1,
      log: (msg: string) => { logs.push(msg); },
      traexQuestionHoldsIdle: () => false,
      hasLiveAntigravityPendingTasks: () => false,
      programStatusHoldReasonForBusyProbe: () => hold,
      cliProcessAliveProbe: () => () => true,
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      captureBackendScreen: () => 'busy glyph',
      busyProbeRegion: (content: string) => content,
    };
    const probeBusyPatternIdle = loadWorkerFunction<(source: string, be: unknown) => boolean>(
      'probeBusyPatternIdle', scope,
    );

    // First blocked hold emits verbatim.
    expect(probeBusyPatternIdle('test', scope.backend)).toBe(false);

    // Hold clears and the session-state busy branch is a non-skip path: it
    // resets the throttle. Re-entering the same blocked hold must emit verbatim.
    hold = undefined;
    sessionBusy = true;
    expect(probeBusyPatternIdle('test', scope.backend)).toBe(false);
    sessionBusy = false;
    hold = 'blocked';
    expect(probeBusyPatternIdle('test', scope.backend)).toBe(false);

    // Same guarantee through the authoritative-screen geometry reset.
    hold = undefined;
    expect(probeBusyPatternIdle('test', scope.backend)).toBe(false);
    hold = 'blocked';
    expect(probeBusyPatternIdle('test', scope.backend)).toBe(false);

    expect(logs).toEqual([message, message, message]);
  });

  it('keys the throttle by CLI spawn generation so a replacement CLI re-emits the first skip log', () => {
    const logs: string[] = [];
    const message = 'test idle probe skipped: program status authoritatively reports blocked';
    const scope: Record<string, any> = {
      cliAdapter: { id: 'generic-test-cli', isSessionBusy: () => false },
      backend: {},
      sessionId: 'sess-1',
      lastSpawnEffectiveCliSessionId: 'cid-1',
      cliSpawnGeneration: 1,
      currentBotmuxTurnId: 'turn-1',
      currentBotmuxDispatchAttempt: 1,
      isPromptReady: false,
      awaitingFirstPrompt: false,
      backendScreenRevision: 1,
      log: (msg: string) => { logs.push(msg); },
      traexQuestionHoldsIdle: () => false,
      hasLiveAntigravityPendingTasks: () => false,
      programStatusHoldReasonForBusyProbe: () => 'blocked',
      cliProcessAliveProbe: () => () => true,
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
    };
    const probeBusyPatternIdle = loadWorkerFunction<(source: string, be: unknown) => boolean>(
      'probeBusyPatternIdle', scope,
    );

    probeBusyPatternIdle('test', scope.backend);
    probeBusyPatternIdle('test', scope.backend);
    expect(logs).toEqual([message]);

    // killCli + respawn bumps cliSpawnGeneration even though turn identity and
    // reason stay the same; the replacement CLI must get its first log.
    scope.cliSpawnGeneration = 2;
    probeBusyPatternIdle('test', scope.backend);
    expect(logs).toEqual([message, message]);
  });

  it.each(['done', 'idle'] as const)(
    're-emits verbatim after a normal %s release and a same-burst working re-entry',
    (terminalState) => {
      vi.setSystemTime(1_000_000);
      const agyAdapter = createAntigravityAdapter('/bin/agy');
      const detector = new IdleDetector(agyAdapter);
      detector.reset({ inputCycle: true });
      detector.observeProgramStatus({ state: 'working', app: 'antigravity' });

      const logs: string[] = [];
      const scope: Record<string, any> = {
        cliAdapter: { ...agyAdapter, isSessionBusy: () => false },
        idleDetector: detector,
        backend: { captureCurrentScreen: () => '────────\r\n>\r\n────────\r\n? for shortcuts\r\n' },
        isPromptReady: false,
        awaitingFirstPrompt: false,
        cliSpawnGeneration: 1,
        currentBotmuxTurnId: 'turn-1',
        currentBotmuxDispatchAttempt: 1,
        busyReadyDeferral: new BusyReadyDeferralTracker(),
        busyReadyFallbackGate: new BusyReadyFallbackGate(() => ({ fallbackMs: 2_000, stableScreenMs: 1_000 })),
        busyPatternIdleProbeTimer: null,
        cursorIdleProbeConfirmTimer: null,
        IDLE_PROBE_INTERVAL_MS: 3_500,
        STALE_PROGRAM_STATUS_QUIET_MS: 60_000,
        lastPtyOutputAtMs: Date.now(),
        lastWebTerminalInputAtMs: 0,
        lastRawInputWriteAtMs: 0,
        backendScreenRevision: 1,
        log: (msg: string) => { logs.push(msg); },
        backendScreenEvidenceIsAuthoritativeForMutation: () => true,
        canCaptureBusyPatternScreen: () => true,
        captureBackendScreen: () => '────────\r\n>\r\n────────\r\n? for shortcuts\r\n',
        hasLiveAntigravityPendingTasks: () => false,
        traexQuestionHoldsIdle: () => false,
        maybeForceReadyOnStaleBusyMarker: () => false,
        cliProcessAliveProbe: () => () => true,
      };
      const probeBusyPatternIdle = loadWorkerFunction<(source: string, be: unknown) => boolean>(
        'probeBusyPatternIdle', scope,
      );
      const skipMessage = 'Antigravity post-submit idle probe skipped: program status authoritatively reports working';

      // First episode: one verbatim log; a repeated working report folds.
      probeBusyPatternIdle('Antigravity post-submit', scope.backend);
      detector.observeProgramStatus({ state: 'working', app: 'antigravity' });
      probeBusyPatternIdle('Antigravity post-submit', scope.backend);
      expect(logs).toEqual([skipMessage]);

      // Normal terminal release (same PTY burst may re-enter working before the
      // renderer flush continuation, bypassing the healthy probe reset paths).
      detector.observeProgramStatus({ state: terminalState, app: 'antigravity' });
      expect(detector.programStatusHeldBusy()).toBe(false);
      detector.observeProgramStatus({ state: 'working', app: 'antigravity' });
      probeBusyPatternIdle('Antigravity post-submit', scope.backend);

      expect(logs).toEqual([skipMessage, skipMessage]);
    },
  );
});
