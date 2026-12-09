import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import * as bots from '../src/bot-registry.js';
import * as scheduler from '../src/core/scheduler.js';
import * as sessionStore from '../src/services/session-store.js';
import * as workerPool from '../src/core/worker-pool.js';
import { SessionController, controllerForSession } from '../src/core/session-controller.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import { sameWorker } from '../src/services/session-contract.js';
import { logger } from '../src/utils/logger.js';
import type { DaemonSession } from '../src/core/types.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { loadWorkerPoolClosure } from './helpers/worker-pool-function-harness.js';

const directories: string[] = [];
const handles: Array<{ close(): void }> = [];
const previousDataDir = config.session.dataDir;

afterEach(() => {
  while (handles.length) {
    try { handles.pop()!.close(); } catch { /* ignore */ }
  }
  config.session.dataDir = previousDataDir;
  workerPool.__testOnly_resetOrdinaryImDeliveries();
  vi.restoreAllMocks();
  while (directories.length) {
    rmSync(directories.pop()!, { recursive: true, force: true });
  }
});

function createContractFixture(sessionId = 'sess-continued-receipts', cliId = 'traex') {
  const dir = mkdtempSync(join(tmpdir(), 'bmx-continued-receipts-'));
  directories.push(dir);
  const appId = 'cli_continued_receipts_test';
  const ref = { appId, sessionId };
  const store = new SessionContractStore(dir, appId);
  handles.push(store);
  const ds = {
    larkAppId: appId,
    chatId: 'oc_receipt_test',
    chatType: 'group',
    scope: 'chat',
    session: {
      sessionId,
      larkAppId: appId,
      chatId: 'oc_receipt_test',
      chatType: 'group',
      status: 'active',
      cliId,
      workerGeneration: 1,
    },
    workerGeneration: 1,
    cliReadyGeneration: 0,
    initConfig: { cliId, backendType: 'tmux' },
  } as unknown as DaemonSession;
  const controller = new SessionController(ds, store);
  const worker = controller.bindWorker(1).worker;
  const scope = new WorkerSessionEventScope(ref, worker);
  const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', {
    workerSessionEventScope: scope,
    isStructuredNoticeProtocolMessage: () => false,
  });

  // Initial launcher binding B1 (e.g. systemd-run / relay wrapper PID).
  const launcher = scope.beginRuntime(undefined, 'physical-cli-1');
  const launcherRuntime = controller.reserveBinding(launcher.bindingId, worker);
  controller.bindRuntime(launcher.bindingId, worker, {
    backend: 'tmux',
    physicalId: '100:launcher',
    proof: 'process_start',
  });
  scope.assign(launcher.bindingId, launcherRuntime);

  const continueProcess = (physicalId: string, nativeSessionId?: string) => {
    const previous = scope.currentBinding()!;
    const next = scope.beginRuntime(undefined, previous.physicalId);
    const runtime = controller.reserveBinding(next.bindingId, worker);
    controller.bindRuntime(
      next.bindingId,
      worker,
      {
        backend: 'tmux',
        physicalId,
        ...(nativeSessionId ? { nativeSessionId } : {}),
        proof: 'process_start',
      },
      undefined,
      previous.bindingId,
    );
    scope.assign(next.bindingId, runtime);
    return { binding: next, runtime };
  };

  const replaceProcess = (physicalId: string) => {
    const restartOp = controller.beginControl('restart').operation;
    controller.controlStarted(restartOp.operationId);
    const next = scope.beginRuntime(restartOp.operationId, `physical-replaced-${physicalId}`);
    const runtime = controller.reserveBinding(next.bindingId, worker);
    controller.bindRuntime(
      next.bindingId,
      worker,
      {
        backend: 'tmux',
        physicalId,
        proof: 'process_start',
      },
      restartOp.operationId,
    );
    controller.controlResult(restartOp.operationId, 'confirmed', runtime);
    scope.assign(next.bindingId, runtime);
    return { binding: next, runtime };
  };

  return {
    dir,
    appId,
    ref,
    ds,
    store,
    controller,
    worker,
    scope,
    metadata,
    launcher,
    launcherRuntime,
    continueProcess,
    replaceProcess,
  };
}

describe('worker receipts across same-process runtime continuation', () => {
  it.each([
    {
      label: 'ready (turnless)',
      payload: () => ({ type: 'ready', port: 14500, token: 'tok-ready' }),
      withExecution: false,
    },
    {
      label: 'ready (with queued opening turn)',
      payload: (turnId: string) => ({ type: 'ready', port: 14501, token: 'tok-ready', turnId }),
      withExecution: true,
    },
    {
      label: 'turn_input_received',
      payload: (turnId: string) => ({ type: 'turn_input_received', turnId }),
      withExecution: true,
    },
    {
      label: 'turn_input_committed',
      payload: (turnId: string) => ({ type: 'turn_input_committed', turnId }),
      withExecution: true,
    },
    {
      label: 'session_ready_ack',
      payload: () => ({ type: 'session_ready_ack', requestId: 'req-ready-12345678' }),
      withExecution: false,
    },
  ])(
    'admits $label from launcher binding after single-hop and multi-hop in-process continuations',
    ({ payload, withExecution }) => {
      const f = createContractFixture();
      const turnId = 'schedule:sched001:11111111-2222-4333-8444-555555555555';
      const execution = withExecution ? f.controller.admitInput(turnId) : undefined;
      if (execution) f.scope.rememberExecution(execution, f.launcher);

      // Capture receipt under launcher binding B1 BEFORE B2 exists.
      const wireBeforeRebind = f.scope.run(
        f.launcher,
        () => f.metadata(payload(turnId)),
        execution,
      );
      expect(wireBeforeRebind.sessionContract.scope.runtime).toEqual(f.launcherRuntime);

      // Single-hop continuation: launcher PID -> leaf CLI PID.
      const hop1 = f.continueProcess('200:leaf-cli');
      expect(f.store.read(f.ref)?.activeRuntime).toEqual(hop1.runtime);

      // Post-flushPrimary direct gateway re-check (exact race path).
      const directHop1 = f.controller.gateway.admit(
        wireBeforeRebind.type,
        wireBeforeRebind.sessionContract,
        f.worker,
      );
      expect(directHop1).toMatchObject({ kind: 'current' });

      // Full ingest after single-hop continuation.
      const ingestHop1 = f.controller.ingest(wireBeforeRebind, f.worker);
      expect(ingestHop1).toMatchObject({ kind: 'current' });
      if (execution) {
        expect(f.store.execution(f.ref, execution.executionId)?.runtime).toBeUndefined();
      }
      if (wireBeforeRebind.type === 'ready') {
        expect(f.store.read(f.ref)?.workerOnline).toBe(true);
      }

      // Multi-hop continuation: leaf CLI PID -> nativeSessionId rebind.
      const hop2 = f.continueProcess('200:leaf-cli', 'native-session-1');
      expect(f.store.read(f.ref)?.activeRuntime).toEqual(hop2.runtime);

      const wireForMultiHop = f.scope.run(
        f.launcher,
        () => f.metadata(payload(turnId)),
        execution,
      );
      expect(f.controller.gateway.admit(
        wireForMultiHop.type,
        wireForMultiHop.sessionContract,
        f.worker,
      )).toMatchObject({ kind: 'current' });
      expect(f.controller.ingest(wireForMultiHop, f.worker)).toMatchObject({ kind: 'current' });

      // Also verify when execution has already been bound to the continued runtime hop1.
      if (execution) {
        f.store.bindQueuedExecution(f.ref, execution, hop1.runtime);
        const wireAfterExecBound = f.scope.run(
          f.launcher,
          () => f.metadata(payload(turnId)),
          execution,
        );
        expect(f.controller.gateway.admit(
          wireAfterExecBound.type,
          wireAfterExecBound.sessionContract,
          f.worker,
        )).toMatchObject({ kind: 'current' });
      }
    },
  );

  it('delivers all receipts through handleWorkerMessage when B1 -> B2 continuation lands during await flushPrimary()', async () => {
    const f = createContractFixture();
    const turnId = 'schedule:sched001:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const execution = f.controller.admitInput(turnId);
    f.scope.rememberExecution(execution, f.launcher);

    const worker = { send: vi.fn(), connected: true };
    f.ds.worker = worker as any;
    const delivered: Array<{ type: string; ownsMutation: boolean }> = [];
    const warn = vi.fn();
    const debug = vi.fn();
    const hostScope: any = {
      sessionController: f.controller,
      contractWorker: f.worker,
      ds: f.ds,
      worker,
      sameWorker,
      logger: { warn, debug },
      t: 'test',
      handleLegacyWorkerMessage: vi.fn((msg: any) => {
        delivered.push({
          type: msg.type,
          ownsMutation: f.controller.currentAuthority(),
        });
      }),
    };
    const handleWorkerMessage = loadWorkerPoolClosure<(message: any) => Promise<void>>(
      'handleWorkerMessage',
      hostScope,
    );
    hostScope.handleWorkerMessage = handleWorkerMessage;

    // Hold flushPrimary() for the 4 receipts stamped with launcher binding B1;
    // let subsequent runtime_binding(B2) flushes complete immediately.
    let releaseReceipts!: () => void;
    const receiptGate = new Promise<void>(resolve => { releaseReceipts = resolve; });
    let heldCalls = 0;
    vi.spyOn(f.controller, 'flushPrimary').mockImplementation(() => {
      if (heldCalls < 4) {
        heldCalls += 1;
        return receiptGate;
      }
      return Promise.resolve();
    });

    const receipts = [
      f.scope.run(f.launcher, () => f.metadata({ type: 'turn_input_received', turnId }), execution),
      f.scope.run(f.launcher, () => f.metadata({ type: 'turn_input_committed', turnId }), execution),
      f.scope.run(f.launcher, () => f.metadata({ type: 'ready', port: 14510, token: 'tok', turnId }), execution),
      f.scope.run(f.launcher, () => f.metadata({ type: 'session_ready_ack', requestId: 'req-flush-race-1' })),
    ];
    for (const msg of receipts) {
      expect(msg.sessionContract.scope.runtime).toEqual(f.launcherRuntime);
    }

    const inFlight = receipts.map(msg => handleWorkerMessage(msg));
    expect(heldCalls).toBe(4);
    expect(delivered).toEqual([]);

    // While receipts await flushPrimary(), worker rebinds launcher PID -> leaf CLI PID with continuesBindingId.
    const leaf = f.scope.beginRuntime(undefined, f.launcher.physicalId);
    await handleWorkerMessage(f.scope.run(leaf, () => f.metadata({
      type: 'runtime_binding_started',
      bindingId: leaf.bindingId,
    })));
    await handleWorkerMessage(f.scope.run(leaf, () => f.metadata({
      type: 'runtime_binding',
      bindingId: leaf.bindingId,
      continuesBindingId: f.launcher.bindingId,
      identity: { backend: 'tmux', physicalId: '200:leaf-cli', proof: 'process_start' },
    })));
    expect(f.store.read(f.ref)?.activeRuntime?.runtimeId).not.toBe(f.launcherRuntime.runtimeId);

    // Resume the parked receipts after activeRuntime has moved to B2.
    releaseReceipts();
    await Promise.all(inFlight);

    expect(delivered).toEqual([
      { type: 'turn_input_received', ownsMutation: true },
      { type: 'turn_input_committed', ownsMutation: true },
      { type: 'ready', ownsMutation: true },
      { type: 'session_ready_ack', ownsMutation: true },
    ]);
    expect(f.store.execution(f.ref, execution.executionId)?.runtime).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it('unparks a TRAE deferred scheduled run and marks workerReady when B1 -> B2 races flushPrimary() end-to-end', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-traex-sched-race-'));
    directories.push(dir);
    config.session.dataDir = dir;
    const appId = 'cli_traex_sched_race';
    const sessionId = 'sess-traex-sched-race';
    const chatId = 'oc_traex_patrol';
    const taskId = 'sched001';
    const runId = 'run-traex-001';
    const turnId = `schedule:${taskId}:12345678-1234-4123-8123-123456789abc`;

    vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => undefined);
    vi.spyOn(bots, 'getBot').mockReturnValue({
      config: { larkAppId: appId, larkAppSecret: 'secret', cliId: 'traex' },
      resolvedAllowedUsers: [],
      botOpenId: 'ou_bot',
      botName: 'PatrolBot',
    } as any);
    const acceptedSpy = vi.spyOn(scheduler, 'noteWorkerRuntimeAccepted').mockReturnValue(true);
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

    workerPool.initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => dir,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    } as any);

    const worker = new EventEmitter() as any;
    worker.killed = false;
    worker.connected = true;
    worker.pid = process.pid;
    worker.kill = vi.fn();
    worker.stdout = new EventEmitter();
    worker.stderr = new EventEmitter();
    worker.send = vi.fn((_msg: any, cb?: (err: Error | null) => void) => { cb?.(null); return true; });

    const ds = {
      session: {
        sessionId,
        larkAppId: appId,
        chatId,
        chatType: 'group',
        status: 'active',
        cliId: 'traex',
        createdAt: new Date().toISOString(),
        workerGeneration: 1,
        scheduledRun: { taskId, runId, turnId },
      },
      larkAppId: appId,
      chatId,
      chatType: 'group',
      scope: 'chat',
      worker,
      workerGeneration: 1,
      workerReady: false,
      workerPort: null,
      workerToken: null,
      spawnedAt: Date.now(),
      cliVersion: '1',
      lastMessageAt: Date.now(),
      hasHistory: false,
    } as unknown as DaemonSession;

    const controller = controllerForSession(ds, true)!;
    handles.push(controller.store);
    const contract = controller.bindWorker(1);
    const execution = controller.admitInput(turnId);
    ds.initConfig = {
      type: 'init',
      sessionId,
      cliId: 'traex',
      backendType: 'tmux',
      turnId,
      sessionContract: contract,
    } as any;

    const scope = new WorkerSessionEventScope(controller.ref, contract.worker);
    const metadata = loadWorkerFunction<(message: any) => any>('sessionEventMetadata', {
      workerSessionEventScope: scope,
      isStructuredNoticeProtocolMessage: () => false,
    });

    // Establish launcher binding B1 on both daemon and worker.
    const launcher = scope.beginRuntime(undefined, 'physical-traex-1');
    const launcherRuntime = controller.reserveBinding(launcher.bindingId, contract.worker);
    controller.bindRuntime(launcher.bindingId, contract.worker, {
      backend: 'tmux',
      physicalId: '1000:systemd-launcher',
      proof: 'process_start',
    });
    scope.assign(launcher.bindingId, launcherRuntime);
    scope.rememberExecution(execution, launcher);

    let readyCallbackFired = false;
    workerPool.__testOnly_setupWorkerHandlers(ds, worker, {
      ready: false,
      onWorkerReady: () => { readyCallbackFired = true; },
    }, 1);

    const dispatchToDaemon = (payload: any) => Promise.all(
      worker.listeners('message').map((listener: (value: unknown) => unknown) => listener(payload)),
    );

    // Park turn_input_committed(B1) and ready(B1) on await flushPrimary().
    let releaseReceipts!: () => void;
    const gate = new Promise<void>(resolve => { releaseReceipts = resolve; });
    let gated = 0;
    vi.spyOn(controller, 'flushPrimary').mockImplementation(() => {
      if (gated < 2) {
        gated += 1;
        return gate;
      }
      return Promise.resolve();
    });

    const commitMsg = scope.run(launcher, () => metadata({ type: 'turn_input_committed', turnId }), execution);
    const readyMsg = scope.run(launcher, () => metadata({
      type: 'ready',
      port: 14567,
      token: 'tok_live',
      turnId,
    }), execution);

    const pendingCommit = dispatchToDaemon(commitMsg);
    const pendingReady = dispatchToDaemon(readyMsg);
    expect(gated).toBe(2);
    expect(readyCallbackFired).toBe(false);
    expect(ds.workerPort).toBeNull();
    expect(ds.workerToken).toBeNull();

    // Relay/scope resolves real leaf traex PID and binds B2 (continuesBindingId: B1) while receipts are parked.
    const leaf = scope.beginRuntime(undefined, launcher.physicalId);
    await dispatchToDaemon(scope.run(leaf, () => metadata({
      type: 'runtime_binding_started',
      bindingId: leaf.bindingId,
    })));
    await dispatchToDaemon(scope.run(leaf, () => metadata({
      type: 'runtime_binding',
      bindingId: leaf.bindingId,
      continuesBindingId: launcher.bindingId,
      identity: { backend: 'tmux', physicalId: '2000:traex-leaf', proof: 'process_start' },
    })));
    expect(controller.currentRuntime()?.runtimeId).not.toBe(launcherRuntime.runtimeId);

    releaseReceipts();
    await Promise.all([pendingCommit, pendingReady]);

    expect(ds.workerReady).toBe(true);
    expect(readyCallbackFired).toBe(true);
    expect(ds.workerPort).toBe(14567);
    expect(ds.workerToken).toBe('tok_live');
    await vi.waitFor(() => {
      expect(acceptedSpy).toHaveBeenCalledWith(taskId, runId, chatId, turnId, appId);
    });
    expect(warnSpy.mock.calls.map(([line]) => String(line))
      .filter(line => /Dropped (ready|turn_input_committed)/.test(line))).toEqual([]);
  });

  it('rejects launcher receipts and logs warnings when a physical replacement (without continuesBindingId) lands during flushPrimary()', async () => {
    const f = createContractFixture();
    const turnId = 'schedule:sched001:22222222-3333-4444-8555-666666666666';
    const execution = f.controller.admitInput(turnId);
    f.scope.rememberExecution(execution, f.launcher);

    const worker = { send: vi.fn(), connected: true };
    f.ds.worker = worker as any;
    const legacy = vi.fn();
    const warn = vi.fn();
    const hostScope: any = {
      sessionController: f.controller,
      contractWorker: f.worker,
      ds: f.ds,
      worker,
      sameWorker,
      logger: { warn, debug: vi.fn() },
      t: 'test',
      handleLegacyWorkerMessage: legacy,
    };
    const handleWorkerMessage = loadWorkerPoolClosure<(message: any) => Promise<void>>(
      'handleWorkerMessage',
      hostScope,
    );
    hostScope.handleWorkerMessage = handleWorkerMessage;

    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let gated = 0;
    vi.spyOn(f.controller, 'flushPrimary').mockImplementation(() => {
      if (gated < 4) {
        gated += 1;
        return gate;
      }
      return Promise.resolve();
    });

    const receipts = [
      f.scope.run(f.launcher, () => f.metadata({ type: 'turn_input_received', turnId }), execution),
      f.scope.run(f.launcher, () => f.metadata({ type: 'turn_input_committed', turnId }), execution),
      f.scope.run(f.launcher, () => f.metadata({ type: 'ready', port: 14520, token: 'tok', turnId }), execution),
      f.scope.run(f.launcher, () => f.metadata({ type: 'session_ready_ack', requestId: 'req-replaced-123' })),
    ];
    const inFlight = receipts.map(msg => handleWorkerMessage(msg));
    expect(gated).toBe(4);

    // Physical replacement (/restart without continuesBindingId) replaces B1.
    f.replaceProcess('300:respawned-cli');

    release();
    await Promise.all(inFlight);

    expect(legacy).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(`[test] Dropped turn_input_received from current worker turn=${turnId} reason=stale_runtime_scope`);
    expect(warn).toHaveBeenCalledWith(`[test] Dropped turn_input_committed from current worker turn=${turnId} reason=stale_runtime_scope`);
    expect(warn).toHaveBeenCalledWith(`[test] Dropped ready from current worker turn=${turnId} reason=stale_runtime_scope`);
    expect(warn).toHaveBeenCalledWith('[test] Dropped session_ready_ack from current worker request=req-repl reason=stale_runtime_scope');
  });

  it('keeps all fail-closed boundaries intact after continuation + replacement, close, worker replacement, and unproven executions', async () => {
    // 1. Continuation (B1 -> B2) followed by physical replacement (B_respawn) must reject B1.
    const f1 = createContractFixture('sess-chain-break');
    const turn1 = 'om_chain_break';
    const exec1 = f1.controller.admitInput(turn1);
    f1.scope.rememberExecution(exec1, f1.launcher);
    f1.continueProcess('200:leaf-cli');
    f1.replaceProcess('300:respawned-cli');

    for (const msg of [
      f1.scope.run(f1.launcher, () => f1.metadata({ type: 'ready', port: 0, token: 'tok' })),
      f1.scope.run(f1.launcher, () => f1.metadata({ type: 'turn_input_committed', turnId: turn1 }), exec1),
      f1.scope.run(f1.launcher, () => f1.metadata({ type: 'turn_input_received', turnId: turn1 }), exec1),
      f1.scope.run(f1.launcher, () => f1.metadata({ type: 'session_ready_ack', requestId: 'req-broken' })),
    ]) {
      expect(f1.controller.gateway.admit(msg.type, msg.sessionContract, f1.worker)).toEqual({
        kind: 'reject',
        reason: 'stale_runtime_scope',
      });
    }

    // 2. Session closing/closed during flushPrimary() must reject even after B1 -> B2 continuation.
    const f2 = createContractFixture('sess-closing-race');
    const turn2 = 'om_closing_race';
    const exec2 = f2.controller.admitInput(turn2);
    f2.scope.rememberExecution(exec2, f2.launcher);
    const worker2 = { send: vi.fn(), connected: true };
    f2.ds.worker = worker2 as any;
    const legacy2 = vi.fn();
    const warn2 = vi.fn();
    const scope2: any = {
      sessionController: f2.controller,
      contractWorker: f2.worker,
      ds: f2.ds,
      worker: worker2,
      sameWorker,
      logger: { warn: warn2, debug: vi.fn() },
      t: 'test',
      handleLegacyWorkerMessage: legacy2,
    };
    const handle2 = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleWorkerMessage', scope2);
    let release2!: () => void;
    const gate2 = new Promise<void>(resolve => { release2 = resolve; });
    vi.spyOn(f2.controller, 'flushPrimary').mockImplementation(() => gate2);
    const pending2 = [
      handle2(f2.scope.run(f2.launcher, () => f2.metadata({ type: 'turn_input_committed', turnId: turn2 }), exec2)),
      handle2(f2.scope.run(f2.launcher, () => f2.metadata({ type: 'ready', port: 0, token: 'tok', turnId: turn2 }), exec2)),
    ];
    f2.continueProcess('200:leaf-cli');
    const closeOp = f2.controller.beginControl('close').operation;
    f2.controller.controlStarted(closeOp.operationId);
    release2();
    await Promise.all(pending2);
    expect(legacy2).not.toHaveBeenCalled();
    expect(warn2).toHaveBeenCalledWith(`[test] Dropped turn_input_committed from current worker turn=${turn2} reason=stale_runtime_scope`);
    expect(warn2).toHaveBeenCalledWith(`[test] Dropped ready from current worker turn=${turn2} reason=stale_runtime_scope`);

    // 3. Stale worker generation must reject even after B1 -> B2 continuation.
    const f3 = createContractFixture('sess-stale-worker');
    const turn3 = 'om_stale_worker';
    const exec3 = f3.controller.admitInput(turn3);
    f3.scope.rememberExecution(exec3, f3.launcher);
    const wire3 = f3.scope.run(f3.launcher, () => f3.metadata({ type: 'turn_input_committed', turnId: turn3 }), exec3);
    f3.continueProcess('200:leaf-cli');
    f3.controller.bindWorker(2);
    expect(f3.controller.gateway.admit(wire3.type, wire3.sessionContract, f3.worker)).toEqual({
      kind: 'reject',
      reason: 'stale_runtime_scope',
    });

    // 4. Execution scope checks remain strict on continued receipts:
    //    unadmitted execution, mismatched dispatchAttempt, execution bound to unrelated runtime,
    //    and missing execution scope for turn_input_committed/turn_input_received.
    const f4 = createContractFixture('sess-unproven-exec');
    const oldTurn = 'om_old_runtime_turn';
    const oldExec = f4.controller.admitInput(oldTurn, 1);
    f4.store.bindQueuedExecution(f4.ref, oldExec, f4.launcherRuntime);
    // Replace launcher with new physical CLI R_new, then continue R_new -> R_new_leaf.
    const newProcess = f4.replaceProcess('400:new-launcher');
    f4.continueProcess('401:new-leaf');
    // Receipt stamped with R_new naming oldExec (bound to unrelated launcherRuntime) must fail closed.
    const crossProcessWire = f4.scope.run(
      newProcess.binding,
      () => f4.metadata({ type: 'turn_input_committed', turnId: oldTurn, dispatchAttempt: 1 }),
      oldExec,
    );
    expect(f4.controller.gateway.admit(
      crossProcessWire.type,
      crossProcessWire.sessionContract,
      f4.worker,
    )).toEqual({ kind: 'reject', reason: 'execution_scope_unproven' });

    const forgedWire = f4.scope.run(
      newProcess.binding,
      () => f4.metadata({ type: 'turn_input_committed', turnId: oldTurn, dispatchAttempt: 1 }),
      { ...oldExec, executionId: 'forged-execution-id' },
    );
    expect(f4.controller.gateway.admit(
      forgedWire.type,
      forgedWire.sessionContract,
      f4.worker,
    )).toEqual({ kind: 'reject', reason: 'execution_scope_unproven' });

    const wrongAttemptWire = f4.scope.run(
      newProcess.binding,
      () => f4.metadata({ type: 'turn_input_committed', turnId: oldTurn, dispatchAttempt: 2 }),
      { ...oldExec, dispatchAttempt: 2 },
    );
    expect(f4.controller.gateway.admit(
      wrongAttemptWire.type,
      wrongAttemptWire.sessionContract,
      f4.worker,
    )).toEqual({ kind: 'reject', reason: 'execution_scope_unproven' });

    const missingExecWire = f4.scope.run(
      newProcess.binding,
      () => f4.metadata({ type: 'turn_input_committed', turnId: 'om_never_admitted' }),
    );
    expect(f4.controller.ingest(missingExecWire, f4.worker)).toEqual({
      kind: 'reject',
      reason: 'execution_scope_missing',
    });

    // 5. Abandoned unassigned reservation stays rejected with runtime_reservation_abandoned.
    const f5 = createContractFixture('sess-abandoned-reservation');
    const pendingBinding = f5.scope.beginRuntime(undefined, 'physical-aborted');
    f5.controller.reserveBinding(pendingBinding.bindingId, f5.worker);
    f5.controller.abandonBinding(pendingBinding.bindingId, f5.worker, 'abort-ev-1', 'spawn_aborted');
    const abandonedWire = f5.scope.run(
      pendingBinding,
      () => f5.metadata({ type: 'ready', port: 0, token: 'tok' }),
    );
    expect(f5.controller.ingest(abandonedWire, f5.worker)).toEqual({
      kind: 'reject',
      reason: 'runtime_reservation_abandoned',
    });

    // 6. Non-receipt events remain strict (not accidentally widened).
    const f6 = createContractFixture('sess-non-receipts-strict');
    const turn6 = 'om_strict_event';
    const exec6 = f6.controller.admitInput(turn6, 1);
    f6.scope.rememberExecution(exec6, f6.launcher);
    const promptReadyWire = f6.scope.run(f6.launcher, () => f6.metadata({ type: 'prompt_ready' }));
    const managedOriginWire = f6.scope.run(
      f6.launcher,
      () => f6.metadata({ type: 'managed_turn_origin', sessionId: f6.ref.sessionId, turnId: turn6, dispatchAttempt: 1, capability: 'cap-1' }),
      exec6,
    );
    f6.continueProcess('200:leaf-cli');
    expect(f6.controller.gateway.admit(
      promptReadyWire.type,
      promptReadyWire.sessionContract,
      f6.worker,
    )).toEqual({ kind: 'reject', reason: 'stale_runtime_scope' });
    expect(f6.controller.gateway.admit(
      managedOriginWire.type,
      managedOriginWire.sessionContract,
      f6.worker,
    )).toEqual({ kind: 'reject', reason: 'execution_scope_unproven' });
  });
});
