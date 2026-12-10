/**
 * Regression: a turn retired by `turn_input_superseded` (structured pre-start
 * expiry / head-of-line drop / bridge mark expiry) leaves the worker queue
 * without emitting `type_ahead_turn_dropped` or a snapshot. Its daemon-side
 * type-ahead projection must be retired too, otherwise a turn whose
 * prompt-context sidecar was already claimed stays in the live claimed set:
 * the card keeps showing Steer and a late same-write receipt is accepted.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initWorkerPool, __testOnly_setupWorkerHandlers } from '../src/core/worker-pool.js';
import { init as initSessionStore } from '../src/services/session-store.js';
import { parseBotConfigsFromText, registerBot, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import { writePromptContext } from '../src/services/prompt-context-store.js';
import {
  markTypeAheadPromptClaimed,
  noteTypeAheadDelivery,
  noteTypeAheadPromptTurn,
  liveTypeAheadTurnIds,
} from '../src/core/type-ahead-prompt-queue.js';
import { sessionWaiting } from '../src/core/session-waiting.js';

const originalDir = config.session.dataDir;
let dataDir: string;

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'type-ahead-superseded-'));
  config.session.dataDir = dataDir;
  __testOnly_resetBotRegistry();
  registerBot(parseBotConfigsFromText(JSON.stringify([{
    larkAppId: 'app_test', larkAppSecret: 'fixture', cliId: 'claude-code', workingDir: '/tmp',
  }]))[0]!);
  initSessionStore('app_test');
  initWorkerPool({
    sessionReply: async () => 'om_noop',
    getSessionWorkingDir: () => '/tmp',
    getActiveCount: () => 1,
    closeSession: async () => ({ ok: true }),
  } as never);
});

afterAll(() => {
  config.session.dataDir = originalDir;
  rmSync(dataDir, { recursive: true, force: true });
});

function makeHarness() {
  const worker = new EventEmitter() as any;
  Object.assign(worker, {
    killed: false, connected: true, exitCode: null, signalCode: null, pid: 99999,
    send: () => true, kill: () => true, stdout: new EventEmitter(), stderr: new EventEmitter(),
  });
  const session = {
    sessionId: 'sid-superseded', rootMessageId: 'om_root', chatId: 'oc_chat', title: 'fixture',
    status: 'active', createdAt: Date.now(), updatedAt: Date.now(), chatType: 'group',
    scope: 'thread', cliId: 'claude-code', larkAppId: 'app_test',
  } as any;
  const ds: any = {
    session, worker, larkAppId: 'app_test', chatId: 'oc_chat', chatType: 'group',
    spawnedAt: Date.now(), cliVersion: '1', lastMessageAt: Date.now(), hasHistory: true,
    currentTurnId: 'om_running', lastScreenStatus: 'working',
    streamCardDisplayTarget: {
      messageId: 'om_card', publication: 1, mode: 'waiting-exact-turn', turnId: 'om_expired',
    },
    managedTurnOrigin: { capability: 'c'.repeat(64), turnId: 'om_running' },
  };
  __testOnly_setupWorkerHandlers(ds, worker);
  ds.captureIdentity = {
    workerGeneration: ds.workerGeneration, revision: 1, turnId: 'om_running', dispatchAttempt: 1,
  };
  return { worker, ds };
}

describe('turn_input_superseded retires type-ahead projection', () => {
  it.each([
    ['structured_pre_start_expired', 'claim-before-delivery'],
    ['structured_pre_start_expired', 'delivery-before-claim'],
    ['bridge_head_of_line_dropped', 'claim-before-delivery'],
    ['bridge_head_of_line_dropped', 'delivery-before-claim'],
    ['bridge_mark_expired', 'claim-before-delivery'],
    ['bridge_mark_expired', 'delivery-before-claim'],
  ] as const)('clears claimed/delivery state for %s (%s) and rejects late receipts', async (reason, ordering) => {
    const { worker, ds } = makeHarness();
    const turnId = 'om_expired';

    // Both claim/delivery orderings leave the turn live with a receipt and a
    // Steer projection before the supersession arrives.
    noteTypeAheadPromptTurn(ds, turnId, 'write-1');
    if (ordering === 'claim-before-delivery') {
      markTypeAheadPromptClaimed(ds, turnId);
      noteTypeAheadDelivery(ds, turnId, 'write-1', { channel: 'adapter-write' });
    } else {
      noteTypeAheadDelivery(ds, turnId, 'write-1', { channel: 'adapter-write' });
      markTypeAheadPromptClaimed(ds, turnId);
    }
    expect(liveTypeAheadTurnIds(ds)).toContain(turnId);
    expect(sessionWaiting(ds, 1_000)?.dispatch).toEqual({ state: 'steer', cliId: 'claude-code' });

    worker.emit('message', { type: 'turn_input_superseded', turnId, reason });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(ds.typeAheadClaimedTurnIds?.has(turnId)).not.toBe(true);
    expect(ds.typeAheadPromptTurnIds ?? []).not.toContain(turnId);
    expect(ds.typeAheadDeliveryByTurnId?.has(turnId)).not.toBe(true);
    expect(ds.typeAheadWriteIdByTurnId?.has(turnId)).not.toBe(true);
    expect(liveTypeAheadTurnIds(ds) ?? []).not.toContain(turnId);

    // A late receipt for the retired physical write must not resurrect steer.
    noteTypeAheadDelivery(ds, turnId, 'write-1', { channel: 'adapter-write' });
    expect(ds.typeAheadDeliveryByTurnId?.has(turnId)).not.toBe(true);
    expect(sessionWaiting(ds, 1_001)?.dispatch).toEqual({ state: 'pending', cliId: 'claude-code' });
  });
});

describe('attempt-less supersession preserves a live numeric retry sibling', () => {
  it.each(['high-water', 'accepted-ledger'] as const)(
    'does not tear down turn-scoped state when a numeric retry is live (%s)',
    async (signal) => {
      const { worker, ds } = makeHarness();
      const turnId = 'om_retry_same_turn';
      const sessionId = ds.session.sessionId;
      ds.streamCardDisplayTarget = { ...ds.streamCardDisplayTarget, turnId };

      noteTypeAheadPromptTurn(ds, turnId, 'write-old');
      markTypeAheadPromptClaimed(ds, turnId);
      noteTypeAheadDelivery(ds, turnId, 'write-old', { channel: 'adapter-write' });
      writePromptContext(sessionId, turnId, '同一条追问的重试', '<sender name="A" />');
      const sidecarDir = join(config.session.dataDir, 'prompt-ctx', sessionId);
      const turnKey = createHash('sha256').update(turnId, 'utf8').digest('hex');
      const hasSidecar = () => readdirSync(sidecarDir).some(f => f.endsWith(`${turnKey}.json`));
      expect(hasSidecar()).toBe(true);

      // A more-specific numeric retry (dispatchAttempt 2) is still live.
      if (signal === 'high-water') {
        ds.turnDispatchAttemptHighWater = { turnId, dispatchAttempt: 2 };
      } else {
        ds.acceptedInputTurns = new Map([[
          `${turnId}\x00${2}`,
          { workerGeneration: ds.workerGeneration, turnId, dispatchAttempt: 2, phase: 'queue-commit' as const, at: Date.now() },
        ]]);
      }

      worker.emit('message', { type: 'turn_input_superseded', turnId, reason: 'structured_pre_start_expired' });
      await new Promise(resolve => setTimeout(resolve, 0));

      // The retry owns the shared turnId projection: nothing was wiped.
      expect(ds.typeAheadClaimedTurnIds?.has(turnId)).toBe(true);
      expect(ds.typeAheadDeliveryByTurnId?.get(turnId)).toEqual({ channel: 'adapter-write' });
      expect(liveTypeAheadTurnIds(ds)).toContain(turnId);
      expect(sessionWaiting(ds, 1_000)?.dispatch).toEqual({ state: 'steer', cliId: 'claude-code' });
      // The unclaimed sidecar for the retry must survive.
      expect(existsSync(sidecarDir)).toBe(true);
      expect(hasSidecar()).toBe(true);
    },
  );

  it('still retires when the numeric high-water belongs to a different turn', async () => {
    const { worker, ds } = makeHarness();
    const turnId = 'om_single_old';
    noteTypeAheadPromptTurn(ds, turnId, 'write-1');
    markTypeAheadPromptClaimed(ds, turnId);
    ds.turnDispatchAttemptHighWater = { turnId: 'om_other_turn', dispatchAttempt: 3 };

    worker.emit('message', { type: 'turn_input_superseded', turnId, reason: 'structured_pre_start_expired' });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(ds.typeAheadClaimedTurnIds?.has(turnId)).not.toBe(true);
    expect(liveTypeAheadTurnIds(ds) ?? []).not.toContain(turnId);
  });
});
