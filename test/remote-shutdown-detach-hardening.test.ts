import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import type { DaemonSession } from '../src/core/types.js';
import {
  abortPreparedRemoteShutdown,
  abortRemoteShutdownFleet,
  commitPreparedRemoteShutdown,
  detachRemoteWorkerForShutdown,
  persistPreparedRemoteShutdown,
  persistPreparedRemoteShutdownFleet,
  prepareRemoteFleetForShutdown,
  prepareRemoteSessionForShutdown,
  type PreparedRemoteShutdown,
} from '../src/core/remote-shutdown-detach.js';
import { beginFinalOutputDelivery } from '../src/core/final-output-delivery-drain.js';
import * as sessionStore from '../src/services/session-store.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

type FakeWorker = EventEmitter & {
  connected?: boolean;
  killed: boolean;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  send: ReturnType<typeof vi.fn>;
  kill: ReturnType<typeof vi.fn>;
};

describe('Remote shutdown detach hardening', () => {
  let dataDir: string;
  let previousDataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'botmux-remote-shutdown-hardening-'));
    previousDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    sessionStore.init('app');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    config.session.dataDir = previousDataDir;
    sessionStore.init('test-app');
    rmSync(dataDir, { recursive: true, force: true });
  });

  function createFixture(
    initialTaskId: string | undefined,
    onSend: (worker: FakeWorker, message: any) => boolean | void = () => undefined,
    backendType: 'riff' | 'mojo' | 'remote-runner' = 'riff',
  ): { ds: DaemonSession; worker: FakeWorker; messages: any[] } {
    const session = sessionStore.createSession('oc_hardening', 'om_hardening', 'hardening', 'group');
    session.larkAppId = 'app';
    session.backendType = backendType;
    session.riffParentTaskId = initialTaskId;
    sessionStore.updateSession(session);
    const messages: any[] = [];
    const worker = new EventEmitter() as FakeWorker;
    worker.connected = true;
    worker.killed = false;
    worker.exitCode = null;
    worker.signalCode = null;
    worker.kill = vi.fn();
    worker.send = vi.fn((message: any) => {
      messages.push(message);
      return onSend(worker, message);
    });
    const ds = {
      larkAppId: 'app',
      chatId: session.chatId,
      chatType: 'group',
      scope: 'chat',
      session,
      worker,
      workerPort: 4100,
      workerToken: 'write',
      workerViewToken: 'view',
      workerCardViewToken: 'card-view',
      managedTurnOrigin: { capability: 'cap' },
      initConfig: { backendType },
    } as unknown as DaemonSession;
    return { ds, worker, messages };
  }

  function asPrepared(
    result: Awaited<ReturnType<typeof prepareRemoteSessionForShutdown>>,
  ): PreparedRemoteShutdown {
    if (!result.ok) throw new Error(`expected prepared remote shutdown: ${result.error}`);
    return result;
  }

  describe('IPC signal boundary and payload validation', () => {
    it('falls back to SIGTERM in commitPreparedRemoteShutdown when worker.send returns false', async () => {
      const f = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-child',
          }));
          return true;
        }
        if (message.type === 'remote_shutdown_commit') {
          return false;
        }
      });

      const prepared = asPrepared(await prepareRemoteSessionForShutdown(f.ds));
      expect(persistPreparedRemoteShutdown(f.ds, prepared)).toEqual({ ok: true });
      expect(commitPreparedRemoteShutdown(f.ds, prepared)).toBe(true);
      expect(f.worker.kill).toHaveBeenCalledWith('SIGTERM');
      expect(f.ds.worker).toBeNull();
      expect(f.ds.remoteShutdownState).toBeUndefined();
    });

    it('falls back to SIGTERM in commitPreparedRemoteShutdown without calling send when worker.connected is false', async () => {
      const f = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-child',
          }));
        }
      });

      const prepared = asPrepared(await prepareRemoteSessionForShutdown(f.ds));
      expect(persistPreparedRemoteShutdown(f.ds, prepared)).toEqual({ ok: true });
      f.worker.connected = false;
      expect(commitPreparedRemoteShutdown(f.ds, prepared)).toBe(true);
      expect(f.messages.map(m => m.type)).toEqual(['remote_shutdown_prepare']);
      expect(f.worker.kill).toHaveBeenCalledWith('SIGTERM');
      expect(f.ds.worker).toBeNull();
    });

    it('waits for a backpressured prepare that was queued when worker.send returns false', async () => {
      const f = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-child',
          }));
          // Node reports backpressure with false although this message is queued.
          return false;
        }
        return true;
      });

      const result = await prepareRemoteSessionForShutdown(f.ds, { drainTimeoutMs: 5_000 });
      expect(result).toMatchObject({
        ok: true,
        fence: 'prepared',
        taskId: 'task-child',
      });
      expect(f.ds.remoteShutdownState).toMatchObject({
        phase: 'prepared',
        requestId: result.requestId,
      });
    });

    it('waits for a backpressured abort ACK instead of losing admission restoration', async () => {
      const f = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-child',
          }));
        } else if (message.type === 'remote_shutdown_abort') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'abort',
            ok: true,
            taskId: 'task-child',
          }));
          return false;
        }
        return true;
      });
      const prepared = asPrepared(await prepareRemoteSessionForShutdown(f.ds));

      const result = await abortPreparedRemoteShutdown(f.ds, prepared, { abortTimeoutMs: 5_000 });
      expect(result).toEqual({ ok: true, taskId: 'task-child' });
      expect(f.ds.remoteShutdownState).toBeUndefined();
    });

    it('treats worker.connected === false during prepare as an unfenced pre-fence refusal without sending IPC', async () => {
      const f = createFixture('task-parent');
      f.worker.connected = false;

      const result = await prepareRemoteSessionForShutdown(f.ds, { drainTimeoutMs: 5_000 });
      expect(result).toMatchObject({
        ok: false,
        fence: 'none',
        error: 'remote_shutdown_prepare_send_failed',
      });
      expect(f.messages).toEqual([]);
      expect(f.ds.remoteShutdownState).toBeUndefined();
    });

    it('settles prepare and abort immediately when the worker IPC channel emits disconnect', async () => {
      const fPrepare = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('disconnect'));
        }
      });
      const prepareResult = await prepareRemoteSessionForShutdown(fPrepare.ds, {
        drainTimeoutMs: 60_000,
      });
      expect(prepareResult).toMatchObject({
        ok: false,
        fence: 'possible',
        error: 'worker_disconnected_during_shutdown_prepare',
      });
      expect(fPrepare.worker.listenerCount('disconnect')).toBe(0);

      const fAbort = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-child',
          }));
        } else if (message.type === 'remote_shutdown_abort') {
          queueMicrotask(() => worker.emit('disconnect'));
        }
      });
      const prepared = asPrepared(await prepareRemoteSessionForShutdown(fAbort.ds));
      const abortResult = await abortPreparedRemoteShutdown(fAbort.ds, prepared, {
        abortTimeoutMs: 60_000,
      });
      expect(abortResult).toEqual({
        ok: false,
        taskId: null,
        error: 'worker_disconnected_during_shutdown_abort',
      });
      expect(fAbort.ds.remoteShutdownState).toMatchObject({ phase: 'prepared' });
      expect(fAbort.worker.listenerCount('disconnect')).toBe(0);
    });

    it.each([
      ['non-boolean ok', { ok: 'true', taskId: 'task-child' }],
      ['empty taskId string', { ok: true, taskId: '' }],
      ['object taskId', { ok: true, taskId: { id: 'task-child' } }],
      ['missing taskId', { ok: true }],
      ['non-string error', { ok: false, taskId: null, error: 42 }],
    ])('rejects malformed prepare IPC payload (%s) fail-closed', async (_label, badFields) => {
      const f = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ...badFields,
          }));
        }
      });

      const result = await prepareRemoteSessionForShutdown(f.ds);
      expect(result).toMatchObject({
        ok: false,
        fence: 'possible',
        taskId: null,
        error: 'invalid_shutdown_result_payload',
      });
      expect(f.ds.remoteShutdownState).toMatchObject({ phase: 'preparing' });
    });

    it('rejects malformed abort IPC payload fail-closed without clearing the fence', async () => {
      const f = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-child',
          }));
        } else if (message.type === 'remote_shutdown_abort') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'abort',
            ok: 'true',
            taskId: 'task-child',
          }));
        }
      });

      const prepared = asPrepared(await prepareRemoteSessionForShutdown(f.ds));
      const abortResult = await abortPreparedRemoteShutdown(f.ds, prepared);
      expect(abortResult).toEqual({
        ok: false,
        taskId: null,
        error: 'invalid_shutdown_result_payload',
      });
      expect(f.ds.remoteShutdownState).toMatchObject({
        phase: 'prepared',
        requestId: prepared.requestId,
      });
    });
  });

  describe('state machine monotonicity', () => {
    it('refuses commitPreparedRemoteShutdown when lineageVerified is false', async () => {
      const f = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-unpersisted',
          }));
        }
      });

      const prepared = asPrepared(await prepareRemoteSessionForShutdown(f.ds));
      expect(prepared.lineageVerified).toBe(false);
      expect(commitPreparedRemoteShutdown(f.ds, prepared)).toBe(false);
      expect(f.messages.map(m => m.type)).toEqual(['remote_shutdown_prepare']);
      expect(f.worker.kill).not.toHaveBeenCalled();
      expect(f.ds.worker).toBe(f.worker);
      expect(f.ds.remoteShutdownState).toMatchObject({ phase: 'prepared' });
    });

    it('refuses commitPreparedRemoteShutdown when remoteCloseState is active', async () => {
      const f = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-verified',
          }));
        }
      });

      const prepared = asPrepared(await prepareRemoteSessionForShutdown(f.ds));
      expect(persistPreparedRemoteShutdown(f.ds, prepared)).toEqual({ ok: true });
      f.ds.remoteCloseState = { phase: 'closing', requestId: 'close-1' } as any;

      expect(commitPreparedRemoteShutdown(f.ds, prepared)).toBe(false);
      expect(f.messages.map(m => m.type)).toEqual(['remote_shutdown_prepare']);
      expect(f.ds.worker).toBe(f.worker);
    });

    it('does not promote to prepared if the worker exits during final-output delivery drain', async () => {
      const f = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-child',
          }));
        }
      });

      const finishDelivery = beginFinalOutputDelivery(f.ds);
      const preparing = prepareRemoteSessionForShutdown(f.ds, { finalOutputDrainTimeoutMs: 1_000 });
      await vi.waitFor(() => {
        expect(f.messages.map(m => m.type)).toEqual(['remote_shutdown_prepare']);
      });
      await new Promise(resolve => setTimeout(resolve, 10));
      f.worker.exitCode = 1;
      finishDelivery();

      const result = await preparing;
      expect(result).toMatchObject({
        ok: false,
        fence: 'possible',
        error: 'worker_exited_during_shutdown_prepare',
        expectedAbortTaskId: 'task-child',
      });
      expect(f.ds.remoteShutdownState).toMatchObject({ phase: 'preparing' });
    });

    it('does not overwrite remoteShutdownState if ownership or close state changes during final-output drain', async () => {
      const fOwnership = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-child',
          }));
        }
      });
      const finishOwnership = beginFinalOutputDelivery(fOwnership.ds);
      const preparingOwnership = prepareRemoteSessionForShutdown(fOwnership.ds, {
        finalOutputDrainTimeoutMs: 1_000,
      });
      await vi.waitFor(() => {
        expect(fOwnership.messages.map(m => m.type)).toEqual(['remote_shutdown_prepare']);
      });
      await new Promise(resolve => setTimeout(resolve, 10));
      fOwnership.ds.remoteShutdownState = { phase: 'preparing', requestId: 'other-request' };
      finishOwnership();

      await expect(preparingOwnership).resolves.toMatchObject({
        ok: false,
        fence: 'possible',
        error: 'shutdown_prepare_ownership_lost',
        expectedAbortTaskId: 'task-child',
      });
      expect(fOwnership.ds.remoteShutdownState).toEqual({
        phase: 'preparing',
        requestId: 'other-request',
      });

      const fClose = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-child',
          }));
        }
      });
      const finishClose = beginFinalOutputDelivery(fClose.ds);
      const preparingClose = prepareRemoteSessionForShutdown(fClose.ds, {
        finalOutputDrainTimeoutMs: 1_000,
      });
      await vi.waitFor(() => {
        expect(fClose.messages.map(m => m.type)).toEqual(['remote_shutdown_prepare']);
      });
      await new Promise(resolve => setTimeout(resolve, 10));
      fClose.ds.remoteCloseState = { phase: 'closing', requestId: 'close-race' } as any;
      finishClose();

      await expect(preparingClose).resolves.toMatchObject({
        ok: false,
        fence: 'possible',
        error: 'explicit_close_in_progress',
        expectedAbortTaskId: 'task-child',
      });
      expect(fClose.ds.remoteShutdownState).toMatchObject({ phase: 'preparing' });
    });

    it('does not promote to prepared when the deadline elapses during final-output delivery drain', async () => {
      let now = 10_000;
      const deadlineMs = 30_000;
      const f = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-child',
          }));
        }
      });

      const finishDelivery = beginFinalOutputDelivery(f.ds);
      const preparing = prepareRemoteSessionForShutdown(f.ds, {
        deadlineMs,
        now: () => now,
        finalOutputDrainTimeoutMs: 1_000,
      });
      await vi.waitFor(() => {
        expect(f.messages.map(m => m.type)).toEqual(['remote_shutdown_prepare']);
      });
      await new Promise(resolve => setTimeout(resolve, 10));
      now = deadlineMs;
      finishDelivery();

      await expect(preparing).resolves.toMatchObject({
        ok: false,
        fence: 'possible',
        error: 'shutdown_deadline_elapsed_during_prepare',
        expectedAbortTaskId: 'task-child',
      });
      expect(f.ds.remoteShutdownState).toMatchObject({ phase: 'preparing' });
    });

    it('retains the fence on worker exit but applies a successful abort ACK during explicit close', async () => {
      const fExited = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-child',
          }));
        } else if (message.type === 'remote_shutdown_abort') {
          queueMicrotask(() => {
            worker.exitCode = 1;
            worker.emit('message', {
              type: 'remote_shutdown_result',
              requestId: message.requestId,
              phase: 'abort',
              ok: true,
              taskId: 'task-child',
            });
          });
        }
      });
      const preparedExited = asPrepared(await prepareRemoteSessionForShutdown(fExited.ds));
      await expect(abortPreparedRemoteShutdown(fExited.ds, preparedExited)).resolves.toMatchObject({
        ok: false,
        error: 'worker_exited_before_admission_restore',
      });
      expect(fExited.ds.remoteShutdownState).toMatchObject({
        phase: 'prepared',
        requestId: preparedExited.requestId,
      });

      const fClosed = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-child',
          }));
        } else if (message.type === 'remote_shutdown_abort') {
          queueMicrotask(() => {
            fClosed.ds.remoteCloseState = { phase: 'closing', requestId: 'close-abort' } as any;
            worker.emit('message', {
              type: 'remote_shutdown_result',
              requestId: message.requestId,
              phase: 'abort',
              ok: true,
              taskId: 'task-child',
            });
          });
        }
      });
      const preparedClosed = asPrepared(await prepareRemoteSessionForShutdown(fClosed.ds));
      await expect(abortPreparedRemoteShutdown(fClosed.ds, preparedClosed)).resolves.toEqual({
        ok: true,
        taskId: 'task-child',
      });
      expect(fClosed.ds.remoteShutdownState).toBeUndefined();
      expect(fClosed.ds.remoteCloseState).toMatchObject({ requestId: 'close-abort' });

      // Once the independent close rollback finishes, the same daemon session is reusable.
      fClosed.ds.remoteCloseState = undefined;
      const reprepared = asPrepared(await prepareRemoteSessionForShutdown(fClosed.ds));
      expect(reprepared.taskId).toBe('task-child');
    });
  });

  describe('clock, budget validation, and timer clamping', () => {
    it.each([
      ['NaN deadlineMs', { deadlineMs: Number.NaN }],
      ['Infinity deadlineMs', { deadlineMs: Number.POSITIVE_INFINITY }],
      ['negative abortTimeoutMs', { abortTimeoutMs: -60_000, deadlineMs: Date.now() + 2_000 }],
      ['zero drainTimeoutMs', { drainTimeoutMs: 0 }],
      ['negative finalOutputDrainTimeoutMs', { finalOutputDrainTimeoutMs: -1 }],
      ['NaN clock', { now: () => Number.NaN }],
    ])('refuses prepareRemoteSessionForShutdown fail-closed on %s without snapshot or IPC', async (_label, opts) => {
      const snapshotSpy = vi.spyOn(sessionStore, 'getActiveRemoteShutdownSnapshotsBatch');
      const f = createFixture('task-parent');

      const result = await prepareRemoteSessionForShutdown(f.ds, opts);
      expect(result).toMatchObject({
        ok: false,
        fence: 'none',
        error: 'invalid_shutdown_clock_or_budget',
      });
      expect(snapshotSpy).not.toHaveBeenCalled();
      expect(f.messages).toEqual([]);
      expect(f.ds.remoteShutdownState).toBeUndefined();
    });

    it('rejects invalid clocks and budgets across fleet prepare, persist, and abort APIs', async () => {
      const snapshotSpy = vi.spyOn(sessionStore, 'getActiveRemoteShutdownSnapshotsBatch');
      const batchPersistSpy = vi.spyOn(sessionStore, 'persistActiveRemoteLineagesExactBatch');
      const f = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-child',
          }));
        }
      });

      const fleetPrep = await prepareRemoteFleetForShutdown([f.ds], { snapshotTimeoutMs: -5 });
      expect(fleetPrep).toMatchObject([{
        result: { ok: false, fence: 'none', error: 'invalid_shutdown_clock_or_budget' },
      }]);
      expect(snapshotSpy).not.toHaveBeenCalled();
      expect(f.messages).toEqual([]);

      const prepared = asPrepared(await prepareRemoteSessionForShutdown(f.ds));
      const badPersist = persistPreparedRemoteShutdownFleet([{ ds: f.ds, result: prepared }], {
        deadlineMs: Number.NaN,
      });
      expect(badPersist).toMatchObject({
        ok: false,
        error: 'invalid_shutdown_clock_or_budget',
        rollbackDisposition: 'retain_fence',
        retainFencedSessionIds: [f.ds.session.sessionId],
      });
      expect(batchPersistSpy).not.toHaveBeenCalled();

      const badAbort = await abortRemoteShutdownFleet([{ ds: f.ds, result: prepared }], {
        now: () => Number.NaN,
      });
      expect(badAbort).toMatchObject([{
        result: { ok: false, error: 'invalid_shutdown_clock_or_budget' },
      }]);
      expect(f.messages.map(m => m.type)).toEqual(['remote_shutdown_prepare']);
    });

    it.each([
      ['NaN deadlineMs', { deadlineMs: Number.NaN }],
      ['Infinity deadlineMs', { deadlineMs: Number.POSITIVE_INFINITY }],
      ['non-finite clock', { now: () => Number.NaN }],
    ])('rejects single-session persist budget/clock (%s) before writing', async (_label, opts) => {
      const f = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-child',
          }));
        }
      });
      const prepared = asPrepared(await prepareRemoteSessionForShutdown(f.ds));
      const persistSpy = vi.spyOn(sessionStore, 'persistActiveRemoteLineageExact');

      const result = persistPreparedRemoteShutdown(f.ds, prepared, opts);
      expect(result).toMatchObject({
        ok: false,
        error: 'invalid_shutdown_clock_or_budget',
        rollbackDisposition: 'retain_fence',
      });
      expect(persistSpy).not.toHaveBeenCalled();
      expect(prepared.lineageVerified).toBe(false);
      expect(f.ds.remoteShutdownState).toMatchObject({
        phase: 'prepared',
        requestId: prepared.requestId,
      });
    });

    it.each([
      ['zero abortTimeoutMs', { abortTimeoutMs: 0 }],
      ['NaN deadlineMs', { deadlineMs: Number.NaN }],
      ['non-finite clock', { now: () => Number.NaN }],
    ])('rejects single-session abort budget/clock (%s) without sending IPC', async (_label, opts) => {
      const f = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-child',
          }));
        }
      });
      const prepared = asPrepared(await prepareRemoteSessionForShutdown(f.ds));

      const result = await abortPreparedRemoteShutdown(f.ds, prepared, opts);
      expect(result).toMatchObject({
        ok: false,
        error: 'invalid_shutdown_clock_or_budget',
      });
      expect(f.messages.map(m => m.type)).toEqual(['remote_shutdown_prepare']);
      expect(f.ds.remoteShutdownState).toMatchObject({
        phase: 'prepared',
        requestId: prepared.requestId,
      });
    });

    it('accepts the maximum safe 32-bit drain timeout without overflowing the outer timer', async () => {
      const f = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          setTimeout(() => {
            worker.emit('message', {
              type: 'remote_shutdown_result',
              requestId: message.requestId,
              phase: 'prepare',
              ok: true,
              taskId: 'task-after-32bit-clamp',
            });
          }, 25);
        }
      });

      const result = await prepareRemoteSessionForShutdown(f.ds, {
        drainTimeoutMs: 2_147_483_647,
      });
      expect(result).toMatchObject({
        ok: true,
        fence: 'prepared',
        taskId: 'task-after-32bit-clamp',
      });
    });

    it.each([
      ['drainTimeoutMs', { drainTimeoutMs: 3_000_000_000 }],
      ['finalOutputDrainTimeoutMs', { finalOutputDrainTimeoutMs: 3_000_000_000 }],
      ['abortTimeoutMs', { abortTimeoutMs: 3_000_000_000 }],
    ])('rejects oversized >32-bit %s before snapshot, IPC, or any drain timer', async (_label, opts) => {
      const snapshotSpy = vi.spyOn(sessionStore, 'getActiveRemoteShutdownSnapshotsBatch');
      const f = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-child',
          }));
        }
      });

      const result = await prepareRemoteSessionForShutdown(f.ds, opts);
      expect(result).toMatchObject({
        ok: false,
        fence: 'none',
        error: 'invalid_shutdown_clock_or_budget',
      });
      expect(snapshotSpy).not.toHaveBeenCalled();
      expect(f.messages).toEqual([]);
      expect(f.ds.remoteShutdownState).toBeUndefined();
    });
  });

  describe('single-session deadline propagation and fail-closed disposition', () => {
    it('refuses persistPreparedRemoteShutdown before write when deadline has already elapsed', async () => {
      const f = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-child',
          }));
        }
      });
      const prepared = asPrepared(await prepareRemoteSessionForShutdown(f.ds));
      const persistSpy = vi.spyOn(sessionStore, 'persistActiveRemoteLineageExact');

      const result = persistPreparedRemoteShutdown(f.ds, prepared, {
        deadlineMs: 10_000,
        now: () => 10_000,
      });
      expect(result).toMatchObject({
        ok: false,
        error: 'shutdown_deadline_elapsed_before_persist',
        rollbackDisposition: 'abort_safe',
      });
      expect(persistSpy).not.toHaveBeenCalled();
      expect(prepared.lineageVerified).toBe(false);
    });

    it('retains the fence in persistPreparedRemoteShutdown when deadline elapses during persistence', async () => {
      const f = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-child',
          }));
        }
      });
      const prepared = asPrepared(await prepareRemoteSessionForShutdown(f.ds));
      let now = 10_000;
      const deadlineMs = 10_100;
      const originalPersist = sessionStore.persistActiveRemoteLineageExact;
      vi.spyOn(sessionStore, 'persistActiveRemoteLineageExact').mockImplementation(
        (sessionId, taskId, opts) => {
          const out = originalPersist(sessionId, taskId, opts);
          now = deadlineMs;
          return out;
        },
      );

      const result = persistPreparedRemoteShutdown(f.ds, prepared, {
        deadlineMs,
        now: () => now,
      });
      expect(result).toMatchObject({
        ok: false,
        error: 'shutdown_deadline_elapsed_after_persist',
        rollbackDisposition: 'retain_fence',
      });
      expect(prepared.lineageVerified).toBe(true);
      expect(f.ds.remoteShutdownState).toMatchObject({ phase: 'prepared' });
    });

    it('skips abort IPC in abortPreparedRemoteShutdown when deadline has elapsed', async () => {
      const f = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-child',
          }));
        }
      });
      const prepared = asPrepared(await prepareRemoteSessionForShutdown(f.ds));

      const result = await abortPreparedRemoteShutdown(f.ds, prepared, {
        deadlineMs: 5_000,
        now: () => 5_000,
      });
      expect(result).toEqual({
        ok: false,
        taskId: 'task-child',
        error: 'shutdown_deadline_elapsed_before_abort',
      });
      expect(f.messages.map(m => m.type)).toEqual(['remote_shutdown_prepare']);
      expect(f.ds.remoteShutdownState).toMatchObject({ phase: 'prepared' });
    });

    it('resamples the deadline after the durable snapshot before sending prepare IPC', async () => {
      let now = 0;
      const f = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-child',
          }));
        }
      });
      const originalSnapshot = sessionStore.getActiveRemoteShutdownSnapshotsBatch;
      vi.spyOn(sessionStore, 'getActiveRemoteShutdownSnapshotsBatch').mockImplementation(ids => {
        const snapshot = originalSnapshot(ids);
        now = 13_000;
        return snapshot;
      });

      const result = await prepareRemoteSessionForShutdown(f.ds, {
        deadlineMs: 13_000,
        now: () => now,
      });
      expect(result).toMatchObject({
        ok: false,
        fence: 'none',
        error: 'insufficient_abort_budget_before_fence',
      });
      expect(f.messages).toEqual([]);
      expect(f.ds.remoteShutdownState).toBeUndefined();
    });

    it('rolls back a workerless prepared session locally after the IPC deadline', async () => {
      const f = createFixture('task-parent');
      f.ds.worker = null;
      const prepared = asPrepared(await prepareRemoteSessionForShutdown(f.ds));

      const result = await abortPreparedRemoteShutdown(f.ds, prepared, {
        deadlineMs: 5_000,
        now: () => 5_000,
      });
      expect(result).toEqual({ ok: true, taskId: 'task-parent' });
      expect(f.ds.remoteShutdownState).toBeUndefined();
      expect(f.messages).toEqual([]);
    });

    it('rolls back a fleet workerless prepared session locally after the IPC deadline', async () => {
      const f = createFixture('task-parent');
      f.ds.worker = null;
      const prepared = asPrepared(await prepareRemoteSessionForShutdown(f.ds));

      const [entry] = await abortRemoteShutdownFleet([{ ds: f.ds, result: prepared }], {
        deadlineMs: 5_000,
        now: () => 5_000,
      });
      expect(entry.result).toEqual({ ok: true, taskId: 'task-parent' });
      expect(f.ds.remoteShutdownState).toBeUndefined();
      expect(f.messages).toEqual([]);
    });

    it('rolls back a verified exited worker locally after the IPC deadline', async () => {
      const f = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-child',
          }));
        }
      });
      const prepared = asPrepared(await prepareRemoteSessionForShutdown(f.ds));
      expect(persistPreparedRemoteShutdown(f.ds, prepared)).toEqual({ ok: true });
      f.worker.exitCode = 0;
      f.ds.worker = null;

      const result = await abortPreparedRemoteShutdown(f.ds, prepared, {
        deadlineMs: 5_000,
        now: () => 5_000,
      });
      expect(result).toEqual({ ok: true, taskId: 'task-child' });
      expect(f.ds.remoteShutdownState).toBeUndefined();
      expect(f.messages.map(m => m.type)).toEqual(['remote_shutdown_prepare']);
    });

    it('resamples the single-session deadline after preflight before durable persistence', async () => {
      const f = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-child',
          }));
        }
      });
      const prepared = asPrepared(await prepareRemoteSessionForShutdown(f.ds));
      const persistSpy = vi.spyOn(sessionStore, 'persistActiveRemoteLineageExact');
      let clockReads = 0;

      const result = persistPreparedRemoteShutdown(f.ds, prepared, {
        deadlineMs: 100,
        now: () => clockReads++ === 0 ? 0 : 100,
      });
      expect(result).toMatchObject({
        ok: false,
        error: 'shutdown_deadline_elapsed_before_persist',
        rollbackDisposition: 'abort_safe',
      });
      expect(persistSpy).not.toHaveBeenCalled();
      expect(prepared.lineageVerified).toBe(false);
    });

    it('resamples the fleet deadline after preflight before durable batch persistence', async () => {
      const f = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-child',
          }));
        }
      });
      const prepared = asPrepared(await prepareRemoteSessionForShutdown(f.ds));
      const batchSpy = vi.spyOn(sessionStore, 'persistActiveRemoteLineagesExactBatch');
      let clockReads = 0;

      const result = persistPreparedRemoteShutdownFleet([{ ds: f.ds, result: prepared }], {
        deadlineMs: 100,
        now: () => clockReads++ === 0 ? 0 : 100,
      });
      expect(result).toMatchObject({
        ok: false,
        error: 'Remote fleet lineage batch failed (prewrite_io): shutdown deadline elapsed',
        rollbackDisposition: 'abort_safe',
        retainFencedSessionIds: [],
      });
      expect(batchSpy).not.toHaveBeenCalled();
      expect(prepared.lineageVerified).toBe(false);
    });

    it('does not strand a workerless detach when the snapshot consumes the deadline', async () => {
      let now = 0;
      const f = createFixture('task-parent');
      f.ds.worker = null;
      const originalSnapshot = sessionStore.getActiveRemoteShutdownSnapshotsBatch;
      vi.spyOn(sessionStore, 'getActiveRemoteShutdownSnapshotsBatch').mockImplementation(ids => {
        const snapshot = originalSnapshot(ids);
        now = 13_000;
        return snapshot;
      });

      const outcome = await detachRemoteWorkerForShutdown(f.ds, {
        deadlineMs: 13_000,
        now: () => now,
      });
      expect(outcome).toMatchObject({
        ok: false,
        error: 'insufficient_abort_budget_before_fence',
      });
      expect(f.ds.remoteShutdownState).toBeUndefined();
      expect(f.messages).toEqual([]);
    });

    it('bounds abortPreparedRemoteShutdown wait by remaining deadline budget', async () => {
      const f = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-child',
          }));
        }
        // Deliberately ignore abort so timeout must fire from deadline clamp.
      });
      const prepared = asPrepared(await prepareRemoteSessionForShutdown(f.ds));
      const started = Date.now();
      const result = await abortPreparedRemoteShutdown(f.ds, prepared, {
        abortTimeoutMs: 10_000,
        deadlineMs: started + 15,
        now: () => started,
      });
      expect(result).toEqual({
        ok: false,
        taskId: null,
        error: 'remote_shutdown_abort_timeout',
      });
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(f.ds.remoteShutdownState).toMatchObject({ phase: 'prepared' });
    });

    it('propagates deadlineMs and now through detachRemoteWorkerForShutdown and sets retain_fence on abort failure', async () => {
      let now = 10_000;
      const deadlineMs = 30_000;
      const f = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => {
            worker.emit('message', {
              type: 'remote_shutdown_result',
              requestId: message.requestId,
              phase: 'prepare',
              ok: true,
              taskId: 'task-child',
            });
          });
        }
      });
      const persistSpy = vi.spyOn(sessionStore, 'persistActiveRemoteLineageExact')
        .mockImplementation(() => {
          now = deadlineMs;
          throw new Error('disk full');
        });

      const outcome = await detachRemoteWorkerForShutdown(f.ds, {
        deadlineMs,
        now: () => now,
        abortTimeoutMs: 5_000,
      });
      expect(persistSpy).toHaveBeenCalledTimes(1);
      expect(outcome).toMatchObject({
        ok: false,
        error: 'lineage_persist_failed:disk full;admission_restore_failed:shutdown_deadline_elapsed_before_abort',
        rollbackDisposition: 'retain_fence',
      });
      expect(f.messages.map(m => m.type)).toEqual(['remote_shutdown_prepare']);
      expect(f.ds.remoteShutdownState).toMatchObject({ phase: 'prepared' });

      // Also verify Phase-1 abort failure sets rollbackDisposition: 'retain_fence'.
      const fPhase1 = createFixture('task-parent');
      const phase1Outcome = await detachRemoteWorkerForShutdown(fPhase1.ds, {
        drainTimeoutMs: 5,
        abortTimeoutMs: 5,
      });
      expect(phase1Outcome).toMatchObject({
        ok: false,
        rollbackDisposition: 'retain_fence',
        error: expect.stringContaining('admission_restore_failed:remote_shutdown_abort_timeout'),
      });
    });
  });

  describe('batch duplicate-sessionId guards and fail-closed batch error mapping', () => {
    it('refuses prepareRemoteFleetForShutdown when distinct objects share a sessionId before any snapshot or IPC', async () => {
      const snapshotSpy = vi.spyOn(sessionStore, 'getActiveRemoteShutdownSnapshotsBatch');
      const f = createFixture('task-parent');
      const duplicate = {
        ...f.ds,
        session: { ...f.ds.session },
        worker: new EventEmitter(),
      } as unknown as DaemonSession;
      (duplicate.worker as any).send = vi.fn();

      const results = await prepareRemoteFleetForShutdown([f.ds, duplicate]);
      expect(results).toHaveLength(2);
      for (const entry of results) {
        expect(entry.result).toMatchObject({
          ok: false,
          fence: 'none',
          error: `duplicate_session_id_in_fleet:${f.ds.session.sessionId}`,
        });
      }
      expect(snapshotSpy).not.toHaveBeenCalled();
      expect(f.messages).toEqual([]);
      expect((duplicate.worker as any).send).not.toHaveBeenCalled();
    });

    it('refuses persistPreparedRemoteShutdownFleet on duplicate sessionId with retain_fence before writing', async () => {
      const f = createFixture('task-parent', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-child',
          }));
        }
      });
      const prepared = asPrepared(await prepareRemoteSessionForShutdown(f.ds));
      const batchSpy = vi.spyOn(sessionStore, 'persistActiveRemoteLineagesExactBatch');

      const result = persistPreparedRemoteShutdownFleet([
        { ds: f.ds, result: prepared },
        { ds: f.ds, result: prepared },
      ]);
      expect(result).toMatchObject({
        ok: false,
        error: `duplicate_session_id_in_fleet:${f.ds.session.sessionId}`,
        rollbackDisposition: 'retain_fence',
        retainFencedSessionIds: [f.ds.session.sessionId],
      });
      expect(batchSpy).not.toHaveBeenCalled();
    });

    it('refuses concurrent double-abort in abortRemoteShutdownFleet for duplicate sessionIds while restoring unrelated peers', async () => {
      const dup = createFixture('task-dup', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-dup-child',
          }));
        }
      });
      const peer = createFixture('task-peer', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-peer-child',
          }));
        } else if (message.type === 'remote_shutdown_abort') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'abort',
            ok: true,
            taskId: 'task-peer-child',
          }));
        }
      });
      const dupPrepared = asPrepared(await prepareRemoteSessionForShutdown(dup.ds));
      const peerPrepared = asPrepared(await prepareRemoteSessionForShutdown(peer.ds));

      const results = await abortRemoteShutdownFleet([
        { ds: dup.ds, result: dupPrepared },
        { ds: dup.ds, result: dupPrepared },
        { ds: peer.ds, result: peerPrepared },
      ]);

      expect(results[0].result).toMatchObject({
        ok: false,
        error: `duplicate_session_id_in_abort_fleet:${dup.ds.session.sessionId}`,
      });
      expect(results[1].result).toMatchObject({
        ok: false,
        error: `duplicate_session_id_in_abort_fleet:${dup.ds.session.sessionId}`,
      });
      expect(results[2].result).toEqual({ ok: true, taskId: 'task-peer-child' });
      expect(dup.messages.map(m => m.type)).toEqual(['remote_shutdown_prepare']);
      expect(dup.ds.remoteShutdownState).toMatchObject({ phase: 'prepared' });
      expect(peer.ds.remoteShutdownState).toBeUndefined();
    });

    it('fails closed and retains all fleet fences on prewrite_ownership with empty sessionIds or unknown batch stage', async () => {
      const first = createFixture('task-first', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-first-child',
          }));
        }
      });
      const second = createFixture('task-second', (worker, message) => {
        if (message.type === 'remote_shutdown_prepare') {
          queueMicrotask(() => worker.emit('message', {
            type: 'remote_shutdown_result',
            requestId: message.requestId,
            phase: 'prepare',
            ok: true,
            taskId: 'task-second-child',
          }));
        }
      });
      const prepared = await prepareRemoteFleetForShutdown([first.ds, second.ds]);
      const entries = prepared.map(({ ds, result }) => ({ ds, result: asPrepared(result) }));
      const expectedAll = [first.ds.session.sessionId, second.ds.session.sessionId];

      vi.spyOn(sessionStore, 'persistActiveRemoteLineagesExactBatch').mockImplementationOnce(() => {
        throw new sessionStore.RemoteLineageBatchError('prewrite_ownership', [], 'ambiguous');
      });
      const emptyOwnership = persistPreparedRemoteShutdownFleet(entries);
      expect(emptyOwnership).toMatchObject({
        ok: false,
        rollbackDisposition: 'retain_fence',
        sessionIds: expectedAll,
        retainFencedSessionIds: expectedAll,
      });

      vi.spyOn(sessionStore, 'persistActiveRemoteLineagesExactBatch').mockImplementationOnce(() => {
        throw new sessionStore.RemoteLineageBatchError(
          'unexpected_stage' as any,
          [],
          'unknown stage',
        );
      });
      const unknownStage = persistPreparedRemoteShutdownFleet(entries);
      expect(unknownStage).toMatchObject({
        ok: false,
        rollbackDisposition: 'retain_fence',
        sessionIds: expectedAll,
        retainFencedSessionIds: expectedAll,
      });
    });
  });
});
