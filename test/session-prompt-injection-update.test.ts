import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonSession } from '../src/core/types.js';

let dataDir: string;
vi.mock('../src/config.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { ...actual.config.session, get dataDir() { return dataDir; } } } };
});
vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import * as store from '../src/services/session-store.js';
import { SessionPromptInjectionUpdater, type PromptInjectionUpdateDeps } from '../src/core/session-prompt-injection-update.js';
import { buildFollowUpCliInput } from '../src/core/session-manager.js';

const updaters: SessionPromptInjectionUpdater[] = [];
function fixture() {
  const row = store.createSession('chat', 'root', 'existing');
  row.cliId = 'codex'; row.cliSessionId = 'native-original'; row.promptInjection = 'default';
  store.updateSession(row);
  const ds = { session: row, worker: { killed: false }, hasHistory: true } as unknown as DaemonSession;
  let idle = false;
  const errors: unknown[] = [];
  const cold = vi.fn(async (_ds: DaemonSession, owns: () => boolean, commit: () => void) => {
    expect(owns()).toBe(true);
    ds.worker = null;
    ds.session.suspendedColdResume = true;
    store.updateSession(ds.session);
    commit();
    ds.worker = { killed: false } as any;
    ds.workerReady = true; ds.cliReady = true;
    ds.initConfig = { promptInjection: ds.session.promptInjection } as any;
    expect(ds.session.cliSessionId).toBe('native-original');
    return true;
  });
  const deps: PromptInjectionUpdateDeps = {
    live: id => id === row.sessionId ? ds : undefined,
    unsupported: row => row.cliId === 'opencode' ? 'cli_unsupported' : undefined,
    idle: () => idle, lock: fn => fn(), coldUpdate: cold, error: error => errors.push(error),
    ready: (ds, mode) => !!ds.worker && ds.workerReady === true && ds.cliReady === true && ds.initConfig?.promptInjection === mode,
  };
  const create = () => { const updater = new SessionPromptInjectionUpdater(deps); updaters.push(updater); return updater; };
  return { row, ds, deps, cold, create, errors, idle: () => { idle = true; } };
}

beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'prompt-mode-')); store.init('mode-test'); vi.useFakeTimers(); });
afterEach(() => {
  for (const updater of updaters.splice(0)) updater.stop();
  store.__testOnly_setBeforeRowPersist(undefined);
  vi.useRealTimers(); rmSync(dataDir, { recursive: true, force: true });
});

describe('durable bulk prompt injection update', () => {
  it('keeps processing other sessions when one cold launch fails', async () => {
    const first = fixture(); const second = fixture();
    first.idle(); second.idle();
    first.deps.live = id => id === first.row.sessionId ? first.ds : id === second.row.sessionId ? second.ds : undefined;
    first.deps.coldUpdate = async (ds, owns, commit) => {
      if (ds === first.ds) throw new Error('one launch failed');
      return second.cold(ds, owns, commit);
    };
    const updater = first.create(); updater.queue('none'); await updater.flush();
    expect(first.errors).toHaveLength(1);
    expect(store.getSessionFresh(first.row.sessionId)?.promptInjectionUpdate?.state).toBe('retiring');
    expect(store.getSessionFresh(second.row.sessionId)?.promptInjectionUpdate?.state).toBe('applied');
  });

  it('waits for idle, keeps the native conversation and changes subsequent input', async () => {
    const f = fixture(); const updater = f.create();
    expect(updater.queue('none')[0].status).toBe('pending');
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.cold).not.toHaveBeenCalled();
    expect(store.getSessionFresh(f.row.sessionId)?.promptInjection).toBe('default');
    f.idle(); await vi.advanceTimersByTimeAsync(1000);
    expect(f.cold).toHaveBeenCalledTimes(1);
    const saved = store.getSessionFresh(f.row.sessionId)!;
    expect(saved).toMatchObject({ promptInjection: 'none', cliSessionId: 'native-original', promptInjectionUpdate: { state: 'applied' } });
    expect(buildFollowUpCliInput('task', saved.sessionId, { cliId: 'codex', promptInjection: saved.promptInjection }).content).toBe('task');
  });

  it('updates dormant and closed rows without starting them, and reports unsupported rows', async () => {
    const f = fixture();
    const dormant = store.createSession('chat', 'dormant', 'dormant'); dormant.suspendedColdResume = true; store.updateSession(dormant);
    const closed = store.createSession('chat', 'closed', 'closed'); store.closeSession(closed.sessionId);
    const unsupported = store.createSession('chat', 'unsupported', 'unsupported'); unsupported.cliId = 'opencode'; store.updateSession(unsupported);
    const result = f.create().queue('none');
    expect(result.find(item => item.sessionId === unsupported.sessionId)?.status).toBe('unsupported');
    expect(store.getSessionFresh(unsupported.sessionId)?.promptInjection).toBe('default');
    expect(store.getSessionFresh(dormant.sessionId)?.promptInjection).toBe('none');
    expect(store.getSessionFresh(closed.sessionId)).toMatchObject({ status: 'closed', promptInjection: 'none' });
    expect(f.cold).not.toHaveBeenCalled();
  });

  it('resumes a pending request after reopening the real store', async () => {
    const f = fixture(); const first = f.create(); first.queue('none');
    const id = store.getSessionFresh(f.row.sessionId)!.promptInjectionUpdate!.id;
    first.stop(); store.init('mode-test'); f.ds.session = store.getSession(f.row.sessionId)!;
    const second = f.create(); second.resume();
    await vi.advanceTimersByTimeAsync(1000); expect(f.cold).not.toHaveBeenCalled();
    f.idle(); await vi.advanceTimersByTimeAsync(1000);
    expect(store.getSessionFresh(f.row.sessionId)?.promptInjectionUpdate).toMatchObject({ id, state: 'applied' });
    expect(f.cold).toHaveBeenCalledTimes(1);
  });

  it('protects pending and applied policy from a late whole-row metadata writer', async () => {
    const f = fixture(); const stale = structuredClone(f.row); const updater = f.create(); updater.queue('none');
    stale.title = 'late title'; store.updateSession(stale);
    expect(store.getSessionFresh(f.row.sessionId)?.promptInjectionUpdate?.state).toBe('pending');
    f.ds.session = store.getSession(f.row.sessionId)!; f.idle(); await updater.flush();
    const later = { ...stale, promptInjection: 'default' as const }; delete later.promptInjectionUpdate;
    store.updateSession(later); store.init('mode-test');
    expect(store.getSession(f.row.sessionId)).toMatchObject({ title: 'late title', promptInjection: 'none', promptInjectionUpdate: { state: 'applied' } });
  });

  it('retries a failed write after retirement, preserving pending intent and native id', async () => {
    const f = fixture(); const updater = f.create(); updater.queue('none'); f.idle();
    f.cold.mockImplementationOnce(async (_ds, _owns, commit) => {
      f.ds.worker = null; f.ds.session.suspendedColdResume = true; store.updateSession(f.ds.session);
      store.__testOnly_setBeforeRowPersist(() => { throw new Error('write failed'); });
      try { commit(); } finally { store.__testOnly_setBeforeRowPersist(undefined); }
      return true;
    });
    await updater.flush();
    expect(f.errors).toHaveLength(1);
    expect(store.getSessionFresh(f.row.sessionId)).toMatchObject({ promptInjection: 'default', cliSessionId: 'native-original', promptInjectionUpdate: { state: 'retiring' } });
    await updater.flush();
    expect(store.getSessionFresh(f.row.sessionId)?.promptInjection).toBe('none');
  });

  it('a newer request cancels the waiting change without restarting the worker', async () => {
    const f = fixture(); const updater = f.create(); updater.queue('none'); updater.queue('default'); f.idle();
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.cold).not.toHaveBeenCalled();
    expect(store.getSessionFresh(f.row.sessionId)).toMatchObject({ promptInjection: 'default', promptInjectionUpdate: { mode: 'default', state: 'applied' } });
  });

  it('closing a waiting session never reopens it', async () => {
    const f = fixture(); const updater = f.create(); updater.queue('none'); store.closeSession(f.row.sessionId);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.cold).not.toHaveBeenCalled();
    expect(store.getSessionFresh(f.row.sessionId)).toMatchObject({ status: 'closed', promptInjection: 'none' });
  });

  it('rechecks capability before the cold effect', async () => {
    const f = fixture(); const updater = f.create(); updater.queue('none'); f.idle();
    f.deps.unsupported = () => 'backend_unsupported'; await updater.flush();
    expect(f.cold).not.toHaveBeenCalled();
    expect(store.getSessionFresh(f.row.sessionId)).toMatchObject({ promptInjection: 'default', promptInjectionUpdate: { state: 'failed', error: 'backend_unsupported' } });
  });

  it('rolls back the entire batch when a later row write fails', () => {
    const f = fixture(); const second = store.createSession('chat', 'second', 'second');
    let writes = 0; store.__testOnly_setBeforeRowPersist(() => { if (++writes === 2) throw new Error('second write failed'); });
    expect(() => f.create().queue('none')).toThrow('second write failed');
    expect(store.getSessionFresh(f.row.sessionId)?.promptInjectionUpdate).toBeUndefined();
    expect(store.getSessionFresh(second.sessionId)?.promptInjectionUpdate).toBeUndefined();
  });

  it('keeps the recovery obligation when a newer mode supersedes a failed launch', async () => {
    const f = fixture(); const updater = f.create(); updater.queue('none'); f.idle();
    f.cold.mockImplementationOnce(async (_ds, _owns, commit) => {
      f.ds.worker = null; f.ds.session.suspendedColdResume = true; store.updateSession(f.ds.session);
      commit(); return false;
    });
    await updater.flush();
    expect(store.getSessionFresh(f.row.sessionId)?.promptInjectionUpdate).toMatchObject({ state: 'restarting', resume: true });
    const supersedeItems = updater.queue('default');
    expect(supersedeItems.find(item => item.sessionId === f.row.sessionId)?.status).toBe('retiring');
    expect(store.getSessionFresh(f.row.sessionId)?.promptInjectionUpdate).toMatchObject({ state: 'retiring', resume: true });
    await updater.flush();
    expect(f.cold).toHaveBeenCalledTimes(2);
    expect(store.getSessionFresh(f.row.sessionId)).toMatchObject({ promptInjection: 'default', promptInjectionUpdate: { state: 'applied' } });
  });

  it('updates the cold configuration after manual pause without waking the session', async () => {
    const f = fixture(); const updater = f.create(); updater.queue('none');
    f.ds.worker = null; f.ds.session.suspendedColdResume = true; f.ds.session.locked = true;
    store.updateSession(f.ds.session);
    await updater.flush();
    expect(f.cold).not.toHaveBeenCalled();
    expect(f.ds.worker).toBeNull();
    expect(store.getSessionFresh(f.row.sessionId)).toMatchObject({ promptInjection: 'none', locked: true, promptInjectionUpdate: { state: 'applied', resume: false } });
  });

  it('a delayed fresh worker readiness is required before reporting applied', async () => {
    const f = fixture(); const updater = f.create(); updater.queue('none'); f.idle();
    f.cold.mockImplementationOnce(async (_ds, _owns, commit) => {
      f.ds.worker = null; f.ds.session.suspendedColdResume = true; store.updateSession(f.ds.session); commit();
      f.ds.worker = { killed: false } as any; f.ds.workerReady = true; f.ds.cliReady = false;
      f.ds.initConfig = { promptInjection: 'none' } as any; return true;
    });
    await updater.flush();
    expect(store.getSessionFresh(f.row.sessionId)?.promptInjectionUpdate?.state).toBe('restarting');
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.cold).toHaveBeenCalledTimes(1);
    f.ds.cliReady = true; await vi.advanceTimersByTimeAsync(1000);
    expect(store.getSessionFresh(f.row.sessionId)?.promptInjectionUpdate?.state).toBe('applied');
  });
});
