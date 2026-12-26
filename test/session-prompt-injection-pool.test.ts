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
import { registerBot, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import { sessionKey } from '../src/core/types.js';
import type { DaemonToWorker } from '../src/types.js';

const appId = 'prompt-pool-review';
const messages: DaemonToWorker[] = [];
function child() {
  const worker = new EventEmitter() as any;
  Object.assign(worker, { killed: false, exitCode: null, signalCode: null, connected: true,
    stdout: new EventEmitter(), stderr: new EventEmitter(),
    send: vi.fn((message: DaemonToWorker, callback?: (error: null) => void) => { messages.push(message); callback?.(null); return true; }),
    kill: vi.fn(() => { worker.killed = true; return true; }),
  });
  return worker;
}
function fixture(cliId = 'codex') {
  const row = store.createSession('chat-review', 'root-review', 'existing', 'group', 'thread');
  Object.assign(row, { cliId, cliSessionId: 'native-original', promptInjection: 'default', workingDir: dataDir, backendType: 'tmux', sandbox: false });
  store.updateSession(row);
  const ds = { session: row, larkAppId: appId, chatId: row.chatId, chatType: 'group', workingDir: dataDir,
    worker: child(), workerGeneration: 1, workerReady: true, cliReady: true, lastScreenStatus: 'idle',
    initConfig: { backendType: 'tmux', cliId, promptInjection: 'default' },
  } as unknown as DaemonSession;
  pool.setActiveSessionsRegistry(new Map([[sessionKey(row.rootMessageId, appId), ds]]));
  return { row, ds };
}
function useHcBackend(f: ReturnType<typeof fixture>): void {
  f.ds.initConfig!.backendType = 'hc';
  f.row.backendType = 'hc';
  store.updateSession(f.row);
}
async function tick() { await vi.advanceTimersByTimeAsync(1000); }
function initMessages() { return messages.filter((message): message is Extract<DaemonToWorker, { type: 'init' }> => message.type === 'init'); }

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'prompt-pool-review-'));
  messages.length = 0; transport.spawn.mockReset().mockImplementation(child);
  __testOnly_resetBotRegistry(); store.init(appId);
  registerBot({ larkAppId: appId, larkAppSecret: '', apiOnly: true, cliId: 'codex', backendType: 'tmux', sandbox: false, defaultWorkingDir: dataDir });
  pool.initWorkerPool({ getSessionWorkingDir: () => dataDir, getActiveCount: () => 1, sessionReply: vi.fn(async () => undefined) } as any);
  pool.__testOnly_setSuspendBackingVerifier(() => true);
  pool.__testOnly_setWorkerSpawner((...args: any[]) => transport.spawn(...args));
  vi.useFakeTimers();
});
afterEach(() => {
  pool.__testOnly_stopPromptInjectionUpdates(); pool.__testOnly_setSuspendBackingVerifier(); pool.__testOnly_setWorkerSpawner();
  pool.setActiveSessionsRegistry(undefined); store.__testOnly_setBeforeRowPersist(undefined);
  vi.clearAllTimers(); vi.useRealTimers(); store.init('prompt-pool-cleanup');
  __testOnly_resetBotRegistry(); rmSync(dataDir, { recursive: true, force: true });
});

describe('bulk mode update through the real worker pool', () => {
  it.each([['codex', 'resume'], ['codex', 'adopt'], ['traex', 'resume'], ['traex', 'adopt'], ['claude-code', 'resume'], ['claude-code', 'adopt']])(
    'forwards the detailed progress preference to a %s worker on %s', async (cliId, mode) => {
    registerBot({ larkAppId: appId, larkAppSecret: 'review-test-secret', cliId, backendType: 'tmux',
      sandbox: false, defaultWorkingDir: dataDir, codexAppProgress: 'detailed' });
    const { ds } = fixture(cliId);
    if (mode === 'adopt') {
      ds.worker = null;
      ds.adoptedFrom = { cwd: dataDir, source: 'tmux', tmuxTarget: 'review-only:0.0', sessionId: 'native-original', cliId } as any;
      expect(pool.forkAdoptWorker(ds, { restoredFromMetadata: true })).toBe('accepted');
    } else {
      await pool.updateExistingSessionPromptInjection(appId, 'none');
      await tick();
    }
    expect(initMessages()[0]).toMatchObject({
      cliId, codexAppProgress: 'detailed',
      ...(cliId === 'claude-code' && mode === 'adopt' ? {} : { cliSessionId: 'native-original' }),
    });
  });

  it('cold-suspends once and launches the requested mode with the same native conversation', async () => {
    const f = fixture(); const old = f.ds.worker!;
    await pool.updateExistingSessionPromptInjection(appId, 'none'); await tick();
    expect(old.send).toHaveBeenCalledWith({ type: 'suspend', willReplace: true });
    expect(transport.spawn).toHaveBeenCalledTimes(1);
    expect(initMessages()).toHaveLength(1);
    expect(initMessages()[0]).toMatchObject({ promptInjection: 'none', resume: true, cliSessionId: 'native-original' });
    expect(store.getSessionFresh(f.row.sessionId)).toMatchObject({ cliSessionId: 'native-original', promptInjectionUpdate: { state: 'restarting', resume: true } });
    await tick(); expect(transport.spawn).toHaveBeenCalledTimes(1);
  });

  it.each([
    { field: 'backgroundTaskCount', held: 1, cleared: 0 },
    { field: 'finalOutputDeliveriesInFlight', held: new Set(['undelivered-final']), cleared: new Set() },
    { field: 'pendingFollowUps', held: [{ cliInput: 'accepted-next-task' }], cleared: [] },
  ])('preserves $field until its work settles before cold replacement', async ({ field, held, cleared }) => {
    const f = fixture(); (f.ds as any)[field] = held; const old = f.ds.worker!;
    await pool.updateExistingSessionPromptInjection(appId, 'none'); await tick(); await tick();
    expect(transport.spawn).not.toHaveBeenCalled();
    expect(old.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'suspend' }));
    expect((f.ds as any)[field]).toBe(held);
    expect(store.getSessionFresh(f.row.sessionId)?.promptInjection).toBe('default');
    (f.ds as any)[field] = cleared; await tick();
    expect(transport.spawn).toHaveBeenCalledTimes(1);
    expect(initMessages()[0]).toMatchObject({ promptInjection: 'none', cliSessionId: 'native-original' });
  });

  it('retains and retries the durable intent when the actual worker fork fails', async () => {
    const f = fixture(); transport.spawn.mockImplementationOnce(() => { throw new Error('controlled spawn failure'); });
    await pool.updateExistingSessionPromptInjection(appId, 'none'); await tick();
    expect(store.getSessionFresh(f.row.sessionId)).toMatchObject({ promptInjection: 'none', cliSessionId: 'native-original', promptInjectionUpdate: { state: 'restarting', resume: true } });
    await tick();
    expect(transport.spawn).toHaveBeenCalledTimes(2);
    expect(initMessages()[0]).toMatchObject({ promptInjection: 'none', resume: true, cliSessionId: 'native-original' });
  });

  it('retains cold restart recovery after a stale whole-row metadata write', async () => {
    const f = fixture(); const stale = structuredClone(f.row);
    transport.spawn.mockImplementationOnce(() => { throw new Error('controlled spawn failure'); });
    await pool.updateExistingSessionPromptInjection(appId, 'none'); await tick();
    stale.title = 'metadata arriving after retirement'; store.updateSession(stale);
    await tick();
    expect(transport.spawn).toHaveBeenCalledTimes(2);
    expect(initMessages()[0]).toMatchObject({ promptInjection: 'none', resume: true, cliSessionId: 'native-original' });
  });

  it('launches later sessions in the same batch when the first actual spawn fails', async () => {
    const f = fixture();
    const second = store.createSession('chat-review', 'root-second', 'second', 'group', 'thread');
    Object.assign(second, { cliId: 'codex', cliSessionId: 'native-second', promptInjection: 'default', workingDir: dataDir, backendType: 'tmux', sandbox: false });
    store.updateSession(second);
    const secondDs = { ...f.ds, session: second, worker: child() } as DaemonSession;
    pool.setActiveSessionsRegistry(new Map([
      [sessionKey(f.row.rootMessageId, appId), f.ds], [sessionKey(second.rootMessageId, appId), secondDs],
    ]));
    transport.spawn.mockImplementationOnce(() => { throw new Error('first session spawn fails'); });
    await pool.updateExistingSessionPromptInjection(appId, 'none'); await tick();
    expect(initMessages().find(message => message.sessionId === second.sessionId))
      .toMatchObject({ promptInjection: 'none', resume: true, cliSessionId: 'native-second' });
    expect(store.getSessionFresh(f.row.sessionId)?.promptInjectionUpdate?.state).toBe('restarting');
  });

  it('preserves a manual suspend while the mode change is waiting for idle', async () => {
    const f = fixture(); f.ds.lastScreenStatus = 'working';
    await pool.updateExistingSessionPromptInjection(appId, 'none');
    expect(pool.suspendWorker(f.ds, 'manual')).toBe(true);
    await tick(); await tick();
    expect(transport.spawn).not.toHaveBeenCalled();
    expect(f.ds.worker).toBeNull();
    expect(store.getSessionFresh(f.row.sessionId)).toMatchObject({ promptInjection: 'none', promptInjectionUpdate: { state: 'applied', resume: false } });
  });

  it('does not reopen a session closed while its update is waiting', async () => {
    const f = fixture(); f.ds.lastScreenStatus = 'working';
    await pool.updateExistingSessionPromptInjection(appId, 'none'); store.closeSession(f.row.sessionId);
    await tick();
    expect(transport.spawn).not.toHaveBeenCalled();
    expect(store.getSessionFresh(f.row.sessionId)).toMatchObject({ status: 'closed', promptInjection: 'none', promptInjectionUpdate: { state: 'applied', resume: false } });
  });

  it('permits default mode on a local CLI that rejects zero injection', async () => {
    const f = fixture(); Object.assign(f.row, { status: 'closed', cliId: 'opencode', promptInjection: 'none' }); store.updateSession(f.row);
    const result = await pool.updateExistingSessionPromptInjection(appId, 'default');
    expect(result.items[0]).toMatchObject({ status: 'applied', mode: 'default' });
    expect(store.getSessionFresh(f.row.sessionId)?.promptInjection).toBe('default');
    const unsupported = await pool.updateExistingSessionPromptInjection(appId, 'none');
    expect(unsupported.items[0]).toMatchObject({ status: 'unsupported', error: 'cli_unsupported' });
    expect(transport.spawn).not.toHaveBeenCalled();
  });

  it('updates a workerless hc session without starting a worker', async () => {
    const f = fixture(); f.ds.worker = null; useHcBackend(f);
    f.row.backendTypeMigratedFrom = 'pty'; store.updateSession(f.row);
    await pool.updateExistingSessionPromptInjection(appId, 'none'); await tick();
    expect(transport.spawn).not.toHaveBeenCalled();
    expect(store.getSessionFresh(f.row.sessionId)).toMatchObject({ promptInjection: 'none', promptInjectionUpdate: { state: 'applied', resume: false } });
  });

  it.each(['pendingRawInput', 'pendingPrompt', 'pendingFollowUpInput'])('keeps a workerless hc %s intact until its accepted input settles', async field => {
    const f = fixture(); f.ds.worker = null; useHcBackend(f);
    (f.ds as any)[field] = 'accepted-task';
    await pool.updateExistingSessionPromptInjection(appId, 'none'); await tick();
    expect(transport.spawn).not.toHaveBeenCalled();
    expect((f.ds as any)[field]).toBe('accepted-task');
    expect(store.getSessionFresh(f.row.sessionId)).toMatchObject({ promptInjection: 'default', promptInjectionUpdate: { state: 'pending' } });
  });

  it('does not classify a workerless hc as cold while its recorded worker PID is alive', async () => {
    const f = fixture(); f.ds.worker = null; useHcBackend(f);
    f.row.pid = process.pid; store.updateSession(f.row);
    await pool.updateExistingSessionPromptInjection(appId, 'none'); await tick();
    expect(transport.spawn).not.toHaveBeenCalled();
    expect(store.getSessionFresh(f.row.sessionId)).toMatchObject({ promptInjection: 'default', promptInjectionUpdate: { state: 'pending' } });
  });

  it('passes the persisted mode to an adopted worker while retaining its native id', () => {
    registerBot({ larkAppId: appId, larkAppSecret: 'review-test-secret', cliId: 'codex', backendType: 'tmux', sandbox: false, defaultWorkingDir: dataDir });
    const f = fixture(); f.ds.worker = null;
    f.ds.adoptedFrom = { cwd: dataDir, source: 'tmux', tmuxTarget: 'review-only:0.0', sessionId: 'native-original', cliId: 'codex' } as any;
    f.row.promptInjection = 'none'; store.updateSession(f.row);
    expect(pool.forkAdoptWorker(f.ds, { restoredFromMetadata: true })).toBe('accepted');
    expect(transport.spawn).toHaveBeenCalledTimes(1);
    expect(initMessages()[0]).toMatchObject({ adoptMode: true, promptInjection: 'none', cliSessionId: 'native-original' });
  });

  it('returns the persisted delivered prompt catalog on a cold resume init', async () => {
    const f = fixture('codex');
    f.row.deliveredPromptCatalog = {
      cliId: 'codex', cliSessionId: 'native-original',
      skillCatalogFingerprint: 'skill-delivered', wikiIndexFingerprint: 'wiki-delivered',
    };
    store.updateSession(f.row);
    await pool.updateExistingSessionPromptInjection(appId, 'none');
    await tick();
    expect(initMessages()[0]).toMatchObject({
      resume: true,
      cliSessionId: 'native-original',
      deliveredPromptCatalog: {
        cliId: 'codex', cliSessionId: 'native-original',
        skillCatalogFingerprint: 'skill-delivered', wikiIndexFingerprint: 'wiki-delivered',
      },
    });
  });
});
