import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as nodeFs from 'node:fs';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { TmuxBackend } from '../src/adapters/backend/tmux-backend.js';
import { tmuxSocketPathIn } from '../src/adapters/backend/tmux-socket-root.js';
import { config } from '../src/config.js';
import * as botRegistry from '../src/bot-registry.js';
import * as workerBudget from '../src/core/worker-budget.js';
import * as workerPool from '../src/core/worker-pool.js';
import * as idleSweeper from '../src/core/idle-worker-sweeper.js';
import { __testOnly_resetBytedcliWorkerRetirement } from '../src/core/bytedcli-worker-retirement.js';
import { setLarkAppId, startIpcServer, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import * as sessionStore from '../src/services/session-store.js';
import * as asyncTriggerStore from '../src/services/async-trigger-store.js';
import * as idempotencyStore from '../src/services/idempotency-store.js';
import * as groupsStore from '../src/services/groups-store.js';
import { outputDeliveryJournal } from '../src/services/output-delivery-journal.js';
import {
  acquireDeviceIsolationFreeze,
  releaseDeviceIsolationFreeze,
  resetDeviceIsolationActivationForTest,
} from '../src/core/device-isolation-activation.js';
import {
  convergeIdempotentAsyncTurnOnWorkerExit,
  reconcileIdempotencyLeasesOnBoot,
} from '../src/core/trigger-session.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import * as processIdentity from '../src/utils/process-identity.js';
import { hasOnlyInFlightOpeningAdmission } from '../src/core/opening-route.js';
import { MissingWorkingDirError } from '../src/core/working-dir-recovery.js';
import type { NativeStatusRelayWitness } from '../src/types.js';

const app = 'local_admission_test';
const gib = 1024 ** 3;
const dataDir = config.session.dataDir;
let root: string | undefined;
let handle: IpcServerHandle | undefined;
let journal: ReturnType<typeof outputDeliveryJournal> | undefined;

afterEach(async () => {
  resetDeviceIsolationActivationForTest();
  await handle?.close();
  workerPool.__testOnly_setWorkerSpawner();
  workerPool.__testOnly_setSuspendBackingVerifier();
  workerPool.setActiveSessionsRegistry(undefined);
  setLarkAppId('');
  sessionStore.init(app);
  config.session.dataDir = dataDir;
  journal?.close();
  journal = undefined;
  if (root) rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function startFixture(cliId: 'claude-code' | 'codex' = 'claude-code', apiOnly = true) {
  root = mkdtempSync(join(dataDir, 'trigger-admission-'));
  config.session.dataDir = root;
  sessionStore.init(app);
  vi.spyOn(botRegistry, 'getBot').mockReturnValue({ config: {
    apiOnly, cliId, larkAppId: app, larkAppSecret: '', defaultWorkingDir: root,
  }, botName: 'Offline', botOpenId: 'ou_bench' } as ReturnType<typeof botRegistry.getBot>);
  const onMemoryAdmissionBlocked = vi.fn();
  const suppressedReply = vi.fn(async () => '');
  const closeSession = vi.fn();
  const onWorkerGenerationRetired = vi.fn(async () => {});
  const registry = new Map<string, DaemonSession>();
  workerPool.initWorkerPool({ larkAppId: app, onMemoryAdmissionBlocked, sessionReply: suppressedReply,
    getSessionWorkingDir: () => root!, getActiveCount: () => 0, closeSession, onWorkerGenerationRetired });
  workerPool.setActiveSessionsRegistry(registry);
  setLarkAppId(app);
  handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true, coreOnlyPublicRoutes: true });
  const endpoint = `http://127.0.0.1:${handle.port}`;
  const post = async (key?: string, sessionId?: string, chatId?: string, extraOptions: Record<string, unknown> = {}) => {
    const request = { source: { type: 'webhook' }, target: { kind: 'turn', botId: app, ...(sessionId ? { sessionId } : {}), ...(chatId ? { chatId } : {}) }, instruction: 'Run the offline acceptance test',
      envelope: { format: 'text', sourceName: 'repro', trusted: false }, options: { asyncReturnSessionId: true, ...extraOptions,
        ...(key ? sessionId ? { turnIdempotencyKey: key } : { idempotencyKey: key } : {}) } };
    const response = await fetch(endpoint + '/api/trigger', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) });
    return { status: response.status, body: await response.json() };
  };
  const poll = async (sessionId: string, triggerId: string) => {
    const response = await fetch(`${endpoint}/api/sessions/${sessionId}/trigger-result?triggerId=${triggerId}`);
    return { status: response.status, body: await response.json() };
  };
  return { onMemoryAdmissionBlocked, suppressedReply, closeSession, onWorkerGenerationRetired, registry, post, poll };
}

function memoryAvailable(availableMiB: number) {
  return workerBudget.evaluateWorkerAdmission({
    totalMemoryBytes: 16 * gib, availableMemoryBytes: availableMiB * 2 ** 20,
    totalMemorySource: 'host', availableMemorySource: 'host', memoryFullAvg10Source: 'host', warnings: [],
  });
}

function fakeWorker() {
  const child = Object.assign(new EventEmitter(), { killed: false, connected: true, exitCode: null, signalCode: null,
    stdout: new EventEmitter(), stderr: new EventEmitter(), send: vi.fn(() => true), kill: vi.fn(() => true) });
  return child as unknown as ChildProcess;
}

it.each([
  'retained_activation_head',
  'buffered_followup',
  'protected_ledger_control',
] as const)('keeps an existing owner ahead of an in-flight HTTP sibling: %s', async kind => {
  const { post } = await startFixture();
  const spawn = vi.fn(() => fakeWorker());
  workerPool.__testOnly_setWorkerSpawner(spawn);
  const checkAdmission = vi.spyOn(workerBudget, 'checkWorkerAdmission')
    .mockReturnValueOnce(memoryAvailable(3900))
    .mockReturnValue(memoryAvailable(8192));
  let releaseReclaim!: () => void;
  const reclaim = vi.spyOn(idleSweeper, 'reclaimIdleWorkersForAdmissionAfterTurnDrain')
    .mockImplementation(() => new Promise(resolve => { releaseReclaim = () => resolve([]); }));
  const opening = await post(`existing-owner-a-${kind}`);
  const { sessionId } = opening.body.target;
  await vi.waitFor(() => expect(reclaim).toHaveBeenCalledOnce());
  const ds = workerPool.findActiveBySessionId(sessionId)!;
  if (kind === 'retained_activation_head') {
    ds.session.queuedActivationInput = { content: 'RETAINED_HEAD' };
    ds.session.queuedActivationTurnId = 'om_retained_head';
    ds.session.queuedActivationToken = 'retained-token';
  } else if (kind === 'buffered_followup') {
    ds.pendingFollowUps = ['BUFFERED_FOLLOWER'];
  } else {
    ds.session.codexAppDispatchLedger = [{ state: 'accepted', dispatchId: 'd1', turnId: 't1' } as any];
  }
  const onlyInFlight = hasOnlyInFlightOpeningAdmission(ds);
  let sibling: Awaited<ReturnType<typeof post>>;
  let siblingSpawnCalls = 0;
  try {
    sibling = await post(`existing-owner-b-${kind}`, sessionId);
    siblingSpawnCalls = spawn.mock.calls.length;
    expect(sibling.body).toMatchObject({ ok: false, errorCode: 'session_not_runnable' });
    expect(siblingSpawnCalls).toBe(0);
    expect(onlyInFlight).toBe(kind === 'protected_ledger_control');
  } finally {
    const admissionCallsBeforeRelease = checkAdmission.mock.calls.length;
    releaseReclaim();
    // Drain the shared marginal episode even when an assertion regresses. The
    // rejected sibling performs no check, but a bypassed sibling may already
    // have contributed one, so compare against the count at this exact boundary.
    await vi.waitFor(() => expect(checkAdmission.mock.calls.length)
      .toBeGreaterThan(admissionCallsBeforeRelease), { timeout: 3500 });
  }
});

it.each([
  ['negative membership', { code: 0, data: { is_in_chat: false } }, 403, 'bot_not_in_chat'],
  ['missing membership', { code: 0, data: {} }, 503, 'bot_chat_membership_unverified'],
  ['token HTTP 403', new Error('HTTP 403'), 503, 'bot_chat_membership_unverified'],
  ['upstream HTTP 429', new Error('HTTP 429'), 503, 'bot_chat_membership_unverified'],
  ['timeout', new Error('ETIMEDOUT'), 503, 'bot_chat_membership_unverified'],
] as const)('rejects %s before dispatching a real-chat trigger', async (_name, reply, status, errorCode) => {
  const { registry, post, suppressedReply } = await startFixture('claude-code', false);
  const request = reply instanceof Error ? vi.fn().mockRejectedValue(reply) : vi.fn().mockResolvedValue(reply);
  vi.spyOn(botRegistry, 'getBotClient').mockReturnValue({ request } as unknown as ReturnType<typeof botRegistry.getBotClient>);
  const spawn = vi.fn(() => fakeWorker());
  workerPool.__testOnly_setWorkerSpawner(spawn);
  const createSession = vi.spyOn(sessionStore, 'createSession');

  expect(await post(undefined, undefined, 'oc_membership_fixture')).toMatchObject({
    status, body: { ok: false, errorCode },
  });
  expect(request).toHaveBeenCalledOnce();
  expect(createSession).not.toHaveBeenCalled();
  expect(registry.size).toBe(0);
  expect(spawn).not.toHaveBeenCalled();
  expect(suppressedReply).not.toHaveBeenCalled();
});

it.each([
  { cliId: 'claude-code', tier: 'hard', keyed: true, available: 1024, expectedReads: 1, storageFails: false },
  { cliId: 'claude-code', tier: 'hard', keyed: false, available: 1024, expectedReads: 1, storageFails: false },
  { cliId: 'claude-code', tier: 'marginal', keyed: true, available: 3900, expectedReads: 2, storageFails: false },
  { cliId: 'claude-code', tier: 'hard', keyed: true, available: 1024, expectedReads: 1, storageFails: true },
  { cliId: 'claude-code', tier: 'marginal', keyed: false, available: 3900, expectedReads: 2, storageFails: true },
  { cliId: 'codex', tier: 'hard', keyed: true, available: 1024, expectedReads: 1, storageFails: false },
] as const)('fresh $cliId $tier memory rejection (keyed=$keyed, unavailable store=$storageFails)', async ({ cliId, tier, keyed, available, expectedReads, storageFails }) => {
  const { onMemoryAdmissionBlocked, suppressedReply, registry, post, poll } = await startFixture(cliId);
  if (!keyed && tier === 'hard') {
    vi.stubEnv('BOTMUX_FINAL_OUTPUT_HANDOFF', '1');
    journal = outputDeliveryJournal(root!, app);
  }
  const pressure = memoryAvailable(available);
  expect(workerBudget.tierWorkerAdmission(pressure)).toBe(tier);
  const checkAdmission = vi.spyOn(workerBudget, 'checkWorkerAdmission').mockReturnValue(pressure);
  const failingStore = storageFails
    ? vi.spyOn(asyncTriggerStore, 'recordTerminalFailureStrict').mockImplementation(() => { throw new Error('fixture storage unavailable'); })
    : undefined;
  const key = keyed ? 'memory-blocked-key' : undefined;
  const accepted = await post(key);
  const { sessionId } = accepted.body.target;
  const { triggerId } = accepted.body;
  const failure = { state: 'failed', triggerId, terminalErrorCode: 'host_memory_admission_rejected' };
  const precondition = { status: 500, body: { errorCode: 'trigger_failed', triggerId } };
  const read = () => poll(sessionId, triggerId);
  if (tier === 'marginal') {
    expect(accepted).toMatchObject({ status: 200, body: { action: 'queued' } });
    expect(onMemoryAdmissionBlocked).not.toHaveBeenCalled();
    expect(await read()).toMatchObject({ status: 200, body: { state: 'running', triggerId } });
    if (key) expect(await post(key)).toMatchObject({ status: 200, body: { action: 'queued', triggerId, idempotent: true } });
  } else if (storageFails) {
    expect(accepted).toMatchObject(precondition);
    expect(accepted.body.state).toBeUndefined();
  } else {
    expect(accepted).toMatchObject({ status: 200, body: { ok: false, ...failure } });
  }
  await vi.waitFor(() => expect(onMemoryAdmissionBlocked).toHaveBeenCalledOnce(), { timeout: 3500 });
  expect(checkAdmission).toHaveBeenCalledTimes(expectedReads);
  expect(onMemoryAdmissionBlocked.mock.calls[0][0].session.sessionId).toBe(sessionId);
  expect(suppressedReply).toHaveBeenCalledWith(expect.any(String), expect.any(String), 'text', app, triggerId, { sourceSessionId: sessionId });
  expect(workerPool.findActiveBySessionId(sessionId)?.worker).toBeNull();
  expect(sessionStore.getOwnedSession(sessionId)?.status).toBe('active');
  const durable = () => asyncTriggerStore.lookup(sessionId, triggerId)?.result.status;
  if (failingStore) {
    expect(durable()).toBe('pending');
    const unavailable = await read();
    expect(unavailable).toMatchObject(precondition);
    expect(unavailable.body.state).toBeUndefined();
    if (key) expect(await post(key)).toMatchObject(precondition);
    failingStore.mockRestore();
  }
  expect(await read()).toMatchObject({ status: 200, body: { ok: true, ...failure } });
  expect(durable()).toBe('failed');
  if (journal) {
    expect(journal.sink(sessionId, triggerId)).toEqual({ kind: 'http', mode: 'async' });
    expect(journal.forTurn(sessionId, triggerId)).toEqual([]);
    expect(journal.hasUnsettled(sessionId)).toBe(false);
  }
  if (key) {
    expect(idempotencyStore.lookup(app, key)?.state).toBe('attempting');
    expect(await post(key)).toMatchObject({ status: 200, body: { ok: false, ...failure, idempotent: true } });
    expect(checkAdmission).toHaveBeenCalledTimes(expectedReads);
  }
  registry.clear();
  expect(await read()).toMatchObject({ status: 200, body: failure });
  if (key) expect(await post(key)).toMatchObject({ status: 200, body: { ...failure, idempotent: true } });
});

it.each([false, true].flatMap(keyed => [false, true].map(strictWriteFails => ({ keyed, strictWriteFails }))))(
  'fresh async missing-directory terminal is durable (keyed=$keyed, strictWriteFails=$strictWriteFails)',
  async ({ keyed, strictWriteFails }) => {
    const { post, poll } = await startFixture();
    const spawn = vi.fn(() => { throw new Error('missing-directory setup reached the worker spawner'); });
    workerPool.__testOnly_setWorkerSpawner(spawn);
    const createSession = vi.spyOn(sessionStore, 'createSession');
    const writeFailure = strictWriteFails
      ? vi.spyOn(asyncTriggerStore, 'recordFailedStrict').mockImplementation(() => { throw new Error('strict result store unavailable'); })
      : undefined;
    const dataRoot = root!;
    root = join(dataRoot, 'deleted-working-directory');
    try {
      const key = keyed ? 'missing-directory-terminal-key' : undefined;
      const opened = await post(key);
      const sessionId = opened.body.target.sessionId as string;
      const triggerId = opened.body.triggerId as string;
      expect(triggerId).toEqual(expect.any(String));
      expect(sessionStore.getOwnedSession(sessionId)?.status).toBe('active');
      expect(asyncTriggerStore.lookup(sessionId, triggerId)?.result.status)
        .toBe(strictWriteFails ? 'pending' : 'failed');

      if (strictWriteFails) {
        expect(opened).toMatchObject({ status: 500, body: { ok: false, errorCode: 'trigger_failed', triggerId } });
        expect(opened.body.state).toBeUndefined();
        const pollDuringFault = await poll(sessionId, triggerId);
        expect(pollDuringFault).toMatchObject({
          status: 500,
          body: { ok: false, errorCode: 'trigger_failed', triggerId },
        });
        expect(pollDuringFault.body.state).toBeUndefined();
        if (keyed) {
          const retryDuringFault = await post(key);
          expect(retryDuringFault).toMatchObject({
            status: 500,
            body: { ok: false, errorCode: 'trigger_failed', triggerId, idempotent: true },
          });
          expect(retryDuringFault.body.state).toBeUndefined();
        }
        writeFailure.mockRestore();
      } else {
        expect(opened).toMatchObject({ status: 200, body: { ok: false, state: 'failed', errorCode: 'no_output', triggerId } });
      }

      // Recovery must settle the SAME trigger without dispatching another turn.
      expect(await poll(sessionId, triggerId)).toMatchObject({
        status: 200,
        body: { ok: true, state: 'failed', errorCode: 'no_output', triggerId },
      });
      expect(asyncTriggerStore.lookup(sessionId, triggerId)?.result.status).toBe('failed');
      if (keyed) {
        expect(await post(key)).toMatchObject({
          status: 200,
          body: { ok: false, state: 'failed', errorCode: 'no_output', triggerId, idempotent: true },
        });
      }
      expect(createSession).toHaveBeenCalledTimes(1);
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      root = dataRoot;
      writeFailure?.mockRestore();
    }
  },
);

it('reuses a late completed result when a keyed terminal convergence is retried', async () => {
  const { post, poll } = await startFixture();
  vi.spyOn(workerPool, 'forkWorker').mockImplementationOnce(() => {
    throw new MissingWorkingDirError(root!);
  });
  const terminalWrite = vi.spyOn(asyncTriggerStore, 'recordFailedStrict').mockImplementation(() => {
    throw new Error('fixture terminal write failed');
  });
  const first = await post('keyed-missing-dir-late-completion');
  const sessionId = first.body.target.sessionId as string;
  const triggerId = first.body.triggerId as string;
  expect(first.body.state).toBeUndefined();
  terminalWrite.mockRestore();
  asyncTriggerStore.recordCompleted(sessionId, triggerId, 'LATE_COMPLETED', Date.now(), app);

  const retry = await post('keyed-missing-dir-late-completion');
  expect(retry.body).toMatchObject({ ok: true, action: 'queued', idempotent: true });
  expect((await poll(sessionId, triggerId)).body).toMatchObject({
    ok: true, state: 'completed', output: { content: 'LATE_COMPLETED' },
  });
});

it.each([false, true])('a marginal retry with healthy memory converges cleanly without a host-memory terminal (launch error=%s)', async launchError => {
  const { onMemoryAdmissionBlocked, registry, post, poll } = await startFixture();
  const child = fakeWorker();
  const spawn = vi.fn(() => {
    if (launchError) throw new Error('unrelated fixture launch failure');
    return child;
  });
  workerPool.__testOnly_setWorkerSpawner(spawn);
  vi.spyOn(workerBudget, 'checkWorkerAdmission').mockReturnValueOnce(memoryAvailable(3900)).mockReturnValue(memoryAvailable(8192));
  const opening = await post('deferred-key');
  const { sessionId } = opening.body.target;
  const { triggerId } = opening.body;
  expect(opening).toMatchObject({ status: 200, body: { action: 'queued' } });
  expect(await post('deferred-key')).toMatchObject({ status: 200, body: { action: 'queued', triggerId, idempotent: true } });
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce(), { timeout: 3500 });
  if (launchError) {
    await vi.waitFor(async () => {
      const read = await poll(sessionId, triggerId);
      expect(read).toMatchObject({ status: 200, body: { ok: true, state: 'failed', triggerId, errorCode: 'no_output' } });
      expect(read.body.terminalErrorCode).toBeUndefined();
    }, { timeout: 3500 });
    expect(workerPool.findActiveBySessionId(sessionId)?.worker).toBeNull();
    const persisted = asyncTriggerStore.lookup(sessionId, triggerId);
    expect(persisted?.result).toMatchObject({ status: 'failed', errorCode: 'no_output', reason: 'dispatch_unknown' });
    expect(persisted?.result.terminalErrorCode).toBeUndefined();
    const retry = await post('deferred-key');
    expect(retry).toMatchObject({ status: 200, body: { ok: false, state: 'failed', triggerId, errorCode: 'no_output', idempotent: true } });
    expect(retry.body.terminalErrorCode).toBeUndefined();
    expect(spawn).toHaveBeenCalledOnce();
    registry.clear();
    const postRestartPoll = await poll(sessionId, triggerId);
    expect(postRestartPoll).toMatchObject({ status: 200, body: { ok: true, state: 'failed', triggerId, errorCode: 'no_output' } });
    expect(postRestartPoll.body.terminalErrorCode).toBeUndefined();
    const postRestartRetry = await post('deferred-key');
    expect(postRestartRetry).toMatchObject({ status: 200, body: { ok: false, state: 'failed', triggerId, errorCode: 'no_output', idempotent: true } });
    expect(postRestartRetry.body.terminalErrorCode).toBeUndefined();
  } else {
    expect(asyncTriggerStore.lookup(sessionId, triggerId)?.result.status).toBe('pending');
    expect(await poll(sessionId, triggerId)).toMatchObject({ status: 200, body: { state: 'running' } });
    expect(onMemoryAdmissionBlocked).not.toHaveBeenCalled();
    const ds = workerPool.findActiveBySessionId(sessionId)!;
    expect(ds.worker).toBe(child);
    expect(ds.asyncTriggerResults?.get(triggerId)?.awaitingWorkerAdmission).toBeUndefined();
    workerPool.__testOnly_deliverFinalOutput(ds, { type: 'final_output', content: 'DONE', lastUuid: triggerId, turnId: triggerId }, 'test', 0);
    expect(await poll(sessionId, triggerId)).toMatchObject({ status: 200, body: { state: 'completed', output: { content: 'DONE' } } });
  }
});

it('records, per turn, whether the gateway that dispatched it shows its asks', async () => {
  // A WeCom task declares it (options.nativeGatewayShowsAsks); a DingTalk turn
  // or a turn handed over from another bot does not, and `botmux ask` in such a
  // turn is refused at once (native-gateway-ask-dispatch.ts).
  const { post } = await startFixture();
  workerPool.__testOnly_setWorkerSpawner(vi.fn(() => fakeWorker()));
  vi.spyOn(workerBudget, 'checkWorkerAdmission').mockReturnValue(memoryAvailable(8192));
  const opening = await post('shows-asks-fresh', undefined, undefined, { nativeGatewayShowsAsks: true });
  expect(opening).toMatchObject({ status: 200, body: { action: 'queued' } });
  const { sessionId } = opening.body.target;
  const shows = (triggerId: string) => workerPool.findActiveBySessionId(sessionId)?.asyncTriggerResults?.get(triggerId)?.nativeGatewayShowsAsks;
  expect(shows(opening.body.triggerId)).toBe(true);
  const undeclared = await post('shows-asks-follow-up', sessionId);
  expect(undeclared).toMatchObject({ status: 200, body: { target: { sessionId } } });
  expect(shows(undeclared.body.triggerId)).toBeUndefined();
  const declared = await post('shows-asks-follow-up-2', sessionId, undefined, { nativeGatewayShowsAsks: true });
  expect(declared).toMatchObject({ status: 200, body: { target: { sessionId } } });
  expect(shows(declared.body.triggerId)).toBe(true);
});

it('converges to durable dispatch_unknown when marginal re-entry recursive forkWorker returns false', async () => {
  vi.stubEnv('BOTMUX_TIME_SCALE', '0.15');
  const { registry, post, poll } = await startFixture();
  const spawn = vi.fn(() => fakeWorker());
  workerPool.__testOnly_setWorkerSpawner(spawn);
  vi.spyOn(workerBudget, 'checkWorkerAdmission').mockReturnValueOnce(memoryAvailable(3900)).mockReturnValue(memoryAvailable(8192));
  const opening = await post('reentry-false-key');
  const { sessionId } = opening.body.target;
  const { triggerId } = opening.body;
  expect(opening).toMatchObject({ status: 200, body: { action: 'queued' } });
  expect(await post('reentry-false-key')).toMatchObject({ status: 200, body: { action: 'queued', triggerId, idempotent: true } });
  // Activate feedback maintenance during the marginal defer window so the
  // recursive forkWorker re-entry hits its maintenance guard and returns false.
  writeFileSync(join(root!, 'feedback-maintenance.json'), JSON.stringify({
    migrationId: 'mig-reentry-false', state: 'draining', generation: 1, participants: [], blockers: [],
  }));
  await vi.waitFor(async () => {
    const read = await poll(sessionId, triggerId);
    expect(read).toMatchObject({ status: 200, body: { ok: true, state: 'failed', triggerId, errorCode: 'no_output' } });
    expect(read.body.terminalErrorCode).toBeUndefined();
  }, { timeout: 3500 });
  expect(spawn).not.toHaveBeenCalled();
  const persisted = asyncTriggerStore.lookup(sessionId, triggerId);
  expect(persisted?.result).toMatchObject({ status: 'failed', errorCode: 'no_output', reason: 'dispatch_unknown' });
  expect(persisted?.result.terminalErrorCode).toBeUndefined();
  const retry = await post('reentry-false-key');
  expect(retry).toMatchObject({ status: 200, body: { ok: false, state: 'failed', triggerId, errorCode: 'no_output', idempotent: true } });
  expect(retry.body.terminalErrorCode).toBeUndefined();
  registry.clear();
  expect(await poll(sessionId, triggerId)).toMatchObject({ status: 200, body: { ok: true, state: 'failed', triggerId, errorCode: 'no_output' } });
  expect(await post('reentry-false-key')).toMatchObject({ status: 200, body: { ok: false, state: 'failed', triggerId, errorCode: 'no_output', idempotent: true } });
});

it('retries persistence on poll and same-key retry when marginal re-entry launch failure hits unavailable storage', async () => {
  vi.stubEnv('BOTMUX_TIME_SCALE', '0.15');
  const { post, poll } = await startFixture();
  const spawn = vi.fn(() => { throw new Error('spawn boom under unavailable store'); });
  workerPool.__testOnly_setWorkerSpawner(spawn);
  vi.spyOn(workerBudget, 'checkWorkerAdmission').mockReturnValueOnce(memoryAvailable(3900)).mockReturnValue(memoryAvailable(8192));
  const failingStore = vi.spyOn(asyncTriggerStore, 'recordFailedStrict').mockImplementation(() => {
    throw new Error('fixture storage unavailable');
  });
  const opening = await post('reentry-store-fault-key');
  const { sessionId } = opening.body.target;
  const { triggerId } = opening.body;
  expect(opening).toMatchObject({ status: 200, body: { action: 'queued' } });
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce(), { timeout: 3500 });
  await vi.waitFor(async () => {
    const unavailable = await poll(sessionId, triggerId);
    expect(unavailable).toMatchObject({ status: 500, body: { ok: false, errorCode: 'trigger_failed', triggerId } });
    expect(unavailable.body.state).toBeUndefined();
  }, { timeout: 3500 });
  expect(asyncTriggerStore.lookup(sessionId, triggerId)?.result.status).toBe('pending');
  const retryUnavailable = await post('reentry-store-fault-key');
  expect(retryUnavailable).toMatchObject({ status: 500, body: { ok: false, errorCode: 'trigger_failed', triggerId } });
  expect(retryUnavailable.body.state).toBeUndefined();

  failingStore.mockRestore();
  const converged = await poll(sessionId, triggerId);
  expect(converged).toMatchObject({ status: 200, body: { ok: true, state: 'failed', triggerId, errorCode: 'no_output' } });
  expect(converged.body.terminalErrorCode).toBeUndefined();
  expect(asyncTriggerStore.lookup(sessionId, triggerId)?.result).toMatchObject({
    status: 'failed', errorCode: 'no_output', reason: 'dispatch_unknown',
  });
  const retryConverged = await post('reentry-store-fault-key');
  expect(retryConverged).toMatchObject({ status: 200, body: { ok: false, state: 'failed', triggerId, errorCode: 'no_output', idempotent: true } });
  expect(retryConverged.body.terminalErrorCode).toBeUndefined();
  expect(spawn).toHaveBeenCalledOnce();
});

it('converges only the failed deferred turn without harming a sibling live turn on the same virtual session', async () => {
  // Use the real 2s marginal delay (not the compressed 0.15x ~300ms) so the
  // sibling dispatch + maintenance-file arming reliably wins the race against
  // A's recheck routing even on a heavily loaded Bun shard; the waitFor
  // budgets below stay generous for the stretched CI event loop.
  vi.stubEnv('BOTMUX_TIME_SCALE', '1');
  const { post, poll } = await startFixture();
  const childB = fakeWorker();
  const spawn = vi.fn(() => childB);
  workerPool.__testOnly_setWorkerSpawner(spawn);
  vi.spyOn(workerBudget, 'checkWorkerAdmission')
    .mockReturnValueOnce(memoryAvailable(3900)) // A initial: marginal -> defer
    .mockReturnValue(memoryAvailable(8192)); // B + A recheck: allowed
  const opening = await post('sibling-isolation-a');
  const { sessionId } = opening.body.target;
  const triggerA = opening.body.triggerId;
  expect(opening).toMatchObject({ status: 200, body: { action: 'queued' } });
  // Sibling turn B spawns a healthy live worker on the same virtual session.
  const sibling = await post('sibling-isolation-b', sessionId);
  const triggerB = sibling.body.triggerId;
  expect(sibling).toMatchObject({ status: 200, body: { action: 'queued', target: { sessionId } } });
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce(), { timeout: 15_000 });
  // Activate maintenance before A's recheck runs so A's live-worker sendWorkerInput
  // returns false while B's worker keeps running untouched.
  writeFileSync(join(root!, 'feedback-maintenance.json'), JSON.stringify({
    migrationId: 'mig-sibling-route-false', state: 'draining', generation: 1, participants: [], blockers: [],
  }));
  await vi.waitFor(async () => {
    const readA = await poll(sessionId, triggerA);
    expect(readA).toMatchObject({ status: 200, body: { ok: true, state: 'failed', triggerId: triggerA, errorCode: 'no_output' } });
    expect(readA.body.terminalErrorCode).toBeUndefined();
  }, { timeout: 15_000 });
  expect(asyncTriggerStore.lookup(sessionId, triggerA)?.result).toMatchObject({
    status: 'failed', errorCode: 'no_output', reason: 'dispatch_unknown',
  });
  expect(await post('sibling-isolation-a')).toMatchObject({
    status: 200, body: { ok: false, state: 'failed', triggerId: triggerA, errorCode: 'no_output', idempotent: true },
  });
  const ds = workerPool.findActiveBySessionId(sessionId)!;
  expect(ds.worker).toBe(childB);
  expect(await poll(sessionId, triggerB)).toMatchObject({ status: 200, body: { state: 'running', triggerId: triggerB } });
  workerPool.__testOnly_deliverFinalOutput(ds, { type: 'final_output', content: 'SIBLING_DONE', lastUuid: triggerB, turnId: triggerB }, 'test', 0);
  expect(await poll(sessionId, triggerB)).toMatchObject({
    status: 200, body: { state: 'completed', triggerId: triggerB, output: { content: 'SIBLING_DONE' } },
  });
});

it('converges a dormant follow-up turn when marginal re-entry spawn throws without disturbing an earlier completed turn', async () => {
  vi.stubEnv('BOTMUX_TIME_SCALE', '0.15');
  const { post, poll } = await startFixture();
  const child1 = fakeWorker();
  let shouldThrow = false;
  const spawn = vi.fn(() => {
    if (shouldThrow) throw new Error('dormant followup re-entry spawn failed');
    return child1;
  });
  workerPool.__testOnly_setWorkerSpawner(spawn);
  const checkAdmission = vi.spyOn(workerBudget, 'checkWorkerAdmission').mockReturnValue(memoryAvailable(8192));
  const first = await post('dormant-first-key');
  const { sessionId } = first.body.target;
  const firstTriggerId = first.body.triggerId;
  const ds = workerPool.findActiveBySessionId(sessionId)!;
  workerPool.__testOnly_deliverFinalOutput(ds, { type: 'final_output', content: 'FIRST_DONE', lastUuid: firstTriggerId, turnId: firstTriggerId }, 'test', 0);
  expect(await poll(sessionId, firstTriggerId)).toMatchObject({ status: 200, body: { state: 'completed', output: { content: 'FIRST_DONE' } } });

  // Simulate worker going dormant (idle-suspended / exited), then post a keyed
  // follow-up turn under marginal memory whose re-entry spawn throws.
  ds.worker = null;
  shouldThrow = true;
  checkAdmission.mockReturnValueOnce(memoryAvailable(3900)).mockReturnValue(memoryAvailable(8192));
  const followup = await post('dormant-followup-key', sessionId);
  const followupId = followup.body.triggerId;
  expect(followup).toMatchObject({ status: 200, body: { action: 'queued', target: { sessionId } } });
  expect(await post('dormant-followup-key', sessionId)).toMatchObject({
    status: 200, body: { action: 'queued', triggerId: followupId, idempotent: true },
  });
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2), { timeout: 3500 });
  await vi.waitFor(async () => {
    const read = await poll(sessionId, followupId);
    expect(read).toMatchObject({ status: 200, body: { ok: true, state: 'failed', triggerId: followupId, errorCode: 'no_output' } });
    expect(read.body.terminalErrorCode).toBeUndefined();
  }, { timeout: 3500 });
  expect(asyncTriggerStore.lookup(sessionId, followupId)?.result).toMatchObject({
    status: 'failed', errorCode: 'no_output', reason: 'dispatch_unknown',
  });
  expect(await post('dormant-followup-key', sessionId)).toMatchObject({
    status: 200, body: { ok: false, state: 'failed', triggerId: followupId, errorCode: 'no_output', idempotent: true },
  });
  expect(spawn).toHaveBeenCalledTimes(2);
  expect(sessionStore.getOwnedSession(sessionId)?.status).toBe('active');
  expect(await poll(sessionId, firstTriggerId)).toMatchObject({
    status: 200, body: { state: 'completed', triggerId: firstTriggerId, output: { content: 'FIRST_DONE' } },
  });
});

it('the previous refused lease does not retire a session that completed a later explicit turn', async () => {
  const { closeSession, registry, post, poll } = await startFixture();
  const child = fakeWorker();
  const spawn = vi.fn(() => child);
  workerPool.__testOnly_setWorkerSpawner(spawn);
  vi.spyOn(workerBudget, 'checkWorkerAdmission').mockReturnValueOnce(memoryAvailable(1024)).mockReturnValue(memoryAvailable(8192));
  const rejected = await post('rejected-key');
  const { sessionId } = rejected.body.target;
  expect(rejected.body).toMatchObject({ state: 'failed', terminalErrorCode: 'host_memory_admission_rejected' });
  const subsequent = await post('later-key', sessionId);
  expect(subsequent.body).toMatchObject({ action: 'queued', target: { sessionId } });
  expect(spawn).toHaveBeenCalledOnce();
  const ds = workerPool.findActiveBySessionId(sessionId)!;
  const laterId = subsequent.body.triggerId;
  workerPool.__testOnly_deliverFinalOutput(ds, { type: 'final_output', content: 'LATER_DONE', lastUuid: laterId, turnId: laterId }, 'test', 0);
  expect(await poll(sessionId, laterId)).toMatchObject({ status: 200, body: { state: 'completed' } });
  registry.clear();
  const quarantined = await reconcileIdempotencyLeasesOnBoot(app, 'different-boot');
  expect(quarantined.has(sessionId)).toBe(false);
  expect(closeSession).not.toHaveBeenCalled();
  expect(sessionStore.getOwnedSession(sessionId)?.status).toBe('active');
  expect(await poll(sessionId, rejected.body.triggerId)).toMatchObject({ status: 200, body: { state: 'failed', terminalErrorCode: 'host_memory_admission_rejected' } });
  expect(await poll(sessionId, laterId)).toMatchObject({ status: 200, body: { state: 'completed' } });
});

it('passes an automatically suspended native relay checkpoint to the exact HTTP cold continuation', async () => {
  const { post, poll } = await startFixture();
  botRegistry.getBot(app).config.backendType = 'tmux';
  const previous = fakeWorker();
  const successor = fakeWorker();
  const spawn = vi.fn().mockReturnValueOnce(previous).mockReturnValueOnce(successor);
  workerPool.__testOnly_setWorkerSpawner(spawn);
  vi.spyOn(workerBudget, 'checkWorkerAdmission').mockReturnValue(memoryAvailable(8192));
  const opening = await post('before-native-suspend');
  const { sessionId } = opening.body.target;
  const ds = workerPool.findActiveBySessionId(sessionId)!;
  const oldGeneration = ds.workerGeneration!;
  const oldContract = ds.initConfig!.sessionContract!;
  const oldScope = new WorkerSessionEventScope(oldContract.session, oldContract.worker);
  const sessionName = TmuxBackend.sessionName(sessionId);
  const target = { backendType: 'tmux' as const, sessionName, socketName: 'native-suspend-fixture', socketRoot: root! };
  const witness: NativeStatusRelayWitness = {
    version: 1, larkAppId: app, sessionId, bootId: '27fc0520-8d35-4d22-ad52-daeb76cbb9ad',
    route: { sessionName, sessionId: '$1', paneId: '%1', serverPid: 123, serverStartTicks: '100',
      socketPath: tmuxSocketPathIn(target.socketRoot, process.getuid!(), target.socketName) },
    relay: { pid: 456, startTicks: '200', device: '1', inode: '2', sha256: 'a'.repeat(64),
      launchPlanDigest: 'b'.repeat(64), launchNonceDigest: 'c'.repeat(64) },
  };
  Object.assign(ds.session, { cliSessionId: sessionId, persistentBackendTarget: target });
  sessionStore.updateSession(ds.session);
  expect(sessionStore.recordNativeStatusRelayWitness(ds.session, oldGeneration, witness)).toBe(true);
  workerPool.__testOnly_deliverFinalOutput(ds, { type: 'final_output', content: 'BEFORE',
    lastUuid: opening.body.triggerId, turnId: opening.body.triggerId }, 'test', 0);
  expect(await poll(sessionId, opening.body.triggerId)).toMatchObject({ body: { state: 'completed' } });
  workerPool.__testOnly_setSuspendBackingVerifier(() => true);
  expect(workerPool.suspendWorker(ds, 'live_worker_cap')).toBe(true);
  expect(sessionStore.getSessionFresh(sessionId)).toMatchObject({ suspendedColdResume: true, nativeStatusRelayWitness: witness });

  const followUp = await post('after-native-suspend', sessionId);
  const turnId = followUp.body.triggerId;
  expect(followUp).toMatchObject({ status: 200, body: { action: 'queued', target: { sessionId } } });
  expect(spawn).toHaveBeenCalledTimes(2);
  expect(ds.worker).toBe(successor);
  expect(ds.initConfig).toMatchObject({ resume: true, cliSessionId: sessionId, turnId, nativeStatusRelayWitness: witness });
  const newContract = ds.initConfig!.sessionContract!;
  const newScope = new WorkerSessionEventScope(newContract.session, newContract.worker);

  const nextTarget = { ...target, socketName: 'native-successor-fixture' };
  const routeChange = { type: 'persistent_backend_target', target: nextTarget, retiredNativeStatusRelayNonce: witness.relay.launchNonceDigest };
  const reportRoute = async (child: ChildProcess, scope: WorkerSessionEventScope) => {
    const frame = { ...routeChange, sessionContract: scope.envelope({}) };
    await Promise.all(child.listeners('message').map(listener => listener(frame)));
  };
  vi.spyOn(processIdentity, 'readLinuxBootIdentity').mockReturnValue(witness.bootId);
  const birth = vi.spyOn(processIdentity, 'readProcessStartIdentity').mockReturnValue(witness.relay.startTicks);
  vi.spyOn(processIdentity, 'isLinuxZombie').mockReturnValue(false);
  await reportRoute(successor, newScope);
  expect(birth).toHaveBeenCalledWith(witness.relay.pid);
  expect(sessionStore.getSessionFresh(sessionId)?.nativeStatusRelayWitness).toEqual(witness);
  birth.mockReturnValue('201');
  await reportRoute(previous, oldScope);
  expect(sessionStore.getSessionFresh(sessionId)?.nativeStatusRelayWitness).toEqual(witness);
  await reportRoute(successor, newScope);
  expect(sessionStore.getSessionFresh(sessionId)?.persistentBackendTarget).toEqual(nextTarget);
  expect(sessionStore.getSessionFresh(sessionId)?.nativeStatusRelayWitness).toBeUndefined();
  workerPool.__testOnly_deliverFinalOutput(ds, { type: 'final_output', content: 'AFTER', lastUuid: turnId, turnId }, 'test', 0);
  expect(await poll(sessionId, turnId)).toMatchObject({ status: 200, body: { state: 'completed', output: { content: 'AFTER' } } });
});

it('a sibling turn that wins a live worker during the marginal defer window does not swallow the fresh rejection', async () => {
  // Overlap probe: trigger A is a fresh virtual HTTP async turn that lands in
  // the marginal band and enters the 2s reclaim/recheck window. Before the
  // recheck, a second distinct turn B is posted to the same sessionId and its
  // admission check passes, so B spawns a live worker on the shared ds. A's
  // recheck still rejects; A's turn-exact terminal must still be published even
  // though ds.worker now belongs to B (the rejected turn never spawned).
  const { onMemoryAdmissionBlocked, post, poll } = await startFixture();
  const childB = fakeWorker();
  const spawn = vi.fn(() => childB);
  workerPool.__testOnly_setWorkerSpawner(spawn);
  vi.spyOn(workerBudget, 'checkWorkerAdmission')
    .mockReturnValueOnce(memoryAvailable(3900)) // A initial check: marginal -> defer
    .mockReturnValueOnce(memoryAvailable(8192)) // B follow-up check: allowed -> spawn
    .mockReturnValue(memoryAvailable(1024)); // A recheck after wait: hard rejection
  const rejected = await post('race-a-key');
  const { sessionId } = rejected.body.target;
  const triggerA = rejected.body.triggerId;
  expect(rejected).toMatchObject({ status: 200, body: { action: 'queued' } });
  const later = await post('race-b-key', sessionId);
  expect(later).toMatchObject({ status: 200, body: { action: 'queued', target: { sessionId } } });
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce(), { timeout: 5000 });
  await vi.waitFor(() => expect(onMemoryAdmissionBlocked).toHaveBeenCalledOnce(), { timeout: 8000 });
  await vi.waitFor(async () => {
    const read = await poll(sessionId, triggerA);
    expect(read).toMatchObject({ status: 200, body: { state: 'failed', terminalErrorCode: 'host_memory_admission_rejected' } });
  }, { timeout: 6000, interval: 300 });
  expect(asyncTriggerStore.lookup(sessionId, triggerA)?.result.status).toBe('failed');
  expect(sessionStore.getOwnedSession(sessionId)?.status).toBe('active');
});

it('boot reconcile preserves a virtual session used by a later or sibling turn after a fresh deferred launch failure', async () => {
  vi.stubEnv('BOTMUX_TIME_SCALE', '0.15');
  const { closeSession, registry, post, poll } = await startFixture();
  const child = fakeWorker();
  let failSpawn = true;
  const spawn = vi.fn(() => {
    if (failSpawn) throw new Error('initial marginal re-entry spawn failure');
    return child;
  });
  workerPool.__testOnly_setWorkerSpawner(spawn);
  const checkAdmission = vi.spyOn(workerBudget, 'checkWorkerAdmission')
    .mockReturnValueOnce(memoryAvailable(3900))
    .mockReturnValue(memoryAvailable(8192));
  const opening = await post('boot-keep-fresh-key');
  const { sessionId } = opening.body.target;
  const triggerA = opening.body.triggerId;
  await vi.waitFor(async () => {
    expect(await poll(sessionId, triggerA)).toMatchObject({ status: 200, body: { state: 'failed', errorCode: 'no_output' } });
  }, { timeout: 3500 });

  failSpawn = false;
  checkAdmission.mockReturnValue(memoryAvailable(8192));
  const later = await post('boot-keep-later-key', sessionId);
  const triggerB = later.body.triggerId;
  expect(later).toMatchObject({ status: 200, body: { action: 'queued', target: { sessionId } } });
  const ds = workerPool.findActiveBySessionId(sessionId)!;
  workerPool.__testOnly_deliverFinalOutput(ds, { type: 'final_output', content: 'LATER_OK', lastUuid: triggerB, turnId: triggerB }, 'test', 0);
  expect(await poll(sessionId, triggerB)).toMatchObject({ status: 200, body: { state: 'completed', output: { content: 'LATER_OK' } } });

  registry.clear();
  const quarantined = await reconcileIdempotencyLeasesOnBoot(app, 'different-boot');
  expect(quarantined.has(sessionId)).toBe(false);
  expect(closeSession).not.toHaveBeenCalled();
  expect(sessionStore.getOwnedSession(sessionId)?.status).toBe('active');
  expect(await poll(sessionId, triggerA)).toMatchObject({ status: 200, body: { state: 'failed', errorCode: 'no_output' } });
  expect(await poll(sessionId, triggerB)).toMatchObject({ status: 200, body: { state: 'completed', output: { content: 'LATER_OK' } } });
});

it('boot reconcile quarantines a failed fresh session when the only sibling turn lease is an old-boot reserved that the sweep removes', async () => {
  vi.stubEnv('BOTMUX_TIME_SCALE', '0.15');
  const { registry, post, poll } = await startFixture();
  // A's deferred launch fails permanently (spawn throws on every re-entry).
  const spawn = vi.fn(() => { throw new Error('fresh deferred launch failure for reserved-lease case'); });
  workerPool.__testOnly_setWorkerSpawner(spawn);
  vi.spyOn(workerBudget, 'checkWorkerAdmission')
    .mockReturnValueOnce(memoryAvailable(3900)) // A initial: marginal -> defer
    .mockReturnValue(memoryAvailable(8192)); // A recheck: allowed -> re-entry throws
  const opening = await post('boot-reserved-guard-fresh-key');
  const { sessionId } = opening.body.target;
  const triggerA = opening.body.triggerId;
  await vi.waitFor(async () => {
    expect(await poll(sessionId, triggerA)).toMatchObject({ status: 200, body: { state: 'failed', errorCode: 'no_output' } });
  }, { timeout: 3500 });

  // Sibling follow-up turn B claimed a `turn` lease in `reserved` state from a
  // PREVIOUS boot and crashed before the reserved→attempting barrier / dispatch
  // (no async-trigger record exists for B). The same reconcile sweep must
  // CAS-remove that provably-pre-dispatch lease; it must NOT let the stale
  // reserved lease keep A's failed session out of quarantine (review finding).
  const reservedKey = `${sessionId}\u0000boot-reserved-sibling-key`;
  const triggerB = 'trg_reserved_sibling_b';
  idempotencyStore.claim({
    ownerLarkAppId: app,
    sessionId,
    triggerId: triggerB,
    requestHash: 'reserved-sibling-hash',
    ownerBootId: 'old-boot-reserved',
    key: reservedKey,
    now: Date.now() - 10_000,
    kind: 'turn',
  });
  expect(idempotencyStore.lookup(app, reservedKey, 'turn')?.state).toBe('reserved');

  registry.clear();
  const quarantined = await reconcileIdempotencyLeasesOnBoot(app, 'new-boot');

  // The stale old-boot reserved turn lease is fenced away by the turn branch...
  expect(idempotencyStore.lookup(app, reservedKey, 'turn')).toBeUndefined();
  // ...and A's failed session is quarantined (no live/used sibling turn remains).
  expect(quarantined.has(sessionId)).toBe(true);
  expect(await poll(sessionId, triggerA)).toMatchObject({ status: 200, body: { state: 'failed', errorCode: 'no_output' } });
});

it('boot reconcile settles a reserved turn lease that CAS-reclassifies to attempting before quarantining the failed fresh session', async () => {
  vi.stubEnv('BOTMUX_TIME_SCALE', '0.15');
  const { registry, post, poll } = await startFixture();
  const spawn = vi.fn(() => { throw new Error('fresh launch failure for cas-race case'); });
  workerPool.__testOnly_setWorkerSpawner(spawn);
  vi.spyOn(workerBudget, 'checkWorkerAdmission')
    .mockReturnValueOnce(memoryAvailable(3900))
    .mockReturnValue(memoryAvailable(8192));
  const opening = await post('boot-cas-race-fresh-key');
  const { sessionId } = opening.body.target;
  const triggerA = opening.body.triggerId;
  await vi.waitFor(async () => {
    expect(await poll(sessionId, triggerA)).toMatchObject({ status: 200, body: { state: 'failed', errorCode: 'no_output' } });
  }, { timeout: 3500 });

  // Turn B's enumeration snapshot is an old-boot `reserved` lease; inject the
  // concurrent reserved→attempting advance at the CAS seam (the sweep's
  // compareAndRemoveByPath sees the fence advanced). Reconcile must settle turn
  // leases BEFORE the fresh quarantine decision so B's crossed barrier keeps
  // the shared session protected regardless of directory enumeration order.
  const reservedKey = `${sessionId}\u0000boot-cas-race-sibling-key`;
  const triggerB = 'trg_cas_race_sibling_b';
  idempotencyStore.claim({
    ownerLarkAppId: app,
    sessionId,
    triggerId: triggerB,
    requestHash: 'cas-race-hash',
    ownerBootId: 'old-boot-cas',
    key: reservedKey,
    now: Date.now() - 10_000,
    kind: 'turn',
  });
  const originalCas = idempotencyStore.compareAndRemoveByPath;
  const casSpy = vi.spyOn(idempotencyStore, 'compareAndRemoveByPath');
  casSpy.mockImplementation((fp: string, rec: idempotencyStore.IdempotencyRecord) => {
    if (rec.triggerId === triggerB && rec.kind === 'turn') {
      return {
        kind: 'changed' as const,
        sameIdentity: true,
        current: { ...rec, state: 'attempting' as const, revision: rec.revision + 1, updatedAt: Date.now() },
      };
    }
    return originalCas(fp, rec);
  });

  registry.clear();
  const quarantined = await reconcileIdempotencyLeasesOnBoot(app, 'new-boot');

  // B's CAS reclassification is terminalized durably...
  expect(asyncTriggerStore.lookup(sessionId, triggerB)?.result).toMatchObject({
    status: 'failed', errorCode: 'no_output', reason: 'dispatch_unknown',
  });
  // ...and the shared session is NOT quarantined: B crossed the dispatch barrier.
  expect(quarantined.has(sessionId)).toBe(false);
  casSpy.mockRestore();
});

it('converges a dormant real-chat async follow-up during marginal defer and re-entry launch failure', async () => {
  vi.stubEnv('BOTMUX_TIME_SCALE', '0.15');
  const { registry, post, poll } = await startFixture('claude-code', false);
  vi.spyOn(groupsStore, 'botInChat').mockResolvedValue(true);
  const spawn = vi.fn(() => { throw new Error('real-chat dormant spawn failure'); });
  workerPool.__testOnly_setWorkerSpawner(spawn);
  const session = sessionStore.createSession(
    'oc_real_group_4411',
    'om_real_root_4411',
    'Real chat dormant session',
    'group',
    'thread',
  );
  session.workingDir = root!;
  session.cliId = 'claude-code';
  sessionStore.updateSession(session);
  const ds: DaemonSession = {
    session,
    worker: null,
    workerPort: null,
    workerToken: null,
    chatId: session.chatId,
    chatType: 'group',
    larkAppId: app,
    scope: 'thread',
    hasHistory: true,
    workingDir: root!,
  };
  registry.set(activeSessionKey(ds), ds);
  vi.spyOn(workerBudget, 'checkWorkerAdmission')
    .mockReturnValueOnce(memoryAvailable(3900))
    .mockReturnValue(memoryAvailable(8192));

  const followup = await post('real-chat-dormant-key', session.sessionId);
  const { triggerId } = followup.body;
  expect(followup).toMatchObject({ status: 200, body: { action: 'queued', target: { sessionId: session.sessionId } } });
  // Same-key retry during the marginal defer window must stay queued (not fail early while spawn is still pending).
  expect(await post('real-chat-dormant-key', session.sessionId)).toMatchObject({
    status: 200, body: { action: 'queued', triggerId, idempotent: true },
  });
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce(), { timeout: 3500 });
  await vi.waitFor(async () => {
    const read = await poll(session.sessionId, triggerId);
    expect(read).toMatchObject({ status: 200, body: { ok: true, state: 'failed', triggerId, errorCode: 'no_output' } });
    expect(read.body.terminalErrorCode).toBeUndefined();
  }, { timeout: 3500 });
  expect(asyncTriggerStore.lookup(session.sessionId, triggerId)?.result).toMatchObject({
    status: 'failed', errorCode: 'no_output', reason: 'dispatch_unknown',
  });
  expect(await post('real-chat-dormant-key', session.sessionId)).toMatchObject({
    status: 200, body: { ok: false, state: 'failed', triggerId, errorCode: 'no_output', idempotent: true },
  });
  expect(spawn).toHaveBeenCalledOnce();
});

it.each(['still_blocked', 'reentry_blocked'] as const)(
  'converges a dormant follow-up when marginal retry ends in memory rejection without onHostMemoryAdmissionRejected (%s)',
  async mode => {
    vi.stubEnv('BOTMUX_TIME_SCALE', '0.15');
    const { post, poll } = await startFixture();
    const forkWorker = workerPool.forkWorker;
    vi.spyOn(workerPool, 'forkWorker').mockImplementation((session, input, resume, options) =>
      forkWorker(session, input, resume, { ...options, onHostMemoryAdmissionRejected: undefined }));
    const child = fakeWorker();
    const spawn = vi.fn(() => child);
    workerPool.__testOnly_setWorkerSpawner(spawn);
    const checkAdmission = vi.spyOn(workerBudget, 'checkWorkerAdmission').mockReturnValue(memoryAvailable(8192));
    const first = await post(`dormant-mem-first-${mode}`);
    const { sessionId } = first.body.target;
    const ds = workerPool.findActiveBySessionId(sessionId)!;
    workerPool.__testOnly_deliverFinalOutput(ds, { type: 'final_output', content: 'INIT', lastUuid: first.body.triggerId, turnId: first.body.triggerId }, 'test', 0);
    ds.worker = null;

    if (mode === 'still_blocked') {
      checkAdmission.mockReturnValueOnce(memoryAvailable(3900)).mockReturnValue(memoryAvailable(3900));
    } else {
      checkAdmission
        .mockReturnValueOnce(memoryAvailable(3900))
        .mockReturnValueOnce(memoryAvailable(8192))
        .mockReturnValue(memoryAvailable(1024));
    }
    const followup = await post(`dormant-mem-key-${mode}`, sessionId);
    const followupId = followup.body.triggerId;
    expect(followup).toMatchObject({ status: 200, body: { action: 'queued', target: { sessionId } } });
    await vi.waitFor(async () => {
      const read = await poll(sessionId, followupId);
      expect(read).toMatchObject({ status: 200, body: { ok: true, state: 'failed', triggerId: followupId, errorCode: 'no_output' } });
    }, { timeout: 3500 });
    expect(asyncTriggerStore.lookup(sessionId, followupId)?.result).toMatchObject({
      status: 'failed', errorCode: 'no_output', reason: 'dispatch_unknown',
    });
    expect(await post(`dormant-mem-key-${mode}`, sessionId)).toMatchObject({
      status: 200, body: { ok: false, state: 'failed', triggerId: followupId, errorCode: 'no_output', idempotent: true },
    });
    expect(spawn).toHaveBeenCalledOnce();
  },
);

it('converges on non-memory rejected admission returning true (remote retirement fence) during marginal re-entry', async () => {
  vi.stubEnv('BOTMUX_TIME_SCALE', '0.15');
  const { post, poll } = await startFixture();
  const spawn = vi.fn(() => fakeWorker());
  workerPool.__testOnly_setWorkerSpawner(spawn);
  vi.spyOn(workerBudget, 'checkWorkerAdmission')
    .mockReturnValueOnce(memoryAvailable(3900))
    .mockReturnValue(memoryAvailable(8192));
  const opening = await post('remote-retire-reentry-key');
  const { sessionId } = opening.body.target;
  const { triggerId } = opening.body;
  const ds = workerPool.findActiveBySessionId(sessionId)!;
  ds.remoteCloseState = { phase: 'stopping', startedAt: Date.now() } as DaemonSession['remoteCloseState'];
  await vi.waitFor(async () => {
    const read = await poll(sessionId, triggerId);
    expect(read).toMatchObject({ status: 200, body: { ok: true, state: 'failed', triggerId, errorCode: 'no_output' } });
    expect(read.body.terminalErrorCode).toBeUndefined();
  }, { timeout: 3500 });
  expect(spawn).not.toHaveBeenCalled();
  expect(asyncTriggerStore.lookup(sessionId, triggerId)?.result).toMatchObject({
    status: 'failed', errorCode: 'no_output', reason: 'dispatch_unknown',
  });
  expect(await post('remote-retire-reentry-key')).toMatchObject({
    status: 200, body: { ok: false, state: 'failed', triggerId, errorCode: 'no_output', idempotent: true },
  });
});

it('skips worker-exit convergence while awaiting marginal admission and tracks the actual spawned worker generation', async () => {
  // Phase 1 makes a synchronous intermediate assertion (turn A is still
  // awaiting marginal admission when sibling B's gen-1 worker exits). At the
  // file-wide 0.15x scale the retry delay is ~300ms and can elapse during the
  // two HTTP round-trips under load: A's recheck then routes into B's live
  // worker, clears awaitingWorkerAdmission and rebinds its generation to 1, so
  // the line-612 assertion races (reproduced red repeatedly on both Vitest and
  // Bun). Widen this test's window so phase 1 is deterministic; phase 2 waits
  // for the delayed re-entry spawn with a matching budget.
  vi.stubEnv('BOTMUX_TIME_SCALE', '8');
  const { post, poll } = await startFixture();
  const child1 = fakeWorker();
  const child2 = fakeWorker();
  const spawn = vi.fn().mockReturnValueOnce(child1).mockReturnValueOnce(child2);
  workerPool.__testOnly_setWorkerSpawner(spawn);
  vi.spyOn(workerBudget, 'checkWorkerAdmission')
    .mockReturnValueOnce(memoryAvailable(3900)) // A: marginal -> defer
    .mockReturnValue(memoryAvailable(8192)); // B + A re-entry: allowed

  const turnA = await post('gen-track-a-key');
  const { sessionId } = turnA.body.target;
  const triggerA = turnA.body.triggerId;
  const turnB = await post('gen-track-b-key', sessionId);
  const triggerB = turnB.body.triggerId;
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce(), { timeout: 3500 });
  const ds = workerPool.findActiveBySessionId(sessionId)!;
  expect(ds.workerGeneration).toBe(1);

  // Sibling B's gen-1 worker exits while A is still awaiting marginal admission.
  ds.worker = null;
  expect(convergeIdempotentAsyncTurnOnWorkerExit(ds, 1)).toBe('converged');
  expect(asyncTriggerStore.lookup(sessionId, triggerB)?.result.status).toBe('failed');
  expect(asyncTriggerStore.lookup(sessionId, triggerA)?.result.status).toBe('pending');

  // A's marginal re-entry now spawns gen 2 and must re-bind its generation stamp to 2.
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2), { timeout: 20_000 });
  expect(ds.workerGeneration).toBe(2);
  expect(ds.idempotentAsyncTurns?.get(triggerA)?.workerGeneration).toBe(2);
  ds.worker = null;
  expect(convergeIdempotentAsyncTurnOnWorkerExit(ds, 2)).toBe('converged');
  expect(asyncTriggerStore.lookup(sessionId, triggerA)?.result).toMatchObject({
    status: 'failed', errorCode: 'no_output', reason: 'dispatch_unknown',
  });
  expect(await poll(sessionId, triggerA)).toMatchObject({
    status: 200, body: { ok: true, state: 'failed', triggerId: triggerA, errorCode: 'no_output' },
  });
});

it('recovers a dormant follow-up deferred launch failure on same-key retry first after transient storage outage', async () => {
  vi.stubEnv('BOTMUX_TIME_SCALE', '0.15');
  const { post, poll } = await startFixture();
  const child1 = fakeWorker();
  let shouldThrow = false;
  const spawn = vi.fn(() => {
    if (shouldThrow) throw new Error('dormant followup store-fault spawn error');
    return child1;
  });
  workerPool.__testOnly_setWorkerSpawner(spawn);
  const checkAdmission = vi.spyOn(workerBudget, 'checkWorkerAdmission').mockReturnValue(memoryAvailable(8192));
  const first = await post('dormant-store-first-key');
  const { sessionId } = first.body.target;
  const ds = workerPool.findActiveBySessionId(sessionId)!;
  workerPool.__testOnly_deliverFinalOutput(ds, { type: 'final_output', content: 'FIRST_OK', lastUuid: first.body.triggerId, turnId: first.body.triggerId }, 'test', 0);

  ds.worker = null;
  shouldThrow = true;
  checkAdmission.mockReturnValueOnce(memoryAvailable(3900)).mockReturnValue(memoryAvailable(8192));
  const failingStore = vi.spyOn(asyncTriggerStore, 'recordFailedStrict').mockImplementation(() => {
    throw new Error('ENOSPC during dormant followup');
  });
  const followup = await post('dormant-store-followup-key', sessionId);
  const followupId = followup.body.triggerId;
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2), { timeout: 3500 });
  await vi.waitFor(async () => {
    const retryErr = await post('dormant-store-followup-key', sessionId);
    expect(retryErr).toMatchObject({ status: 500, body: { ok: false, errorCode: 'trigger_failed', triggerId: followupId } });
    expect(retryErr.body.state).toBeUndefined();
  }, { timeout: 3500 });
  expect(asyncTriggerStore.lookup(sessionId, followupId)?.result.status).toBe('pending');

  // Restore storage and hit same-key retry BEFORE polling: retry must persist and converge.
  failingStore.mockRestore();
  const retrySettled = await post('dormant-store-followup-key', sessionId);
  expect(retrySettled).toMatchObject({
    status: 200, body: { ok: false, state: 'failed', triggerId: followupId, errorCode: 'no_output', idempotent: true },
  });
  expect(retrySettled.body.terminalErrorCode).toBeUndefined();
  expect(asyncTriggerStore.lookup(sessionId, followupId)?.result).toMatchObject({
    status: 'failed', errorCode: 'no_output', reason: 'dispatch_unknown',
  });
  expect(await poll(sessionId, followupId)).toMatchObject({
    status: 200, body: { ok: true, state: 'failed', triggerId: followupId, errorCode: 'no_output' },
  });
});

it.each(['maintenance', 'spawn_throw'] as const)(
  'converges when marginal re-entry defers behind device-isolation freeze and post-freeze replay fails (%s)',
  async mode => {
    vi.stubEnv('BOTMUX_TIME_SCALE', '0.05');
    const { post, poll } = await startFixture();
    const spawn = vi.fn(() => {
      if (mode === 'spawn_throw') throw new Error('post-freeze spawn boom');
      return fakeWorker();
    });
    workerPool.__testOnly_setWorkerSpawner(spawn);
    vi.spyOn(workerBudget, 'checkWorkerAdmission')
      .mockReturnValueOnce(memoryAvailable(3900))
      .mockReturnValue(memoryAvailable(8192));

    const opening = await post(`freeze-replay-${mode}`);
    const { sessionId } = opening.body.target;
    const { triggerId } = opening.body;
    expect(opening).toMatchObject({ status: 200, body: { action: 'queued' } });

    acquireDeviceIsolationFreeze({
      nonce: 'n'.repeat(32),
      inventoryGeneration: 'g-replay',
      leaseIdFactory: () => `lease-${mode}`,
    });
    // Wait for the marginal recheck to run and hit the device-isolation deferral gate.
    await new Promise(resolve => setTimeout(resolve, 180));
    expect(spawn).not.toHaveBeenCalled();

    if (mode === 'maintenance') {
      writeFileSync(join(root!, 'feedback-maintenance.json'), JSON.stringify({
        migrationId: 'mig-post-freeze', state: 'draining', generation: 1, participants: [], blockers: [],
      }));
    }
    releaseDeviceIsolationFreeze({ nonce: 'n'.repeat(32), leaseId: `lease-${mode}` });

    await vi.waitFor(async () => {
      const read = await poll(sessionId, triggerId);
      expect(read).toMatchObject({ status: 200, body: { ok: true, state: 'failed', triggerId, errorCode: 'no_output' } });
      expect(read.body.terminalErrorCode).toBeUndefined();
    }, { timeout: 3500 });
    expect(asyncTriggerStore.lookup(sessionId, triggerId)?.result).toMatchObject({
      status: 'failed', errorCode: 'no_output', reason: 'dispatch_unknown',
    });
    expect(await post(`freeze-replay-${mode}`)).toMatchObject({
      status: 200, body: { ok: false, state: 'failed', triggerId, errorCode: 'no_output', idempotent: true },
    });
  },
);

it('converges a coalesced second marginal waiter that is skipped behind device-isolation freeze while the first waiter completes', async () => {
  vi.stubEnv('BOTMUX_TIME_SCALE', '0.15');
  const { post, poll } = await startFixture();
  const childA = fakeWorker();
  const spawn = vi.fn(() => childA);
  workerPool.__testOnly_setWorkerSpawner(spawn);
  vi.spyOn(workerBudget, 'checkWorkerAdmission')
    .mockReturnValueOnce(memoryAvailable(3900)) // A: marginal -> defer
    .mockReturnValueOnce(memoryAvailable(3900)) // B: marginal -> coalesces onto A
    .mockReturnValue(memoryAvailable(8192)); // shared recheck + post-freeze replay: allowed

  const turnA = await post('freeze-coalesce-a');
  const { sessionId } = turnA.body.target;
  const triggerA = turnA.body.triggerId;
  const turnB = await post('freeze-coalesce-b', sessionId);
  const triggerB = turnB.body.triggerId;
  expect(turnA).toMatchObject({ status: 200, body: { action: 'queued' } });
  expect(turnB).toMatchObject({ status: 200, body: { action: 'queued', target: { sessionId } } });

  acquireDeviceIsolationFreeze({
    nonce: 'm'.repeat(32),
    inventoryGeneration: 'g-coalesce',
    leaseIdFactory: () => 'lease-coalesce',
  });

  // Once the coalesced marginal recheck fires during freeze, A is queued for
  // replay while skipped waiter B converges immediately to durable failed.
  await vi.waitFor(async () => {
    const readB = await poll(sessionId, triggerB);
    expect(readB).toMatchObject({ status: 200, body: { ok: true, state: 'failed', triggerId: triggerB, errorCode: 'no_output' } });
    expect(readB.body.terminalErrorCode).toBeUndefined();
  }, { timeout: 3500 });
  const ds = workerPool.findActiveBySessionId(sessionId)!;
  expect(ds.asyncTriggerResults?.get(triggerB)).toBeUndefined();

  // Releasing freeze replays A and lets A complete cleanly; same-key retry for B
  // now also resolves to durable failed without re-dispatching.
  releaseDeviceIsolationFreeze({ nonce: 'm'.repeat(32), leaseId: 'lease-coalesce' });
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce(), { timeout: 3500 });
  expect(await post('freeze-coalesce-b', sessionId)).toMatchObject({
    status: 200, body: { ok: false, state: 'failed', triggerId: triggerB, errorCode: 'no_output', idempotent: true },
  });
  expect(ds.worker).toBe(childA);
  workerPool.__testOnly_deliverFinalOutput(ds, { type: 'final_output', content: 'A_AFTER_FREEZE', lastUuid: triggerA, turnId: triggerA }, 'test', 0);
  expect(await poll(sessionId, triggerA)).toMatchObject({
    status: 200, body: { state: 'completed', triggerId: triggerA, output: { content: 'A_AFTER_FREEZE' } },
  });
});

// ── R11 adversarial review (review 6182794187) regressions ──────────────────

it('hasOtherOwnedTrigger throws on an EISDIR sibling store instead of folding to no-sibling', async () => {
  await startFixture();
  const sessionId = 'sibling-read-fault-store-session';
  const asyncDir = join(root!, 'async-triggers');
  nodeFs.mkdirSync(asyncDir, { recursive: true });
  const asyncFile = join(asyncDir, `${sessionId}.json`);
  writeFileSync(asyncFile, JSON.stringify({
    ownerLarkAppId: app,
    latestTriggerId: 'trg_fresh_a',
    results: {
      trg_fresh_a: { status: 'failed', createdAt: 1, failedAt: 2, reason: 'dispatch_unknown', errorCode: 'no_output' },
      trg_sibling_b: { status: 'completed', createdAt: 1, completedAt: 3 },
    },
  }));
  // Replace the store file with a directory: the strict loader's read must
  // surface EISDIR (fail-closed), whereas the old soft load folded it into {}.
  rmSync(asyncFile, { force: true });
  nodeFs.mkdirSync(asyncFile);
  expect(() => asyncTriggerStore.hasOtherOwnedTrigger(sessionId, 'trg_fresh_a', app)).toThrow(/EISDIR/);
});

it('boot reconcile fails closed when the sibling-evidence read faults and never closes the shared session', async () => {
  vi.stubEnv('BOTMUX_TIME_SCALE', '0.15');
  const { closeSession, registry, post, poll } = await startFixture();
  // Fresh A fails durably (marginal re-entry spawn throws); sibling B then
  // spawns and completes on the same shared session.
  const child = fakeWorker();
  let failSpawn = true;
  const spawn = vi.fn(() => {
    if (failSpawn) throw new Error('fresh launch failure for sibling-read-fault reconcile');
    return child;
  });
  workerPool.__testOnly_setWorkerSpawner(spawn);
  vi.spyOn(workerBudget, 'checkWorkerAdmission')
    .mockReturnValueOnce(memoryAvailable(3900))
    .mockReturnValue(memoryAvailable(8192));
  const opening = await post('sibling-read-fault-fresh-key');
  const { sessionId } = opening.body.target;
  const triggerA = opening.body.triggerId;
  await vi.waitFor(async () => {
    expect(await poll(sessionId, triggerA)).toMatchObject({ status: 200, body: { state: 'failed', errorCode: 'no_output' } });
  }, { timeout: 3500 });

  // Sibling follow-up B completes on the SAME shared session — its completed
  // record is the protection evidence the sibling check must read.
  failSpawn = false;
  const later = await post('sibling-read-fault-later-key', sessionId);
  const triggerB = later.body.triggerId;
  const ds = workerPool.findActiveBySessionId(sessionId)!;
  workerPool.__testOnly_deliverFinalOutput(ds, { type: 'final_output', content: 'SIBLING_OK', lastUuid: triggerB, turnId: triggerB }, 'test', 0);
  expect(await poll(sessionId, triggerB)).toMatchObject({ status: 200, body: { state: 'completed' } });

  // The strict sibling evidence read faults (EIO/EISDIR class). The reconcile
  // must route the throw into its fail-closed catch: reject the sweep and do
  // NOT quarantine+close the healthy shared session (the old soft load turned
  // this into "no sibling" and closed it — R11 finding 2).
  const siblingSpy = vi.spyOn(asyncTriggerStore, 'hasOtherOwnedTrigger');
  siblingSpy.mockImplementation(() => {
    const err = new Error('EISDIR: injected sibling evidence read fault') as NodeJS.ErrnoException;
    err.code = 'EISDIR';
    throw err;
  });

  registry.clear();
  await expect(reconcileIdempotencyLeasesOnBoot(app, 'new-boot-read-fault')).rejects.toThrow(/failed to converge/);

  expect(closeSession).not.toHaveBeenCalled();
  expect(sessionStore.getOwnedSession(sessionId)?.status).toBe('active');
  siblingSpy.mockRestore();
  expect(asyncTriggerStore.lookup(sessionId, triggerB)?.result).toMatchObject({ status: 'completed' });
  expect(asyncTriggerStore.lookup(sessionId, triggerA)?.result).toMatchObject({ status: 'failed', reason: 'dispatch_unknown' });
});

it('marginal re-entry nested broker-retirement late rejection converges the deferred async turn', async () => {
  vi.stubEnv('BOTMUX_TIME_SCALE', '0.15');
  const { post, poll, registry, onWorkerGenerationRetired, closeSession } = await startFixture();
  __testOnly_resetBytedcliWorkerRetirement();
  const spawn = vi.fn(() => fakeWorker());
  workerPool.__testOnly_setWorkerSpawner(spawn);
  vi.spyOn(workerBudget, 'checkWorkerAdmission')
    .mockReturnValueOnce(memoryAvailable(3900))
    .mockReturnValue(memoryAvailable(8192));
  onWorkerGenerationRetired.mockImplementation(async () => {
    throw new Error('injected broker retirement failure');
  });

  const opening = await post('nested-retire-marginal-key');
  const { sessionId } = opening.body.target;
  const triggerId = opening.body.triggerId;
  expect(opening).toMatchObject({ status: 200, body: { action: 'queued' } });

  // The initial fork passed the broker gate with the seam off and took the
  // marginal memory defer. Arm the strict broker-retirement seam before the
  // marginal recheck's recursive fork enters it; the async retire failure then
  // delivers a LATE rejected admission after the re-entry window closed.
  const ds = workerPool.findActiveBySessionId(sessionId)!;
  ds.session.bytecloudBrokerStrict = true;
  ds.workerGeneration = 1;

  await vi.waitFor(async () => {
    const read = await poll(sessionId, triggerId);
    expect(read).toMatchObject({ status: 200, body: { ok: true, state: 'failed', triggerId, errorCode: 'no_output' } });
  }, { timeout: 15_000 });

  expect(onWorkerGenerationRetired).toHaveBeenCalledOnce();
  expect(spawn).not.toHaveBeenCalled();
  expect(asyncTriggerStore.lookup(sessionId, triggerId)?.result).toMatchObject({
    status: 'failed', reason: 'dispatch_unknown', errorCode: 'no_output',
  });
  expect(closeSession).not.toHaveBeenCalled();
  registry.clear();
});

it('device-isolation replay routes a nested broker-retirement late rejection to replay failure convergence', async () => {
  vi.stubEnv('BOTMUX_TIME_SCALE', '0.05');
  const { post, poll, registry, onWorkerGenerationRetired } = await startFixture();
  __testOnly_resetBytedcliWorkerRetirement();
  const spawn = vi.fn(() => fakeWorker());
  workerPool.__testOnly_setWorkerSpawner(spawn);
  vi.spyOn(workerBudget, 'checkWorkerAdmission')
    .mockReturnValueOnce(memoryAvailable(3900))
    .mockReturnValue(memoryAvailable(8192));

  // POST first through the marginal memory defer (response carries target);
  // then arm the device freeze so the marginal recheck's recursive fork is
  // deferred into the device-isolation replay path.
  const opening = await post('nested-replay-key');
  const { sessionId } = opening.body.target;
  const triggerId = opening.body.triggerId;
  expect(opening).toMatchObject({ status: 200, body: { action: 'queued' } });

  const nonce = 'c'.repeat(32);
  acquireDeviceIsolationFreeze({
    nonce,
    inventoryGeneration: 'g-replay-nested',
    leaseIdFactory: () => 'lease-replay-nested',
  });
  // Let the marginal recheck reach the device-freeze deferral (same fixed
  // window as the existing freeze-replay regressions).
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(spawn).not.toHaveBeenCalled();

  // Arm the broker seam while the replay is still gated by the freeze; after
  // release the replay fork passes the device gate and enters the broker
  // retirement defer, whose async failure rejects late through the replay
  // admission wrapper (the second R11 finding-1 site).
  const ds = workerPool.findActiveBySessionId(sessionId)!;
  ds.session.bytecloudBrokerStrict = true;
  ds.workerGeneration = 1;
  onWorkerGenerationRetired.mockImplementation(async () => {
    throw new Error('injected replay retirement failure');
  });
  releaseDeviceIsolationFreeze({ nonce, leaseId: 'lease-replay-nested' });

  await vi.waitFor(async () => {
    const read = await poll(sessionId, triggerId);
    expect(read).toMatchObject({ status: 200, body: { ok: true, state: 'failed', triggerId, errorCode: 'no_output' } });
  }, { timeout: 15_000 });

  expect(onWorkerGenerationRetired).toHaveBeenCalledOnce();
  expect(spawn).not.toHaveBeenCalled();
  expect(asyncTriggerStore.lookup(sessionId, triggerId)?.result).toMatchObject({
    status: 'failed', reason: 'dispatch_unknown', errorCode: 'no_output',
  });
  registry.clear();
});

it.each([
  { cliId: 'claude-code', mode: 'hard', keyed: true, unavailable: false, recovered: false, sibling: false },
  { cliId: 'claude-code', mode: 'hard', keyed: false, unavailable: false, recovered: false, sibling: false },
  { cliId: 'claude-code', mode: 'hard', keyed: true, unavailable: true, recovered: false, sibling: false },
  { cliId: 'claude-code', mode: 'marginal', keyed: true, unavailable: false, recovered: false, sibling: false },
  { cliId: 'claude-code', mode: 'marginal', keyed: true, unavailable: true, recovered: false, sibling: true },
  { cliId: 'claude-code', mode: 'marginal', keyed: true, unavailable: false, recovered: true, sibling: false },
  { cliId: 'codex', mode: 'hard', keyed: true, unavailable: false, recovered: false, sibling: false },
] as const)('cold append $cliId $mode (keyed=$keyed, store unavailable=$unavailable, recovered=$recovered, sibling=$sibling)',
  async ({ cliId, mode, keyed, unavailable, recovered, sibling }) => {
    const { closeSession, onMemoryAdmissionBlocked, registry, post, poll } = await startFixture(cliId);
    const precedingWorker = fakeWorker();
    const resumedWorker = fakeWorker();
    const spawn = vi.fn().mockReturnValueOnce(precedingWorker).mockReturnValue(resumedWorker);
    workerPool.__testOnly_setWorkerSpawner(spawn);
    const available = memoryAvailable(8192);
    const denied = memoryAvailable(1024);
    const check = vi.spyOn(workerBudget, 'checkWorkerAdmission').mockReturnValue(available);
    const opened = await post('session-opening-key');
    const sessionId = opened.body.target.sessionId;
    const openingTurn = opened.body.triggerId;
    const ds = workerPool.findActiveBySessionId(sessionId)!;
    expect(ds.worker).toBe(precedingWorker);
    const deliver = (turnId: string, content: string) => workerPool.__testOnly_deliverFinalOutput(ds, {
      type: 'final_output', content, lastUuid: turnId, turnId,
    }, 'test', 0);
    deliver(openingTurn, 'OPENING_DONE');
    expect(await poll(sessionId, openingTurn)).toMatchObject({
      status: 200, body: { state: 'completed', output: { content: 'OPENING_DONE' } },
    });

    ds.initConfig!.backendType = 'tmux';
    workerPool.__testOnly_setSuspendBackingVerifier(() => true);
    expect(await workerPool.suspendWorkerAsync(ds, 'manual_suspend')).toBe(true);
    expect(ds.worker).toBeNull();
    expect(sessionStore.getOwnedSession(sessionId)).toMatchObject({ status: 'active', suspendedColdResume: true });

    check.mockClear().mockReturnValue(recovered ? available : denied);
    if (mode === 'marginal') check.mockReturnValueOnce(memoryAvailable(3900));
    if (sibling) check.mockReturnValueOnce(available);
    vi.stubEnv('BOTMUX_TIME_SCALE', '0.01');
    let releaseReclaim: () => void = () => {};
    const reclaim = mode === 'marginal' ? vi.spyOn(idleSweeper, 'reclaimIdleWorkersForAdmissionAfterTurnDrain')
      .mockImplementation(() => new Promise(resolve => { releaseReclaim = () => resolve([]); })) : undefined;
    const writeFailure = unavailable ? vi.spyOn(asyncTriggerStore, 'recordTerminalFailureStrict')
      .mockImplementation(() => { throw new Error('fixture storage unavailable'); }) : undefined;

    try {
      const key = keyed ? 'cold-follow-up-key' : undefined;
      const append = () => post(key, sessionId);
      const result = await append();
      const triggerId = result.body.triggerId;
      expect(triggerId).not.toBe(openingTurn);
      if (key) {
        expect(idempotencyStore.lookup(app, sessionId + '\0' + key, 'turn')).toMatchObject({ state: 'attempting', triggerId });
      }
      const read = () => poll(sessionId, triggerId);
      const failure = { state: 'failed', triggerId, terminalErrorCode: 'host_memory_admission_rejected' };
      const unknown = { status: 500, body: { ok: false, errorCode: 'trigger_failed', triggerId } };

      let siblingId: string | undefined;
      if (reclaim) {
        expect(result).toMatchObject({ status: 200, body: { action: 'queued', triggerId } });
        expect(reclaim).toHaveBeenCalledOnce();
        expect(onMemoryAdmissionBlocked).not.toHaveBeenCalled();
        expect(await read()).toMatchObject({ status: 200, body: { state: 'running', triggerId } });
        if (key) {
          const reuse = { status: 200, body: { action: 'queued', triggerId, turnIdempotencyKey: key, idempotent: true } };
          expect(await append()).toMatchObject(reuse);
          // Force the read-before-claim race so the existing lease is found at
          // the locked claim rather than the optimistic lookup.
          const lookup = vi.spyOn(idempotencyStore, 'lookup').mockReturnValueOnce(undefined);
          expect(await append()).toMatchObject(reuse);
          lookup.mockRestore();
        }
        if (sibling) {
          const later = await post('sibling-key', sessionId);
          expect(later).toMatchObject({ status: 200, body: { action: 'queued' } });
          siblingId = later.body.triggerId;
          expect(ds.worker).toBe(resumedWorker);
        }
        releaseReclaim();
      } else if (writeFailure) {
        expect(result).toMatchObject(unknown);
        expect(result.body.state).toBeUndefined();
      } else {
        expect(result).toMatchObject({ status: 200, body: { ok: false, ...failure } });
      }

      if (recovered) {
        await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2), { timeout: 2500 });
        expect(check).toHaveBeenCalledTimes(3);
        expect(onMemoryAdmissionBlocked).not.toHaveBeenCalled();
        expect(ds.asyncTriggerResults?.get(triggerId)?.awaitingWorkerAdmission).toBeUndefined();
        deliver(triggerId, 'RECOVERED_DONE');
        expect(await read()).toMatchObject({ status: 200, body: { state: 'completed', output: { content: 'RECOVERED_DONE' } } });
        return;
      }

      await vi.waitFor(() => expect(onMemoryAdmissionBlocked).toHaveBeenCalledOnce(), { timeout: 2500 });
      expect(check).toHaveBeenCalledTimes(mode === 'hard' ? 1 : sibling ? 3 : 2);
      expect(spawn).toHaveBeenCalledTimes(sibling ? 2 : 1);
      if (writeFailure) {
        expect(asyncTriggerStore.lookup(sessionId, triggerId)?.result.status).toBe('pending');
        const failedRead = await read();
        expect(failedRead).toMatchObject(unknown);
        expect(failedRead.body.state).toBeUndefined();
        if (key) expect(await append()).toMatchObject(unknown);
        writeFailure.mockRestore();
      }

      if (key) {
        const replay = { status: 200, body: { ok: false, ...failure, turnIdempotencyKey: key, idempotent: true } };
        expect(await append()).toMatchObject(replay);
        const lookup = vi.spyOn(idempotencyStore, 'lookup').mockReturnValueOnce(undefined);
        expect(await append()).toMatchObject(replay);
        lookup.mockRestore();
      }
      expect(await read()).toMatchObject({ status: 200, body: { ok: true, ...failure } });
      expect(asyncTriggerStore.lookup(sessionId, triggerId)).toMatchObject({
        ownerLarkAppId: app, result: { status: 'failed', reason: 'turn_terminal', terminalErrorCode: failure.terminalErrorCode },
      });
      expect(ds.idempotentAsyncTurns?.has(triggerId) ?? false).toBe(false);
      if (siblingId) {
        expect(ds.worker).toBe(resumedWorker);
        deliver(siblingId, 'SIBLING_DONE');
        expect(await poll(sessionId, siblingId)).toMatchObject({
          status: 200, body: { state: 'completed', output: { content: 'SIBLING_DONE' } },
        });
      }
      registry.clear();
      const quarantined = await reconcileIdempotencyLeasesOnBoot(app, 'different-boot');
      expect(quarantined.has(sessionId)).toBe(false);
      expect(closeSession).not.toHaveBeenCalled();
      expect(sessionStore.getOwnedSession(sessionId)?.status).toBe('active');
      expect(await read()).toMatchObject({ status: 200, body: failure });
      expect(await poll(sessionId, openingTurn)).toMatchObject({ status: 200, body: { state: 'completed' } });
    } finally {
      releaseReclaim();
    }
  });
