/**
 * Automatic compaction on a bot that posts no live card (disableStreamingCard,
 * noCardChats, a group-join status turn). Every turn marks a live card as
 * pending and only posting that card clears the mark, so without a card the
 * fire-time gate said `stream_card_pending` for the rest of the session.
 *
 * Drives the real daemon snapshot, turn-start marks and 60s sweep.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { autoCompactBlockers } from '../src/core/auto-compact.js';
import {
  applyIdleAutoCompactSetting, noteIdleAutoCompactTurnStarted, runIdleAutoCompactSweep,
} from '../src/core/idle-auto-compact.js';
import { advancePendingStreamingCardTurn } from '../src/core/streaming-card-post-slot.js';
import { CARD_POSTING_SENTINEL, stampIdleSinceAt } from '../src/core/worker-pool.js';
import { __testOnly_autoCompactSnapshot } from '../src/daemon.js';
import { registerBot } from '../src/bot-registry.js';
import type { DaemonSession } from '../src/core/types.js';

vi.mock('../src/services/session-store.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/session-store.js')>(), updateSession: vi.fn(),
}));

const APP = 'cli_idle_compact_card_off';
const CHAT = 'oc_card_off';
const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 23, 1, 0, 0);

function bot(config: Record<string, unknown>): void {
  registerBot({ larkAppId: APP, larkAppSecret: 'secret', cliId: 'claude-code', ...config } as never);
}

function makeDs(): DaemonSession {
  const ds = {
    larkAppId: APP, chatId: CHAT, chatType: 'group', scope: 'thread', workerGeneration: 1,
    session: { sessionId: 'cardoff1-0000-0000-0000-000000000000', chatId: CHAT, status: 'active', cliId: 'claude-code' },
    worker: { killed: false }, workerReady: true, cliReady: true, lastScreenStatus: 'idle',
  } as unknown as DaemonSession;
  applyIdleAutoCompactSetting(ds.session, { enabled: true });
  return ds;
}

/** The two marks beginNewTurn leaves on the session. */
function startTurn(ds: DaemonSession, turnId: string, at: number): void {
  noteIdleAutoCompactTurnStarted(ds, turnId, at);
  advancePendingStreamingCardTurn(ds, turnId);
}
function screen(ds: DaemonSession, status: 'idle' | 'working', at: number): void {
  const prev = ds.lastScreenStatus;
  ds.lastScreenStatus = status;
  stampIdleSinceAt(ds, prev, at);
}
function finishedTurn(ds: DaemonSession): void {
  startTurn(ds, 'om_turn', T0 - 5 * MIN);
  screen(ds, 'working', T0 - 5 * MIN + 1_000);
  screen(ds, 'idle', T0);
}
function sweep(ds: DaemonSession, at: number) {
  vi.setSystemTime(at);
  const compact = vi.fn(() => true);
  runIdleAutoCompactSweep([ds], {
    now: () => at, supported: () => true,
    blockers: d => autoCompactBlockers(__testOnly_autoCompactSnapshot(d)),
    contextTokens: () => 150_000, persist: () => {}, compact, notify: () => {}, log: () => {},
  });
  return compact.mock.calls.length;
}
const blockers = (ds: DaemonSession) => autoCompactBlockers(__testOnly_autoCompactSnapshot(ds));

beforeEach(() => { vi.useFakeTimers({ now: T0, toFake: ['Date'] }); });

describe('automatic compaction when the turn posts no live card', () => {
  it.each([
    ['disableStreamingCard', { disableStreamingCard: true }],
    ['noCardChats', { noCardChats: [CHAT] }],
  ])('compacts on time after a finished turn (%s)', (_label, config) => {
    bot(config);
    const ds = makeDs();
    finishedTurn(ds);
    expect(ds.streamCardPending).toBe(true); // nothing will ever post it
    expect(blockers(ds)).toEqual([]);
    expect(sweep(ds, T0 + 54 * MIN)).toBe(0);
    expect(sweep(ds, T0 + 55 * MIN)).toBe(1);
  });

  it.each([
    ['disableStreamingCard', { disableStreamingCard: true }, { disableStreamingCard: false }],
    ['noCardChats', { noCardChats: [CHAT] }, { noCardChats: [] }],
  ])('enabling cards later does not resurrect a finished cardless turn (%s)', (_label, before, after) => {
    bot(before);
    const ds = makeDs();
    finishedTurn(ds);
    expect(blockers(ds)).toEqual([]);
    bot(after);
    expect(blockers(ds)).toEqual([]);
    expect(sweep(ds, T0 + 55 * MIN)).toBe(1);
  });

  it('a real card POST started after re-enabling still holds the gate', () => {
    bot({ disableStreamingCard: true });
    const ds = makeDs();
    finishedTurn(ds);
    bot({ disableStreamingCard: false });
    ds.streamCardId = CARD_POSTING_SENTINEL;
    expect(blockers(ds)).toEqual(['stream_card_pending']);
    expect(sweep(ds, T0 + 55 * MIN)).toBe(0);
  });

  it('a live card that is still to be posted keeps holding it back', () => {
    bot({});
    const ds = makeDs();
    finishedTurn(ds);
    expect(blockers(ds)).toEqual(['stream_card_pending']);
    expect(sweep(ds, T0 + 55 * MIN)).toBe(0);
    // `/card on` over a card-off bot: this turn does post one.
    bot({ disableStreamingCard: true });
    ds.streamingCardForced = true;
    expect(blockers(ds)).toEqual(['stream_card_pending']);
  });

  it('goes by the turn whose card is pending, not the current one', () => {
    bot({});
    const ds = makeDs();
    finishedTurn(ds);
    ds.groupJoinStatusCard = { turnId: 'om_turn' } as never; // that turn posts no live card
    ds.currentTurnId = 'om_later';
    expect(ds.streamCardPendingTurnId).toBe('om_turn');
    expect(blockers(ds)).toEqual([]);
    ds.currentTurnId = 'om_turn';
    ds.streamCardPendingTurnId = 'om_later';
    expect(blockers(ds)).toEqual(['stream_card_pending']);
  });

  it.each([
    ['card off', { disableStreamingCard: true }],
    ['card already posted', {}],
  ])('never compacts under a turn that was just delivered while the screen still says idle (%s)', (_label, config) => {
    bot(config);
    const ds = makeDs();
    finishedTurn(ds);
    startTurn(ds, 'om_next', T0 + 55 * MIN - 1_000);
    if (!('disableStreamingCard' in config)) ds.streamCardPending = false;
    vi.setSystemTime(T0 + 55 * MIN);
    expect(ds.lastScreenStatus).toBe('idle');
    expect(blockers(ds)).toEqual(['turn_starting']);
    expect(sweep(ds, T0 + 55 * MIN)).toBe(0);
    // It runs for an hour, then a full idle stretch passes: compacted once.
    screen(ds, 'working', T0 + 55 * MIN + 2_000);
    for (let m = 56; m <= 115; m += 1) expect(sweep(ds, T0 + m * MIN)).toBe(0);
    screen(ds, 'idle', T0 + 116 * MIN);
    expect(sweep(ds, T0 + 170 * MIN)).toBe(0);
    expect(sweep(ds, T0 + 171 * MIN)).toBe(1);
  });

  it('a turn that never ran stops holding it back after the grace period', () => {
    bot({ disableStreamingCard: true });
    const ds = makeDs();
    finishedTurn(ds);
    startTurn(ds, 'om_never_ran', T0 + MIN);
    vi.setSystemTime(T0 + 11 * MIN);
    expect(blockers(ds)).toEqual(['turn_starting']);
    vi.setSystemTime(T0 + 11 * MIN + 1);
    expect(blockers(ds)).toEqual([]);
    expect(sweep(ds, T0 + 55 * MIN)).toBe(1);
  });
});
