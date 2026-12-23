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
import * as capacity from '../src/services/execution-capacity.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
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
describe('administrator exact-token stop recovery', () => {
  it.each(['exists', 'unknown'] as const)('does not free a pre-ready exit while backing is %s', async backing => {
    standalone.value=true;
    const a=make(1),b=make(2);forkWorker(a,'head','head');forkWorker(b,'waiter','waiter');
    const token=record(a).token;const w=a.worker!;
    const probe=vi.spyOn(TmuxBackend,'probeSessionForTeardown').mockReturnValue(backing);
    try {
      exited(w,1);await vi.advanceTimersByTimeAsync(0);
      expect(record(a).token).toBe(token);expect(b.worker).toBeNull();
    } finally { probe.mockRestore(); }
  });
  it('retains the exact token on a SQLite release failure and permits a new authoritative recovery attempt', async () => {
    const {a,b,w,token} = await active(); const pending = recover(a);
    native = new DatabaseSync(join(store.sessionStoreSqliteDir(APP, dataDir), 'sessions.db'));
    native.exec("CREATE TRIGGER reject_admin_release BEFORE UPDATE ON execution_capacity_records BEGIN SELECT RAISE(ABORT, 'admin-release-write-fault'); END");
    exited(w,0); await vi.advanceTimersByTimeAsync(0);
    const result = await pending;
    expect(result.ok).toBe(false); expect(result.error).toContain('admin-release-write-fault');
    expect(vi.mocked(logger.warn).mock.calls.flat().join(' ')).not.toContain(token);
    expect(record(a).token).toBe(token); expect(b.worker).toBeNull();
    native.exec('DROP TRIGGER reject_admin_release');
    await vi.advanceTimersByTimeAsync(1000);
    expect(record(a).token).toBe(token); expect(b.worker).toBeNull();
    const retried = await recover(a,token);
    expect(retried.capacityRecovery?.released).toBe(true); expect(b.worker).not.toBeNull();
  });
  it('keeps the existing post-close lifecycle callback after administrative termination', async () => {
    const closed = vi.fn();
    initWorkerPool({ larkAppId: APP, sessionReply: async () => 'om_fixture_reply', getSessionWorkingDir: () => dataDir,
      getActiveCount: () => sessions.size, closeSession: () => {}, onSessionClosed: closed });
    resumeExecutionCapacityQueue();
    const {a,w} = await active(); const pending = recover(a);
    exited(w,0); await vi.advanceTimersByTimeAsync(0); expect((await pending).ok).toBe(true);
    expect(closed).toHaveBeenCalledTimes(1);
  });
  it('ordinary close after worker loss invokes the old lifecycle callback exactly once', async () => {
    const closed = vi.fn();
    initWorkerPool({ larkAppId: APP, sessionReply: async () => 'om_fixture_reply', getSessionWorkingDir: () => dataDir,
      getActiveCount: () => sessions.size, closeSession: () => {}, onSessionClosed: closed });
    resumeExecutionCapacityQueue();
    const {a,w} = await active(); exited(w,1); await vi.advanceTimersByTimeAsync(0);
    expect((await closeSession(a.session.sessionId, {awaitWorkerExit:false})).ok).toBe(true);
    expect(closed).toHaveBeenCalledTimes(1);
  });
  it('holds a live unconfirmed stop and returns the occupied token and duration', async () => {
    const {a,b,w,token} = await active();
    const pending = recover(a); await vi.advanceTimersByTimeAsync(100);
    const result = await pending;
    expect(result.ok).toBe(false); expect(result.error).toBe('capacity_stop_timeout');
    expect(result.capacityRecovery.occupied[0]).toMatchObject({token, sessionId:a.session.sessionId});
    expect(result.capacityRecovery.occupied[0].occupiedMs).toBeGreaterThanOrEqual(100);
    expect(record(a).token).toBe(token); expect(b.worker).toBeNull();
    expect(vi.mocked(w.send).mock.calls.some(c => (c[0] as any).type === 'close')).toBe(true);
  });
  it('timeout retains the exact receipt even when a stop signal was sent', async () => {
    const {a,w,token} = await active();
    const pending = recover(a); Object.assign(w, {killed:true});
    await vi.advanceTimersByTimeAsync(100); const result=await pending;
    expect(result.error).toBe('capacity_stop_timeout'); expect(record(a).token).toBe(token);
  });
  it('confirmed exit releases once and duplicate recovery is a no-op', async () => {
    const {a,b,w,token} = await active(); const pending=recover(a);
    expect(record(a).token).toBe(token); exited(w,0); await vi.advanceTimersByTimeAsync(0);
    const result=await pending; expect(result.capacityRecovery?.released).toBe(true);
    expect(record(a).token).toBeUndefined(); expect(b.worker).not.toBeNull();
    const calls=spawned.mock.calls.length; const again=await recover(a,token);
    expect(again.capacityRecovery?.released).toBe(false); expect(spawned).toHaveBeenCalledTimes(calls);
  });
  it('releases the captured execution after terminal journaling advances its revision during remote close', async () => {
    const {a,b,w,token} = await active();
    a.session.backendType='riff'; a.session.riffParentTaskId='task-capacity-close';
    a.initConfig={...a.initConfig!,backendType:'riff',backendConfig:{baseUrl:'https://riff.invalid',jwt:'fixture'}};
    store.updateSession(a.session);
    const pending=closeSession(a.session.sessionId,{awaitWorkerExit:false});
    const capturedRevision=record(a).revision;
    const closeRequest=vi.mocked(w.send).mock.calls.map(call=>call[0] as any)
      .find(message=>message.type==='close'&&message.requestId);
    expect(closeRequest).toBeDefined();
    expect(a.worker).toBe(w);
    expect(record(a).inFlight).toHaveLength(1);
    terminal(w,a,'first');
    expect(record(a).revision).toBeGreaterThan(capturedRevision!);
    expect(record(a).token).toBe(token);
    w.emit('message',{type:'close_result',requestId:closeRequest.requestId,ok:true,taskId:'task-capacity-close'});
    await vi.advanceTimersByTimeAsync(0);
    exited(w,0); await vi.advanceTimersByTimeAsync(0);
    const result=await pending;
    expect(result.ok).toBe(true);
    expect(record(a).token).toBeUndefined(); expect(b.worker).not.toBeNull();
  });
  it('does not re-stamp a close receipt after its owner epoch changes during remote close', async () => {
    const {a,b,w,token} = await active();
    a.session.backendType='riff'; a.session.riffParentTaskId='task-capacity-close';
    a.initConfig={...a.initConfig!,backendType:'riff',backendConfig:{baseUrl:'https://riff.invalid',jwt:'fixture'}};
    store.updateSession(a.session);
    const pending=closeSession(a.session.sessionId,{awaitWorkerExit:false});
    const closeRequest=vi.mocked(w.send).mock.calls.map(call=>call[0] as any)
      .find(message=>message.type==='close'&&message.requestId);
    terminal(w,a,'first');
    store.mutateExecutionCapacity(APP,state=>{state.records[a.session.sessionId].ownerEpoch='replacement-owner';});
    w.emit('message',{type:'close_result',requestId:closeRequest.requestId,ok:true,taskId:'task-capacity-close'});
    await vi.advanceTimersByTimeAsync(0);
    exited(w,0); await vi.advanceTimersByTimeAsync(0);
    expect((await pending).ok).toBe(true);
    expect(record(a).token).toBe(token); expect(record(a).ownerEpoch).toBe('replacement-owner');
    expect(b.worker).toBeNull();
  });
  it('late exit after timeout cannot release or wake a waiter', async () => {
    const {a,b,w,token}=await active(); const pending=recover(a);
    await vi.advanceTimersByTimeAsync(100); await pending;
    exited(w,0); await vi.advanceTimersByTimeAsync(0);
    expect(record(a).token).toBe(token); expect(b.worker).toBeNull();
  });
  it('successful recovery wakes exactly one waiter, not an ordinary batch', async () => {
    const {a,b,w}=await active(); const c=make(3); forkWorker(c,'third','third');
    const pending=recover(a); configure({defaultPerInitiator:3,totalPerBot:3});
    exited(w,0); await vi.advanceTimersByTimeAsync(0); const result=await pending;
    expect(result.ok).toBe(true); expect(b.worker).not.toBeNull(); expect(c.worker).toBeNull();
    expect(spawned).toHaveBeenCalledTimes(2);
  });
  it('an already-dead closed session with a leaked receipt uses close no-op then exact release', async () => {
    const {a,w}=await active(); const pending=closeSession(a.session.sessionId,{awaitWorkerExit:false});
    await pending; exited(w,0); await vi.advanceTimersByTimeAsync(0);
    store.mutateExecutionCapacity(APP,s=>{const r=s.records[a.session.sessionId];r.token='dead-leaked-token';r.phase='executing';});
    const result=await recover(a,'dead-leaked-token');
    expect(result.capacityRecovery?.released).toBe(true); expect(record(a).token).toBeUndefined();
  });
  it('a stale administrator token never stops or releases a successor', async () => {
    const {a,w,token}=await active(); const result=await recover(a,'stale-token');
    expect(result.capacityRecovery?.released).toBe(false); expect(record(a).token).toBe(token);
    expect(a.worker).toBe(w); expect(vi.mocked(w.send).mock.calls.some(c=>(c[0] as any).type==='close')).toBe(false);
  });
  it('successor commits between a tokenless close read and teardown write stay untouched', async () => {
    vi.setSystemTime(1_800_000_000_000);
    const {b}=await active();
    expect(record(b).workerGeneration).toBeUndefined();
    let injected=false;
    const original=store.readExecutionCapacityRecord;
    const spy=vi.spyOn(store,'readExecutionCapacityRecord').mockImplementation((app,sid)=>{
      const snapshot=original(app,sid);
      if (!injected && sid===b.session.sessionId && snapshot?.phase==='cancelled' && !snapshot.token
        && snapshot.workerGeneration===undefined && snapshot.ownerEpoch===undefined) {
        injected=true;
        store.mutateExecutionCapacity(APP,state=>{
          const successor=state.records[sid]!;
          successor.ownerEpoch='successor-owner';
          successor.phase='waiting_for_capacity';
          successor.reason='successor-preipc';
          successor.backgroundTasks=undefined;
          successor.detachedBackgroundTasks=3;
          successor.pending.push({id:'successor-pending',kind:'input',turnId:'successor-turn',payload:{content:'must-not-cancel'},state:'prepared',admittedAt:Date.now()});
        });
      }
      return snapshot;
    });
    try { await closeSession(b.session.sessionId,{awaitWorkerExit:false}); } finally { spy.mockRestore(); }
    const after=record(b);
    expect(injected).toBe(true);
    expect(after.ownerEpoch).toBe('successor-owner');
    expect(after.phase).toBe('waiting_for_capacity');
    expect(after.reason).toBe('successor-preipc');
    expect(after.backgroundTasks).toBeUndefined();
    expect(after.detachedBackgroundTasks).toBe(3);
    expect(after.pending.map(item=>item.id)).toEqual(['successor-pending']);
    expect(after.history.some(item=>item.id==='successor-pending')).toBe(false);
  });
  it('final delivery releasing the token during remote close still reaches bounded teardown', async () => {
    vi.setSystemTime(1_800_000_000_000);
    const {a,w}=await active();
    a.session.backendType='riff'; a.session.riffParentTaskId='task-capacity-close-race';
    a.initConfig={...a.initConfig!,backendType:'riff',backendConfig:{baseUrl:'https://riff.invalid',jwt:'fixture'}};
    store.updateSession(a.session);
    const pending=closeSession(a.session.sessionId,{awaitWorkerExit:false});
    const closeRequest=vi.mocked(w.send).mock.calls.map(call=>call[0] as any).find(message=>message.type==='close'&&message.requestId);
    if (!closeRequest) throw new Error('close request was not sent to the fixture worker');
    terminal(w,a,'first');
    const ledger=new TurnSendLedger(dataDir);
    try { await ledger.execute({larkAppId:APP,sessionId:a.session.sessionId,turnId:'first'},'final','close race final',async()=> 'om-close-race-final'); }
    finally { ledger.close(); }
    w.emit('message',{type:'explicit_reply_observed',sessionId:a.session.sessionId,turnId:'first',messageId:'om-close-race-final',responseKind:'final',deliveryKind:'current_session_send'});
    await vi.advanceTimersByTimeAsync(0);
    expect(record(a).token).toBeUndefined();
    w.emit('message',{type:'close_result',requestId:closeRequest.requestId,ok:true,taskId:'task-capacity-close-race'});
    await vi.advanceTimersByTimeAsync(0);
    exited(w,0); await vi.advanceTimersByTimeAsync(0); await pending;
    expect(store.getOwnedSession(a.session.sessionId)?.status).toBe('closed');
    expect(record(a).backgroundTasks).toBe(0);
    expect(record(a).detachedBackgroundTasks).toBeUndefined();
    expect(record(a).phase).toBe('cancelled');
    const now=Date.now(),old=now-25*60*60_000,iso=new Date(old).toISOString();
    const row=store.getOwnedSession(a.session.sessionId)!;row.closedAt=iso;row.lastMessageAt=iso;row.createdAt=iso;store.updateSession(row);
    store.mutateExecutionCapacity(APP,state=>{const r=state.records[a.session.sessionId]!;r.lastProgressAt=old;r.lastDeliveredAt=old;r.reservedAt=old;if(r.lastCompletedTurn)r.lastCompletedTurn.completedAt=old;for(const h of r.history){h.admittedAt=old;h.terminalAt=old;}});
    capacity.reconcileExecutionCapacityStaleSlots({botId:APP,policy:resolveExecutionConcurrencyPolicy(),bootId:'adv-close',now:now+365*24*60*60_000,inspect:()=>({hasLiveWorker:false})});
    expect(store.readExecutionCapacityRecord(APP,a.session.sessionId)).toBeUndefined();
    expect(store.getOwnedSession(a.session.sessionId)?.executionCapacity).toBeUndefined();
  });
  it('production close proves zero for an already tokenless delivered turn and later expires it', async () => {
    vi.setSystemTime(1_800_000_000_000);
    const {a,w}=await active();
    terminal(w,a,'first');
    const ledger=new TurnSendLedger(dataDir);
    try { await ledger.execute({larkAppId:APP,sessionId:a.session.sessionId,turnId:'first'},'final','tokenless final',async()=> 'om-tokenless-final'); }
    finally { ledger.close(); }
    w.emit('message',{type:'explicit_reply_observed',sessionId:a.session.sessionId,turnId:'first',messageId:'om-tokenless-final',responseKind:'final',deliveryKind:'current_session_send'});
    await vi.advanceTimersByTimeAsync(0);
    expect(record(a).token).toBeUndefined();
    expect(record(a).backgroundTasks).toBeUndefined();
    const pending=closeSession(a.session.sessionId,{awaitWorkerExit:false});
    await vi.advanceTimersByTimeAsync(0);
    exited(w,0); await vi.advanceTimersByTimeAsync(0); await pending;
    expect(store.getOwnedSession(a.session.sessionId)?.status).toBe('closed');
    expect(record(a).backgroundTasks).toBe(0);
    expect(record(a).detachedBackgroundTasks).toBeUndefined();
    expect(record(a).phase).toBe('cancelled');
    const now=Date.now(),old=now-25*60*60_000,iso=new Date(old).toISOString();
    const row=store.getOwnedSession(a.session.sessionId)!;row.closedAt=iso;row.lastMessageAt=iso;row.createdAt=iso;store.updateSession(row);
    store.mutateExecutionCapacity(APP,state=>{const r=state.records[a.session.sessionId]!;r.lastProgressAt=old;r.lastDeliveredAt=old;r.reservedAt=old;if(r.lastCompletedTurn)r.lastCompletedTurn.completedAt=old;for(const h of r.history){h.admittedAt=old;h.terminalAt=old;}});
    capacity.reconcileExecutionCapacityStaleSlots({botId:APP,policy:resolveExecutionConcurrencyPolicy(),bootId:'adv-close',now:now+365*24*60*60_000,inspect:()=>({hasLiveWorker:false})});
    expect(store.readExecutionCapacityRecord(APP,a.session.sessionId)).toBeUndefined();
    expect(store.getOwnedSession(a.session.sessionId)?.executionCapacity).toBeUndefined();
  });
  it('production close expires a never-started queued session with an undefined generation', async () => {
    vi.setSystemTime(1_800_000_000_000);
    const {b}=await active();
    expect(record(b).phase).toBe('waiting_for_capacity');
    expect(record(b).workerGeneration).toBeUndefined();
    await closeSession(b.session.sessionId,{awaitWorkerExit:false});
    expect(record(b).phase).toBe('cancelled');
    expect(record(b).backgroundTasks).toBe(0);
    capacity.flushExecutionCapacityTerminals(APP);
    expect(record(b).history.every(h=>h.terminalAcknowledged)).toBe(true);
    const now=Date.now(),old=now-25*60*60_000,iso=new Date(old).toISOString();
    const row=store.getOwnedSession(b.session.sessionId)!;row.closedAt=iso;row.lastMessageAt=iso;row.createdAt=iso;store.updateSession(row);
    store.mutateExecutionCapacity(APP,state=>{const r=state.records[b.session.sessionId]!;r.lastProgressAt=old;r.lastDeliveredAt=old;r.reservedAt=old;if(r.lastCompletedTurn)r.lastCompletedTurn.completedAt=old;for(const h of r.history){h.admittedAt=old;h.terminalAt=old;}});
    capacity.reconcileExecutionCapacityStaleSlots({botId:APP,policy:resolveExecutionConcurrencyPolicy(),bootId:'adv-close',now:now+365*24*60*60_000,inspect:()=>({hasLiveWorker:false})});
    expect(store.readExecutionCapacityRecord(APP,b.session.sessionId)).toBeUndefined();
    expect(store.getOwnedSession(b.session.sessionId)?.executionCapacity).toBeUndefined();
  });
  it('tokenless close checks a live capacity workerPid when the Session PID projection is missing', async () => {
    vi.setSystemTime(1_800_000_000_000);
    const {a,w}=await active();
    terminal(w,a,'first');
    const ledger=new TurnSendLedger(dataDir);
    try { await ledger.execute({larkAppId:APP,sessionId:a.session.sessionId,turnId:'first'},'final','pid fallback final',async()=> 'om-pid-fallback-final'); }
    finally { ledger.close(); }
    w.emit('message',{type:'explicit_reply_observed',sessionId:a.session.sessionId,turnId:'first',messageId:'om-pid-fallback-final',responseKind:'final',deliveryKind:'current_session_send'});
    await vi.advanceTimersByTimeAsync(0);
    expect(record(a).token).toBeUndefined();
    store.updateSessionPid(a.session.sessionId,null);
    store.mutateExecutionCapacity(APP,state=>{state.records[a.session.sessionId]!.workerPid=process.pid;});
    sessions.delete(activeSessionKey(a));
    expect((await closeSession(a.session.sessionId,{awaitWorkerExit:false})).ok).toBe(true);
    expect(record(a).backgroundTasks).toBeUndefined();
    expect(record(a).reason).not.toBe('execution_teardown_confirmed');
  });
  it('disabled capacity still reclaims an old closed record after a fresh pool start', async () => {
    vi.setSystemTime(1_800_000_000_000);
    const a=make(55);
    const now=Date.now(),old=now-25*60*60_000,iso=new Date(old).toISOString();
    store.closeSession(a.session.sessionId);
    const row=store.getOwnedSession(a.session.sessionId)!;row.closedAt=iso;row.lastMessageAt=iso;row.createdAt=iso;store.updateSession(row);
    store.mutateExecutionCapacity(APP,state=>{state.records[a.session.sessionId]={
      sessionId:a.session.sessionId,initiator:'disabled-cleanup',phase:'idle',backgroundTasks:0,order:state.nextOrder++,pending:[],inFlight:[],lastProgressAt:old,
      history:[{id:'disabled-old',kind:'input',turnId:'disabled-old',payload:{content:'done'},state:'terminal',admittedAt:old,terminalAt:old}],
    };});
    configure({enabled:false});
    sessions.clear();
    initWorkerPool({larkAppId:APP,sessionReply:async()=> 'om_fixture_reply',getSessionWorkingDir:()=>dataDir,getActiveCount:()=>0,closeSession:()=>{}});
    setActiveSessionsRegistry(sessions);
    resumeExecutionCapacityQueue();
    expect(store.readExecutionCapacityRecord(APP,a.session.sessionId)).toBeUndefined();
    expect(spawned).not.toHaveBeenCalled();
  });
});

// Internal slots reuse real close/retirement/readback without enabling the
// separate user execution-concurrency policy or mocking lifecycle/storage.
describe('internal delegation native-close readback',()=>{
 it.each(['exists','unknown','missing'] as const)('requires independent persistent backing absence (%s)',async backing=>{
  configure({enabled:false});standalone.value=true;
  const a=make(100);forkWorker(a,'internal','internal');const w=a.worker!;ready(w);await vi.advanceTimersByTimeAsync(0);
  const proved=vi.fn(),probe=vi.spyOn(TmuxBackend,'probeSessionForTeardown').mockReturnValue(backing);
  try{
   const pending=closeSession(a.session.sessionId,{awaitWorkerExit:true,onExecutionStopped:proved});
   exited(w,0);await vi.advanceTimersByTimeAsync(0);expect((await pending).ok).toBe(true);
   expect(proved.mock.calls.length>0).toBe(backing==='missing');
   // Retry the REAL already-closed path after restart-like registry removal.
   if(backing!=='missing'){
    expect(store.getOwnedSession(a.session.sessionId)?.status).toBe('closed');
    probe.mockReturnValue('missing');
    await closeSession(a.session.sessionId,{awaitWorkerExit:true,onExecutionStopped:proved});expect(proved).toHaveBeenCalled();
   }
  }finally{probe.mockRestore();}
 });
 it('does not prove a stop merely because an executor-less closed row exists',async()=>{
  configure({enabled:false});const a=make(101);store.closeSession(a.session.sessionId);sessions.delete(activeSessionKey(a));
  const proved=vi.fn();await closeSession(a.session.sessionId,{onExecutionStopped:proved});expect(proved).not.toHaveBeenCalled();
 });
});
