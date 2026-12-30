import { writeFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { t } from '../src/i18n/index.js';
import { SessionController } from '../src/core/session-controller.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import { sameWorker } from '../src/services/session-contract.js';
import { loadWorkerPoolClosure } from './helpers/worker-pool-function-harness.js';
import { probeTmuxFunctional } from '../src/setup/ensure-tmux.js';
import { fixture, rows, children, contractHandles, contractEvents, useTraexAutoModelIntegrationCleanup } from './helpers/traex-auto-model-integration.js';
import { killChildAndWaitExit } from './helpers/child-exit.js';

useTraexAutoModelIntegrationCleanup();

describe("TraeX auto-model continuation grant timeout real Worker and PTY", () => {
  it.skipIf(!probeTmuxFunctional().ok).each(['pending', 'lost-approval', 'missing-native-identity'] as const)('bounds an unanswered continuation grant and releases queued input (%s)', async mode => {
    const fixtureState = await fixture(true, 'ordered', false, undefined, true, undefined, true,
      undefined, 0, 0, false, false, undefined, undefined, undefined, false, false, true,
      mode === 'missing-native-identity' ? 15_000 : 0, undefined, undefined, true);
    const controller = fixtureState.controller!;
    const pausedGrant = mode === 'pending' ? vi.spyOn(controller.store, 'commitExecutionContinuation').mockImplementation(() => {}) : undefined;
    const originalSend = fixtureState.child.send.bind(fixtureState.child);
    let withheldApproval: DaemonToWorker | undefined;
    if (mode === 'lost-approval') {
      fixtureState.child.send = ((message: DaemonToWorker, ...args: any[]) => {
        if (message.type === 'runtime_contract_assigned' && message.continuation?.status === 'approved') {
          withheldApproval = message;
          return true;
        }
        return (originalSend as any)(message, ...args);
      }) as typeof fixtureState.child.send;
    }
    fixtureState.sendInput('original ungranted task', 'om_ungranted');
    await fixtureState.wait(() => rows(fixtureState.submissions).length === 1, 'original ungranted input');
    // An early follow-up starts another admission capture on the first PTY.
    // While it owns the flush, the worker cannot observe the capacity timeout.
    // Queue behind the replacement's ungranted continuation instead.
    await fixtureState.wait(() => rows(fixtureState.launches).length === 2, 'replacement awaiting continuation grant');
    const followUpStart = fixtureState.messages.length;
    fixtureState.sendInput('queued ungranted follow-up', 'om_ungranted_next');
    // The fixture holds the grant deadline until both inputs are queued. A
    // stalled test host between the launch observation and this send must not
    // let the timeout fire before the follow-up is in the worker queue.
    await fixtureState.wait(
      () => fixtureState.messages.some((message, index) => index >= followUpStart
        && message.type === 'worker_queue_state' && message.pendingCount === 2),
      'follow-up queued behind the ungranted continuation before grant timeout',
    );
    fixtureState.releaseContinuationGrantHold();
    await fixtureState.wait(() => rows(fixtureState.submissions).some(row => row.text === 'queued ungranted follow-up'),
      'bounded grant wait releases queued input', 45_000);
    // The follow-up wait observes the fake CLI's disk file, which can land
    // before the worker's turn_terminal IPC and host contract settlement
    // finish processing. Wait on the IPC/store channel before asserting it.
    await fixtureState.wait(
      () => fixtureState.messages.some(message => message.type === 'turn_terminal' && message.turnId === 'om_ungranted')
        && controller.store.executions(controller.ref, 'om_ungranted')[0]?.phase === 'failed',
      'ungranted execution terminal settled',
    );
    // Prove the worker held both inputs before it failed the original turn.
    // A follow-up delivered only after the timeout would also reach the CLI.
    const queued = fixtureState.messages.findIndex((message, index) => index >= followUpStart
      && message.type === 'worker_queue_state' && message.pendingCount === 2);
    expect(queued).toBeGreaterThanOrEqual(followUpStart);
    expect(queued).toBeLessThan(fixtureState.messages.findIndex(message =>
      message.type === 'turn_terminal' && message.turnId === 'om_ungranted'));
    expect(fixtureState.child.exitCode).toBeNull();
    expect(fixtureState.hostErrors).toEqual([]);
    expect(rows(fixtureState.submissions).map(row => row.text)).toEqual([
      'original ungranted task', 'queued ungranted follow-up',
    ]);
    expect(fixtureState.messages.filter(message => message.type === 'turn_terminal'
      && message.turnId === 'om_ungranted')).toHaveLength(1);
    expect(controller.store.executions(controller.ref, 'om_ungranted')[0]!.phase).toBe('failed');
    expect(fixtureState.noticeDeliveries.filter(message => message.type === 'user_notify'
      && message.message === t('worker.traex_auto_model.continuation_timeout'))).toHaveLength(1);
    pausedGrant?.mockRestore();
    // The replacement is the runtime the worker announced with the continuation
    // plan. Without native identity (missing-native-identity) the worker first
    // registers it only when the grant times out, right before it writes the
    // queued follow-up; the follow-up wait above reads the fake CLI's file and
    // can pass before that IPC registration reaches this host. Wait for it
    // instead of taking whichever runtime_binding happens to be last.
    const replacement = fixtureState.messages.find((message): message is Extract<WorkerToDaemon, { type: 'runtime_binding_started' }> =>
      message.type === 'runtime_binding_started' && !!message.continuation);
    expect(replacement).toBeDefined();
    const replacementRegistration = () => [...fixtureState.messages].reverse().find((message): message is Extract<WorkerToDaemon, { type: 'runtime_binding' }> =>
      message.type === 'runtime_binding' && message.bindingId === replacement!.bindingId);
    await fixtureState.wait(() => !!replacementRegistration(), 'replacement runtime registration');
    const registration = replacementRegistration()!;
    controller.bindRuntime(registration.bindingId, registration.sessionContract!.producer, registration.identity);
    const registered = new Set(fixtureState.messages.flatMap(message => message.type === 'runtime_binding' ? [message.bindingId] : []));
    expect([...registered].filter(bindingId =>
      controller.store.executionContinuation(controller.ref, bindingId)?.status === 'rejected')).toEqual([replacement!.bindingId]);
    expect(controller.store.executions(controller.ref, 'om_ungranted')[0]!.phase).toBe('failed');
    if (mode === 'lost-approval') {
      expect(withheldApproval).toBeDefined();
      originalSend(withheldApproval!);
      originalSend(withheldApproval!);
      const received = fixtureState.messages.length;
      fixtureState.sendInput('original ungranted task', 'om_ungranted');
      await fixtureState.wait(() => fixtureState.messages.slice(received).some(message =>
        (message.type === 'turn_input_committed' || message.type === 'turn_input_rejected')
        && message.turnId === 'om_ungranted'), 'duplicate remains refused after late approval');
      expect(rows(fixtureState.submissions)).toHaveLength(2);
      expect(fixtureState.messages.filter(message => message.type === 'turn_terminal'
        && message.turnId === 'om_ungranted')).toHaveLength(1);
    }
  }, 90_000);});
