import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as pool from '../src/core/worker-pool.js';
import { init as initSessionStore } from '../src/services/session-store.js';
import { parseBotConfigsFromText, registerBot, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import { deliveryAttemptCurrent } from '../src/core/message-delivery.js';
import {
  noteTypeAheadPromptTurn,
  reconcileTypeAheadPromptTurns,
  liveTypeAheadTurnIds,
} from '../src/core/type-ahead-prompt-queue.js';

const originalDir = config.session.dataDir;
let dataDir: string;

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'pr5766-fork-hw-'));
  config.session.dataDir = dataDir;
  __testOnly_resetBotRegistry();
  registerBot(parseBotConfigsFromText(JSON.stringify([
    { larkAppId: 'app_fork_hw', larkAppSecret: 'f', cliId: 'codex', workingDir: '/tmp' },
  ]))[0]!);
  initSessionStore('app_fork_hw');
  pool.initWorkerPool({
    sessionReply: async () => 'om_noop',
    getSessionWorkingDir: () => '/tmp',
    getActiveCount: () => 1,
    closeSession: async () => ({ ok: true }),
  } as never);
});

afterAll(() => {
  config.session.dataDir = originalDir;
  rmSync(dataDir, { recursive: true, force: true });
  pool.__testOnly_setWorkerSpawner(undefined);
  pool.__testOnly_resetOrdinaryImDeliveries();
});

function fakeWorker() {
  const worker: any = new EventEmitter();
  worker.killed = false;
  worker.connected = true;
  worker.pid = 555111;
  worker.stdout = new EventEmitter();
  worker.stderr = new EventEmitter();
  worker.sent = [] as any[];
  worker.send = vi.fn((message: any) => { worker.sent.push(message); return true; });
  worker.kill = vi.fn(() => { worker.killed = true; return true; });
  return worker;
}

describe('fork init attempt watermark', () => {
  it('records attempt 2 at the real fork init send so a stale gen-1 snapshot keeps w2', async () => {
    const turnId = 'om_fork_init_watermark';
    const session = {
      sessionId: 'sid-fork-init-hw', rootMessageId: 'om_root', chatId: 'oc_fork_hw', title: 't',
      status: 'active', createdAt: Date.now(), updatedAt: Date.now(), chatType: 'p2p', scope: 'thread',
      cliId: 'codex', larkAppId: 'app_fork_hw', workingDir: '/tmp', suspendedColdResume: true,
    } as any;
    const ds: any = {
      session, larkAppId: 'app_fork_hw', chatId: 'oc_fork_hw', chatType: 'p2p', scope: 'thread',
      worker: null, workerGeneration: 1, spawnedAt: Date.now(), lastMessageAt: Date.now(), hasHistory: true,
      currentTurnId: turnId, lastScreenStatus: 'working', workingDir: '/tmp', lastSuspendReason: 'idle_ttl',
    };
    const worker = fakeWorker();
    pool.__testOnly_setWorkerSpawner(() => worker);

    // Real forkWorker drives forkWorkerPrepared and its init worker.send. The
    // production hunk records the attempt watermark at that send boundary.
    const forked = pool.forkWorker(
      ds,
      { type: 'message', content: 'forked prompt', turnId } as any,
      { resume: true, turnId, dispatchAttempt: 2 },
      { reattachLiveBackend: true },
    );
    expect(forked).toBe(true);
    const init = worker.sent.find((message: any) => message.type === 'init' && message.turnId === turnId);
    expect(init).toBeTruthy();
    expect(init.dispatchAttempt).toBe(2);
    expect(ds.workerGeneration).toBe(ds.session.workerGeneration);
    expect(ds.workerGeneration).toBeGreaterThan(1);
    expect(ds.lastSuspendReason).toBeUndefined();
    expect(session.suspendedColdResume).toBeUndefined();

    // The real fork init recording advanced the fence to attempt 2 in the new
    // generation: attempt 2 is current, attempt 1 is stale.
    expect(deliveryAttemptCurrent(ds, turnId, 2)).toBe(true);
    expect(deliveryAttemptCurrent(ds, turnId, 1)).toBe(false);

    // Seed the attempt-2 sidecar exactly as the worker's queued observation would.
    noteTypeAheadPromptTurn(ds, turnId, 'w2');
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('w2');

    // A late generation-1 snapshot naming attempt 1 must not reconcile the turn
    // away or clear its write receipt.
    reconcileTypeAheadPromptTurns(ds, [], { [turnId]: 1 });
    expect(ds.typeAheadWriteIdByTurnId?.get(turnId)).toBe('w2');
    expect(liveTypeAheadTurnIds(ds) ?? []).toContain(turnId);
  });
});
