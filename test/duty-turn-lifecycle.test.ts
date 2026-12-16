import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseBotConfigsFromText, registerBot, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import { initWorkerPool, __testOnly_setupWorkerHandlers } from '../src/core/worker-pool.js';
import { init as initSessionStore } from '../src/services/session-store.js';
import { config } from '../src/config.js';
import { privateGuidance, recordLateGuidanceFailure, recordLateGuidanceFinal, type GuidanceIo } from '../src/services/private-guidance.js';
import { dutyStreamingCardSuppressed } from '../src/utils/duty-turn.js';
import { loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';
import type { Session } from '../src/types.js';

const originalDir = config.session.dataDir;
let dataDir: string;

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'duty-turn-lifecycle-'));
  config.session.dataDir = dataDir;
  __testOnly_resetBotRegistry();
  registerBot(parseBotConfigsFromText(JSON.stringify([{
    larkAppId: 'app_test', larkAppSecret: 'fixture', cliId: 'codex', workingDir: '/tmp',
  }]))[0]!);
  initSessionStore('app_test');
  initWorkerPool({
    sessionReply: async () => 'om_noop', getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1,
    closeSession: async () => ({ ok: true }),
  } as never);
});

afterAll(() => {
  config.session.dataDir = originalDir;
  rmSync(dataDir, { recursive: true, force: true });
});

async function running(sessionId: string) {
  const session = {
    sessionId, rootMessageId: 'om_root', chatId: 'oc_chat', title: 'fixture', status: 'active',
    createdAt: Date.now(), updatedAt: Date.now(), pid: null, chatType: 'group', scope: 'thread',
    cliId: 'codex', larkAppId: 'app_test',
  } as Session;
  const io: GuidanceIo = {
    context: async () => ({ question: 'question' }), conversation: async () => [],
    generate: async () => ({ answer: '', draft: '', waiting: true }),
    publish: async () => { throw new Error('unexpected publish'); },
  };
  const call = (input: object) => privateGuidance(dataDir, session, input, io);
  await call({ op: 'append', revision: (await call({ op: 'open' })).revision, text: 'long task' });
  await vi.waitFor(async () => expect((await call({ op: 'open' })).turns[0]?.state).toBe('running'));
  return { session, io, call, turn: (await call({ op: 'open' })).turns[0]! };
}

function workerAndDs(session: Session, turnId: string) {
  const worker = new EventEmitter() as any;
  Object.assign(worker, {
    killed: false, connected: true, exitCode: null, signalCode: null, pid: 99999,
    send: () => true, kill: () => true, stdout: new EventEmitter(), stderr: new EventEmitter(),
  });
  const waiter = {
    started: true, expired: true, createdAt: Date.now(), start: vi.fn(), resolve: vi.fn(),
    reject: () => { recordLateGuidanceFailure(dataDir, session, turnId); },
  };
  const ds: any = {
    session, worker, workerPort: 0, workerToken: 'tok', larkAppId: 'app_test', chatId: 'oc_chat', chatType: 'group',
    spawnedAt: Date.now(), cliVersion: '1', lastMessageAt: Date.now(), hasHistory: true,
    currentTurnId: turnId, pendingWaitPromises: new Map([[turnId, waiter]]),
  };
  __testOnly_setupWorkerHandlers(ds, worker);
  return { worker, ds, waiter };
}

describe('duty turn terminal ownership', () => {
  it.each(['turn_input_rejected', 'turn_input_superseded'] as const)('settles an exact duty waiter on %s', async type => {
    const { session, call, turn } = await running(`rejected-${type}`);
    const turnId = turn.dispatchTurnId!;
    const { worker, ds } = workerAndDs(session, turnId);
    worker.emit('message', type === 'turn_input_rejected'
      ? { type, turnId, reason: 'rejected_before_start', rejectedBeforeAdmission: true }
      : { type, turnId, reason: 'bridge_head_of_line_dropped' });
    await vi.waitFor(() => expect(ds.pendingWaitPromises.has(turnId)).toBe(false));
    expect((await call({ op: 'open' })).turns[0]).toMatchObject({ state: 'failed' });
    ds.currentTurnId = 'om_public_after_rejection';
    expect(dutyStreamingCardSuppressed(ds)).toBe(false);
    worker.killed = true; worker.connected = false; worker.emit('exit', 0, null);
  });

  it.each(['nothing_to_send', 'boundary_unobserved', 'explicit_final_delivered'] as const)(
    'retries %s if its private record could not be written', async outputDisposition => {
      const { session, call, turn } = await running('retry-' + outputDisposition);
      const turnId = turn.dispatchTurnId!;
      const { worker, ds, waiter } = workerAndDs(session, turnId);
      waiter.resolve.mockImplementation((text: string) => {
        if (!recordLateGuidanceFinal(dataDir, session, turnId, text)) throw new Error('missing private record');
      });
      waiter.reject = () => {
        if (!recordLateGuidanceFailure(dataDir, session, turnId)) throw new Error('missing private record');
      };
      const handle = worker.listeners('message')[0];
      const terminal = { type: 'turn_terminal', sessionId: session.sessionId, turnId, status: 'completed', outputDisposition };
      const dir = join(dataDir, 'duty-sessions');
      renameSync(dir, dir + '-offline');
      try {
        await expect(handle(terminal)).rejects.toThrow('missing private record');
        expect(ds.pendingWaitPromises.get(turnId)).toBe(waiter);
      } finally { renameSync(dir + '-offline', dir); }
      await handle(terminal);
      expect(ds.pendingWaitPromises.has(turnId)).toBe(false);
      expect((await call({ op: 'open' })).turns[0]).toMatchObject({ state: 'failed', answer: '' });
    },
  );

  it('persists worker-exit failure before reopening ordinary no-id card repaints', async () => {
    const { session, call, turn } = await running('worker-exit');
    const turnId = turn.dispatchTurnId!;
    const { worker, ds } = workerAndDs(session, turnId);
    worker.exitCode = 1; worker.connected = false;
    worker.emit('exit', 1, null);
    await vi.waitFor(() => expect(ds.worker).toBeNull());
    expect(ds.pendingWaitPromises.has(turnId)).toBe(false);
    expect((await call({ op: 'open' })).turns[0]).toMatchObject({ state: 'failed' });
    ds.currentTurnId = 'om_public_after_crash';
    expect(dutyStreamingCardSuppressed(ds, 'om_public_after_crash')).toBe(false);
    expect(dutyStreamingCardSuppressed(ds)).toBe(false);
  });

  it('restores a parked duty answer from the persisted successor after the in-memory park is lost', async () => {
    const { session, call, turn } = await running('steer-restart');
    const ds: any = { larkAppId: 'app_test', session, pendingWaitPromises: undefined };
    const scope: any = {
      config: { session: { dataDir } }, steerFanoutBySession: new Map(),
      asyncTriggerStore: { recordSteerParked: vi.fn(), recordCompleted: vi.fn(), recordTerminalFailureStrict: vi.fn() },
      logger: { error: vi.fn() }, tag: () => 'probe',
    };
    const park = loadWorkerPoolFunction<any>('parkSteerFanoutMember', scope);
    const fanout = loadWorkerPoolFunction<any>('fanOutSteerGroupFinal', scope);
    park(ds, 'generation', { turnId: turn.dispatchTurnId!, sink: 'http_wait' }, 'om_successor');
    expect((await call({ op: 'open' })).turns[0]!.steerSuccessorTurnId).toBe('om_successor');
    scope.steerFanoutBySession = new Map(); // daemon restart loses all parked HTTP waiters
    fanout(ds, 'generation', 'merged private answer', Date.now(), { turnId: 'om_successor' });
    expect((await call({ op: 'open' })).turns[0]).toMatchObject({
      answer: 'merged private answer', answeredAt: expect.any(Number),
    });
    expect((await call({ op: 'open' })).busy).toBe(false);
  });
});
