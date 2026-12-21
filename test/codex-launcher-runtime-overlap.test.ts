import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { SessionController } from '../src/core/session-controller.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { RestoredObserverGrantWait } from '../src/services/restored-observer-grant-wait.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import { sameRuntime, sameWorker } from '../src/services/session-contract.js';
import { admitSessionCommand } from '../src/services/session-command-gateway.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
import { loadWorkerPoolClosure, loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';
import { loadWorkerFunction, loadWorkerMessageHandler } from './helpers/worker-function-harness.js';
import { resolveNodeExecutable } from './helpers/ts-runner.js';
import { killProcessTree } from './helpers/process-tree.js';
import { codexTestLeaf, waitForCodexLauncherProcessReady, spawnSleepWorkerAfter } from './helpers/codex-launcher-process-ready.js';

const supported = process.platform === 'linux' || process.platform === 'darwin';
if (supported && !codexTestLeaf.path) console.warn(`[codex-launcher-overlap] SKIP: ${codexTestLeaf.reason}`);
// CI must keep a foreign-name-capable sleep (see test/helpers/standalone-sleep.ts): fail loudly instead of skipping.
if (process.env.CI && supported && !codexTestLeaf.path) {
  throw new Error(`codex-launcher-overlap real-process cases must not be skipped in CI: ${codexTestLeaf.reason}`);
}

const children: ChildProcess[] = [];
const roots: string[] = [];
const stores: SessionContractStore[] = [];
afterEach(async () => {
  vi.useRealTimers(); vi.restoreAllMocks();
  for (const child of children.splice(0)) await killProcessTree(child);
  for (const store of stores.splice(0)) try { store.close(); } catch {}
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function fixture(restored = true) {
  const root = mkdtempSync('/tmp/bmx-review-recovery-'); roots.push(root);
  const sid = randomUUID(); const sessions = join(root, 'sessions'); mkdirSync(sessions);
  const rollout = join(sessions, `rollout-2026-11-30T00-00-00-${sid}.jsonl`);
  writeFileSync(rollout, JSON.stringify({ type: 'session_meta', payload: { id: sid, source: 'cli', thread_source: 'user' } }) + '\n');
  const native = join(root, 'codex'); copyFileSync(codexTestLeaf.path!, native);
  const pidFile = join(root, 'leaf.json');
  const script = join(root, 'launcher.cjs'); const executable = join(root, 'custom-codex');
  symlinkSync(script, executable);
  writeFileSync(script, `const fs = require('node:fs'); const {spawn} = require('node:child_process');
const fd = fs.openSync(${JSON.stringify(rollout)}, 'r');
const child = spawn(${JSON.stringify(native)}, ${JSON.stringify(codexTestLeaf.args)}, {stdio:['ignore','ignore','ignore',fd]});
fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({pid:child.pid}));
child.on('exit', () => process.exit());`);
  const launcher = spawn(resolveNodeExecutable()!, [script], { stdio: 'ignore' }); children.push(launcher);
  let leafPid: number | undefined;
  for (let i = 0; i < 200 && !leafPid; i++) {
    try { leafPid = JSON.parse(readFileSync(pidFile, 'utf8')).pid; } catch {}
    if (!leafPid) await new Promise(resolve => setTimeout(resolve, 10));
  }
  expect(leafPid).toBeDefined();
  await waitForCodexLauncherProcessReady(launcher.pid!, leafPid!, sid);
  const workerProcess = await spawnSleepWorkerAfter(leafPid!, children);
  const runtime = { id: 'custom-codex', displayName: 'custom-codex', source: 'configured' as const, executable, update: { provider: 'none' as const } };
  const oldIdentity = { backend: 'tmux', physicalId: `${launcher.pid}:${readProcessStartIdentity(launcher.pid!)}`, proof: 'process_start' as const, nativeSessionId: sid };
  const leafIdentity = { ...oldIdentity, physicalId: `${leafPid}:${readProcessStartIdentity(leafPid!)}` };
  const ref = { appId: 'cli_review', sessionId: 'recovery' };
  const store = new SessionContractStore(root, ref.appId); stores.push(store);
  const ds: any = { session: { sessionId: ref.sessionId, status: 'active' }, larkAppId: ref.appId, chatId: 'oc_test',
    initConfig: { cliId: 'codex', cliRuntime: runtime }, worker: workerProcess };
  const controller = new SessionController(ds, store);
  const oldWorker = controller.bindWorker(1).worker;
  const source = controller.reserveBinding('old', oldWorker);
  controller.bindRuntime('old', oldWorker, oldIdentity);
  const execution = controller.admitInput('om_existing');
  store.bindQueuedExecution(ref, execution, source);
  store.apply(ref, { type: 'execution_phase', execution, runtime: source, phase: 'accepted' });
  if (restored) controller.workerLost(oldWorker);
  const worker = restored ? controller.bindWorker(2).worker : oldWorker;
  controller.reserveBinding('new', worker);
  const current = controller.bindRuntime('new', worker, leafIdentity, undefined, restored ? undefined : 'old');
  return { root, ref, store, ds, controller, oldWorker, source, worker, current, execution, leafIdentity };
}

it.skipIf(!supported || !codexTestLeaf.path).each(['cancel', 'suspend'] as const)('does not bridge authority during %s, and safely retries after rejection', async kind => {

  const s = await fixture(); vi.useFakeTimers();
  const operation = s.controller.beginControl(kind, undefined, kind === 'cancel' ? s.execution : undefined).operation;
  s.controller.controlStarted(operation.operationId);
  setTimeout(() => s.controller.recoverConfiguredCodexLauncher(s.worker), 200);
  await vi.advanceTimersByTimeAsync(200);
  expect(s.store.continuedRuntimes(s.ref, s.source, s.oldWorker)).toEqual([]);
  expect(s.store.authorizeExecutionObserver(s.ref, s.worker, s.execution)).toBe(false);
  s.controller.controlResult(operation.operationId, 'rejected');
  setTimeout(() => s.controller.recoverConfiguredCodexLauncher(s.worker), 200);
  await vi.advanceTimersByTimeAsync(200);
  expect(s.store.runtimeContinues(s.ref, s.source, s.current.ref, s.oldWorker)).toBe(true);
  expect(s.store.authorizeExecutionObserver(s.ref, s.worker, s.execution)).toBe(true);
  expect(s.store.execution(s.ref, s.execution.executionId)?.runtime).toEqual(s.source);
});

it.skipIf(!supported || !codexTestLeaf.path)('rejects changed runtime configuration rather than grafting the old turn onto it', async () => {

  const s = await fixture(); vi.useFakeTimers();
  const changed = join(s.root, 'changed'); mkdirSync(changed);
  const executable = join(changed, 'custom-codex'); writeFileSync(executable, 'not the original launcher');
  s.ds.initConfig.cliRuntime = { ...s.ds.initConfig.cliRuntime, executable };
  setTimeout(() => s.controller.recoverConfiguredCodexLauncher(s.worker), 200);
  await vi.advanceTimersByTimeAsync(200);
  expect(s.store.continuedRuntimes(s.ref, s.source, s.oldWorker)).toEqual([]);
  expect(s.store.authorizeExecutionObserver(s.ref, s.worker, s.execution)).toBe(false);
});

it.skipIf(!supported || !codexTestLeaf.path)('rolls back a recovery link and its checkpoint on a half-write, then recovers after reopening', async () => {

  const s = await fixture(); vi.useFakeTimers();
  const revision = s.store.read(s.ref)!.revision;
  const save = s.store.continueRuntime.bind(s.store);
  vi.spyOn(s.store, 'continueRuntime').mockImplementationOnce((...args) => { save(...args); throw Error('after_link_write'); });
  setTimeout(() => expect(() => s.controller.recoverConfiguredCodexLauncher(s.worker)).toThrow('after_link_write'), 200);
  await vi.advanceTimersByTimeAsync(200);
  expect(s.store.read(s.ref)!.revision).toBe(revision);
  expect(s.store.continuedRuntimes(s.ref, s.source, s.oldWorker)).toEqual([]);
  const ds = { ...s.ds, session: structuredClone(s.ds.session) };
  s.store.close();
  const store = new SessionContractStore(s.root, s.ref.appId); stores.push(store);
  const controller = new SessionController(ds, store);
  setTimeout(() => controller.recoverConfiguredCodexLauncher(s.worker), 200);
  await vi.advanceTimersByTimeAsync(200);
  expect(store.read(s.ref)!.revision).toBe(revision + 1);
  expect(store.authorizeExecutionObserver(s.ref, s.worker, s.execution)).toBe(true);
  expect(store.execution(s.ref, s.execution.executionId)).toMatchObject({ phase: 'reconciling', runtime: s.source });
  const scope = new WorkerSessionEventScope(s.ref, s.worker);
  scope.noteAdmission({ ref: s.execution, runtime: s.source, phase: 'reconciling' });
  expect(scope.canSubmit(s.execution.turnId)).toBe(false);
});

it.skipIf(!supported || !codexTestLeaf.path)('retries a failed host checkpoint without releasing an early observer decision or replaying input', async () => {

  const s = await fixture(); vi.useFakeTimers();
  const send = vi.fn(); s.ds.worker.send = send;
  const flush = vi.spyOn(s.controller, 'flushPrimary').mockRejectedValueOnce(Error('primary_store_write_failed'));
  const env: any = { sessionController: s.controller, contractWorker: s.worker, ds: s.ds, worker: s.ds.worker, sameWorker,
    logger: { warn: vi.fn(), debug: vi.fn() }, t: 'test', handleLegacyWorkerMessage: vi.fn() };
  const host = loadWorkerPoolClosure<(msg: any) => Promise<void>>('handleWorkerMessage', env);
  const registration = (sequence: number) => ({ type: 'runtime_binding', bindingId: 'new', identity: s.leafIdentity,
    sessionContract: { version: 2, session: s.ref, producer: s.worker, sequence,
      eventId: `${s.worker.workerId}:${sequence}`, bindingId: 'new', scope: { runtime: s.current.ref } } });
  setTimeout(() => void host(registration(1)), 200);
  await vi.advanceTimersByTimeAsync(200);
  expect(send).not.toHaveBeenCalled();
  flush.mockRestore();
  setTimeout(() => void host(registration(2)), 200);
  await vi.advanceTimersByTimeAsync(200);
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'runtime_contract_assigned',
    executions: [], observedExecutions: [{ runtime: s.source, execution: s.execution }] }));
  expect(s.store.execution(s.ref, s.execution.executionId)).toMatchObject({ phase: 'reconciling', runtime: s.source });
});

it.skipIf(!supported || !codexTestLeaf.path)('retains the recovery grant across a second worker replacement without reusing the original producer', async () => {

  const s = await fixture(); vi.useFakeTimers();
  s.controller.recoverConfiguredCodexLauncher(s.worker);
  s.store.authorizeExecutionObserver(s.ref, s.worker, s.execution);
  setTimeout(() => s.controller.workerLost(s.worker), 200);
  await vi.advanceTimersByTimeAsync(200);
  const next = s.controller.bindWorker(3).worker;
  s.controller.reserveBinding('third', next);
  const current = s.controller.bindRuntime('third', next, s.leafIdentity);
  s.controller.recoverConfiguredCodexLauncher(next);
  expect(s.store.authorizeExecutionObserver(s.ref, next, s.execution)).toBe(true);
  expect(s.store.authorizedProducer(s.ref, s.source, next)).toBe(false);
  const context = { version: 2 as const, session: s.ref, producer: next, sequence: 1,
    eventId: `${next.workerId}:1`, bindingId: 'third', scope: { runtime: current.ref, execution: s.execution } };
  expect(s.controller.ingest({ type: 'managed_turn_origin', turnId: s.execution.turnId, sessionContract: context }, next).kind).toBe('current');
});

it.each(['retired', 'superseded'] as const)('a delayed grant cannot republish a %s turn capability', async mode => {
  const session = { appId: 'cli_test', sessionId: 'session' };
  const worker = { workerId: 'worker', generation: 2 };
  const scope = new WorkerSessionEventScope(session, worker); const binding = scope.beginRuntime();
  const runtime = { runtimeId: 'runtime', epoch: 2 };
  const execution = { executionId: 'execution', turnId: 'om_old' };
  scope.rememberExecution(execution, binding);
  const publish = vi.fn();
  const env: any = { workerSessionEventScope: scope, currentBotmuxTurnId: execution.turnId,
    currentBotmuxDispatchAttempt: undefined, retiredTurnIds: new Set(mode === 'retired' ? [execution.turnId] : []),
    sandboxRelayCapability: { turnId: execution.turnId }, activeTurnAuthority: { identity: () => ({ turnId: execution.turnId }) },
    publishedOriginContractScope: { bindingId: binding.bindingId, executionId: execution.executionId, contractGranted: false },
    publishSandboxRelayCapability: publish, restoredObserverGrantWait: { decide: () => false } };
  const handle = loadWorkerMessageHandler('runtime_contract_assigned', env);
  const grant = { type: 'runtime_contract_assigned', bindingId: binding.bindingId, runtime, mayExecute: true,
    executions: [execution], admissionStates: [{ ref: execution, runtime, phase: 'accepted' }] };
  if (mode === 'superseded') env.currentBotmuxTurnId = 'om_successor';
  vi.useFakeTimers();
  setTimeout(() => void handle(grant), 200); await vi.advanceTimersByTimeAsync(200);
  expect(publish).not.toHaveBeenCalled();
});

it.skipIf(!supported || !codexTestLeaf.path).each(['restored', 'in-process'] as const)('interrupts the exact $0 turn through current-runtime IPC and accepts its current-scope receipt', async mode => {

  const s = await fixture(mode === 'restored'); vi.useFakeTimers();
  if (mode === 'restored') {
    s.controller.recoverConfiguredCodexLauncher(s.worker);
    expect(s.store.authorizeExecutionObserver(s.ref, s.worker, s.execution)).toBe(true);
  }
  const scope = new WorkerSessionEventScope(s.ref, s.worker);
  if (mode === 'in-process') scope.assign(scope.beginRuntime(undefined, 'physical').bindingId, s.source);
  const binding = scope.beginRuntime(undefined, 'physical');
  scope.assign(binding.bindingId, s.current.ref);
  scope.noteAdmission({ ref: s.execution, runtime: s.source, phase: mode === 'restored' ? 'reconciling' : 'accepted' });
  scope.rememberObservedExecution(binding.bindingId, s.source, s.execution);
  const emitter: any = new EventEmitter(); emitter.pid = s.ds.worker.pid; emitter.killed = false;
  s.ds.worker = emitter;
  const key = vi.fn(() => true);
  const receipt = vi.fn();
  const workerEnv: any = {
    workerSessionEventScope: scope, currentBotmuxTurnId: s.execution.turnId,
    currentBotmuxDispatchAttempt: undefined, hasCurrentSessionRuntime: () => scope.isCurrentContext(),
    nativeSessionForkPending: () => false, lastInitConfig: { cliId: 'codex' }, isCodexAppCliId: () => false,
    effectiveBackendType: 'tmux', backend: {}, cliLifetimeNonce: 'test-lifetime',
    cliAdapter: { id: 'codex' }, runAfterAmbiguousSubmissionWrites: (_be: any, fn: any) => fn(),
    sendCriticalControlKey: (_name: string, fn: any) => fn(), sendTermActionOnce: key,
    inflightInputs: { retireTurn: vi.fn() }, pendingMessages: [],
    retireDoubaoBridgeTurnOnInterrupt: vi.fn(), scheduleOneShotAfterAction: vi.fn(), log: vi.fn(),
  };
  const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', workerEnv);
  workerEnv.send = (message: any) => { const payload = metadata(message); receipt(payload); emitter.emit('message', payload); };
  workerEnv.handleExactTurnInterrupt = loadWorkerFunction('handleExactTurnInterrupt', workerEnv);
  const handle = loadWorkerMessageHandler('interrupt_turn', workerEnv);
  let ipcHandled: Promise<void> = Promise.resolve();
  emitter.send = vi.fn((message: any) => {
    expect(admitSessionCommand(message.type, message.sessionCommand, binding.runtime).allowed).toBe(true);
    ipcHandled = scope.run(binding, () => handle(message), message.sessionCommand.execution, message.sessionCommand.operationId);
    return true;
  });
  const interrupt = loadWorkerPoolFunction<(ds: any, turn: string) => Promise<any>>('interruptExactWorkerTurn', {
    controllerForSession: () => s.controller, sameRuntime,
    cancelDeploymentContinuation: vi.fn(), sessionStore: { updateDeploymentContinuation: vi.fn() },
    afterWorkerIpcBootstrap: (_worker: any, fn: any) => { fn(); return true; },
  });
  const pending = interrupt(s.ds, s.execution.turnId);
  // The IPC case is async: observe its rejection in this test instead of
  // discarding the scoped promise and racing the receipt assertions.
  await ipcHandled;
  await vi.advanceTimersByTimeAsync(1);
  expect(emitter.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'interrupt_turn',
    sessionCommand: expect.objectContaining({ runtime: s.current.ref, execution: s.execution }) }));
  expect(receipt).toHaveBeenCalledWith(expect.objectContaining({ sessionContract:
    expect.objectContaining({ scope: expect.objectContaining({ runtime: s.current.ref, execution: s.execution }) }) }));
  expect(key).toHaveBeenCalledOnce();
  expect(s.controller.operation(receipt.mock.calls[0][0].sessionContract.scope.operationId)?.phase).toBe('confirmed');
  await expect(pending).resolves.toMatchObject({ ok: true, confirmation: 'interrupt_delivered' });
  expect(scope.canSubmit(s.execution.turnId)).toBe(false);
  expect(s.store.execution(s.ref, s.execution.executionId)).toMatchObject({ phase: mode === 'restored' ? 'reconciling' : 'accepted', runtime: s.source });
});

it.skipIf(!supported || !codexTestLeaf.path)('rejects an old-runtime or different-execution interrupt receipt without confirming cancellation', async () => {

  const s = await fixture(); vi.useFakeTimers();
  s.controller.recoverConfiguredCodexLauncher(s.worker);
  s.store.authorizeExecutionObserver(s.ref, s.worker, s.execution);
  const other = s.controller.admitInput('om_other');
  const sameTurnOtherAttempt = s.controller.admitInput(s.execution.turnId, 1);
  s.store.bindQueuedExecution(s.ref, sameTurnOtherAttempt, s.current.ref);
  const operation = s.controller.beginControl('cancel', undefined, s.execution).operation;
  s.controller.controlStarted(operation.operationId);
  const context = (sequence: number, runtime = s.current.ref, execution = s.execution, bindingId = 'new') => ({
    version: 2 as const, session: s.ref, producer: s.worker, sequence, eventId: `${s.worker.workerId}:${sequence}`,
    bindingId, scope: { runtime, execution, operationId: operation.operationId },
  });
  const ingest = (sessionContract: any) => s.controller.ingest({ type: 'turn_interrupt_result',
    turnId: s.execution.turnId, delivered: true, sessionContract }, s.worker);
  expect(admitSessionCommand('interrupt_turn', { version: 2, runtime: s.source, execution: s.execution, operationId: operation.operationId }, s.current.ref))
    .toEqual({ allowed: false, reason: 'stale_runtime_target' });
  expect(ingest(context(1, s.source, s.execution, 'old')).kind).toBe('reject');
  expect(ingest(context(2, s.current.ref, other)).kind).toBe('reject');
  expect(ingest(context(3, s.current.ref, sameTurnOtherAttempt)).kind).toBe('reject');
  expect(s.controller.operation(operation.operationId)?.phase).toBe('applying');
  expect(s.store.read(s.ref)?.activeOperationId).toBe(operation.operationId);
});

it.skipIf(!supported || !codexTestLeaf.path)('periodic transcript drains hold successors during a delayed recovery grant and emit each turn once', async () => {

  const s = await fixture(); vi.useFakeTimers();
  const next = s.controller.admitInput('om_successor'); s.store.bindQueuedExecution(s.ref, next, s.current.ref);
  const scope = new WorkerSessionEventScope(s.ref, s.worker); const binding = scope.beginRuntime();
  scope.assign(binding.bindingId, s.current.ref);
  scope.noteAdmission({ ref: s.execution, runtime: s.source, phase: 'reconciling' });
  scope.noteAdmission({ ref: next, runtime: s.current.ref, phase: 'accepted' });
  scope.rememberExecution(s.execution, binding); scope.rememberExecution(next, binding);
  const queue = new CodexBridgeQueue(() => Date.now());
  queue.restoreDrained([s.execution.turnId, next.turnId].map((turnId, index) => ({
    turnId, markTimeMs: index + 1, started: true, finalText: `${turnId} final`, terminalStatus: 'completed' as const,
  })));
  const send = vi.fn(); const terminal = vi.fn();
  const emitEnv: any = {
    codexBridgeQueue: queue, workerSessionEventScope: scope, recoverTraexQuotaTurn: () => false,
    restoredObserverGrantWait: new RestoredObserverGrantWait(3_000), effectiveBackendType: 'tmux',
    universalOutputHandoff: undefined, checkpointCodexAdoptRecovery: vi.fn(), checkpointStructuredBridgeRecovery: vi.fn(),
    armPostTerminalInputFence: vi.fn(), lastInitConfig: { cliId: 'codex', adoptMode: true }, sessionId: s.ref.sessionId,
    isExistingAppServerSharedBridge: () => false, structuredBridgeIs: () => false, zeroPromptTerminalSync: () => false,
    bridgeGateInputForTurn: () => ({}), structuredFallbackKind: () => 'final', bridgeTurnOutcome: () => 'answered',
    traexModelAccessSwitchNotice: undefined, notifyExplicitRepliesObserved: vi.fn(), attributableExplicitReplyMarkersForTurnWindow: () => [],
    shouldSuppressStructuredFallback: () => false, replyDeliveryMode: () => 'unified', deliveredFinalFailureNoticeSuppressed: () => false,
    usageLimitTracker: { noteTurnCompleted: vi.fn() }, bridgePostText: (text: string) => text, send,
    releaseInputDeliveryQuarantineForStructuredTerminal: vi.fn(), retireRpcLifecycleFromStructuredTerminal: vi.fn(),
    emitTurnTerminal: terminal, retireStructuredTurnAttribution: vi.fn(), log: vi.fn(),
  };
  const emit = loadWorkerFunction<() => void>('emitReadyCodexTurns', emitEnv);
  emitEnv.codexBridgeDrainAndMaybeEmit = () => scope.run(binding, emit);
  const ticks = setInterval(() => scope.run(binding, emit), 200);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(send).not.toHaveBeenCalled(); expect(terminal).not.toHaveBeenCalled();
  expect(queue.size()).toBe(2);
  setTimeout(() => {
    s.controller.recoverConfiguredCodexLauncher(s.worker);
    expect(s.store.authorizeExecutionObserver(s.ref, s.worker, s.execution)).toBe(true);
    scope.rememberObservedExecution(binding.bindingId, s.source, s.execution);
    scope.currentBinding() && emitEnv.restoredObserverGrantWait.decide(binding.bindingId);
  }, 100);
  await vi.advanceTimersByTimeAsync(2_000); clearInterval(ticks);
  expect(send.mock.calls.map(([message]) => message.turnId)).toEqual([s.execution.turnId, next.turnId]);
  expect(terminal.mock.calls.map(([turnId]) => turnId)).toEqual([s.execution.turnId, next.turnId]);
  expect(queue.size()).toBe(0);
  expect(scope.canSubmit(s.execution.turnId)).toBe(false);
});
