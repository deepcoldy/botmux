import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionController } from '../src/core/session-controller.js';
import { publishCliSessionIdToDaemon } from '../src/core/cli-session-id-publisher.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import { sameWorker } from '../src/services/session-contract.js';
import type { RuntimeEventBinding } from '../src/services/session-event-scope.js';
import type { DaemonSession } from '../src/core/types.js';
import type { WorkerToDaemon } from '../src/types.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { loadWorkerPoolClosure } from './helpers/worker-pool-function-harness.js';

const fixtureConfig = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../src/config.js', () => ({ config: { session: { get dataDir() { return fixtureConfig.dataDir; } } } }));
const resources: Array<{ data: string; store: SessionContractStore }> = [];
afterEach(() => {
  for (const { data, store } of resources.splice(0)) {
    store.close(); rmSync(data, { recursive: true, force: true });
  }
});

/** Execute the real spawn wrapper, worker IPC chain, contract store/gateway and
 * daemon native-ID handler. Only OS process creation is replaced by a controlled
 * boundary so races can be placed precisely while spawnCliBody is awaiting. */
function fixture() {
  const data = mkdtempSync(join(tmpdir(), 'rpc-native-persist-'));
  fixtureConfig.dataDir = data;
  const appId = 'cli_rpc_native_persistence';
  const ref = { appId, sessionId: 'rpc-native-session' };
  const store = new SessionContractStore(data, appId); resources.push({ data, store });
  const ds = { larkAppId: appId, chatId: 'oc_test', cliReadyGeneration: 0,
    session: { sessionId: ref.sessionId, larkAppId: appId, status: 'active', cliId: 'codex',
      cliConfigDir: join(data, 'frozen-home'), agentFrozen: true },
  } as DaemonSession;
  const controller = new SessionController(ds, store);
  const workerRef = controller.bindWorker(1).worker;
  const execution = controller.admitInput('opening-turn', 1);
  const scope = new WorkerSessionEventScope(ref, workerRef);
  scope.noteAdmission({ ref: execution, phase: 'queued' });
  const wires: WorkerToDaemon[] = [];
  const persisted: unknown[] = [];
  const deliveries: Promise<void>[] = [];
  const reservations = new Map<string, (allowed: boolean) => void>();
  const workerProcess = { send: vi.fn() }; ds.worker = workerProcess as any;
  const poolEnv: any = { sessionController: controller, contractWorker: workerRef,
    ds, worker: workerProcess, sameWorker, workerGeneration: 1,
    logger: { debug: vi.fn(), warn: vi.fn() }, t: 'rpc-native-test', botCfg: {},
    sessionCliId: () => 'codex', isLocalCliOpenReady: () => false,
    managedAuxUiSuppressed: () => true, syncAntigravityGroupTitle: vi.fn(),
    isSharedAdoptSession: () => false, recordOwnershipForDaemonSession: vi.fn(),
    noteProjectAssociationChanged: vi.fn(),
    sessionStore: { updateSession: (session: unknown) => persisted.push(structuredClone(session)) },
  };
  poolEnv.handleLegacyWorkerMessage = loadWorkerPoolClosure('handleLegacyWorkerMessage', poolEnv);
  const handle = loadWorkerPoolClosure<(message: WorkerToDaemon) => Promise<void>>('handleWorkerMessage', poolEnv);
  const cfg = { cliId: 'codex', sessionId: ref.sessionId, backendType: 'tmux', prompt: '',
    sessionCommand: { execution }, cliConfigDir: ds.session.cliConfigDir };
  const env: any = { workerSessionEventScope: scope, sessionId: ref.sessionId,
    pendingRuntimeReservations: reservations, backend: null,
    codexRpcEngine: { appServerPid: 333 }, remoteThreadId: 'rpc-thread-1',
    effectiveBackendType: 'tmux', readProcessStartIdentity: (pid: number) => `start${pid}`,
    lastInitConfig: cfg, cliAdapter: {}, publishedCliInputBacklog: undefined,
    closeRequested: false, activeRestartAttemptId: undefined,
    workerIpcPayload: (message: WorkerToDaemon) => message, isWorkflowWorker: () => false,
    log: vi.fn(), publishCliSessionIdToDaemon, setCaptureIdentity: vi.fn(),
    CliSpawnSupersededError: class extends Error {},
    spawnCliBody: vi.fn(async () => { env.backend = { cliPid: 444 }; return { effectiveInitialPrompt: '' }; }),
    process: { send: (message: WorkerToDaemon) => {
      wires.push(message);
      if (message.type === 'runtime_binding_started') {
        controller.reserveBinding(message.bindingId, workerRef);
        reservations.get(message.bindingId)?.(true);
      } else if (message.type === 'runtime_binding') {
        const bound = controller.bindRuntime(message.bindingId, workerRef, message.identity);
        scope.assign(message.bindingId, bound.ref);
      } else if (message.type === 'runtime_binding_aborted') {
        controller.abandonBinding(message.bindingId, workerRef, message.sessionContract!.eventId);
        scope.confirmAbortedStart(message.bindingId);
      } else if (message.type === 'cli_session_id') deliveries.push(handle(message));
    } },
  };
  for (const name of ['nativeSessionForkPending', 'runtimeIdentityForContract', 'publishRuntimeContract',
    'refreshActiveRuntimeContract', 'observeContractNativeSession', 'sessionEventMetadata', 'send', 'persistCliSessionId']) {
    env[name] = loadWorkerFunction(name, env);
  }
  const spawn = loadWorkerFunction<(config: any) => Promise<unknown>>('spawnCli', env);
  const settle = async () => { await Promise.all(deliveries.splice(0)); };
  return { data, ref, ds, store, controller, workerRef, scope, env, cfg, wires, persisted, spawn, settle, execution, poolEnv };
}

async function publishBeforeBinding(s: ReturnType<typeof fixture>) {
  s.env.persistCliSessionId('rpc-thread-1');
  await s.settle();
  expect(s.wires).toHaveLength(1);
  expect(s.wires[0].sessionContract?.scope).toEqual({});
  expect(s.poolEnv.logger.debug).toHaveBeenCalledWith(expect.stringContaining('runtime_scope_missing'));
  expect(s.env.lastInitConfig.cliSessionId).toBe('rpc-thread-1');
  expect(s.ds.session.cliSessionId).toBeUndefined();
  expect(s.persisted).toEqual([]);
  s.wires.length = 0;
}

describe('RPC native identity persistence after runtime binding', () => {
  it('persists the early RPC ID through the real daemon handler after spawn binds its runtime', async () => {
    const s = fixture(); await publishBeforeBinding(s);
    await s.spawn(s.cfg); await s.settle();
    expect(s.ds.session.cliSessionId).toBe('rpc-thread-1');
    expect(s.persisted).toEqual([expect.objectContaining({ cliSessionId: 'rpc-thread-1',
      cliConfigDir: s.cfg.cliConfigDir, agentFrozen: true })]);
    expect(s.store.runtime(s.ref)?.identity?.nativeSessionId).toBe('rpc-thread-1');
    expect(s.store.execution(s.ref, s.execution.executionId)).toMatchObject({ phase: 'queued' });
    expect(s.store.execution(s.ref, s.execution.executionId)?.runtime).toBeUndefined();
  });

  it('keeps the RPC ID when the same viewer resolves from launcher PID to real CLI PID', async () => {
    const s = fixture(); await publishBeforeBinding(s);
    let launcherBinding: RuntimeEventBinding | undefined;
    s.env.spawnCliBody = async () => {
      launcherBinding = s.scope.currentBinding();
      s.env.backend = { cliPid: 444 };
      await s.env.publishRuntimeContract(launcherBinding);
      s.env.backend = { cliPid: 555 };
      return { effectiveInitialPrompt: '' };
    };
    await s.spawn(s.cfg); await s.settle();
    expect(s.scope.currentBinding()).not.toBe(launcherBinding);
    expect(s.scope.bindingSharesCurrentProcess(launcherBinding!.bindingId)).toBe(true);
    expect(s.ds.session.cliSessionId).toBe('rpc-thread-1');
    expect(s.persisted).toHaveLength(1);
    expect(s.store.runtime(s.ref)?.identity).toMatchObject({ physicalId: '555:start555', nativeSessionId: 'rpc-thread-1' });
  });

  it.each(['engine', 'thread', 'scope', 'process', 'close'] as const)(
    'does not re-publish an old RPC ID after %s changes during spawn', async race => {
      const s = fixture(); await publishBeforeBinding(s);
      s.env.spawnCliBody = async () => {
        s.env.backend = { cliPid: 444 };
        if (race === 'engine') s.env.codexRpcEngine = { appServerPid: 999 };
        if (race === 'thread') s.env.remoteThreadId = 'replacement-thread';
        if (race === 'scope') s.env.workerSessionEventScope = new WorkerSessionEventScope(s.ref, s.workerRef);
        if (race === 'process') s.scope.beginRuntime();
        if (race === 'close') s.env.closeRequested = true;
        return { effectiveInitialPrompt: '' };
      };
      await s.spawn(s.cfg); await s.settle();
      expect(s.wires.filter(message => message.type === 'cli_session_id')).toEqual([]);
      expect(s.ds.session.cliSessionId).toBeUndefined();
      expect(s.persisted).toEqual([]);
    },
  );

  it('does not publish the pending ID when its viewer never starts', async () => {
    const s = fixture(); await publishBeforeBinding(s);
    s.env.spawnCliBody = async () => { throw new Error('viewer spawn failed'); };
    await expect(s.spawn(s.cfg)).rejects.toThrow('viewer spawn failed'); await s.settle();
    expect(s.wires.filter(message => message.type === 'cli_session_id')).toEqual([]);
    expect(s.persisted).toEqual([]);
  });

  it('does not manufacture a native ID for an ordinary paste-mode spawn', async () => {
    const s = fixture(); s.env.codexRpcEngine = undefined; s.env.remoteThreadId = undefined;
    await s.spawn(s.cfg); await s.settle();
    expect(s.wires.filter(message => message.type === 'cli_session_id')).toEqual([]);
    expect(s.persisted).toEqual([]);
  });
});
