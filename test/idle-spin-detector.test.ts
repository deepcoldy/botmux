import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/services/session-store.js', () => ({
  registerSessionBridgeSendMarkerCleanupFence: vi.fn(),
  cleanupSessionBridgeSendMarkers: vi.fn(),
  cleanupSessionBridgeSendMarkersNow: vi.fn(),
  updateSessionPid: vi.fn(),
  updateSession: vi.fn(),
}));
vi.mock('../src/core/dashboard-events.js', () => ({
  dashboardEventBus: { publish: vi.fn() },
}));
vi.mock('../src/utils/logger.js', () => ({
  logger: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

import { createIdleSpinDetector } from '../src/core/idle-spin-detector.js';
import { computeOverloadThresholds } from '../src/core/host-overload-alert.js';
import { INITIAL_HOST_PRESSURE_STATE, runHostPressureTick } from '../src/core/host-pressure-reclaim.js';
import { resolveIdleSpinSuspendConfig } from '../src/core/idle-spin-config.js';
import { sweepIdleWorkersAfterTurnDrain } from '../src/core/idle-worker-sweeper.js';
import type { IdleSpinSampler, IdleSpinSample } from '../src/core/idle-spin-sampler.js';
import { __testOnly_resetBotTurnMutationGates, withBotTurnAdmission, withBotTurnMutation } from '../src/core/bot-turn-mutation-gate.js';
import { controllerForSession } from '../src/core/session-controller.js';
import { registerSessionContractPrimary } from '../src/core/session-contract-primary.js';
import { __testOnly_setSuspendBackingVerifier, hasPendingPrimarySuspendForBot, suspendWorkerAsync } from '../src/core/worker-pool.js';

const now = Date.UTC(2026, 10, 10, 9, 0, 0);

function makeDs(sessionId: string, overrides: Record<string, any> = {}) {
  const { session, initConfig, worker, ...rest } = overrides;
  return {
    session: {
      sessionId,
      status: 'active',
      title: `title-${sessionId}`,
      cliId: 'traex',
      lastMessageAt: new Date(now - 10 * 60_000).toISOString(),
      ...(session ?? {}),
    },
    initConfig: { backendType: 'tmux', cliId: 'traex', ...(initConfig ?? {}) },
    worker: {
      pid: 4000,
      killed: false,
      send: vi.fn(),
      once: vi.fn(),
      kill: vi.fn(),
      exitCode: null,
      signalCode: null,
      ...(worker ?? {}),
    },
    workerGeneration: 1,
    workerPort: 1000,
    workerToken: 'tok',
    workerReady: true,
    larkAppId: 'cli_test',
    spawnedAt: now - 10 * 60_000,
    lastMessageAt: now - 10 * 60_000,
    lastScreenStatus: 'idle',
    exitEventEmitted: false,
    localProcessAttestation: {
      backendType: 'tmux',
      credentialIsolated: false,
      cliPid: 5000,
      cliProcStart: '123',
      workerGeneration: 1,
    },
    ...rest,
  } as any;
}

function fakeSampler(
  readCpu: () => Record<string, number>,
  readChildren: () => Record<string, number | null> = () => ({}),
): IdleSpinSampler {
  return {
    liveCliChildren(targets) {
      const children = readChildren();
      // Default: a childless CLI (an idle TRAE with no background task).
      return new Map(targets.map(t => [t.sessionId, t.sessionId in children ? children[t.sessionId] : 0] as const));
    },
    async sample(targets): Promise<IdleSpinSample> {
      const cpu = readCpu();
      const sessions = new Map();
      for (const target of targets) {
        if (cpu[target.sessionId] === undefined) continue;
        sessions.set(target.sessionId, {
          sessionId: target.sessionId,
          cpuPercent: cpu[target.sessionId],
          pids: 3,
          confidence: 'attestation' as const,
        });
      }
      return {
        supported: true,
        sampledAt: now,
        cpuCount: 32,
        hostCpuPct: 50,
        sessions,
        invalid: new Map(),
      };
    },
    reset() { /* no-op */ },
  };
}

function config(overrides: Record<string, unknown> = {}) {
  return resolveIdleSpinSuspendConfig({
    cpuPercent: 20,
    consecutiveSamples: 2,
    minIdleMinutes: 5,
    maxSuspendsPerSample: 8,
    ...overrides,
  });
}

beforeEach(() => {
  __testOnly_resetBotTurnMutationGates();
  __testOnly_setSuspendBackingVerifier(() => true);
});
afterEach(() => {
  __testOnly_setSuspendBackingVerifier();
});

describe('idle-spin detector', () => {
  it('reads shared PID markers only when a reclaim candidate needs marker attribution', async () => {
    const attested = makeDs('attested');
    const sessions = new Map([['attested', attested]]);
    const markers = new Map([[6000, { sessionId: 'fallback', procStart: '456' }]]);
    const readMarkers = vi.fn(() => markers);
    const sampler = fakeSampler(() => ({ attested: 60, fallback: 60 }), () => ({ attested: 1, fallback: 1 }));
    const sample = vi.spyOn(sampler, 'sample');
    const children = vi.spyOn(sampler, 'liveCliChildren');
    const detector = createIdleSpinDetector({
      larkAppId: 'cli_test',
      activeSessions: sessions,
      sampler,
      readMarkers,
      observeInstall: () => ({ state: 'current' }),
      now: () => now,
    });
    const settings = config({ consecutiveSamples: 1 });

    expect((await detector.tick(settings)).busyChildren).toBe(1);
    expect(await detector.reclaimHostPressure(settings)).toBe(0);
    expect(readMarkers).not.toHaveBeenCalled();
    expect(sample.mock.lastCall?.[1]).toBeUndefined();
    expect(children.mock.calls.map(([, value]) => value)).toEqual([undefined, undefined]);

    sessions.set('fallback', makeDs('fallback', { localProcessAttestation: undefined }));
    children.mockClear();
    expect((await detector.tick(settings)).busyChildren).toBe(2);
    expect(await detector.reclaimHostPressure(settings)).toBe(0);
    expect(readMarkers).toHaveBeenCalledTimes(2);
    expect(sample.mock.lastCall?.[1]).toBe(markers);
    expect(children.mock.calls.map(([, value]) => value)).toEqual([markers, markers]);
  });

  it('suspends a traex session after consecutive over-threshold idle samples', async () => {
    const ds = makeDs('spin');
    const sessions = new Map([['spin', ds]]);
    const cpu = { spin: 60 };
    const detector = createIdleSpinDetector({
      larkAppId: 'cli_test',
      activeSessions: sessions,
      defaultCliId: 'traex',
      sampler: fakeSampler(() => cpu),
      observeInstall: () => ({ state: 'current' }),
      now: () => now,
    });

    const first = await detector.tick(config());
    expect(first.overThreshold).toBe(0);
    expect(ds.worker).not.toBeNull();

    const second = await detector.tick(config());
    expect(second.suspended).toBe(1);
    expect(ds.worker).toBeNull();
    expect(ds.session.status).toBe('active');
    expect(ds.session.suspendedColdResume).toBe(true);
    expect(ds.idleSinceAt).toBeUndefined();
  });

  it('never suspends a busy session even at high CPU', async () => {
    const ds = makeDs('busy', { lastScreenStatus: 'working' });
    const sessions = new Map([['busy', ds]]);
    const detector = createIdleSpinDetector({
      larkAppId: 'cli_test',
      activeSessions: sessions,
      defaultCliId: 'traex',
      sampler: fakeSampler(() => ({ busy: 200 })),
      observeInstall: () => ({ state: 'current' }),
      now: () => now,
    });
    for (let i = 0; i < 4; i++) await detector.tick(config());
    expect(ds.worker).not.toBeNull();
  });

  it('resets the streak when one sample drops below the threshold', async () => {
    const ds = makeDs('flap');
    const sessions = new Map([['flap', ds]]);
    let cpu = 60;
    const detector = createIdleSpinDetector({
      larkAppId: 'cli_test',
      activeSessions: sessions,
      defaultCliId: 'traex',
      sampler: fakeSampler(() => ({ flap: cpu })),
      observeInstall: () => ({ state: 'current' }),
      now: () => now,
    });
    await detector.tick(config());
    cpu = 5;
    await detector.tick(config());
    expect(detector.streaks().get('flap')).toBeUndefined();
    cpu = 60;
    await detector.tick(config());
    expect(ds.worker).not.toBeNull(); // needs 2 consecutive again
    await detector.tick(config());
    expect(ds.worker).toBeNull();
  });

  it.each([
    ['background task', (d: any) => { d.backgroundTaskCount = 1; }],
    ['pending raw input', (d: any) => { d.pendingRawInput = '/goal'; }],
    ['pending follow-up', (d: any) => { d.pendingFollowUps = ['x']; }],
    ['agent attention', (d: any) => { d.agentAttention = { kind: 'decision', reason: 'pick', at: now }; }],
    ['usage limit', (d: any) => { d.usageLimit = { kind: 'rate_limited' }; }],
    ['final delivery', (d: any) => { d.finalOutputDeliveriesInFlight = new Set([Promise.resolve()]); }],
    ['accepted input', (d: any) => {
      d.acceptedInputTurns = new Map([['t', { workerGeneration: 1, turnId: 't', phase: 'native-submit', at: now }]]);
    }],
    ['activation pending', (d: any) => { d.session.queuedActivationPending = true; }],
    ['activation tail', (d: any) => { d.session.queuedActivationTail = [{ turnId: 't' }]; }],
    ['initial start', (d: any) => { d.initialStartPending = true; }],
    ['deferred schedule run', (d: any) => {
      d.session.deferredScheduleRun = { taskId: 'task', turnId: 'turn', routingAnchor: 'a', createdAt: 'x' };
    }],
    ['deferred schedule undelivered', (d: any) => { d.deferredScheduleUndeliveredTurnId = 't'; }],
    ['deferred schedule unconfirmed', (d: any) => { d.deferredScheduleUnconfirmedTurnId = 't'; }],
    ['prompt cache keepalive', (d: any) => { d.promptCacheKeepalive = { pings: 1, idleSinceAt: now }; }],
    ['idle auto compact arm', (d: any) => { d.idleAutoCompactArm = { at: now, busy: false }; }],
    ['pending suspend', (d: any) => { d.pendingSuspendReason = 'manual'; }],
  ] as const)('fails closed for %s', async (_label, mutate) => {
    const ds = makeDs('guarded');
    mutate(ds);
    const sessions = new Map([['guarded', ds]]);
    const detector = createIdleSpinDetector({
      larkAppId: 'cli_test',
      activeSessions: sessions,
      defaultCliId: 'traex',
      sampler: fakeSampler(() => ({ guarded: 200 })),
      observeInstall: () => ({ state: 'current' }),
      now: () => now,
    });
    for (let i = 0; i < 3; i++) await detector.tick(config());
    expect(ds.worker).not.toBeNull();
  });

  it('skips pty sessions (non-resumable backend) even at high CPU', async () => {
    const ds = makeDs('pty', { initConfig: { backendType: 'pty', cliId: 'traex' } });
    const sessions = new Map([['pty', ds]]);
    const detector = createIdleSpinDetector({
      larkAppId: 'cli_test',
      activeSessions: sessions,
      defaultCliId: 'traex',
      sampler: fakeSampler(() => ({ pty: 200 })),
      observeInstall: () => ({ state: 'current' }),
      now: () => now,
    });
    for (let i = 0; i < 3; i++) await detector.tick(config());
    expect(ds.worker).not.toBeNull();
  });

  it('does not touch non-traex CLIs by default, but honours an explicit opt-in', async () => {
    const ds = makeDs('claude', {
      session: { cliId: 'claude-code' },
      initConfig: { backendType: 'tmux', cliId: 'claude-code' },
    });
    const sessions = new Map([['claude', ds]]);
    const sampler = fakeSampler(() => ({ claude: 200 }));
    const base = {
      larkAppId: 'cli_test',
      activeSessions: sessions,
      defaultCliId: 'claude-code' as const,
      sampler,
      observeInstall: () => ({ state: 'current' }),
      now: () => now,
    };
    const defaultDetector = createIdleSpinDetector(base);
    for (let i = 0; i < 3; i++) await defaultDetector.tick(config());
    expect(ds.worker).not.toBeNull();

    const optIn = createIdleSpinDetector(base);
    for (let i = 0; i < 2; i++) await optIn.tick(config({ cliIds: ['claude-code'] }));
    expect(ds.worker).toBeNull();
  });

  it('fails closed when the traex install is stale or identity is unknown', async () => {
    for (const state of ['stale', 'unknown']) {
      const ds = makeDs(`install-${state}`);
      const sessions = new Map([[`install-${state}`, ds]]);
      const detector = createIdleSpinDetector({
        larkAppId: 'cli_test',
        activeSessions: sessions,
        defaultCliId: 'traex',
        sampler: fakeSampler(() => ({ [`install-${state}`]: 200 })),
        observeInstall: () => ({ state }),
        now: () => now,
      });
      for (let i = 0; i < 3; i++) await detector.tick(config());
      expect(ds.worker).not.toBeNull();
    }
  });

  it('detects a restored idle session with no idleSinceAt (conservative activity clock)', async () => {
    const ds = makeDs('restored');
    ds.idleSinceAt = undefined;
    const sessions = new Map([['restored', ds]]);
    const detector = createIdleSpinDetector({
      larkAppId: 'cli_test',
      activeSessions: sessions,
      defaultCliId: 'traex',
      sampler: fakeSampler(() => ({ restored: 200 })),
      observeInstall: () => ({ state: 'current' }),
      now: () => now,
    });
    for (let i = 0; i < 2; i++) await detector.tick(config());
    expect(ds.worker).toBeNull();
  });

  it('keeps streaks and retries when the mutation gate is busy', async () => {
    // The gate checks its 1ms budget against Date.now() after an await, so on the
    // wall clock a >1ms event-loop hop timed out even the uncontended retry
    // (#3328). Freeze only Date.now: the held admission still exhausts the budget
    // through the gate's real setTimeout, and the retry no longer races the clock.
    // (Not vi.useFakeTimers({ toFake: ['Date'] }): bun fakes setTimeout as well,
    // so the first tick's drain timeout would never fire on the bun-test leg.)
    const frozenNow = Date.now();
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(frozenNow);
    try {
      const ds = makeDs('gated');
      const sessions = new Map([['gated', ds]]);
      const detector = createIdleSpinDetector({
        larkAppId: 'cli_gate',
        activeSessions: sessions,
        defaultCliId: 'traex',
        sampler: fakeSampler(() => ({ gated: 200 })),
        observeInstall: () => ({ state: 'current' }),
        now: () => now,
        mutationAcquireTimeoutMs: 1,
      });
      const { withBotTurnAdmission } = await import('../src/core/bot-turn-mutation-gate.js');
      let release!: () => void;
      let started!: () => void;
      const admitted = new Promise<void>(resolve => { started = resolve; });
      const admission = withBotTurnAdmission('cli_gate', async () => {
        started();
        await new Promise<void>(resolve => { release = resolve; });
      });
      await admitted;

      const first = await detector.tick(config({ consecutiveSamples: 1 }));
      expect(first.gateBusy).toBe(true);
      expect(ds.worker).not.toBeNull();
      expect(detector.streaks().get('gated')).toBe(1);

      release();
      await admission;
      const second = await detector.tick(config({ consecutiveSamples: 1 }));
      expect(second.suspended).toBe(1);
      expect(ds.worker).toBeNull();
    } finally {
      dateNow.mockRestore();
    }
  });

  it('resets the streak when the worker generation changes (crash/re-fork)', async () => {
    const ds = makeDs('gen');
    const sessions = new Map([['gen', ds]]);
    const detector = createIdleSpinDetector({
      larkAppId: 'cli_test',
      activeSessions: sessions,
      defaultCliId: 'traex',
      sampler: fakeSampler(() => ({ gen: 200 })),
      observeInstall: () => ({ state: 'current' }),
      now: () => now,
    });
    await detector.tick(config());
    expect(detector.streaks().get('gen')).toBe(1);
    ds.workerGeneration = 2;
    ds.localProcessAttestation.workerGeneration = 2;
    await detector.tick(config());
    expect(detector.streaks().get('gen')).toBe(1);
    expect(ds.worker).not.toBeNull();
    await detector.tick(config());
    expect(ds.worker).toBeNull();
  });

  it('clears streaks on an unsupported sample instead of treating it as calm', async () => {
    const ds = makeDs('unsupported');
    const sessions = new Map([['unsupported', ds]]);
    let supported = true;
    const sampler: IdleSpinSampler = {
      async sample(targets) {
        if (!supported) {
          return {
            supported: false, sampledAt: now, cpuCount: 32, hostCpuPct: 0,
            sessions: new Map(), invalid: new Map(),
          };
        }
        return {
          supported: true, sampledAt: now, cpuCount: 32, hostCpuPct: 50,
          sessions: new Map(targets.map(t => [t.sessionId, {
            sessionId: t.sessionId, cpuPercent: 200, pids: 1, confidence: 'attestation' as const,
          }])),
          invalid: new Map(),
        };
      },
      liveCliChildren: targets => new Map(targets.map(t => [t.sessionId, 0] as const)),
      reset() { /* no-op */ },
    };
    const detector = createIdleSpinDetector({
      larkAppId: 'cli_test',
      activeSessions: sessions,
      defaultCliId: 'traex',
      sampler,
      observeInstall: () => ({ state: 'current' }),
      now: () => now,
    });
    await detector.tick(config());
    expect(detector.streaks().get('unsupported')).toBe(1);
    supported = false;
    await detector.tick(config());
    expect(detector.streaks().size).toBe(0);
  });

  it('does not suspend when shutdown starts while the sample is in flight', async () => {
    const ds = makeDs('abort');
    const sessions = new Map([['abort', ds]]);
    let aborted = false;
    const detector = createIdleSpinDetector({
      larkAppId: 'cli_test',
      activeSessions: sessions,
      defaultCliId: 'traex',
      sampler: fakeSampler(() => ({ abort: 200 })),
      observeInstall: () => ({ state: 'current' }),
      now: () => now,
      shouldAbort: () => aborted,
    });
    await detector.tick(config());
    aborted = true;
    await detector.tick(config());
    expect(ds.worker).not.toBeNull();
  });

  it('does nothing when the config is disabled', async () => {
    const ds = makeDs('off');
    const sessions = new Map([['off', ds]]);
    const detector = createIdleSpinDetector({
      larkAppId: 'cli_test',
      activeSessions: sessions,
      defaultCliId: 'traex',
      sampler: fakeSampler(() => ({ off: 200 })),
      observeInstall: () => ({ state: 'current' }),
      now: () => now,
    });
    for (let i = 0; i < 3; i++) await detector.tick(config({ enabled: false }));
    expect(ds.worker).not.toBeNull();
  });

  it('resets streaks when the detection config changes', async () => {
    const ds = makeDs('reload');
    const sessions = new Map([['reload', ds]]);
    const detector = createIdleSpinDetector({
      larkAppId: 'cli_test',
      activeSessions: sessions,
      defaultCliId: 'traex',
      sampler: fakeSampler(() => ({ reload: 200 })),
      observeInstall: () => ({ state: 'current' }),
      now: () => now,
    });
    await detector.tick(config({ consecutiveSamples: 3 }));
    expect(detector.streaks().get('reload')).toBe(1);
    // A threshold change is a new policy; the old streak must not carry over.
    await detector.tick(config({ consecutiveSamples: 3, cpuPercent: 30 }));
    expect(detector.streaks().get('reload')).toBe(1);
    expect(ds.worker).not.toBeNull();
  });

  it('only reclaims sessions in this daemon map (multi-bot isolation)', async () => {
    const own = makeDs('own');
    const other = makeDs('other');
    const ownMap = new Map([['own', own]]);
    const otherMap = new Map([['other', other]]);
    const sampler = fakeSampler(() => ({ own: 200, other: 200 }));
    const detectorA = createIdleSpinDetector({
      larkAppId: 'cli_a',
      activeSessions: ownMap,
      defaultCliId: 'traex',
      sampler,
      observeInstall: () => ({ state: 'current' }),
      now: () => now,
    });
    const detectorB = createIdleSpinDetector({
      larkAppId: 'cli_b',
      activeSessions: otherMap,
      defaultCliId: 'traex',
      sampler,
      observeInstall: () => ({ state: 'current' }),
      now: () => now,
    });
    for (let i = 0; i < 2; i++) {
      await detectorA.tick(config());
      await detectorB.tick(config());
    }
    expect(own.worker).toBeNull();
    expect(other.worker).toBeNull();
    // Each detector only ever saw its own map.
    expect(detectorA.streaks().has('other')).toBe(false);
    expect(detectorB.streaks().has('own')).toBe(false);
  });

  it('does not park a spinning CLI that still has a live child (background task), then needs a fresh streak', async () => {
    // TRAE `background_shell` tasks stay children of the traex process after
    // the turn ends; the screen is idle and TRAE reports no background-task
    // count, so only the process tree shows the work a suspend would kill.
    const ds = makeDs('bg');
    const sessions = new Map([['bg', ds]]);
    const children: Record<string, number | null> = { bg: 1 };
    const detector = createIdleSpinDetector({
      larkAppId: 'cli_test',
      activeSessions: sessions,
      defaultCliId: 'traex',
      sampler: fakeSampler(() => ({ bg: 200 }), () => children),
      observeInstall: () => ({ state: 'current' }),
      now: () => now,
    });
    await detector.tick(config());
    const vetoed = await detector.tick(config());
    expect(vetoed.busyChildren).toBe(1);
    expect(vetoed.suspended).toBe(0);
    expect(ds.worker).not.toBeNull();
    expect(detector.streaks().has('bg')).toBe(false);

    children.bg = 0; // the background task finished
    const fresh = await detector.tick(config());
    expect(fresh.suspended).toBe(0);
    expect(ds.worker).not.toBeNull();
    const parked = await detector.tick(config());
    expect(parked.suspended).toBe(1);
    expect(ds.worker).toBeNull();
  });

  it('fails closed when the CLI children cannot be read', async () => {
    const ds = makeDs('unreadable');
    const sessions = new Map([['unreadable', ds]]);
    const detector = createIdleSpinDetector({
      larkAppId: 'cli_test',
      activeSessions: sessions,
      defaultCliId: 'traex',
      sampler: fakeSampler(() => ({ unreadable: 200 }), () => ({ unreadable: null })),
      observeInstall: () => ({ state: 'current' }),
      now: () => now,
    });
    for (let i = 0; i < 4; i++) await detector.tick(config());
    expect(ds.worker).not.toBeNull();
  });

  it.each([
    ['idle spin', 1], ['idle spin', null], ['idle spin', 0],
    ['host pressure', 1], ['host pressure', null], ['host pressure', 0],
  ] as const)('revalidates %s after the bot admission drains (live children %s)', async (policy, lateChildren) => {
    const ds = makeDs('gate-child');
    const originalWorker = ds.worker;
    let childCount: number | null = 0;
    let childChecks = 0;
    let checked!: () => void;
    const initialCheck = new Promise<void>(resolve => { checked = resolve; });
    const detector = createIdleSpinDetector({
      larkAppId: ds.larkAppId,
      activeSessions: new Map([['gate-child', ds]]),
      defaultCliId: 'traex',
      sampler: fakeSampler(() => ({ 'gate-child': 200 }), () => {
        childChecks++;
        checked();
        return { 'gate-child': childCount };
      }),
      observeInstall: () => ({ state: 'current' }),
      now: () => now,
    });
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    const admission = withBotTurnAdmission(ds.larkAppId, async () => {
      enter();
      await held;
    });
    const resolved = config({ consecutiveSamples: 1 });
    await entered;
    const reclaims = policy === 'idle spin'
      ? detector.tick(resolved).then(result => result.suspended)
      : detector.reclaimHostPressure(resolved);
    try {
      await initialCheck;
      // Native work changes while the same idle Worker and CLI birth remain.
      childCount = lateChildren;
      expect(ds.worker).toBe(originalWorker);
    } finally { release(); }
    await admission;
    expect(await reclaims).toBe(lateChildren === 0 ? 1 : 0);
    expect(ds.worker).toBe(lateChildren === 0 ? null : originalWorker);
    expect(detector.streaks().has('gate-child')).toBe(false);
    expect(childChecks).toBe(2);
  });

  it.each([1, 0])('checks native children again after a primary suspend intent is flushed (%s children)', async lateChildren => {
    const ds = makeDs('primary-child', {
      larkAppId: `cli_primary_idle_spin_child_${lateChildren}`, initConfig: { sessionContract: {} },
    });
    const originalWorker = ds.worker;
    const controller = controllerForSession(ds, true)!;
    const { worker } = controller.bindWorker(ds.workerGeneration);
    controller.reserveBinding('binding', worker);
    controller.bindRuntime('binding', worker, { backend: 'tmux', physicalId: '5000:123', proof: 'process_start' });
    controller.store.apply(controller.ref, { type: 'worker_online', worker });
    registerSessionContractPrimary(ds.larkAppId, {} as Parameters<typeof registerSessionContractPrimary>[1], () => {});
    const allowFlush = Promise.withResolvers<void>();
    const flush = vi.spyOn(controller, 'flushPrimary')
      .mockImplementationOnce(() => allowFlush.promise)
      .mockImplementationOnce(async () => {});
    let childCount = 0;
    const detector = createIdleSpinDetector({
      larkAppId: ds.larkAppId,
      activeSessions: new Map([['primary-child', ds]]),
      defaultCliId: 'traex',
      sampler: fakeSampler(() => ({ 'primary-child': 200 }), () => ({ 'primary-child': childCount })),
      observeInstall: () => ({ state: 'current' }),
      now: () => now,
    });
    try {
      const initial = await detector.tick(config({ consecutiveSamples: 1 }));
      expect(initial.suspended).toBe(0);
      expect(flush).toHaveBeenCalledTimes(1);
      const operationId = controller.operation()!.operationId;
      childCount = lateChildren;
      allowFlush.resolve();
      await vi.waitFor(() => expect(flush).toHaveBeenCalledTimes(2));
      expect(controller.operation(operationId)?.phase).toBe(lateChildren ? 'failed_before_effect' : 'confirmed');
      expect(ds.worker).toBe(lateChildren ? originalWorker : null);
    } finally {
      allowFlush.resolve();
      flush.mockRestore();
    }
  });

  it('counts a confirmed primary reclaim before starting cooldown and leaves turn admission open while flushing', async () => {
    const appId = 'cli_primary_idle_pressure_count';
    const sessions = new Map(['first', 'second'].map(sessionId => {
      const ds = makeDs(sessionId, { larkAppId: appId, initConfig: { sessionContract: {} } });
      const controller = controllerForSession(ds, true)!;
      const { worker } = controller.bindWorker(ds.workerGeneration);
      controller.reserveBinding(sessionId, worker);
      controller.bindRuntime(sessionId, worker, { backend: 'tmux', physicalId: sessionId, proof: 'opaque' });
      controller.store.apply(controller.ref, { type: 'worker_online', worker });
      return [sessionId, ds] as const;
    }));
    registerSessionContractPrimary(appId, {} as Parameters<typeof registerSessionContractPrimary>[1], () => {});
    const allowFlush = Promise.withResolvers<void>();
    const allowResultFlush = Promise.withResolvers<void>();
    const firstFlush = vi.spyOn(controllerForSession(sessions.get('first')!)!, 'flushPrimary')
      .mockImplementationOnce(() => allowFlush.promise)
      .mockImplementationOnce(() => allowResultFlush.promise)
      .mockImplementation(async () => {});
    const secondFlush = vi.spyOn(controllerForSession(sessions.get('second')!)!, 'flushPrimary').mockImplementation(async () => {});
    const detector = createIdleSpinDetector({ larkAppId: appId, activeSessions: sessions, defaultCliId: 'traex',
      sampler: fakeSampler(() => ({})), observeInstall: () => ({ state: 'current' }), now: () => now });
    const resolved = config({ hostPressure: { afterSamples: 1, maxSuspendsPerPass: 1 } });
    const tick = (state: typeof INITIAL_HOST_PRESSURE_STATE, at: number) => runHostPressureTick({
      state, now: at, config: resolved.hostPressure, baseThresholds: computeOverloadThresholds({ cpuCount: 32 }),
      reading: { load15: 60, cpuPct: 95, memTotalBytes: 100, memFreeBytes: 50 },
      reclaim: () => detector.reclaimHostPressure(resolved),
    });
    try {
      const first = tick(INITIAL_HOST_PRESSURE_STATE, now);
      const settled = vi.fn();
      void first.then(settled);
      await vi.waitFor(() => expect(firstFlush).toHaveBeenCalledOnce());
      expect(await withBotTurnAdmission(appId, () => 'admitted')).toBe('admitted');
      expect(sessions.get('first')!.worker).not.toBeNull();
      allowFlush.resolve();
      await vi.waitFor(() => expect(firstFlush).toHaveBeenCalledTimes(2));
      expect(await withBotTurnAdmission(appId, () => 'admitted')).toBe('admitted');
      expect(settled).not.toHaveBeenCalled();
      allowResultFlush.resolve();
      const firstResult = await first;
      expect(firstResult.reclaimed).toBe(1);
      expect(firstResult.state.cooldownUntil).toBe(0);
      expect(sessions.get('first')!.worker).toBeNull();
      expect(sessions.get('second')!.worker).not.toBeNull();
      expect((await tick(firstResult.state, now + 30_000)).reclaimed).toBe(1);
      expect(sessions.get('second')!.worker).toBeNull();
    } finally {
      allowFlush.resolve();
      allowResultFlush.resolve();
      firstFlush.mockRestore();
      secondFlush.mockRestore();
    }
  });

  it.each([
    { origin: 'host-pressure', outcome: 'confirmed' },
    { origin: 'host-pressure', outcome: 'failed_before_effect' },
    { origin: 'idle-spin', outcome: 'failed_before_effect' },
  ])('keeps pressure reclaim armed for $origin until the late $outcome result', async ({ origin, outcome }) => {
    const appId = `cli_primary_idle_pressure_timeout_${origin}_${outcome}`;
    const ds = makeDs('pressure-timeout', { larkAppId: appId, initConfig: { sessionContract: {} } });
    const workerBefore = ds.worker;
    const controller = controllerForSession(ds, true)!;
    const { worker } = controller.bindWorker(ds.workerGeneration);
    controller.reserveBinding('binding', worker);
    controller.bindRuntime('binding', worker, { backend: 'tmux', physicalId: 'timeout-runtime', proof: 'opaque' });
    controller.store.apply(controller.ref, { type: 'worker_online', worker });
    registerSessionContractPrimary(appId, {} as Parameters<typeof registerSessionContractPrimary>[1], () => {});
    const allowFlush = Promise.withResolvers<void>();
    const flush = vi.spyOn(controller, 'flushPrimary').mockImplementationOnce(() => allowFlush.promise).mockImplementation(async () => {});
    let liveChildren = 0;
    const detector = createIdleSpinDetector({ larkAppId: appId, activeSessions: new Map([['pressure-timeout', ds]]),
      defaultCliId: 'traex', sampler: fakeSampler(() => ({ 'pressure-timeout': 60 }), () => ({ 'pressure-timeout': liveChildren })),
      observeInstall: () => ({ state: 'current' }), now: () => now });
    const resolved = config({ consecutiveSamples: 1, hostPressure: { afterSamples: 1, maxSuspendsPerPass: 1 } });
    const tick = (state: typeof INITIAL_HOST_PRESSURE_STATE, at: number) => runHostPressureTick({ state, now: at, config: resolved.hostPressure,
      baseThresholds: computeOverloadThresholds({ cpuCount: 32 }),
      reading: { load15: 60, cpuPct: 95, memTotalBytes: 100, memFreeBytes: 50 },
      reclaim: () => detector.reclaimHostPressure(resolved) });
    try {
      if (origin === 'idle-spin') {
        expect((await detector.tick(resolved)).suspended).toBe(0);
        expect(flush).toHaveBeenCalledOnce();
      }
      const result = await tick(INITIAL_HOST_PRESSURE_STATE, now);
      expect(result.reclaimed).toBeNull();
      expect(result.state.cooldownUntil).toBe(0);
      expect(await withBotTurnAdmission(appId, () => 'admitted')).toBe('admitted');
      expect(await tick(result.state, now + 30_000)).toMatchObject({ reclaimed: null, state: { cooldownUntil: 0 } });
      const operationId = controller.operation()!.operationId;
      liveChildren = outcome === 'confirmed' ? 0 : 1;
      allowFlush.resolve();
      await vi.waitFor(() => expect(flush).toHaveBeenCalledTimes(2));
      expect(controller.operation(operationId)?.phase).toBe(outcome);
      expect(ds.worker).toBe(outcome === 'confirmed' ? null : workerBefore);
      const afterOutcome = now + 60_000;
      expect(await tick(result.state, afterOutcome)).toMatchObject({
        reclaimed: 0,
        state: { cooldownUntil: afterOutcome + resolved.hostPressure.cooldownMinutes * 60_000 },
      });
    } finally {
      allowFlush.resolve();
      flush.mockRestore();
    }
  });

  it('starts the normal cooldown when a synchronous suspend actually declines', async () => {
    const ds = makeDs('pressure-refused');
    const worker = ds.worker;
    __testOnly_setSuspendBackingVerifier(() => false);
    const detector = createIdleSpinDetector({ larkAppId: ds.larkAppId, activeSessions: new Map([['pressure-refused', ds]]),
      defaultCliId: 'traex', sampler: fakeSampler(() => ({})), observeInstall: () => ({ state: 'current' }), now: () => now });
    const resolved = config({ hostPressure: { afterSamples: 1 } });
    expect(await runHostPressureTick({ state: INITIAL_HOST_PRESSURE_STATE, now, config: resolved.hostPressure,
      baseThresholds: computeOverloadThresholds({ cpuCount: 32 }),
      reading: { load15: 60, cpuPct: 95, memTotalBytes: 100, memFreeBytes: 50 },
      reclaim: () => detector.reclaimHostPressure(resolved) }))
      .toMatchObject({ reclaimed: 0, state: { cooldownUntil: now + 10 * 60_000 } });
    expect(ds.worker).toBe(worker);
  });

  it('allows an explicit mutation holder to join a primary pressure suspend already in flight', async () => {
    const appId = 'cli_primary_idle_pressure_join';
    const ds = makeDs('pressure-join', { larkAppId: appId, initConfig: { sessionContract: {} } });
    const controller = controllerForSession(ds, true)!;
    const { worker } = controller.bindWorker(ds.workerGeneration);
    controller.reserveBinding('binding', worker);
    controller.bindRuntime('binding', worker, { backend: 'tmux', physicalId: 'join-runtime', proof: 'opaque' });
    controller.store.apply(controller.ref, { type: 'worker_online', worker });
    registerSessionContractPrimary(appId, {} as Parameters<typeof registerSessionContractPrimary>[1], () => {});
    const intent = Promise.withResolvers<void>();
    const joined = Promise.withResolvers<void>();
    const flush = vi.spyOn(controller, 'flushPrimary').mockImplementationOnce(() => intent.promise).mockImplementation(async () => {});
    const detector = createIdleSpinDetector({ larkAppId: appId, activeSessions: new Map([['pressure-join', ds]]),
      defaultCliId: 'traex', sampler: fakeSampler(() => ({})), observeInstall: () => ({ state: 'current' }), now: () => now });
    try {
      const reclaim = detector.reclaimHostPressure(config());
      await vi.waitFor(() => expect(flush).toHaveBeenCalledOnce());
      const explicit = withBotTurnMutation(appId, () => {
        joined.resolve();
        return suspendWorkerAsync(ds, 'manual_suspend');
      });
      await joined.promise;
      intent.resolve();
      expect(await explicit).toBe(true);
      expect(await reclaim).toBe(1);
      expect(ds.worker).toBeNull();
    } finally {
      intent.resolve();
      flush.mockRestore();
    }
  });

  it('keeps host pressure armed while a cap/TTL primary suspend is pending, then reclaims a new candidate', async () => {
    const appId = 'cli_primary_cap_pressure_pending';
    const x = makeDs('cap-x', { larkAppId: appId, initConfig: { sessionContract: {} } });
    const busy = makeDs('cap-busy', {
      larkAppId: appId,
      lastScreenStatus: 'working',
      lastMessageAt: now,
      spawnedAt: now,
      session: { lastMessageAt: new Date(now).toISOString() },
    });
    const sessions = new Map([['x', x], ['busy', busy]]);
    const controllerX = controllerForSession(x, true)!;
    const workerX = controllerX.bindWorker(x.workerGeneration).worker;
    controllerX.reserveBinding('binding', workerX);
    controllerX.bindRuntime('binding', workerX, { backend: 'tmux', physicalId: 'cap-x-runtime', proof: 'opaque' });
    controllerX.store.apply(controllerX.ref, { type: 'worker_online', worker: workerX });

    const y = makeDs('cap-y', { larkAppId: appId, initConfig: { sessionContract: {} } });
    const controllerY = controllerForSession(y, true)!;
    const workerY = controllerY.bindWorker(y.workerGeneration).worker;
    controllerY.reserveBinding('binding', workerY);
    controllerY.bindRuntime('binding', workerY, { backend: 'tmux', physicalId: 'cap-y-runtime', proof: 'opaque' });
    controllerY.store.apply(controllerY.ref, { type: 'worker_online', worker: workerY });
    registerSessionContractPrimary(appId, {} as Parameters<typeof registerSessionContractPrimary>[1], () => {});

    const allowXFlush = Promise.withResolvers<void>();
    const xFlush = vi.spyOn(controllerX, 'flushPrimary')
      .mockImplementationOnce(() => allowXFlush.promise)
      .mockImplementation(async () => {});
    const yFlush = vi.spyOn(controllerY, 'flushPrimary').mockImplementation(async () => {});
    const detector = createIdleSpinDetector({ larkAppId: appId, activeSessions: sessions,
      defaultCliId: 'traex', sampler: fakeSampler(() => ({})), observeInstall: () => ({ state: 'current' }), now: () => now });
    const resolved = config({ hostPressure: { afterSamples: 1, maxSuspendsPerPass: 1 } });
    const tick = (state: typeof INITIAL_HOST_PRESSURE_STATE, at: number) => runHostPressureTick({
      state, now: at, config: resolved.hostPressure, baseThresholds: computeOverloadThresholds({ cpuCount: 32 }),
      reading: { load15: 60, cpuPct: 95, memTotalBytes: 100, memFreeBytes: 50 },
      reclaim: () => detector.reclaimHostPressure(resolved),
    });
    let xConfirmation: Promise<boolean> | undefined;
    try {
      expect(hasPendingPrimarySuspendForBot(appId)).toBe(false);
      expect(await sweepIdleWorkersAfterTurnDrain(appId, sessions, { maxLiveWorkers: 1, now })).toEqual([]);
      expect(xFlush).toHaveBeenCalledOnce();
      expect(x.worker).not.toBeNull();
      expect(x.workerReady).toBe(false);
      expect(hasPendingPrimarySuspendForBot(appId)).toBe(true);

      // An explicit holder joins the existing confirmation without scheduling
      // another operation or another shared pending count.
      xConfirmation = suspendWorkerAsync(x, 'manual_suspend');
      expect(xFlush).toHaveBeenCalledOnce();
      const first = await tick(INITIAL_HOST_PRESSURE_STATE, now);
      expect(first).toMatchObject({ reclaimed: null, state: { cooldownUntil: 0 } });

      allowXFlush.resolve();
      await expect(xConfirmation).resolves.toBe(true);
      expect(xFlush).toHaveBeenCalledTimes(2);
      expect(x.worker).toBeNull();
      expect(hasPendingPrimarySuspendForBot(appId)).toBe(false);

      sessions.set('y', y);
      const second = await tick(first.state, now + 30_000);
      expect(second).toMatchObject({ reclaimed: 1, state: { cooldownUntil: 0 } });
      expect(y.worker).toBeNull();
      expect(busy.worker).not.toBeNull();
    } finally {
      if (xFlush.mock.calls.length > 0) xConfirmation ??= suspendWorkerAsync(x, 'manual_suspend');
      allowXFlush.resolve();
      await xConfirmation?.catch(() => {});
      xFlush.mockRestore();
      yFlush.mockRestore();
    }
  });

  it('releases the shared primary pending count when confirmation rejects', async () => {
    const appId = 'cli_primary_pressure_reject';
    const ds = makeDs('pressure-reject', { larkAppId: appId, initConfig: { sessionContract: {} } });
    const controller = controllerForSession(ds, true)!;
    const { worker } = controller.bindWorker(ds.workerGeneration);
    controller.reserveBinding('binding', worker);
    controller.bindRuntime('binding', worker, { backend: 'tmux', physicalId: 'reject-runtime', proof: 'opaque' });
    controller.store.apply(controller.ref, { type: 'worker_online', worker });
    registerSessionContractPrimary(appId, {} as Parameters<typeof registerSessionContractPrimary>[1], () => {});
    const flush = vi.spyOn(controller, 'flushPrimary').mockRejectedValueOnce(new Error('injected flush rejection'));
    const detector = createIdleSpinDetector({ larkAppId: appId, activeSessions: new Map([['pressure-reject', ds]]),
      defaultCliId: 'traex', sampler: fakeSampler(() => ({})), observeInstall: () => ({ state: 'current' }), now: () => now });
    try {
      await expect(detector.reclaimHostPressure(config())).resolves.toBeNull();
      expect(hasPendingPrimarySuspendForBot(appId)).toBe(false);
      await expect(detector.reclaimHostPressure(config())).resolves.toBe(0);
    } finally {
      flush.mockRestore();
    }
  });

  it('keeps the pressure episode armed when a Layer 1 confirmation lingers across a Layer 2 zero pass', async () => {
    // Overlap shape distinct from the timeout matrix: Layer 1's victim X has a
    // primary confirmation still pending (its active operation masks X from the
    // Layer 2 selector), while Layer 2's own candidate Y completes its 1s
    // confirmation window and settles confirmed-refused (a live child appears at
    // the effect-time recheck). The shared pending counter must still turn the
    // Layer 2 zero result into null instead of arming the 10-minute cooldown.
    const appId = 'cli_primary_idle_pressure_cross_layer';
    const x = makeDs('cross-x', { larkAppId: appId, initConfig: { sessionContract: {} } });
    const y = makeDs('cross-y', { larkAppId: appId, initConfig: { sessionContract: {} } });
    const controllerX = controllerForSession(x, true)!;
    const workerX = controllerX.bindWorker(x.workerGeneration).worker;
    controllerX.reserveBinding('binding', workerX);
    controllerX.bindRuntime('binding', workerX, { backend: 'tmux', physicalId: 'cross-x-runtime', proof: 'opaque' });
    controllerX.store.apply(controllerX.ref, { type: 'worker_online', worker: workerX });
    const controllerY = controllerForSession(y, true)!;
    const workerY = controllerY.bindWorker(y.workerGeneration).worker;
    controllerY.reserveBinding('binding', workerY);
    controllerY.bindRuntime('binding', workerY, { backend: 'tmux', physicalId: 'cross-y-runtime', proof: 'opaque' });
    controllerY.store.apply(controllerY.ref, { type: 'worker_online', worker: workerY });
    registerSessionContractPrimary(appId, {} as Parameters<typeof registerSessionContractPrimary>[1], () => {});

    const allowXFlush = Promise.withResolvers<void>();
    const xFlush = vi.spyOn(controllerX, 'flushPrimary')
      .mockImplementationOnce(() => allowXFlush.promise)
      .mockImplementation(async () => {});
    const yFlush = vi.spyOn(controllerY, 'flushPrimary').mockImplementation(async () => {});

    // Y is read three times: the Layer 2 candidate pre-filter and the
    // suspendWorker entry recheck must both see a childless Y (so the primary
    // intent is created); the effect-time recheck inside Y's nested primary
    // suspend then sees the child that appeared while the flush was in flight
    // (confirmed refusal).
    let yChildrenReads = 0;
    const sampler = fakeSampler(() => ({ 'cross-x': 60, 'cross-y': 0 }));
    vi.spyOn(sampler, 'liveCliChildren').mockImplementation(targets => new Map(targets.map(t => {
      if (t.sessionId !== 'cross-y') return [t.sessionId, 0] as const;
      yChildrenReads += 1;
      return [t.sessionId, yChildrenReads <= 2 ? 0 : 1] as const;
    })));
    const detector = createIdleSpinDetector({ larkAppId: appId, activeSessions: new Map([['cross-x', x], ['cross-y', y]]),
      defaultCliId: 'traex', sampler, observeInstall: () => ({ state: 'current' }), now: () => now });
    const resolved = config({ consecutiveSamples: 1, hostPressure: { afterSamples: 1, maxSuspendsPerPass: 4 } });
    try {
      // Layer 1 in the same sampling cycle victimizes only X (Y is below CPU threshold).
      expect((await detector.tick(resolved)).suspended).toBe(0);
      expect(x.worker).not.toBeNull();
      expect(xFlush).toHaveBeenCalledOnce();

      const result = await runHostPressureTick({
        state: INITIAL_HOST_PRESSURE_STATE, now, config: resolved.hostPressure,
        baseThresholds: computeOverloadThresholds({ cpuCount: 32 }),
        reading: { load15: 60, cpuPct: 95, memTotalBytes: 100, memFreeBytes: 50 },
        reclaim: () => detector.reclaimHostPressure(resolved),
      });
      expect(result.reclaimed).toBeNull();
      expect(result.state.cooldownUntil).toBe(0);
      expect(x.worker).not.toBeNull();
      expect(y.worker).not.toBeNull();
      expect(yFlush).toHaveBeenCalled();
    } finally {
      // Join X's existing operation so cleanup waits through the second flush;
      // restoring the spy before this settles would leak the real empty facade.
      const xConfirmation = xFlush.mock.calls.length > 0 ? suspendWorkerAsync(x, 'manual_suspend') : undefined;
      allowXFlush.resolve();
      await xConfirmation?.catch(() => {});
      xFlush.mockRestore();
      yFlush.mockRestore();
    }
  });

  it('host-pressure reclaim parks only the sessions Layer 1 may act on', async () => {
    const traex = makeDs('traex-idle');
    const claude = makeDs('claude-idle', {
      session: { cliId: 'claude-code' },
      initConfig: { backendType: 'tmux', cliId: 'claude-code' },
    });
    const stale = makeDs('traex-stale');
    const withTask = makeDs('traex-bg');
    const sessions = new Map([
      ['traex-idle', traex], ['claude-idle', claude], ['traex-stale', stale], ['traex-bg', withTask],
    ]);
    const detector = createIdleSpinDetector({
      larkAppId: 'cli_test',
      activeSessions: sessions,
      defaultCliId: 'traex',
      // No CPU at all: Layer 2 drops the per-session CPU bar, nothing else.
      sampler: fakeSampler(() => ({}), () => ({ 'traex-bg': 1 })),
      observeInstall: (ds: any) => ({ state: ds.session.sessionId === 'traex-stale' ? 'stale' : 'current' }),
      now: () => now,
    });

    expect(await detector.reclaimHostPressure(config())).toBe(1);
    expect(traex.worker).toBeNull();
    // Default `cliIds: ['traex']`: an idle Claude Code session is out of scope.
    expect(claude.worker).not.toBeNull();
    // Same identity and background-task guards as Layer 1.
    expect(stale.worker).not.toBeNull();
    expect(withTask.worker).not.toBeNull();

    // Explicit opt-in widens Layer 2 exactly like Layer 1.
    expect(await detector.reclaimHostPressure(config({ cliIds: ['traex', 'claude-code'] }))).toBe(1);
    expect(claude.worker).toBeNull();
    expect(await detector.reclaimHostPressure(config({ cliIds: [] }))).toBe(0);
  });

  it('host-pressure reclaim honours maxSuspendsPerPass', async () => {
    const sessions = new Map(['a', 'b', 'c'].map(id => [id, makeDs(id)] as const));
    const detector = createIdleSpinDetector({
      larkAppId: 'cli_test',
      activeSessions: sessions,
      defaultCliId: 'traex',
      sampler: fakeSampler(() => ({})),
      observeInstall: () => ({ state: 'current' }),
      now: () => now,
    });
    expect(await detector.reclaimHostPressure(config({ hostPressure: { maxSuspendsPerPass: 2 } }))).toBe(2);
    expect([...sessions.values()].filter(ds => ds.worker === null)).toHaveLength(2);
  });
});
