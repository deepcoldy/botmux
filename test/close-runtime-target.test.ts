import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { registerBot } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import * as pool from '../src/core/worker-pool.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { controllerForSession } from '../src/core/session-controller.js';
import { admitSessionCommand } from '../src/services/session-command-gateway.js';

const APP = 'close-runtime-target-test';
let dataDir: string;
let previousDataDir: string;

function fakeWorker() {
  const sent: any[] = [];
  const kills: string[] = [];
  const worker = Object.assign(new EventEmitter(), {
    killed: false, connected: true, exitCode: null as number | null, signalCode: null as string | null,
    stdout: new EventEmitter(), stderr: new EventEmitter(),
    send(message: unknown) { sent.push(structuredClone(message)); return true; },
    kill(signal: string) { kills.push(signal); return true; },
  });
  return { worker: worker as any, sent, kills };
}

function fixture(worker: any, generation = 1): DaemonSession {
  const session = store.createSession('oc_close_runtime', 'om_close_runtime', 'close runtime', 'group', 'thread');
  Object.assign(session, { larkAppId: APP, cliId: 'codex', backendType: 'tmux', sandbox: false, workerGeneration: generation });
  store.updateSession(session);
  const ds = {
    session, larkAppId: APP, chatId: session.chatId, chatType: 'group', scope: 'thread', worker,
    workerGeneration: generation, initConfig: { cliId: 'codex', backendType: 'tmux', sandbox: false, sessionContract: {} },
    hasHistory: true, lastScreenStatus: 'idle',
  } as unknown as DaemonSession;
  pool.setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
  return ds;
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'close-runtime-target-'));
  previousDataDir = config.session.dataDir;
  config.session.dataDir = dataDir;
  store.init(APP);
  registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'codex', backendType: 'tmux', sandbox: false });
  pool.initWorkerPool({
    larkAppId: APP, sessionReply: async () => 'om_reply', getSessionWorkingDir: () => dataDir,
    getActiveCount: () => 1, closeSession: () => {},
  });
  vi.useFakeTimers();
});

afterEach(() => {
  pool.setActiveSessionsRegistry(undefined);
  config.session.dataDir = previousDataDir;
  store.init('close-runtime-cleanup');
  vi.useRealTimers();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('close runtime selection after asynchronous lifecycle changes', () => {
  it('targets the restart reservation instead of the active predecessor when close overlaps restart', async () => {
    const current = fakeWorker();
    const ds = fixture(current.worker);
    const controller = controllerForSession(ds, true)!;
    const producer = controller.bindWorker(1).worker;
    controller.reserveBinding('binding-before-restart', producer);
    controller.bindRuntime('binding-before-restart', producer, { backend: 'tmux', physicalId: '111:old', proof: 'process_start' });
    const restart = controller.beginControl('restart').operation;
    controller.controlStarted(restart.operationId);
    const replacementRuntime = controller.reserveBinding('binding-during-restart', producer);

    await expect(pool.closeSession(ds.session.sessionId, { awaitWorkerExit: false })).resolves.toMatchObject({ ok: true });
    const close = current.sent.find(message => message.type === 'close');
    expect(close?.sessionCommand?.runtime).toEqual(replacementRuntime);
    expect(admitSessionCommand('close', close?.sessionCommand, replacementRuntime).allowed).toBe(true);
  });

  it('targets a replacement binding even while activeRuntime still names the predecessor', async () => {
    const previous = fakeWorker();
    const replacement = fakeWorker();
    const ds = fixture(previous.worker);
    const controller = controllerForSession(ds, true)!;
    const first = controller.bindWorker(1).worker;
    const predecessorRuntime = controller.reserveBinding('binding-predecessor', first);
    controller.bindRuntime('binding-predecessor', first, { backend: 'tmux', physicalId: '111:old', nativeSessionId: 'native-old', proof: 'process_start' });

    ds.worker = replacement.worker;
    ds.workerGeneration = ds.session.workerGeneration = 2;
    const second = controller.bindWorker(2).worker;
    const replacementRuntime = controller.reserveBinding('binding-replacement', second);
    expect(controller.currentRuntime()).toEqual(predecessorRuntime);

    await expect(pool.closeSession(ds.session.sessionId, { awaitWorkerExit: false })).resolves.toMatchObject({ ok: true });
    const close = replacement.sent.find(message => message.type === 'close');
    expect(close?.sessionCommand?.runtime).toEqual(replacementRuntime);
    expect(close?.sessionCommand?.runtime).not.toEqual(predecessorRuntime);
    expect(admitSessionCommand('close', close?.sessionCommand, replacementRuntime).allowed).toBe(true);
    expect(previous.sent.some(message => message.type === 'close')).toBe(false);
  });
});
