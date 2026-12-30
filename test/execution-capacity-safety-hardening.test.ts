import './helpers/require-fenced-data-dir.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/types.js';

let dataDir: string;
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { registerBot } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import { proveClaudePtyTerminal } from '../src/services/claude-pty-capacity-recovery.js';
import { claudeJsonlPathForSession } from '../src/adapters/cli/claude-code.js';
import {
  admitExecutionCapacity,
  beginExecutionCapacityRecovery,
  claimExecutionCapacityQueueNotice,
  deferExecutionCapacityStart,
  dequeueExecutionCapacity,
  executionCapacityRecoveryReceipt,
  failExecutionCapacityStart,
  finishExecutionCapacityQueueNotice,
  flushExecutionCapacityTerminals,
  markExecutionCapacityDispatch,
  markExecutionCapacitySpawn,
  observeExecutionCapacityScreen,
  reconcileExecutionCapacity,
  settleExecutionCapacityTurnWithOutcome,
  reconcileExecutionCapacityStaleSlots,
  releaseExecutionCapacityAfterSuspend,
  releaseExecutionCapacityAfterTeardown,
  rollbackExecutionCapacityPreparedInput,
  seedExistingExecutionCapacity,
  settleExecutionCapacityTurn,
  type CapacityRequest,
} from '../src/services/execution-capacity.js';

const APP = 'capacity_safety_hardening';
const BOOT = 'boot-hardening-1';
let seq = 0;

function policy(extra = {}) {
  return resolveExecutionConcurrencyPolicy({
    enabled: true,
    defaultPerInitiator: 2,
    totalPerBot: 4,
    maxWaitMs: 60_000,
    maxQueuedSessions: 10,
    ...extra,
  });
}

function makeSession(creator: string | undefined = 'ou_creator'): Session {
  const n = ++seq;
  const row = store.createSession(`oc_hard_${n}`, `om_hard_${n}`, `hardening ${n}`, 'group', 'thread');
  row.larkAppId = APP;
  row.creatorOpenId = creator;
  store.updateSession(row);
  return row;
}

function makeRequest(id: string, admittedAt = 10_000): CapacityRequest {
  return {
    id,
    kind: 'input',
    payload: { content: `payload:${id}` },
    turnId: `turn:${id}`,
    state: 'prepared',
    admittedAt,
  };
}

function recordOf(sessionId: string) {
  return store.readExecutionCapacityState(APP)?.records[sessionId];
}

function heldCount() {
  return Object.values(store.readExecutionCapacityState(APP)?.records ?? {}).filter(r => r.token !== undefined).length;
}

beforeEach(() => {
  seq = 0;
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-capacity-hardening-'));
  registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'codex' });
  store.init(APP);
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('execution-capacity prototype and numeric boundary hardening', () => {
  it('ignores Object.prototype keys in perInitiator lookups so prototype-named creators are not DoS-blocked', () => {
    const p = policy({ defaultPerInitiator: 1, totalPerBot: 10 });
    const protoCreators = ['constructor', 'toString', '__proto__', 'valueOf'] as const;
    // Admit the first session for every prototype-named creator before queuing any second session
    // (because any waiting session activates global FIFO fairness across creators).
    for (const protoCreator of protoCreators) {
      const s1 = makeSession(protoCreator);
      const first = admitExecutionCapacity({ botId: APP, sessionId: s1.sessionId, request: makeRequest(`${protoCreator}-1`), policy: p, bootId: BOOT });
      expect(first.kind, `first session for ${protoCreator} must dispatch`).toBe('dispatch');
    }
    for (const protoCreator of protoCreators) {
      const s2 = makeSession(protoCreator);
      const second = admitExecutionCapacity({ botId: APP, sessionId: s2.sessionId, request: makeRequest(`${protoCreator}-2`), policy: p, bootId: BOOT });
      expect(second.kind, `second session for ${protoCreator} must respect defaultPerInitiator=1`).toBe('waiting');
    }
  });

  it('rejects non-finite or non-positive timestamps/delays in deferExecutionCapacityStart without mutating state', () => {
    const p = policy({ defaultPerInitiator: 1, totalPerBot: 1 });
    const s = makeSession('ou_defer');
    const grant = admitExecutionCapacity({ botId: APP, sessionId: s.sessionId, request: makeRequest('defer-1'), policy: p, bootId: BOOT });
    expect(grant.kind).toBe('dispatch');
    if (grant.kind !== 'dispatch') throw new Error('expected dispatch');

    const receipt = { token: grant.token, ownerEpoch: grant.ownerEpoch, requestId: 'defer-1' };
    const before = structuredClone(recordOf(s.sessionId));

    for (const [now, delay] of [
      [Number.NaN, 1_000],
      [Number.POSITIVE_INFINITY, 1_000],
      [Number.NEGATIVE_INFINITY, 1_000],
      [10_000, Number.NaN],
      [10_000, Number.POSITIVE_INFINITY],
      [10_000, Number.NEGATIVE_INFINITY],
      [10_000, 0],
      [10_000, -500],
      [Number.MAX_VALUE, Number.MAX_VALUE],
    ] as const) {
      expect(deferExecutionCapacityStart(APP, s.sessionId, receipt, now, delay)).toBe(false);
      expect(recordOf(s.sessionId)).toEqual(before);
    }

    expect(deferExecutionCapacityStart(APP, s.sessionId, receipt, 10_000, 2_500)).toBe(true);
    expect(recordOf(s.sessionId)?.phase).toBe('waiting_for_capacity');
    expect(recordOf(s.sessionId)?.retryNotBefore).toBe(12_500);
  });

  it('does not deadlock dequeueExecutionCapacity when an in-memory record carries a non-finite retryNotBefore', () => {
    const p = policy({ defaultPerInitiator: 1, totalPerBot: 1 });
    const blocker = makeSession('ou_block');
    const waiter = makeSession('ou_wait');
    const g1 = admitExecutionCapacity({ botId: APP, sessionId: blocker.sessionId, request: makeRequest('b1'), policy: p, bootId: BOOT });
    if (g1.kind !== 'dispatch') throw new Error('expected dispatch');
    markExecutionCapacityDispatch(APP, blocker.sessionId, g1.token, 'b1', 1, { ownerEpoch: g1.ownerEpoch });
    expect(admitExecutionCapacity({ botId: APP, sessionId: waiter.sessionId, request: makeRequest('w1'), policy: p, bootId: BOOT }).kind).toBe('waiting');

    settleExecutionCapacityTurn(APP, blocker.sessionId, 'turn:b1', 1, undefined, g1.ownerEpoch);
    expect(observeExecutionCapacityScreen(APP, blocker.sessionId, 1, 'idle', 0, { ownerEpoch: g1.ownerEpoch })).toBe(true);

    const next = store.runExecutionCapacityHousekeeping(APP, () => {
      const state = store.readExecutionCapacityState(APP)!;
      state.records[waiter.sessionId]!.retryNotBefore = Number.NaN;
      return dequeueExecutionCapacity({
        botId: APP, policy: p, bootId: BOOT, now: 10_500,
        allowed: () => true, registered: () => true, canSendFollowup: () => false,
      });
    });
    expect(next?.sessionId).toBe(waiter.sessionId);
    expect(next?.request.id).toBe('w1');
  });

  it('normalizes non-finite request.admittedAt in admitExecutionCapacity so queuedAt and maxWaitMs stay finite', () => {
    vi.useFakeTimers();
    vi.setSystemTime(50_000);
    const p = policy({ defaultPerInitiator: 1, totalPerBot: 1, maxWaitMs: 5_000 });
    const blocker = makeSession('ou_a');
    const waiter = makeSession('ou_b');
    expect(admitExecutionCapacity({ botId: APP, sessionId: blocker.sessionId, request: makeRequest('b1', 50_000), policy: p, bootId: BOOT }).kind).toBe('dispatch');
    expect(admitExecutionCapacity({ botId: APP, sessionId: waiter.sessionId, request: makeRequest('w-nan', Number.NaN), policy: p, bootId: BOOT }).kind).toBe('waiting');

    const rec = recordOf(waiter.sessionId)!;
    expect(Number.isFinite(rec.queuedAt)).toBe(true);
    expect(rec.queuedAt).toBe(50_000);
    expect(rec.pending[0]!.admittedAt).toBe(50_000);
    expect(rec.queueNotice?.queuedAt).toBe(50_000);

    // Waiter expires cleanly once maxWaitMs elapses instead of surviving forever via NaN subtraction.
    dequeueExecutionCapacity({
      botId: APP, policy: p, bootId: BOOT, now: 56_000,
      allowed: () => true, registered: () => true, canSendFollowup: () => false,
    });
    expect(recordOf(waiter.sessionId)?.phase).toBe('rejected');
    expect(recordOf(waiter.sessionId)?.reason).toBe('capacity_wait_expired');
  });

  it('tolerates non-finite timestamps and background counts in stale reconciliation and closed-record eviction', () => {
    const now = Date.parse('2026-12-20T00:00:00Z');
    const oldMs = now - 30 * 60 * 60_000;
    const oldIso = new Date(oldMs).toISOString();

    const closed = makeSession('ou_closed');
    store.closeSession(closed.sessionId);
    const closedRow = store.getOwnedSession(closed.sessionId)!;
    closedRow.closedAt = oldIso;
    closedRow.lastMessageAt = oldIso;
    closedRow.createdAt = oldIso;
    store.updateSession(closedRow);

    const active = makeSession('ou_active');
    const p = policy({ postTerminalStaleMs: 10_000, postTerminalIdleGraceMs: 1_000 });
    const g = admitExecutionCapacity({ botId: APP, sessionId: active.sessionId, request: makeRequest('a1', now - 20_000), policy: p, bootId: BOOT });
    if (g.kind !== 'dispatch') throw new Error('expected dispatch');
    markExecutionCapacityDispatch(APP, active.sessionId, g.token, 'a1', 1, { ownerEpoch: g.ownerEpoch });
    settleExecutionCapacityTurn(APP, active.sessionId, 'turn:a1', 1, undefined, g.ownerEpoch);

    store.mutateExecutionCapacity(APP, state => {
      state.records[closed.sessionId] = {
        sessionId: closed.sessionId,
        initiator: JSON.stringify([APP, 'ou_closed']),
        phase: 'idle',
        backgroundTasks: 0,
        order: state.nextOrder++,
        pending: [],
        inFlight: [],
        lastProgressAt: Number.NaN,
        reservedAt: oldMs,
        history: [{
          id: 'h1', kind: 'input', turnId: 't1', payload: { content: 'ok' },
          state: 'terminal', admittedAt: oldMs, terminalAt: Number.POSITIVE_INFINITY,
        }],
      };
      const activeRec = state.records[active.sessionId]!;
      activeRec.reservedAt = now - 20_000;
      activeRec.lastProgressAt = Number.NaN;
      activeRec.lastCompletedTurn!.completedAt = now - 20_000;
    });

    const result = reconcileExecutionCapacityStaleSlots({
      botId: APP, policy: p, bootId: BOOT, now,
      inspect: () => ({
        hasLiveWorker: true,
        workerGeneration: 1,
        screenStatus: 'idle',
        lastActivityAt: Number.NaN,
        backgroundTaskCount: Number.NaN,
      }),
    });

    // Poisoned NaN/Infinity timestamps must not block closed-record eviction.
    expect(recordOf(closed.sessionId)).toBeUndefined();
    // Non-finite backgroundTaskCount must not be misread as 0 (H2) or stored as NaN; H3 fires via finite completedAt.
    expect(result.released).toEqual([{ sessionId: active.sessionId, reason: 'post_terminal_stale_timeout' }]);
    expect(recordOf(active.sessionId)?.token).toBeUndefined();
    expect(Number.isNaN(recordOf(active.sessionId)?.backgroundTasks ?? 0)).toBe(false);
  });
});

describe('execution-capacity forceQueue held-slot leak and followup hardening', () => {
  it('keeps active executing phase and avoids queue-slot charge when forceQueue arrives on a held record with inFlight work', () => {
    const p = policy({ defaultPerInitiator: 2, totalPerBot: 2, maxQueuedSessions: 0 });
    const s = makeSession('ou_fq');
    const g = admitExecutionCapacity({ botId: APP, sessionId: s.sessionId, request: makeRequest('fq-1'), policy: p, bootId: BOOT });
    if (g.kind !== 'dispatch') throw new Error('expected dispatch');
    markExecutionCapacityDispatch(APP, s.sessionId, g.token, 'fq-1', 1, { ownerEpoch: g.ownerEpoch });

    const second = admitExecutionCapacity({
      botId: APP, sessionId: s.sessionId, request: makeRequest('fq-2', 10_100),
      policy: p, bootId: BOOT, forceQueue: true,
    });
    expect(second).toEqual({ kind: 'waiting' });
    const rec = recordOf(s.sessionId)!;
    expect(rec.phase).toBe('executing');
    expect(rec.token).toBe(g.token);
    expect(rec.inFlight.map(r => r.id)).toEqual(['fq-1']);
    expect(rec.pending.map(r => r.id)).toEqual(['fq-2']);
  });

  it('releases the held foreground slot when a workerless forceQueue waiting record is evicted in dequeueExecutionCapacity', () => {
    const p = policy({ defaultPerInitiator: 1, totalPerBot: 1, maxWaitMs: 5_000 });
    const s1 = makeSession('ou_s1');
    const s2 = makeSession('ou_s2');

    // s1 holds a slot with empty inFlight (e.g. post-terminal background held) and enters forceQueue waiting.
    const g1 = admitExecutionCapacity({ botId: APP, sessionId: s1.sessionId, request: makeRequest('s1-1', 10_000), policy: p, bootId: BOOT });
    if (g1.kind !== 'dispatch') throw new Error('expected dispatch');
    markExecutionCapacityDispatch(APP, s1.sessionId, g1.token, 's1-1', 1, { ownerEpoch: g1.ownerEpoch });
    settleExecutionCapacityTurn(APP, s1.sessionId, 'turn:s1-1', 1, undefined, g1.ownerEpoch);
    expect(recordOf(s1.sessionId)?.inFlight).toHaveLength(0);

    expect(admitExecutionCapacity({
      botId: APP, sessionId: s1.sessionId, request: makeRequest('s1-replace', 10_000),
      policy: p, bootId: BOOT, forceQueue: true,
    }).kind).toBe('waiting');
    expect(recordOf(s1.sessionId)?.phase).toBe('waiting_for_capacity');
    expect(recordOf(s1.sessionId)?.token).toBe(g1.token);
    expect(recordOf(s1.sessionId)?.queueNotice?.state).toBe('pending');

    // Another session queues behind s1.
    expect(admitExecutionCapacity({
      botId: APP, sessionId: s2.sessionId, request: makeRequest('s2-1', 14_000),
      policy: p, bootId: BOOT,
    }).kind).toBe('waiting');

    // At now=16_000, s1's wait expires (16_000 - 10_000 >= 5_000). Its held slot MUST be released so s2 can run!
    const next = dequeueExecutionCapacity({
      botId: APP, policy: p, bootId: BOOT, now: 16_000,
      allowed: () => true, registered: () => true, canSendFollowup: () => false,
    });
    expect(recordOf(s1.sessionId)?.token).toBeUndefined();
    expect(recordOf(s1.sessionId)?.phase).toBe('rejected');
    expect(recordOf(s1.sessionId)?.reason).toBe('capacity_wait_expired');
    expect(recordOf(s1.sessionId)?.queueNotice?.state).toBe('suppressed');
    expect(next?.sessionId).toBe(s2.sessionId);
    expect(heldCount()).toBe(1);
  });

  it('excludes queued idle replacement leases but counts executing sessions', () => {
    const p = policy({ defaultPerInitiator: 2, totalPerBot: 2, maxColdStartsPerDrain: 10 });
    // s1 is genuinely executing with one in-flight turn.
    const s1 = makeSession('ou_self');
    const g1 = admitExecutionCapacity({ botId: APP, sessionId: s1.sessionId, request: makeRequest('s1'), policy: p, bootId: BOOT });
    if (g1.kind !== 'dispatch') throw new Error('expected s1 dispatch');
    markExecutionCapacityDispatch(APP, s1.sessionId, g1.token, 's1', 1, { ownerEpoch: g1.ownerEpoch });

    // s2 finished its foreground turn (inFlight empty) but retains its lease,
    // then queues a cold replacement while the old worker is gone.
    const s2 = makeSession('ou_other');
    const g2 = admitExecutionCapacity({ botId: APP, sessionId: s2.sessionId, request: makeRequest('s2', 10_100), policy: p, bootId: BOOT });
    if (g2.kind !== 'dispatch') throw new Error('expected s2 dispatch');
    markExecutionCapacityDispatch(APP, s2.sessionId, g2.token, 's2', 1, { ownerEpoch: g2.ownerEpoch });
    settleExecutionCapacityTurn(APP, s2.sessionId, 'turn:s2', 1, undefined, g2.ownerEpoch);
    // Explicitly observe zero background tasks; a "working" frame records the
    // count without releasing the retained lease (idle would release it).
    expect(observeExecutionCapacityScreen(APP, s2.sessionId, 1, 'working', 0, { ownerEpoch: g2.ownerEpoch })).toBe(false);
    expect(recordOf(s2.sessionId)?.backgroundTasks).toBe(0);
    expect(admitExecutionCapacity({
      botId: APP, sessionId: s2.sessionId, request: makeRequest('s2-replace', 10_200),
      policy: p, bootId: BOOT, forceQueue: true,
    }).kind).toBe('waiting');

    // s3 queues behind s2. Only s1 has executing work; s2 is a confirmed-idle lease holder.
    const s3 = makeSession('ou_third');
    expect(admitExecutionCapacity({
      botId: APP, sessionId: s3.sessionId, request: makeRequest('s3', 10_300), policy: p, bootId: BOOT,
    }).kind).toBe('waiting');
    const notice = recordOf(s3.sessionId)?.queueNotice;
    expect(notice?.position).toBe(2);
    expect(notice?.activeCount).toBe(1);
  });

  it('counts a queued lease whose background count is unconfirmed (undefined)', () => {
    const p = policy({ defaultPerInitiator: 2, totalPerBot: 2, maxColdStartsPerDrain: 10 });
    const s1 = makeSession('ou_self');
    const g1 = admitExecutionCapacity({ botId: APP, sessionId: s1.sessionId, request: makeRequest('s1'), policy: p, bootId: BOOT });
    if (g1.kind !== 'dispatch') throw new Error('expected s1 dispatch');
    markExecutionCapacityDispatch(APP, s1.sessionId, g1.token, 's1', 1, { ownerEpoch: g1.ownerEpoch });

    // No terminal background frame: backgroundTasks stays undefined and the
    // lease is retained. That means "unconfirmed", not zero.
    const s2 = makeSession('ou_other');
    const g2 = admitExecutionCapacity({ botId: APP, sessionId: s2.sessionId, request: makeRequest('s2', 10_100), policy: p, bootId: BOOT });
    if (g2.kind !== 'dispatch') throw new Error('expected s2 dispatch');
    markExecutionCapacityDispatch(APP, s2.sessionId, g2.token, 's2', 1, { ownerEpoch: g2.ownerEpoch });
    settleExecutionCapacityTurn(APP, s2.sessionId, 'turn:s2', 1, undefined, g2.ownerEpoch);
    expect(recordOf(s2.sessionId)?.backgroundTasks).toBeUndefined();
    expect(admitExecutionCapacity({
      botId: APP, sessionId: s2.sessionId, request: makeRequest('s2-replace', 10_200),
      policy: p, bootId: BOOT, forceQueue: true,
    }).kind).toBe('waiting');

    const s3 = makeSession('ou_third');
    expect(admitExecutionCapacity({
      botId: APP, sessionId: s3.sessionId, request: makeRequest('s3', 10_300), policy: p, bootId: BOOT,
    }).kind).toBe('waiting');
    const notice = recordOf(s3.sessionId)?.queueNotice;
    expect(notice?.position).toBe(2);
    // s2's background work is unconfirmed, so fail closed and count its lease.
    expect(notice?.activeCount).toBe(2);
  });

  it('counts a held slot with background work after the foreground turn settles', () => {
    const p = policy({ defaultPerInitiator: 1, totalPerBot: 1 });
    const s1 = makeSession('ou_bg');
    const g1 = admitExecutionCapacity({ botId: APP, sessionId: s1.sessionId, request: makeRequest('bg-1'), policy: p, bootId: BOOT });
    if (g1.kind !== 'dispatch') throw new Error('expected bg dispatch');
    markExecutionCapacityDispatch(APP, s1.sessionId, g1.token, 'bg-1', 1, { ownerEpoch: g1.ownerEpoch });
    const settled = settleExecutionCapacityTurnWithOutcome(
      APP, s1.sessionId, 'turn:bg-1', 1, undefined, g1.ownerEpoch, { backgroundTasks: 1 },
    );
    expect(settled.released).toBe(false);
    expect(recordOf(s1.sessionId)?.token).toBe(g1.token);
    expect(recordOf(s1.sessionId)?.backgroundTasks).toBe(1);

    const s2 = makeSession('ou_waiter');
    expect(admitExecutionCapacity({
      botId: APP, sessionId: s2.sessionId, request: makeRequest('bg-waiter', 10_100), policy: p, bootId: BOOT,
    }).kind).toBe('waiting');
    expect(recordOf(s2.sessionId)?.queueNotice?.activeCount).toBe(1);
  });

  it('does not count the queued record own retained lease in activeCount', () => {
    const p = policy({ defaultPerInitiator: 1, totalPerBot: 1, maxColdStartsPerDrain: 10 });
    const s1 = makeSession('ou_self');
    const g1 = admitExecutionCapacity({ botId: APP, sessionId: s1.sessionId, request: makeRequest('self-1'), policy: p, bootId: BOOT });
    if (g1.kind !== 'dispatch') throw new Error('expected self dispatch');
    markExecutionCapacityDispatch(APP, s1.sessionId, g1.token, 'self-1', 1, { ownerEpoch: g1.ownerEpoch });
    settleExecutionCapacityTurn(APP, s1.sessionId, 'turn:self-1', 1, undefined, g1.ownerEpoch);

    expect(admitExecutionCapacity({
      botId: APP, sessionId: s1.sessionId, request: makeRequest('self-replace', 10_100),
      policy: p, bootId: BOOT, forceQueue: true,
    }).kind).toBe('waiting');
    const notice = recordOf(s1.sessionId)?.queueNotice;
    expect(notice?.position).toBe(1);
    expect(notice?.activeCount).toBe(0);
  });

  it('preserves active execution state when evicting pending items on a legacy corrupted held+inFlight waiting record', () => {
    const p = policy({ defaultPerInitiator: 2, totalPerBot: 2, maxWaitMs: 5_000 });
    const s = makeSession('ou_corrupt');
    const g = admitExecutionCapacity({ botId: APP, sessionId: s.sessionId, request: makeRequest('active-1', 10_000), policy: p, bootId: BOOT });
    if (g.kind !== 'dispatch') throw new Error('expected dispatch');
    markExecutionCapacityDispatch(APP, s.sessionId, g.token, 'active-1', 1, { ownerEpoch: g.ownerEpoch });

    // Simulate a legacy pre-fix persisted state where phase was overwritten to waiting_for_capacity while inFlight > 0.
    store.mutateExecutionCapacity(APP, state => {
      const rec = state.records[s.sessionId]!;
      rec.phase = 'waiting_for_capacity';
      rec.queuedAt = 10_000;
      rec.pending.push(makeRequest('stale-pending', 10_000));
      rec.queueNotice = { requestId: 'stale-pending', position: 1, queuedAt: 10_000, uuid: 'u-corrupt', state: 'pending' };
    });

    dequeueExecutionCapacity({
      botId: APP, policy: p, bootId: BOOT, now: 20_000,
      allowed: () => true, registered: () => true, canSendFollowup: () => false,
    });
    const rec = recordOf(s.sessionId)!;
    expect(rec.token).toBe(g.token);
    expect(rec.phase).toBe('executing');
    expect(rec.inFlight.map(r => r.id)).toEqual(['active-1']);
    expect(rec.pending).toEqual([]);
    expect(rec.queueNotice?.state).toBe('suppressed');
    expect(rec.history.at(-1)).toMatchObject({ id: 'stale-pending', outcome: 'rejected', terminalReason: 'capacity_wait_expired' });
  });

  it('does not replace a held lease with attempted inFlight when a legacy waiting record is still within maxWait', () => {
    const p = policy({ defaultPerInitiator: 2, totalPerBot: 2, maxWaitMs: 5_000 });
    const s = makeSession('ou_lease_rotate');
    const g = admitExecutionCapacity({ botId: APP, sessionId: s.sessionId, request: makeRequest('attempted-head', 10_000), policy: p, bootId: BOOT });
    if (g.kind !== 'dispatch') throw new Error('expected dispatch');
    markExecutionCapacityDispatch(APP, s.sessionId, g.token, 'attempted-head', 1, { ownerEpoch: g.ownerEpoch });

    store.mutateExecutionCapacity(APP, state => {
      const rec = state.records[s.sessionId]!;
      rec.phase = 'waiting_for_capacity';
      rec.queuedAt = 10_000;
      rec.pending.push(makeRequest('queued-followup', 10_100));
      rec.queueNotice = { requestId: 'queued-followup', position: 1, queuedAt: 10_100, uuid: 'u-lease', state: 'pending' };
    });

    const next = dequeueExecutionCapacity({
      botId: APP, policy: p, bootId: BOOT, now: 10_500,
      allowed: () => true, registered: () => true, canSendFollowup: () => false,
    });

    expect(next).toBeUndefined();
    const rec = recordOf(s.sessionId)!;
    expect(rec.token).toBe(g.token);
    expect(rec.ownerEpoch).toBe(g.ownerEpoch);
    expect(rec.inFlight.map(request => request.id)).toEqual(['attempted-head']);
    expect(rec.pending.map(request => request.id)).toEqual(['queued-followup']);
  });

  it('iterates past invalid/closed/identity-changed followup candidates to dispatch valid followups and restores phase', () => {
    const p = policy({ defaultPerInitiator: 4, totalPerBot: 4 });
    const sClosed = makeSession('ou_u1');
    const sIdentityChanged = makeSession('ou_u2');
    const sValid = makeSession('ou_u3');

    for (const [s, id, ts] of [
      [sClosed, 'c-0', 10_000],
      [sIdentityChanged, 'i-0', 10_000],
      [sValid, 'v-0', 10_000],
    ] as const) {
      const g = admitExecutionCapacity({ botId: APP, sessionId: s.sessionId, request: makeRequest(id, ts), policy: p, bootId: BOOT });
      if (g.kind !== 'dispatch') throw new Error('expected dispatch');
      markExecutionCapacityDispatch(APP, s.sessionId, g.token, id, 1, { ownerEpoch: g.ownerEpoch });
      // Add followups in admittedAt order: closed (10_100) < identityChanged (10_200) < valid (10_300).
      expect(admitExecutionCapacity({
        botId: APP, sessionId: s.sessionId,
        request: makeRequest(`${id}-fu`, s === sClosed ? 10_100 : s === sIdentityChanged ? 10_200 : 10_300),
        policy: p, bootId: BOOT, forceQueue: true,
      }).kind).toBe('waiting');
    }

    // Close first candidate, tamper creator on second candidate, and put third candidate in waiting_for_capacity with pending notice.
    store.closeSession(sClosed.sessionId);
    const tampered = store.getOwnedSession(sIdentityChanged.sessionId)!;
    tampered.creatorOpenId = 'ou_hijacked';
    store.updateSession(tampered);
    store.mutateExecutionCapacity(APP, state => {
      const rec = state.records[sValid.sessionId]!;
      rec.phase = 'waiting_for_capacity';
      rec.queueNotice = { requestId: 'v-0-fu', position: 1, queuedAt: 10_300, uuid: 'u-valid-fu', state: 'pending' };
    });

    const dispatched = dequeueExecutionCapacity({
      botId: APP, policy: p, bootId: BOOT, now: 10_500,
      allowed: () => true, registered: () => true, canSendFollowup: () => true,
    });

    expect(dispatched?.sessionId).toBe(sValid.sessionId);
    expect(dispatched?.request.id).toBe('v-0-fu');
    expect(recordOf(sValid.sessionId)?.phase).toBe('executing');
    expect(recordOf(sValid.sessionId)?.queueNotice?.state).toBe('suppressed');

    expect(recordOf(sClosed.sessionId)?.pending).toEqual([]);
    expect(recordOf(sClosed.sessionId)?.history.at(-1)).toMatchObject({
      id: 'c-0-fu', outcome: 'cancelled', terminalReason: 'session_closed',
    });

    expect(recordOf(sIdentityChanged.sessionId)?.pending).toEqual([]);
    expect(recordOf(sIdentityChanged.sessionId)?.history.at(-1)).toMatchObject({
      id: 'i-0-fu', outcome: 'rejected', terminalReason: 'creator_identity_changed',
    });
  });
});

describe('execution-capacity screen quarantine and NaN protection', () => {
  it('blocks observeExecutionCapacityScreen from mutating or releasing a reconciliation_required record', () => {
    const p = policy({ defaultPerInitiator: 1, totalPerBot: 1 });
    const s = makeSession('ou_quarantine');
    const g = admitExecutionCapacity({ botId: APP, sessionId: s.sessionId, request: makeRequest('q-1'), policy: p, bootId: BOOT });
    if (g.kind !== 'dispatch') throw new Error('expected dispatch');
    markExecutionCapacitySpawn(APP, s.sessionId, g.token, 3, g.ownerEpoch);
    markExecutionCapacityDispatch(APP, s.sessionId, g.token, 'q-1', 3, { ownerEpoch: g.ownerEpoch });
    observeExecutionCapacityScreen(APP, s.sessionId, 3, 'working', 1, { ownerEpoch: g.ownerEpoch });

    // Quarantine the record without rotating ownerEpoch (e.g. failExecutionCapacityStart after spawn/dispatch).
    failExecutionCapacityStart(APP, s.sessionId, g.token, 'bootstrap_timeout', g.ownerEpoch);
    expect(recordOf(s.sessionId)?.phase).toBe('reconciliation_required');
    const before = structuredClone(recordOf(s.sessionId));

    // Even with matching generation + matching ownerEpoch + mainSettled + idle/0, screen updates must NOT bypass quarantine.
    expect(observeExecutionCapacityScreen(APP, s.sessionId, 3, 'idle', 0, { mainSettled: true, ownerEpoch: g.ownerEpoch })).toBe(false);
    expect(observeExecutionCapacityScreen(APP, s.sessionId, 3, 'working', 0, { ownerEpoch: g.ownerEpoch })).toBe(false);
    expect(recordOf(s.sessionId)).toEqual(before);
    expect(recordOf(s.sessionId)?.token).toBe(g.token);
    expect(recordOf(s.sessionId)?.phase).toBe('reconciliation_required');
  });

  it('rejects non-finite backgroundTasks in observeExecutionCapacityScreen without poisoning the record', () => {
    const p = policy();
    const s = makeSession('ou_nan_bg');
    const g = admitExecutionCapacity({ botId: APP, sessionId: s.sessionId, request: makeRequest('bg-1'), policy: p, bootId: BOOT });
    if (g.kind !== 'dispatch') throw new Error('expected dispatch');
    markExecutionCapacityDispatch(APP, s.sessionId, g.token, 'bg-1', 2, { ownerEpoch: g.ownerEpoch });
    expect(observeExecutionCapacityScreen(APP, s.sessionId, 2, 'working', 1, { ownerEpoch: g.ownerEpoch })).toBe(false);
    const before = structuredClone(recordOf(s.sessionId));

    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(observeExecutionCapacityScreen(APP, s.sessionId, 2, 'working', bad, { ownerEpoch: g.ownerEpoch })).toBe(false);
      expect(observeExecutionCapacityScreen(APP, s.sessionId, 2, 'idle', bad, { mainSettled: true, ownerEpoch: g.ownerEpoch })).toBe(false);
      expect(recordOf(s.sessionId)).toEqual(before);
    }
  });
});

describe('execution-capacity ghost waiting_for_capacity, pending starvation, and recoveryFence cleanup', () => {
  it('transitions empty backing_absent recovery to idle (bg=0) with recoveryFence cleared instead of ghost waiting_for_capacity', () => {
    const p = policy({ defaultPerInitiator: 2, totalPerBot: 2, maxQueuedSessions: 1 });
    const s = makeSession('ou_seeded');
    seedExistingExecutionCapacity(APP, [{ sessionId: s.sessionId, generation: 4, backgroundTasks: 2, pid: 12345, procStart: 'boot:123' }], 'old-boot');

    const snap = executionCapacityRecoveryReceipt(recordOf(s.sessionId)!, store.getOwnedSession(s.sessionId), 'backend-1');
    const fenced = beginExecutionCapacityRecovery(APP, s.sessionId, snap, BOOT)!;
    expect(recordOf(s.sessionId)?.recoveryFence).toBeDefined();

    reconcileExecutionCapacity(APP, s.sessionId, 'absent', BOOT, fenced.token, { receipt: fenced, kind: 'backing_absent' });
    const rec = recordOf(s.sessionId)!;
    expect(rec.token).toBeUndefined();
    expect(rec.phase).toBe('idle');
    expect(rec.backgroundTasks).toBe(0);
    expect(rec.recoveryFence).toBeUndefined();
    expect(rec.spawnAttempted).toBe(false);

    // Tokenless teardown must now succeed instead of failing on a stale recoveryFence.
    expect(releaseExecutionCapacityAfterTeardown(APP, s.sessionId, 4, null)).toBe(false);
    expect(recordOf(s.sessionId)?.phase).toBe('cancelled');
  });

  function setupPtyTerminalReconciliation() {
    const base = Date.parse('2026-01-01T00:00:00Z');
    const row = makeSession('ou_pty_clean');
    Object.assign(row, {
      backendType: 'hc', backendTypeMigratedFrom: 'pty', cliId: 'claude-code',
      agentFrozen: true, workerGeneration: 3, workingDir: dataDir,
      cliConfigDir: join(dataDir, 'claude-profile'), cliSessionId: row.sessionId,
      lastMessageAt: new Date(base).toISOString(), lastCliInputTurnId: 'turn',
      lastTurn: { turnId: 'turn', outcome: 'delivered', at: base + 1000, startedAt: base },
      ordinaryTurnRecovery: { version: 1, logicalTurnId: 'turn', currentTurnId: 'turn', status: 'completed', continuationsStarted: 0 },
    });
    store.updateSession(row);
    seedExistingExecutionCapacity(APP, [{ sessionId: row.sessionId, generation: 3, backgroundTasks: 1, pid: 99999, procStart: 'old:1' }], 'old-boot');

    const jsonlPath = claudeJsonlPathForSession(row.cliSessionId!, dataDir, row.cliConfigDir);
    mkdirSync(dirname(jsonlPath), { recursive: true });
    writeFileSync(jsonlPath, [
      JSON.stringify({ type: 'user', sessionId: row.cliSessionId, timestamp: new Date(base).toISOString(), uuid: 'u1', parentUuid: null, message: { role: 'user', content: 'hi' } }),
      JSON.stringify({ type: 'user', sessionId: row.cliSessionId, timestamp: new Date(base + 100).toISOString(), uuid: 'bg1', parentUuid: 'u1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'bg1', content: 'launched' }] }, toolUseResult: { isAsync: true, agentId: 'agent-1' } }),
      JSON.stringify({ type: 'assistant', sessionId: row.cliSessionId, timestamp: new Date(base + 500).toISOString(), uuid: 'a1', parentUuid: 'bg1', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' } }),
      JSON.stringify({ type: 'queue-operation', sessionId: row.cliSessionId, timestamp: new Date(base + 2000).toISOString(), operation: 'enqueue', content: '<task-notification><task-id>agent-1</task-id><status>killed</status></task-notification>' }),
    ].join('\n') + '\n');

    const snap = executionCapacityRecoveryReceipt(recordOf(row.sessionId)!, store.getOwnedSession(row.sessionId), 'null');
    const fenced = beginExecutionCapacityRecovery(APP, row.sessionId, snap, BOOT)!;
    const proof = proveClaudePtyTerminal(store.getOwnedSession(row.sessionId)!, recordOf(row.sessionId)!);
    expect(proof).toBeDefined();
    return { base, row, fenced, proof: proof! };
  }

  it('clears recoveryFence on exact pty_terminal reconciliation and releases the idle slot', () => {
    const { row, fenced, proof } = setupPtyTerminalReconciliation();
    reconcileExecutionCapacity(APP, row.sessionId, 'absent', BOOT, fenced.token, { receipt: fenced, kind: 'pty_terminal', ptyTerminal: proof });
    const rec = recordOf(row.sessionId)!;
    expect(rec.token).toBeUndefined();
    expect(rec.phase).toBe('idle');
    expect(rec.backgroundTasks).toBe(0);
    expect(rec.recoveryFence).toBeUndefined();
    expect(rec.spawnAttempted).toBe(false);
  });

  it('clears recoveryFence during H5a periodic pty_terminal reprobe', () => {
    const { base, row, proof } = setupPtyTerminalReconciliation();
    const result = reconcileExecutionCapacityStaleSlots({
      botId: APP, policy: policy(), bootId: BOOT, now: base + 3_000,
      inspect: () => ({ hasLiveWorker: false, workerPidGone: true, ptyTerminalProof: proof }),
    });
    expect(result.released).toEqual([{ sessionId: row.sessionId, reason: 'pty_terminal_tasks_reconciled' }]);
    const rec = recordOf(row.sessionId)!;
    expect(rec.token).toBeUndefined();
    expect(rec.phase).toBe('idle');
    expect(rec.backgroundTasks).toBe(0);
    expect(rec.recoveryFence).toBeUndefined();
  });

  it('releases an unspawned slot via rollbackExecutionCapacityPreparedInput even when pending items exist so pending is not starved', () => {
    const p = policy({ defaultPerInitiator: 1, totalPerBot: 1 });
    const s = makeSession('ou_rb');
    const g = admitExecutionCapacity({ botId: APP, sessionId: s.sessionId, request: makeRequest('rb-head', 10_000), policy: p, bootId: BOOT });
    if (g.kind !== 'dispatch') throw new Error('expected dispatch');

    // Second input queues behind the prepared head.
    expect(admitExecutionCapacity({ botId: APP, sessionId: s.sessionId, request: makeRequest('rb-tail', 10_100), policy: p, bootId: BOOT }).kind).toBe('waiting');
    expect(recordOf(s.sessionId)?.spawnAttempted).toBe(false);

    // Roll back the prepared head before any spawn.
    expect(rollbackExecutionCapacityPreparedInput(APP, s.sessionId, g.token, 'rb-head', 'send_failed_pre_spawn', g.ownerEpoch)).toBe(true);
    const rec = recordOf(s.sessionId)!;
    expect(rec.token).toBeUndefined();
    expect(rec.phase).toBe('waiting_for_capacity');
    expect(rec.queuedAt).toBe(10_100);
    expect(rec.pending.map(r => r.id)).toEqual(['rb-tail']);

    // Dequeue immediately promotes rb-tail instead of starving it.
    const next = dequeueExecutionCapacity({
      botId: APP, policy: p, bootId: BOOT, now: 10_200,
      allowed: () => true, registered: () => true, canSendFollowup: () => false,
    });
    expect(next?.sessionId).toBe(s.sessionId);
    expect(next?.request.id).toBe('rb-tail');
  });

  it('moves pending inputs to waiting_for_capacity (not idle) in H5b and clears recoveryFence in H5a non-quarantined recovery', () => {
    const p = policy({ reservedStaleMs: 5_000, reconciliationStaleMs: 5_000 });
    const sH5b = makeSession('ou_h5b');
    const sH5a = makeSession('ou_h5a');

    // H5b: reserved slot with empty inFlight + non-empty pending.
    const gB = admitExecutionCapacity({ botId: APP, sessionId: sH5b.sessionId, request: makeRequest('b-head', 10_000), policy: p, bootId: BOOT });
    if (gB.kind !== 'dispatch') throw new Error('expected dispatch');
    store.mutateExecutionCapacity(APP, state => {
      const rec = state.records[sH5b.sessionId]!;
      rec.inFlight = [];
      rec.pending = [makeRequest('b-pending', 10_050)];
      rec.reservedAt = 10_000;
    });

    // H5a: quarantined fenced record with missing backing and pending input (no attempted inFlight).
    seedExistingExecutionCapacity(APP, [{ sessionId: sH5a.sessionId, generation: 2, backgroundTasks: 0, pid: 77777, procStart: 'old:2' }], 'old-boot');
    store.mutateExecutionCapacity(APP, state => {
      state.records[sH5a.sessionId]!.pending = [makeRequest('a-pending', 10_060)];
    });
    const snapA = executionCapacityRecoveryReceipt(recordOf(sH5a.sessionId)!, store.getOwnedSession(sH5a.sessionId), 'backend-a');
    beginExecutionCapacityRecovery(APP, sH5a.sessionId, snapA, BOOT);
    expect(recordOf(sH5a.sessionId)?.recoveryFence).toBeDefined();

    const res = reconcileExecutionCapacityStaleSlots({
      botId: APP, policy: p, bootId: BOOT, now: 20_000,
      inspect: rec => rec.sessionId === sH5a.sessionId
        ? { hasLiveWorker: false, workerPidGone: true, backingProbe: 'missing' }
        : { hasLiveWorker: false },
    });

    expect(res.released).toHaveLength(2);
    expect(recordOf(sH5b.sessionId)?.token).toBeUndefined();
    expect(recordOf(sH5b.sessionId)?.phase).toBe('waiting_for_capacity');
    expect(recordOf(sH5b.sessionId)?.queuedAt).toBe(10_050);

    expect(recordOf(sH5a.sessionId)?.token).toBeUndefined();
    expect(recordOf(sH5a.sessionId)?.phase).toBe('waiting_for_capacity');
    expect(recordOf(sH5a.sessionId)?.recoveryFence).toBeUndefined();
  });

  it('ignores ghost waiting_for_capacity records with empty pending when enforcing maxQueuedSessions', () => {
    const p = policy({ defaultPerInitiator: 2, totalPerBot: 2, maxQueuedSessions: 1 });
    const blocker = makeSession('ou_blk');
    const sDefer = makeSession('ou_def');
    const ghost = makeSession('ou_ghost');
    const realWaiter = makeSession('ou_real');

    expect(admitExecutionCapacity({ botId: APP, sessionId: blocker.sessionId, request: makeRequest('blk-1'), policy: p, bootId: BOOT }).kind).toBe('dispatch');
    const gDef = admitExecutionCapacity({ botId: APP, sessionId: sDefer.sessionId, request: makeRequest('def-1'), policy: p, bootId: BOOT });
    if (gDef.kind !== 'dispatch') throw new Error('expected dispatch');

    // Seed a legacy ghost waiting_for_capacity record with empty pending.
    store.mutateExecutionCapacity(APP, state => {
      state.records[ghost.sessionId] = {
        sessionId: ghost.sessionId,
        initiator: JSON.stringify([APP, 'ou_ghost']),
        phase: 'waiting_for_capacity',
        order: state.nextOrder++,
        pending: [],
        inFlight: [],
        history: [],
      };
    });

    // With maxQueuedSessions=1, the ghost must NOT block deferExecutionCapacityStart.
    expect(deferExecutionCapacityStart(APP, sDefer.sessionId, { token: gDef.token, ownerEpoch: gDef.ownerEpoch, requestId: 'def-1' }, 10_000, 1_000, 1)).toBe(true);
    // Now 1 real waiter exists (sDefer); with maxQueuedSessions=2, ghost + 1 real waiter must still allow realWaiter.
    const p2 = policy({ defaultPerInitiator: 1, totalPerBot: 1, maxQueuedSessions: 2 });
    expect(admitExecutionCapacity({ botId: APP, sessionId: realWaiter.sessionId, request: makeRequest('real-1'), policy: p2, bootId: BOOT }).kind).toBe('waiting');
  });
});

describe('execution-capacity unclaimed queueNotice lifecycle closure', () => {
  it('suppresses unclaimed pending queueNotice on reserve without altering sent or unknown notices', () => {
    const p = policy({ defaultPerInitiator: 1, totalPerBot: 1 });
    const blocker = makeSession('ou_b');
    const sPending = makeSession('ou_p');
    const sSent = makeSession('ou_s');

    const gb = admitExecutionCapacity({ botId: APP, sessionId: blocker.sessionId, request: makeRequest('b'), policy: p, bootId: BOOT });
    if (gb.kind !== 'dispatch') throw new Error('expected dispatch');
    markExecutionCapacityDispatch(APP, blocker.sessionId, gb.token, 'b', 1, { ownerEpoch: gb.ownerEpoch });

    expect(admitExecutionCapacity({ botId: APP, sessionId: sPending.sessionId, request: makeRequest('p1'), policy: p, bootId: BOOT }).kind).toBe('waiting');
    expect(admitExecutionCapacity({ botId: APP, sessionId: sSent.sessionId, request: makeRequest('s1'), policy: p, bootId: BOOT }).kind).toBe('waiting');

    const claimed = claimExecutionCapacityQueueNotice(APP, sSent.sessionId)!;
    finishExecutionCapacityQueueNotice(APP, sSent.sessionId, claimed.uuid, 'om_sent_1');
    expect(recordOf(sPending.sessionId)?.queueNotice?.state).toBe('pending');
    expect(recordOf(sSent.sessionId)?.queueNotice?.state).toBe('sent');

    // Release blocker, dequeue sPending -> its unclaimed pending notice becomes suppressed.
    settleExecutionCapacityTurn(APP, blocker.sessionId, 'turn:b', 1, undefined, gb.ownerEpoch);
    expect(observeExecutionCapacityScreen(APP, blocker.sessionId, 1, 'idle', 0, { ownerEpoch: gb.ownerEpoch })).toBe(true);
    const next1 = dequeueExecutionCapacity({ botId: APP, policy: p, bootId: BOOT, now: 10_100, allowed: () => true, registered: () => true, canSendFollowup: () => false })!;
    expect(next1.sessionId).toBe(sPending.sessionId);
    expect(recordOf(sPending.sessionId)?.queueNotice?.state).toBe('suppressed');

    // Finish sPending, dequeue sSent -> its already-sent notice stays sent.
    markExecutionCapacityDispatch(APP, sPending.sessionId, next1.token, 'p1', 1, { ownerEpoch: next1.ownerEpoch });
    settleExecutionCapacityTurn(APP, sPending.sessionId, 'turn:p1', 1, undefined, next1.ownerEpoch);
    expect(observeExecutionCapacityScreen(APP, sPending.sessionId, 1, 'idle', 0, { ownerEpoch: next1.ownerEpoch })).toBe(true);
    const next2 = dequeueExecutionCapacity({ botId: APP, policy: p, bootId: BOOT, now: 10_200, allowed: () => true, registered: () => true, canSendFollowup: () => false })!;
    expect(next2.sessionId).toBe(sSent.sessionId);
    expect(recordOf(sSent.sessionId)?.queueNotice?.state).toBe('sent');
    expect(recordOf(sSent.sessionId)?.queueNotice?.messageId).toBe('om_sent_1');
  });

  it('suppresses unclaimed pending queueNotice on teardown and suspend so closed records can be evicted after 24h', () => {
    const p = policy({ defaultPerInitiator: 1, totalPerBot: 1 });
    const blocker = makeSession('ou_blk2');
    const sCancel = makeSession('ou_teardown');
    const sSuspend = makeSession('ou_suspend');

    expect(admitExecutionCapacity({ botId: APP, sessionId: blocker.sessionId, request: makeRequest('blk2'), policy: p, bootId: BOOT }).kind).toBe('dispatch');
    expect(admitExecutionCapacity({ botId: APP, sessionId: sCancel.sessionId, request: makeRequest('td-1'), policy: p, bootId: BOOT }).kind).toBe('waiting');
    expect(recordOf(sCancel.sessionId)?.queueNotice?.state).toBe('pending');
    store.mutateExecutionCapacity(APP, state => {
      state.records[sCancel.sessionId]!.priorQueueNotices = [{
        requestId: 'td-old', position: 1, queuedAt: 10_000, uuid: 'u-old', state: 'pending',
      }];
    });

    // Close and tear down sCancel without ever claiming its queue notices.
    store.closeSession(sCancel.sessionId);
    releaseExecutionCapacityAfterTeardown(APP, sCancel.sessionId, undefined, null);
    flushExecutionCapacityTerminals(APP);
    expect(recordOf(sCancel.sessionId)?.queueNotice?.state).toBe('suppressed');
    expect(recordOf(sCancel.sessionId)?.priorQueueNotices?.map(notice => notice.state)).toEqual(['suppressed']);
    expect(recordOf(sCancel.sessionId)?.phase).toBe('cancelled');

    // After 24h, the closed record is evictable because its unclaimed pending notice was suppressed.
    const future = Date.now() + 30 * 60 * 60_000;
    reconcileExecutionCapacityStaleSlots({ botId: APP, policy: p, bootId: BOOT, now: future, inspect: () => ({ hasLiveWorker: false }) });
    expect(recordOf(sCancel.sessionId)).toBeUndefined();

    // Suspend also suppresses any unclaimed pending queueNotice on a held record.
    store.closeSession(blocker.sessionId);
    releaseExecutionCapacityAfterTeardown(APP, blocker.sessionId, undefined, null);
    const p2 = policy({ defaultPerInitiator: 2, totalPerBot: 2 });
    const gSus = admitExecutionCapacity({ botId: APP, sessionId: sSuspend.sessionId, request: makeRequest('sus-1'), policy: p2, bootId: BOOT });
    if (gSus.kind !== 'dispatch') throw new Error('expected dispatch');
    markExecutionCapacityDispatch(APP, sSuspend.sessionId, gSus.token, 'sus-1', 5, { ownerEpoch: gSus.ownerEpoch });
    store.mutateExecutionCapacity(APP, state => {
      state.records[sSuspend.sessionId]!.queueNotice = {
        requestId: 'sus-old', position: 1, queuedAt: 10_000, uuid: 'u-sus', state: 'pending',
      };
    });
    const receipt = executionCapacityRecoveryReceipt(recordOf(sSuspend.sessionId)!, store.getOwnedSession(sSuspend.sessionId));
    expect(releaseExecutionCapacityAfterSuspend(APP, sSuspend.sessionId, 5, gSus.token, receipt)).toBe(true);
    expect(recordOf(sSuspend.sessionId)?.queueNotice?.state).toBe('suppressed');
  });

  it('suppresses an unknown notice after authoritative teardown so the closed record can be evicted', () => {
    const p = policy({ defaultPerInitiator: 1, totalPerBot: 1 });
    const blocker = makeSession('ou_unknown_blocker');
    const sUnknown = makeSession('ou_unknown_teardown');
    expect(admitExecutionCapacity({ botId: APP, sessionId: blocker.sessionId, request: makeRequest('ub'), policy: p, bootId: BOOT }).kind).toBe('dispatch');
    expect(admitExecutionCapacity({ botId: APP, sessionId: sUnknown.sessionId, request: makeRequest('uw'), policy: p, bootId: BOOT }).kind).toBe('waiting');
    expect(claimExecutionCapacityQueueNotice(APP, sUnknown.sessionId)).toBeDefined();
    expect(recordOf(sUnknown.sessionId)?.queueNotice?.state).toBe('unknown');

    store.closeSession(sUnknown.sessionId);
    releaseExecutionCapacityAfterTeardown(APP, sUnknown.sessionId, undefined, null);
    flushExecutionCapacityTerminals(APP);
    expect(recordOf(sUnknown.sessionId)?.queueNotice?.state).toBe('suppressed');

    const future = Date.now() + 30 * 60 * 60_000;
    reconcileExecutionCapacityStaleSlots({ botId: APP, policy: p, bootId: BOOT, now: future, inspect: () => ({ hasLiveWorker: false }) });
    expect(recordOf(sUnknown.sessionId)).toBeUndefined();
  });
});
