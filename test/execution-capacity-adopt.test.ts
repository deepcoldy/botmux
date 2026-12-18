import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';

let dataDir: string;
vi.mock('../src/config.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { registerBot, getBot } from '../src/bot-registry.js';
const { spawnWorkerMock } = vi.hoisted(() => ({ spawnWorkerMock: vi.fn() }));
vi.mock('../src/core/self-spawn.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/self-spawn.js')>(),
  spawnWorker: (...args: unknown[]) => spawnWorkerMock(...args),
}));
vi.mock('../src/core/worker-budget.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/worker-budget.js')>(),
  checkWorkerAdmission: () => ({ allowed: true, reasons: [], pressure: { totalMemoryBytes: 32 * 1024 ** 3, warnings: [] }, policy: {} }),
}));
// These synthetic workers speak the supported legacy/unscoped IPC protocol.
// Contract-envelope validation remains real in session-lifecycle-start controls;
// this fixture substitutes only that external protocol endpoint, not capacity.
vi.mock('../src/core/session-controller.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/session-controller.js')>(),
  controllerForSession: () => undefined,
}));
import { initWorkerPool, sendWorkerInput, setActiveSessionsRegistry, forkWorker, forkAdoptWorker, drainExecutionCapacityQueue } from '../src/core/worker-pool.js';
import * as sessionStore from '../src/services/session-store.js';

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

describe('adopt capacity opening boundary', () => {
  function setup(limit?: number) {
    spawnWorkerMock.mockClear();
    registerBot({ ...botConfig(), ...(limit === undefined ? {} : {
      executionConcurrency: { enabled: true, defaultPerInitiator: limit, totalPerBot: limit },
    }) });
    // Keep the registry's no-network client, but exercise adopt eligibility.
    getBot('local_capacity_test').config.apiOnly = false;
    spawnWorkerMock.mockImplementation(() => Object.assign(new EventEmitter(), {
      pid: 99999999, killed: false, connected: true, send: vi.fn(() => true), kill: vi.fn(),
      stdout: new EventEmitter(), stderr: new EventEmitter(),
    }));
  }
  function adopted(index: number) {
    const ds = makeSession(index);
    ds.worker = null;
    ds.adoptedFrom = { source: 'tmux', cliId: 'codex', tmuxTarget: `test:${index}`, cwd: dataDir, sessionId: `native-${index}` } as any;
    ds.session.adoptedFrom = ds.adoptedFrom;
    sessionStore.updateSession(ds.session);
    return ds;
  }
  it('control: unset policy still attaches all bridges', () => {
    setup();
    for (let n = 0; n < 5; n++) expect(forkAdoptWorker(adopted(n), { prompt: `input-${n}`, turnId: `adopt-${n}` })).toBe('accepted');
    expect(spawnWorkerMock).toHaveBeenCalledTimes(5);
  });
  it('caps adopt openings before spawning and durably deduplicates extra input', () => {
    setup(1);
    const first = adopted(0), waiting = adopted(1);
    expect(forkAdoptWorker(first, { prompt: 'first', turnId: 'adopt-first' })).toBe('accepted');
    expect(forkAdoptWorker(waiting, { payload: { content: 'waiting' }, turnId: 'adopt-wait' })).toBe('accepted');
    expect(forkAdoptWorker(waiting, { payload: { content: 'waiting' }, turnId: 'adopt-wait' })).toBe('accepted');
    expect(sendWorkerInput(waiting, 'tail', 'adopt-tail')).toBe(true);
    expect(spawnWorkerMock).toHaveBeenCalledTimes(1);
    expect(waiting.worker).toBeNull();
    const row = sessionStore.readExecutionCapacityState(first.larkAppId)!.records[waiting.session.sessionId];
    expect(row.phase).toBe('waiting_for_capacity');
    expect(row.pending.map(r => r.payload.content)).toEqual(['waiting', 'tail']);
  });
  for (const mode of ['allowed', 'revoked', 'revoked-legacy'] as const) {
    const revoked = mode !== 'allowed';
    it(`rechecks an adoptOptions-only caller separately from its immutable creator; revoked=${revoked}${mode === 'revoked-legacy' ? '; legacy row' : ''}`, () => {
      setup(1);
      const owner = adopted(0), waiting = adopted(1);
      const caller = { requestLarkAppId: owner.larkAppId, requestUserOpenId: 'ou_revocable_adopt_caller', senderType: 'user' as const };
      expect(forkAdoptWorker(owner, { prompt: '', turnId: 'holding-adopt' })).toBe('accepted');
      expect(forkAdoptWorker(waiting, { prompt: 'caller-adopt-input', turnId: 'caller-adopt', trustedCaller: caller })).toBe('accepted');
      expect(spawnWorkerMock).toHaveBeenCalledTimes(1);
      const before = sessionStore.readExecutionCapacityState(owner.larkAppId)!;
      expect(waiting.session.creatorOpenId).toBe('ou_capacity_creator');
      expect(before.records[waiting.session.sessionId].phase).toBe('waiting_for_capacity');
      expect(before.records[waiting.session.sessionId].pending[0].trustedCaller).toEqual(caller);
      expect(before.records[waiting.session.sessionId].pending[0].payload.trustedCaller).toBeUndefined();
      if (mode === 'revoked-legacy') {
        sessionStore.mutateExecutionCapacity(owner.larkAppId, state => { delete state.records[waiting.session.sessionId].pending[0].trustedCaller; });
        sessionStore.init(owner.larkAppId);
        expect(sessionStore.readExecutionCapacityState(owner.larkAppId)!.records[waiting.session.sessionId].pending[0].trustedCaller).toBeUndefined();
      }
      if (revoked) getBot(owner.larkAppId).resolvedBlockedUsers.push(caller.requestUserOpenId);
      getBot(owner.larkAppId).config.executionConcurrency = { enabled: true, totalPerBot: 2, defaultPerInitiator: 2 };
      drainExecutionCapacityQueue();
      expect(spawnWorkerMock).toHaveBeenCalledTimes(revoked ? 1 : 2);
      const after = sessionStore.readExecutionCapacityState(owner.larkAppId)!;
      expect(after.records[owner.session.sessionId].token).toBeDefined();
      if (revoked) {
        expect(waiting.worker).toBeNull();
        expect(after.records[waiting.session.sessionId]).toMatchObject({ phase: 'rejected', reason: 'permission_revoked' });
        expect(after.records[waiting.session.sessionId].token).toBeUndefined();
        expect(after.records[waiting.session.sessionId].history[0]).toMatchObject({ turnId: 'caller-adopt', outcome: 'rejected', payload: { content: 'caller-adopt-input' } });
      } else {
        expect(waiting.worker).not.toBeNull();
        expect(after.records[waiting.session.sessionId].token).toBeDefined();
      }
    });
  }
  it('dequeues the exact adopt opening through adopt IPC, never a normal CLI fork', async () => {
    vi.useFakeTimers();
    try {
      setup(1);
      const first = adopted(0), waiting = adopted(1);
      forkAdoptWorker(first, { prompt: '', turnId: 'observe-first' });
      forkAdoptWorker(waiting, { payload: { content: 'exact-adopt-input' }, turnId: 'adopt-wait', atMostOnce: true });
      expect(spawnWorkerMock).toHaveBeenCalledTimes(1);
      const child = first.worker!;
      child.emit('message', { type: 'worker_ipc_ready' });
      child.emit('message', { type: 'ready', port: 1234, token: 'fake', cliId: 'codex', cliVersion: 'test' });
      await vi.advanceTimersByTimeAsync(0);
      child.emit('message', { type: 'screen_update', content: 'idle', status: 'idle', backgroundTasks: 0 });
      await vi.advanceTimersByTimeAsync(0);
      drainExecutionCapacityQueue();
      expect(spawnWorkerMock).toHaveBeenCalledTimes(2);
      waiting.worker!.emit('message', { type: 'worker_ipc_ready' });
      await vi.advanceTimersByTimeAsync(0);
      const init = vi.mocked(waiting.worker!.send).mock.calls.map(c => c[0] as any).find(m => m.type === 'init');
      expect(init).toMatchObject({ adoptMode: true, prompt: 'exact-adopt-input', turnId: 'adopt-wait', atMostOnce: true });
    } finally { vi.useRealTimers(); }
  });

  it('dequeues a managed resume-import through forkWorker instead of replaying the old adopt', async () => {
    vi.useFakeTimers();
    try {
      setup(1);
      const first = adopted(0), waiting = adopted(1);
      waiting.session.projectImportSource = 'resume_import';
      waiting.session.cliSessionId = 'native-import-b';
      waiting.session.pendingSharedResumeImport = 'native-import-b';
      sessionStore.updateSession(waiting.session);
      forkAdoptWorker(first, { prompt: '', turnId: 'observe-first' });
      expect(forkWorker(waiting, { content: 'managed-import' }, { resume: true, turnId: 'import-b' })).toBe(true);
      expect(spawnWorkerMock).toHaveBeenCalledTimes(1);
      const child = first.worker!;
      child.emit('message', { type: 'worker_ipc_ready' });
      child.emit('message', { type: 'ready', port: 1234, token: 'fake', cliId: 'codex', cliVersion: 'test' });
      await vi.advanceTimersByTimeAsync(0);
      child.emit('message', { type: 'screen_update', content: 'idle', status: 'idle', backgroundTasks: 0 });
      await vi.advanceTimersByTimeAsync(0);
      drainExecutionCapacityQueue();
      expect(spawnWorkerMock).toHaveBeenCalledTimes(2);
      waiting.worker!.emit('message', { type: 'worker_ipc_ready' });
      await vi.advanceTimersByTimeAsync(0);
      const init = vi.mocked(waiting.worker!.send).mock.calls.map(c => c[0] as any).find(m => m.type === 'init');
      expect(init).toMatchObject({ cliSessionId: 'native-import-b', prompt: 'managed-import', turnId: 'import-b' });
      expect(init.adoptMode).not.toBe(true);
      expect(waiting.session.adoptedFrom).toBeUndefined();
      expect(waiting.adoptedFrom).toBeUndefined();
      waiting.worker!.emit('message', { type: 'ready', persistentReattach: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(waiting.session.adoptedFrom).toBeUndefined();
      expect(waiting.adoptedFrom).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });

  it.each(['claude-code', 'codex'] as const)('uses managed fork for an immediately dispatched resume-import and preserves the %s profile', async (cliId) => {
    vi.useFakeTimers();
    try {
      setup(1);
      getBot('local_capacity_test').config.cliId = cliId;
      const waiting = adopted(2);
      const profileDir = join(dataDir, 'profiles', cliId);
      waiting.session.cliConfigDir = profileDir;
      waiting.session.projectImportSource = 'resume_import';
      waiting.session.cliSessionId = 'native-immediate-import';
      waiting.session.pendingSharedResumeImport = 'native-immediate-import';
      waiting.session.executionCapacity = {} as any;
      sessionStore.updateSession(waiting.session);

      expect(sendWorkerInput(waiting, 'immediate-managed-import', 'immediate-import')).toBe(true);
      expect(spawnWorkerMock).toHaveBeenCalledTimes(1);
      waiting.worker!.emit('message', { type: 'worker_ipc_ready' });
      await vi.advanceTimersByTimeAsync(0);
      const init = vi.mocked(waiting.worker!.send).mock.calls.map(c => c[0] as any).find(m => m.type === 'init');
      expect(init).toMatchObject({
        cliId, cliConfigDir: profileDir,
        cliSessionId: 'native-immediate-import', prompt: 'immediate-managed-import', turnId: 'immediate-import',
      });
      expect(init.adoptMode).not.toBe(true);
      expect(waiting.session.cliConfigDir).toBe(profileDir);
      expect(waiting.session.adoptedFrom).toBeUndefined();
      expect(waiting.adoptedFrom).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });
});
