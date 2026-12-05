import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonSession } from '../src/core/types.js';

let dataDir: string;
const transport = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('../src/config.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { ...actual.config.session, get dataDir() { return dataDir; } } } };
});
vi.mock('../src/core/self-spawn.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/self-spawn.js')>();
  return { ...actual, spawnWorker: (...args: unknown[]) => transport.spawn(...args) };
});
vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import * as store from '../src/services/session-store.js';
import * as pool from '../src/core/worker-pool.js';
import { SessionPromptInjectionUpdater, type PromptInjectionUpdateDeps } from '../src/core/session-prompt-injection-update.js';
import { registerBot, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import { sessionKey } from '../src/core/types.js';

async function tick() { await vi.advanceTimersByTimeAsync(1000); }

describe('bulk prompt-injection update overlap boundaries', () => {
  describe('in-flight cold update vs a newer request', () => {
    const updaters: SessionPromptInjectionUpdater[] = [];
    beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'prompt-overlap-p1-')); store.init('prompt-overlap-p1'); vi.useFakeTimers(); });
    afterEach(() => {
      for (const updater of updaters.splice(0)) updater.stop();
      vi.useRealTimers();
      rmSync(dataDir, { recursive: true, force: true });
    });

    it('the newer mode wins and the stale cold cycle never commits the old mode', async () => {
      const row = store.createSession('chat', 'root', 'existing');
      row.cliId = 'codex'; row.cliSessionId = 'native-original'; row.promptInjection = 'default';
      store.updateSession(row);
      const ds = {
        session: row, worker: { killed: false }, workerReady: true, cliReady: true,
        lastScreenStatus: 'idle', initConfig: { promptInjection: 'default' },
      } as unknown as DaemonSession;
      const errors: unknown[] = [];
      const gate: { entered?: () => void; release?: () => void } = {};
      const coldEntered = new Promise<void>(resolve => { gate.entered = resolve; });
      let coldCalls = 0;
      let blockFirst = true;
      const completeCold = async (_d: DaemonSession, owns: () => boolean, commit: () => void) => {
        if (!owns()) return false;
        commit();
        ds.worker = { killed: false } as unknown as DaemonSession['worker'];
        ds.workerReady = true;
        ds.cliReady = true;
        ds.initConfig = { promptInjection: ds.session.promptInjection } as never;
        return true;
      };
      const deps: PromptInjectionUpdateDeps = {
        live: id => id === row.sessionId ? ds : undefined,
        unsupported: () => undefined,
        idle: () => true,
        lock: fn => fn(),
        ready: (d, mode) => !!d.worker && !d.worker.killed && d.workerReady === true
          && d.cliReady === true && d.initConfig?.promptInjection === mode,
        error: error => errors.push(error),
        coldUpdate: async (d, owns, commit) => {
          coldCalls++;
          if (blockFirst) {
            gate.entered!();
            await new Promise<void>(resolve => { gate.release = resolve; });
            blockFirst = false;
            return completeCold(d, owns, commit);
          }
          return completeCold(d, owns, commit);
        },
      };
      const updater = new SessionPromptInjectionUpdater(deps);
      updaters.push(updater);

      updater.queue('none');
      const flushP = updater.flush();
      await coldEntered;
      await Promise.resolve();
      await Promise.resolve();

      // The first cycle has moved its intent to 'retiring'; a request for the
      // opposite mode supersedes the intent but must wait for the in-flight cycle.
      const items = updater.queue('default');
      expect(items.find(item => item.sessionId === row.sessionId)?.status).toBe('pending');

      gate.release!();
      await flushP;
      expect(errors).toEqual([]);
      // The stale cycle lost ownership before its commit, so 'none' never landed.
      expect(store.getSessionFresh(row.sessionId)?.promptInjection).toBe('default');

      // The next reconciler cycle converges the superseding request.
      await updater.flush();
      const saved = store.getSessionFresh(row.sessionId)!;
      expect(errors).toEqual([]);
      expect(coldCalls).toBe(2);
      expect(saved.promptInjection).toBe('default');
      expect(saved.promptInjectionUpdate).toMatchObject({ mode: 'default', state: 'applied' });
    });
  });

  describe('manual intervention during the restarting window', () => {
    const appId = 'prompt-overlap-p2';
    function child() {
      const worker = new EventEmitter() as any;
      Object.assign(worker, {
        killed: false, exitCode: null, signalCode: null, connected: true,
        stdout: new EventEmitter(), stderr: new EventEmitter(),
        send: vi.fn((_message: unknown, callback?: (error: null) => void) => { callback?.(null); return true; }),
        kill: vi.fn(() => { worker.killed = true; return true; }),
      });
      return worker;
    }
    function fixture() {
      const row = store.createSession('chat-review', 'root-review', 'existing', 'group', 'thread');
      Object.assign(row, {
        cliId: 'codex', cliSessionId: 'native-original', promptInjection: 'default',
        workingDir: dataDir, backendType: 'tmux', sandbox: false,
      });
      store.updateSession(row);
      const ds = {
        session: row, larkAppId: appId, chatId: row.chatId, chatType: 'group', workingDir: dataDir,
        worker: child(), workerGeneration: 1, workerReady: true, cliReady: true, lastScreenStatus: 'idle',
        initConfig: { backendType: 'tmux', cliId: 'codex', promptInjection: 'default' },
      } as unknown as DaemonSession;
      pool.setActiveSessionsRegistry(new Map([[sessionKey(row.rootMessageId, appId), ds]]));
      return { row, ds };
    }

    beforeEach(() => {
      dataDir = mkdtempSync(join(tmpdir(), 'prompt-overlap-p2-'));
      transport.spawn.mockReset().mockImplementation(child);
      __testOnly_resetBotRegistry();
      store.init(appId);
      registerBot({ larkAppId: appId, larkAppSecret: '', apiOnly: true, cliId: 'codex', backendType: 'tmux', sandbox: false, defaultWorkingDir: dataDir });
      pool.initWorkerPool({ getSessionWorkingDir: () => dataDir, getActiveCount: () => 1, sessionReply: vi.fn(async () => undefined) } as never);
      pool.__testOnly_setSuspendBackingVerifier(() => true);
      pool.__testOnly_setWorkerSpawner((...args: unknown[]) => transport.spawn(...args));
      vi.useFakeTimers();
    });
    afterEach(() => {
      store.__testOnly_setBeforeRowPersist(undefined);
      pool.__testOnly_stopPromptInjectionUpdates();
      pool.__testOnly_setSuspendBackingVerifier();
      pool.__testOnly_setWorkerSpawner();
      pool.setActiveSessionsRegistry(undefined);
      vi.clearAllTimers();
      vi.useRealTimers();
      store.init('prompt-overlap-p2-cleanup');
      __testOnly_resetBotRegistry();
      rmSync(dataDir, { recursive: true, force: true });
    });

    it('a manual suspend after the cold fork keeps the session suspended and is not reopened', async () => {
      const f = fixture();
      await pool.updateExistingSessionPromptInjection(appId, 'none');
      await tick();
      expect(transport.spawn).toHaveBeenCalledTimes(1);
      expect(store.getSessionFresh(f.row.sessionId)?.promptInjectionUpdate?.state).toBe('restarting');

      // The new generation has forked but has not signalled readiness yet; the
      // user manually suspends the session in this window.
      expect(pool.suspendWorker(f.ds, 'manual')).toBe(true);
      await tick();
      await tick();

      // The batch reconciler must treat the manual suspend as the cold boundary:
      // commit the requested mode as applied and never fork the session again.
      expect(transport.spawn).toHaveBeenCalledTimes(1);
      expect(f.ds.worker).toBeNull();
      const saved = store.getSessionFresh(f.row.sessionId)!;
      expect(saved.promptInjection).toBe('none');
      expect(saved.promptInjectionUpdate).toMatchObject({ state: 'applied', resume: false });
    });

    it('refuses the manual suspend before retirement when the resume-clear write fails and never reopens', async () => {
      const f = fixture();
      await pool.updateExistingSessionPromptInjection(appId, 'none');
      await tick();
      expect(transport.spawn).toHaveBeenCalledTimes(1);
      expect(store.getSessionFresh(f.row.sessionId)?.promptInjectionUpdate?.state).toBe('restarting');

      // The resume clear is the first owned-row write of the reordered suspend.
      let writes = 0;
      store.__testOnly_setBeforeRowPersist(() => {
        writes++;
        if (writes === 1) throw new Error('controlled resume-clear write failure');
      });

      const result = pool.suspendWorker(f.ds, 'manual');
      store.__testOnly_setBeforeRowPersist(undefined);

      // Fail-fast before any destructive retirement: the forked worker is alive.
      expect(result).toBe(false);
      expect(f.ds.worker).not.toBeNull();
      expect((f.ds.worker as { killed: boolean }).killed).toBe(false);
      // The clear transaction rolled back, so the recovery obligation persists.
      expect(store.getSessionFresh(f.row.sessionId)?.promptInjectionUpdate).toMatchObject({
        state: 'restarting', resume: true,
      });

      await tick();
      await tick();
      // The reconciler must not re-fork a session whose manual suspend was refused.
      expect(transport.spawn).toHaveBeenCalledTimes(1);
    });

    it('converges without re-fork when the clear commits but the retirement row write fails', async () => {
      const f = fixture();
      await pool.updateExistingSessionPromptInjection(appId, 'none');
      await tick();
      expect(transport.spawn).toHaveBeenCalledTimes(1);

      // Fixed ordering of the manual suspend writes:
      // #1 resume-clear transaction, #2 pid clear, #3 full retirement row write.
      let writes = 0;
      store.__testOnly_setBeforeRowPersist(() => {
        writes++;
        if (writes === 3) throw new Error('controlled retirement write failure');
      });

      let threw: unknown;
      try {
        pool.suspendWorker(f.ds, 'manual');
      } catch (error) {
        threw = error;
      }
      store.__testOnly_setBeforeRowPersist(undefined);
      // The tail write failure still propagates to the suspend caller.
      expect(threw).toBeDefined();

      await tick();
      await tick();
      // The durably cleared resume obligation makes the reconciler finish the
      // mode update instead of treating the parked session as its own in-flight
      // cold update and forking again.
      expect(transport.spawn).toHaveBeenCalledTimes(1);
      const saved = store.getSessionFresh(f.row.sessionId)!;
      expect(saved.promptInjection).toBe('none');
      expect(saved.promptInjectionUpdate).toMatchObject({ state: 'applied', resume: false });
    });

    it('does not fork a replacement PTY worker before the old worker exits', async () => {
      const f = fixture();
      f.ds.initConfig = { ...f.ds.initConfig!, backendType: 'pty' };
      f.row.backendType = 'pty';
      store.updateSession(f.row);
      const old = f.ds.worker!;
      let oldExited = false;
      old.once('exit', () => { oldExited = true; });

      await pool.updateExistingSessionPromptInjection(appId, 'none');
      await tick();

      expect(old.send).toHaveBeenCalledWith({ type: 'close' });
      expect(oldExited).toBe(false);
      expect(old.killed).toBe(false);
      expect(transport.spawn).toHaveBeenCalledTimes(0);

      old.emit('exit', 0);
      await tick();
      expect(transport.spawn).toHaveBeenCalledTimes(1);
    });

    it('cancels the recovery retry when a workerless manual suspend reaches the helper early return', async () => {
      const f = fixture();
      transport.spawn.mockImplementationOnce(() => { throw new Error('controlled first launch failure'); });
      await pool.updateExistingSessionPromptInjection(appId, 'none');
      await vi.advanceTimersByTimeAsync(0);
      expect(transport.spawn).toHaveBeenCalledTimes(1);
      expect(f.ds.worker).toBeNull();
      expect(store.getSessionFresh(f.row.sessionId)?.promptInjectionUpdate).toMatchObject({ state: 'restarting', resume: true });

      // suspendWorker's no-live-worker early return must still clear the obligation.
      expect(pool.suspendWorker(f.ds, 'manual')).toBe(false);
      await tick();
      await tick();

      expect(transport.spawn).toHaveBeenCalledTimes(1);
      expect(store.getSessionFresh(f.row.sessionId)?.promptInjectionUpdate).toMatchObject({ state: 'applied', resume: false });
    });

    it('keeps the retirement barrier across reconciler ticks until the old PTY worker exits', async () => {
      const f = fixture();
      f.ds.initConfig = { ...f.ds.initConfig!, backendType: 'pty' };
      f.row.backendType = 'pty';
      store.updateSession(f.row);
      const old = f.ds.worker!;

      await pool.updateExistingSessionPromptInjection(appId, 'none');
      // Drive into the kill branch and park on the close-fence barrier.
      await vi.advanceTimersByTimeAsync(0);
      expect(old.send).toHaveBeenCalledWith({ type: 'close' });
      expect(transport.spawn).toHaveBeenCalledTimes(0);

      // Advance past the 2s SIGTERM / 7s SIGKILL backstops and the 8s barrier
      // cap without an exit event (the fake kill mocks do not emit exit).
      await vi.advanceTimersByTimeAsync(9000);
      // The generation fence must keep blocking replacement across later ticks.
      await tick();
      await tick();
      expect(transport.spawn).toHaveBeenCalledTimes(0);

      // Exit proof for the precise old generation releases the shared fence.
      old.emit('exit', 0);
      await vi.advanceTimersByTimeAsync(0);
      await tick();
      expect(transport.spawn).toHaveBeenCalledTimes(1);
    });
  });
});
