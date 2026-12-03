import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let dataDir: string;
vi.mock('../src/config.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
import { registerBot } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import {
  admitExecutionCapacity, dequeueExecutionCapacity, markExecutionCapacitySpawn, markExecutionCapacityDispatch,
  observeExecutionCapacityInput, settleExecutionCapacityTurn, observeExecutionCapacityScreen,
  type CapacityRequest,
} from '../src/services/execution-capacity.js';

const APP = 'capacity_pending_tail';
const policy = resolveExecutionConcurrencyPolicy(undefined, { enabled: true, defaultPerInitiator: 1, totalPerBot: 1 });
const request = (id: string, kind: CapacityRequest['kind']): CapacityRequest => ({
  id, kind, turnId: id, payload: { content: id }, state: 'prepared', admittedAt: Date.now(),
});
function session(index: number) {
  const row = store.createSession(`oc_tail_${index}`, `om_tail_root_${index}`, `tail ${index}`, 'group', 'thread');
  row.larkAppId = APP; row.creatorOpenId = 'ou_tail_creator'; store.updateSession(row); return row;
}
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'capacity-pending-tail-'));
  registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'codex',
    executionConcurrency: { enabled: true, defaultPerInitiator: 1, totalPerBot: 1 } });
  store.init(APP);
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

it('keeps the original execution receipt through a durably accepted pending tail until its own terminal', () => {
  const row = session(1);
  const head = request('head-native-turn', 'fork');
  const tail = request('tail-native-turn', 'input');
  const first = admitExecutionCapacity({ botId: APP, sessionId: row.sessionId, request: head, policy, bootId: 'pending-tail-boot' });
  expect(first.kind).toBe('dispatch');
  if (first.kind !== 'dispatch') throw new Error('head not admitted');
  const token = first.token;
  expect(admitExecutionCapacity({ botId: APP, sessionId: row.sessionId, request: tail, policy, bootId: 'pending-tail-boot' })).toEqual({ kind: 'waiting' });
  markExecutionCapacitySpawn(APP, row.sessionId, token, 1, first.ownerEpoch);
  markExecutionCapacityDispatch(APP, row.sessionId, token, head.id, 1, { ownerEpoch: first.ownerEpoch });
  observeExecutionCapacityInput(APP, row.sessionId, head.turnId, 1, undefined, first.ownerEpoch);
  expect(settleExecutionCapacityTurn(APP, row.sessionId, head.turnId, 1, undefined, first.ownerEpoch)).toBe(true);
  const atTerminal = store.readExecutionCapacityState(APP)!.records[row.sessionId];
  expect(atTerminal.inFlight).toEqual([]);
  expect(atTerminal.pending).toEqual([tail]);
  expect(atTerminal.history.map(input => input.id)).toEqual([head.id]);
  // Exercise the production terminal/background observation, never the manual teardown-release primitive.
  expect(observeExecutionCapacityScreen(APP, row.sessionId, 1, 'idle', 0, { ownerEpoch: first.ownerEpoch })).toBe(false);
  expect(store.readExecutionCapacityState(APP)!.records[row.sessionId].token).toBe(token);
  const peer = session(2);
  expect(admitExecutionCapacity({ botId: APP, sessionId: peer.sessionId, request: request('peer', 'fork'), policy, bootId: 'pending-tail-boot' })).toEqual({ kind: 'waiting' });
  const nowDisabled = resolveExecutionConcurrencyPolicy(undefined, { enabled: true, defaultPerInitiator: 0, totalPerBot: 0 });
  const selected = dequeueExecutionCapacity({ botId: APP, policy: nowDisabled, bootId: 'pending-tail-boot', now: Date.now(),
    registered: () => true, allowed: () => true, canSendFollowup: id => id === row.sessionId });
  expect(selected).toMatchObject({ sessionId: row.sessionId, token, ownerEpoch: first.ownerEpoch, request: tail });
  if (!selected) throw new Error('accepted tail lost its original receipt');
  markExecutionCapacityDispatch(APP, row.sessionId, selected.token, tail.id, 1, { ownerEpoch: selected.ownerEpoch });
  observeExecutionCapacityInput(APP, row.sessionId, tail.turnId, 1, undefined, selected.ownerEpoch);
  expect(settleExecutionCapacityTurn(APP, row.sessionId, tail.turnId, 1, undefined, selected.ownerEpoch)).toBe(true);
  expect(observeExecutionCapacityScreen(APP, row.sessionId, 1, 'idle', 0, { ownerEpoch: selected.ownerEpoch })).toBe(true);
  const settled = store.readExecutionCapacityState(APP)!.records[row.sessionId];
  expect(settled.token).toBeUndefined();
  expect(settled.pending).toEqual([]);
  expect(settled.history.map(input => input.id)).toEqual([head.id, tail.id]);
});
