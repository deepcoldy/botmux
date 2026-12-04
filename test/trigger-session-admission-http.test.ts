import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { TmuxBackend } from '../src/adapters/backend/tmux-backend.js';
import { tmuxSocketPathIn } from '../src/adapters/backend/tmux-socket-root.js';
import { config } from '../src/config.js';
import * as botRegistry from '../src/bot-registry.js';
import * as workerBudget from '../src/core/worker-budget.js';
import * as workerPool from '../src/core/worker-pool.js';
import { setLarkAppId, startIpcServer, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import * as sessionStore from '../src/services/session-store.js';
import * as asyncTriggerStore from '../src/services/async-trigger-store.js';
import * as idempotencyStore from '../src/services/idempotency-store.js';
import { outputDeliveryJournal } from '../src/services/output-delivery-journal.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import { reconcileIdempotencyLeasesOnBoot } from '../src/core/trigger-session.js';
import type { DaemonSession } from '../src/core/types.js';
import * as processIdentity from '../src/utils/process-identity.js';
import type { NativeStatusRelayWitness } from '../src/types.js';

const app = 'local_admission_test';
const gib = 1024 ** 3;
const dataDir = config.session.dataDir;
let root: string | undefined;
let handle: IpcServerHandle | undefined;
let journal: ReturnType<typeof outputDeliveryJournal> | undefined;

afterEach(async () => {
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

async function startFixture(cliId: 'claude-code' | 'codex' = 'claude-code') {
  root = mkdtempSync(join(dataDir, 'trigger-admission-'));
  config.session.dataDir = root;
  sessionStore.init(app);
  vi.spyOn(botRegistry, 'getBot').mockReturnValue({ config: {
    apiOnly: true, cliId, larkAppId: app, larkAppSecret: '', defaultWorkingDir: root,
  }, botName: 'Offline', botOpenId: 'ou_bench' } as ReturnType<typeof botRegistry.getBot>);
  const onMemoryAdmissionBlocked = vi.fn();
  const suppressedReply = vi.fn(async () => '');
  const closeSession = vi.fn();
  const registry = new Map<string, DaemonSession>();
  workerPool.initWorkerPool({ larkAppId: app, onMemoryAdmissionBlocked, sessionReply: suppressedReply,
    getSessionWorkingDir: () => root!, getActiveCount: () => 0, closeSession });
  workerPool.setActiveSessionsRegistry(registry);
  setLarkAppId(app);
  handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true, coreOnlyPublicRoutes: true });
  const endpoint = `http://127.0.0.1:${handle.port}`;
  const post = async (key?: string, sessionId?: string) => {
    const request = { source: { type: 'webhook' }, target: { kind: 'turn', botId: app, ...(sessionId ? { sessionId } : {}) }, instruction: 'Run the offline acceptance test',
      envelope: { format: 'text', sourceName: 'repro', trusted: false }, options: { asyncReturnSessionId: true,
        ...(key ? sessionId ? { turnIdempotencyKey: key } : { idempotencyKey: key } : {}) } };
    const response = await fetch(endpoint + '/api/trigger', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) });
    return { status: response.status, body: await response.json() };
  };
  const poll = async (sessionId: string, triggerId: string) => {
    const response = await fetch(`${endpoint}/api/sessions/${sessionId}/trigger-result?triggerId=${triggerId}`);
    return { status: response.status, body: await response.json() };
  };
  return { onMemoryAdmissionBlocked, suppressedReply, closeSession, registry, post, poll };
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

it.each([false, true])('a marginal retry with healthy memory does not produce a host-memory terminal (launch error=%s)', async launchError => {
  const { onMemoryAdmissionBlocked, post, poll } = await startFixture();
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
  expect(asyncTriggerStore.lookup(sessionId, triggerId)?.result.status).toBe('pending');
  expect(await poll(sessionId, triggerId)).toMatchObject({ status: 200, body: { state: 'running' } });
  if (launchError) {
    expect(workerPool.findActiveBySessionId(sessionId)?.worker).toBeNull();
  } else {
    expect(onMemoryAdmissionBlocked).not.toHaveBeenCalled();
    const ds = workerPool.findActiveBySessionId(sessionId)!;
    expect(ds.worker).toBe(child);
    expect(ds.asyncTriggerResults?.get(triggerId)?.awaitingWorkerAdmission).toBeUndefined();
    workerPool.__testOnly_deliverFinalOutput(ds, { type: 'final_output', content: 'DONE', lastUuid: triggerId, turnId: triggerId }, 'test', 0);
    expect(await poll(sessionId, triggerId)).toMatchObject({ status: 200, body: { state: 'completed', output: { content: 'DONE' } } });
  }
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
