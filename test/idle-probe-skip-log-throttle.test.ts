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
});
