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

describe("TraeX auto-model current-turn continuation real Worker and PTY", () => {
  it.skipIf(!probeTmuxFunctional().ok)('does not replay original input after an approved-window host restart', async () => {
    const f = await fixture(true, 'ordered', false, undefined, true, undefined, true,
      undefined, 0, 0, false, false, undefined, undefined, undefined, false, false, true);
    const originalSend = f.child.send.bind(f.child);
    let dropped = 0;
    f.child.send = ((message: any, ...args: any[]) => {
      if (message.type === 'runtime_contract_assigned' && message.continuation?.status === 'approved') {
        dropped++; return true;
      }
      return (originalSend as any)(message, ...args);
    }) as typeof f.child.send;
    f.sendInput('original restart task', 'om_restart');
    await f.wait(() => rows(f.submissions).length === 1, 'original request submitted');
    await f.wait(() => dropped > 0, 'approved receipt deliberately lost');
    expect(rows(f.submissions)).toHaveLength(1);
    const restartedDs = { ...f.ds, session: structuredClone(f.ds.session) };
    // Gate the replacement on the OLD worker actually exiting: SIGKILL delivery
    // is not death, and racing a fixed 3s timeout could start two workers that
    // share the tmux session/contract store/submission log (Kimi R3 P2-1). On
    // timeout this throws before touching the store; the runner-level afterEach
    // cleanup reaps f.child.
    await killChildAndWaitExit(f.child, { timeoutMs: 10_000, label: 'approved-window restart old worker' });
    contractHandles.splice(contractHandles.indexOf(f.controller!.store), 1); f.controller!.store.close();
    const store = new SessionContractStore(f.options.env.SESSION_DATA_DIR, 'app_test'); contractHandles.push(store);
    const controller = new SessionController(restartedDs, store); const bootstrap = controller.bindWorker(2);
    const second = f.spawnWorker(); children.push(second);
    restartedDs.worker = second; restartedDs.workerGeneration = 2;
    const secondMessages: WorkerToDaemon[] = [];
    const secondLogs: string[] = [];
    const host = loadWorkerPoolClosure<(message: any) => Promise<void>>('handleWorkerMessage', {
      sessionController: controller, contractWorker: bootstrap.worker, ds: restartedDs, worker: second, sameWorker,
      logger: { warn: (line: string) => secondLogs.push(line), debug: () => {}, error: () => {} }, t,
      handleLegacyWorkerMessage: async () => {},
    });
    second.on('message', (raw: any) => { secondMessages.push(raw); contractEvents.push(host(raw)); });
    second.stdout?.on('data', chunk => secondLogs.push(chunk.toString()));
    second.stderr?.on('data', chunk => secondLogs.push(chunk.toString()));
    const init = { ...f.init, model: 'backup', resume: true, cliSessionId: f.nativeId, sessionContract: bootstrap };
    restartedDs.initConfig = init; second.send(init);
    async function waitSecond(predicate: () => boolean, description: string) {
      const until = Date.now() + 35_000;
      while (Date.now() < until) {
        if (predicate()) return;
        if (second.exitCode !== null || second.signalCode !== null) break;
        await new Promise(resolveWait => setTimeout(resolveWait, 50));
      }
      throw new Error(`${description}\n${secondLogs.join('')}`);
    }
    await waitSecond(() => secondMessages.some(message => message.type === 'prompt_ready'), 'reattached worker ready');
    const execution = controller.admitInput('om_restart');
    second.send({ type: 'message', content: 'original restart task', turnId: execution.turnId,
      trustedCaller: { requestLarkAppId: 'app_test', requestUserOpenId: 'ou_test', senderType: 'user' },
      sessionCommand: controller.command({ type: 'message', turnId: execution.turnId, sessionCommand: { version: 2, execution } }) });
    await waitSecond(() => rows(f.submissions).length >= 2 || secondMessages.some(message => message.type === 'turn_input_rejected'), 'duplicate rejection');
    expect(rows(f.submissions).filter(row => row.text === 'original restart task')).toHaveLength(1);
  }, 80_000);
  it.skipIf(!probeTmuxFunctional().ok)('continues an admitted execution after an exact model switch under the session contract', async () => {
    const f = await fixture(true, 'ordered', false, undefined, true, undefined, true,
      undefined, 0, 0, false, false, undefined, undefined, undefined, false, false, true);
    f.sendInput('original contract task', 'om_contract');
    await f.wait(() => rows(f.submissions).length === 1, 'original contract input');
    await f.wait(() => rows(f.launches).length === 2, 'exact model replacement');
    await f.wait(() => rows(f.submissions).length === 2, 'authorized contract continuation', 30_000);
    expect(f.hostErrors).toEqual([]);
    expect(f.messages.filter(message => message.type === 'turn_input_rejected')).toEqual([]);
    expect(rows(f.submissions)[1].text).toBe(t('worker.traex_auto_model.continue_prompt'));
    expect(rows(f.launches).slice(1).every(row => row.args[0] === 'resume' && row.args.at(-1) === f.nativeId)).toBe(true);
    await new Promise(resolveWait => setTimeout(resolveWait, 800));
    writeFileSync(f.release, 'finish');
    await f.wait(() => f.messages.some(message => message.type === 'turn_terminal'
      && message.turnId === 'om_contract' && message.status === 'completed'), 'continued execution terminal');
    const executions = f.controller!.store.executions(f.controller!.ref, 'om_contract');
    expect(executions).toHaveLength(1);
    expect(executions[0]!.phase).toBe('succeeded');
    expect(executions[0]!.runtime).toEqual(f.controller!.currentRuntime());
    f.sendInput('next contract task', 'om_contract_next');
    await f.wait(() => rows(f.submissions).length === 3, 'successor contract input');
    expect(rows(f.submissions).filter(row => row.text === 'original contract task')).toHaveLength(1);
    expect(rows(f.submissions).filter(row => row.text === t('worker.traex_auto_model.continue_prompt'))).toHaveLength(1);
    expect(rows(f.submissions).filter(row => row.text === 'next contract task')).toHaveLength(1);
    const priorMessages = f.messages.length;
    f.sendInput('original contract task', 'om_contract');
    await f.wait(() => f.messages.slice(priorMessages).some(message =>
      (message.type === 'turn_input_committed' || message.type === 'turn_input_rejected')
      && message.turnId === 'om_contract'), 'duplicate input receipt');
    expect(rows(f.submissions)).toHaveLength(3);
    expect(f.hostErrors).toEqual([]);
  }, 70_000);
  it.skipIf(!probeTmuxFunctional().ok)('holds the continuation until a late native identity earns the grant', async () => {
    // The replacement prompt is ready before its resumed rollout is open: the
    // first registration has no native proof, so the queued continuation must
    // wait and re-register instead of being refused as a duplicate.
    const f = await fixture(true, 'ordered', false, undefined, true, undefined, true,
      undefined, 0, 0, false, false, undefined, undefined, undefined, false, false, true, 2_000);
    f.sendInput('original late-proof task', 'om_late_proof');
    await f.wait(() => rows(f.submissions).length === 1, 'original late-proof input');
    await f.wait(() => rows(f.launches).length === 2, 'exact model replacement');
    await f.wait(() => rows(f.submissions).length === 2, 'continuation after late native proof', 30_000);
    expect(rows(f.submissions)[1].text).toBe(t('worker.traex_auto_model.continue_prompt'));
    expect(f.messages.filter(message => message.type === 'turn_input_rejected')).toEqual([]);
    expect(f.hostErrors).toEqual([]);
    expect(f.controller!.store.executions(f.controller!.ref, 'om_late_proof')[0]!.runtime).toEqual(f.controller!.currentRuntime());
  }, 70_000);
  // The shared teardown SIGKILLs workers and then awaits contractEvents, where
  // production handleWorkerMessage replies to the worker's last messages may
  // still be pending. Such a reply hits a dead channel; if the teardown stops
  // retiring the worker's IPC, the run fails with that unhandled error.
  it.skipIf(!probeTmuxFunctional().ok)('tolerates a host reply that lands after the teardown killed the worker', async () => {
    const f = await fixture(true, 'ordered', false, undefined, true, undefined, true,
      undefined, 0, 0, false, false, undefined, undefined, undefined, false, false, true);
    expect(f.child.exitCode).toBeNull();
    contractEvents.push(new Promise<void>(resolveReply => f.child.once('exit', () => {
      f.child.send({ type: 'runtime_binding_aborted_ack', bindingId: 'late-reply' } as DaemonToWorker);
      setTimeout(resolveReply, 50);
    })));
  }, 70_000);});
