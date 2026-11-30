import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { SessionController } from '../src/core/session-controller.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import { sameWorker } from '../src/services/session-contract.js';
import { registerSessionContractPrimary } from '../src/core/session-contract-primary.js';
import { loadWorkerPoolClosure } from './helpers/worker-pool-function-harness.js';

const roots: string[] = [];
const stores: SessionContractStore[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function primaryFixture(initiallyBound = true) {
  const root = mkdtempSync('/tmp/bmx-real-primary-gateway-'); roots.push(root);
  const ref = { appId: `cli_review_${roots.length}`, sessionId: 'primary-gateway' };
  const store = new SessionContractStore(root, ref.appId); stores.push(store);
  const worker: any = { pid: 3333, send: vi.fn() };
  const ds: any = { session: { sessionId: ref.sessionId, rootMessageId: 'om_root', status: 'active' },
    larkAppId: ref.appId, chatId: 'oc_test', workerGeneration: 1, initConfig: { cliId: 'codex' }, worker };
  const controller = new SessionController(ds, store);
  const channel = controller.bindWorker(1).worker;
  const source = controller.reserveBinding('source', channel);
  const native = { backend: 'tmux', physicalId: '2222:22', nativeSessionId: 'sid', proof: 'process_start' as const };
  if (initiallyBound) controller.bindRuntime('source', channel, native);
  const applied: number[] = [];
  const env: any = { sessionController: controller, contractWorker: channel, ds, worker, sameWorker,
    workerGeneration: 1, botCfg: {}, sessionCliId: () => 'codex', cb: {},
    logger: { warn: vi.fn(), debug: vi.fn() }, t: 'review' };
  const legacy = loadWorkerPoolClosure<(msg: any) => Promise<void>>('handleLegacyWorkerMessage', env);
  env.handleLegacyWorkerMessage = async (msg: any) => {
    const before = ds.localProcessAttestation;
    await legacy(msg);
    if (msg.type === 'local_process_attestation' && before !== ds.localProcessAttestation) {
      applied.push(ds.localProcessAttestation.cliPid);
    }
  };
  const host = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleWorkerMessage', env);
  const context = (sequence: number) => ({ version: 2, session: ref, producer: channel, sequence,
    eventId: `${channel.workerId}:${sequence}`, bindingId: 'source', scope: { runtime: source } });
  const message = (sequence: number, cliPid: number) => ({ type: 'local_process_attestation',
    backendType: 'tmux', credentialIsolated: false, cliPid, cliProcStart: `${cliPid / 100}`,
    cliSpawnGeneration: 1, sessionContract: context(sequence) });
  let row: any = { value: { type: 'botmux.session.primary', session: structuredClone(ds.session) } };
  let release!: () => void;
  const writes: number[] = [];
  const writeExactFromCurrent = vi.fn(async (_key: string, recipe: (current: any) => any) => {
    if (!writes.length) await new Promise<void>(resolve => { release = resolve; });
    row = { value: recipe(row) };
    writes.push(row.value.session.sessionRuntimeContract.session.revision);
    return { kind: 'written' };
  });
  registerSessionContractPrimary(ref.appId, { writeExactFromCurrent } as any, vi.fn());
  return { root, ref, store, worker, ds, controller, channel, source, native, applied, host, legacy, context, message,
    writes, writeExactFromCurrent, release: () => release() };
}
it('rejects an attestation whose runtime was replaced while its actual primary checkpoint waited', async () => {
  const s = primaryFixture(); vi.useFakeTimers();
  const pending = s.host(s.message(1, 2222));
  await vi.advanceTimersByTimeAsync(0);
  expect(s.applied).toEqual([]);
  const next = s.controller.reserveBinding('native', s.channel);
  s.controller.bindRuntime('native', s.channel, { ...s.native, physicalId: '4444:44' });
  setTimeout(s.release, 200); await vi.advanceTimersByTimeAsync(200); await pending;
  expect(s.applied).toEqual([]);
  expect(s.ds.localProcessAttestation).toBeUndefined();
  expect(s.controller.currentRuntime()).toEqual(next);
});

it('preserves normal order for two already-bound attestations through the real primary checkpoint queue', async () => {
  const s = primaryFixture(); vi.useFakeTimers();
  const earlier = s.host(s.message(1, 1111));
  const later = s.host(s.message(2, 2222));
  await vi.advanceTimersByTimeAsync(0);
  expect(s.writeExactFromCurrent).toHaveBeenCalledTimes(1);
  expect(s.applied).toEqual([]);
  setTimeout(s.release, 200); await vi.advanceTimersByTimeAsync(200);
  await Promise.all([earlier, later]);
  expect(s.applied).toEqual([1111, 2222]);
  expect(s.ds.localProcessAttestation.cliPid).toBe(2222);
});

it('keeps the native root when an earlier deferred launcher attestation replays after binding', async () => {
  const s = primaryFixture(false); vi.useFakeTimers();
  await s.host(s.message(1, 1111));
  expect(s.applied).toEqual([]);
  const registration = s.host({ type: 'runtime_binding', bindingId: 'source', identity: s.native,
    sessionContract: s.context(2) });
  await vi.advanceTimersByTimeAsync(0);
  expect(s.writeExactFromCurrent).toHaveBeenCalledTimes(1);
  const native = s.host(s.message(3, 2222));
  expect(s.applied).toEqual([]);
  setTimeout(s.release, 200); await vi.advanceTimersByTimeAsync(200);
  await Promise.all([registration, native]);
  expect(s.worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'runtime_contract_assigned' }));
  expect(s.applied).toEqual([2222]);
  expect(s.ds.localProcessAttestation).toMatchObject({ cliPid: 2222, ipcSequence: 3, workerGeneration: 1 });
  expect(s.store.deferredEvents(s.ref, 'source')).toEqual([]);
});

it.each(['worker', 'generation'] as const)('does not apply an old %s after its primary checkpoint completes', async kind => {
  const s = primaryFixture(); vi.useFakeTimers();
  const pending = s.host(s.message(100, 1111));
  await vi.advanceTimersByTimeAsync(0);
  if (kind === 'worker') s.ds.worker = { pid: 4444, send: vi.fn() };
  else s.ds.workerGeneration = 2;
  setTimeout(s.release, 200); await vi.advanceTimersByTimeAsync(200); await pending;
  expect(s.applied).toEqual([]);
  expect(s.ds.localProcessAttestation).toBeUndefined();
});

it('accepts a lower IPC sequence from the new worker generation', async () => {
  const s = primaryFixture();
  s.ds.localProcessAttestation = { backendType: 'tmux', credentialIsolated: false,
    cliPid: 1111, cliSpawnGeneration: 1, workerGeneration: 0, ipcSequence: 100 };
  await s.legacy(s.message(1, 2222));
  expect(s.ds.localProcessAttestation).toMatchObject({ cliPid: 2222, workerGeneration: 1, ipcSequence: 1 });
});

it('an unapplied old-spawn message cannot advance the IPC sequence and block a valid observation', async () => {
  const s = primaryFixture();
  await s.legacy({ ...s.message(3, 2222), cliSpawnGeneration: 2 });
  await s.legacy({ ...s.message(100, 1111), cliSpawnGeneration: 1 });
  expect(s.ds.localProcessAttestation).toMatchObject({ cliPid: 2222, ipcSequence: 3 });
  await s.legacy({ ...s.message(4, 3333), cliSpawnGeneration: 2 });
  expect(s.ds.localProcessAttestation).toMatchObject({ cliPid: 3333, ipcSequence: 4 });
});

it('does not overwrite the root when the same scoped IPC observation replays twice', async () => {
  const s = primaryFixture();
  await s.legacy(s.message(3, 2222));
  await s.legacy(s.message(3, 1111));
  expect(s.ds.localProcessAttestation).toMatchObject({ cliPid: 2222, ipcSequence: 3 });
});

it('retains the existing unscoped legacy attestation contract', async () => {
  const s = primaryFixture();
  await s.legacy(s.message(3, 2222));
  const { sessionContract: _, ...legacy } = s.message(1, 3333);
  await s.legacy(legacy);
  expect(s.ds.localProcessAttestation).toMatchObject({ cliPid: 3333, cliSpawnGeneration: 1, workerGeneration: 1 });
});

it.each([
  ['cancel', 'rejected'], ['suspend', 'rejected'], ['cancel', 'native-terminal'],
] as const)('holds a checkpoint-delayed grant during %s and retries after %s', async (kind, outcome) => {
  const s = primaryFixture(); vi.useFakeTimers();
  const execution = s.controller.admitInput('om_waiting');
  s.store.bindQueuedExecution(s.ref, execution, s.source);
  s.store.apply(s.ref, { type: 'execution_phase', execution, runtime: s.source, phase: 'accepted' });
  const successor = outcome === 'native-terminal' ? s.controller.admitInput('om_other') : undefined;
  if (successor) {
    s.store.bindQueuedExecution(s.ref, successor, s.source);
    s.store.apply(s.ref, { type: 'execution_phase', execution: successor, runtime: s.source, phase: 'accepted' });
  }
  s.controller.workerLost(s.channel);
  const channel = s.controller.bindWorker(2).worker;
  s.ds.workerGeneration = 2;
  const current = s.controller.reserveBinding('restored', channel);
  const identity = { ...s.native, physicalId: '4444:44' };
  s.controller.bindRuntime('restored', channel, identity);
  s.store.continueRuntime(s.ref, s.source, current, s.channel, true);
  const env: any = { sessionController: s.controller, contractWorker: channel, ds: s.ds, worker: s.worker, sameWorker,
    workerGeneration: 2, logger: { warn: vi.fn(), debug: vi.fn() }, t: 'test', handleLegacyWorkerMessage: vi.fn() };
  const host = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleWorkerMessage', env);
  env.handleWorkerMessage = host;
  const pending = host({ type: 'runtime_binding', bindingId: 'restored', identity,
    sessionContract: { version: 2, session: s.ref, producer: channel, sequence: 1,
      eventId: `${channel.workerId}:1`, bindingId: 'restored', scope: { runtime: current } } });
  await vi.advanceTimersByTimeAsync(0);
  expect(s.worker.send).not.toHaveBeenCalled();
  const operation = s.controller.beginControl(kind, undefined, kind === 'cancel' ? execution : undefined).operation;
  s.controller.controlStarted(operation.operationId);
  setTimeout(s.release, 200); await vi.advanceTimersByTimeAsync(200); await pending;
  const physical = s.worker.send.mock.calls.at(-1)![0];
  expect(physical).toMatchObject({ type: 'runtime_contract_physical_assigned', runtime: current });
  expect(physical.mayExecute).toBeUndefined();
  expect(physical.observedExecutions).toBeUndefined();
  expect(physical.executions).toBeUndefined();
  expect(physical.observerDecision).toBeUndefined();
  s.worker.send.mockClear();
  if (outcome === 'rejected') s.controller.controlResult(operation.operationId, 'rejected');
  else {
    const admission = s.controller.ingest({ type: 'turn_terminal', turnId: execution.turnId, status: 'completed',
      sessionContract: { version: 2, session: s.ref, producer: channel, sequence: 2,
        eventId: `${channel.workerId}:2`, scope: { runtime: s.source, execution } } }, channel);
    expect(admission.kind).toBe('historical');
    expect(s.controller.operation(operation.operationId)?.phase).toBe('confirmed');
  }
  // refresh() schedules reassignment with a native microtask. Bun's fake timer
  // advance does not drain that queue; yield until the real handler settles.
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
  const granted = s.worker.send.mock.calls.at(-1)![0];
  expect(granted.observedExecutions).toEqual([{ runtime: s.source, execution: successor ?? execution }]);
  expect(granted.observerDecision).toBe(true);
  expect(granted.executions).toEqual([]);
  expect(s.store.execution(s.ref, execution.executionId)).toMatchObject({
    runtime: s.source, phase: successor ? 'succeeded' : 'reconciling',
  });
  expect(s.worker.send.mock.calls.some(([message]: any[]) => message.type === 'message')).toBe(false);
});
