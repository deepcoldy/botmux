import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerBot } from '../src/bot-registry.js';
import {
  persistStreamCardState,
  restoreActiveSessions,
  resumeSession,
  takeOverDurableActiveRemoteSession,
} from '../src/core/session-manager.js';
import {
  armUsageLimitAfterRegistration,
  disarmUsageLimitRetryTimer,
} from '../src/core/usage-limit-rehydration.js';
import { activeSessionKey, sessionKey, type DaemonSession, type Session } from '../src/core/types.js';
import * as workerPool from '../src/core/worker-pool.js';
import * as sessionStore from '../src/services/session-store.js';

const hooks = vi.hoisted(() => ({
  active: false,
  order: [] as string[],
  registry: undefined as Map<string, DaemonSession> | undefined,
  persist: undefined as ((ds: DaemonSession) => void) | undefined,
  forkWorkerImpl: undefined as
    | ((...args: Parameters<typeof workerPool.forkWorker>) => boolean)
    | undefined,
  setActiveSessionSafeImpl: undefined as
    | ((map: Map<string, DaemonSession>, key: string, ds: DaemonSession) => Promise<unknown>)
    | undefined,
  setActiveSessionIfActiveImpl: undefined as
    | ((map: Map<string, DaemonSession>, key: string, ds: DaemonSession) => boolean)
    | undefined,
}));

function armRuntimeLimitTimer(ds: DaemonSession): void {
  if (!ds.usageLimit) return;
  if (ds.usageLimitRetryTimer) {
    clearTimeout(ds.usageLimitRetryTimer);
    ds.usageLimitRetryTimer = undefined;
  }
  ds.lastScreenStatus = 'limited';
  if (ds.usageLimit.retryReady || ds.usageLimit.retryAtMs <= Date.now()) {
    ds.usageLimit = { ...ds.usageLimit, retryReady: true };
    ds.usageLimitPersistPending = true;
    hooks.persist!(ds);
    ds.usageLimitPersistPending = false;
    return;
  }
  const delayMs = Math.min(0x7fffffff, Math.max(0, ds.usageLimit.retryAtMs - Date.now()));
  ds.usageLimitRetryTimer = setTimeout(() => {
    if (!ds.usageLimit) return;
    if (ds.usageLimit.retryAtMs > Date.now()) {
      armRuntimeLimitTimer(ds);
      return;
    }
    ds.usageLimit = { ...ds.usageLimit, retryReady: true };
    ds.usageLimitPersistPending = true;
    try {
      hooks.persist!(ds);
      ds.usageLimitPersistPending = false;
    } catch {
      scheduleFencedPersistRetry(ds);
    }
  }, delayMs);
}

function scheduleFencedPersistRetry(ds: DaemonSession): void {
  const sessionId = ds.session.sessionId;
  const attempt = (): void => {
    const owned = hooks.registry !== undefined
      && hooks.registry.get(activeSessionKey(ds)) === ds
      && ds.session.status === 'active'
      && ds.session.sessionId === sessionId;
    if (!owned) return;
    try {
      hooks.persist!(ds);
      ds.usageLimitPersistPending = false;
    } catch {
      setTimeout(attempt, 1_000);
    }
  };
  setTimeout(attempt, 1_000);
}

vi.mock('../src/core/worker-pool.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/worker-pool.js')>();
  return {
    ...actual,
    forkWorker: vi.fn((...args: Parameters<typeof actual.forkWorker>) => {
      if (!hooks.active) return actual.forkWorker(...args);
      hooks.order.push('forkWorker');
      if (hooks.forkWorkerImpl) return hooks.forkWorkerImpl(...args);
      return false;
    }),
    forkAdoptWorker: vi.fn((...args: Parameters<typeof actual.forkAdoptWorker>) => {
      if (!hooks.active) return actual.forkAdoptWorker(...args);
      hooks.order.push('forkAdoptWorker');
      return 'accepted' as const;
    }),
    killStalePids: vi.fn((...args: Parameters<typeof actual.killStalePids>) => {
      if (!hooks.active) return actual.killStalePids(...args);
    }),
    sweepDeadPidMarkers: vi.fn((...args: Parameters<typeof actual.sweepDeadPidMarkers>) => {
      if (!hooks.active) return actual.sweepDeadPidMarkers(...args);
    }),
    reconcileExecutionCapacityBeforeRestore: vi.fn((...args: Parameters<typeof actual.reconcileExecutionCapacityBeforeRestore>) => {
      if (!hooks.active) return actual.reconcileExecutionCapacityBeforeRestore(...args);
    }),
    resumeExecutionCapacityQueue: vi.fn((...args: Parameters<typeof actual.resumeExecutionCapacityQueue>) => {
      if (!hooks.active) return actual.resumeExecutionCapacityQueue(...args);
    }),
    ensureOrdinaryTurnRecoveryAttached: vi.fn((...args: Parameters<typeof actual.ensureOrdinaryTurnRecoveryAttached>) => {
      if (!hooks.active) return actual.ensureOrdinaryTurnRecoveryAttached(...args);
    }),
    resumeTurnNotices: vi.fn((...args: Parameters<typeof actual.resumeTurnNotices>) => {
      if (!hooks.active) return actual.resumeTurnNotices(...args);
    }),
    ensureReadonlyTaskContinuationAttached: vi.fn((...args: Parameters<typeof actual.ensureReadonlyTaskContinuationAttached>) => {
      if (!hooks.active) return actual.ensureReadonlyTaskContinuationAttached(...args);
    }),
    markReadonlyTaskContinuationInterruptedByRestart: vi.fn((...args: Parameters<typeof actual.markReadonlyTaskContinuationInterruptedByRestart>) => {
      if (!hooks.active) return actual.markReadonlyTaskContinuationInterruptedByRestart(...args);
      return false;
    }),
    restoreUsageLimitRuntimeState: vi.fn((ds: DaemonSession) => {
      if (!hooks.active) return actual.restoreUsageLimitRuntimeState(ds);
      hooks.order.push(`restoreUsageLimitRuntimeState:${ds.session.sessionId}`);
      armRuntimeLimitTimer(ds);
    }),
    scheduleUsageLimitPersistenceRetry: vi.fn((ds: DaemonSession, opts?: { afterRecovered?: () => void }) => {
      if (!hooks.active) return actual.scheduleUsageLimitPersistenceRetry(ds, opts);
      hooks.order.push(`scheduleUsageLimitPersistenceRetry:${ds.session.sessionId}`);
      scheduleFencedPersistRetry(ds);
    }),
    setActiveSessionSafe: vi.fn(async (map: Map<string, DaemonSession>, key: string, ds: DaemonSession) => {
      if (!hooks.active) return actual.setActiveSessionSafe(map, key, ds);
      hooks.order.push(`setActiveSessionSafe:${ds.session.sessionId}`);
      if (hooks.setActiveSessionSafeImpl) {
        return hooks.setActiveSessionSafeImpl(map, key, ds);
      }
      const prev = map.get(key);
      if (prev && prev !== ds) {
        return { accepted: false, reason: 'both_pending', keptSessionId: prev.session.sessionId };
      }
      map.set(key, ds);
      return { accepted: true };
    }),
    setActiveSessionIfActive: vi.fn((map: Map<string, DaemonSession>, key: string, ds: DaemonSession) => {
      if (!hooks.active) return actual.setActiveSessionIfActive(map, key, ds);
      hooks.order.push(`setActiveSessionIfActive:${ds.session.sessionId}`);
      if (hooks.setActiveSessionIfActiveImpl) {
        return hooks.setActiveSessionIfActiveImpl(map, key, ds);
      }
      if (ds.session.status !== 'active') {
        if (map.get(key) === ds) map.delete(key);
        return false;
      }
      const current = map.get(key);
      if (current && current !== ds) return false;
      map.set(key, ds);
      return true;
    }),
  };
});

vi.mock('../src/core/session-discovery.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/session-discovery.js')>();
  return {
    ...actual,
    validateAdoptTarget: vi.fn((...args: Parameters<typeof actual.validateAdoptTarget>) => {
      if (!hooks.active) return actual.validateAdoptTarget(...args);
      return true;
    }),
    validateAdoptTargetState: vi.fn((...args: Parameters<typeof actual.validateAdoptTargetState>) => {
      if (!hooks.active) return actual.validateAdoptTargetState(...args);
      return 'alive' as const;
    }),
    adoptTargetLabel: vi.fn((...args: Parameters<typeof actual.adoptTargetLabel>) => {
      if (!hooks.active) return actual.adoptTargetLabel(...args);
      return 'tmux:test:0.0';
    }),
  };
});

const APP_ID = 'cli_usage_limit_rehydration';
const LONG_LIMIT_DELAY_MS = 10 * 24 * 60 * 60 * 1000;

let dataDir: string;
let active: Map<string, DaemonSession>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-27T12:00:00.000Z'));
  vi.clearAllMocks();
  hooks.active = true;
  hooks.order = [];
  hooks.persist = (ds) => persistStreamCardState(ds);
  hooks.forkWorkerImpl = undefined;
  hooks.setActiveSessionSafeImpl = undefined;
  hooks.setActiveSessionIfActiveImpl = undefined;
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-ul-rehydration-'));
  vi.stubEnv('SESSION_DATA_DIR', dataDir);
  sessionStore.init(APP_ID);
  registerBot({
    larkAppId: APP_ID,
    larkAppSecret: 'test-secret',
    cliId: 'claude-code',
    allowedUsers: [],
    remoteRunner: {
      requiredCapabilities: ['turn_recovery'],
    },
  });
  active = new Map();
  hooks.registry = active;
  workerPool.setActiveSessionsRegistry(active);
});

afterEach(() => {
  hooks.active = false;
  hooks.registry = undefined;
  hooks.persist = undefined;
  hooks.forkWorkerImpl = undefined;
  hooks.setActiveSessionSafeImpl = undefined;
  hooks.setActiveSessionIfActiveImpl = undefined;
  sessionStore.__testOnly_setBeforeRowPersist(undefined);
  workerPool.setActiveSessionsRegistry(undefined);
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

function makeUsageLimit(delayMs: number) {
  return {
    limited: true as const,
    kind: 'usage' as const,
    retryReady: false,
    retryAtMs: Date.now() + delayMs,
    retryLabel: '18:00',
  };
}

function createPersistedActiveSession(opts: {
  anchor: string;
  delayMs: number;
  adopt?: boolean;
}): Session {
  const row = sessionStore.createSession(
    'oc_group',
    opts.anchor,
    opts.adopt ? 'Adopt: tmux:test:0.0' : 'Regular limited session',
    'group',
  );
  row.larkAppId = APP_ID;
  row.scope = 'thread';
  row.cliId = 'claude-code';
  row.workingDir = dataDir;
  row.usageLimit = makeUsageLimit(opts.delayMs);
  if (opts.adopt) {
    row.adoptedFrom = {
      source: 'tmux',
      tmuxTarget: 'test:0.0',
      originalCliPid: 42424,
      cliId: 'claude-code',
      cwd: dataDir,
    };
  }
  sessionStore.updateSession(row);
  return row;
}

function makeRemoteCanonicalSession(sessionId: string, anchor: string, delayMs: number): Session {
  const now = new Date().toISOString();
  return {
    sessionId,
    chatId: 'oc_remote_group',
    chatType: 'group',
    scope: 'thread',
    rootMessageId: anchor,
    title: 'Remote Runner limited session',
    status: 'active',
    createdAt: now,
    lastMessageAt: now,
    larkAppId: APP_ID,
    cliId: 'remote-runner',
    backendType: 'remote-runner',
    workingDir: dataDir,
    remoteBackendState: {
      version: 1,
      provider: 'takeover-provider',
      remoteSessionId: 'remote-sess-1',
      agentThreadId: 'remote-thread-1',
      generation: 1,
    },
    usageLimit: makeUsageLimit(delayMs),
  };
}

function makeStubDaemonSession(session: Session): DaemonSession {
  return {
    session,
    worker: null,
    workerPort: null,
    workerToken: null,
    larkAppId: APP_ID,
    chatId: session.chatId,
    chatType: 'group',
    scope: 'thread',
    spawnedAt: Date.now(),
    cliVersion: '1.0.0-test',
    lastMessageAt: Date.now(),
    hasHistory: true,
    workingDir: dataDir,
  };
}

describe('usage-limit-rehydration seam', () => {
  it('skips when ds.usageLimit is absent', () => {
    const restore = vi.fn();
    const retry = vi.fn();
    const onDeferredPersist = vi.fn();
    const ds = makeStubDaemonSession(createPersistedActiveSession({ anchor: 'om_no_limit', delayMs: 5_000 }));
    ds.usageLimit = undefined;

    const result = armUsageLimitAfterRegistration(ds, {
      context: 'restore',
      restoreUsageLimitRuntimeState: restore,
      scheduleUsageLimitPersistenceRetry: retry,
      onDeferredPersist,
    });

    expect(result).toBe('skipped');
    expect(restore).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
    expect(onDeferredPersist).not.toHaveBeenCalled();
  });

  it('arms usage-limit runtime state normally when ds.usageLimit is present', () => {
    const restore = vi.fn();
    const retry = vi.fn();
    const session = createPersistedActiveSession({ anchor: 'om_armed', delayMs: 5_000 });
    const ds = makeStubDaemonSession(session);
    ds.usageLimit = session.usageLimit;

    const result = armUsageLimitAfterRegistration(ds, {
      context: 'remote-takeover',
      restoreUsageLimitRuntimeState: restore,
      scheduleUsageLimitPersistenceRetry: retry,
    });

    expect(result).toBe('armed');
    expect(restore).toHaveBeenCalledExactlyOnceWith(ds);
    expect(retry).not.toHaveBeenCalled();
  });

  it('catches transient persistence failure and degrades to fenced retry without throwing', () => {
    const boom = new Error('SQLITE_BUSY');
    const restore = vi.fn(() => { throw boom; });
    const retry = vi.fn();
    const onDeferredPersist = vi.fn();
    const session = createPersistedActiveSession({ anchor: 'om_deferred', delayMs: -1_000 });
    const ds = makeStubDaemonSession(session);
    ds.usageLimit = session.usageLimit;

    const result = armUsageLimitAfterRegistration(ds, {
      context: 'adopt-restore',
      restoreUsageLimitRuntimeState: restore,
      scheduleUsageLimitPersistenceRetry: retry,
      onDeferredPersist,
    });

    expect(result).toBe('deferred_persist');
    expect(restore).toHaveBeenCalledExactlyOnceWith(ds);
    expect(retry).toHaveBeenCalledExactlyOnceWith(ds);
    expect(onDeferredPersist).toHaveBeenCalledExactlyOnceWith('adopt-restore', session.sessionId, boom);
  });

  it('disarms an active retry timer cleanly and is idempotent', async () => {
    const baselineTimers = vi.getTimerCount();
    const fired = vi.fn();
    const target: Pick<DaemonSession, 'usageLimitRetryTimer'> = {
      usageLimitRetryTimer: setTimeout(fired, 5_000),
    };
    expect(vi.getTimerCount()).toBe(baselineTimers + 1);

    expect(disarmUsageLimitRetryTimer(target)).toBe(true);
    expect(target.usageLimitRetryTimer).toBeUndefined();
    expect(disarmUsageLimitRetryTimer(target)).toBe(false);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(fired).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(baselineTimers);
  });
});

describe('restoreActiveSessions adopt branch usage-limit rehydration', () => {
  it('does not arm or leak a timer when a live runtime owner wins during setActiveSessionSafe', async () => {
    const row = createPersistedActiveSession({
      anchor: 'om_adopt_runtime_winner',
      delayMs: LONG_LIMIT_DELAY_MS,
      adopt: true,
    });
    const liveWinner = makeStubDaemonSession({ ...row });

    hooks.setActiveSessionSafeImpl = async (map, key) => {
      map.set(key, liveWinner);
      return { accepted: true };
    };

    const baselineTimers = vi.getTimerCount();
    await restoreActiveSessions(active);

    expect(active.get(sessionKey('om_adopt_runtime_winner', APP_ID))).toBe(liveWinner);
    expect(workerPool.restoreUsageLimitRuntimeState).not.toHaveBeenCalled();
    expect(workerPool.forkAdoptWorker).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(baselineTimers);
  });

  it('does not arm or leak a timer when setActiveSessionSafe rejects an adopt collision', async () => {
    createPersistedActiveSession({
      anchor: 'om_adopt_rejected',
      delayMs: LONG_LIMIT_DELAY_MS,
      adopt: true,
    });

    hooks.setActiveSessionSafeImpl = async () => ({
      accepted: false,
      reason: 'both_pending',
      keptSessionId: 'existing-owner-id',
    });

    const baselineTimers = vi.getTimerCount();
    await restoreActiveSessions(active);

    expect(active.size).toBe(0);
    expect(workerPool.restoreUsageLimitRuntimeState).not.toHaveBeenCalled();
    expect(workerPool.forkAdoptWorker).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(baselineTimers);
  });

  it('arms usage-limit runtime state after registration succeeds on adopt restore', async () => {
    const row = createPersistedActiveSession({
      anchor: 'om_adopt_ok',
      delayMs: 5_000,
      adopt: true,
    });

    await restoreActiveSessions(active);

    const ds = active.get(sessionKey('om_adopt_ok', APP_ID));
    expect(ds).toBeDefined();
    expect(hooks.order).toEqual([
      `setActiveSessionSafe:${row.sessionId}`,
      `restoreUsageLimitRuntimeState:${row.sessionId}`,
      'forkAdoptWorker',
    ]);
    expect(ds!.usageLimitRetryTimer).toBeDefined();
    expect(ds!.usageLimit?.retryReady).toBe(false);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(ds!.usageLimit?.retryReady).toBe(true);
    expect(sessionStore.getSessionFresh(row.sessionId)?.usageLimit?.retryReady).toBe(true);
  });

  it('degrades to fenced persistence retry without aborting adopt restore when an expired limit write fails', async () => {
    const row = createPersistedActiveSession({
      anchor: 'om_adopt_expired_fail',
      delayMs: -1_000,
      adopt: true,
    });
    let failWrites = true;
    sessionStore.__testOnly_setBeforeRowPersist(() => {
      if (failWrites) throw new Error('transient sqlite busy');
    });

    await restoreActiveSessions(active);

    const ds = active.get(sessionKey('om_adopt_expired_fail', APP_ID));
    expect(ds).toBeDefined();
    expect(workerPool.forkAdoptWorker).toHaveBeenCalledTimes(1);
    expect(workerPool.scheduleUsageLimitPersistenceRetry).toHaveBeenCalledWith(ds);
    expect(ds!.usageLimit?.retryReady).toBe(true);
    expect(sessionStore.getSessionFresh(row.sessionId)?.usageLimit?.retryReady).toBe(false);

    failWrites = false;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sessionStore.getSessionFresh(row.sessionId)?.usageLimit?.retryReady).toBe(true);
  });
});

describe('restoreActiveSessions ordinary branch usage-limit rehydration', () => {
  it('does not arm or leak a timer when a live runtime owner wins during setActiveSessionSafe', async () => {
    const row = createPersistedActiveSession({
      anchor: 'om_reg_runtime_winner',
      delayMs: LONG_LIMIT_DELAY_MS,
    });
    const liveWinner = makeStubDaemonSession({ ...row });

    hooks.setActiveSessionSafeImpl = async (map, key) => {
      map.set(key, liveWinner);
      return { accepted: true };
    };

    const baselineTimers = vi.getTimerCount();
    await restoreActiveSessions(active);

    expect(active.get(sessionKey('om_reg_runtime_winner', APP_ID))).toBe(liveWinner);
    expect(workerPool.restoreUsageLimitRuntimeState).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(baselineTimers);
  });

  it('does not arm or leak a timer when setActiveSessionSafe rejects an ordinary restore collision', async () => {
    createPersistedActiveSession({
      anchor: 'om_reg_rejected',
      delayMs: LONG_LIMIT_DELAY_MS,
    });

    hooks.setActiveSessionSafeImpl = async () => ({
      accepted: false,
      reason: 'both_pending',
      keptSessionId: 'existing-owner-id',
    });

    const baselineTimers = vi.getTimerCount();
    await restoreActiveSessions(active);

    expect(active.size).toBe(0);
    expect(workerPool.restoreUsageLimitRuntimeState).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(baselineTimers);
  });

  it('arms usage-limit runtime state after registration succeeds on ordinary restore', async () => {
    const row = createPersistedActiveSession({
      anchor: 'om_reg_ok',
      delayMs: 5_000,
    });

    await restoreActiveSessions(active);

    const ds = active.get(sessionKey('om_reg_ok', APP_ID));
    expect(ds).toBeDefined();
    expect(hooks.order).toEqual([
      `setActiveSessionSafe:${row.sessionId}`,
      `restoreUsageLimitRuntimeState:${row.sessionId}`,
    ]);
    expect(ds!.usageLimitRetryTimer).toBeDefined();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(ds!.usageLimit?.retryReady).toBe(true);
    expect(sessionStore.getSessionFresh(row.sessionId)?.usageLimit?.retryReady).toBe(true);
  });

  it('degrades to fenced persistence retry without aborting ordinary restore when an expired limit write fails', async () => {
    const row = createPersistedActiveSession({
      anchor: 'om_reg_expired_fail',
      delayMs: -1_000,
    });
    let failWrites = true;
    sessionStore.__testOnly_setBeforeRowPersist(() => {
      if (failWrites) throw new Error('transient sqlite busy');
    });

    await restoreActiveSessions(active);

    const ds = active.get(sessionKey('om_reg_expired_fail', APP_ID));
    expect(ds).toBeDefined();
    expect(workerPool.scheduleUsageLimitPersistenceRetry).toHaveBeenCalledWith(ds);
    expect(ds!.usageLimit?.retryReady).toBe(true);
    expect(sessionStore.getSessionFresh(row.sessionId)?.usageLimit?.retryReady).toBe(false);

    failWrites = false;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sessionStore.getSessionFresh(row.sessionId)?.usageLimit?.retryReady).toBe(true);
  });
});

describe('takeOverDurableActiveRemoteSession usage-limit rehydration', () => {
  it('does not arm or leak a timer when setActiveSessionIfActive rejects registration', async () => {
    const canonical = makeRemoteCanonicalSession('sess_takeover_occ', 'om_takeover_occ', LONG_LIMIT_DELAY_MS);
    hooks.setActiveSessionIfActiveImpl = () => false;

    const baselineTimers = vi.getTimerCount();
    const result = await takeOverDurableActiveRemoteSession(canonical, active);

    expect(result).toMatchObject({ ok: false, error: 'anchor_occupied' });
    expect(workerPool.restoreUsageLimitRuntimeState).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(baselineTimers);
  });

  it('does not arm or leak a timer when forkWorker throws during synchronous admission', async () => {
    const canonical = makeRemoteCanonicalSession('sess_takeover_throw', 'om_takeover_throw', 5_000);
    hooks.forkWorkerImpl = () => {
      throw new Error('spawn EAGAIN');
    };

    const baselineTimers = vi.getTimerCount();
    const result = await takeOverDurableActiveRemoteSession(canonical, active);

    expect(result).toMatchObject({ ok: false, error: 'worker_start_failed' });
    expect(active.size).toBe(0);
    expect(workerPool.restoreUsageLimitRuntimeState).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(baselineTimers);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(sessionStore.getSessionFresh(canonical.sessionId)?.usageLimit?.retryReady).toBe(false);
  });

  it('does not arm or leak a timer when forkWorker declines admission', async () => {
    const canonical = makeRemoteCanonicalSession('sess_takeover_decline', 'om_takeover_decline', LONG_LIMIT_DELAY_MS);
    hooks.forkWorkerImpl = (_ds, _input, _opts, callbacks) => {
      callbacks?.onAdmission?.('rejected');
      return false;
    };

    const baselineTimers = vi.getTimerCount();
    const result = await takeOverDurableActiveRemoteSession(canonical, active);

    expect(result).toMatchObject({ ok: false, error: 'worker_start_failed' });
    expect(active.size).toBe(0);
    expect(workerPool.restoreUsageLimitRuntimeState).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(baselineTimers);
  });

  it('arms usage-limit runtime state only after setActiveSessionIfActive and forkWorker admission succeed', async () => {
    const canonical = makeRemoteCanonicalSession('sess_takeover_ok', 'om_takeover_ok', 5_000);
    hooks.forkWorkerImpl = (ds, _input, _opts, callbacks) => {
      ds.worker = { killed: false } as NonNullable<DaemonSession['worker']>;
      callbacks?.onAdmission?.('accepted');
      return true;
    };

    const result = await takeOverDurableActiveRemoteSession(canonical, active);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(hooks.order).toEqual([
      `setActiveSessionIfActive:${canonical.sessionId}`,
      'forkWorker',
      `restoreUsageLimitRuntimeState:${canonical.sessionId}`,
    ]);
    expect(result.ds.usageLimitRetryTimer).toBeDefined();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(result.ds.usageLimit?.retryReady).toBe(true);
    expect(sessionStore.getSessionFresh(canonical.sessionId)?.usageLimit?.retryReady).toBe(true);
  });

  it('degrades to fenced persistence retry without failing takeover when an expired limit write fails', async () => {
    const canonical = makeRemoteCanonicalSession('sess_takeover_expired', 'om_takeover_expired', -1_000);
    let blockRetryReadyWrite = true;
    sessionStore.__testOnly_setBeforeRowPersist(() => {
      if (blockRetryReadyWrite && [...active.values()].some(ds => ds.usageLimit?.retryReady)) {
        throw new Error('transient sqlite busy');
      }
    });
    hooks.forkWorkerImpl = (ds, _input, _opts, callbacks) => {
      ds.worker = { killed: false } as NonNullable<DaemonSession['worker']>;
      callbacks?.onAdmission?.('accepted');
      return true;
    };

    const result = await takeOverDurableActiveRemoteSession(canonical, active);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(workerPool.scheduleUsageLimitPersistenceRetry).toHaveBeenCalledWith(result.ds);
    expect(result.ds.usageLimit?.retryReady).toBe(true);
    expect(sessionStore.getSessionFresh(canonical.sessionId)?.usageLimit?.retryReady).toBe(false);

    blockRetryReadyWrite = false;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sessionStore.getSessionFresh(canonical.sessionId)?.usageLimit?.retryReady).toBe(true);
  });
});

describe('resumeSession shared usage-limit rehydration seam', () => {
  it('does not arm or leak a timer when remote rebuild admission throws', async () => {
    const row = sessionStore.createSession('oc_group', 'om_resume_throw', 'Closed remote', 'group');
    row.larkAppId = APP_ID;
    row.cliId = 'remote-runner';
    row.usageLimit = makeUsageLimit(LONG_LIMIT_DELAY_MS);
    sessionStore.updateSession(row);
    sessionStore.closeSession(row.sessionId);

    hooks.forkWorkerImpl = () => {
      throw new Error('remote rebuild failed');
    };

    const baselineTimers = vi.getTimerCount();
    const result = await resumeSession(row.sessionId, active);

    expect(result).toMatchObject({ ok: false, error: 'resume_start_failed' });
    expect(workerPool.restoreUsageLimitRuntimeState).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(baselineTimers);
  });

  it('degrades to fenced persistence retry without failing resume when an expired limit write fails', async () => {
    const row = sessionStore.createSession('oc_group', 'om_resume_expired', 'Closed limited', 'group');
    row.larkAppId = APP_ID;
    row.cliId = 'claude-code';
    row.usageLimit = makeUsageLimit(-1_000);
    sessionStore.updateSession(row);
    sessionStore.closeSession(row.sessionId);

    let blockRetryReadyWrite = true;
    sessionStore.__testOnly_setBeforeRowPersist(() => {
      if (blockRetryReadyWrite && [...active.values()].some(ds => ds.usageLimit?.retryReady)) {
        throw new Error('transient sqlite busy');
      }
    });

    const result = await resumeSession(row.sessionId, active);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(workerPool.scheduleUsageLimitPersistenceRetry).toHaveBeenCalledWith(result.ds);
    expect(result.ds.usageLimit?.retryReady).toBe(true);
    expect(sessionStore.getSessionFresh(row.sessionId)?.usageLimit?.retryReady).toBe(false);

    blockRetryReadyWrite = false;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sessionStore.getSessionFresh(row.sessionId)?.usageLimit?.retryReady).toBe(true);
  });
});
