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

describe("TraeX auto-model access recovery real Worker and tmux", () => {
  it.each([
    { message: 'Model access temporarily restricted.', effort: undefined, withContract: false, exhaustLast: false },
    { message: 'The model is experiencing high traffic, please try again later (3004)', effort: 'high' as const, withContract: false, exhaustLast: false },
    { message: 'The model is experiencing high traffic, please try again later (3004)', effort: 'high' as const, withContract: true, exhaustLast: false },
    { message: 'The model is experiencing high traffic, please try again later (3004)', effort: 'high' as const, withContract: true, exhaustLast: true },
  ])('native refusal continues through the ordered pool without replaying input: $message (contract=$withContract, exhausted=$exhaustLast)', async ({ message, effort, withContract, exhaustLast }) => {
    const f = await fixture(true, 'ordered', false, undefined, false, undefined, withContract,
      undefined, 0, 0, false, false, { code: 'other', message, trigger: 'capacity', effort, exhaustLast },
      undefined, undefined, false, false, withContract);
    f.sendInput('original restricted task', 'om_access');
    await f.wait(() => f.messages.some(message => message.type === 'turn_terminal' && message.turnId === 'om_access' && message.status === (exhaustLast ? 'failed' : 'completed')), 'restriction recovery complete');
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup', 'last']);
    expect(rows(f.launches).slice(1).every(row => row.args.includes(f.nativeId))).toBe(true);
    if (effort) expect(rows(f.launches).every(row => row.args.includes('model_reasoning_effort="high"'))).toBe(true);
    expect(rows(f.submissions).filter(row => row.text.startsWith('original restricted task'))).toHaveLength(1);
    expect(f.messages.filter(message => message.type === 'turn_terminal' && message.turnId === 'om_access')).toHaveLength(1);
    // Initial/replacement catalogs (3) plus the two access-recovery reads.
    expect(rows(f.rpcRequests).filter(row => row.method === 'model/list')).toHaveLength(exhaustLast ? 6 : 5);
    expect(f.messages.filter(message => message.type === 'active_runtime' && message.traexAutoModelRuntime?.modelAccessRecovery?.blockedModels.length === (exhaustLast ? 3 : 2)).length).toBeGreaterThan(0);
  }, 45_000);
  it.each([0, 400])('model access restrictions also skip confirmed quota failures during the same capacity search (receipt delay %sms)', async receiptDelayMs => {
    const f = await fixture(true, 'ordered', false, undefined, false, undefined, false,
      undefined, 0, 0, false, false, { code: 'other', message: 'Model access temporarily restricted.', trigger: 'capacity',
        modelErrors: { backup: { codex_error_info: 'usage_limit_exceeded', message: 'Usage quota exhausted' } },
      }, receiptDelayMs ? { submission: 1, ms: receiptDelayMs } : undefined);
    f.child.send({ type: 'message', content: 'mixed access and quota task', turnId: 'om_access_quota' } satisfies DaemonToWorker);
    await f.wait(() => f.messages.some(message => message.type === 'turn_terminal' && message.turnId === 'om_access_quota' && message.status === 'completed'), 'mixed failure recovery complete');
    if (receiptDelayMs) expect(f.logs.join('')).toContain('after unconfirmed submit turn=om_access_quota');
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup', 'last']);
    expect(rows(f.submissions).filter(row => row.text.startsWith('mixed access and quota task'))).toHaveLength(1);
    expect(f.messages.filter(message => message.type === 'turn_terminal' && message.turnId === 'om_access_quota')).toHaveLength(1);
  }, 45_000);
  it('model access restrictions retain a queued candidate while checking for a later non-queued model', async () => {
    const f = await fixture(true, 'ordered', false, undefined, false, undefined, false,
      undefined, 0, 0, false, false, { code: 'other', message: 'Model access temporarily restricted.', trigger: 'capacity', queueModels: ['backup'] });
    f.child.send({ type: 'message', content: 'restricted then queued task', turnId: 'om_access_queue' } satisfies DaemonToWorker);
    await f.wait(() => f.messages.some(message => message.type === 'turn_terminal' && message.turnId === 'om_access_queue' && message.status === 'completed'), 'later non-queued model complete');
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup', 'last']);
    expect(rows(f.submissions).filter(row => row.text.startsWith('restricted then queued task'))).toHaveLength(1);
  }, 45_000);
  it('model access restrictions hold a genuinely queued candidate when the remaining models all queue', async () => {
    const f = await fixture(true, 'ordered', false, undefined, false, undefined, false,
      undefined, 0, 0, false, false, { code: 'other', message: 'Model access temporarily restricted.', trigger: 'capacity', queueModels: ['backup', 'last'] });
    f.child.send({ type: 'message', content: 'restricted all remaining queued', turnId: 'om_access_wait' } satisfies DaemonToWorker);
    await f.wait(() => f.messages.some(message => message.type === 'active_runtime' && message.traexAutoModelRuntime?.waitingOnFinalModel && message.model === 'last'), 'queued candidate held');
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup', 'last']);
    expect(f.messages.filter(message => message.type === 'turn_terminal' && message.turnId === 'om_access_wait')).toHaveLength(0);
    writeFileSync(f.release, '1');
    await f.wait(() => f.messages.some(message => message.type === 'turn_terminal' && message.turnId === 'om_access_wait' && message.status === 'completed'), 'held queue released');
    expect(rows(f.submissions).filter(row => row.text.startsWith('restricted all remaining queued'))).toHaveLength(1);
  }, 45_000);
  it('model access restrictions stop once when every configured model refuses access', async () => {
    const f = await fixture(true, 'ordered', false, undefined, false, undefined, false,
      undefined, 0, 0, false, false, { code: 'other', message: 'Model access temporarily restricted.', trigger: 'capacity', exhaustLast: true });
    f.child.send({ type: 'message', content: 'all access restricted', turnId: 'om_access_exhausted' } satisfies DaemonToWorker);
    await f.wait(() => f.messages.some(message => message.type === 'turn_terminal' && message.turnId === 'om_access_exhausted' && message.status === 'failed'), 'all access refusals settled');
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup', 'last']);
    expect(rows(f.submissions).filter(row => row.text.startsWith('all access restricted'))).toHaveLength(1);
    expect(f.messages.filter(message => message.type === 'turn_terminal' && message.turnId === 'om_access_exhausted')).toHaveLength(1);
  }, 45_000);});
