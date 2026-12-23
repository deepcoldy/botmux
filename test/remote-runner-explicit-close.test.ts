import { InternalTaskWorkerInbox } from '../src/services/internal-task-transport.js';
import { internalTaskFingerprint } from '../src/services/internal-task-protocol.js';
import { reconcileInternalWorkerCancellation } from '../src/services/internal-task-worker-runtime.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';

const { listChatPinsMock } = vi.hoisted(() => ({
  listChatPinsMock: vi.fn(async () => []),
}));

vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({ resolvedAllowedUsers: [], config: {} })),
  getBotBrand: vi.fn(() => 'feishu'),
  getAllBots: vi.fn(() => []),
  loadBotConfigs: vi.fn(),
  resolveBrandLabel: vi.fn(() => undefined),
}));

vi.mock('../src/adapters/backend/mojo-backend.js', () => ({
  cancelMojoSessionById: vi.fn(async () => ({ kind: 'cancelled' as const })),
  MojoBackend: class {},
}));

vi.mock('../src/adapters/backend/riff-backend.js', () => ({
  hashUrlForLog: vi.fn(() => 'riffhash'),
  cancelRiffTaskById: vi.fn(async () => true),
  RiffBackend: class {},
}));

vi.mock('../src/im/lark/client.js', () => ({
  updateMessage: vi.fn(),
  deleteMessage: vi.fn(),
  sendEphemeralCard: vi.fn(),
  sendUserMessage: vi.fn(),
  addReaction: vi.fn(),
  removeReaction: vi.fn(),
  getMessageChatId: vi.fn(),
  pinMessage: vi.fn(),
  unpinMessage: vi.fn(async () => true),
  listChatPins: (...args: unknown[]) => listChatPinsMock(...args),
  MessageWithdrawnError: class extends Error {},
}));

vi.mock('../src/services/frozen-card-store.js', () => ({
  loadFrozenCards: vi.fn(() => new Map()),
  saveFrozenCards: vi.fn(),
  deleteFrozenCards: vi.fn(),
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

import {
  __testOnly_setRemoteRunnerExplicitCloseWake,
  __testOnly_setupWorkerHandlers,
  __testOnly_wakeRemoteRunnerWorkerForExplicitClose,
  closeSession,
  findActiveBySessionId,
  initWorkerPool,
  setActiveSessionsRegistry,
} from '../src/core/worker-pool.js';
import type { DaemonToWorker } from '../src/types.js';
import { controllerForSession } from '../src/core/session-controller.js';
import { admitSessionCommand } from '../src/services/session-command-gateway.js';
import { spawnTsScript } from './helpers/ts-runner.js';
import * as sessionStore from '../src/services/session-store.js';

let dataDir: string;
let previousDataDir: string;

function createFakeWorker(): EventEmitter & {
  killed: boolean;
  send: ReturnType<typeof vi.fn>;
  exitCode: number | null;
  signalCode: string | null;
  kill: ReturnType<typeof vi.fn>;
} {
  const worker = Object.assign(new EventEmitter(), {
    killed: false,
    exitCode: null as number | null,
    signalCode: null as string | null,
    kill: vi.fn(),
    send: vi.fn(),
  });
  worker.send.mockImplementation((message: { type: string; requestId?: string }) => {
    if (message.type === 'close' && message.requestId) {
      queueMicrotask(() => worker.emit('message', {
        type: 'close_result',
        requestId: message.requestId,
        ok: true,
      }));
    } else if (message.type === 'close_commit') {
      queueMicrotask(() => {
        worker.exitCode = 0;
        worker.emit('exit', 0, null);
      });
    }
  });
  return worker;
}

function createFixture(liveWorker: boolean): {
  ds: DaemonSession;
  worker: (EventEmitter & { killed: boolean; send: ReturnType<typeof vi.fn> }) | null;
} {
  sessionStore.init('app');
  const session = sessionStore.createSession('oc_remote', 'om_remote', 'remote close', 'group');
  session.larkAppId = 'app';
  session.scope = 'chat';
  session.backendType = 'remote-runner';
  session.remoteBackendState = {
    version: 1,
    provider: 'test-provider',
    generation: 1,
    remoteSessionId: 'remote-1',
    agentThreadId: 'thread-1',
  };
  sessionStore.updateSession(session);

  const worker = liveWorker ? createFakeWorker() : null;
  const ds = {
    larkAppId: 'app',
    chatId: session.chatId,
    chatType: 'group',
    scope: 'chat',
    worker,
    workerReady: liveWorker,
    session,
    initConfig: { backendType: 'remote-runner' },
  } as unknown as DaemonSession;
  if (worker) __testOnly_setupWorkerHandlers(ds, worker as never);
  setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
  return { ds, worker };
}

function canonicalFixture(online = true, liveWorker = true) {
  const fixture = createFixture(liveWorker);
  const controller = controllerForSession(fixture.ds, true)!;
  const bootstrap = controller.bindWorker(fixture.ds.workerGeneration ?? 0);
  if (online) controller.store.apply(controller.ref, { type: 'worker_online', worker: bootstrap.worker });
  return { ...fixture, controller, bootstrap };
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-remote-close-'));
  previousDataDir = config.session.dataDir;
  config.session.dataDir = dataDir;
  listChatPinsMock.mockResolvedValue([]);
  initWorkerPool({
    sessionReply: vi.fn(async () => 'om_reply'),
    getSessionWorkingDir: () => '/repo',
    getActiveCount: () => 1,
    closeSession: vi.fn(),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  __testOnly_setRemoteRunnerExplicitCloseWake();
  setActiveSessionsRegistry(new Map());
  config.session.dataDir = previousDataDir;
  sessionStore.init('test-app');
  rmSync(dataDir, { recursive: true, force: true });
});

describe('remote runner explicit close', () => {
  it('closes a handshaken canonical worker while input readiness is fenced', async () => {
    vi.useFakeTimers();
    try {
      const { ds, worker, controller } = canonicalFixture();
      expect(ds.workerReady).toBe(true);
      const closing = closeSession(ds.session.sessionId);
      expect(ds.workerReady).toBe(false);
      expect(controller.allowsInput()).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      await expect(closing).resolves.toMatchObject({ ok: true, outcome: 'closed' });
      expect(worker!.send.mock.calls.some(([message]) => message.type === 'close')).toBe(true);
      expect(controller.store.read(controller.ref)?.lifecycle).toBe('closed');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['idle', 'dormant', 'active'] as const)('closes a real %s canonical worker through provider cancel ACK', async mode => {
    const { ds } = createFixture(false);
    const commandsPath = join(dataDir, 'commands.jsonl');
    const provider = join(dataDir, 'provider.mjs');
    writeFileSync(provider, `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
const emit = event => process.stdout.write(JSON.stringify({ protocol: 'botmux.remote-runner', version: 1, ...event }) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const command = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(commandsPath)}, JSON.stringify(command) + '\\n');
  if (command.type === 'hello') emit({ type: 'hello', requestId: command.requestId, provider: 'test-provider', capabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status'] });
  if (command.type === 'resume') emit({ type: 'ready', requestId: command.requestId, state: command.state });
  if (command.type === 'turn') emit({ type: 'status', requestId: command.requestId, status: 'busy' });
  if (command.type === 'cancel') emit({ type: 'status', requestId: command.requestId, status: 'closed' });
});
`);
    chmodSync(provider, 0o755);
    const controller = controllerForSession(ds, true)!;
    const operation = mode === 'dormant' ? controller.beginControl('close').operation : undefined;
    if (operation) controller.controlStarted(operation.operationId);
    const bootstrap = controller.bindWorker(1);
    ds.workerGeneration = ds.session.workerGeneration = 1;
    const init = {
      type: 'init', sessionId: ds.session.sessionId, chatId: ds.chatId,
      rootMessageId: ds.session.rootMessageId, workingDir: dataDir,
      cliId: 'remote-runner', cliPathOverride: provider, backendType: 'remote-runner',
      backendConfig: { expectedProvider: 'test-provider', operationTimeoutMs: 1000 },
      remoteBackendState: ds.session.remoteBackendState, prompt: '',
      larkAppId: 'app', larkAppSecret: 'test', sessionContract: bootstrap,
      ...(operation ? { sessionCommand: { version: 2 as const, operationId: operation.operationId } } : {}),
    } satisfies DaemonToWorker;
    ds.initConfig = init;
    const child = spawnTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'), env: { ...process.env, SESSION_DATA_DIR: dataDir,
        BOTS_CONFIG: join(dataDir, 'bots.json'), BOTMUX_SESSION_ID: ds.session.sessionId,
        LARK_APP_ID: 'app', LARK_APP_SECRET: 'test' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    ds.worker = child;
    const logs: string[] = [];
    child.stdout?.on('data', chunk => logs.push(String(chunk)));
    child.stderr?.on('data', chunk => logs.push(String(chunk)));
    child.on('message', message => logs.push(JSON.stringify(message)));
    __testOnly_setupWorkerHandlers(ds, child, undefined, 1);
    try {
      child.send(init);
      await vi.waitFor(() => expect(controller.store.read(controller.ref)?.workerOnline, logs.join('')).toBe(true), { timeout: 15_000 });
      if (mode === 'active') {
        controller.admitInput('active-turn', 1);
        child.send({ type: 'message', content: 'keep running', turnId: 'active-turn', dispatchAttempt: 1 });
        await vi.waitFor(() => expect(readFileSync(commandsPath, 'utf8')).toContain('"type":"turn"'));
      }
      const result = await closeSession(ds.session.sessionId);
      expect(result, logs.join('\n')).toMatchObject({ ok: true, outcome: 'closed' });
      const commands = readFileSync(commandsPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(commands.map(command => command.type)).toContain('cancel');
      expect(commands.map(command => command.type)).not.toContain('start');
      if (mode !== 'active') expect(commands.map(command => command.type)).not.toContain('turn');
      expect(findActiveBySessionId(ds.session.sessionId)).toBeUndefined();
      expect(controller.store.read(controller.ref)?.lifecycle).toBe('closed');
      expect(sessionStore.getSession(ds.session.sessionId)?.status).toBe('closed');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  });

  it('re-resolves the replacement runtime when a dormant close wakes a new worker', async () => {
    const { ds } = createFixture(false);
    const controller = controllerForSession(ds, true)!;
    const predecessor = controller.bindWorker(0).worker;
    const oldRuntime = controller.reserveBinding('binding-close-predecessor', predecessor);
    controller.bindRuntime('binding-close-predecessor', predecessor, {
      backend: 'remote-runner', physicalId: 'provider-1:old', nativeSessionId: 'remote-1', proof: 'process_start',
    });

    const commandsPath = join(dataDir, 'commands.jsonl');
    const provider = join(dataDir, 'provider.mjs');
    writeFileSync(provider, `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
const emit = event => process.stdout.write(JSON.stringify({ protocol: 'botmux.remote-runner', version: 1, ...event }) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const command = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(commandsPath)}, JSON.stringify(command) + '\\n');
  if (command.type === 'hello') emit({ type: 'hello', requestId: command.requestId, provider: 'test-provider', capabilities: ['start', 'resume', 'turn', 'cancel', 'detach', 'reattach', 'status'] });
  if (command.type === 'resume') emit({ type: 'ready', requestId: command.requestId, state: command.state });
  if (command.type === 'cancel') emit({ type: 'status', requestId: command.requestId, status: 'closed' });
});
`);
    chmodSync(provider, 0o755);

    const sent: any[] = [];
    const received: any[] = [];
    const logs: string[] = [];
    let child: ReturnType<typeof spawnTsScript> | undefined;
    let replacementRuntime: any;
    __testOnly_setRemoteRunnerExplicitCloseWake(async target => {
      const bootstrap = controller.bindWorker(1);
      target.workerGeneration = target.session.workerGeneration = 1;
      const operationId = controller.operation()!.operationId;
      const init = {
        type: 'init', sessionId: target.session.sessionId, chatId: target.chatId,
        rootMessageId: target.session.rootMessageId, workingDir: dataDir,
        cliId: 'remote-runner', cliPathOverride: provider, backendType: 'remote-runner',
        backendConfig: { expectedProvider: 'test-provider', operationTimeoutMs: 1000 },
        remoteBackendState: target.session.remoteBackendState, prompt: '',
        larkAppId: 'app', larkAppSecret: '', sessionContract: bootstrap,
        sessionCommand: { version: 2 as const, operationId },
      } satisfies DaemonToWorker;
      target.initConfig = init;
      child = spawnTsScript(resolve('src/worker.ts'), [], {
        cwd: resolve('.'),
        env: { ...process.env, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(dataDir, 'bots.json'),
          BOTMUX_SESSION_ID: target.session.sessionId, LARK_APP_ID: 'app', LARK_APP_SECRET: '' },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      child.stdout?.on('data', chunk => logs.push(String(chunk)));
      child.stderr?.on('data', chunk => logs.push(String(chunk)));
      child.on('message', message => { received.push(message); if (message.type !== 'screen_update') logs.push(JSON.stringify(message)); });
      target.worker = child;
      const rawSend = child.send.bind(child);
      child.send = ((message: any, ...args: any[]) => { sent.push(structuredClone(message)); return rawSend(message, ...args); }) as any;
      __testOnly_setupWorkerHandlers(target, child, undefined, 1);
      child.send(init);
      await vi.waitFor(() => {
        // Runtime binding can precede ready. Match the real wake's online
        // check for this worker before returning control to closeSession.
        const state = controller.store.read(controller.ref);
        expect(state, logs.join('\n')).toMatchObject({ worker: bootstrap.worker, workerOnline: true });
        const active = state?.activeRuntime;
        expect(active, logs.join('\n')).toBeDefined();
        expect(active).not.toEqual(oldRuntime);
        replacementRuntime = active;
      }, { timeout: 15_000 });
      return true;
    });

    try {
      const result = await closeSession(ds.session.sessionId);
      expect(result, logs.join('\n')).toMatchObject({ ok: true, outcome: 'closed' });
      const commit = sent.find(message => message.type === 'close_commit');
      expect(commit?.sessionCommand?.runtime).toEqual(replacementRuntime);
      expect(admitSessionCommand('close_commit', commit?.sessionCommand, replacementRuntime).allowed).toBe(true);
      expect(received.some(message => message.type === 'session_close_ready')).toBe(true);
      expect(logs.some(line => line.includes('stale_runtime_target'))).toBe(false);
      const commands = readFileSync(commandsPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line).type);
      expect(commands).toEqual(['hello', 'resume', 'cancel']);
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }, 45_000);

  it('uses prepare/commit before publishing a live remote session closed', async () => {
    const { ds, worker } = createFixture(true);

    await expect(closeSession(ds.session.sessionId)).resolves.toMatchObject({
      ok: true,
      outcome: 'closed',
    });
    const sent = worker!.send.mock.calls.map(([message]) => message);
    const prepare = sent.find(message => message.type === 'close');
    expect(prepare?.requestId).toEqual(expect.any(String));
    expect(sent).toContainEqual({ type: 'close_commit', requestId: prepare.requestId });
    expect(sessionStore.getSession(ds.session.sessionId)?.status).toBe('closed');
    expect(sessionStore.getSession(ds.session.sessionId)?.remoteBackendState).toMatchObject({
      remoteSessionId: 'remote-1',
      agentThreadId: 'thread-1',
    });
  });

  it('delivers a single stop proof to a joining close only after the owned remote prepare and worker exit', async () => {
    vi.useFakeTimers();
    try {
      const { ds, worker } = canonicalFixture();
      const stopped = vi.fn();
      const first = closeSession(ds.session.sessionId);
      const second = closeSession(ds.session.sessionId, { onExecutionStopped: stopped });
      expect(stopped).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      for (const result of await Promise.all([first, second])) expect(result).toMatchObject({ ok: true, outcome: 'closed' });
      expect(worker!.send.mock.calls.filter(([m]) => m.type === 'close')).toHaveLength(1);
      expect(stopped).toHaveBeenCalledTimes(1);
      // A later replay sees a closed row, not this attempt's receipt.
      await closeSession(ds.session.sessionId, { onExecutionStopped: stopped });
      expect(stopped).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it.each(['unchanged', 'generation', 'replacement', 'provider'] as const)(
    'retries a prepared close only on its original worker (%s)', async change => {
      const { ds, worker } = canonicalFixture();
      const stopped = vi.fn();
      const fail = vi.spyOn(sessionStore, 'closeSession').mockImplementationOnce(() => {
        throw new Error('session unavailable after acknowledged prepare');
      });
      try {
        await expect(closeSession(ds.session.sessionId)).resolves.toMatchObject({ ok: false });
      } finally { fail.mockRestore(); }
      expect(ds.remoteCloseState?.phase).toBe('prepared');
      if (change === 'generation') ds.workerGeneration = (ds.workerGeneration ?? 0) + 1;
      if (change === 'replacement') ds.worker = createFakeWorker() as never;
      if (change === 'provider') {
        worker!.emit('message', {type:'remote_backend_state',
          state:{...ds.session.remoteBackendState!, generation:2, remoteSessionId:'remote-2'}});
        expect(sessionStore.getOwnedSession(ds.session.sessionId)?.remoteBackendState?.generation).toBe(2);
      }
      const outcome = await closeSession(ds.session.sessionId, { onExecutionStopped: stopped });
      expect(worker!.send.mock.calls.filter(([m]) => m.type === 'close')).toHaveLength(1);
      if (change === 'unchanged') {
        expect(outcome).toMatchObject({ ok: true, outcome: 'closed' });
        expect(stopped).toHaveBeenCalledOnce();
      } else {
        expect(outcome).toMatchObject({ ok: false });
        expect(stopped).not.toHaveBeenCalled();
        expect(sessionStore.getOwnedSession(ds.session.sessionId)?.status).toBe('active');
      }
    },
  );

  it.each(['lost-fence', 'new-provider'] as const)('rejects %s between close ACK and commit', async change => {
    const { ds, worker } = canonicalFixture();
    const stopped = vi.fn();
    worker!.send.mockImplementation((m:{type:string;requestId?:string}) => {
      if (m.type !== 'close') return;
      queueMicrotask(() => {
        worker!.emit('message', {type:'close_result', requestId:m.requestId, ok:true});
        queueMicrotask(() => {
          if (change === 'lost-fence') ds.remoteCloseState = undefined;
          else worker!.emit('message', {type:'remote_backend_state',
            state:{...ds.session.remoteBackendState!, generation:2, remoteSessionId:'remote-2'}});
        });
      });
    });
    await expect(closeSession(ds.session.sessionId,{onExecutionStopped:stopped})).resolves.toMatchObject({ok:false});
    expect(stopped).not.toHaveBeenCalled();
    expect(sessionStore.getOwnedSession(ds.session.sessionId)?.status).toBe('active');
  });

  it('does not attest a remote close when the provider rejected it', async () => {
    const { ds, worker } = createFixture(true);
    const stopped = vi.fn();
    worker!.send.mockImplementation((message: {type:string;requestId?:string}) => {
      if (message.type === 'close') queueMicrotask(() => worker!.emit('message', {
        type: 'close_result', requestId: message.requestId, ok: false, effect: 'not_dispatched', error: 'offline',
      }));
    });
    await expect(closeSession(ds.session.sessionId, { onExecutionStopped: stopped })).resolves.toMatchObject({ ok: false });
    expect(stopped).not.toHaveBeenCalled();
  });

  it('allows a live pre-ready worker to close before backend state is persisted', async () => {
    const { ds } = createFixture(true);
    ds.workerReady = false;
    ds.session.remoteBackendState = undefined;
    sessionStore.updateSession(ds.session);

    const closing = closeSession(ds.session.sessionId);
    queueMicrotask(() => { ds.workerReady = true; });
    await expect(closing).resolves.toMatchObject({
      ok: true,
      outcome: 'closed',
    });
    expect(sessionStore.getSession(ds.session.sessionId)?.status).toBe('closed');
  });

  it('fails closed for a worker-less active row with opaque provider state', async () => {
    const { ds } = createFixture(false);
    __testOnly_setRemoteRunnerExplicitCloseWake(async () => false);

    await expect(closeSession(ds.session.sessionId)).resolves.toEqual({
      ok: false,
      alreadyClosed: false,
      error: 'remote_runner_worker_missing',
      retryable: true,
      effect: 'not_dispatched',
    });
    expect(sessionStore.getSession(ds.session.sessionId)?.status).toBe('active');
  });

  it('retires a worker-less legacy tmates row locally as a remote residual without waking', async () => {
    const { ds } = createFixture(false);
    ds.session.remoteBackendState = {
      version: 1,
      provider: 'tmates',
      generation: 3,
      // remoteSessionId is the local runner UUID; agentThreadId is the real run id.
      remoteSessionId: '7b5c0ee4-runner-uuid',
      agentThreadId: '123456',
    };
    sessionStore.updateSession(ds.session);
    const wake = vi.fn(async () => false);
    __testOnly_setRemoteRunnerExplicitCloseWake(wake);

    const result = await closeSession(ds.session.sessionId);
    expect(result).toMatchObject({
      ok: true,
      outcome: 'closed_with_residual',
      residual: { reason: 'legacy_tmates_integration_removed', taskId: '123456' },
    });
    const row = sessionStore.getSession(ds.session.sessionId);
    expect(row?.status).toBe('closed');
    // Durable outbox marker is atomic with the close.
    expect(row?.legacyTMatesRetirementNotice).toMatchObject({
      noticePending: true,
      remoteTaskIds: ['123456'],
    });
    expect(wake).not.toHaveBeenCalled();
    expect(row?.legacyTMatesResidual).toMatchObject({ remoteTaskIds: ['123456'] });

    // Notification acknowledgement clears only the outbox. An idempotent close
    // still replays the permanent remote residual, never a false all-clear.
    sessionStore.clearLegacyTMatesRetirementNotice(ds.session.sessionId, { remoteTaskIds: ['123456'] });
    const replay = await closeSession(ds.session.sessionId);
    expect(replay).toMatchObject({
      ok: true,
      outcome: 'closed_with_residual',
      residual: { reason: 'legacy_tmates_integration_removed', taskId: '123456' },
    });
    expect(sessionStore.getSession(ds.session.sessionId)?.legacyTMatesRetirementNotice).toBeUndefined();
    expect(sessionStore.getSession(ds.session.sessionId)?.legacyTMatesResidual).toMatchObject({ remoteTaskIds: ['123456'] });
  });

  it('merges runtime and durable run ids and refuses a stale ack after ids grow', async () => {
    const { ds } = createFixture(false);
    const durable = sessionStore.getSession(ds.session.sessionId)!;
    const runtimeAlias = structuredClone(durable);
    ds.session = runtimeAlias;
    runtimeAlias.remoteBackendState = {
      version: 1,
      provider: 'tmates',
      generation: 2,
      remoteSessionId: 'runner-old',
      agentThreadId: '123456',
    };
    durable.remoteBackendState = {
      version: 1,
      provider: 'tmates',
      generation: 3,
      remoteSessionId: 'runner-new',
      agentThreadId: '4242',
      providerState: { receipts: [{ turnId: 'om_old', runId: '123456' }] },
    };
    sessionStore.updateSession(durable);

    const result = await closeSession(ds.session.sessionId);
    expect(result).toMatchObject({
      ok: true,
      outcome: 'closed_with_residual',
      residual: { reason: 'legacy_tmates_integration_removed', taskId: '123456, 4242' },
    });
    const committed = sessionStore.getSession(ds.session.sessionId);
    expect(committed?.legacyTMatesResidual?.remoteTaskIds).toEqual(['123456', '4242']);

    // A notification built before 4242 was merged must not clear the newer notice.
    expect(sessionStore.clearLegacyTMatesRetirementNotice(ds.session.sessionId, {
      remoteTaskIds: ['123456'],
    })).toBe(false);
    expect(sessionStore.getSession(ds.session.sessionId)?.legacyTMatesRetirementNotice?.noticePending).toBe(true);
    expect(sessionStore.clearLegacyTMatesRetirementNotice(ds.session.sessionId, {
      remoteTaskIds: ['123456', '4242'],
    })).toBe(true);
    expect(sessionStore.getSession(ds.session.sessionId)?.legacyTMatesRetirementNotice).toBeUndefined();
    expect(sessionStore.getSession(ds.session.sessionId)?.legacyTMatesResidual?.remoteTaskIds).toEqual(['123456', '4242']);
  });

  it('uses the committed merged residual for overlapping close results', async () => {
    const { ds } = createFixture(false);
    ds.session.remoteBackendState = {
      version: 1,
      provider: 'tmates',
      generation: 1,
      remoteSessionId: 'runner-old',
      agentThreadId: '123456',
    };
    sessionStore.updateSession(ds.session);

    const first = closeSession(ds.session.sessionId);
    const durable = sessionStore.getSession(ds.session.sessionId)!;
    durable.remoteBackendState = {
      version: 1,
      provider: 'tmates',
      generation: 2,
      remoteSessionId: 'runner-new',
      agentThreadId: '4242',
      providerState: { receipts: [{ turnId: 'om_old', runId: '123456' }] },
    };
    sessionStore.updateSession(durable);
    const second = closeSession(ds.session.sessionId);
    const [firstResult, secondResult] = await Promise.all([first, second]);

    for (const result of [firstResult, secondResult]) {
      expect(result).toMatchObject({
        ok: true,
        outcome: 'closed_with_residual',
        residual: { reason: 'legacy_tmates_integration_removed', taskId: '123456, 4242' },
      });
    }
    expect(sessionStore.getSession(ds.session.sessionId)?.legacyTMatesResidual?.remoteTaskIds)
      .toEqual(['123456', '4242']);
  });

  it('retires a legacy tmates row identified by its frozen wrapper when provider state is gone', async () => {
    const { ds } = createFixture(false);
    ds.session.remoteBackendState = undefined;
    ds.session.wrapperCli = 'botmux tmates-runner';
    ds.session.cliLaunchSnapshot = { wrapperCli: 'botmux tmates-runner' } as never;
    sessionStore.updateSession(ds.session);
    __testOnly_setRemoteRunnerExplicitCloseWake(async () => false);

    const result = await closeSession(ds.session.sessionId);
    expect(result).toMatchObject({
      ok: true,
      outcome: 'closed_with_residual',
      residual: { reason: 'legacy_tmates_integration_removed' },
    });
    expect((result as { residual?: { taskId?: string } }).residual?.taskId).toBeUndefined();
    expect(sessionStore.getSession(ds.session.sessionId)?.status).toBe('closed');
    expect(sessionStore.getSession(ds.session.sessionId)?.legacyTMatesRetirementNotice?.noticePending).toBe(true);
  });

  it('retires a legacy tmates row through the worker-less restore path (no registered ds)', async () => {
    const { ds } = createFixture(false);
    ds.session.remoteBackendState = {
      version: 1,
      provider: 'tmates',
      generation: 1,
      remoteSessionId: 'runner-uuid',
      agentThreadId: '987654',
    };
    sessionStore.updateSession(ds.session);
    // Simulate startup restore: the row is persisted but no runtime owner is
    // registered yet, so closeSessionBody loads `stored` and must still retire.
    setActiveSessionsRegistry(new Map());

    const result = await closeSession(ds.session.sessionId);
    expect(result).toMatchObject({
      ok: true,
      outcome: 'closed_with_residual',
      residual: { reason: 'legacy_tmates_integration_removed', taskId: '987654' },
    });
    expect(sessionStore.getSession(ds.session.sessionId)?.status).toBe('closed');
  });

  it('does not retire a generic provider when the frozen snapshot explicitly nulls the wrapper', async () => {
    // Kimi R2 P2-1: snapshot.wrapperCli=null is authoritative; the stale row
    // wrapperCli must not resurrect the legacy classification.
    const { ds } = createFixture(false);
    ds.session.remoteBackendState = {
      version: 1, provider: 'test-provider', generation: 1, remoteSessionId: 'remote-1',
    };
    ds.session.wrapperCli = 'botmux tmates-runner';
    ds.session.cliLaunchSnapshot = { wrapperCli: null } as never;
    sessionStore.updateSession(ds.session);
    __testOnly_setRemoteRunnerExplicitCloseWake(async () => false);

    await expect(closeSession(ds.session.sessionId)).resolves.toMatchObject({
      ok: false,
      error: 'remote_runner_worker_missing',
    });
    const row = sessionStore.getSession(ds.session.sessionId);
    expect(row?.status).toBe('active');
    expect(row?.legacyTMatesRetirementNotice).toBeUndefined();
  });

  it.each(['tmates', 'test-provider'])('does not use the legacy fast path when runtime=%s and durable provider differs', async runtimeProvider => {
    const { ds } = createFixture(false);
    const durableProvider = runtimeProvider === 'tmates' ? 'test-provider' : 'tmates';
    const durable = sessionStore.getSession(ds.session.sessionId)!;
    durable.remoteBackendState = {
      version: 1,
      provider: durableProvider,
      generation: 1,
      remoteSessionId: 'runner-durable',
      ...(durableProvider === 'tmates' ? { agentThreadId: '123456' } : {}),
    };
    sessionStore.updateSession(durable);
    const runtimeAlias = structuredClone(durable);
    runtimeAlias.remoteBackendState = {
      version: 1,
      provider: runtimeProvider,
      generation: 2,
      remoteSessionId: 'runner-runtime',
      ...(runtimeProvider === 'tmates' ? { agentThreadId: '4242' } : {}),
    };
    runtimeAlias.cliLaunchSnapshot = { wrapperCli: null } as never;
    ds.session = runtimeAlias;
    const wake = vi.fn(async () => false);
    __testOnly_setRemoteRunnerExplicitCloseWake(wake);

    await expect(closeSession(ds.session.sessionId)).resolves.toMatchObject({
      ok: false,
      error: 'remote_runner_worker_missing',
    });
    expect(wake).toHaveBeenCalledOnce();
    const row = sessionStore.getSession(ds.session.sessionId);
    expect(row?.status).toBe('active');
    expect(row?.legacyTMatesResidual).toBeUndefined();
    expect(row?.legacyTMatesRetirementNotice).toBeUndefined();
  });

  it('does not retire a migrated remote-runner session whose wrapper is not legacy tmates', async () => {
    const { ds } = createFixture(false);
    ds.session.wrapperCli = 'botmux';
    ds.session.cliLaunchSnapshot = { wrapperCli: 'botmux' } as never;
    sessionStore.updateSession(ds.session);
    __testOnly_setRemoteRunnerExplicitCloseWake(async () => false);

    await expect(closeSession(ds.session.sessionId)).resolves.toMatchObject({
      ok: false,
      error: 'remote_runner_worker_missing',
    });
    expect(sessionStore.getSession(ds.session.sessionId)?.status).toBe('active');
  });

  it('wakes a control-only worker before closing a dormant remote session', async () => {
    const { ds } = createFixture(false);
    const wake = vi.fn(async (target: DaemonSession) => {
      const worker = createFakeWorker();
      target.worker = worker as never;
      target.workerReady = true;
      __testOnly_setupWorkerHandlers(target, worker as never);
      return true;
    });
    __testOnly_setRemoteRunnerExplicitCloseWake(wake);

    await expect(closeSession(ds.session.sessionId)).resolves.toMatchObject({
      ok: true,
      outcome: 'closed',
    });
    expect(wake).toHaveBeenCalledTimes(1);
    expect(wake).toHaveBeenCalledWith(ds, expect.stringMatching(/^remote-runner-wake:/));
    expect(sessionStore.getSession(ds.session.sessionId)?.status).toBe('closed');
  });

  it('retires an exited provider so the next close can reconcile through a fresh control worker', async () => {
    const { ds, worker } = createFixture(true);

    worker!.emit('message', {
      type: 'claude_exit',
      code: 1,
      signal: null,
    });
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    expect(ds.worker).toBeNull();
    expect(worker!.kill).toHaveBeenCalledWith('SIGTERM');

    const wake = vi.fn(async (target: DaemonSession) => {
      const replacement = createFakeWorker();
      target.worker = replacement as never;
      target.workerReady = true;
      __testOnly_setupWorkerHandlers(target, replacement as never);
      return true;
    });
    __testOnly_setRemoteRunnerExplicitCloseWake(wake);

    await expect(closeSession(ds.session.sessionId)).resolves.toMatchObject({
      ok: true,
      outcome: 'closed',
    });
    expect(wake).toHaveBeenCalledOnce();
    expect(sessionStore.getSession(ds.session.sessionId)?.status).toBe('closed');
  });

  it('clears an uncertain close fence when the provider exit arrives after the close result', async () => {
    const { ds, worker } = createFixture(true);
    worker!.send.mockImplementation((message: { type: string; requestId?: string }) => {
      if (message.type === 'close' && message.requestId) {
        queueMicrotask(() => worker!.emit('message', {
          type: 'close_result',
          requestId: message.requestId,
          ok: false,
          error: 'provider exited during close',
          recovery: 'uncertain',
        }));
      }
    });

    await expect(closeSession(ds.session.sessionId)).resolves.toMatchObject({
      ok: false,
      error: 'remote_runner_close_reconciliation_required',
      retryable: false,
      recovery: 'uncertain',
    });
    expect(ds.remoteCloseState?.phase).toBe('uncertain');

    worker!.emit('message', { type: 'claude_exit', code: 1, signal: null });
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    expect(ds.worker).toBeNull();
    expect(ds.remoteCloseState).toBeUndefined();

    const wake = vi.fn(async (target: DaemonSession) => {
      const replacement = createFakeWorker();
      target.worker = replacement as never;
      target.workerReady = true;
      __testOnly_setupWorkerHandlers(target, replacement as never);
      return true;
    });
    __testOnly_setRemoteRunnerExplicitCloseWake(wake);

    await expect(closeSession(ds.session.sessionId)).resolves.toMatchObject({
      ok: true,
      outcome: 'closed',
    });
    expect(wake).toHaveBeenCalledOnce();
  });

  it('does not relatch uncertainty when the provider exits while close is preparing', async () => {
    const { ds, worker } = createFixture(true);
    worker!.send.mockImplementation((message: { type: string; requestId?: string }) => {
      if (message.type === 'close' && message.requestId) {
        expect(ds.remoteCloseState).toMatchObject({
          phase: 'preparing',
          requestId: message.requestId,
        });
        queueMicrotask(() => worker!.emit('message', {
          type: 'claude_exit',
          code: 1,
          signal: null,
        }));
      }
    });
    worker!.kill.mockImplementation(() => {
      queueMicrotask(() => worker!.emit('exit', 1, null));
      return true;
    });

    await expect(closeSession(ds.session.sessionId)).resolves.toMatchObject({
      ok: false,
      error: 'remote_runner_close_reconciliation_required',
      retryable: false,
      recovery: 'uncertain',
    });
    await new Promise(resolve => setImmediate(resolve));
    expect(ds.worker).toBeNull();
    expect(ds.remoteCloseState).toBeUndefined();

    const wake = vi.fn(async (target: DaemonSession) => {
      const replacement = createFakeWorker();
      target.worker = replacement as never;
      target.workerReady = true;
      __testOnly_setupWorkerHandlers(target, replacement as never);
      return true;
    });
    __testOnly_setRemoteRunnerExplicitCloseWake(wake);

    await expect(closeSession(ds.session.sessionId)).resolves.toMatchObject({
      ok: true,
      outcome: 'closed',
    });
    expect(wake).toHaveBeenCalledOnce();
  });

  it('keeps a provider-proven retryable close active without latching a fence', async () => {
    const { ds, worker, controller } = canonicalFixture();
    worker!.send.mockImplementation((message: { type: string; requestId?: string }) => {
      if (message.type === 'close' && message.requestId) {
        queueMicrotask(() => worker!.emit('message', {
          type: 'close_result',
          requestId: message.requestId,
          ok: false,
          error: 'remote target remains live',
          recovery: 'retryable',
          admission: 'restorable',
        }));
      } else if (message.type === 'close_abort' && message.requestId) {
        queueMicrotask(() => worker!.emit('message', {
          type: 'close_abort_result',
          requestId: message.requestId,
          ok: true,
          admissionRestored: true,
        }));
      }
    });

    await expect(closeSession(ds.session.sessionId)).resolves.toEqual({
      ok: false,
      alreadyClosed: false,
      error: 'remote_runner_worker_close_failed',
      retryable: true,
      effect: 'rejected',
      recovery: 'retryable',
    });
    expect(controller.store.read(controller.ref)?.lifecycle).toBe('active');
    expect(controller.allowsInput()).toBe(true);
    expect(ds.remoteCloseState).toBeUndefined();
    expect(sessionStore.getSession(ds.session.sessionId)?.status).toBe('active');
  });

  it('restores canonical admission after a proven pre-dispatch failure', async () => {
    const { ds, controller } = canonicalFixture(false, false);
    __testOnly_setRemoteRunnerExplicitCloseWake(async () => false);
    await expect(closeSession(ds.session.sessionId)).resolves.toMatchObject({
      ok: false, effect: 'not_dispatched', retryable: true,
    });
    expect(controller.store.read(controller.ref)).toMatchObject({ lifecycle: 'active' });
    expect(controller.allowsInput()).toBe(true);
    expect(ds.remoteCloseState).toBeUndefined();
  });

  it('reconciles a historical uncertain close only after a current worker ACK', async () => {
    const { ds, controller } = canonicalFixture();
    const { operation } = controller.beginControl('close');
    controller.controlStarted(operation.operationId);
    controller.controlResult(operation.operationId, 'uncertain', undefined, 'remote_runner_worker_missing');
    await expect(closeSession(ds.session.sessionId)).resolves.toMatchObject({ ok: true });
    expect(controller.store.read(controller.ref)?.lifecycle).toBe('closed');
    expect(controller.operation(operation.operationId)?.phase).toBe('confirmed');
  });

  it('waits for the real handshake while closing and never opens input', async () => {
    vi.useFakeTimers();
    try {
      const { ds, worker, controller, bootstrap } = canonicalFixture(false);
      const closing = closeSession(ds.session.sessionId);
      await vi.advanceTimersByTimeAsync(100);
      expect(worker!.send.mock.calls.some(([message]) => message.type === 'close')).toBe(false);
      controller.store.apply(controller.ref, { type: 'worker_online', worker: bootstrap.worker });
      expect(ds.workerReady).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      await expect(closing).resolves.toMatchObject({ ok: true });
    } finally { vi.useRealTimers(); }
  });

  it.each(['worker', 'generation', 'session', 'operation'] as const)(
    'rejects changed %s ownership while waiting for handshake', async change => {
      vi.useFakeTimers();
      try {
        const { ds, worker, controller, bootstrap } = canonicalFixture(false);
        const closing = closeSession(ds.session.sessionId);
        await vi.advanceTimersByTimeAsync(100);
        if (change === 'worker') ds.worker = createFakeWorker() as never;
        if (change === 'generation') ds.workerGeneration = (ds.workerGeneration ?? 0) + 1;
        if (change === 'session') ds.session = { ...ds.session, sessionId: 'replacement' };
        if (change === 'operation') {
          controller.controlResult(controller.operation()!.operationId, 'failed_before_effect');
          controller.beginControl('suspend');
        }
        controller.store.apply(controller.ref, { type: 'worker_online', worker: bootstrap.worker });
        await vi.advanceTimersByTimeAsync(100);
        await expect(closing).resolves.toMatchObject({ ok: false });
        expect(worker!.send.mock.calls.some(([message]) => message.type === 'close')).toBe(false);
      } finally { vi.useRealTimers(); }
    },
  );

  it('keeps a missing close ACK uncertain and preserves that evidence on retry', async () => {
    vi.useFakeTimers();
    try {
      const { ds, worker, controller } = canonicalFixture();
      worker!.send.mockImplementation(() => true);
      const closing = closeSession(ds.session.sessionId);
      await vi.advanceTimersByTimeAsync(35_100);
      await expect(closing).resolves.toMatchObject({ ok: false, effect: 'unknown', recovery: 'uncertain' });
      expect(controller.store.read(controller.ref)?.lifecycle).toBe('closing');
      expect(controller.operation()?.phase).toBe('uncertain');
      expect(controller.allowsInput()).toBe(false);
      // A retry with no worker is not proof the previous cancel never ran.
      ds.worker = null;
      ds.remoteCloseState = undefined;
      __testOnly_setRemoteRunnerExplicitCloseWake(async () => false);
      await closeSession(ds.session.sessionId);
      expect(controller.operation()?.phase).toBe('uncertain');
      expect(controller.allowsInput()).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('keeps a close left applying by a daemon crash fenced when the retry fails before dispatch', async () => {
    // The earlier daemon persisted the close as applying and died before any
    // result: its cancel may already have reached the provider.
    const first = canonicalFixture();
    const { operation } = first.controller.beginControl('close');
    first.controller.controlStarted(operation.operationId);
    // Restart: a fresh DaemonSession over the same durable contract, no worker.
    const ds = { ...first.ds, worker: null, remoteCloseState: undefined,
      initConfig: { backendType: 'remote-runner' } } as unknown as DaemonSession;
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    const controller = controllerForSession(ds, true)!;
    __testOnly_setRemoteRunnerExplicitCloseWake(async () => false);
    await expect(closeSession(ds.session.sessionId)).resolves.toMatchObject({ ok: false, effect: 'not_dispatched' });
    expect(controller.store.read(controller.ref)?.lifecycle).toBe('closing');
    expect(controller.operation(operation.operationId)?.phase).toBe('uncertain');
    expect(controller.allowsInput()).toBe(false);
  });

  it.each([
    { kind: 'cancel', phase: 'uncertain' },
    { kind: 'cancel', phase: 'applying' },
    { kind: 'suspend', phase: 'uncertain' },
    { kind: 'restart', phase: 'uncertain' },
    { kind: 'restart', phase: 'applying' },
  ] as const)(
    'keeps input fenced when a close supersedes an unsettled $kind ($phase) and then fails before dispatch',
    async ({ kind, phase }) => {
      const { ds, controller } = canonicalFixture();
      // An unsettled non-close operation owns the session; input is fenced.
      const prior = controller.beginControl(kind).operation;
      controller.controlStarted(prior.operationId);
      if (phase === 'uncertain') {
        controller.controlResult(prior.operationId, 'uncertain', undefined, 'lost ack');
      }
      expect(controller.allowsInput()).toBe(false);
      // No live worker: the superseding close must wake a control worker, and
      // the wake fails before any cancel is dispatched.
      ds.worker = null;
      ds.remoteCloseState = undefined;
      __testOnly_setRemoteRunnerExplicitCloseWake(async () => false);
      await expect(closeSession(ds.session.sessionId)).resolves.toMatchObject({ ok: false, effect: 'not_dispatched' });
      // The close cannot prove the superseded operation had no effect, so it
      // must stay uncertain and keep the session fenced rather than reverting
      // lifecycle to active / reopening input.
      const state = controller.store.read(controller.ref);
      expect(state?.lifecycle).toBe('closing');
      expect(state?.activeOperationId).toBeTruthy();
      expect(controller.operation()?.phase).toBe('uncertain');
      expect(controller.operation(prior.operationId)?.phase).toBe('uncertain');
      expect(controller.allowsInput()).toBe(false);
    },
  );

  it('uses an empty, non-deferred resume fork for the control-only wake', async () => {
    const { ds } = createFixture(false);
    const fork = vi.fn((
      target: DaemonSession,
      prompt: unknown,
      resume: unknown,
      opts: { deferDuringDeviceIsolation?: boolean; onAdmission?: (value: 'accepted') => void },
    ) => {
      const worker = createFakeWorker();
      target.worker = worker as never;
      target.workerReady = true;
      opts.onAdmission?.('accepted');
      return true;
    });

    await expect(
      __testOnly_wakeRemoteRunnerWorkerForExplicitClose(ds, fork as never),
    ).resolves.toBe(true);
    expect(fork).toHaveBeenCalledTimes(1);
    expect(fork.mock.calls[0]?.[1]).toBe('');
    expect(fork.mock.calls[0]?.[2]).toBe(true);
    expect(fork.mock.calls[0]?.[3]).toMatchObject({
      deferDuringDeviceIsolation: false,
      onAdmission: expect.any(Function),
    });
  });

  it('refuses a control-only wake while durable queued work is unsettled', async () => {
    const { ds } = createFixture(false);
    ds.session.queued = true;
    sessionStore.updateSession(ds.session);
    const fork = vi.fn(() => true);

    await expect(
      __testOnly_wakeRemoteRunnerWorkerForExplicitClose(ds, fork as never),
    ).resolves.toBe(false);
    expect(fork).not.toHaveBeenCalled();
    expect(ds.remoteCloseState).toBeUndefined();
  });

  it('clears the wake admission fence when control-worker materialization throws', async () => {
    const { ds } = createFixture(false);
    __testOnly_setRemoteRunnerExplicitCloseWake(async () => {
      throw new Error('wake exploded');
    });

    await expect(closeSession(ds.session.sessionId)).resolves.toEqual({
      ok: false,
      alreadyClosed: false,
      error: 'remote_runner_worker_missing',
      retryable: true,
      effect: 'not_dispatched',
    });
    expect(ds.remoteCloseState).toBeUndefined();
    expect(sessionStore.getSession(ds.session.sessionId)?.status).toBe('active');
  });
});

function liveCancellation() {
  const w = new InternalTaskWorkerInbox(dataDir, 'app', { capacity: 1 });
  const e = {
    version: 1,
    eventId: 'offer-a',
    kind: 'OFFER',
    taskId: 'a',
    parentTaskId: 'p-a',
    attempt: 1,
    planRevision: 1,
    seq: 1,
    sourceAppId: 'main',
    targetAppId: 'app',
    executionChatId: 'oc_remote',
    executionRootId: 'om_remote',
    payload: {},
  } as const;
  w.acceptControl(e, internalTaskFingerprint(e));
  const a = w.claimOffers()[0];
  w.completeStart(a);
  w.bindSlotExecution(a.sessionId, a.envelope.eventId, 1);
  const cancel = { ...e, eventId: 'cancel-a', kind: 'CANCEL' } as const;
  w.acceptControl(cancel, internalTaskFingerprint(cancel));
  sessionStore.init('app');
  const id = a.sessionId,
    session = sessionStore.createInternalTaskSession({
      sessionId: id,
      larkAppId: 'app',
      chatId: 'oc_remote',
      rootMessageId: 'om_remote',
      title: 'a',
      workingDir: dataDir,
      binding: {
        sourceAppId: 'main',
        parentTaskId: 'p-a',
        taskId: 'a',
        planRevision: 1,
        attempt: 1,
        eventId: 'offer-a',
      },
    });
  session.backendType = 'remote-runner';
  session.workerGeneration = 1;
  session.internalTask.phase = 'submitted';
  session.remoteBackendState = {
    version: 1,
    provider: 'test-provider',
    generation: 1,
    remoteSessionId: 'remote-1',
    agentThreadId: 'thread-1',
  };
  sessionStore.updateSession(session);
  const worker = createFakeWorker();
  const ds = {
    larkAppId: 'app',
    chatId: 'oc_remote',
    chatType: 'group',
    scope: 'thread',
    worker,
    workerReady: true,
    session,
    workerGeneration: 1,
    currentTurnId: 'offer-a',
    initConfig: { backendType: 'remote-runner' },
  } as unknown as DaemonSession;
  __testOnly_setupWorkerHandlers(ds, worker as never, undefined, 1);
  setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
  const controller = controllerForSession(ds, true)!;
  const bootstrap = controller.bindWorker(1);
  controller.store.apply(controller.ref, { type: 'worker_online', worker: bootstrap.worker });
  const proof = vi.fn();
  const run = (inbox = w, timeout = 35000) =>
    reconcileInternalWorkerCancellation(
      inbox,
      id,
      (cb) =>
        closeSession(id, {
          awaitWorkerExit: true,
          onExecutionStopped: () => {
            proof();
            cb();
          },
        }),
      Date.now(),
      timeout,
    );
  const db = () =>
    openDatabaseSyncOrThrow(
      join(dataDir, 'internal-task-transport-v1', createHash('sha256').update('app').digest('hex') + '.sqlite'),
    );
  const delayExit = (ms: number) => {
    const send = worker.send.getMockImplementation()!;
    worker.send.mockImplementation((m: any) =>
      m.type === 'close_commit' ? setTimeout(() => send(m), ms) : send(m),
    );
  };
  return { w, id, worker, ds, run, db, proof, delayExit };
}
describe('internal cancellation and remote teardown', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  it('settles the exact turn after a confirmed live close', async () => {
    const { w, run, proof } = liveCancellation();
    const pending = run();
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toBe('stopped');
    expect(proof).toHaveBeenCalledOnce();
    expect(w.occupiedSlots()).toBe(0);
  });
  it('continues an earlier close after the session left the registry', async () => {
    const { id, w, run, proof, delayExit } = liveCancellation();
    delayExit(200);
    const manual = closeSession(id);
    await vi.advanceTimersByTimeAsync(50);
    expect(findActiveBySessionId(id)).toBeUndefined();
    const pending = run();
    await vi.advanceTimersByTimeAsync(300);
    const outcome = await pending;
    expect((await manual).ok).toBe(true);
    expect(w.occupiedSlots()).toBe(0);
    expect(proof).toHaveBeenCalledOnce();
    expect(outcome).toBe('stopped');
  });
  it('waits for proof even if the first close returned early for UI acknowledgement', async () => {
    const { id, w, run, proof, delayExit } = liveCancellation();
    delayExit(200);
    const manual = closeSession(id, { awaitWorkerExit: false });
    const pending = run();
    await vi.advanceTimersByTimeAsync(300);
    const outcome = await pending;
    expect((await manual).ok).toBe(true);
    expect(w.occupiedSlots()).toBe(0);
    expect(proof).toHaveBeenCalledOnce();
    expect(outcome).toBe('stopped');
  });
  it('replays the native receipt after a pending-stop write fails across restart', async () => {
    const { id, w, run, proof, db } = liveCancellation();
    const conn = db();
    conn.exec(
      "CREATE TRIGGER fail BEFORE INSERT ON worker_slot_stop_pending BEGIN SELECT RAISE(ABORT,'blocked'); END",
    );
    conn.close();
    const pending = run();
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toBe('reconcile');
    expect(proof).toHaveBeenCalledOnce();
    const fix = db();
    fix.exec('DROP TRIGGER fail');
    fix.close();
    const restored = new InternalTaskWorkerInbox(dataDir, 'app', { capacity: 1 });
    restored.recoverSlotStops();
    for (let i = 0; i < 3; i++) {
      const retry = restored.cancellationReconciliation(id)!.nextAt;
      vi.setSystemTime(retry);
      const p = run(restored);
      await vi.advanceTimersByTimeAsync(100);
      const result = await p;

      if (result === 'stopped') break;
    }
    expect(w.occupiedSlots()).toBe(0);
  });
  it('timeout, late proof then reentry', async () => {
    const { id, w, run, proof, delayExit } = liveCancellation();
    delayExit(200);
    const pending = run(w, 100);
    await vi.advanceTimersByTimeAsync(101);
    expect(await pending).toBe('reconcile');
    expect(proof).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(proof).toHaveBeenCalledOnce();
    vi.setSystemTime(w.cancellationReconciliation(id)!.nextAt);
    const p = run();
    await vi.advanceTimersByTimeAsync(100);
    const result = await p;
    expect(result).toBe('stopped');
  });
  it.each([
    [2, 'offer-a', false],
    [1, 'new-turn', false],
    [2, 'new-turn', true],
  ] as const)('never credits the old receipt to generation %i, turn %s, timeout %s', async (generation, turn, timedOut) => {
    const { id, w, run, delayExit } = liveCancellation();
    delayExit(200);
    const first = timedOut ? run(w, 100) : closeSession(id);
    await vi.advanceTimersByTimeAsync(timedOut ? 101 : 50);
    if (timedOut) expect(await first).toBe('reconcile');
    w.bindSlotExecution(id, turn, generation);
    const pending = run();
    await vi.advanceTimersByTimeAsync(300);
    await first;
    expect(await pending).toBe('reconcile');
    expect(w.hasNativeClose(id, 1, 'offer-a')).toBe(true);
    expect(w.hasNativeClose(id, generation, turn)).toBe(false);
    expect(w.occupiedSlots()).toBe(1);
    expect(w.pendingReports().some(r => r.kind === 'STOPPED')).toBe(false);
  });

  it('waits for exit of the control worker created by a dormant remote close', async () => {
    const { ds } = createFixture(false);
    const proof = vi.fn();
    __testOnly_setRemoteRunnerExplicitCloseWake(async (target) => {
      const worker = createFakeWorker();
      target.worker = worker as never;
      target.workerReady = true;
      __testOnly_setupWorkerHandlers(target, worker as never);
      return true;
    });
    const p = closeSession(ds.session.sessionId, { awaitWorkerExit: true, onExecutionStopped: proof });
    await vi.advanceTimersByTimeAsync(100);
    expect(proof).toHaveBeenCalledOnce();
  });
});
