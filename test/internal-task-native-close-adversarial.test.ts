import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
let dataDir: string;
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
const { spawned, standalone } = vi.hoisted(() => ({ spawned: vi.fn(), standalone: { value: false } }));
vi.mock('../src/core/self-spawn.js', async original => ({
  ...await original<typeof import('../src/core/self-spawn.js')>(), spawnWorker: (...args: unknown[]) => spawned(...args),
  isStandaloneBinary: () => standalone.value,
}));
vi.mock('../src/core/worker-budget.js', async original => ({
  ...await original<typeof import('../src/core/worker-budget.js')>(),
  checkWorkerAdmission: () => ({ allowed: true, reasons: [], pressure: { totalMemoryBytes: 32 * 1024 ** 3, warnings: [] }, policy: {} }),
}));
// The external endpoint speaks the legacy IPC used by the native existing controls.
// No capacity, lifecycle handlers or persistence implementation is substituted.
vi.mock('../src/core/session-controller.js', async original => ({
  ...await original<typeof import('../src/core/session-controller.js')>(), controllerForSession: () => undefined,
}));
import { registerBot, getBot } from '../src/bot-registry.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';
import * as store from '../src/services/session-store.js';
import { logger } from '../src/utils/logger.js';
import { TmuxBackend } from '../src/adapters/backend/tmux-backend.js';
import { forkWorker, sendWorkerInput, initWorkerPool, setActiveSessionsRegistry, closeSession,
  drainExecutionCapacityQueue, reconcileExecutionCapacityBeforeRestore, resumeExecutionCapacityQueue, suspendWorker, __testOnly_setSuspendBackingVerifier } from '../src/core/worker-pool.js';
const APP = 'capacity_admin_recovery';
const sessions = new Map<string, DaemonSession>();
const children: ChildProcess[] = [];
function configure(extra = {}) { registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'codex', executionConcurrency: { enabled: true, defaultPerInitiator: 1, totalPerBot: 1, maxWaitMs: 20000, ...extra } }); }
function make(i: number, creator = 'ou_origin'): DaemonSession {
  const s = store.createSession(`oc_probe_${i}`, `om_probe_${i}`, `probe-${i}`, 'group', 'thread');
  s.larkAppId = APP; s.creatorOpenId = creator; store.updateSession(s);
  const ds = { session: s, worker: null, larkAppId: APP, chatId: s.chatId, chatType: 'group', scope: 'thread', workerPort: null, workerToken: null,
    hasHistory: false, lastScreenStatus: 'idle', spawnedAt: 1000, lastMessageAt: 1000 } as DaemonSession;
  sessions.set(activeSessionKey(ds), ds); return ds;
}
function fakeWorker() {
  const w = Object.assign(new EventEmitter(), { pid: 99999999, killed: false, connected: true, exitCode: null, signalCode: null,
    send: vi.fn(() => true), kill: vi.fn(() => true), stdout: new EventEmitter(), stderr: new EventEmitter() }) as unknown as ChildProcess;
  children.push(w); return w;
}
function record(ds: DaemonSession) { return store.readExecutionCapacityState(APP)!.records[ds.session.sessionId]; }
function held() { return Object.values(store.readExecutionCapacityState(APP)!.records).filter(r => r.token !== undefined); }
function ready(w: ChildProcess) {
  w.emit('message', { type: 'worker_ipc_ready' });
  w.emit('message', { type: 'ready', port: 1234, token: 'fixture', cliId: 'codex', cliVersion: 'fixture' });
}
function screen(w: ChildProcess, turnId: string, status: string, bg: number) { w.emit('message', { type: 'screen_update', content: status, status, turnId, backgroundTasks: bg }); }
function terminal(w: ChildProcess, ds: DaemonSession, id: string) { w.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: id, status: 'completed' }); }
function exited(w: ChildProcess, code = 1) { Object.assign(w, { exitCode: code, connected: false }); w.emit('exit', code, null); }
let native: DatabaseSync | undefined;
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(1000);
  dataDir = mkdtempSync(join(tmpdir(), 'independent-capacity-runtime-'));
  sessions.clear(); children.splice(0); standalone.value = false; spawned.mockReset(); spawned.mockImplementation(fakeWorker);
  // A fake child has no real tmux server. Default its external readback to
  // absence; explicit exists/unknown tests below still override this boundary.
  vi.spyOn(TmuxBackend,'probeSessionForTeardown').mockReturnValue('missing');
  configure(); store.init(APP); setActiveSessionsRegistry(sessions);
  initWorkerPool({ larkAppId: APP, sessionReply: async () => 'om_fixture_reply', getSessionWorkingDir: () => dataDir,
    getActiveCount: () => sessions.size, closeSession: () => {} });
  resumeExecutionCapacityQueue();
});
afterEach(async () => {
  __testOnly_setSuspendBackingVerifier(undefined);
  native?.close(); native = undefined;
  for (const w of children) if (w.exitCode === null) { Object.assign(w, { killed: true }); exited(w, 0); }
  await vi.advanceTimersByTimeAsync(0);
  setActiveSessionsRegistry(undefined);
  initWorkerPool({ sessionReply: async () => 'om_fixture', getSessionWorkingDir: () => dataDir, getActiveCount: () => 0, closeSession: () => {} });
  vi.restoreAllMocks(); vi.useRealTimers(); rmSync(dataDir, { recursive: true, force: true });
});

// The fixture ports are copied from the independent runtime probe. Recovery,
// close fences, SQLite and dequeue are production code, never replaced.
function recover(ds: DaemonSession, token = record(ds).token!) {
  return closeSession(ds.session.sessionId, { awaitWorkerExit: false,
    executionCapacityRecovery: { token, timeoutMs: 100 } } as any) as Promise<any>;
}
async function active() {
  const a = make(1), b = make(2); forkWorker(a, 'first', 'first'); forkWorker(b, 'second', 'second');
  const w = a.worker!; ready(w); await vi.advanceTimersByTimeAsync(0);
  screen(w, 'first', 'working', 1); w.emit('message', { type: 'native_input_consumed', turnId: 'first' });
  return { a, b, w, token: record(a).token! };
}

describe('independent internal native close authority attacks',()=>{
 it('a missing backing and supervisor exit cannot release while captured PID is still alive',async()=>{
  configure({enabled:false});standalone.value=true;
  const a=make(301);forkWorker(a,'internal','turn');const worker=a.worker!;Object.assign(worker,{pid:process.pid});ready(worker);await vi.advanceTimersByTimeAsync(0);
  const proof=vi.fn(),backing=vi.spyOn(TmuxBackend,'probeSessionForTeardown').mockReturnValue('missing');
  try{const pending=closeSession(a.session.sessionId,{awaitWorkerExit:true,onExecutionStopped:proof});exited(worker,0);await vi.advanceTimersByTimeAsync(0);await pending;expect(proof).not.toHaveBeenCalled();}
  finally{backing.mockRestore();}
 });
 it('missing backing is insufficient before supervisor exit, then real readback releases after exit',async()=>{
  configure({enabled:false});standalone.value=true;
  const a=make(302);forkWorker(a,'internal','turn');const worker=a.worker!;ready(worker);await vi.advanceTimersByTimeAsync(0);
  const proof=vi.fn(),backing=vi.spyOn(TmuxBackend,'probeSessionForTeardown').mockReturnValue('missing');
  try{const pending=closeSession(a.session.sessionId,{awaitWorkerExit:true,onExecutionStopped:proof});await vi.advanceTimersByTimeAsync(1);expect(proof).not.toHaveBeenCalled();
   exited(worker,0);await vi.advanceTimersByTimeAsync(0);await pending;expect(proof).toHaveBeenCalledTimes(1);}
  finally{backing.mockRestore();}
 });
 it('a same-session replacement appearing while old worker retires cannot be credited as stopped',async()=>{
  configure({enabled:false});standalone.value=true;
  const a=make(303);forkWorker(a,'internal','turn');const worker=a.worker!;ready(worker);await vi.advanceTimersByTimeAsync(0);
  const proof=vi.fn(),backing=vi.spyOn(TmuxBackend,'probeSessionForTeardown').mockReturnValue('missing');
  try{const pending=closeSession(a.session.sessionId,{awaitWorkerExit:true,onExecutionStopped:proof});await vi.advanceTimersByTimeAsync(0);
   const replacement={...a,session:{...a.session,status:'active'},worker:fakeWorker(),workerGeneration:(a.workerGeneration??0)+1} as DaemonSession;
   sessions.set(activeSessionKey(replacement),replacement);
   exited(worker,0);await vi.advanceTimersByTimeAsync(0);await pending;expect(proof).not.toHaveBeenCalled();}
  finally{backing.mockRestore();}
 });
});
it('an already-closed remote row plus dead local supervisor PID is not a remote-native stop receipt',async()=>{
 configure({enabled:false});const a=make(304);
 a.session.backendType='remote-runner';a.session.pid=99999999;
 a.session.remoteBackendState={version:1,provider:'test-provider',generation:1,remoteSessionId:'remote-still-unknown',agentThreadId:'remote-thread'};
 store.updateSession(a.session);store.closeSession(a.session.sessionId);sessions.delete(activeSessionKey(a));
 const proof=vi.fn();await closeSession(a.session.sessionId,{awaitWorkerExit:true,onExecutionStopped:proof});
 expect(proof).not.toHaveBeenCalled();
});

it.each(['mojo','riff'] as const)('does not infer a %s cancellation from a cold closed row and a dead local pid',async backend=>{
 configure({enabled:false});const a=make(305);
 a.session.backendType=backend;a.session.pid=99999999;
 store.updateSession(a.session);store.closeSession(a.session.sessionId);sessions.delete(activeSessionKey(a));
 const proof=vi.fn();await closeSession(a.session.sessionId,{awaitWorkerExit:true,onExecutionStopped:proof});
 expect(proof).not.toHaveBeenCalled();
});
