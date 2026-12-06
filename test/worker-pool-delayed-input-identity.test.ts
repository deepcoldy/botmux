import './helpers/require-fenced-data-dir.js';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
let dataDir: string;
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
import * as store from '../src/services/session-store.js';
import * as capacity from '../src/services/execution-capacity.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import { appendAcceptedCodexAppDispatch, cancelCodexAppDispatch, hasUnsettledCodexAppDispatch } from '../src/utils/codex-app-dispatch-ledger.js';
import { loadWorkerPoolClosure, loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';

const APP = 'worker_bootstrap_identity_fixture';
const TURN = 'om_fixture_input'; const ATTEMPT = 1;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const policy = resolveExecutionConcurrencyPolicy({ enabled: true, totalPerBot: 1, defaultPerInitiator: 10 });
let observed: Record<string, unknown> | undefined;

function fakeWorker(pid: number) {
  return Object.assign(new EventEmitter(), { pid, killed: false, connected: true, send: vi.fn((_message: unknown) => true) });
}
function fixture(withCapacity = true) {
  const session = store.createSession('fixture_chat', 'fixture_root', 'bootstrap identity', 'group', 'thread');
  session.larkAppId = APP; session.creatorOpenId = 'fixture_creator'; session.workerGeneration = 7; store.updateSession(session);
  session.creatorBirth = store.freezeLegacySessionCreatorBirth(session.sessionId);
  const old = fakeWorker(10101), newer = fakeWorker(20202);
  const ds = { session, larkAppId: APP, worker: old, workerGeneration: 7, chatId: session.chatId, chatType: 'group', scope: 'thread' } as unknown as DaemonSession;
  const requestId = JSON.stringify([TURN, ATTEMPT]);
  const input: capacity.CapacityRequest = { id: requestId, kind: 'input', turnId: TURN, dispatchAttempt: ATTEMPT,
    payload: { content: 'original fixture input' }, state: 'prepared', admittedAt: Date.now() };
  let receipt: { token: string; ownerEpoch?: string; requestId: string } | undefined;
  if (withCapacity) {
    const grant = capacity.admitExecutionCapacity({ botId: APP, sessionId: session.sessionId, request: input, policy, bootId: 'fixture_boot' });
    if (grant.kind !== 'dispatch') throw new Error('fixture did not reserve capacity');
    receipt = { token: grant.token, ownerEpoch: grant.ownerEpoch, requestId };
    ds.session.executionCapacity = store.getOwnedSession(session.sessionId)!.executionCapacity;
  }
  const births = new Map([[old.pid, 'birth_old'], [newer.pid, 'birth_new']]);
  const states = new WeakMap<object, any>();
  const state = { ready: false, pending: [] as Array<{ dispatch: () => void; onAbort?: () => void }>, timer: setTimeout(() => {}, 60000) };
  states.set(old, state);
  const owners = new WeakMap<object, unknown>(); if (receipt) owners.set(ds, receipt);
  const scope: Record<string, any> = {
    sessionStore: store, executionCapacityOwnerReceipts: owners,
    executionCapacityPublished: new WeakMap(), executionCapacitySessionOwners: new Map(),
    executionCapacityObservations: new Map(), executionCapacityWaiterOptions: new Map(), executionCapacityAdoptWaiters: new Map(),
    transferInputGates: new WeakMap(), workerIpcBootstrapStates: states,
    cancelDeploymentContinuation: () => false, deploymentContinuationAuthority: () => undefined,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, tag: () => 'fixture',
    readWorkerProcessStart: vi.fn((pid?: number) => pid === undefined ? undefined : births.get(pid)),
    markExecutionCapacityDispatch: capacity.markExecutionCapacityDispatch,
    assertExecutionCapacityDispatch: capacity.assertExecutionCapacityDispatch,
    dashboardEventBus: { publish: vi.fn() }, cancelCodexAppDispatch, hasUnsettledCodexAppDispatch,
    callbacks: {}, ds, executionCapacityReceipt: receipt,
    message: { type: 'message', content: input.payload.content, turnId: TURN, dispatchAttempt: ATTEMPT },
    transferGate: undefined, shouldTrackOrdinaryImDelivery: () => false,
    codexAppDispatchId: 'fixture_dispatch_old', effectiveTurnId: TURN, opts: { dispatchAttempt: ATTEMPT },
    // 与最新 master 合并后，抽取的 sendWorkerSessionInput/performSend 会经过助理归属门；
    // 本套件只验证容量身份窗与精确回滚，助理门由其专属测试覆盖，这里桩成放行。
    assistantTransferInputDeliveryAllowed: () => true,
    assistantLiveInputAdmission: () => true,
  };
  for (const name of ['refreshExecutionCapacityOwner', 'publishExecutionCapacity', 'turnCallerOpenIdFor', 'withTurnCaller',
    'bufferTransferInput', 'afterWorkerIpcBootstrap', 'releaseWorkerIpcBootstrap']) scope[name] = loadWorkerPoolFunction(name, scope);
  const realRollback = loadWorkerPoolFunction<(ds: DaemonSession, id: string, turn: string, attempt: number) => boolean>('rollbackAcceptedCodexAppDispatch', scope);
  scope.rollbackAcceptedCodexAppDispatch = vi.fn(realRollback);
  scope.sendWorkerSessionInput = loadWorkerPoolFunction<(ds: DaemonSession, message: any, options?: { onAbort?: () => void }) => boolean>('sendWorkerSessionInput', scope);
  const performSend = loadWorkerPoolClosure<() => boolean>('performSend', scope);
  const row = () => store.readExecutionCapacityState(APP)?.records[session.sessionId];
  const release = () => scope.releaseWorkerIpcBootstrap(old, state);
  const replace = (changeGeneration = true) => {
    ds.worker = newer as unknown as ChildProcess;
    if (changeGeneration) { ds.workerGeneration = 8; ds.session.workerGeneration = 8; }
  };
  return { old, newer, ds, scope, receipt, row, state, release, replace, births, performSend };
}

beforeEach(() => {
  vi.useFakeTimers(); dataDir = mkdtempSync(join(tmpdir(), 'bootstrap-identity-')); store.init(APP); observed = undefined;
});
afterEach(context => {
  const output = process.env.FIX_B_M3_EVIDENCE;
  if (output && observed) {
    mkdirSync(output, { recursive: true });
    writeFileSync(join(output, createHash('sha256').update(context.task.name).digest('hex').slice(0, 16) + '.json'),
      JSON.stringify({ title: context.task.name, ...observed }, null, 2));
  }
  vi.clearAllTimers(); vi.useRealTimers(); rmSync(dataDir, { recursive: true, force: true });
});

function evidence(h: ReturnType<typeof fixture>) {
  observed = { oldInputSends: h.old.send.mock.calls.length, newInputSends: h.newer.send.mock.calls.length,
    oldGeneration: 7, currentGeneration: h.ds.workerGeneration, rollbackCalls: h.scope.rollbackAcceptedCodexAppDispatch.mock.calls.length,
    rowPhase: h.row()?.phase, rowGeneration: h.row()?.workerGeneration, rowPid: h.row()?.workerPid, rowBirth: h.row()?.workerProcStart };
}

describe('FIX-M3 actual delayed dispatch closure with native capacity/store and fake external worker IPC', () => {
  it.each([
    { change: 'worker and generations', apply: (h: ReturnType<typeof fixture>) => h.replace() },
    { change: 'worker pointer only', apply: (h: ReturnType<typeof fixture>) => h.replace(false) },
    { change: 'daemon generation only', apply: (h: ReturnType<typeof fixture>) => { h.ds.workerGeneration = 8; } },
    { change: 'session generation only', apply: (h: ReturnType<typeof fixture>) => { h.ds.session.workerGeneration = 8; } },
    { change: 'old worker killed', apply: (h: ReturnType<typeof fixture>) => { h.old.killed = true; } },
    { change: 'same PID different birth', apply: (h: ReturnType<typeof fixture>) => { h.births.set(h.old.pid, 'reused_birth'); } },
  ])('does not send or rewrite the current receipt after $change in bootstrap wait', ({ apply }) => {
    const h = fixture(); const before = hash(h.row());
    expect(h.scope.sendWorkerSessionInput(h.ds, h.scope.message)).toBe(true);
    expect(h.state.pending).toHaveLength(1); apply(h); h.release(); evidence(h);
    expect.soft(h.old.send).not.toHaveBeenCalled(); expect.soft(h.newer.send).not.toHaveBeenCalled();
    expect.soft(hash(h.row()) === before).toBe(true);
  });

  it('current worker sends once and publishes generation/PID/birth from the same original identity', () => {
    const h = fixture(); expect(h.scope.sendWorkerSessionInput(h.ds, h.scope.message)).toBe(true); h.release(); evidence(h);
    expect(h.old.send).toHaveBeenCalledOnce(); expect(h.newer.send).not.toHaveBeenCalled();
    expect(h.row()).toMatchObject({ workerGeneration: 7, workerPid: h.old.pid, workerProcStart: 'birth_old' });
    expect(h.row()!.inFlight[0]).toMatchObject({ state: 'attempted', generation: 7 });
  });

  it('actual public performSend closure retires only the exact accepted input after late replacement', () => {
    const h = fixture(); h.ds.session.codexAppDispatchLedger = appendAcceptedCodexAppDispatch([], {
      dispatchId: 'fixture_dispatch_old', turnId: TURN, dispatchAttempt: ATTEMPT, content: 'old accepted input' });
    h.ds.session.codexAppDispatchLedger = appendAcceptedCodexAppDispatch(h.ds.session.codexAppDispatchLedger, {
      dispatchId: 'fixture_dispatch_new', turnId: 'om_fixture_successor', dispatchAttempt: 2, content: 'new accepted input' });
    store.updateSession(h.ds.session);
    expect(h.performSend()).toBe(true); const before = hash(h.row());
    expect(h.row()!.inFlight[0].state).toBe('attempted'); h.replace(); h.release(); h.release(); evidence(h);
    expect.soft(h.old.send).not.toHaveBeenCalled(); expect.soft(h.newer.send).not.toHaveBeenCalled();
    expect.soft(h.scope.rollbackAcceptedCodexAppDispatch).toHaveBeenCalledOnce();
    expect.soft(h.ds.session.codexAppDispatchLedger.map(x => x.dispatchId)).toEqual(['fixture_dispatch_new']);
    expect.soft(hash(h.row()) === before).toBe(true);
  });

  it('actual public performSend keeps a current queued input and never rolls it back', () => {
    const h = fixture(); h.ds.session.codexAppDispatchLedger = appendAcceptedCodexAppDispatch([], {
      dispatchId: 'fixture_dispatch_old', turnId: TURN, dispatchAttempt: ATTEMPT, content: 'accepted input' });
    expect(h.performSend()).toBe(true); h.release(); evidence(h);
    expect(h.old.send).toHaveBeenCalledOnce(); expect(h.scope.rollbackAcceptedCodexAppDispatch).not.toHaveBeenCalled();
    expect(h.row()).toMatchObject({ workerGeneration: 7, workerPid: h.old.pid, workerProcStart: 'birth_old' });
  });

  it('late transport rejection uses the exact rollback channel once instead of a swallowed throw', () => {
    const h = fixture(); h.ds.session.codexAppDispatchLedger = appendAcceptedCodexAppDispatch([], {
      dispatchId: 'fixture_dispatch_old', turnId: TURN, dispatchAttempt: ATTEMPT, content: 'accepted input' });
    store.updateSession(h.ds.session); h.old.send.mockImplementation(() => { throw new Error('fixture transport rejected'); });
    expect(h.performSend()).toBe(true); h.release(); h.release(); evidence(h);
    expect(h.scope.rollbackAcceptedCodexAppDispatch).toHaveBeenCalledOnce();
    expect(h.ds.session.codexAppDispatchLedger).toEqual([]);
  });

  it('no-capacity input keeps the original simple path without process-birth reads', () => {
    const h = fixture(false); expect(h.scope.sendWorkerSessionInput(h.ds, h.scope.message)).toBe(true); h.release(); evidence(h);
    expect(h.old.send).toHaveBeenCalledOnce(); expect(h.scope.readWorkerProcessStart).not.toHaveBeenCalled();
  });
});
