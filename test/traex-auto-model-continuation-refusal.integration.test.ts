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

describe("TraeX auto-model refused continuation real Worker and PTY", () => {
  it.skipIf(!probeTmuxFunctional().ok).each(['normal', 'lost-ack', 'persistence-retry'] as const)('abandons a refused continuation reservation without losing queued input (%s)', async mode => {
    const fixtureState = await fixture(true, 'ordered', false, undefined, true, undefined, true,
      undefined, 0, 0, false, false, undefined, undefined, undefined, false, false, true);
    let acknowledgements = 0;
    if (mode === 'lost-ack') {
      const originalSend = fixtureState.child.send.bind(fixtureState.child);
      fixtureState.child.send = ((message: DaemonToWorker, ...args: any[]) => {
        if (message.type === 'continuation_failure_ack' && ++acknowledgements === 1) return true;
        return (originalSend as any)(message, ...args);
      }) as typeof fixtureState.child.send;
    }
    if (mode === 'persistence-retry') {
      vi.spyOn(fixtureState.controller!.store, 'rejectExecutionContinuation')
        .mockImplementationOnce(() => { throw new Error('transient_failure_store'); });
    }
    let cancelled = false;
    fixtureState.child.prependListener('message', (message: WorkerToDaemon) => {
      if (cancelled || message.type !== 'runtime_binding_started' || !message.continuation) return;
      cancelled = true;
      const controller = fixtureState.controller!;
      const execution = controller.store.executions(controller.ref, 'om_reservation_refused')[0]!;
      const operation = controller.beginControl('cancel', undefined, execution.ref).operation;
      controller.controlStarted(operation.operationId);
      controller.controlResult(operation.operationId, 'rejected');
    });
    fixtureState.sendInput('original reservation-refused task', 'om_reservation_refused');
    await fixtureState.wait(() => rows(fixtureState.submissions).length === 1, 'original reservation-refused input');
    fixtureState.sendInput('queued reservation follow-up', 'om_reservation_next');
    await fixtureState.wait(() => rows(fixtureState.submissions).some(row => row.text === 'queued reservation follow-up'),
      'queued input survives refused continuation reservation', 40_000);
    expect(cancelled).toBe(true);
    expect(fixtureState.child.exitCode).toBeNull();
    expect(fixtureState.hostErrors.map(String)).toEqual(mode === 'persistence-retry'
      ? [expect.stringContaining('transient_failure_store')] : []);
    expect(rows(fixtureState.submissions).map(row => row.text)).toEqual([
      'original reservation-refused task', 'queued reservation follow-up',
    ]);
    await fixtureState.wait(() => fixtureState.terminalDeliveries.some(message => message.type === 'turn_terminal'
      && message.turnId === 'om_reservation_refused'), 'host confirms refused execution terminal');
    expect(fixtureState.controller!.store.executions(fixtureState.controller!.ref, 'om_reservation_refused')[0]!.phase).toBe('failed');
    expect(fixtureState.terminalDeliveries.filter(message => message.type === 'turn_terminal'
      && message.turnId === 'om_reservation_refused')).toHaveLength(1);
    expect(fixtureState.noticeDeliveries.filter(message => message.type === 'user_notify'
      && message.message === t('worker.traex_auto_model.continuation_rejected'))).toHaveLength(1);
    if (mode === 'lost-ack') {
      await fixtureState.wait(() => acknowledgements >= 2, 'lost failure acknowledgement retried');
      const terminals = fixtureState.messages.filter(message => message.type === 'turn_terminal'
        && message.turnId === 'om_reservation_refused').length;
      expect(terminals).toBeGreaterThan(1);
      await new Promise(resolveWait => setTimeout(resolveWait, 800));
      expect(fixtureState.messages.filter(message => message.type === 'turn_terminal'
        && message.turnId === 'om_reservation_refused')).toHaveLength(terminals);
      expect(fixtureState.terminalDeliveries.filter(message => message.type === 'turn_terminal'
        && message.turnId === 'om_reservation_refused')).toHaveLength(1);
      expect(fixtureState.noticeDeliveries.filter(message => message.type === 'user_notify'
        && message.message === t('worker.traex_auto_model.continuation_rejected'))).toHaveLength(1);
    }
  }, 70_000);
  it.skipIf(!probeTmuxFunctional().ok)('stops and settles a refused contract continuation without replaying it or blocking queued input', async () => {
    const f = await fixture(true, 'ordered', false, undefined, true, undefined, true,
      undefined, 0, 0, false, false, undefined, undefined, undefined, false, false, true);
    let cancelled = false;
    f.child.on('message', (raw: any) => {
      // A stop the Worker could not deliver during the planned teardown leaves
      // cancelRequested on the reserved continuation, so native proof rejects it.
      if (cancelled || raw.type !== 'runtime_binding_started' || !raw.continuation) return;
      cancelled = true;
      const execution = f.controller!.store.executions(f.controller!.ref, 'om_refused')[0]!;
      const operation = f.controller!.beginControl('cancel', undefined, execution.ref).operation;
      f.controller!.controlStarted(operation.operationId);
      f.controller!.controlResult(operation.operationId, 'rejected');
    });
    f.sendInput('original refused task', 'om_refused');
    await f.wait(() => rows(f.submissions).length === 1, 'original refused input');
    f.sendInput('queued follow-up task', 'om_refused_next');
    await f.wait(() => f.noticeDeliveries.some(message => message.type === 'user_notify'
      && message.message === t('worker.traex_auto_model.continuation_rejected')), 'continuation refusal notice', 40_000);
    await f.wait(() => rows(f.submissions).some(row => row.text === 'queued follow-up task'), 'queued follow-up after refusal', 30_000);
    expect(cancelled).toBe(true);
    expect(f.child.exitCode).toBeNull();
    expect(f.hostErrors).toEqual([]);
    expect(rows(f.launches)).toHaveLength(2);
    expect(rows(f.submissions).filter(row => row.text === 'original refused task')).toHaveLength(1);
    expect(rows(f.submissions).filter(row => row.text === t('worker.traex_auto_model.continue_prompt'))).toHaveLength(0);
    expect(f.controller!.store.executions(f.controller!.ref, 'om_refused')[0]!.runtime).not.toEqual(f.controller!.currentRuntime());
    expect(f.messages.filter(message => message.type === 'turn_terminal' && message.turnId === 'om_refused')).toHaveLength(1);
    expect(f.controller!.store.executions(f.controller!.ref, 'om_refused')[0]!.phase).toBe('failed');
    expect(f.terminalDeliveries.filter(message => message.type === 'turn_terminal' && message.turnId === 'om_refused')).toHaveLength(1);
    expect(f.noticeDeliveries.filter(message => message.type === 'user_notify'
      && message.message === t('worker.traex_auto_model.continuation_rejected'))).toHaveLength(1);
  }, 90_000);});
