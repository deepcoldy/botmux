import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import type { DaemonSession } from '../src/core/types.js';
import { SessionController } from '../src/core/session-controller.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import {
  flushCliLaunchNoticesForVisibleTurn,
  handleCliLaunchNoticeReport,
  type CliLaunchNoticeDeliveryHooks,
  type CliLaunchNoticeReport,
  type CliLaunchNoticeSessionState,
} from '../src/services/cli-launch-notice-delivery.js';
import { SOURCE_WORKER_LOAD_TIMEOUT_MS, spawnLoadedSourceWorker } from './helpers/source-worker-boot.js';
import { killProcessTree } from './helpers/process-tree.js';

// Real timers work on both vitest(Node) and bun test; expect.poll does not exist
// in Bun's vitest compatibility layer. The caller supplies the functional budget.
async function waitFor(probe: () => boolean, description: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (probe()) return;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${description}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

async function withOpenCodeWorker(
  cliVersion: string,
  initialTurnId: 'om_visible' | 'om_silent',
  run: (harness: {
    launches: () => string[][];
    delivered: CliLaunchNoticeReport[];
    acknowledged: string[];
    admissions: Array<{ kind: string; reason?: string; executionPhase?: string; hasRuntime?: boolean }>;
    messages: WorkerToDaemon[];
    send: (message: DaemonToWorker) => void;
    wait: (probe: () => boolean, description: string, timeoutMs?: number) => Promise<void>;
  }) => Promise<void>,
  options: { sessionContract?: boolean; initDispatchAttempt?: number; crashFirstLaunch?: boolean } = {},
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'botmux-opencode-notice-'));
  const data = join(root, 'data');
  const cli = join(root, 'opencode');
  const launched = join(root, 'argv.json');
  mkdirSync(data);
  writeFileSync(cli, `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(launched)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write('OpenCode ready\\n');
if (${JSON.stringify(options.crashFirstLaunch === true)}
  && fs.readFileSync(${JSON.stringify(launched)}, 'utf8').trim().split('\\n').length === 1) process.exit(1);
setInterval(() => {}, 1000);
`, { mode: 0o755 });
  const backendType = options.crashFirstLaunch && process.env.BOTMUX_HC_TEST_BIN ? 'hc' : 'tmux';
  const { child, loaded } = spawnLoadedSourceWorker({
    cwd: resolve('.'), env: { ...process.env, HOME: root, SESSION_DATA_DIR: data },
    runtime: backendType === 'hc' ? 'bun' : 'node',
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const contract = options.sessionContract ? (() => {
    const store = new SessionContractStore(data, 'app_test');
    const daemon = {
      larkAppId: 'app_test', chatId: 'oc_test',
      session: { sessionId: 'opencode-notice', status: 'active' },
    } as DaemonSession;
    const controller = new SessionController(daemon, store);
    const bootstrap = controller.bindWorker(1);
    const restartAttemptId = controller.prepareWorkerStart();
    const execution = controller.admitInput(initialTurnId);
    return { store, controller, bootstrap, restartAttemptId, execution };
  })() : undefined;
  const messages: WorkerToDaemon[] = [];
  const delivered: CliLaunchNoticeReport[] = [];
  const acknowledged: string[] = [];
  const admissions: Array<{ kind: string; reason?: string }> = [];
  const daemonSession: CliLaunchNoticeSessionState = {};
  const harnessErrors: unknown[] = [];
  const hooks: CliLaunchNoticeDeliveryHooks = {
    onAttention: () => {},
    deliver: async report => { delivered.push(report); },
    acknowledge: key => {
      acknowledged.push(key);
      child.send({ type: 'cli_launch_notice_ack', key } satisfies DaemonToWorker);
    },
    log: () => {},
  };
  const track = (promise: Promise<void>): void => { void promise.catch(error => harnessErrors.push(error)); };
  const admitLaunchReport = (msg: Extract<WorkerToDaemon, { type: 'user_notify' }>): void => {
    if (!msg.cliLaunchNotice || typeof msg.message !== 'string') return;
    if (contract) {
      const scopedExecution = msg.sessionContract?.scope.execution;
      const executionPhase = scopedExecution
        ? contract.store.execution(contract.controller.ref, scopedExecution.executionId)?.phase : undefined;
      const hasRuntime = !!msg.sessionContract?.scope.runtime;
      const admission = contract.controller.ingest(msg, contract.bootstrap.worker);
      admissions.push({
        kind: admission.kind,
        ...('reason' in admission ? { reason: admission.reason } : {}),
        ...(executionPhase ? { executionPhase } : {}), hasRuntime,
      });
      if (admission.kind === 'defer') return;
      if (admission.kind === 'reject') {
        harnessErrors.push(new Error(`launch notice rejected: ${admission.reason}`));
        return;
      }
    }
    track(handleCliLaunchNoticeReport({
      ds: daemonSession,
      report: {
        ...msg.cliLaunchNotice,
        message: msg.message,
        ...(msg.turnId !== undefined ? { turnId: msg.turnId } : {}),
        ...(msg.dispatchAttempt !== undefined ? { dispatchAttempt: msg.dispatchAttempt } : {}),
      },
      auxUiSuppressed: msg.turnId === 'om_silent',
      hooks,
    }));
  };
  child.on('message', raw => {
    const msg = raw as WorkerToDaemon;
    messages.push(msg);
    if (contract && msg.type === 'runtime_binding_started') {
      contract.controller.reserveBinding(msg.bindingId, contract.bootstrap.worker);
      const reservation = contract.store.binding(contract.controller.ref, msg.bindingId)!;
      child.send({
        type: 'runtime_contract_reserved', bindingId: msg.bindingId, runtime: reservation.ref, mayStart: true,
      } satisfies DaemonToWorker);
      return;
    }
    if (contract && msg.type === 'runtime_binding') {
      const runtime = contract.controller.bindRuntime(msg.bindingId, contract.bootstrap.worker, msg.identity, msg.operationId);
      child.send({
        type: 'runtime_contract_assigned', bindingId: msg.bindingId, runtime: runtime.ref,
        mayExecute: runtime.phase !== 'retiring',
        executions: contract.store.executions(contract.controller.ref)
          .filter(value => value.runtime?.runtimeId === runtime.ref.runtimeId).map(value => value.ref),
        admissionStates: contract.store.executions(contract.controller.ref).map(({ ref, runtime, phase }) => ({ ref, runtime, phase })),
      } satisfies DaemonToWorker);
      // Match the production binding path: deferred events are re-admitted only
      // after the runtime and reverse assignment have both been established.
      for (const pending of contract.store.deferredEvents<WorkerToDaemon>(contract.controller.ref, msg.bindingId)) {
        if (pending.type === 'user_notify') admitLaunchReport(pending);
      }
      return;
    }
    if (msg.type === 'user_notify') admitLaunchReport(msg);
    if (msg.type === 'turn_input_received' && msg.turnId !== 'om_silent') {
      track(flushCliLaunchNoticesForVisibleTurn({ ds: daemonSession, turnId: msg.turnId, hooks }));
    }
  });
  const launches = (): string[][] => {
    if (!existsSync(launched)) return [];
    const text = readFileSync(launched, 'utf8');
    return text ? text.trimEnd().split('\n').map(line => JSON.parse(line)) : [];
  };
  const wait = (probe: () => boolean, description: string, timeoutMs?: number): Promise<void> => waitFor(() => {
    if (harnessErrors.length) throw harnessErrors[0];
    return probe();
  }, description, timeoutMs);
  try {
    await loaded;
    child.send({
      type: 'init', sessionId: 'opencode-notice', chatId: 'oc_test', rootMessageId: 'om_root',
      larkAppId: 'app_test', larkAppSecret: 'test', workingDir: root, backendType,
      cliId: 'opencode', cliVersion, cliPathOverride: cli, turnId: initialTurnId,
      ...(options.initDispatchAttempt !== undefined ? { dispatchAttempt: options.initDispatchAttempt } : {}),
      ...(contract ? {
        prompt: 'opening task', restartAttemptId: contract.restartAttemptId,
        sessionContract: contract.bootstrap,
        sessionCommand: { version: 2 as const, execution: contract.execution },
      } : { prompt: '' }),
    } satisfies DaemonToWorker);
    await run({
      launches, delivered, acknowledged, admissions, messages, wait,
      send: message => { child.send(message); },
    });
    expect(harnessErrors).toEqual([]);
  } finally {
    try {
      await killProcessTree(child);
    } finally {
      contract?.store.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
}

const ready = (messages: WorkerToDaemon[]): boolean => messages.some(msg => msg.type === 'ready');
const restartSettled = (messages: WorkerToDaemon[], attemptId: string): boolean => messages.some(msg =>
  msg.type === 'restart_result' && msg.attemptId === attemptId && msg.status === 'succeeded');

// Loading has its own 30s bound. The remaining 60s covers the 10s initial
// launch, 15s restart, visible-turn flush, IPC barriers and process cleanup.
const TEST_TIMEOUT_MS = SOURCE_WORKER_LOAD_TIMEOUT_MS + 60_000;

it('delivers one old-version notice across a visible in-worker restart', async () => {
  await withOpenCodeWorker('1.17.11', 'om_visible', async h => {
    await h.wait(() => h.launches().length >= 1 && ready(h.messages), 'initial launch and ready barrier');
    expect(h.launches()).toHaveLength(1);
    expect(h.launches()[0]).not.toContain('--auto');
    await h.wait(() => h.delivered.length === 1, 'first visible notification IPC');
    expect(h.delivered[0]!.message).toMatch(/终端|terminal/i);
    expect(h.delivered[0]!.message).toContain('1.17.11');
    expect(h.delivered[0]!.message).toContain('1.17.12');
    // The real worker forwards the init dispatch attempt on the structured report
    // so the daemon can classify attempt-scoped suppressed replay/meeting turns.
    const launchReport = h.messages.find(msg => msg.type === 'user_notify' && msg.cliLaunchNotice);
    expect(launchReport?.dispatchAttempt).toBe(7);

    h.send({ type: 'restart', reason: 'operator', attemptId: 'restart-visible' });
    await h.wait(() => h.launches().length >= 2 && restartSettled(h.messages, 'restart-visible'),
      'second launch and restart_result barrier', 15_000);
    expect(h.launches()).toHaveLength(2);
    expect(h.launches()[1]).not.toContain('--auto');
    expect(h.delivered).toHaveLength(1);
  }, { initDispatchAttempt: 7 });
}, TEST_TIMEOUT_MS);

it('uses --auto without a launch notice on a supported version', async () => {
  await withOpenCodeWorker('1.17.12', 'om_visible', async h => {
    await h.wait(() => h.launches().length >= 1 && ready(h.messages), 'supported launch and ready barrier');
    expect(h.launches()).toHaveLength(1);
    expect(h.launches()[0]).toContain('--auto');
    expect(h.messages.find(msg => msg.type === 'cli_launch_notice_resolved')).toMatchObject({
      cliLaunchNotice: {
        kind: 'opencode_auto_needs_newer_cli', flag: '--auto', version: '1.17.12', pendingKeys: [],
      },
      turnId: 'om_visible',
    });
    expect(h.delivered).toEqual([]);
    expect(h.messages.filter(msg => msg.type === 'user_notify'
      && typeof msg.message === 'string' && msg.message.includes('--auto'))).toEqual([]);
  });
}, TEST_TIMEOUT_MS);

it('retains a silent launch notice for a visible turn and still dedups its restart', async () => {
  await withOpenCodeWorker('1.17.11', 'om_silent', async h => {
    await h.wait(() => h.launches().length >= 1 && ready(h.messages), 'silent launch and ready barrier');
    expect(h.launches()[0]).not.toContain('--auto');
    expect(h.delivered).toEqual([]);

    // No restart/buildArgs occurs here: the visible input receipt itself must
    // flush the daemon-pending notice, exactly once.
    h.send({ type: 'message', content: 'visible follow-up', turnId: 'om_visible' });
    await h.wait(() => h.delivered.length === 1, 'visible receipt flushing the silent launch notice');
    expect(h.launches()).toHaveLength(1);
    expect(h.delivered[0]).toMatchObject({ turnId: 'om_visible' });
    expect(h.delivered[0]!.message).toContain('1.17.12');

    h.send({ type: 'restart', reason: 'operator', attemptId: 'restart-after-silent' });
    await h.wait(() => h.launches().length >= 2 && restartSettled(h.messages, 'restart-after-silent'),
      'post-visible restart_result barrier', 15_000);
    expect(h.launches()).toHaveLength(2);
    expect(h.launches()[1]).not.toContain('--auto');
    expect(h.delivered).toHaveLength(1);
  });
}, TEST_TIMEOUT_MS);

it('keeps a suppressed replay pending across restart without visible input', async () => {
  await withOpenCodeWorker('1.17.11', 'om_silent', async h => {
    const reports = () => h.messages.filter(msg => msg.type === 'user_notify'
      && msg.cliLaunchNotice && typeof msg.message === 'string');
    await h.wait(() => h.launches().length >= 1 && reports().length === 1 && ready(h.messages),
      'first suppressed replay launch');
    expect(reports()[0]).toMatchObject({ turnId: 'om_silent', dispatchAttempt: 1 });
    expect(h.delivered).toEqual([]);
    expect(h.acknowledged).toEqual([]);

    h.send({ type: 'restart', reason: 'operator', attemptId: 'restart-suppressed-replay' });
    await h.wait(() => h.launches().length >= 2 && reports().length >= 2
      && restartSettled(h.messages, 'restart-suppressed-replay'),
    'restart without a visible input and its result barrier', 15_000);
    expect(reports()[1]).toMatchObject({ turnId: 'om_silent', dispatchAttempt: 1 });
    expect(h.delivered).toEqual([]);
    expect(h.acknowledged).toEqual([]);

    h.send({ type: 'message', content: 'visible after replay restart', turnId: 'om_visible' });
    await h.wait(() => h.delivered.length === 1 && h.acknowledged.length === 1,
      'visible receipt flushing the replay notice exactly once');
    expect(h.delivered[0]).toMatchObject({ turnId: 'om_visible' });
  }, { initDispatchAttempt: 1 });
}, TEST_TIMEOUT_MS);

it.skipIf(!process.env.BOTMUX_HC_TEST_BIN)('preserves suppressed replay attribution across a crash respawn', async () => {
  await withOpenCodeWorker('1.17.11', 'om_silent', async h => {
    const reports = () => h.messages.filter(msg => msg.type === 'user_notify'
      && msg.cliLaunchNotice && typeof msg.message === 'string');
    await h.wait(() => h.launches().length >= 1 && reports().length === 1
      && h.messages.some(msg => msg.type === 'claude_exit'), 'first replay CLI exit');
    expect(reports()[0]).toMatchObject({ turnId: 'om_silent', dispatchAttempt: 1 });
    expect(h.delivered).toEqual([]);
    expect(h.acknowledged).toEqual([]);

    // The daemon's crash recovery reaches the same restart funnel after the
    // worker exit handler has already cleared live capture identity.
    h.send({ type: 'restart', reason: 'cli_crash', attemptId: 'restart-after-crash' });
    await h.wait(() => h.launches().length >= 2 && reports().length >= 2
      && restartSettled(h.messages, 'restart-after-crash'),
    'crash respawn and its result barrier', 15_000);
    expect(reports()[1]).toMatchObject({ turnId: 'om_silent', dispatchAttempt: 1 });
    expect(h.delivered).toEqual([]);
    expect(h.acknowledged).toEqual([]);

    h.send({ type: 'message', content: 'visible after crash recovery', turnId: 'om_visible' });
    await h.wait(() => h.delivered.length === 1 && h.acknowledged.length === 1,
      'visible receipt after crash recovery');
    expect(h.delivered[0]).toMatchObject({ turnId: 'om_visible' });
  }, { initDispatchAttempt: 1, crashFirstLaunch: true });
}, TEST_TIMEOUT_MS);

it('passes the opening-turn session-contract queued-execution path before delivery and ACK', async () => {
  await withOpenCodeWorker('1.17.11', 'om_visible', async h => {
    await h.wait(() => h.launches().length >= 1 && h.delivered.length === 1
      && h.acknowledged.length === 1 && ready(h.messages),
    'contract admission, visible delivery, ACK and ready barrier', 15_000);
    expect(h.launches()[0]).not.toContain('--auto');
    expect(h.launches()[0]).toContain('--prompt');
    // The per-spawn opening-attempt correlation marker may suffix the prompt;
    // the logical opening task must still be present in the --prompt value.
    const openingArgv = h.launches()[0]!;
    const openingPrompt = openingArgv[openingArgv.indexOf('--prompt') + 1] ?? '';
    expect(openingPrompt).toContain('opening task');
    // Worker-scoping may admit immediately or defer until binding; both are
    // valid, but the opening execution is still queued and no runtime is claimed.
    expect(h.admissions[0]).toMatchObject({ executionPhase: 'queued', hasRuntime: false });
    expect(['defer', 'worker']).toContain(h.admissions[0]?.kind);
    expect(h.admissions.some(admission => admission.kind === 'worker')).toBe(true);
    expect(h.admissions.every(admission => admission.kind !== 'reject')).toBe(true);
    expect(h.delivered[0]!.message).toContain('1.17.12');
  }, { sessionContract: true });
}, TEST_TIMEOUT_MS);
