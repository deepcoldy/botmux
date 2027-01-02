import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { settleOfflineReconciledQueuedActivation } from '../src/core/worker-pool.js';
import { SessionController } from '../src/core/session-controller.js';
import type { DaemonSession } from '../src/core/types.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import { config } from '../src/config.js';
import * as store from '../src/services/session-store.js';
import type { Session } from '../src/types.js';
import {
  cancelDeploymentContinuation, claimDeploymentContinuation, deploymentContinuationCandidate,
  deploymentContinuationTemplate, recordDeploymentContinuation,
} from '../src/services/deployment-continuation.js';
import { restartNoteInput, restartInterruptionNote } from '../src/services/restart-interruption.js';
import { loadWorkerFunction, loadWorkerMessageHandler } from './helpers/worker-function-harness.js';

let directory: string, previousDirectory: string, row: Session;
const caller = { senderType: 'user' as const, requestUserOpenId: 'ou_sender', requestLarkAppId: 'app_test' };
const receipt = { type: 'native_input_consumed' as const, ordinaryInteractive: true as const, turnId: 'om_task', proofKind: 'codex_history_match' as const, nativeSessionId: 'native-original' };
const context = { caller, currentTurnId: receipt.turnId, workerGeneration: 1, rpc: false };
const persist = (previous: Session['deploymentContinuation']) => store.updateDeploymentContinuation(row, previous);
const arm = () => recordDeploymentContinuation(row, receipt, context, persist);
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-27T12:00:00Z'));
  directory = mkdtempSync(join(tmpdir(), 'deploy-continuation-'));
  previousDirectory = config.session.dataDir; config.session.dataDir = directory;
  store.init('app_test');
  row = store.createSession('oc_chat', 'om_root', 'task', 'group', 'thread');
  Object.assign(row, { larkAppId: 'app_test', backendType: 'tmux', cliId: 'codex', cliSessionId: receipt.nativeSessionId, workerGeneration: 1, ownerOpenId: 'ou_not_sender' });
  store.updateSession(row);
});
afterEach(() => {
  vi.useRealTimers(); config.session.dataDir = previousDirectory;
  rmSync(directory, { recursive: true, force: true });
});

describe('native-consumed deployment continuation with real SQLite', () => {
  it('records only the current opening receipt before ACK and waits for activation to drain', () => {
    Object.assign(row, { queuedActivationPending: true, queuedActivationToken: 'activation', queuedActivationTurnId: receipt.turnId });
    store.updateSession(row);
    const consume = (token: string) => recordDeploymentContinuation(row, { ...receipt, queuedActivationToken: token }, context, persist);
    expect(arm()).toBe(false);
    expect(consume('other')).toBe(false);
    expect(consume('activation')).toBe(true);
    expect(deploymentContinuationCandidate(row)).toBeUndefined();
    store.init('app_test'); row = store.getOwnedSession(row.sessionId)!;
    expect(deploymentContinuationCandidate(row)).toBeUndefined();
    delete row.queuedActivationPending; delete row.queuedActivationToken; delete row.queuedActivationTurnId;
    store.updateSession(row);
    store.init('app_test'); row = store.getOwnedSession(row.sessionId)!;
    expect(deploymentContinuationCandidate(row)?.turnId).toBe(receipt.turnId);
  });

  it.each([
    { queuedActivationTurnId: 'om_new' }, { queuedActivationDispatchAttempt: 2 },
    { queuedActivationRawInput: '/clear' }, { cancelledActivationTurnIds: [receipt.turnId] },
  ])('rejects activation receipts with a different owner or a stop %j', patch => {
    Object.assign(row, { queuedActivationPending: true, queuedActivationToken: 'activation', queuedActivationTurnId: receipt.turnId }, patch);
    expect(recordDeploymentContinuation(row, { ...receipt, queuedActivationToken: 'activation' }, context, persist)).toBe(false);
  });

  it('a stop before activation ACK fences a delayed history match across reload', () => {
    Object.assign(row, { queuedActivationPending: true, queuedActivationToken: 'activation', queuedActivationTurnId: receipt.turnId });
    store.updateSession(row);
    cancelDeploymentContinuation(row, persist, receipt.turnId, true);
    store.init('app_test'); row = store.getOwnedSession(row.sessionId)!;
    delete row.queuedActivationPending;
    expect(recordDeploymentContinuation(row, { ...receipt, queuedActivationToken: 'activation' }, context, persist)).toBe(false);
  });

  it('survives reload, claims once, and continues with the original caller without replaying the prompt', () => {
    expect(arm()).toBe(true);
    store.init('app_test'); row = store.getOwnedSession(row.sessionId)!;
    const claimed = claimDeploymentContinuation(row, deploymentContinuationCandidate(row)!, persist)!;
    expect(deploymentContinuationCandidate(row)).toBeUndefined();
    const input = deploymentContinuationTemplate(claimed, { appId: 'app_test', nativeSessionId: receipt.nativeSessionId, resumed: true, reattached: false })!;
    const note = restartInterruptionNote({ turnOpen: true, tasks: [] });
    expect(restartNoteInput(input, note)).toMatchObject({ content: note, turnId: 'om_task', trustedCaller: caller });
    expect(JSON.stringify(input)).not.toContain('ou_not_sender');
    store.init('app_test'); row = store.getOwnedSession(row.sessionId)!;
    expect(deploymentContinuationCandidate(row)).toBeUndefined();
    // The predecessor's duplicate receipt cannot make a second claim possible.
    expect(arm()).toBe(false);
    row.workerGeneration = 2;
    store.updateSession(row);
    expect(recordDeploymentContinuation(row, receipt, { ...context, workerGeneration: 2 }, persist)).toBe(true);
    expect(deploymentContinuationCandidate(row)?.state).toBe('running');
  });

  it('stop persists before its side effect and late native receipts cannot revive it', () => {
    arm();
    const stale = structuredClone(row);
    cancelDeploymentContinuation(row, persist, 'om_task');
    expect(arm()).toBe(false);
    stale.title = 'unrelated stale metadata'; store.updateSession(stale);
    store.init('app_test'); row = store.getOwnedSession(row.sessionId)!;
    expect(deploymentContinuationCandidate(row)).toBeUndefined();
    expect(row.deploymentContinuation?.state).toBe('cancelled');
  });

  it('failed cancellation never reaches the interrupt, and failed claims never dispatch', () => {
    arm();
    const effect = vi.fn();
    const diskFailure = () => { throw new Error('disk unavailable'); };
    expect(() => { cancelDeploymentContinuation(row, diskFailure); effect(); }).toThrow('disk unavailable');
    expect(() => { claimDeploymentContinuation(row, deploymentContinuationCandidate(row)!, diskFailure); effect(); }).toThrow('disk unavailable');
    expect(effect).not.toHaveBeenCalled();
    expect(deploymentContinuationCandidate(row)).toBeDefined();
  });

  it('new user input cancels the previous authority before native admission of the successor', () => {
    arm(); cancelDeploymentContinuation(row, persist);
    expect(arm()).toBe(false);
    expect(recordDeploymentContinuation(row, { ...receipt, turnId: 'om_new' }, { ...context, currentTurnId: 'om_new' }, persist)).toBe(true);
    cancelDeploymentContinuation(row, persist, 'om_task'); // delayed old terminal
    expect(deploymentContinuationCandidate(row)?.turnId).toBe('om_new');
  });

  it.each([
    { caller: undefined }, { caller: { ...caller, senderType: 'bot' as const } },
    { caller: { ...caller, requestLarkAppId: 'foreign' } }, { workerGeneration: 2 },
    { currentTurnId: 'om_new' }, { rpc: true },
  ])('rejects unproven admission %j', patch => {
    expect(recordDeploymentContinuation(row, receipt, { ...context, ...patch }, persist)).toBe(false);
  });

  it.each(['pty', 'remote-runner'])('does not take ownership of backend %s', backendType => {
    row.backendType = backendType as Session['backendType']; expect(arm()).toBe(false);
  });

  it('takes ownership of a local Codex TUI turn on hc', () => {
    row.backendType = 'hc'; expect(arm()).toBe(true);
    expect(deploymentContinuationCandidate(row)).toMatchObject({ turnId: receipt.turnId, state: 'running' });
  });

  it('expires old work and never resumes another native conversation or a surviving process', () => {
    arm(); const claimed = claimDeploymentContinuation(row, deploymentContinuationCandidate(row)!, persist)!;
    for (const patch of [{ resumed: false }, { reattached: true }, { nativeSessionId: 'another' }, { appId: 'another' }]) {
      expect(deploymentContinuationTemplate(claimed, { appId: 'app_test', nativeSessionId: receipt.nativeSessionId, resumed: true, reattached: false, ...patch })).toBeUndefined();
    }
    arm(); vi.advanceTimersByTime(25 * 60 * 60_000);
    expect(deploymentContinuationCandidate(row)).toBeUndefined();
  });

  it('a stale authority writer cannot replace a newer stop', () => {
    arm(); const stale = structuredClone(row);
    const before = deploymentContinuationCandidate(stale)!;
    cancelDeploymentContinuation(row, persist);
    expect(() => claimDeploymentContinuation(stale, before,
      previous => store.updateDeploymentContinuation(stale, previous))).toThrow('authority changed');
    expect(stale.deploymentContinuation).toEqual(before);
  });
});

describe('deployment execution ownership', () => {
  function acceptedExecution() {
    const contracts = new SessionContractStore(directory, 'app_test');
    const ds = { larkAppId: 'app_test', chatId: 'oc_chat', cliReadyGeneration: 0, session: row,
      initConfig: { cliId: 'codex', backendType: 'tmux', cliSessionId: row.cliSessionId,
        resume: true, prompt: '' } } as unknown as DaemonSession;
    const controller = new SessionController(ds, contracts);
    const ref = controller.ref;
    const { worker: old } = controller.bindWorker(1);
    const identity = { backend: 'tmux', physicalId: 'previous', proof: 'process_start' as const,
      nativeSessionId: receipt.nativeSessionId };
    const source = controller.bindRuntime('source', old, identity).ref;
    const execution = controller.admitInput(receipt.turnId);
    contracts.bindQueuedExecution(ref, execution, source);
    contracts.apply(ref, { type: 'execution_phase', runtime: source, execution, phase: 'accepted' });
    return { contracts, ds, controller, ref, source, execution, old, identity };
  }

  it.each([true, false])('reconciles a lost ACK only with matching native evidence (same token %s)', sameToken => {
    const s = acceptedExecution();
    Object.assign(row, { queuedActivationPending: true, queuedActivationTurnId: receipt.turnId,
      queuedActivationInput: { content: 'opening' }, queuedActivationToken: 'first' });
    store.updateSession(row);
    expect(recordDeploymentContinuation(row, { ...receipt, queuedActivationToken: 'first' }, context, persist)).toBe(true);
    s.controller.workerLost(s.old);
    s.contracts.close();
    if (!sameToken) {
      row.queuedActivationToken = 'next';
      store.updateSession(row);
    }
    vi.advanceTimersByTime(10_000);
    store.init('app_test'); row = store.getOwnedSession(row.sessionId)!;
    const ds = { session: row, chatId: 'oc_chat', larkAppId: 'app_test', worker: null } as DaemonSession;
    expect(settleOfflineReconciledQueuedActivation(ds, {
      isCodexApp: false, isRemoteBackend: false, backingMode: 'cold_restore',
    })).toBe(sameToken ? 'settled_empty' : 'not_applicable');
    expect(!!deploymentContinuationCandidate(row)).toBe(sameToken);
  });

  function coldResume(disconnected = false) {
    const { contracts, ds, controller, ref, source, execution, old, identity } = acceptedExecution();
    arm();
    if (disconnected) controller.workerLost(old);
    ds.initConfig!.deploymentContinuation = claimDeploymentContinuation(row, deploymentContinuationCandidate(row)!, persist)!;
    row.workerGeneration = 2;
    const { worker } = controller.bindWorker(2);
    const current = () => contracts.execution(ref, execution.executionId)!;
    const report = (nativeSessionId: string | undefined, physicalId = 'next') =>
      controller.bindReportedRuntime({ type: 'runtime_binding', bindingId: 'next',
        identity: { ...identity, physicalId, nativeSessionId }, deploymentContinuationTurnId: receipt.turnId }, worker).ref;
    return { contracts, ds, controller, ref, source, execution, worker, current, report };
  }

  it('continues after explicit worker loss, but a second boot cannot repeat an unacknowledged transfer', () => {
    const s = coldResume(true);
    try {
      expect(s.current().phase).toBe('reconciling');
      const target = s.report(receipt.nativeSessionId);
      expect(s.current()).toMatchObject({ runtime: target, phase: 'accepted' });
      vi.advanceTimersByTime(15_000);
      s.controller.workerLost(s.worker);
      row.workerGeneration = 3;
      const { worker } = s.controller.bindWorker(3);
      s.controller.bindReportedRuntime({ type: 'runtime_binding', bindingId: 'third',
        identity: { backend: 'tmux', physicalId: 'third', proof: 'process_start', nativeSessionId: receipt.nativeSessionId },
        deploymentContinuationTurnId: receipt.turnId }, worker);
      expect(s.current().runtime).toEqual(target);
      expect(deploymentContinuationCandidate(row)).toBeUndefined();
    } finally { s.contracts.close(); }
  });

  it('transfers a lost accepted execution through a launcher-to-leaf continuation chain', () => {
    // Codex launches through a launcher PID that resolves to the real CLI leaf
    // in-process. Codex keeps the attempt bound to the runtime it was submitted
    // under (it does not reattach predecessor executions), so after workerLoss
    // the reconciling marker sits on the leaf survivor while attempt.runtime
    // still names the now-retiring launcher.
    const contracts = new SessionContractStore(directory, 'app_test');
    const ds = { larkAppId: 'app_test', chatId: 'oc_chat', cliReadyGeneration: 0, session: row,
      initConfig: { cliId: 'codex', backendType: 'tmux', cliSessionId: row.cliSessionId,
        resume: true, prompt: '' } } as unknown as DaemonSession;
    const controller = new SessionController(ds, contracts);
    const ref = controller.ref;
    const { worker: old } = controller.bindWorker(1);
    const launcherIdentity = { backend: 'tmux' as const, physicalId: 'launcher',
      proof: 'process_start' as const, nativeSessionId: receipt.nativeSessionId };
    const launcher = controller.bindRuntime('launcher', old, launcherIdentity).ref;
    const execution = controller.admitInput(receipt.turnId);
    contracts.bindQueuedExecution(ref, execution, launcher);
    contracts.apply(ref, { type: 'execution_phase', runtime: launcher, execution, phase: 'accepted' });
    const leaf = controller.bindRuntime('leaf', old,
      { ...launcherIdentity, physicalId: 'leaf' }, undefined, 'launcher').ref;
    try {
      expect(contracts.execution(ref, execution.executionId)?.runtime).toEqual(launcher);
      expect(contracts.runtime(ref, launcher.runtimeId)?.phase).toBe('retiring');
      controller.workerLost(old);
      expect(contracts.execution(ref, execution.executionId)?.phase).toBe('reconciling');
      expect(contracts.runtime(ref, leaf.runtimeId)).toMatchObject({ phase: 'unresolved', reason: 'worker_disconnected' });
      arm();
      ds.initConfig!.deploymentContinuation = claimDeploymentContinuation(row, deploymentContinuationCandidate(row)!, persist)!;
      row.workerGeneration = 2;
      const { worker } = controller.bindWorker(2);
      const target = controller.bindReportedRuntime({ type: 'runtime_binding', bindingId: 'next',
        identity: { backend: 'tmux', physicalId: 'cold', proof: 'process_start', nativeSessionId: receipt.nativeSessionId },
        deploymentContinuationTurnId: receipt.turnId }, worker).ref;
      expect(contracts.execution(ref, execution.executionId)).toMatchObject({ phase: 'accepted', runtime: target });
    } finally {
      contracts.close();
    }
  });

  // 源码结构护栏(K2)：冷恢复续跑提示的重报位于 flushPending 巨型闭包内，没有可导出的行为 seam；
  // 该重报若不在当前 binding 的 ALS 作用域里发布，launcher->leaf 重绑后元数据会盖旧 binding id，
  // 被 daemon admitsRegistration 拒绝，提示超时零写入。只能钉住调用点的作用域包裹这一不变量。
  it('publishes the cold-resume re-report inside the current binding scope', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/worker.ts'), 'utf8').replace(/\s+/g, ' ');
    const gateStart = source.indexOf('Cold-resume note lacked a current execution grant');
    const reportLog = source.indexOf('Cold-resume binding failed');
    expect(gateStart).toBeGreaterThan(-1);
    expect(reportLog).toBeGreaterThan(gateStart);
    const gate = source.slice(gateStart, reportLog);
    expect(gate).toContain('workerSessionEventScope.run(binding, () => publishRuntimeContract(binding))');
  });

  it('moves one accepted execution on proof, rejects stale events and keeps ordinary submissions blocked', () => {
    const s = coldResume();
    try {
      const scope = new WorkerSessionEventScope(s.ref, s.worker);
      const binding = scope.beginRuntime();
      scope.noteAdmission(s.current());
      const target = s.report(undefined);
      scope.assign(binding.bindingId, target);
      binding.identity = { proof: 'process_start', physicalId: 'next', backend: 'tmux', nativeSessionId: receipt.nativeSessionId };
      expect(s.current().runtime).toEqual(s.source);
      expect(scope.canSubmitDeploymentNote(receipt.turnId, receipt.nativeSessionId)).toBe(false);
      vi.advanceTimersByTime(1000);
      s.report(receipt.nativeSessionId);
      expect(s.current()).toMatchObject({ phase: 'accepted', runtime: target, ref: s.execution });
      const revision = s.current().revision;
      s.report(receipt.nativeSessionId);
      expect(s.current().revision).toBe(revision);
      const late = s.contracts.apply(s.ref, { type: 'execution_terminal', execution: s.execution,
        runtime: s.source, status: 'succeeded', evidence: 'late' });
      expect(late.decision).toBe('stale');
      scope.noteAdmission(s.current());
      expect(scope.canSubmit(receipt.turnId)).toBe(false);
      expect(scope.canSubmitDeploymentNote(receipt.turnId, 'other')).toBe(false);
      expect(scope.canSubmitDeploymentNote(receipt.turnId, receipt.nativeSessionId)).toBe(true);
      scope.enterTurn(receipt.turnId);
      scope.recordSubmission(receipt.turnId);
      scope.noteAdmission(s.current());
      expect(scope.canSubmitDeploymentNote(receipt.turnId, receipt.nativeSessionId)).toBe(false);
      expect(scope.canSubmit(receipt.turnId)).toBe(false);
    } finally { s.contracts.close(); }
  });

  it.each(['stop', 'superseded', 'terminal', 'ambiguous', 'expired', 'wrong-native', 'same-process', 'rpc', 'submitting', 'unproven loss', 'final output'])(
    'does not transfer a %s execution', scenario => {
      const s = coldResume();
      try {
        if (scenario === 'stop') cancelDeploymentContinuation(row, persist);
        if (scenario === 'superseded') s.ds.activeInteractiveTurn = { turnId: 'om_new', caller };
        if (scenario === 'terminal') s.contracts.apply(s.ref, { type: 'execution_terminal', execution: s.execution,
          runtime: s.source, status: 'succeeded', evidence: 'native_terminal' });
        if (scenario === 'ambiguous') s.controller.admitInput(receipt.turnId, 2);
        if (scenario === 'expired') vi.advanceTimersByTime(25 * 60 * 60_000);
        if (scenario === 'rpc') s.ds.initConfig!.codexRpcInput = true;
        if (scenario === 'unproven loss') s.contracts.apply(s.ref, { type: 'execution_terminal', execution: s.execution,
          runtime: s.source, status: 'reconciling', evidence: 'observer_loss' });
        if (scenario === 'final output') s.contracts.apply(s.ref, { type: 'execution_output', execution: s.execution,
          output: { availability: 'available', content: 'done', completeness: 'final' } });
        if (scenario === 'submitting') s.contracts.apply(s.ref, { type: 'execution_phase', execution: s.execution,
          runtime: s.source, phase: 'submitting' });
        s.report(scenario === 'wrong-native' ? 'other' : receipt.nativeSessionId, scenario === 'same-process' ? 'previous' : 'next');
        expect(s.current().runtime).toEqual(s.source);
      } finally { s.contracts.close(); }
    },
  );
});

it('real worker stop removes a queued restart note while preserving a newer input', () => {
  const scope: any = { lastWrittenCliInput: { turnId: 'om_old' },
    lastInitConfig: { deploymentContinuation: { turnId: 'om_old' } },
    pendingRestartInterruption: { turnOpen: true, tasks: [] }, restartInterruptionScanBeforeMs: 1,
    pendingMessages: [{ turnId: 'om_old', content: 'continue' }, { turnId: 'om_new', content: 'new request' }],
    inflightInputs: { retireTurn: vi.fn() } };
  loadWorkerFunction<() => void>('discardDeploymentContinuation', scope)();
  expect(scope.pendingMessages).toEqual([{ turnId: 'om_new', content: 'new request' }]);
  expect(scope.pendingRestartInterruption).toBeUndefined();
  expect(scope.lastWrittenCliInput).toBeUndefined();
});

it.each([
  { type: 'raw_input', content: '/clear' },
  { type: 'inject_command', command: '/new' },
  { type: 'tui_text_input', keys: ['Enter'], text: 'manual reply' },
])('$type retires restored work before the first prompt can deliver its note', async message => {
  const newer = { turnId: 'om_new', content: 'new user intent' };
  const scope: any = {
    lastInitConfig: { deploymentContinuation: { turnId: 'om_old' } }, restoredDeploymentTurnId: 'om_old',
    lastWrittenCliInput: { turnId: 'om_old' }, pendingRestartInterruption: { turnOpen: true, tasks: [] },
    pendingMessages: [{ turnId: 'om_old', content: 'old note' }, newer], pendingInjections: [],
    inflightInputs: { retireTurn: vi.fn() }, restartInterruptionScanBeforeMs: 1,
    refreshHookReviewInputHold: vi.fn(), hookReviewAdmissionScreen: () => '', firstWriteLivenessConfirmed: false, cliRestartInProgress: true,
    freshnessInputQueue: { enqueueRaw: vi.fn() }, flushPending: vi.fn(), log: vi.fn(),
    flushPendingInjections: vi.fn(), handleTuiTextInput: vi.fn(async () => true),
    unattendedRawInputRefusal: () => undefined,
  };
  scope.discardDeploymentContinuation = loadWorkerFunction('discardDeploymentContinuation', scope);
  await loadWorkerMessageHandler(message.type, scope)(message);
  expect(scope.lastInitConfig.deploymentContinuation).toBeUndefined();
  expect(scope.lastWrittenCliInput).toBeUndefined();
  expect(scope.pendingRestartInterruption).toBeUndefined();
  expect(scope.pendingMessages).toEqual([newer]);
  expect(scope.inflightInputs.retireTurn).toHaveBeenCalledWith('om_old');
  // An ensuing prompt-ready edge cannot synthesize an old continuation.
  loadWorkerFunction<() => void>('deliverRestartInterruptionNote', scope)();
  expect(scope.pendingMessages).toEqual([newer]);
});

it.each([true, false])('a restart note the CLI never took gives up the turn it was to continue, not a question it rode on (continues: %s)', continues => {
  let note: { notify: (delivered: boolean) => void } | undefined;
  const abandoned: unknown[] = [];
  const scope: any = {
    lastWrittenCliInput: { turnId: 'om_started', content: 'first' },
    pendingMessages: continues ? [] : [{ turnId: 'om_waiting', content: 'second' }],
    pendingRestartInterruption: { turnOpen: true, tasks: [] }, cliSpawnGeneration: 2, reportedInterruptedTaskIds: new Set(),
    mergeInterruptedWork: (_earlier: unknown, work: unknown) => work,
    restartInterruptionNote: () => 'note', restartInterruptionNotice: () => 'notice', cliName: () => 'CLI',
    restartNoteMayPrefix: () => true, prefixRestartNote: (input: any, text: string) => ({ content: `${text} ${input.content}` }),
    restartNoteInput: (input: any, text: string) => ({ ...input, content: text }),
    settleRestartNote: () => {}, log: () => {}, send: () => {},
    awaitRestartNoteWrite: (_turnId: string, notify: (delivered: boolean) => void) => { note = { notify }; },
    reportAbandonedTurns: (turnIds: unknown[]) => abandoned.push(...turnIds),
  };
  loadWorkerFunction<() => void>('deliverRestartInterruptionNote', scope)();
  expect(abandoned).toEqual([]);
  note!.notify(false);
  expect(abandoned).toEqual(continues ? ['om_started'] : []);
});

it('requires positive ordinary input evidence even when another owner receipt is unavailable', () => {
  expect(recordDeploymentContinuation(row, { ...receipt, ordinaryInteractive: undefined }, context, persist)).toBe(false);
  row.durablePrimaryInputCommits = [{ version: 1, turnId: 'om_task', workerGeneration: 1, committedAt: new Date().toISOString(), dispatchAttempt: 1 }];
  expect(arm()).toBe(false);
});

it('fresh fallback retires only the restored synthetic input', () => {
  arm(); const claimed = claimDeploymentContinuation(row, deploymentContinuationCandidate(row)!, persist)!;
  const cfg = { cliId: 'codex', larkAppId: 'app_test', deploymentContinuation: claimed };
  const scope: any = { lastInitConfig: cfg, lastSpawnEffectiveResume: true,
    lastSpawnEffectiveCliSessionId: receipt.nativeSessionId, deploymentContinuationTemplate,
    pendingMessages: [], inflightInputs: { retireTurn: vi.fn() } };
  scope.discardDeploymentContinuation = loadWorkerFunction('discardDeploymentContinuation', scope);
  const spawn = loadWorkerFunction<(config: unknown, reattached: boolean) => void>('prepareDeploymentContinuationForSpawn', scope);
  spawn(cfg, false);
  expect(scope.lastWrittenCliInput.trustedCaller).toMatchObject({ ...caller, source: 'failed_turn_recovery' });
  scope.pendingMessages.push({ turnId: 'om_task', content: 'continue' }, { turnId: 'om_new', content: 'new input' });
  scope.pendingRestartInterruption = { turnOpen: true, tasks: [] };
  scope.lastSpawnEffectiveResume = false; scope.lastSpawnEffectiveCliSessionId = 'fresh-native';
  spawn(cfg, false);
  expect(scope.lastWrittenCliInput).toBeUndefined();
  expect(scope.pendingRestartInterruption).toBeUndefined();
  expect(scope.pendingMessages).toEqual([{ turnId: 'om_new', content: 'new input' }]);
});

it('does not retire ordinary non-deployment input before an interrupt succeeds', () => {
  const item = { turnId: 'om_task', content: 'original' };
  const scope: any = { lastInitConfig: { cliId: 'codex' }, lastWrittenCliInput: item,
    pendingMessages: [item], inflightInputs: { retireTurn: vi.fn() } };
  loadWorkerFunction<() => void>('discardDeploymentContinuation', scope)();
  expect(scope.pendingMessages).toEqual([item]);
  expect(scope.lastWrittenCliInput).toBe(item);
  expect(scope.inflightInputs.retireTurn).not.toHaveBeenCalled();
});

it.each(['ok', 'failed', 'timeout'])('Web terminal waits for durable cancellation: %s', async outcome => {
  const writes = vi.fn(), send = vi.fn();
  const scope: any = { lastInitConfig: { cliId: 'codex', deploymentContinuation: { turnId: 'om_task' } },
    restoredDeploymentTurnId: 'om_task', effectiveBackendType: 'tmux',
    pendingMessages: [{ turnId: 'om_task', content: 'continue' }],
    inflightInputs: { retireTurn: vi.fn() }, deploymentCancellationReceipts: new Map(),
    randomBytes: () => ({ toString: () => 'request-fixture' }), send };
  scope.discardDeploymentContinuation = loadWorkerFunction('discardDeploymentContinuation', scope);
  scope.nativeSessionForkPending = loadWorkerFunction('nativeSessionForkPending', scope);
  const cancel = loadWorkerFunction<() => Promise<boolean>>('cancelDeploymentForTerminalInput', scope);
  const result = cancel().then(ok => { if (ok) writes(); });
  expect(writes).not.toHaveBeenCalled(); expect(scope.pendingMessages).toEqual([]);
  if (outcome === 'timeout') vi.advanceTimersByTime(5001);
  else scope.deploymentCancellationReceipts.get('request-fixture')(outcome === 'ok');
  await result;
  expect(writes).toHaveBeenCalledTimes(outcome === 'ok' ? 1 : 0);
  expect(scope.deploymentCancellationReceipts.size).toBe(0);
});

it('stop before the first native receipt survives restart and rejects that delayed receipt', () => {
  cancelDeploymentContinuation(row, persist, 'om_task', true);
  store.init('app_test'); row = store.getOwnedSession(row.sessionId)!;
  expect(arm()).toBe(false);
  // A new admitted turn has not yet produced its receipt when it too is stopped.
  cancelDeploymentContinuation(row, persist, 'om_next', true);
  expect(recordDeploymentContinuation(row, { ...receipt, turnId: 'om_next' }, { ...context, currentTurnId: 'om_next' }, persist)).toBe(false);
  // A delayed terminal from the previous turn cannot erase the newer stop.
  cancelDeploymentContinuation(row, persist, 'om_task');
  expect(row.deploymentContinuation).toEqual({ state: 'cancelled', turnId: 'om_next' });
});

it.each([['claude-code', 'pty'], ['codex', 'pty'], ['codex-app', 'tmux']] as const)(
  'unrecorded stop for %s/%s has no new persistence dependency', (cliId, backendType) => {
    row.cliId = cliId; row.backendType = backendType;
    const disk = vi.fn(() => { throw new Error('disk full'); });
    expect(() => cancelDeploymentContinuation(row, disk, 'om_task', true)).not.toThrow();
    expect(disk).not.toHaveBeenCalled();
  },
);
