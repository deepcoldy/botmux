import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';

let dataDir: string;
vi.mock('../src/config.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { registerBot, getBot } from '../src/bot-registry.js';
const { spawnWorkerMock, probePersistentMock } = vi.hoisted(() => ({
  spawnWorkerMock: vi.fn(),
  probePersistentMock: vi.fn(() => 'missing' as 'exists' | 'missing' | 'unknown'),
}));
vi.mock('../src/core/self-spawn.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/self-spawn.js')>(),
  spawnWorker: (...args: unknown[]) => spawnWorkerMock(...args),
}));
vi.mock('../src/core/worker-budget.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/worker-budget.js')>(),
  checkWorkerAdmission: () => ({ allowed: true, reasons: [], pressure: { totalMemoryBytes: 32 * 1024 ** 3, warnings: [] }, policy: {} }),
}));
vi.mock('../src/core/persistent-backend.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/persistent-backend.js')>(),
  probePersistentBackendTarget: (...args: unknown[]) => probePersistentMock(...args),
}));
// These synthetic workers speak the supported legacy/unscoped IPC protocol.
// Contract-envelope validation remains real in session-lifecycle-start controls;
// this fixture substitutes only that external protocol endpoint, not capacity.
vi.mock('../src/core/session-controller.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/session-controller.js')>(),
  controllerForSession: () => undefined,
}));
import {
  initWorkerPool, sendWorkerInput, setActiveSessionsRegistry, forkWorker,
  drainExecutionCapacityQueue, __testOnly_resetTurnTerminalReportingClis,
  getDaemonBootId, __testOnly_deliverFinalOutput, resumeExecutionCapacityQueue,
} from '../src/core/worker-pool.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import {
  queryExecutionCapacity, summarizeExecutionCapacity, admitExecutionCapacity,
  markExecutionCapacitySpawn,
  reconcileExecutionCapacityWorkerExit, reconcileExecutionCapacityStaleSlots,
  dequeueExecutionCapacity, bindExecutionCapacityWorker, rollbackExecutionCapacityUnspawnedStart,
} from '../src/services/execution-capacity.js';
import {
  resolveExecutionConcurrencyPolicy,
  normalizeExecutionConcurrencyConfig,
  type ExecutionConcurrencyConfig,
} from '../src/core/execution-capacity-policy.js';
import * as sessionStore from '../src/services/session-store.js';
import { registerExecutionCapacitySubjectDriver } from '../src/core/execution-capacity-drivers.js';
import { finalOutputSnapshot } from '../src/services/final-output-handoff.js';
import { FinalOutputHandoffStore } from '../src/services/final-output-handoff-store.js';

const sessions = new Map<string, DaemonSession>();
const botConfig = () => ({ larkAppId: 'local_capacity_test', larkAppSecret: '', apiOnly: true, cliId: 'codex' as const });
function makeSession(index: number, creator = 'ou_capacity_creator'): DaemonSession {
  const session = sessionStore.createSession(`oc_capacity_${index}`, `om_root_${index}`, `task-${index}`, 'group', 'thread');
  session.larkAppId = 'local_capacity_test';
  session.creatorOpenId = creator;
  sessionStore.updateSession(session);
  const worker = Object.assign(new EventEmitter(), { killed: false, send: vi.fn(() => true), pid: 12345 }) as unknown as ChildProcess;
  const ds = { session, worker, larkAppId: session.larkAppId, chatId: session.chatId, chatType: 'group', scope: 'thread',
    workerPort: null, workerToken: null, hasHistory: true, lastScreenStatus: 'idle', spawnedAt: 0, lastMessageAt: 0 } as DaemonSession;
  sessions.set(session.sessionId, ds);
  return ds;
}
function sentCount(rows: DaemonSession[]): number {
  return rows.reduce((count, ds) => count + vi.mocked(ds.worker!.send).mock.calls.length, 0);
}
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-execution-capacity-'));
  sessions.clear();
  registerBot(botConfig());
  sessionStore.init('local_capacity_test');
  setActiveSessionsRegistry(undefined);
  initWorkerPool({ sessionReply: async () => 'om_reply', getSessionWorkingDir: () => dataDir,
    getActiveCount: () => sessions.size, closeSession: () => {} });
});
afterEach(() => { setActiveSessionsRegistry(undefined); rmSync(dataDir, { recursive: true, force: true }); });

describe('executing-session capacity ingress', () => {
  it('keeps legacy idle-worker execution unbounded when the policy is unset', () => {
    const rows = Array.from({ length: 5 }, (_, index) => makeSession(index));
    for (const [index, ds] of rows.entries()) expect(sendWorkerInput(ds, `task-${index}`, `om_capacity_${index}`)).toBe(true);
    expect(sentCount(rows)).toBe(5);
  });
  it('reserves at most three executions for one creator across 100 idle sessions and chats', () => {
    registerBot({ ...botConfig(), executionConcurrency: { enabled: true, defaultPerInitiator: 3, totalPerBot: 3 } } as any);
    const rows = Array.from({ length: 100 }, (_, index) => makeSession(index));
    for (const [index, ds] of rows.entries()) expect(sendWorkerInput(ds, `task-${index}`, `om_capacity_${index}`)).toBe(true);
    expect(sentCount(rows)).toBe(3);
  });
  it('caps 100 synchronous startup reservations before any worker can report ready', () => {
    registerBot({ ...botConfig(), executionConcurrency: { enabled: true, defaultPerInitiator: 3, totalPerBot: 3 } });
    spawnWorkerMock.mockImplementation(() => Object.assign(new EventEmitter(), {
      pid: 99999999, killed: false, connected: true, send: vi.fn(() => true), kill: vi.fn(),
      stdout: new EventEmitter(), stderr: new EventEmitter(),
    }));
    const rows = Array.from({ length: 100 }, (_, index) => makeSession(index));
    for (const [index, ds] of rows.entries()) {
      ds.worker = null;
      expect(forkWorker(ds, `startup-${index}`, `om_startup_${index}`)).toBe(true);
    }
    expect(spawnWorkerMock).toHaveBeenCalledTimes(3);
  });
  it('retains capacity through native input ACK and main completion until background work ends', async () => {
    vi.useFakeTimers();
    registerBot({ ...botConfig(), executionConcurrency: { enabled: true, defaultPerInitiator: 1, totalPerBot: 1 } });
    spawnWorkerMock.mockClear();
    spawnWorkerMock.mockImplementation(() => Object.assign(new EventEmitter(), {
      pid: 99999999, killed: false, connected: true, send: vi.fn(() => true), kill: vi.fn(),
      stdout: new EventEmitter(), stderr: new EventEmitter(),
    }));
    const first = makeSession(0);
    const second = makeSession(1);
    first.worker = second.worker = null;
    forkWorker(first, 'first', 'om_first');
    forkWorker(second, 'second', 'om_second');
    const child = first.worker!;
    child.emit('message', { type: 'worker_ipc_ready' });
    child.emit('message', { type: 'ready', port: 1234, token: 'synthetic', cliId: 'codex', cliVersion: 'test' });
    await vi.advanceTimersByTimeAsync(0);
    child.emit('message', { type: 'screen_update', content: 'working', status: 'working', turnId: 'om_first', backgroundTasks: 1 });
    child.emit('message', { type: 'native_input_consumed', turnId: 'om_first' });
    await vi.advanceTimersByTimeAsync(0);
    drainExecutionCapacityQueue();
    expect(spawnWorkerMock).toHaveBeenCalledTimes(1);
    child.emit('message', { type: 'turn_terminal', sessionId: first.session.sessionId, turnId: 'om_first', status: 'completed' });
    await vi.advanceTimersByTimeAsync(0);
    child.emit('message', { type: 'screen_update', content: 'background', status: 'idle', turnId: 'om_first', backgroundTasks: 1 });
    await vi.advanceTimersByTimeAsync(0);
    drainExecutionCapacityQueue();
    expect(spawnWorkerMock).toHaveBeenCalledTimes(1);
    child.emit('message', { type: 'screen_update', content: 'done', status: 'idle', turnId: 'om_first', backgroundTasks: 0 });
    await vi.advanceTimersByTimeAsync(0);
    drainExecutionCapacityQueue();
    expect(spawnWorkerMock).toHaveBeenCalledTimes(2);
    expect(second.session.executionCapacity?.phase).not.toBe('waiting_for_capacity');
    vi.useRealTimers();
  });
});

describe('execution capacity redesign E2E', () => {
  const APP = 'local_capacity_redesign_e2e';
  const redesignSessions = new Map<string, DaemonSession>();
  let seq = 0;

  function makeFakeWorker(pid = 99999000 + (++seq)): ChildProcess {
    return Object.assign(new EventEmitter(), {
      pid,
      killed: false,
      connected: true,
      exitCode: null,
      signalCode: null,
      send: vi.fn(() => true),
      kill: vi.fn(() => true),
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    }) as unknown as ChildProcess;
  }

  function configureBot(executionConcurrency: ExecutionConcurrencyConfig): void {
    registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'codex', executionConcurrency });
  }

  function resumeAppCapacity(): void {
    initWorkerPool({
      larkAppId: APP,
      sessionReply: async () => 'om_notice',
      getSessionWorkingDir: () => dataDir,
      getActiveCount: () => redesignSessions.size,
      closeSession: () => {},
    });
    resumeExecutionCapacityQueue();
  }

  function makeRedesignSession(label: string, creator = 'ou_creator_a', backendType: 'pty' | 'tmux' = 'pty'): DaemonSession {
    const id = ++seq;
    const session = sessionStore.createSession(`oc_redesign_${id}`, `om_root_${id}`, label, 'group', 'thread', {
      freezeCreator: true,
      creatorFacts: {
        receiverBot: APP,
        kind: 'person',
        stableId: creator,
        source: 'im',
        evidenceId: `om_root_${id}`,
      },
    });
    session.larkAppId = APP;
    session.creatorOpenId = creator;
    session.backendType = backendType;
    if (backendType === 'tmux') {
      session.persistentBackendTarget = { backendType: 'tmux', sessionName: `botmux-${session.sessionId}`, socketName: 'test-sock' };
    }
    sessionStore.updateSession(session);
    const ds = {
      session,
      worker: null,
      larkAppId: APP,
      chatId: session.chatId,
      chatType: 'group',
      scope: 'thread',
      workerPort: null,
      workerToken: null,
      hasHistory: true,
      lastScreenStatus: 'idle',
      spawnedAt: Date.now(),
      lastMessageAt: Date.now(),
    } as DaemonSession;
    redesignSessions.set(activeSessionKey(ds), ds);
    return ds;
  }

  function recordFor(ds: DaemonSession) {
    return sessionStore.readExecutionCapacityState(APP)?.records[ds.session.sessionId];
  }

  async function bootWorker(ds: DaemonSession, turnId: string, bg = 1): Promise<ChildProcess> {
    const child = ds.worker!;
    child.emit('message', { type: 'worker_ipc_ready' });
    child.emit('message', { type: 'ready', port: 1234, token: 'tok', cliId: 'codex', cliVersion: 'test' });
    await vi.advanceTimersByTimeAsync(0);
    child.emit('message', { type: 'screen_update', content: `working-${turnId}`, status: 'working', turnId, backgroundTasks: bg });
    child.emit('message', { type: 'native_input_consumed', turnId });
    await vi.advanceTimersByTimeAsync(0);
    return child;
  }

  async function emitDeliveredFinal(ds: DaemonSession, child: ChildProcess, turnId: string, bg = 0): Promise<void> {
    const ledger = new TurnSendLedger(dataDir);
    try {
      await ledger.execute(
        { larkAppId: APP, sessionId: ds.session.sessionId, turnId },
        'final', `done-${turnId}`, async () => `om_final_${turnId}`,
      );
    } finally {
      ledger.close();
    }
    child.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId,
      status: 'completed',
      backgroundTasks: bg,
    });
    if (bg === 0) {
      child.emit('message', {
        type: 'screen_update',
        content: `idle-${turnId}`,
        status: 'idle',
        backgroundTasks: 0,
      });
    }
    await vi.advanceTimersByTimeAsync(0);
    drainExecutionCapacityQueue();
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-12-16T16:00:00Z'));
    seq = 0;
    redesignSessions.clear();
    spawnWorkerMock.mockReset();
    spawnWorkerMock.mockImplementation(() => makeFakeWorker());
    probePersistentMock.mockReset();
    probePersistentMock.mockReturnValue('missing');
    __testOnly_resetTurnTerminalReportingClis();
    configureBot({ enabled: true, defaultPerInitiator: 1, totalPerBot: 1 });
    sessionStore.init(APP);
    setActiveSessionsRegistry(redesignSessions);
    initWorkerPool({
      sessionReply: async () => 'om_notice',
      getSessionWorkingDir: () => dataDir,
      getActiveCount: () => redesignSessions.size,
      closeSession: () => {},
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['delivered', true],
    ['unanswered', false],
    ['progress-only', false],
    ['auxiliary-only', false],
    ['older-attempt', false],
    ['failed-terminal', false],
    ['detoured-final', false],
    ['toggle-disabled', false],
  ] as const)(
    'foreground release ahead of lingering background tasks matches exact final evidence (%s)',
    async (scenario, expectEarlyRelease) => {
      configureBot({
        enabled: true,
        defaultPerInitiator: 1,
        totalPerBot: 1,
        releaseOnDeliveredFinal: scenario !== 'toggle-disabled',
      });
      const first = makeRedesignSession('first');
      const second = makeRedesignSession('second');
      expect(forkWorker(first, 'work-1', { resume: false, turnId: 'om_first' })).toBe(true);
      expect(forkWorker(second, 'work-2', { resume: false, turnId: 'om_second' })).toBe(true);
      const child = await bootWorker(first, 'om_first', 1);
      expect(spawnWorkerMock).toHaveBeenCalledTimes(1);

      const ledger = new TurnSendLedger(dataDir);
      try {
        if (scenario === 'delivered' || scenario === 'failed-terminal' || scenario === 'toggle-disabled') {
          await ledger.execute(
            { larkAppId: APP, sessionId: first.session.sessionId, turnId: 'om_first' },
            'final', 'done', async () => 'om_confirmed',
          );
        } else if (scenario === 'progress-only') {
          await ledger.execute(
            { larkAppId: APP, sessionId: first.session.sessionId, turnId: 'om_first' },
            'progress', 'still working', async () => 'om_prog',
          );
        } else if (scenario === 'auxiliary-only') {
          await ledger.execute(
            { larkAppId: APP, sessionId: first.session.sessionId, turnId: 'om_first' },
            'auxiliary', 'aux note', async () => 'om_aux',
          );
        } else if (scenario === 'older-attempt') {
          await ledger.execute(
            { larkAppId: APP, sessionId: first.session.sessionId, turnId: 'om_first', dispatchAttempt: 1 },
            'final', 'old attempt done', async () => 'om_old',
          );
        } else if (scenario === 'detoured-final') {
          await ledger.execute(
            { larkAppId: APP, sessionId: first.session.sessionId, turnId: 'om_first' },
            'final', 'detoured done', async () => 'om_detoured',
            {
              marker: {
                responseKind: 'final',
                deliveryKind: 'detoured_send',
                targetChatId: 'oc_foreign_chat',
                targetRootMessageId: 'om_foreign_root',
                content: 'detoured done',
              },
            },
          );
        }
      } finally {
        ledger.close();
      }

      drainExecutionCapacityQueue();
      expect(spawnWorkerMock).toHaveBeenCalledTimes(1);

      child.emit('message', {
        type: 'turn_terminal',
        sessionId: first.session.sessionId,
        turnId: 'om_first',
        status: scenario === 'failed-terminal' ? 'failed' : 'completed',
        backgroundTasks: 1,
      });
      await vi.advanceTimersByTimeAsync(0);
      drainExecutionCapacityQueue();

      if (expectEarlyRelease) {
        expect(spawnWorkerMock).toHaveBeenCalledTimes(2);
        expect(recordFor(first)?.token).toBeUndefined();
        expect(recordFor(first)?.backgroundTasks).toBe(1);
        expect(recordFor(first)?.detachedBackgroundTasks).toBe(1);
        expect(recordFor(first)?.reason).toBe('foreground_delivered_background_detached');
        expect(recordFor(second)?.token).toBeTruthy();

        first.workerReady = true;
        expect(sendWorkerInput(first, 'follow-up after early release', 'om_first_followup')).toBe(true);
        expect(recordFor(first)?.phase).toBe('waiting_for_capacity');
        expect(recordFor(first)?.pending).toHaveLength(1);
      } else {
        expect(spawnWorkerMock).toHaveBeenCalledTimes(1);
        expect(recordFor(first)?.token).toBeTruthy();
        expect(recordFor(second)?.phase).toBe('waiting_for_capacity');
      }
    },
  );

  it('handles reverse ordering: turn_terminal(completed, bg=1) BEFORE final receipt (IPC and out-of-band)', async () => {
    for (const mode of ['ipc', 'out-of-band'] as const) {
      const first = makeRedesignSession(`rev-first-${mode}`, `ou_${mode}`);
      const second = makeRedesignSession(`rev-second-${mode}`, `ou_${mode}`);
      configureBot({ enabled: true, defaultPerInitiator: 1, totalPerBot: 1 });
      const baseSpawns = spawnWorkerMock.mock.calls.length;

      expect(forkWorker(first, 'work', { resume: false, turnId: `om_rev_${mode}` })).toBe(true);
      expect(forkWorker(second, 'wait', { resume: false, turnId: `om_wait_${mode}` })).toBe(true);
      const child = await bootWorker(first, `om_rev_${mode}`, 1);

      child.emit('message', {
        type: 'turn_terminal',
        sessionId: first.session.sessionId,
        turnId: `om_rev_${mode}`,
        status: 'completed',
        backgroundTasks: 1,
      });
      await vi.advanceTimersByTimeAsync(0);
      drainExecutionCapacityQueue();
      expect(spawnWorkerMock).toHaveBeenCalledTimes(baseSpawns + 1);
      expect(recordFor(first)?.token).toBeTruthy();

      const ledger = new TurnSendLedger(dataDir);
      try {
        await ledger.execute(
          { larkAppId: APP, sessionId: first.session.sessionId, turnId: `om_rev_${mode}` },
          'final', 'late final', async () => `om_late_${mode}`,
        );
      } finally {
        ledger.close();
      }

      if (mode === 'ipc') {
        child.emit('message', {
          type: 'explicit_reply_observed',
          sessionId: first.session.sessionId,
          turnId: `om_rev_${mode}`,
          messageId: `om_late_${mode}`,
          responseKind: 'final',
          deliveryKind: 'current_session_send',
        });
        await vi.advanceTimersByTimeAsync(0);
      } else {
        drainExecutionCapacityQueue();
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(spawnWorkerMock).toHaveBeenCalledTimes(baseSpawns + 2);
      expect(recordFor(first)?.token).toBeUndefined();
      expect(recordFor(first)?.detachedBackgroundTasks).toBe(1);
      expect(recordFor(second)?.token).toBeTruthy();

      const secondChild = await bootWorker(second, `om_wait_${mode}`, 0);
      secondChild.emit('message', { type: 'turn_terminal', sessionId: second.session.sessionId, turnId: `om_wait_${mode}`, status: 'completed' });
      secondChild.emit('message', { type: 'screen_update', content: 'done', status: 'idle', turnId: `om_wait_${mode}`, backgroundTasks: 0 });
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it('fixes screen_update(idle, bg=0) arriving BEFORE turn_terminal with zero trailing frames (H2)', async () => {
    configureBot({ enabled: true, defaultPerInitiator: 1, totalPerBot: 1, postTerminalIdleGraceMs: 5_000 });
    const first = makeRedesignSession('idle-before-terminal');
    const second = makeRedesignSession('waiter-h2');
    expect(forkWorker(first, 'work', { resume: false, turnId: 'om_h2' })).toBe(true);
    expect(forkWorker(second, 'wait', { resume: false, turnId: 'om_h2_b' })).toBe(true);
    const child = await bootWorker(first, 'om_h2', 0);

    child.emit('message', { type: 'screen_update', content: 'prompt ready', status: 'idle', turnId: 'om_h2', backgroundTasks: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(recordFor(first)?.token).toBeTruthy();

    child.emit('message', { type: 'turn_terminal', sessionId: first.session.sessionId, turnId: 'om_h2', status: 'completed' });
    await vi.advanceTimersByTimeAsync(0);
    expect(recordFor(first)?.backgroundTasks).toBeUndefined();

    await vi.advanceTimersByTimeAsync(2_000);
    drainExecutionCapacityQueue();
    expect(spawnWorkerMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(4_000);
    drainExecutionCapacityQueue();
    expect(spawnWorkerMock).toHaveBeenCalledTimes(2);
    expect(recordFor(first)?.token).toBeUndefined();
    expect(recordFor(first)?.reason).toBe('post_terminal_idle_reconciled');
    expect(recordFor(second)?.token).toBeTruthy();
  });

  it('settles turn_input_superseded and prevents permanent inFlight slot leak', async () => {
    const first = makeRedesignSession('superseded');
    const second = makeRedesignSession('after-superseded');
    expect(forkWorker(first, 'work', { resume: false, turnId: 'om_sup' })).toBe(true);
    expect(forkWorker(second, 'wait', { resume: false, turnId: 'om_sup_b' })).toBe(true);
    const child = await bootWorker(first, 'om_sup', 0);

    child.emit('message', {
      type: 'turn_input_superseded',
      turnId: 'om_sup',
      reason: 'structured_pre_start_expired',
      rememberTerminal: true,
    });
    child.emit('message', { type: 'screen_update', content: 'idle', status: 'idle', turnId: 'om_sup', backgroundTasks: 0 });
    await vi.advanceTimersByTimeAsync(0);
    drainExecutionCapacityQueue();

    expect(recordFor(first)?.inFlight).toEqual([]);
    expect(recordFor(first)?.token).toBeUndefined();
    expect(spawnWorkerMock).toHaveBeenCalledTimes(2);
    expect(recordFor(second)?.token).toBeTruthy();
  });

  it('releases slot on post-ready worker crash exit without replaying uncertain input', async () => {
    const first = makeRedesignSession('crash-worker', 'ou_crash', 'pty');
    const second = makeRedesignSession('after-crash', 'ou_crash', 'pty');
    expect(forkWorker(first, 'risky write', { resume: false, turnId: 'om_crash' })).toBe(true);
    expect(forkWorker(second, 'next task', { resume: false, turnId: 'om_after_crash' })).toBe(true);
    const child = await bootWorker(first, 'om_crash', 0);

    Object.assign(child, { exitCode: 137, signalCode: 'SIGKILL', connected: false });
    child.emit('exit', 137, 'SIGKILL');
    await vi.advanceTimersByTimeAsync(0);
    drainExecutionCapacityQueue();

    expect(recordFor(first)?.token).toBeUndefined();
    expect(recordFor(first)?.phase).toBe('reconciliation_required');
    expect(recordFor(first)?.reason).toBe('worker_exited_outcome_unknown');
    expect(recordFor(first)?.inFlight).toHaveLength(1);
    expect(spawnWorkerMock).toHaveBeenCalledTimes(2);
    expect(recordFor(second)?.token).toBeTruthy();
  });

  it('requeues a prepared (never IPC-dispatched) input on worker exit instead of silently archiving it', () => {
    configureBot({ enabled: true, defaultPerInitiator: 1, totalPerBot: 1 });
    const ds = makeRedesignSession('prepared-exit', 'ou_prep', 'pty');
    const policy = resolveExecutionConcurrencyPolicy({ enabled: true, defaultPerInitiator: 1, totalPerBot: 1 });
    const request = {
      id: 'cap-prep-exit-r1', kind: 'input' as const, turnId: 'om_prep_exit',
      payload: { content: 'never sent' }, admittedAt: Date.now(), state: 'prepared' as const,
    };
    const admission = admitExecutionCapacity({ botId: APP, sessionId: ds.session.sessionId, request, policy, bootId: 'boot-prep' });
    expect(admission.kind).toBe('dispatch');
    const token = admission.kind === 'dispatch' ? admission.token : '';
    markExecutionCapacitySpawn(APP, ds.session.sessionId, token, 0);
    expect(recordFor(ds)?.inFlight[0]?.state).toBe('prepared');

    const released = reconcileExecutionCapacityWorkerExit({
      botId: APP, sessionId: ds.session.sessionId, generation: 0, token, backingAbsent: true,
    });

    expect(released).toBe(true);
    const rec = recordFor(ds)!;
    expect(rec.token).toBeUndefined();
    expect(rec.phase).toBe('waiting_for_capacity');
    expect(rec.pending).toHaveLength(1);
    expect(rec.pending[0].turnId).toBe('om_prep_exit');
    expect(rec.history).toHaveLength(0);
    // The requeued turn is still selectable by the durable dequeuer.
    const selected = dequeueExecutionCapacity({
      botId: APP, policy, bootId: 'boot-prep', now: Date.now(),
      registered: () => true, canSendFollowup: () => false, allowed: () => true,
    });
    expect(selected?.sessionId).toBe(ds.session.sessionId);
    expect(selected?.request.turnId).toBe('om_prep_exit');
  });

  it('H5c stale reconciliation requeues a prepared spawn-attempted input whose worker PID is gone', () => {
    configureBot({ enabled: true, defaultPerInitiator: 1, totalPerBot: 1 });
    const ds = makeRedesignSession('prepared-h5c', 'ou_prep_h5c', 'pty');
    const policy = resolveExecutionConcurrencyPolicy({ enabled: true, defaultPerInitiator: 1, totalPerBot: 1 });
    const request = {
      id: 'cap-prep-h5c-r1', kind: 'input' as const, turnId: 'om_prep_h5c',
      payload: { content: 'never sent h5c' }, admittedAt: Date.now(), state: 'prepared' as const,
    };
    const admission = admitExecutionCapacity({ botId: APP, sessionId: ds.session.sessionId, request, policy, bootId: 'boot-h5c' });
    expect(admission.kind).toBe('dispatch');
    const token = admission.kind === 'dispatch' ? admission.token : '';
    markExecutionCapacitySpawn(APP, ds.session.sessionId, token, 0);

    const result = reconcileExecutionCapacityStaleSlots({
      botId: APP, policy, bootId: 'boot-h5c', now: Date.now(),
      inspect: () => ({
        hasLiveWorker: false, workerGeneration: 0, workerPidGone: true,
        nonPersistentBackend: true, backingProbe: 'missing',
      }),
    });

    expect(result.released.some(item => item.sessionId === ds.session.sessionId)).toBe(true);
    const rec = recordFor(ds)!;
    expect(rec.phase).toBe('waiting_for_capacity');
    expect(rec.pending).toHaveLength(1);
    expect(rec.pending[0].turnId).toBe('om_prep_h5c');
    expect(rec.history).toHaveLength(0);
  });

  it('enforces safety-bounded activity timeouts: T2 postTerminalStaleMs, T3a idleUnsettledStaleMs, T3b usageLimitReleaseMs, and active progress resets clock', async () => {
    configureBot({
      enabled: true,
      defaultPerInitiator: 2,
      totalPerBot: 1,
      postTerminalStaleMs: 60_000,
      idleUnsettledStaleMs: 30_000,
      usageLimitReleaseMs: 20_000,
    });

    const bgSession = makeRedesignSession('t2-bg');
    const waiter1 = makeRedesignSession('t2-waiter');
    expect(forkWorker(bgSession, 'bg-work', { resume: false, turnId: 'om_t2' })).toBe(true);
    expect(forkWorker(waiter1, 'wait-1', { resume: false, turnId: 'om_t2_w' })).toBe(true);
    const bgChild = await bootWorker(bgSession, 'om_t2', 2);
    bgChild.emit('message', { type: 'turn_terminal', sessionId: bgSession.session.sessionId, turnId: 'om_t2', status: 'completed', backgroundTasks: 2 });
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(40_000);
    bgChild.emit('message', { type: 'screen_update', content: 'background step 2 output', status: 'idle', turnId: 'om_t2', backgroundTasks: 2 });
    await vi.advanceTimersByTimeAsync(25_000);
    drainExecutionCapacityQueue();
    expect(spawnWorkerMock).toHaveBeenCalledTimes(1);
    expect(recordFor(bgSession)?.token).toBeTruthy();

    await vi.advanceTimersByTimeAsync(40_000);
    drainExecutionCapacityQueue();
    expect(spawnWorkerMock).toHaveBeenCalledTimes(2);
    expect(recordFor(bgSession)?.token).toBeUndefined();
    expect(recordFor(bgSession)?.reason).toBe('post_terminal_stale_timeout');
    expect(recordFor(bgSession)?.detachedBackgroundTasks).toBe(2);

    const waiter2 = makeRedesignSession('t3a-waiter');
    expect(forkWorker(waiter2, 'wait-2', { resume: false, turnId: 'om_t3a_w' })).toBe(true);
    const w1Child = await bootWorker(waiter1, 'om_t2_w', 0);
    w1Child.emit('message', { type: 'screen_update', content: 'idle prompt', status: 'idle', turnId: 'om_t2_w', backgroundTasks: 0 });
    await vi.advanceTimersByTimeAsync(15_000);
    drainExecutionCapacityQueue();
    expect(spawnWorkerMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(20_000);
    drainExecutionCapacityQueue();
    expect(spawnWorkerMock).toHaveBeenCalledTimes(3);
    expect(recordFor(waiter1)?.token).toBeUndefined();
    expect(recordFor(waiter1)?.reason).toBe('idle_unsettled_timeout');

    const waiter3 = makeRedesignSession('t3b-waiter');
    expect(forkWorker(waiter3, 'wait-3', { resume: false, turnId: 'om_t3b_w' })).toBe(true);
    const w2Child = await bootWorker(waiter2, 'om_t3a_w', 0);
    w2Child.emit('message', { type: 'turn_terminal', sessionId: waiter2.session.sessionId, turnId: 'om_t3a_w', status: 'completed', backgroundTasks: 1 });
    w2Child.emit('message', { type: 'screen_update', content: 'rate limited', status: 'limited', turnId: 'om_t3a_w', backgroundTasks: 1 });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(25_000);
    drainExecutionCapacityQueue();
    expect(spawnWorkerMock).toHaveBeenCalledTimes(4);
    expect(recordFor(waiter2)?.token).toBeUndefined();
    expect(recordFor(waiter2)?.reason).toBe('usage_limit_yielded');
  });

  it('reproduces the 15-slot production incident (5 active + 7 bg-stuck + 3 unreconciled + 37 queued) and drains safely', { timeout: 60_000 }, async () => {
    configureBot({
      enabled: true,
      defaultPerInitiator: 50,
      totalPerBot: 15,
      postTerminalStaleMs: 60_000,
      reconciliationStaleMs: 120_000,
    });

    const active = Array.from({ length: 5 }, (_, i) => makeRedesignSession(`active-${i}`, 'ou_ops'));
    const bgDelivered = Array.from({ length: 5 }, (_, i) => makeRedesignSession(`bg-del-${i}`, 'ou_ops'));
    const bgUnanswered = Array.from({ length: 2 }, (_, i) => makeRedesignSession(`bg-unans-${i}`, 'ou_ops'));
    const unrecTmux = makeRedesignSession('unrec-tmux', 'ou_ops', 'tmux');
    const unrecPtys = [makeRedesignSession('unrec-pty-0', 'ou_ops', 'pty'), makeRedesignSession('unrec-pty-1', 'ou_ops', 'pty')];

    const allInitial = [...active, ...bgDelivered, ...bgUnanswered, unrecTmux, ...unrecPtys];
    for (const [idx, ds] of allInitial.entries()) {
      expect(forkWorker(ds, `init-${idx}`, { resume: false, turnId: `om_init_${idx}` })).toBe(true);
      await bootWorker(ds, `om_init_${idx}`, idx >= 5 && idx < 12 ? 1 : 0);
    }
    expect(spawnWorkerMock).toHaveBeenCalledTimes(15);

    probePersistentMock.mockReturnValue('unknown');
    sessionStore.mutateExecutionCapacity(APP, state => {
      for (const ds of [unrecTmux, ...unrecPtys]) {
        const rec = state.records[ds.session.sessionId];
        rec.phase = 'reconciliation_required';
        rec.reason = 'backing_process_unreconciled';
        rec.bootId = 'previous-boot';
        ds.worker = null;
      }
    });

    const waiters = Array.from({ length: 37 }, (_, i) => makeRedesignSession(`waiter-${i}`, `ou_user_${i % 6}`));
    for (const [i, ds] of waiters.entries()) {
      expect(forkWorker(ds, `queued-${i}`, { resume: false, turnId: `om_q_${i}` })).toBe(true);
      expect(recordFor(ds)?.phase).toBe('waiting_for_capacity');
    }
    expect(spawnWorkerMock).toHaveBeenCalledTimes(15);

    const ledger = new TurnSendLedger(dataDir);
    try {
      for (const [i, ds] of bgDelivered.entries()) {
        await ledger.execute(
          { larkAppId: APP, sessionId: ds.session.sessionId, turnId: `om_init_${5 + i}` },
          'final', 'answer delivered', async () => `om_final_${i}`,
        );
      }
    } finally {
      ledger.close();
    }
    for (const [i, ds] of [...bgDelivered, ...bgUnanswered].entries()) {
      ds.worker!.emit('message', {
        type: 'turn_terminal',
        sessionId: ds.session.sessionId,
        turnId: `om_init_${5 + i}`,
        status: 'completed',
        backgroundTasks: 1,
      });
    }
    await vi.advanceTimersByTimeAsync(0);
    drainExecutionCapacityQueue();

    expect(spawnWorkerMock).toHaveBeenCalledTimes(20);
    for (const ds of active) expect(recordFor(ds)?.token).toBeTruthy();
    for (const ds of bgUnanswered) expect(recordFor(ds)?.token).toBeTruthy();
    for (const ds of bgDelivered) expect(recordFor(ds)?.detachedBackgroundTasks).toBe(1);

    probePersistentMock.mockReturnValue('missing');
    for (let step = 1; step <= 4; step++) {
      vi.setSystemTime(Date.now() + 35_000);
      for (const [i, ds] of active.entries()) {
        ds.worker!.emit('message', { type: 'screen_update', content: `active-progress-${step}-${i}`, status: 'working', turnId: `om_init_${i}`, backgroundTasks: 0 });
      }
      await vi.advanceTimersByTimeAsync(0);
      drainExecutionCapacityQueue();
    }

    expect(spawnWorkerMock).toHaveBeenCalledTimes(25);
    for (const ds of active) expect(recordFor(ds)?.token).toBeTruthy();
    expect(recordFor(unrecTmux)?.token).toBeUndefined();
    expect(recordFor(unrecTmux)?.phase).toBe('reconciliation_required');
    for (const pty of unrecPtys) {
      expect(recordFor(pty)?.token).toBeUndefined();
      expect(recordFor(pty)?.phase).toBe('reconciliation_required');
    }

    const summary = summarizeExecutionCapacity(APP);
    expect(summary.heldTotal).toBe(15);
    expect(summary.detachedBackgroundSessions).toBe(7);
    expect(summary.waiting).toBe(27);
    expect(queryExecutionCapacity(APP).length).toBeGreaterThanOrEqual(52);
  });

  it('paces cold starts across waves via maxColdStartsPerDrain without blocking live follow-ups', async () => {
    configureBot({
      enabled: true,
      defaultPerInitiator: 10,
      totalPerBot: 1,
      maxColdStartsPerDrain: 2,
      coldStartSpacingMs: 1_000,
    });
    const holder = makeRedesignSession('holder', 'ou_pace');
    expect(forkWorker(holder, 'hold', { resume: false, turnId: 'om_hold' })).toBe(true);
    drainExecutionCapacityQueue();
    await bootWorker(holder, 'om_hold', 0);

    const queued = Array.from({ length: 6 }, (_, i) => makeRedesignSession(`cold-${i}`, `ou_p_${i}`));
    for (const [i, ds] of queued.entries()) {
      expect(forkWorker(ds, `cold-task-${i}`, { resume: false, turnId: `om_cold_${i}` })).toBe(true);
    }
    expect(spawnWorkerMock).toHaveBeenCalledTimes(1);

    configureBot({
      enabled: true,
      defaultPerInitiator: 10,
      totalPerBot: 7,
      maxColdStartsPerDrain: 2,
      coldStartSpacingMs: 1_000,
    });

    await vi.advanceTimersByTimeAsync(1_000);
    drainExecutionCapacityQueue();
    expect(spawnWorkerMock).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(spawnWorkerMock).toHaveBeenCalledTimes(5);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(spawnWorkerMock).toHaveBeenCalledTimes(7);
  });

  it('recovers stale unstarted reserved slot after reservedStaleMs (T1)', async () => {
    configureBot({
      enabled: true,
      defaultPerInitiator: 2,
      totalPerBot: 1,
      reservedStaleMs: 30_000,
    });
    const stuck = makeRedesignSession('stuck-reserved', 'ou_t1_stuck');
    const waiter = makeRedesignSession('waiter-t1', 'ou_t1_waiter');
    const policy = resolveExecutionConcurrencyPolicy({ enabled: true, defaultPerInitiator: 2, totalPerBot: 1, reservedStaleMs: 30_000 });
    const admission = admitExecutionCapacity({
      botId: APP,
      sessionId: stuck.session.sessionId,
      request: { id: 'req-stuck', kind: 'fork', turnId: 'om_stuck', payload: { content: 'stuck' }, state: 'prepared', admittedAt: Date.now() },
      policy,
      bootId: 'boot-test',
    });
    expect(admission.kind).toBe('dispatch');
    expect(forkWorker(waiter, 'next', { resume: false, turnId: 'om_t1_next' })).toBe(true);
    expect(spawnWorkerMock).toHaveBeenCalledTimes(0);

    await vi.advanceTimersByTimeAsync(35_000);
    drainExecutionCapacityQueue();
    expect(recordFor(stuck)?.reason).toBe('reserved_stale_timeout');
    expect(spawnWorkerMock).toHaveBeenCalledTimes(1);
  });

  it('defaults queueStrategy to fair_round_robin with a 20-minute opt-in warm window and rejects invalid values', () => {
    const defaults = resolveExecutionConcurrencyPolicy({ enabled: true });
    expect(defaults.queueStrategy).toBe('fair_round_robin');
    expect(defaults.warmContinuationWindowMs).toBe(20 * 60_000);
    expect(resolveExecutionConcurrencyPolicy({ enabled: true, queueStrategy: 'continuous_delivery' }).queueStrategy)
      .toBe('continuous_delivery');

    const overridden = resolveExecutionConcurrencyPolicy(
      { enabled: true, queueStrategy: 'fifo', warmContinuationWindowMs: 60_000 },
      { queueStrategy: 'fair_round_robin', warmContinuationWindowMs: 'unlimited' },
    );
    expect(overridden.queueStrategy).toBe('fair_round_robin');
    expect(overridden.warmContinuationWindowMs).toBe(Infinity);

    const zeroWindow = resolveExecutionConcurrencyPolicy({ enabled: true, warmContinuationWindowMs: 0 });
    expect(zeroWindow.warmContinuationWindowMs).toBe(0);

    expect(() => normalizeExecutionConcurrencyConfig({ queueStrategy: 'unknown_mode' }))
      .toThrow('invalid executionConcurrency.queueStrategy');
  });

  it('continuous_delivery (explicit opt-in) prioritizes same-session warm follow-ups ahead of queued new sessions while binding strictly to sessionId and respecting concurrency caps', async () => {
    configureBot({
      enabled: true,
      defaultPerInitiator: 2,
      totalPerBot: 1,
      releaseOnDeliveredFinal: true,
      queueStrategy: 'continuous_delivery',
    });

    const sessionA = makeRedesignSession('warm-a', 'ou_alice');
    const sessionB = makeRedesignSession('cold-b', 'ou_bob');
    const sessionC = makeRedesignSession('cold-c', 'ou_carol');
    const sessionANew = makeRedesignSession('cold-a-new', 'ou_alice');

    // Round 1: sessionA executes and delivers final cleanly.
    expect(forkWorker(sessionA, 'a-turn-1', { resume: false, turnId: 'om_a_1' })).toBe(true);
    const workerA = await bootWorker(sessionA, 'om_a_1', 0);

    // Meanwhile cold sessions B and C queue up behind A.
    expect(forkWorker(sessionB, 'b-turn-1', { resume: false, turnId: 'om_b_1' })).toBe(true);
    expect(forkWorker(sessionC, 'c-turn-1', { resume: false, turnId: 'om_c_1' })).toBe(true);
    expect(recordFor(sessionB)?.phase).toBe('waiting_for_capacity');
    expect(recordFor(sessionC)?.phase).toBe('waiting_for_capacity');
    expect(recordFor(sessionB)?.warmContinuation).toBeUndefined();

    // A finishes turn 1 -> B takes the single slot.
    await emitDeliveredFinal(sessionA, workerA, 'om_a_1', 0);
    expect(recordFor(sessionA)?.lastDeliveredAt).toBeDefined();
    expect(recordFor(sessionB)?.token).toBeDefined();
    const workerB = await bootWorker(sessionB, 'om_b_1', 0);

    // 30s later: Alice sends a brand-new session (sessionANew) AND a follow-up on sessionA.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(forkWorker(sessionANew, 'a-new-1', { resume: false, turnId: 'om_anew_1' })).toBe(true);
    sessionA.workerReady = true;
    expect(sendWorkerInput(sessionA, 'a-turn-2', 'om_a_2')).toBe(true);

    // Strict sessionId binding: sessionA enters L0 warm lane (position 1); sessionANew stays in L1 standard lane.
    expect(recordFor(sessionA)?.warmContinuation).toBe(true);
    expect(recordFor(sessionA)?.queueNotice?.position).toBe(1);
    expect(sessionA.session.executionCapacity?.queueLane).toBe('warm');
    expect(recordFor(sessionANew)?.warmContinuation).toBeUndefined();
    expect(sessionANew.session.executionCapacity?.queueLane).toBeUndefined();

    const summary = summarizeExecutionCapacity(APP);
    expect(summary.heldTotal).toBe(1);
    expect(summary.waiting).toBe(3);
    expect(summary.waitingWarm).toBe(1);
    expect(summary.waitingStandard).toBe(2);

    // When B finishes, sessionA (L0) MUST run ahead of older cold waiters C and sessionANew.
    await emitDeliveredFinal(sessionB, workerB, 'om_b_1', 0);
    expect(recordFor(sessionA)?.token).toBeDefined();
    expect(recordFor(sessionC)?.phase).toBe('waiting_for_capacity');
    expect(recordFor(sessionANew)?.phase).toBe('waiting_for_capacity');
    // Strict totalPerBot=1 cap never violated.
    expect(summarizeExecutionCapacity(APP).heldTotal).toBe(1);

    // Consecutive rounds without streak cap: A finishes turn 2, C takes the slot, A sends turn 3 within 20 min -> still L0 ahead of sessionANew.
    workerA.emit('message', { type: 'native_input_consumed', turnId: 'om_a_2' });
    await emitDeliveredFinal(sessionA, workerA, 'om_a_2', 0);
    const workerC = await bootWorker(sessionC, 'om_c_1', 0);
    await vi.advanceTimersByTimeAsync(20_000);
    sessionA.workerReady = true;
    expect(sendWorkerInput(sessionA, 'a-turn-3', 'om_a_3')).toBe(true);
    expect(recordFor(sessionA)?.warmContinuation).toBe(true);

    await emitDeliveredFinal(sessionC, workerC, 'om_c_1', 0);
    expect(recordFor(sessionA)?.token).toBeDefined();
    expect(recordFor(sessionANew)?.phase).toBe('waiting_for_capacity');

    // Finish turn 3 -> sessionANew now drains; then wait past 20-min window (21 min) -> A falls back to L1!
    workerA.emit('message', { type: 'native_input_consumed', turnId: 'om_a_3' });
    await emitDeliveredFinal(sessionA, workerA, 'om_a_3', 0);
    const workerANew = await bootWorker(sessionANew, 'om_anew_1', 0);
    const sessionD = makeRedesignSession('cold-d', 'ou_dave');
    expect(forkWorker(sessionD, 'd-turn-1', { resume: false, turnId: 'om_d_1' })).toBe(true);

    await vi.advanceTimersByTimeAsync(21 * 60_000);
    sessionA.workerReady = true;
    expect(sendWorkerInput(sessionA, 'a-turn-4-cold', 'om_a_4')).toBe(true);
    expect(recordFor(sessionA)?.warmContinuation).toBeUndefined();
    expect(sessionA.session.executionCapacity?.queueLane).toBeUndefined();

    // Since A missed the 20-min window, Dave's queued sessionD runs before A.
    await emitDeliveredFinal(sessionANew, workerANew, 'om_anew_1', 0);
    expect(recordFor(sessionD)?.token).toBeDefined();
    expect(recordFor(sessionA)?.phase).toBe('waiting_for_capacity');
  });

  it('continuous_delivery does not grant warm lane after failed turn and never head-of-line blocks other initiators at perInitiator cap', async () => {
    configureBot({
      enabled: true,
      defaultPerInitiator: 1,
      totalPerBot: 2,
      releaseOnDeliveredFinal: true,
      queueStrategy: 'continuous_delivery',
    });

    const a1 = makeRedesignSession('a-fail', 'ou_alice');
    const a2 = makeRedesignSession('a-hold', 'ou_alice');
    const b1 = makeRedesignSession('b-hold', 'ou_bob');
    const c1 = makeRedesignSession('c-wait', 'ou_carol');

    // a1 fails its turn -> must NOT stamp lastDeliveredAt.
    expect(forkWorker(a1, 'a1-fail', { resume: false, turnId: 'om_a1_fail' })).toBe(true);
    const workerA1 = await bootWorker(a1, 'om_a1_fail', 0);
    workerA1.emit('message', { type: 'turn_terminal', sessionId: a1.session.sessionId, turnId: 'om_a1_fail', status: 'failed', backgroundTasks: 0 });
    workerA1.emit('message', { type: 'screen_update', content: 'idle-fail', status: 'idle', backgroundTasks: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(recordFor(a1)?.token).toBeUndefined();
    expect(recordFor(a1)?.lastDeliveredAt).toBeUndefined();

    // Occupy both slots (a2 for Alice, b1 for Bob); queue c1 (Carol), then follow-up on failed a1.
    expect(forkWorker(a2, 'a2-run', { resume: false, turnId: 'om_a2' })).toBe(true);
    await bootWorker(a2, 'om_a2', 0);
    expect(forkWorker(b1, 'b1-run', { resume: false, turnId: 'om_b1' })).toBe(true);
    const workerB1 = await bootWorker(b1, 'om_b1', 0);
    expect(forkWorker(c1, 'c1-run', { resume: false, turnId: 'om_c1' })).toBe(true);
    a1.workerReady = true;
    expect(sendWorkerInput(a1, 'a1-retry', 'om_a1_retry')).toBe(true);
    expect(recordFor(a1)?.warmContinuation).toBeUndefined();

    // When Bob finishes, Alice is STILL at perInitiator=1 (a2 running), so Carol (c1) takes the free slot.
    await emitDeliveredFinal(b1, workerB1, 'om_b1', 0);
    expect(recordFor(c1)?.token).toBeDefined();
    expect(recordFor(a1)?.phase).toBe('waiting_for_capacity');
  });

  it('fair_round_robin ignores warm continuation and rotates strictly by initiator', async () => {
    configureBot({
      enabled: true,
      defaultPerInitiator: 2,
      totalPerBot: 1,
      releaseOnDeliveredFinal: true,
      queueStrategy: 'fair_round_robin',
    });

    const sessionA = makeRedesignSession('rr-a', 'ou_alice');
    const sessionB = makeRedesignSession('rr-b', 'ou_bob');
    const sessionC = makeRedesignSession('rr-c', 'ou_carol');

    expect(forkWorker(sessionA, 'a-1', { resume: false, turnId: 'om_rr_a1' })).toBe(true);
    const workerA = await bootWorker(sessionA, 'om_rr_a1', 0);
    expect(forkWorker(sessionB, 'b-1', { resume: false, turnId: 'om_rr_b1' })).toBe(true);
    expect(forkWorker(sessionC, 'c-1', { resume: false, turnId: 'om_rr_c1' })).toBe(true);

    // A completes -> B takes the slot.
    await emitDeliveredFinal(sessionA, workerA, 'om_rr_a1', 0);
    const workerB = await bootWorker(sessionB, 'om_rr_b1', 0);

    // A replies 10s later: under fair_round_robin it is NOT warm, and cursor is at Bob -> Carol runs before Alice!
    await vi.advanceTimersByTimeAsync(10_000);
    sessionA.workerReady = true;
    expect(sendWorkerInput(sessionA, 'a-2', 'om_rr_a2')).toBe(true);
    expect(recordFor(sessionA)?.warmContinuation).toBeUndefined();
    expect(new Set([recordFor(sessionA)?.initiator, recordFor(sessionB)?.initiator, recordFor(sessionC)?.initiator]).size).toBe(3);

    await emitDeliveredFinal(sessionB, workerB, 'om_rr_b1', 0);
    expect(recordFor(sessionC)?.token).toBeDefined();
    expect(recordFor(sessionA)?.phase).toBe('waiting_for_capacity');
  });

  it('fifo dispatches strictly in global arrival order while enforcing perInitiator caps', async () => {
    configureBot({
      enabled: true,
      defaultPerInitiator: 2,
      totalPerBot: 1,
      releaseOnDeliveredFinal: true,
      queueStrategy: 'fifo',
    });

    const a1 = makeRedesignSession('fifo-a1', 'ou_alice');
    const a2 = makeRedesignSession('fifo-a2', 'ou_alice');
    const b1 = makeRedesignSession('fifo-b1', 'ou_bob');

    // Arrival order: a1 (dispatched), a2 (queued #1), b1 (queued #2).
    expect(forkWorker(a1, 'a1', { resume: false, turnId: 'om_fifo_a1' })).toBe(true);
    const workerA1 = await bootWorker(a1, 'om_fifo_a1', 0);
    expect(forkWorker(a2, 'a2', { resume: false, turnId: 'om_fifo_a2' })).toBe(true);
    expect(forkWorker(b1, 'b1', { resume: false, turnId: 'om_fifo_b1' })).toBe(true);
    expect(recordFor(a2)?.initiator).not.toBe(recordFor(b1)?.initiator);

    // Under FIFO (unlike fair_round_robin), a2 arrived before b1 -> a2 runs before b1!
    await emitDeliveredFinal(a1, workerA1, 'om_fifo_a1', 0);
    expect(recordFor(a2)?.token).toBeDefined();
    expect(recordFor(b1)?.phase).toBe('waiting_for_capacity');
  });

  it('does not treat a seeded live-working worker as post-terminal, but still recovers after an explicit idle frame', async () => {
    configureBot({ enabled: true, defaultPerInitiator: 2, totalPerBot: 1, postTerminalStaleMs: 60_000 });
    const seeded = makeRedesignSession('seeded-still-working', 'ou_seeded_working', 'pty');
    seeded.worker = makeFakeWorker();
    seeded.workerGeneration = 1;
    seeded.session.workerGeneration = 1;
    seeded.lastScreenStatus = 'working';
    seeded.backgroundTaskCount = 0;
    resumeAppCapacity();
    const originalToken = recordFor(seeded)?.token;
    expect(originalToken).toBeDefined();
    expect(recordFor(seeded)?.inFlight).toEqual([]);

    const waiter = makeRedesignSession('seeded-working-waiter', 'ou_seeded_waiter', 'pty');
    expect(forkWorker(waiter, 'must-not-overtake-live-work', { resume: false, turnId: 'om_seeded_waiter' })).toBe(true);
    await vi.advanceTimersByTimeAsync(61_000);
    drainExecutionCapacityQueue();
    expect(recordFor(seeded)?.token).toBe(originalToken);
    expect(recordFor(seeded)?.phase).toBe('executing');
    expect(recordFor(waiter)?.phase).toBe('waiting_for_capacity');
    expect(spawnWorkerMock).not.toHaveBeenCalled();

    seeded.lastScreenStatus = 'idle';
    drainExecutionCapacityQueue();
    expect(recordFor(seeded)?.token).toBeUndefined();
    expect(recordFor(seeded)?.reason).toBe('post_terminal_stale_timeout');
    expect(spawnWorkerMock).toHaveBeenCalledTimes(1);
  });

  it('reprobes a bound reserved worker whose pre-IPC exit callback was missed', async () => {
    configureBot({ enabled: true, defaultPerInitiator: 1, totalPerBot: 1, reservedStaleMs: 60_000 });
    const ds = makeRedesignSession('reserved-bound-dead', 'ou_reserved_dead', 'pty');
    const policy = resolveExecutionConcurrencyPolicy({ enabled: true, defaultPerInitiator: 1, totalPerBot: 1, reservedStaleMs: 60_000 });
    const admission = admitExecutionCapacity({
      botId: APP, sessionId: ds.session.sessionId, policy, bootId: getDaemonBootId(),
      request: { id: 'reserved-bound-dead-request', kind: 'fork', turnId: 'om_reserved_dead',
        payload: { content: 'retry after proven death' }, state: 'prepared', admittedAt: Date.now() },
    });
    expect(admission.kind).toBe('dispatch');
    if (admission.kind !== 'dispatch') return;
    markExecutionCapacitySpawn(APP, ds.session.sessionId, admission.token, 0, admission.ownerEpoch);
    bindExecutionCapacityWorker(APP, ds.session.sessionId, admission.token, 0,
      { pid: 99999999, procStart: 'provably-dead-birth' }, admission.ownerEpoch);
    // Direct service admission deliberately bypasses the runtime projection;
    // provide the same reserved projection capacityAdmissionFor would publish.
    ds.session.executionCapacity = { phase: 'reserved', initiator: recordFor(ds)!.initiator,
      token: admission.token, pendingInputs: 0 };

    resumeAppCapacity();
    await vi.advanceTimersByTimeAsync(61_000);
    drainExecutionCapacityQueue();
    expect(spawnWorkerMock).toHaveBeenCalledTimes(1);
    expect(recordFor(ds)?.token).toBeDefined();
    expect(recordFor(ds)?.token).not.toBe(admission.token);
  });

  it('keeps an unbound spawn intent fenced because missing PID is not death evidence', async () => {
    configureBot({ enabled: true, defaultPerInitiator: 1, totalPerBot: 1, reconciliationStaleMs: 60_000 });
    const ds = makeRedesignSession('unbound-spawn-unknown', 'ou_unbound_unknown', 'pty');
    const policy = resolveExecutionConcurrencyPolicy({ enabled: true, defaultPerInitiator: 1, totalPerBot: 1, reconciliationStaleMs: 60_000 });
    const admission = admitExecutionCapacity({
      botId: APP, sessionId: ds.session.sessionId, policy, bootId: 'previous-boot',
      request: { id: 'unbound-spawn-unknown-request', kind: 'fork', turnId: 'om_unbound_unknown',
        payload: { content: 'must not spawn a successor on a guess' }, state: 'prepared', admittedAt: Date.now() },
    });
    expect(admission.kind).toBe('dispatch');
    if (admission.kind !== 'dispatch') return;
    markExecutionCapacitySpawn(APP, ds.session.sessionId, admission.token, 0, admission.ownerEpoch);
    sessionStore.mutateExecutionCapacity(APP, state => {
      const record = state.records[ds.session.sessionId];
      record.phase = 'reconciliation_required';
      record.reason = 'backing_process_unreconciled';
      record.workerPid = undefined;
      record.workerProcStart = undefined;
    });
    ds.session.executionCapacity = { phase: 'reconciliation_required', initiator: recordFor(ds)!.initiator,
      token: admission.token, pendingInputs: 0 };

    resumeAppCapacity();
    await vi.advanceTimersByTimeAsync(61_000);
    drainExecutionCapacityQueue();
    expect(spawnWorkerMock).not.toHaveBeenCalled();
    expect(recordFor(ds)?.token).toBe(admission.token);
    expect(recordFor(ds)?.phase).toBe('reconciliation_required');
    expect(recordFor(ds)?.inFlight.map(input => input.state)).toEqual(['prepared']);
  });

  it('paces direct cold admissions with no pre-existing queue through the same drain budget', async () => {
    configureBot({
      enabled: true, defaultPerInitiator: 10, totalPerBot: 10,
      maxColdStartsPerDrain: 2, coldStartSpacingMs: 1_000,
    });
    const queued = Array.from({ length: 5 }, (_, i) => makeRedesignSession(`direct-cold-${i}`, `ou_direct_${i}`));
    for (const [i, ds] of queued.entries()) {
      expect(forkWorker(ds, `direct-cold-task-${i}`, { resume: false, turnId: `om_direct_cold_${i}` })).toBe(true);
    }
    drainExecutionCapacityQueue();
    expect(spawnWorkerMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(spawnWorkerMock).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(spawnWorkerMock).toHaveBeenCalledTimes(5);
  });

  it('does not pace direct cold starts while capacity admission is disabled', () => {
    configureBot({ enabled: false, defaultPerInitiator: 10, totalPerBot: 10,
      maxColdStartsPerDrain: 1, coldStartSpacingMs: 1_000 });
    const first = makeRedesignSession('disabled-cold-0', 'ou_disabled_cold_0');
    const second = makeRedesignSession('disabled-cold-1', 'ou_disabled_cold_1');
    expect(forkWorker(first, 'disabled direct 0', { resume: false, turnId: 'om_disabled_cold_0' })).toBe(true);
    expect(forkWorker(second, 'disabled direct 1', { resume: false, turnId: 'om_disabled_cold_1' })).toBe(true);
    expect(spawnWorkerMock).toHaveBeenCalledTimes(2);
    expect(recordFor(first)?.phase).not.toBe('waiting_for_capacity');
    expect(recordFor(second)?.phase).not.toBe('waiting_for_capacity');
  });

  it('applies the cold-start budget to queued v3 subject dispatches', async () => {
    configureBot({ enabled: true, defaultPerInitiator: 2, totalPerBot: 2, maxColdStartsPerDrain: 1, coldStartSpacingMs: 1_000 });
    const policy = resolveExecutionConcurrencyPolicy({ enabled: true, defaultPerInitiator: 2, totalPerBot: 2, maxColdStartsPerDrain: 1, coldStartSpacingMs: 1_000 });
    const dispatched: string[] = [];
    const unregister: Array<() => void> = [];
    try {
      for (const index of [0, 1]) {
        const subject = { kind: 'v3_attempt' as const, receiverBot: APP, subjectId: `v3-cold-${index}`,
          runId: `run-cold-${index}`, attemptId: 'attempts/001', attemptDir: `/tmp/v3-cold-${index}` };
        const admission = admitExecutionCapacity({
          botId: APP, sessionId: subject.subjectId, subject, policy, bootId: 'v3-cold-test', forceQueue: true,
          request: { id: `v3-cold-request-${index}`, kind: 'v3_attempt', turnId: `v3-cold-turn-${index}`,
            payload: { content: `v3 cold ${index}` }, state: 'prepared', admittedAt: Date.now() },
        });
        expect(admission.kind).toBe('waiting');
        unregister.push(registerExecutionCapacitySubjectDriver(subject.subjectId, {
          receiverBot: APP, allowed: () => true, dispatch: () => { dispatched.push(subject.subjectId); },
        }));
      }
      drainExecutionCapacityQueue();
      expect(dispatched).toEqual(['v3-cold-0']);
      resumeAppCapacity();
      expect(dispatched).toEqual(['v3-cold-0']); // durable spacing survives restart
      await vi.advanceTimersByTimeAsync(1_000);
      expect(dispatched).toEqual(['v3-cold-0', 'v3-cold-1']);
    } finally {
      for (const dispose of unregister) dispose();
    }
  });

  it('tracks same-length screen changes above an unchanged footer as execution progress', async () => {
    configureBot({ enabled: true, defaultPerInitiator: 1, totalPerBot: 1,
      executionStaleMs: 60_000, staleExecutionRelease: true });
    const ds = makeRedesignSession('activity-full-content', 'ou_activity_full', 'pty');
    expect(forkWorker(ds, 'active-input', { resume: false, turnId: 'om_activity_full' })).toBe(true);
    const worker = await bootWorker(ds, 'om_activity_full', 0);
    const footer = 'Z'.repeat(128);
    worker.emit('message', { type: 'screen_update', content: `${'A'.repeat(200)}${footer}`,
      status: 'working', turnId: 'om_activity_full', backgroundTasks: 0 });
    await vi.advanceTimersByTimeAsync(0);
    const originalToken = recordFor(ds)?.token;

    await vi.advanceTimersByTimeAsync(40_000);
    const progressAt = Date.now();
    worker.emit('message', { type: 'screen_update', content: `${'B'.repeat(200)}${footer}`,
      status: 'working', turnId: 'om_activity_full', backgroundTasks: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.lastExecutionActivityAt).toBe(progressAt);
    await vi.advanceTimersByTimeAsync(30_000);
    drainExecutionCapacityQueue();
    expect(recordFor(ds)?.token).toBe(originalToken);

    await vi.advanceTimersByTimeAsync(31_000);
    drainExecutionCapacityQueue();
    expect(recordFor(ds)?.token).toBeUndefined();
    expect(recordFor(ds)?.reason).toBe('execution_stale_timeout');
  });

  it('releases a retried handoff final before terminal using its exact dispatchAttempt', async () => {
    configureBot({ enabled: true, defaultPerInitiator: 1, totalPerBot: 1, releaseOnDeliveredFinal: true });
    const first = makeRedesignSession('handoff-retry-first', 'ou_handoff_first');
    const second = makeRedesignSession('handoff-retry-second', 'ou_handoff_second');
    expect(forkWorker(first, 'retried handoff input', { resume: false, turnId: 'om_handoff_retry', dispatchAttempt: 2 })).toBe(true);
    expect(forkWorker(second, 'waiting input', { resume: false, turnId: 'om_handoff_waiting' })).toBe(true);
    await bootWorker(first, 'om_handoff_retry', 1);
    first.worker!.emit('message', { type: 'native_input_consumed', turnId: 'om_handoff_retry', dispatchAttempt: 2 });
    await vi.advanceTimersByTimeAsync(0);

    const msg = { type: 'final_output' as const, sessionId: first.session.sessionId, turnId: 'om_handoff_retry',
      dispatchAttempt: 2, lastUuid: 'handoff-retry-final', content: 'retried answer' };
    const store = new FinalOutputHandoffStore(dataDir, APP);
    try {
      const snapshot = finalOutputSnapshot(APP, msg);
      const accepted = store.accept(snapshot,
        { mode: 'thread', rootMessageId: first.session.rootMessageId }, 'ou_handoff_first', Date.now(),
        { chatId: first.chatId, chatType: 'group' });
      const record = store.claim(accepted.intentId, Date.now())!;
      expect(record.claim).toBeDefined();
      const handoff = {
        record, store, suppressed: false,
        control: {
          owns: () => store.owns(record.intentId, record.claim!),
          beforeEffect: () => store.attempting(record.intentId, record.claim!),
        },
      };
      const delivered = new Promise<boolean>(resolve => {
        __testOnly_deliverFinalOutput(first, msg, 'capacity-handoff', 0, resolve, () => true,
          undefined, undefined, undefined, { omitImages: false }, handoff);
      });
      // Start the first delivery. Advancing fake time cannot flush real async
      // publication work, so wait for completion before reading the ledger.
      await vi.advanceTimersByTimeAsync(0);
      expect(await delivered).toBe(true);
      const ledger = new TurnSendLedger(dataDir);
      try {
        expect(ledger.readFinalForAttempt({ larkAppId: APP, sessionId: first.session.sessionId,
          turnId: 'om_handoff_retry', dispatchAttempt: 2 })?.messageId).toBe('om_notice');
      } finally {
        ledger.close();
      }
      expect(recordFor(first)?.token).toBeDefined(); // terminal has not arrived yet

      first.worker!.emit('message', { type: 'turn_terminal', sessionId: first.session.sessionId,
        turnId: 'om_handoff_retry', dispatchAttempt: 2, status: 'completed', backgroundTasks: 1 });
      await vi.advanceTimersByTimeAsync(0);
      drainExecutionCapacityQueue();
      expect(recordFor(first)?.token).toBeUndefined();
      expect(recordFor(first)?.detachedBackgroundTasks).toBe(1);
      expect(spawnWorkerMock).toHaveBeenCalledTimes(2);
    } finally {
      store.close();
    }
  });

  it('does not let a historical completed turn release a different working execution', async () => {
    configureBot({ enabled: true, defaultPerInitiator: 1, totalPerBot: 1,
      releaseOnDeliveredFinal: false, postTerminalStaleMs: 60_000 });
    const first = makeRedesignSession('history-then-new-work', 'ou_history_work');
    const waiter = makeRedesignSession('history-work-waiter', 'ou_history_waiter');
    expect(forkWorker(first, 'turn one', { resume: false, turnId: 'om_history_turn_1' })).toBe(true);
    expect(forkWorker(waiter, 'waiter', { resume: false, turnId: 'om_history_waiter' })).toBe(true);
    const worker = await bootWorker(first, 'om_history_turn_1', 1);
    worker.emit('message', { type: 'turn_terminal', sessionId: first.session.sessionId,
      turnId: 'om_history_turn_1', status: 'completed', backgroundTasks: 1 });
    await vi.advanceTimersByTimeAsync(0);
    const originalToken = recordFor(first)?.token;
    expect(originalToken).toBeDefined();
    expect(recordFor(first)?.inFlight).toEqual([]);
    expect(recordFor(first)?.lastCompletedTurn?.turnId).toBe('om_history_turn_1');

    // Model restored/adopted new work with no reconstructed accepted-input row.
    first.acceptedInputTurns = undefined;
    first.currentTurnId = 'om_history_turn_2';
    first.lastScreenTurnId = 'om_history_turn_2';
    first.lastScreenTurnGeneration = recordFor(first)?.workerGeneration;
    first.lastScreenStatus = 'working';
    await vi.advanceTimersByTimeAsync(61_000);
    drainExecutionCapacityQueue();
    expect(recordFor(first)?.token).toBe(originalToken);
    expect(recordFor(waiter)?.phase).toBe('waiting_for_capacity');
    expect(spawnWorkerMock).toHaveBeenCalledTimes(1);

    // Same-turn background work retains the intended safety-bounded release.
    first.currentTurnId = 'om_history_turn_1';
    first.lastScreenTurnId = 'om_history_turn_1';
    drainExecutionCapacityQueue();
    expect(recordFor(first)?.token).toBeUndefined();
    expect(recordFor(first)?.reason).toBe('post_terminal_stale_timeout');
    expect(spawnWorkerMock).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])('vetoes an event-only different turn under apiOnly=%s', async apiOnly => {
    configureBot({ enabled: true, defaultPerInitiator: 1, totalPerBot: 1,
      releaseOnDeliveredFinal: false, postTerminalStaleMs: 60_000 });
    getBot(APP).config.apiOnly = apiOnly;
    const first = makeRedesignSession(`event-only-turn-${apiOnly}`, `ou_event_${apiOnly}`);
    const waiter = makeRedesignSession(`event-only-waiter-${apiOnly}`, `ou_event_waiter_${apiOnly}`);
    expect(forkWorker(first, 'turn one', { resume: false, turnId: 'om_event_turn_1' })).toBe(true);
    expect(forkWorker(waiter, 'waiter', { resume: false, turnId: 'om_event_waiter' })).toBe(true);
    const worker = await bootWorker(first, 'om_event_turn_1', 1);
    worker.emit('message', { type: 'turn_terminal', sessionId: first.session.sessionId,
      turnId: 'om_event_turn_1', status: 'completed', backgroundTasks: 1 });
    await vi.advanceTimersByTimeAsync(0);
    const originalToken = recordFor(first)?.token;
    expect(originalToken).toBeDefined();
    first.acceptedInputTurns = undefined;
    first.currentTurnId = undefined; // event-only: no direct currentTurnId advancement

    worker.emit('message', { type: 'screen_update', content: 'different working turn', status: 'working',
      turnId: 'om_event_turn_2', backgroundTasks: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(first.lastScreenTurnId).toBe('om_event_turn_2');
    await vi.advanceTimersByTimeAsync(61_000);
    drainExecutionCapacityQueue();
    expect(recordFor(first)?.token).toBe(originalToken);
    expect(recordFor(waiter)?.phase).toBe('waiting_for_capacity');
    expect(spawnWorkerMock).toHaveBeenCalledTimes(1);

    first.lastScreenStatus = 'idle';
    first.postTerminalLiveWorkAt = undefined;
    drainExecutionCapacityQueue();
    expect(recordFor(first)?.token).toBeUndefined();
    expect(recordFor(first)?.reason).toBe('post_terminal_stale_timeout');
    expect(spawnWorkerMock).toHaveBeenCalledTimes(2);
  });

  it.each(['direct-submit', 'newer-attempt'] as const)('vetoes H3 and H1 during a post-terminal live-work episode (%s)', async mode => {
    configureBot({ enabled: true, defaultPerInitiator: 1, totalPerBot: 1,
      releaseOnDeliveredFinal: true, postTerminalStaleMs: 60_000 });
    getBot(APP).config.apiOnly = false; // real IM transport enables live-work episodes

    const first = makeRedesignSession(`live-episode-${mode}`, `ou_live_${mode}`);
    const waiter = makeRedesignSession(`live-episode-waiter-${mode}`, `ou_live_waiter_${mode}`);
    expect(forkWorker(first, 'original turn', { resume: false, turnId: 'om_live_episode', dispatchAttempt: 1 })).toBe(true);
    expect(forkWorker(waiter, 'waiter', { resume: false, turnId: 'om_live_episode_waiter' })).toBe(true);
    const worker = await bootWorker(first, 'om_live_episode', 1);
    worker.emit('message', { type: 'native_input_consumed', turnId: 'om_live_episode', dispatchAttempt: 1 });
    worker.emit('message', { type: 'turn_terminal', sessionId: first.session.sessionId,
      turnId: 'om_live_episode', dispatchAttempt: 1, status: 'completed', backgroundTasks: 1 });
    await vi.advanceTimersByTimeAsync(0);
    const originalToken = recordFor(first)?.token;
    expect(originalToken).toBeDefined();
    expect(recordFor(first)?.inFlight).toEqual([]);
    first.acceptedInputTurns = undefined; // restored new work has no reconstructed guard

    if (mode === 'direct-submit') {
      worker.emit('message', { type: 'screen_update', content: 'direct foreground work', status: 'working',
        directSubmit: true, clearTurnId: true, backgroundTasks: 1 });
    } else {
      worker.emit('message', { type: 'screen_update', content: 'retry foreground work', status: 'working',
        turnId: 'om_live_episode', dispatchAttempt: 2, backgroundTasks: 1 });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(first.postTerminalLiveWorkAt).toBeDefined();

    await vi.advanceTimersByTimeAsync(61_000);
    drainExecutionCapacityQueue();
    expect(recordFor(first)?.token).toBe(originalToken); // H3 veto
    expect(spawnWorkerMock).toHaveBeenCalledTimes(1);

    const ledger = new TurnSendLedger(dataDir);
    try {
      await ledger.execute({ larkAppId: APP, sessionId: first.session.sessionId,
        turnId: 'om_live_episode', dispatchAttempt: 1 }, 'final', 'old final', async () => 'om_live_old_final');
    } finally {
      ledger.close();
    }
    drainExecutionCapacityQueue();
    expect(recordFor(first)?.token).toBe(originalToken); // H1 veto while direct/retry work is live
    expect(spawnWorkerMock).toHaveBeenCalledTimes(1);

    first.postTerminalLiveWorkAt = undefined; // explicit live/idle episode boundary
    drainExecutionCapacityQueue();
    expect(recordFor(first)?.token).toBeUndefined();
    expect(recordFor(first)?.reason).toBe('foreground_delivered_background_detached');
    expect(spawnWorkerMock).toHaveBeenCalledTimes(2);
  });

  it('paces a workerless replacement that still holds its old lease without self-deadlock', async () => {
    configureBot({ enabled: true, defaultPerInitiator: 1, totalPerBot: 1,
      releaseOnDeliveredFinal: false, maxColdStartsPerDrain: 1, coldStartSpacingMs: 60_000 });
    const first = makeRedesignSession('held-exit-cold-replacement', 'ou_held_exit');
    expect(forkWorker(first, 'initial', { resume: false, turnId: 'om_held_initial' })).toBe(true);
    drainExecutionCapacityQueue();
    const worker = await bootWorker(first, 'om_held_initial', 1);
    worker.emit('message', { type: 'turn_terminal', sessionId: first.session.sessionId,
      turnId: 'om_held_initial', status: 'completed', backgroundTasks: 1 });
    await vi.advanceTimersByTimeAsync(0);
    const originalToken = recordFor(first)?.token;
    expect(originalToken).toBeDefined();
    expect(recordFor(first)?.inFlight).toEqual([]);

    // Missed exit callback: durable lease remains, but the runtime worker is gone.
    first.worker = null;
    first.workerReady = false;
    expect(sendWorkerInput(first, 'cold replacement', 'om_held_replacement')).toBe(true);
    expect(recordFor(first)?.phase).toBe('waiting_for_capacity');
    expect(recordFor(first)?.token).toBe(originalToken);
    expect(spawnWorkerMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    drainExecutionCapacityQueue();
    expect(spawnWorkerMock).toHaveBeenCalledTimes(2);
    expect(recordFor(first)?.token).toBeDefined();
    expect(recordFor(first)?.token).not.toBe(originalToken);
  });

  it('preserves the cold-start wave timestamp across a same-store restart', async () => {
    configureBot({ enabled: true, defaultPerInitiator: 2, totalPerBot: 2,
      maxColdStartsPerDrain: 1, coldStartSpacingMs: 60_000 });
    const first = makeRedesignSession('restart-cold-0', 'ou_restart_cold_0');
    const second = makeRedesignSession('restart-cold-1', 'ou_restart_cold_1');
    expect(forkWorker(first, 'first', { resume: false, turnId: 'om_restart_cold_0' })).toBe(true);
    expect(forkWorker(second, 'second', { resume: false, turnId: 'om_restart_cold_1' })).toBe(true);
    drainExecutionCapacityQueue();
    expect(spawnWorkerMock).toHaveBeenCalledTimes(1);
    expect(sessionStore.readExecutionCapacityState(APP)?.lastColdStartAt).toBe(Date.now());

    resumeAppCapacity();
    expect(spawnWorkerMock).toHaveBeenCalledTimes(1);
    expect(recordFor(second)?.phase).toBe('waiting_for_capacity');
    await vi.advanceTimersByTimeAsync(60_000);
    drainExecutionCapacityQueue();
    expect(spawnWorkerMock).toHaveBeenCalledTimes(2);
  });

  it('requeues a same-boot synchronous spawn failure that never produced a child', async () => {
    configureBot({ enabled: true, defaultPerInitiator: 1, totalPerBot: 1 });
    const ds = makeRedesignSession('spawn-eagain', 'ou_spawn_eagain', 'pty');
    spawnWorkerMock.mockImplementationOnce(() => { throw new Error('EAGAIN: spawn failed before child creation'); });
    expect(() => forkWorker(ds, 'must retry after EAGAIN', { resume: false, turnId: 'om_spawn_eagain' }))
      .toThrow(/EAGAIN/);
    expect(recordFor(ds)?.phase).toBe('waiting_for_capacity');
    expect(recordFor(ds)?.token).toBeUndefined();
    expect(recordFor(ds)?.pending.map(input => input.turnId)).toEqual(['om_spawn_eagain']);

    drainExecutionCapacityQueue();
    expect(spawnWorkerMock).toHaveBeenCalledTimes(2);
    expect(recordFor(ds)?.token).toBeDefined();
    expect(recordFor(ds)?.phase).not.toBe('reconciliation_required');
  });

  it('limits unspawned rollback to the same boot and prepared-only inputs', () => {
    configureBot({ enabled: true, defaultPerInitiator: 1, totalPerBot: 1 });
    const ds = makeRedesignSession('spawn-rollback-guard', 'ou_spawn_rollback_guard', 'pty');
    const policy = resolveExecutionConcurrencyPolicy({ enabled: true, defaultPerInitiator: 1, totalPerBot: 1 });
    const admission = admitExecutionCapacity({ botId: APP, sessionId: ds.session.sessionId, policy, bootId: getDaemonBootId(),
      request: { id: 'spawn-rollback-request', kind: 'fork', turnId: 'om_spawn_rollback',
        payload: { content: 'prepared only' }, state: 'prepared', admittedAt: Date.now() } });
    expect(admission.kind).toBe('dispatch');
    if (admission.kind !== 'dispatch') return;
    markExecutionCapacitySpawn(APP, ds.session.sessionId, admission.token, 0, admission.ownerEpoch);
    expect(rollbackExecutionCapacityUnspawnedStart({ botId: APP, sessionId: ds.session.sessionId,
      token: admission.token, ownerEpoch: admission.ownerEpoch, bootId: 'another-boot', reason: 'cross_boot_unknown' })).toBe(false);
    expect(recordFor(ds)?.phase).toBe('reserved');

    sessionStore.mutateExecutionCapacity(APP, state => { state.records[ds.session.sessionId].inFlight[0].state = 'attempted'; });
    expect(rollbackExecutionCapacityUnspawnedStart({ botId: APP, sessionId: ds.session.sessionId,
      token: admission.token, ownerEpoch: admission.ownerEpoch, bootId: getDaemonBootId(), reason: 'attempted_unknown' })).toBe(false);
    expect(recordFor(ds)?.phase).toBe('reserved');

    sessionStore.mutateExecutionCapacity(APP, state => { state.records[ds.session.sessionId].inFlight[0].state = 'prepared'; });
    expect(rollbackExecutionCapacityUnspawnedStart({ botId: APP, sessionId: ds.session.sessionId,
      token: admission.token, ownerEpoch: admission.ownerEpoch, bootId: getDaemonBootId(), reason: 'spawn_eagain' })).toBe(true);
    expect(recordFor(ds)?.phase).toBe('waiting_for_capacity');
    expect(recordFor(ds)?.token).toBeUndefined();
  });

  it('does not compare generation when the completed turn has no generation identity', () => {
    configureBot({ enabled: true, defaultPerInitiator: 1, totalPerBot: 1, postTerminalStaleMs: 60_000 });
    const ds = makeRedesignSession('undefined-completed-generation', 'ou_generation_unknown', 'pty');
    const policy = resolveExecutionConcurrencyPolicy({ enabled: true, defaultPerInitiator: 1, totalPerBot: 1, postTerminalStaleMs: 60_000 });
    const admission = admitExecutionCapacity({ botId: APP, sessionId: ds.session.sessionId, policy, bootId: getDaemonBootId(),
      request: { id: 'generation-unknown-request', kind: 'fork', turnId: 'om_generation_unknown',
        payload: { content: 'same turn' }, state: 'prepared', admittedAt: Date.now() } });
    expect(admission.kind).toBe('dispatch');
    const old = Date.now() - 61_000;
    sessionStore.mutateExecutionCapacity(APP, state => {
      const record = state.records[ds.session.sessionId];
      record.inFlight = [];
      record.backgroundTasks = 1;
      record.lastCompletedTurn = { turnId: 'om_generation_unknown', completedAt: old, status: 'completed' };
      record.lastProgressAt = old;
      record.reservedAt = old;
    });
    const result = reconcileExecutionCapacityStaleSlots({ botId: APP, policy, bootId: getDaemonBootId(), now: Date.now(),
      inspect: () => ({ hasLiveWorker: true, workerGeneration: 0, screenStatus: 'working',
        screenTurnId: 'om_generation_unknown', screenTurnGeneration: 1, hasPostTerminalLiveWork: false }) });
    expect(result.released.some(item => item.reason === 'post_terminal_stale_timeout')).toBe(true);
    expect(recordFor(ds)?.token).toBeUndefined();
  });

  it('applies execution-stale observation and opt-in quarantine to seeded empty-inFlight workers', () => {
    configureBot({ enabled: true, defaultPerInitiator: 1, totalPerBot: 1,
      executionStaleMs: 60_000, staleExecutionRelease: false });
    const ds = makeRedesignSession('seeded-stale-execution', 'ou_seeded_stale', 'pty');
    const policy = resolveExecutionConcurrencyPolicy({ enabled: true, defaultPerInitiator: 1, totalPerBot: 1,
      executionStaleMs: 60_000, staleExecutionRelease: false });
    const admission = admitExecutionCapacity({ botId: APP, sessionId: ds.session.sessionId, policy, bootId: getDaemonBootId(),
      request: { id: 'seeded-stale-request', kind: 'fork', turnId: 'om_seeded_stale',
        payload: { content: 'legacy work' }, state: 'prepared', admittedAt: Date.now() } });
    expect(admission.kind).toBe('dispatch');
    const old = Date.now() - 61_000;
    sessionStore.mutateExecutionCapacity(APP, state => {
      const record = state.records[ds.session.sessionId];
      record.inFlight = [];
      record.lastCompletedTurn = undefined;
      record.phase = 'executing';
      record.sawWorking = true;
      record.lastProgressAt = old;
      record.reservedAt = old;
    });
    const inspect = () => ({ hasLiveWorker: true, workerGeneration: 0, screenStatus: 'working',
      screenTurnId: 'om_seeded_stale', screenTurnGeneration: 0, hasPostTerminalLiveWork: false });
    const observed = reconcileExecutionCapacityStaleSlots({ botId: APP, policy, bootId: getDaemonBootId(), now: Date.now(), inspect });
    expect(observed.staleObserved).toHaveLength(1);
    expect(recordFor(ds)?.token).toBeDefined();

    const quarantined = reconcileExecutionCapacityStaleSlots({ botId: APP,
      policy: { ...policy, staleExecutionRelease: true }, bootId: getDaemonBootId(), now: Date.now(), inspect });
    expect(quarantined.released.some(item => item.reason === 'execution_stale_timeout')).toBe(true);
    expect(recordFor(ds)?.token).toBeUndefined();
    expect(recordFor(ds)?.phase).toBe('reconciliation_required');
  });
});
