import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import { isFeedbackMaintenanceBusy } from '../src/core/feedback-maintenance-health.js';
import { withBotTurnAdmission } from '../src/core/bot-turn-mutation-gate.js';
import {
  assertFeedbackAdmission, beginFeedbackMaintenance, cancelFeedbackMaintenance, freezeFeedbackSource,
  inspectFeedbackMaintenance, restoreFeedbackSource, startFeedbackMaintenanceParticipant,
} from '../src/services/feedback-maintenance.js';
import { SkillFeedbackStore, getSkillFeedbackStore, __testOnly_closeSkillFeedbackStores } from '../src/services/skill-feedback-store.js';
import { openDatabaseSync } from '../src/services/sqlite-compat.js';
import { normalizeFeedbackPolicy } from '../src/services/feedback-policy.js';
import { enqueueTurnTerminal, getTurnTerminalPersistenceHealth, __testOnly_reopenTurnTerminalAdmission } from '../src/services/turn-completion-events.js';
import { startFeedbackWebhookDispatcher } from '../src/services/feedback-webhook-dispatcher.js';
import { deferred } from './helpers/feedback-deferred.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

async function fixture(
  beforeOutboxStopped: () => Promise<void> = async () => {},
  options: { session?: DaemonSession; persistence?: () => { pending: number; failed: number } } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'feedback-participant-'));
  const store = await SkillFeedbackStore.open(directory);
  cleanups.push(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  await beginFeedbackMaintenance(directory, 'participant-test');
  // Control only the participant's periodic clock. Config/storage filesystem
  // operations and condition polling keep their real I/O timers on Node/Bun.
  let tick!: () => void;
  const clock = vi.spyOn(globalThis, 'setInterval').mockImplementation((callback) => {
    tick = callback as () => void;
    return { unref() {} } as unknown as ReturnType<typeof setInterval>;
  });
  const realNow = Date.now.bind(Date);
  let lastNow = realNow();
  // Every receipt gets a distinct heartbeat, so polling cannot accept an old
  // matching report and start another asynchronous tick during cleanup.
  const heartbeatClock = vi.spyOn(Date, 'now').mockImplementation(() => {
    lastNow = Math.max(realNow(), lastNow + 1);
    return lastNow;
  });
  const session = options.session ?? { session: { status: 'active', backendType: 'tmux' }, worker: null } as DaemonSession;
  const persistence = { pending: 0, failed: 0 };
  let outboxRunning = true;
  const stop = startFeedbackMaintenanceParticipant(
    directory,
    () => ({ busy: isFeedbackMaintenanceBusy('participant-test', [session]), ...(options.persistence?.() ?? persistence) }),
    async () => { await beforeOutboxStopped(); outboxRunning = false; },
    async () => { outboxRunning = true; },
    // Checkpoints assert a fresh report on every tick.
    { refreshMs: 0 },
  );
  cleanups.push(async () => { stop(); clock.mockRestore(); heartbeatClock.mockRestore(); });
  async function checkpoint(ready: boolean, blockers: string[] = []) {
    const previous = (await inspectFeedbackMaintenance(directory, 'participant-test')).participants[0] as { updatedAt?: number } | undefined;
    tick();
    await vi.waitFor(async () => {
      const report = await inspectFeedbackMaintenance(directory, 'participant-test');
      expect(report.participants).toHaveLength(1);
      expect((report.participants[0] as unknown as { updatedAt: number }).updatedAt).toBeGreaterThan(previous?.updatedAt ?? 0);
      expect(report.participants[0]).toMatchObject({ ready, migrationId: 'participant-test' });
      for (const blocker of blockers) expect(report.blockers).toContain(blocker);
      if (ready) expect(report.blockers).toEqual([]);
    });
  }
  return { directory, store, session, persistence, checkpoint, tick: () => tick(), outboxRunning: () => outboxRunning };
}

describe('feedback maintenance participant with runtime health', () => {
  it('continues ticking when both participant reports fail and resumes reporting after recovery', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'feedback-participant-'));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    await beginFeedbackMaintenance(directory, 'participant-test');
    const participantDir = join(directory, 'feedback-participants');
    await writeFile(participantDir, 'a file prevents creating the report directory');

    let tick!: () => void;
    const clock = vi.spyOn(globalThis, 'setInterval').mockImplementation((callback) => {
      tick = callback as () => void;
      return { unref() {} } as unknown as ReturnType<typeof setInterval>;
    });
    const reportError = vi.spyOn(console, 'error').mockImplementation(() => {});
    let attempts = 0;
    const stop = startFeedbackMaintenanceParticipant(directory, () => {
      attempts++;
      return { busy: true, pending: 0, failed: 0 };
    }, async () => {}, async () => {});
    cleanups.push(async () => { stop(); clock.mockRestore(); });

    await vi.waitFor(() => expect(reportError).toHaveBeenCalledTimes(1));
    tick();
    await vi.waitFor(() => expect(attempts).toBe(2));
    expect(reportError).toHaveBeenCalledTimes(1);

    await rm(participantDir);
    tick();
    await vi.waitFor(async () => {
      const report = await inspectFeedbackMaintenance(directory, 'participant-test');
      expect(report.participants).toHaveLength(1);
      expect(report.participants[0]).toMatchObject({ migrationId: 'participant-test', ready: false });
      expect(report.blockers).toContain('active_turns');
    });

    await rm(participantDir, { recursive: true });
    await writeFile(participantDir, 'report directory is blocked again');
    tick();
    await vi.waitFor(() => expect(reportError).toHaveBeenCalledTimes(2));
  });

  it('does not reopen a frozen PostgreSQL source before the cutover generation changes', async () => {
    const f = await fixture();
    await f.checkpoint(true);
    const { readFeedbackStorageConfig } = await import('../src/services/feedback-storage-config.js');
    const config = await readFeedbackStorageConfig(f.directory);
    await writeFile(join(f.directory, 'feedback-storage.json'), JSON.stringify({
      ...config,
      active: { backend: 'postgresql', postgres: {
        host: '127.0.0.1', port: 1, database: 'frozen_source', user: 'test',
        schema: 'feedback_test', passwordRef: 'env:UNAVAILABLE_FROZEN_SOURCE',
        tls: { mode: 'disable' }, connectTimeoutMs: 100,
      } },
    }), { mode: 0o600 });
    await f.checkpoint(true);
    expect(f.outboxRunning()).toBe(false);
  });
  it.each(['riff', 'mojo', 'remote-runner'])('does not freeze legacy %s execution without a backend stamp', async cliId => {
    const f = await fixture(undefined, {
      session: { session: { status: 'active', cliId }, worker: null } as DaemonSession,
    });
    await f.checkpoint(false, ['active_turns']);
    expect(f.outboxRunning()).toBe(true);
    await expect(freezeFeedbackSource(f.directory, 'participant-test')).rejects.toThrow('active_turns');
    f.session.lastScreenStatus = 'idle';
    await f.checkpoint(true);
  });

  // The original predicate leaves this real participant blocked forever.
  it('freezes dormant sessions after delivery and terminal persistence drain, then resumes on cancel', async () => {
    const f = await fixture();
    f.session.finalOutputDeliveriesInFlight = new Set([Promise.resolve()]);
    await f.checkpoint(false, ['active_turns']);
    expect(f.outboxRunning()).toBe(true);
    await expect(freezeFeedbackSource(f.directory, 'participant-test')).rejects.toThrow('active_turns');

    f.session.finalOutputDeliveriesInFlight.clear();
    // A live worker with background tasks stays busy; a stale count left behind
    // after local worker loss must not wedge the drain.
    f.session.worker = { killed: false } as DaemonSession['worker'];
    f.session.backgroundTaskCount = 1;
    await f.checkpoint(false, ['active_turns']);
    f.session.backgroundTaskCount = 0;
    f.session.worker = null;
    f.persistence.pending = 1;
    await f.checkpoint(false, ['pending_terminal_writes']);
    f.persistence.pending = 0;
    f.persistence.failed = 1;
    await f.checkpoint(false, ['failed_terminal_writes']);
    f.persistence.failed = 0;
    await f.checkpoint(true);
    expect(f.outboxRunning()).toBe(false);
    await freezeFeedbackSource(f.directory, 'participant-test');
    expect(() => assertFeedbackAdmission(f.directory)).toThrow('feedback_storage_maintenance');
    expect(() => f.store.createResponse({ interactionId: 'frozen', content: 'blocked' })).toThrow('feedback_source_frozen');
    await restoreFeedbackSource(f.directory, 'participant-test');
    await f.checkpoint(false);
    expect(f.outboxRunning()).toBe(true);
    expect(() => assertFeedbackAdmission(f.directory)).not.toThrow();
    expect(f.store.createResponse({ interactionId: 'restored', content: 'safe' })).toHaveProperty('responseId');
  });

  it('keeps pre-worker preparation blocked across ticks and releases it when the admitted action settles', async () => {
    const f = await fixture();
    let finish!: () => void;
    const preparation = withBotTurnAdmission('participant-test', () => new Promise<void>(resolve => { finish = resolve; }));
    try {
      await f.checkpoint(false, ['active_turns']);
      await f.checkpoint(false, ['active_turns']);
      expect(f.outboxRunning()).toBe(true);
    } finally {
      finish();
      await preparation;
    }
    await f.checkpoint(true);
    expect(f.outboxRunning()).toBe(false);
  });

  it('cancels during preparation without freezing storage when the admitted action later settles', async () => {
    const f = await fixture();
    let finish!: () => void;
    const preparation = withBotTurnAdmission('participant-test', () => new Promise<void>(resolve => { finish = resolve; }));
    try {
      await f.checkpoint(false, ['active_turns']);
      await restoreFeedbackSource(f.directory, 'participant-test');
      await f.checkpoint(false);
      expect(() => assertFeedbackAdmission(f.directory)).not.toThrow();
    } finally {
      finish();
      await preparation;
    }
    await f.checkpoint(false);
    expect(f.outboxRunning()).toBe(true);
    expect(f.store.createResponse({ interactionId: 'cancelled', content: 'resumed' })).toHaveProperty('responseId');
  });

  it('blocks a partially recorded turn after a real SQLite write failure and drains after recovery', async () => {
    __testOnly_reopenTurnTerminalAdmission();
    const f = await fixture(undefined, {
      // A live worker with no idle screen keeps the session busy during setup,
      // so the first ticks never stop the outbox before the failed write.
      session: { session: { status: 'active', backendType: 'tmux' }, worker: { killed: false }, backgroundTaskCount: 1 } as DaemonSession,
      persistence: getTurnTerminalPersistenceHealth,
    });
    cleanups.push(async () => {
      await __testOnly_closeSkillFeedbackStores();
      __testOnly_reopenTurnTerminalAdmission();
    });
    const store = await getSkillFeedbackStore(f.directory);
    await store.recordTurnDelivery({
      botAppId: 'participant-test', sessionId: 'session', turnId: 'partial',
      platform: 'lark', platformAppId: 'participant-test', platformMessageId: 'message',
      chatId: 'chat', topicRootId: 'topic', content: 'delivered', cliId: 'claude-code',
      cardMode: 'feedback', status: 'delivered', policy: normalizeFeedbackPolicy({ enabled: true }),
    });
    const blocker = await openDatabaseSync(join(f.directory, 'botmux-feedback.sqlite'));
    blocker.exec('BEGIN IMMEDIATE');
    const terminal = {
      dataDir: f.directory, botAppId: 'participant-test', sessionId: 'session',
      terminal: { turnId: 'partial', status: 'completed' as const }, maxAttempts: 1,
    };
    try {
      await enqueueTurnTerminal(terminal);
      f.session.backgroundTaskCount = 0;
      expect(getTurnTerminalPersistenceHealth()).toMatchObject({ pending: 0, failed: 1 });
      await f.checkpoint(false, ['failed_terminal_writes']);
      await expect(freezeFeedbackSource(f.directory, 'participant-test')).rejects.toThrow('failed_terminal_writes');
    } finally {
      blocker.exec('ROLLBACK');
      blocker.close();
    }
    // The failed write drained: simulate the worker going away (crash/lazy
    // refork) — with no live local worker and no stale signal, the participant
    // is allowed to finish.
    f.session.worker = null;
    await enqueueTurnTerminal(terminal);
    expect(getTurnTerminalPersistenceHealth()).toMatchObject({ pending: 0, failed: 0 });
    expect(await store.listTurnCompletionEvents()).toHaveLength(1);
    await f.checkpoint(true);
  });

  it('does not publish readiness or overlap quiesce operations while a slow outbox stop spans several ticks', async () => {
    let finish!: () => void;
    const pendingStop = new Promise<void>(resolve => { finish = resolve; });
    let stopsStarted = 0;
    const f = await fixture(async () => { stopsStarted++; await pendingStop; });
    try {
      await vi.waitFor(() => expect(stopsStarted).toBe(1));
      for (let tick = 0; tick < 5; tick++) f.tick();
      expect(stopsStarted).toBe(1);
      expect(f.outboxRunning()).toBe(true);
      expect((await inspectFeedbackMaintenance(f.directory, 'participant-test')).participants).toEqual([]);
    } finally {
      finish();
    }
    await f.checkpoint(true);
    expect(f.outboxRunning()).toBe(false);
  });
});

// #4470: the participant's stoppedOutbox marker used to be assigned only after
// `await stopOutbox()` returned. quiesce() commits the stop (stopped=true,
// interval cleared) before waiting on the in-flight tick; when that tick rejects
// (transient SQLite BUSY/IO), quiesce rejects and the marker stayed false. A
// cancel writing control=complete in that window then skipped resume forever,
// leaving the already-stopped dispatcher's outbox unpolled until restart.
describe('feedback maintenance participant × outbox quiesce overlap (#4470)', () => {
  type DispatcherHandle = ReturnType<typeof startFeedbackWebhookDispatcher>;

  function routeParticipantClock(): { participantTicks: Array<() => void>; restore: () => void } {
    // Only the participant's hard-coded 500ms clock is captured and driven
    // manually; dispatcher intervals (short real ms) keep the real timer path.
    const realSetInterval = globalThis.setInterval;
    const participantTicks: Array<() => void> = [];
    const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((callback: (...args: any[]) => void, ms?: number) => {
      if (ms === 500) {
        participantTicks.push(callback as () => void);
        return { unref() {}, ref() {} } as unknown as ReturnType<typeof setInterval>;
      }
      return realSetInterval(callback as (...args: any[]) => void, ms) as ReturnType<typeof setInterval>;
    }) as unknown as typeof setInterval);
    return { participantTicks, restore: () => spy.mockRestore() };
  }

  function enqueueOutboxRow(db: SkillFeedbackStore): void {
    db.recordTurnTerminal({ botAppId: 'app', sessionId: 's', turnId: 't', status: 'completed' });
    db.recordTurnDelivery({
      botAppId: 'app', sessionId: 's', turnId: 't', platform: 'lark', platformAppId: 'app', platformMessageId: 'm',
      content: 'answer', cardMode: 'card', status: 'delivered',
      webhookDestinations: [{ id: 'd', enabled: true, url: 'https://hook.example/x', eventTypes: ['turn.completed'], secretRef: 'secret', timeoutMs: 1000 }],
    });
  }

  it('rebuilds the real outbox dispatcher when quiesce rejects on an in-flight tick and maintenance is cancelled', async () => {
    const migrationId = 'issue-4470-overlap';
    const directory = await mkdtemp(join(tmpdir(), 'feedback-4470-overlap-'));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const maintenance = await beginFeedbackMaintenance(directory, migrationId);

    const db = await SkillFeedbackStore.open(directory);
    cleanups.push(async () => { try { db.close(); } catch { /* already closed */ } });

    const delivered = vi.fn(async () => ({ kind: 'delivered' as const, status: 200 }));
    const dispatcherErrors: unknown[] = [];
    const dispatchers: DispatcherHandle[] = [];
    const createDispatcher = (): DispatcherHandle => {
      const handle = startFeedbackWebhookDispatcher({
        store: db, readSecret: () => 'secret', dispatch: delivered, intervalMs: 50,
        onError: error => dispatcherErrors.push(error),
      });
      dispatchers.push(handle);
      return handle;
    };
    // Daemon-shaped wiring: one mutable handle; stop quiesces the current one,
    // resume builds a fresh dispatcher and publishes it.
    let activeDispatcher: DispatcherHandle = createDispatcher();
    await activeDispatcher.ready;

    // Gate the next periodic tick's storage reset so its in-flight promise stays
    // pending until the participant has entered quiesce().
    const faultEntered = deferred<void>();
    let rejectFaultTick!: (error: Error) => void;
    const faultGate = new Promise<never>((_, reject) => { rejectFaultTick = reject; });
    const resetSpy = vi.spyOn(db, 'tryResetExpiredFeedbackOutboxClaims').mockImplementation((() => {
      faultEntered.resolve();
      return faultGate;
    }) as unknown as typeof db.tryResetExpiredFeedbackOutboxClaims);
    await faultEntered.promise;

    const clock = routeParticipantClock();
    const stopOutbox = vi.fn(async () => { await activeDispatcher?.quiesce(); });
    const resumeOutbox = vi.fn(async () => {
      activeDispatcher = createDispatcher();
      await activeDispatcher.ready;
    });
    const stopParticipant = startFeedbackMaintenanceParticipant(
      directory,
      () => ({ busy: false, failed: 0, pending: 0 }),
      stopOutbox,
      resumeOutbox,
    );
    cleanups.push(async () => {
      stopParticipant();
      clock.restore();
      resetSpy.mockRestore();
      await Promise.all(dispatchers.map(handle => handle.stop(0).catch(() => {})));
    });

    const participantTick = clock.participantTicks[0];
    expect(participantTick).toBeTypeOf('function');

    // The participant's immediate tick reaches stopOutbox and parks inside
    // quiesce() waiting on the gated in-flight dispatcher tick.
    await vi.waitFor(() => expect(stopOutbox).toHaveBeenCalledTimes(1), { timeout: 10_000 });

    // Cancel in the same window: control flips to complete while the failed
    // stop tick is still unwinding.
    cancelFeedbackMaintenance(directory, migrationId, maintenance.generation);

    // The in-flight periodic tick fails with a transient storage error:
    // quiesce() rejects after it already cleared the interval.
    rejectFaultTick(new Error('SQLITE_BUSY: database is locked'));
    resetSpy.mockRestore();

    await vi.waitFor(async () => {
      const report = await inspectFeedbackMaintenance(directory, migrationId);
      expect(report.participants[0]?.blockers).toContain('participant_check_failed');
    }, { timeout: 10_000 });
    expect(dispatcherErrors.some(error => String((error as Error)?.message ?? error).includes('SQLITE_BUSY'))).toBe(true);

    // A queued event appears after the dead first dispatcher was stopped; the
    // old dispatcher must never claim it.
    enqueueOutboxRow(db);

    // Next participant tick reads complete; the early stop marker must route
    // through resumeOutbox and rebuild a live dispatcher that delivers.
    participantTick();
    await vi.waitFor(async () => {
      expect(resumeOutbox).toHaveBeenCalledTimes(1);
      expect(delivered).toHaveBeenCalled();
      expect(db.listFeedbackOutbox()[0]?.status).toBe('delivered');
    }, { timeout: 15_000 });

    // The recovery tick reports the complete-state pass with no check failure
    // and clears the marker; later complete ticks must not build another one.
    await vi.waitFor(async () => {
      const report = await inspectFeedbackMaintenance(directory, migrationId);
      expect(report.participants[0]?.blockers).toEqual([]);
    }, { timeout: 10_000 });
    participantTick();
    participantTick();
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(resumeOutbox).toHaveBeenCalledTimes(1);
    expect(dispatchers).toHaveLength(2);
    expect(delivered).toHaveBeenCalledTimes(1);
  });

  it('retries resume on later participant ticks until the outbox dispatcher is rebuilt', async () => {
    const migrationId = 'issue-4470-resume-retry';
    const directory = await mkdtemp(join(tmpdir(), 'feedback-4470-retry-'));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const maintenance = await beginFeedbackMaintenance(directory, migrationId);

    const db = await SkillFeedbackStore.open(directory);
    cleanups.push(async () => { try { db.close(); } catch { /* already closed */ } });

    const delivered = vi.fn(async () => ({ kind: 'delivered' as const, status: 200 }));
    const dispatchers: DispatcherHandle[] = [];
    let activeDispatcher: DispatcherHandle | undefined;

    const clock = routeParticipantClock();
    const stopOutbox = vi.fn(async () => {});
    let resumeAttempts = 0;
    const resumeOutbox = vi.fn(async () => {
      resumeAttempts += 1;
      if (resumeAttempts < 3) throw new Error('feedback_resume_unavailable');
      const handle = startFeedbackWebhookDispatcher({
        store: db, readSecret: () => 'secret', dispatch: delivered, intervalMs: 50, onError: () => {},
      });
      dispatchers.push(handle);
      activeDispatcher = handle;
      await handle.ready;
    });
    const stopParticipant = startFeedbackMaintenanceParticipant(
      directory,
      () => ({ busy: false, failed: 0, pending: 0 }),
      stopOutbox,
      resumeOutbox,
    );
    cleanups.push(async () => {
      stopParticipant();
      clock.restore();
      await Promise.all(dispatchers.map(handle => handle.stop(0).catch(() => {})));
    });

    const participantTick = clock.participantTicks[0];
    expect(participantTick).toBeTypeOf('function');

    // The immediate bootstrap tick drains (stop is a no-op) and reports ready.
    await vi.waitFor(() => expect(stopOutbox).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    await vi.waitFor(async () => {
      const report = await inspectFeedbackMaintenance(directory, migrationId);
      expect(report.participants[0]?.ready).toBe(true);
    }, { timeout: 10_000 });

    // Cancel and queue an event; the first two resume attempts fail and the
    // participant must keep the marker set and retry on the next tick.
    cancelFeedbackMaintenance(directory, migrationId, maintenance.generation);
    enqueueOutboxRow(db);

    participantTick();
    await vi.waitFor(() => expect(resumeOutbox).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    await vi.waitFor(async () => {
      const report = await inspectFeedbackMaintenance(directory, migrationId);
      expect(report.participants[0]?.blockers).toContain('participant_check_failed');
    }, { timeout: 10_000 });

    participantTick();
    await vi.waitFor(() => expect(resumeOutbox).toHaveBeenCalledTimes(2), { timeout: 10_000 });
    await vi.waitFor(async () => {
      const report = await inspectFeedbackMaintenance(directory, migrationId);
      expect(report.participants[0]?.blockers).toContain('participant_check_failed');
    }, { timeout: 10_000 });

    participantTick();
    await vi.waitFor(async () => {
      expect(resumeOutbox).toHaveBeenCalledTimes(3);
      expect(delivered).toHaveBeenCalled();
      expect(db.listFeedbackOutbox()[0]?.status).toBe('delivered');
    }, { timeout: 15_000 });

    // Success clears the marker: further ticks neither retry nor create a
    // second active dispatcher.
    participantTick();
    participantTick();
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(resumeOutbox).toHaveBeenCalledTimes(3);
    expect(dispatchers).toHaveLength(1);
    expect(activeDispatcher).toBe(dispatchers[0]);
  });
});

describe('feedback maintenance participant report failures', () => {
  // A full disk or an unavailable process identity makes the normal report and
  // its fallback report both throw. The periodic tick must not turn that into a
  // daemon-wide unhandled rejection every 500 ms.
  it('logs once per failure streak instead of rejecting, and recovers', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'feedback-participant-failure-'));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const reports = join(directory, 'feedback-participants');
    await writeFile(reports, 'not a directory');
    let tick!: () => void;
    vi.spyOn(globalThis, 'setInterval').mockImplementation((callback) => {
      tick = callback as () => void;
      return { unref() {} } as unknown as ReturnType<typeof setInterval>;
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => { rejections.push(reason); };
    process.on('unhandledRejection', onRejection);
    const stop = startFeedbackMaintenanceParticipant(
      directory, () => ({ busy: false, failed: 0, pending: 0 }), async () => {}, async () => {},
    );
    cleanups.push(async () => { stop(); process.off('unhandledRejection', onRejection); });
    const settle = () => new Promise(resolve => setTimeout(resolve, 50));

    await vi.waitFor(() => expect(errors).toHaveBeenCalledTimes(1));
    for (let i = 0; i < 3; i++) { tick(); await settle(); }
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0][0])).toContain('Feedback maintenance participant report unavailable');

    await rm(reports, { force: true });
    tick();
    await vi.waitFor(() => expect(existsSync(join(reports, `${process.pid}.json`))).toBe(true));
    await settle();

    await rm(reports, { recursive: true, force: true });
    await writeFile(reports, 'not a directory');
    tick();
    await vi.waitFor(() => expect(errors).toHaveBeenCalledTimes(2));
    await settle();
    expect(rejections).toEqual([]);
  });
});
