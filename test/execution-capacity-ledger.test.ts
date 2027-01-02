import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import type { Session } from '../src/types.js';
let dataDir: string;
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
import { registerBot, parseBotConfigsFromText } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import { resolveExecutionConcurrencyPolicy, normalizeExecutionConcurrencyConfig } from '../src/core/execution-capacity-policy.js';
import {
  admitExecutionCapacity, dequeueExecutionCapacity, markExecutionCapacityDispatch, markExecutionCapacitySpawn, settleExecutionCapacityTurn,
  observeExecutionCapacityScreen, observeExecutionCapacityInput, cancelWaitingExecutionCapacity,
  failExecutionCapacityStart, reconcileExecutionCapacity, releaseExecutionCapacityAfterTeardown, rollbackExecutionCapacityPreparedInput,
  claimExecutionCapacityQueueNotice, finishExecutionCapacityQueueNotice,
  flushExecutionCapacityTerminals, reconcileExecutionCapacityStaleSlots,
  executionCapacityRecoveryReceipt, beginExecutionCapacityRecovery, abandonUnheldExecutionCapacity, giveUpInputsBehindHeldSlot,
  type CapacityRequest, type ExecutionCapacityRuntimeInspection,
} from '../src/services/execution-capacity.js';
import { attentionSummary } from '../src/dashboard/web/agent-workbench-model.js';
import { deriveKanbanColumn, isOffBoardDormant, isOffBoardIdle } from '../src/dashboard/web/kanban-model.js';
import { readGlobalConfig, invalidateGlobalConfigCache } from '../src/global-config.js';

const APP = 'local_ledger_test';
const policy = (extra = {}) => resolveExecutionConcurrencyPolicy({ enabled: true, defaultPerInitiator: 3, totalPerBot: 3, ...extra });
function session(index: number, creator: string | undefined = 'ou_creator'): Session {
  const row = store.createSession(`oc_${index}`, `om_root_${index}`, `task ${index}`, 'group', 'thread');
  row.larkAppId = APP;
  row.creatorOpenId = creator;
  store.updateSession(row);
  return row;
}
function request(id: string, content = id): CapacityRequest {
  return { id, kind: 'input', payload: { content }, turnId: id, state: 'prepared', admittedAt: 1000 };
}
function admit(row: Session, id: string, p = policy(), body = request(id)) {
  return admitExecutionCapacity({ botId: APP, sessionId: row.sessionId, request: body, policy: p, bootId: 'boot-1' });
}
function state() { return store.readExecutionCapacityState(APP)!; }
function held() { return Object.values(state().records).filter(row => row.token !== undefined); }
function dispatch(row: Session, id: string, p = policy()) {
  const result = admit(row, id, p);
  expect(result.kind).toBe('dispatch');
  if (result.kind !== 'dispatch') throw new Error('dispatch fixture rejected');
  markExecutionCapacityDispatch(APP, row.sessionId, result.token, id, 1);
  return result;
}
function finish(row: Session, id: string) {
  settleExecutionCapacityTurn(APP, row.sessionId, id, 1);
  observeExecutionCapacityScreen(APP, row.sessionId, 1, 'idle', 0);
}
function dequeue(p = policy(), now = 1001, allowed: (row: Session, input: CapacityRequest) => boolean = () => true) {
  return dequeueExecutionCapacity({ botId: APP, policy: p, bootId: 'boot-1', now,
    allowed, registered: () => true, canSendFollowup: () => true });
}
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-capacity-ledger-'));
  registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'codex' });
  store.init(APP);
});
afterEach(() => {
  store.__testOnly_setBeforeRowPersist(undefined);
  vi.useRealTimers();
  delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
  invalidateGlobalConfigCache();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('durable execution-capacity component', () => {
  it('admits 100 arrivals at cap three and drains the other 97 strictly FIFO', () => {
    const rows = Array.from({ length: 100 }, (_, i) => session(i));
    const results = rows.map((row, i) => admit(row, `turn-${i}`));
    expect(results.filter(result => result.kind === 'dispatch')).toHaveLength(3);
    expect(results.filter(result => result.kind === 'waiting')).toHaveLength(97);
    expect(held()).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      const result = results[i];
      if (result.kind === 'dispatch') markExecutionCapacityDispatch(APP, rows[i].sessionId, result.token, `turn-${i}`, 1);
    }
    const active = rows.slice(0, 3).map((row, i) => ({ row, id: `turn-${i}` }));
    const order: string[] = [];
    while (active.length) {
      const ended = active.shift()!;
      finish(ended.row, ended.id);
      const next = dequeue();
      if (next) {
        order.push(next.request.turnId);
        markExecutionCapacityDispatch(APP, next.sessionId, next.token, next.request.id, 1);
        active.push({ row: rows.find(row => row.sessionId === next.sessionId)!, id: next.request.turnId });
      }
      expect(held().length).toBeLessThanOrEqual(3);
    }
    expect(order).toEqual(Array.from({ length: 97 }, (_, i) => `turn-${i + 3}`));
    expect(held()).toHaveLength(0);
  });
  it('keeps a complete creator ring when the last granted creator queue becomes empty', () => {
    const p = policy({ totalPerBot: 1 });
    const a0 = session(0, 'ou_A'), a1 = session(1, 'ou_A'), a2 = session(2, 'ou_A');
    const b1 = session(3, 'ou_B'), c1 = session(4, 'ou_C');
    dispatch(a0, 'A0', p);
    for (const [row, id] of [[a1, 'A1'], [a2, 'A2'], [b1, 'B1'], [c1, 'C1']] as const) expect(admit(row, id, p).kind).toBe('waiting');
    finish(a0, 'A0');
    const order: string[] = [];
    for (let i = 0; i < 4; i++) {
      store.init(APP); // durable cursor/order, not an in-memory scheduler
      const next = dequeue(p)!;
      order.push(next.request.turnId);
      markExecutionCapacityDispatch(APP, next.sessionId, next.token, next.request.id, 1);
      finish(store.getOwnedSession(next.sessionId)!, next.request.turnId);
    }
    expect(order).toEqual(['B1', 'C1', 'A1', 'A2']);
  });
  for (const window of ['limit-increase', 'slot-release'] as const) {
    it(`keeps same-session arrivals behind their durable head during ${window}, with one queue notice`, () => {
      const saturated = policy({ totalPerBot: 1, defaultPerInitiator: 1 });
      const owner = session(0), queued = session(1);
      dispatch(owner, 'holding', saturated);
      expect(admit(queued, 'old-head', saturated).kind).toBe('waiting');
      const notice = claimExecutionCapacityQueueNotice(APP, queued.sessionId)!;
      expect(notice.requestId).toBe('old-head');
      finishExecutionCapacityQueueNotice(APP, queued.sessionId, notice.uuid, 'om_original_notice');
      const original = structuredClone(state().records[queued.sessionId]);
      const available = window === 'limit-increase'
        ? policy({ totalPerBot: 2, defaultPerInitiator: 2 }) : saturated;
      if (window === 'slot-release') finish(owner, 'holding');
      // The input arrives before the unified dequeuer is allowed to run.
      const appended = admit(queued, 'new-tail', available);
      expect(appended.kind, 'a queued session must not reserve its newer input directly').toBe('waiting');
      const waiting = state().records[queued.sessionId];
      expect(waiting.token).toBeUndefined();
      expect(waiting.pending.map(input => input.id)).toEqual(['old-head', 'new-tail']);
      expect(waiting.order).toBe(original.order);
      expect(waiting.queuedAt).toBe(original.queuedAt);
      expect(waiting.queueNotice).toEqual(original.queueNotice);
      expect(waiting.priorQueueNotices).toEqual(original.priorQueueNotices);
      expect(claimExecutionCapacityQueueNotice(APP, queued.sessionId)).toBeUndefined();
      const first = dequeue(available)!;
      expect(first.sessionId).toBe(queued.sessionId);
      expect(first.request.id).toBe('old-head');
      expect(first.request.payload.content).toBe('old-head');
      markExecutionCapacityDispatch(APP, queued.sessionId, first.token, first.request.id, 1);
      expect(state().records[queued.sessionId].pending.map(input => input.id)).toEqual(['new-tail']);
      expect(held().length).toBeLessThanOrEqual(available.totalPerBot);
      finish(queued, first.request.id);
      const second = dequeue(available)!;
      expect(second.request.id).toBe('new-tail');
      expect(state().records[queued.sessionId].queueNotice).toEqual(original.queueNotice);
      expect(claimExecutionCapacityQueueNotice(APP, queued.sessionId)).toBeUndefined();
    });
  }
  it('does not let a new same-creator arrival overtake an older capacity waiter', () => {
    const p = policy({ totalPerBot: 1 });
    const first = session(0), older = session(1), newer = session(2);
    dispatch(first, 'first', p);
    expect(admit(older, 'older', p).kind).toBe('waiting');
    finish(first, 'first');
    expect(admit(newer, 'newer', p).kind).toBe('waiting');
    expect(dequeue(p)?.request.turnId).toBe('older');
  });
  it('does not count additional same-session messages twice or release on an input ACK', () => {
    const row = session(0);
    dispatch(row, 'one');
    dispatch(row, 'two');
    expect(held()).toHaveLength(1);
    observeExecutionCapacityInput(APP, row.sessionId, 'one', 1);
    observeExecutionCapacityScreen(APP, row.sessionId, 1, 'idle', 0);
    expect(held()).toHaveLength(1);
    finish(row, 'one');
    expect(held()).toHaveLength(1);
    finish(row, 'two');
    expect(held()).toHaveLength(0);
  });
  it('holds after the main terminal through background-only idle updates', () => {
    const row = session(0);
    dispatch(row, 'main');
    settleExecutionCapacityTurn(APP, row.sessionId, 'main', 1);
    observeExecutionCapacityScreen(APP, row.sessionId, 1, 'idle', 2);
    expect(held()).toHaveLength(1);
    observeExecutionCapacityScreen(APP, row.sessionId, 1, 'idle', 0);
    expect(held()).toHaveLength(0);
  });
  it('re-admits an idle execution and ignores duplicate/stale release callbacks', () => {
    const row = session(0);
    const old = dispatch(row, 'old');
    finish(row, 'old');
    expect(settleExecutionCapacityTurn(APP, row.sessionId, 'old', 1)).toBe(false);
    const current = dispatch(row, 'new');
    expect(current.token).not.toBe(old.token);
    expect(releaseExecutionCapacityAfterTeardown(APP, row.sessionId, 0)).toBe(false);
    expect(held()).toHaveLength(1);
  });
  it('retains waiting input, attachment references and trusted identity through reopen', () => {
    const p = policy({ totalPerBot: 1 });
    dispatch(session(0), 'busy', p);
    const row = session(1);
    const body = request('waiting');
    body.payload = { content: 'read attachment /synthetic/image.png', trustedCaller: { requestUserOpenId: 'ou_creator', senderType: 'user' },
      codexAppInput: { text: 'attachment', localImages: [{ path: '/synthetic/image.png' }] } };
    body.replyContext = { target: { mode: 'thread', rootMessageId: 'om_original' }, requesterOpenId: 'ou_creator' };
    expect(admit(row, body.id, p, body).kind).toBe('waiting');
    body.payload.content = 'mutated after admission';
    store.init(APP);
    expect(state().records[row.sessionId].pending[0].payload.content).toBe('read attachment /synthetic/image.png');
    expect(state().records[row.sessionId].pending[0].replyContext?.requesterOpenId).toBe('ou_creator');
    expect(state().records[row.sessionId].pending[0].payload.codexAppInput).toEqual({ text: 'attachment', localImages: [{ path: '/synthetic/image.png' }] });
  });
  it('coalesces identical queued retries without creating another queue entry', () => {
    const p = policy({ totalPerBot: 1 });
    dispatch(session(0), 'busy', p);
    const row = session(1);
    expect(admit(row, 'same', p).kind).toBe('waiting');
    expect(admit(row, 'same', p).kind).toBe('duplicate');
    expect(state().records[row.sessionId].pending).toHaveLength(1);
  });
  it('takes an input that never started again while the session runs another, unless it was edited', () => {
    const row = session(0);
    dispatch(row, 'running');
    const arriving = (second: number, text = 'again') => ({ ...request('again', text), payload: { content: text,
      rerouteEnvelope: { turnId: 'again', text, userPrompt: text, createdAt: new Date(second * 1000).toISOString() } } });
    const first = admit(row, 'again', policy(), arriving(1));
    if (first.kind !== 'dispatch') throw new Error('dispatch fixture rejected');
    rollbackExecutionCapacityPreparedInput(APP, row.sessionId, first.token, 'again', 'not_saved');
    expect(admit(row, 'again', policy(), arriving(2, 'edited'))).toEqual({ kind: 'rejected', reason: 'input_id_conflict' });
    // Whatever it takes to start it by now, not what it took the first time.
    expect(admit(row, 'again', policy(), { ...arriving(2), kind: 'fork' }).kind).toBe('dispatch');
    expect(state().records[row.sessionId].inFlight.map(input => [input.id, input.kind])).toEqual([['running', 'input'], ['again', 'fork']]);
    markExecutionCapacityDispatch(APP, row.sessionId, first.token, 'again', 1);
    finish(row, 'again');
    expect(admit(row, 'again', policy(), arriving(2)).kind).toBe('duplicate');
  });
  it('rejects changed payloads for a reused request ID before every duplicate or retry path', () => {
    const p = policy({ totalPerBot: 1, defaultPerInitiator: 1 });
    const executing = session(0), waiting = session(1), retryable = session(2);
    dispatch(executing, 'shared-id', p);
    expect(admit(executing, 'shared-id', p).kind).toBe('duplicate');
    expect(admit(executing, 'shared-id', p, request('shared-id', 'edited while executing')))
      .toEqual({ kind: 'rejected', reason: 'input_id_conflict' });
    expect(state().records[executing.sessionId].inFlight[0].payload.content).toBe('shared-id');

    expect(admit(waiting, 'shared-id', p).kind).toBe('waiting');
    expect(admit(waiting, 'shared-id', p, request('shared-id', 'edited while queued')))
      .toEqual({ kind: 'rejected', reason: 'input_id_conflict' });
    expect(state().records[waiting.sessionId].pending).toHaveLength(1);

    const first = admit(retryable, 'shared-id', p, request('shared-id', 'original retryable'));
    expect(first.kind).toBe('waiting');
    // Give the retryable row its own pre-spawn reservation, then fail before any
    // spawn/IPC prefix so the original request enters the not_started history.
    finish(executing, 'shared-id');
    const selected = dequeue(p);
    expect(selected?.sessionId).toBe(waiting.sessionId);
    markExecutionCapacityDispatch(APP, waiting.sessionId, selected!.token, selected!.request.id, 1);
    finish(waiting, 'shared-id');
    const retryGrant = dequeue(p);
    expect(retryGrant?.sessionId).toBe(retryable.sessionId);
    failExecutionCapacityStart(APP, retryable.sessionId, retryGrant!.token, 'fixture_not_started', retryGrant!.ownerEpoch);
    expect(admit(retryable, 'shared-id', p, request('shared-id', 'edited before retry')))
      .toEqual({ kind: 'rejected', reason: 'input_id_conflict' });
    expect(admit(retryable, 'shared-id', p, request('shared-id', 'original retryable')).kind).toBe('dispatch');
  });
  it('takes what never started as it is delivered again, but not what was given up, while the session runs another', () => {
    const row = session(0);
    dispatch(row, 'running');
    const again = (id: string, content: string, redelivers = true) => admitExecutionCapacity({ botId: APP, sessionId: row.sessionId,
      request: request(id, content), policy: policy(), bootId: 'boot-1', redelivers });
    const first = admit(row, 'again');
    if (first.kind !== 'dispatch') throw new Error('dispatch fixture rejected');
    rollbackExecutionCapacityPreparedInput(APP, row.sessionId, first.token, 'again', 'not_saved');
    expect(again('again', 'built anew', false)).toEqual({ kind: 'rejected', reason: 'input_id_conflict' });
    expect(again('again', 'built anew').kind).toBe('dispatch');
    const record = state().records[row.sessionId];
    expect(record.inFlight.map(input => input.payload.content)).toEqual(['running', 'built anew']);
    expect(record.history.map(input => input.id)).not.toContain('again');
    markExecutionCapacityDispatch(APP, row.sessionId, first.token, 'again', 1);
    store.mutateExecutionCapacity(APP, ledger => { ledger.records[row.sessionId].pending.push(request('dropped')); });
    expect(giveUpInputsBehindHeldSlot(APP, row.sessionId)).toEqual(['dropped']);
    expect(again('dropped', 'dropped').kind).toBe('duplicate');
  });
  it('cancels a waiter without replaying its old input on a later new task', () => {
    const p = policy({ totalPerBot: 1 });
    const first = session(0), row = session(1);
    dispatch(first, 'busy', p);
    admit(row, 'cancelled', p);
    expect(cancelWaitingExecutionCapacity(APP, row.sessionId)).toBe(true);
    finish(first, 'busy');
    expect(dequeue(p)).toBeUndefined();
    dispatch(row, 'new', p);
    finish(row, 'new');
    expect(dequeue(p)).toBeUndefined();
    expect(state().records[row.sessionId].history.some(input => input.turnId === 'cancelled')).toBe(true);
  });
  it('cancels the unclaimed queue notice atomically and lets a new wait claim its own notice once', () => {
    const p = policy({ totalPerBot: 1 });
    dispatch(session(0), 'busy', p);
    const row = session(1);
    const id = row.sessionId;
    expect(admit(row, 'first', p).kind).toBe('waiting');
    const before = state().records[id];
    expect(before.queueNotice?.state).toBe('pending');
    store.__testOnly_setBeforeRowPersist(() => { throw new Error('cancel write failed'); });
    expect(() => cancelWaitingExecutionCapacity(APP, id)).toThrow('cancel write failed');
    store.__testOnly_setBeforeRowPersist(undefined);
    store.init(APP);
    expect(state().records[id]).toEqual(before);

    expect(cancelWaitingExecutionCapacity(APP, id)).toBe(true);
    store.init(APP);
    const suppressed = { ...before.queueNotice, state: 'suppressed' };
    expect(state().records[id].queueNotice).toEqual(suppressed);
    expect(admit(row, 'second', p).kind).toBe('waiting');
    expect(state().records[id].priorQueueNotices).toEqual([suppressed]);
    const next = claimExecutionCapacityQueueNotice(APP, id)!;
    expect(next.requestId).toBe('second');
    expect(next.uuid).not.toBe(before.queueNotice!.uuid);
    expect(claimExecutionCapacityQueueNotice(APP, id)).toBeUndefined();
  });
  it('clears legacy pending notices on cancellation but waits for an outstanding ACK before eviction', () => {
    const p = policy({ totalPerBot: 1 });
    const row = session(0);
    const id = row.sessionId;
    dispatch(row, 'warmup', p);
    finish(row, 'warmup'); // Real idle observation proves background work is zero.
    dispatch(session(1), 'busy', p);
    expect(admit(row, 'claimed', p).kind).toBe('waiting');
    const claimed = claimExecutionCapacityQueueNotice(APP, id)!;
    expect(cancelWaitingExecutionCapacity(APP, id)).toBe(true);
    expect(admit(row, 'again', p).kind).toBe('waiting');
    // Legacy cancellations could leave more pending notices than the resolved window.
    const legacy = Array.from({ length: 129 }, (_, i) => ({
      requestId: `legacy-${i}`, uuid: `old-pending-${i}`, position: 1, queuedAt: 900, state: 'pending' as const,
    }));
    store.mutateExecutionCapacity(APP, ledger => {
      ledger.records[id].priorQueueNotices!.unshift(...legacy);
    });
    store.closeSession(id);
    expect(cancelWaitingExecutionCapacity(APP, id)).toBe(true);
    const prior = state().records[id].priorQueueNotices!;
    expect(prior.filter(n => n.state === 'suppressed').map(n => n.uuid)).toEqual(legacy.slice(-128).map(n => n.uuid));
    expect(prior.at(-1)).toMatchObject({ uuid: claimed.uuid, state: 'unknown' });
    flushExecutionCapacityTerminals(APP);
    const afterRetention = Date.now() + 25 * 3_600_000;
    const reconcile = () => reconcileExecutionCapacityStaleSlots({
      botId: APP, policy: p, bootId: 'boot-1', now: afterRetention,
      inspect: () => ({ hasLiveWorker: false }),
    });
    reconcile();
    expect(state().records[id]?.priorQueueNotices).toEqual(prior);
    finishExecutionCapacityQueueNotice(APP, id, claimed.uuid, 'om_late_ack');
    expect(state().records[id]?.priorQueueNotices?.at(-1)?.messageId).toBe('om_late_ack');
    reconcile();
    expect(state().records[id]).toBeUndefined();
    expect(store.getSessionFresh(id)?.executionCapacity).toBeUndefined();
  });
  for (const location of ['current', 'prior'] as const) {
    it(`expires a closed cancellation with a legacy ${location} pending notice only after terminal ACK and retention`, () => {
      const p = policy({ totalPerBot: 1 });
      const row = session(0);
      const id = row.sessionId;
      dispatch(row, 'warmup', p);
      finish(row, 'warmup');
      dispatch(session(1), 'busy', p);
      expect(admit(row, 'old', p).kind).toBe('waiting');
      expect(cancelWaitingExecutionCapacity(APP, id)).toBe(true);
      // Reproduce the persisted shape from before cancellation suppressed unclaimed sends.
      store.mutateExecutionCapacity(APP, ledger => { ledger.records[id].queueNotice!.state = 'pending'; });
      if (location === 'prior') expect(admit(row, 'new', p).kind).toBe('waiting');
      store.closeSession(id);
      store.init(APP);
      if (location === 'prior') expect(dequeue(p)).toBeUndefined(); // close committed before cancellation
      const old = state().records[id];
      expect(old.phase).toBe('cancelled');
      expect((location === 'prior' ? old.priorQueueNotices?.[0] : old.queueNotice)?.state).toBe('pending');
      const now = Date.now();
      const reconcile = (hours: number) => reconcileExecutionCapacityStaleSlots({
        botId: APP, policy: p, bootId: 'boot-1', now: now + hours * 3_600_000,
        inspect: () => ({ hasLiveWorker: false }),
      });
      // Cover both barriers independently without moving the clock backwards.
      if (location === 'current') {
        flushExecutionCapacityTerminals(APP);
        reconcile(23);
        expect(state().records[id]).toBeDefined();
      } else {
        reconcile(25);
        expect(state().records[id]).toEqual(old);
        flushExecutionCapacityTerminals(APP);
      }
      reconcile(25);
      expect(state().records[id]).toBeUndefined();
      expect(store.getSessionFresh(id)?.executionCapacity).toBeUndefined();
    });
  }
  it('rechecks revocation and expires waits without losing the rejected exact input', () => {
    const p = policy({ totalPerBot: 1, maxWaitMs: 100 });
    const first = session(0), revoked = session(1), expired = session(2);
    dispatch(first, 'busy', p);
    admit(revoked, 'revoked', p);
    admit(expired, 'expired', p);
    finish(first, 'busy');
    expect(dequeue(p, 1001, row => row.sessionId !== revoked.sessionId)?.request.turnId).toBe('expired');
    expect(state().records[revoked.sessionId].reason).toBe('permission_revoked');
    const extra = session(3);
    admit(extra, 'late', p);
    expect(dequeue(p, 1100)).toBeUndefined();
    expect(state().records[extra.sessionId].reason).toBe('capacity_wait_expired');
  });
  it('bounds queue length and per-session inputs, while allowing cancellation when full', () => {
    const p = policy({ totalPerBot: 1, maxQueuedSessions: 1, maxInputsPerSession: 2 });
    dispatch(session(0), 'busy', p);
    const row = session(1);
    expect(admit(row, 'one', p).kind).toBe('waiting');
    expect(admit(row, 'two', p).kind).toBe('waiting');
    expect(admit(row, 'three', p)).toEqual({ kind: 'rejected', reason: 'session_input_queue_full' });
    expect(admit(session(2), 'overflow', p)).toEqual({ kind: 'rejected', reason: 'capacity_queue_full' });
    expect(cancelWaitingExecutionCapacity(APP, row.sessionId)).toBe(true);
  });
  it('bounds exact payload bytes before allocating a slot', () => {
    expect(admit(session(0), 'large', policy({ maxInputBytes: 150 }), request('large', 'X'.repeat(500)))).toEqual({ kind: 'rejected', reason: 'input_too_large' });
    expect(held()).toHaveLength(0);
  });
  it('releases a proven pre-IPC start failure and preserves a retryable original input', () => {
    const row = session(0);
    const result = admit(row, 'failed');
    if (result.kind !== 'dispatch') throw new Error('fixture admission');
    failExecutionCapacityStart(APP, row.sessionId, result.token, 'synthetic startup failure');
    expect(held()).toHaveLength(0);
    expect([...state().records[row.sessionId].history, ...state().records[row.sessionId].inFlight,
      ...state().records[row.sessionId].pending].some(input => input.turnId === 'failed')).toBe(true);
    expect(admit(row, 'failed').kind).toBe('dispatch');
  });
  it('never replays attempted input after a crash with a missing native ACK', () => {
    const row = session(0);
    dispatch(row, 'unknown');
    store.init(APP);
    reconcileExecutionCapacity(APP, row.sessionId, 'unknown', 'boot-2');
    expect(held()).toHaveLength(1);
    expect(dequeue()).toBeUndefined();
    expect(admit(row, 'followup')).toEqual({ kind: 'rejected', reason: 'submission_requires_reconciliation' });
    expect(state().records[row.sessionId].inFlight[0].payload.content).toBe('unknown');
  });
  it('requeues pre-IPC crash reservations once, preserving their original order', () => {
    const row = session(0);
    admit(row, 'not-dispatched');
    store.init(APP);
    reconcileExecutionCapacity(APP, row.sessionId, 'absent', 'boot-2');
    expect(held()).toHaveLength(0);
    const next = dequeue()!;
    expect(next.request.turnId).toBe('not-dispatched');
    expect(dequeue()).toBeUndefined();
  });
  it('releases backing-absence capacity but fences ambiguous delivered input', () => {
    const row = session(0);
    dispatch(row, 'possibly-delivered');
    // Authoritative absence carries the exact fenced receipt; ambiguous input
    // remains quarantined while the reservation is released.
    const snapshot = executionCapacityRecoveryReceipt(state().records[row.sessionId], store.getOwnedSession(row.sessionId));
    const receipt = beginExecutionCapacityRecovery(APP, row.sessionId, snapshot, 'boot-2')!;
    reconcileExecutionCapacity(APP, row.sessionId, 'absent', 'boot-2', receipt.token, { receipt, kind: 'backing_absent' });
    expect(held()).toHaveLength(0);
    expect(state().records[row.sessionId].phase).toBe('reconciliation_required');
    expect(dequeue()).toBeUndefined();
  });
  it.each(['not started', 'prepared', 'attempted', 'done'])('gives up a lost CLI without sending its inputs again (the one it had: %s)', had => {
    const p = policy({ totalPerBot: 1 });
    const row = session(1);
    // Recent ones: nothing here is dropped for having waited too long.
    const recent = (id: string) => ({ ...request(id), admittedAt: Date.now() });
    const first = admit(row, 'had', p, recent('had'));
    if (first.kind !== 'dispatch') throw new Error('dispatch fixture rejected');
    if (had !== 'not started') markExecutionCapacitySpawn(APP, row.sessionId, first.token, 1);
    if (had === 'attempted' || had === 'done') markExecutionCapacityDispatch(APP, row.sessionId, first.token, 'had', 1);
    if (had === 'done') settleExecutionCapacityTurn(APP, row.sessionId, 'had', 1);
    store.mutateExecutionCapacity(APP, ledger => { ledger.records[row.sessionId].pending.push(recent('behind')); });
    expect(giveUpInputsBehindHeldSlot(APP, row.sessionId)).toEqual(['behind']);
    expect(held()).toHaveLength(1);
    for (const hours of [1, 48]) reconcileExecutionCapacityStaleSlots({ botId: APP, policy: p, bootId: 'boot-1', now: Date.now() + hours * 3_600_000,
      inspect: () => ({ hasLiveWorker: false, workerPidGone: true, backingProbe: 'missing' }) });
    expect(held()).toEqual([]);
    expect(dequeue(p, Date.now())).toBeUndefined();
    expect(store.getSessionFresh(row.sessionId)?.executionCapacity).not.toMatchObject({ phase: 'waiting_for_capacity' });
    abandonUnheldExecutionCapacity(APP, row.sessionId);
    expect(admit(row, 'next', p).kind).toBe('dispatch');
  });
  it.each<[string, Pick<ExecutionCapacityRuntimeInspection, 'backingProbe' | 'nonPersistentBackend'>]>([
    ['its terminal is gone', { backingProbe: 'missing' }],
    ['it has no terminal that could outlive the daemon', { nonPersistentBackend: true }],
  ])('once %s, what an earlier daemon left behind can be given up and the session admits again', (_why, gone) => {
    const row = session(1);
    dispatch(row, 'old');
    const receipt = beginExecutionCapacityRecovery(APP, row.sessionId, executionCapacityRecoveryReceipt(state().records[row.sessionId], row), 'boot-2')!;
    reconcileExecutionCapacity(APP, row.sessionId, 'unknown', 'boot-2', receipt.token, { receipt, kind: 'unknown' });
    expect(abandonUnheldExecutionCapacity(APP, row.sessionId)).toEqual([]);
    reconcileExecutionCapacityStaleSlots({ botId: APP, policy: policy(), bootId: 'boot-2', now: Date.now() + 24 * 3_600_000,
      inspect: () => ({ hasLiveWorker: false, workerPidGone: true, ...gone }) });
    expect(held()).toEqual([]);
    expect(admit(row, 'next').kind).toBe('rejected');
    expect(abandonUnheldExecutionCapacity(APP, row.sessionId)).toEqual(['old']);
    expect(admit(row, 'next').kind).toBe('dispatch');
  });
  it('atomically rolls back both the real SQLite ledger and its session projection on write failure', () => {
    const row = session(0);
    store.__testOnly_setBeforeRowPersist(() => { throw new Error('injected capacity row failure'); });
    expect(() => admit(row, 'failed')).toThrow('injected capacity row failure');
    store.__testOnly_setBeforeRowPersist(undefined);
    expect(store.readExecutionCapacityState(APP)).toBeUndefined();
    expect(store.getSessionFresh(row.sessionId)?.executionCapacity).toBeUndefined();
    expect(row.executionCapacity).toBeUndefined();
    expect(admit(row, 'failed').kind).toBe('dispatch');
  });
  it('protects capacity projections from stale ordinary whole-row writers', () => {
    const row = session(0), old = structuredClone(row);
    dispatch(row, 'active');
    store.updateSession(old);
    expect(store.getSessionFresh(row.sessionId)?.executionCapacity?.token).toBeDefined();
    finish(row, 'active');
    store.updateSession(old);
    expect(store.getSessionFresh(row.sessionId)?.executionCapacity?.token).toBeUndefined();
  });
  it('counts immutable creator across chats, not owner/last caller, including bots and missing creators', () => {
    const p = policy({ defaultPerInitiator: 1, totalPerBot: 10 });
    const a = session(0), b = session(1);
    a.ownerOpenId = 'ou_owner_A'; b.ownerOpenId = 'ou_owner_B'; b.lastCallerOpenId = 'ou_different';
    store.updateSession(a); store.updateSession(b);
    dispatch(a, 'a', p);
    expect(admit(b, 'b', p).kind).toBe('waiting');
    const missing1 = session(2), missing2 = session(3);
    delete missing1.creatorOpenId; delete missing2.creatorOpenId;
    store.updateSession(missing1); store.updateSession(missing2);
    expect(admit(missing1, 'missing-1', p).kind).toBe('waiting');
    const firstMissing = dequeue(p)!;
    expect(firstMissing.sessionId).toBe(missing1.sessionId);
    markExecutionCapacityDispatch(APP, firstMissing.sessionId, firstMissing.token, firstMissing.request.id, 1);
    expect(admit(missing2, 'missing-2', p).kind).toBe('waiting');
    const botRow = session(4, 'ou_bot_creator');
    expect(admit(botRow, 'bot-1', p).kind).toBe('waiting');
    const firstBot = dequeue(p)!;
    expect(firstBot.sessionId).toBe(botRow.sessionId);
    markExecutionCapacityDispatch(APP, firstBot.sessionId, firstBot.token, firstBot.request.id, 1);
    expect(admit(session(5, 'ou_bot_creator'), 'bot-2', p).kind).toBe('waiting');
    expect(held()).toHaveLength(3);
  });
  it('lowering limits never kills or discards active work; raising wakes waiting work', () => {
    const rows = [session(0), session(1), session(2), session(3)];
    for (let i = 0; i < 3; i++) dispatch(rows[i], `active-${i}`);
    expect(admit(rows[3], 'waiting', policy({ totalPerBot: 1 })).kind).toBe('waiting');
    expect(dequeue(policy({ totalPerBot: 1 }))).toBeUndefined();
    expect(held()).toHaveLength(3);
    expect(dequeue(policy({ totalPerBot: 4, defaultPerInitiator: 4 }))?.request.turnId).toBe('waiting');
    expect(held()).toHaveLength(4);
  });
  it('keeps manual backlog untouched and makes capacity waits visibly different', () => {
    const row = session(0); row.queued = true; row.queuedPrompt = 'manual'; store.updateSession(row);
    dispatch(session(1), 'busy', policy({ totalPerBot: 1 }));
    expect(dequeue(policy({ totalPerBot: 1 }))).toBeUndefined();
    expect(store.getSessionFresh(row.sessionId)?.queuedPrompt).toBe('manual');
    const capacity = { phase: 'waiting_for_capacity' };
    expect(attentionSummary({ sessionId: 'synthetic', status: 'idle', executionCapacity: capacity })).not.toBeNull();
    expect(deriveKanbanColumn({ status: 'idle', executionCapacity: capacity })).toBe('todo');
    expect(isOffBoardIdle({ status: 'idle', executionCapacity: capacity })).toBe(false);
    expect(isOffBoardDormant({ status: 'dormant', executionCapacity: capacity })).toBe(false);
  });
});

describe('execution-concurrency real configuration carrier', () => {
  it('round-trips through bot parser and global reader with overrides above the default', () => {
    const raw = { enabled: true, defaultPerInitiator: 2, totalPerBot: 7, perInitiator: { ou_special: 5 } };
    const [bot] = parseBotConfigsFromText(JSON.stringify([{ larkAppId: APP, apiOnly: true, cliId: 'codex', executionConcurrency: raw }]));
    process.env.BOTMUX_GLOBAL_CONFIG_FILE = join(dataDir, 'config.json');
    writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE, JSON.stringify({ executionConcurrency: raw }));
    const p = resolveExecutionConcurrencyPolicy(readGlobalConfig().executionConcurrency, bot.executionConcurrency);
    expect(p.perInitiator.ou_special).toBe(5);
    expect(p.defaultPerInitiator).toBe(2);
    expect(p.totalPerBot).toBe(7);
  });
  it('separates unset, disabled, zero denial and null/unlimited limits', () => {
    expect(resolveExecutionConcurrencyPolicy().enabled).toBe(false);
    expect(resolveExecutionConcurrencyPolicy({ enabled: true }, { enabled: false }).enabled).toBe(false);
    expect(resolveExecutionConcurrencyPolicy({ enabled: true, defaultPerInitiator: 3 }, { defaultPerInitiator: null }).defaultPerInitiator).toBe(Infinity);
    expect(resolveExecutionConcurrencyPolicy({ totalPerBot: 'unlimited' }).totalPerBot).toBe(Infinity);
    expect(admit(session(0), 'denied', policy({ defaultPerInitiator: 0 })).kind).toBe('rejected');
  });
  it('fails closed for malformed explicitly configured limits', () => {
    expect(() => normalizeExecutionConcurrencyConfig({ enabled: true, defaultPerInitiator: -1 })).toThrow();
    process.env.BOTMUX_GLOBAL_CONFIG_FILE = join(dataDir, 'bad.json');
    writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE, JSON.stringify({ executionConcurrency: { enabled: true, totalPerBot: 'typo' } }));
    // The first invalid read must throw; a later bad
    // revision must retain the most recently valid global snapshot.
    expect(() => readGlobalConfig()).toThrow(/executionConcurrency\.totalPerBot/);
    writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE, JSON.stringify({ executionConcurrency: { enabled: true, defaultPerInitiator: 2, totalPerBot: 5 } }));
    invalidateGlobalConfigCache();
    const lastValid = structuredClone(readGlobalConfig());
    writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE, JSON.stringify({ executionConcurrency: { enabled: true, totalPerBot: 'typo' } }));
    invalidateGlobalConfigCache();
    expect(readGlobalConfig()).toEqual(lastValid);
  });
});
