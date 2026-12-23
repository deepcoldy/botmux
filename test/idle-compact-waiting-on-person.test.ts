/**
 * Idle auto-compact while the session waits for a person: an unanswered ask
 * card, or an authorization that will resume the session. The reply lands in
 * the conversation it was asked in, so that conversation is not compacted under
 * it, and the idle time starts over once the wait is gone. Background tasks are
 * not such a wait (see idleAutoCompactBlockers).
 *
 * Real ask broker, authorization hold, daemon snapshot and 60s sweep.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { autoCompactBlockers } from '../src/core/auto-compact.js';
import {
  applyIdleAutoCompactSetting, noteIdleAutoCompactTurnStarted, runIdleAutoCompactSweep,
} from '../src/core/idle-auto-compact.js';
import { _resetForTest, registerAsk, registerHostAsk, setCanTalkChecker, setCardDispatcher, tryResolveAsk } from '../src/core/ask-broker.js';
import type { PendingAsk } from '../src/core/ask-types.js';
import { stampIdleSinceAt } from '../src/core/worker-pool.js';
import { __testOnly_autoCompactSnapshot } from '../src/daemon.js';
import { registerBot } from '../src/bot-registry.js';
import type { DaemonSession } from '../src/core/types.js';

vi.mock('../src/services/session-store.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/session-store.js')>(), updateSession: vi.fn(),
}));

const APP = 'cli_idle_compact_waiting';
const CHAT = 'oc_waiting';
const SID = 'waiting1-0000-0000-0000-000000000000';
const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 23, 1, 0, 0);
let log: string[];
let saved: DaemonSession['session'] | undefined;

/** A finished turn, idle since T0, its live card (if the bot posts one) posted. */
function idleSession(sessionId = SID): DaemonSession {
  const ds = {
    larkAppId: APP, chatId: CHAT, chatType: 'group', scope: 'thread', workerGeneration: 1,
    session: { sessionId, chatId: CHAT, status: 'active', cliId: 'claude-code' },
    worker: { killed: false }, workerReady: true, cliReady: true, lastScreenStatus: 'idle',
  } as unknown as DaemonSession;
  applyIdleAutoCompactSetting(ds.session, { enabled: true });
  noteIdleAutoCompactTurnStarted(ds, 'om_turn', T0 - 5 * MIN);
  screen(ds, 'working', T0 - 5 * MIN + 1_000);
  screen(ds, 'idle', T0);
  return ds;
}
function screen(ds: DaemonSession, status: 'idle' | 'working', at: number): void {
  const prev = ds.lastScreenStatus;
  ds.lastScreenStatus = status;
  stampIdleSinceAt(ds, prev, at);
}
function sweep(
  ds: DaemonSession,
  at: number,
  persist: (target: DaemonSession) => void = target => { saved = structuredClone(target.session); },
): number {
  vi.setSystemTime(at);
  const compact = vi.fn(() => true);
  runIdleAutoCompactSweep([ds], {
    now: () => at, supported: () => true,
    blockers: d => autoCompactBlockers(__testOnly_autoCompactSnapshot(d)),
    contextTokens: () => 150_000, persist, compact, notify: () => {}, log: line => log.push(line),
  });
  return compact.mock.calls.length;
}
const blockers = (ds: DaemonSession) => autoCompactBlockers(__testOnly_autoCompactSnapshot(ds));
/** A new daemon knows only what was last saved. */
const afterRestart = () => ({ ...idleSession(), session: structuredClone(saved!), idleAutoCompactArm: undefined }) as DaemonSession;
/** Something reads the cache (a keep-alive), so only the wait can hold the compact back. */
const keepWarm = (ds: DaemonSession, at: number) => { ds.lastModelRequestAt = at; };

type Wait = { name: string; blocker: string; begin(ds: DaemonSession): () => void };
const waits: Wait[] = [
  {
    name: 'an unanswered ask', blocker: 'pending_ask',
    begin: ds => {
      let card!: PendingAsk;
      setCardDispatcher({ send: async ask => { card = ask; return { messageId: 'om_card' }; }, onSettle: () => {} });
      void registerHostAsk({
        larkAppId: APP, chatId: CHAT, rootMessageId: 'om_root', sessionId: ds.session.sessionId,
        questions: [{ prompt: 'ship it?', options: [{ key: 'yes', label: 'yes' }], multiSelect: false }],
        originKind: 'host_explicit', requestId: ds.session.sessionId, timeoutMs: 0, // no deadline
      });
      return () => {
        expect(tryResolveAsk({ askId: card.askId, nonce: card.nonce, selected: 'yes', by: 'ou_owner' })).toBe('accepted');
      };
    },
  },
  {
    name: 'an authorization that resumes the turn', blocker: 'awaiting_authorization',
    begin: ds => {
      ds.authorizationContinuationUntil = T0 + 24 * 60 * MIN;
      return () => { ds.authorizationContinuationUntil = undefined; };
    },
  },
];
const cards = [['live cards off', { disableStreamingCard: true }], ['live card posted', {}]] as const;

beforeEach(() => {
  vi.useFakeTimers({ now: T0, toFake: ['Date'] });
  log = [];
  saved = undefined;
  setCanTalkChecker(() => true);
});
afterEach(() => { _resetForTest(); vi.useRealTimers(); });

describe.each(cards)('idle auto-compact while waiting on a person (%s)', (_label, config) => {
  beforeEach(() => { registerBot({ larkAppId: APP, larkAppSecret: 'secret', cliId: 'claude-code', ...config } as never); });

  it.each(waits)('$name holds it back however long it takes, then a full idle time passes first', ({ blocker, begin }) => {
    const ds = idleSession();
    const end = begin(ds);
    expect(autoCompactBlockers(__testOnly_autoCompactSnapshot(ds))).toEqual([blocker]);
    for (let m = 1; m <= 600; m += 1) {
      keepWarm(ds, T0 + m * MIN);
      expect(sweep(ds, T0 + m * MIN)).toBe(0);
    }
    expect(log).toContain(`[idle-compact] waiting1 waiting: not eligible (${blocker}) after 55m idle`);

    end();
    for (let m = 601; m <= 655; m += 1) {
      keepWarm(ds, T0 + m * MIN);
      expect(sweep(ds, T0 + m * MIN)).toBe(0);
    }
    expect(log).toContain('[idle-compact] waiting1 no longer waiting on a person; the idle time starts over');
    expect(sweep(ds, T0 + 656 * MIN)).toBe(1);
  });

  it('two waits: the idle time starts over after the last one', () => {
    const ds = idleSession();
    const endAsk = waits[0]!.begin(ds);
    const endAuth = waits[1]!.begin(ds);
    expect(sweep(ds, T0 + 20 * MIN)).toBe(0);
    endAsk();
    expect(sweep(ds, T0 + 40 * MIN)).toBe(0);
    endAuth();
    for (const m of [50, 60, 104]) { keepWarm(ds, T0 + m * MIN); expect(sweep(ds, T0 + m * MIN)).toBe(0); }
    keepWarm(ds, T0 + 105 * MIN);
    expect(sweep(ds, T0 + 105 * MIN)).toBe(1);
  });

  it('a wait that ends while the daemon is down still starts the idle time over', () => {
    const ds = idleSession();
    const end = waits[1]!.begin(ds);
    expect(sweep(ds, T0 + 50 * MIN)).toBe(0);
    end();
    const restarted = afterRestart();
    keepWarm(restarted, T0 + 54 * MIN);
    expect(sweep(restarted, T0 + 55 * MIN)).toBe(0);
    keepWarm(restarted, T0 + 109 * MIN);
    expect(sweep(restarted, T0 + 109 * MIN)).toBe(0);
    expect(sweep(restarted, T0 + 110 * MIN)).toBe(1);
  });

  it('a wait that ended before the daemon went down is still counted from its end', () => {
    const ds = idleSession();
    const end = waits[1]!.begin(ds);
    expect(sweep(ds, T0 + 10 * MIN)).toBe(0);
    end();
    expect(sweep(ds, T0 + 20 * MIN)).toBe(0);
    const restarted = afterRestart();
    keepWarm(restarted, T0 + 74 * MIN);
    expect(sweep(restarted, T0 + 74 * MIN)).toBe(0);
    expect(sweep(restarted, T0 + 75 * MIN)).toBe(1);
  });

  it('retries a wait-state save that failed before the store rolled back', () => {
    const ds = idleSession();
    waits[1]!.begin(ds);
    let writes = 0;
    expect(sweep(ds, T0 + MIN, () => { writes += 1; throw new Error('loadForWrite failed'); })).toBe(0);
    expect(ds.session.idleAutoCompact!.waitingOnPerson).toBeUndefined();
    expect(sweep(ds, T0 + 2 * MIN, target => { writes += 1; saved = structuredClone(target.session); })).toBe(0);
    expect(writes).toBe(2);
    expect(saved!.idleAutoCompact!.waitingOnPerson).toBe(true);

    // The authorization ended while this daemon was down. The restored durable
    // wait still starts a fresh idle stretch instead of compacting the old one.
    const restarted = afterRestart();
    keepWarm(restarted, T0 + 60 * MIN);
    expect(sweep(restarted, T0 + 60 * MIN)).toBe(0);
    expect(sweep(restarted, T0 + 115 * MIN)).toBe(1);
  });

  it('changing the idle minutes does not forget a wait, running or over', () => {
    const ds = idleSession();
    const end = waits[1]!.begin(ds);
    expect(sweep(ds, T0 + 10 * MIN)).toBe(0);
    applyIdleAutoCompactSetting(ds.session, { enabled: true, minutes: 30 });
    end();
    expect(sweep(ds, T0 + 40 * MIN)).toBe(0);
    applyIdleAutoCompactSetting(ds.session, { enabled: true, minutes: 20 });
    keepWarm(ds, T0 + 59 * MIN);
    expect(sweep(ds, T0 + 59 * MIN)).toBe(0);
    expect(sweep(ds, T0 + 60 * MIN)).toBe(1);
  });

  it('off and back on preserves a wait that began while the feature was enabled', () => {
    const ds = idleSession();
    const end = waits[1]!.begin(ds);
    expect(sweep(ds, T0 + MIN)).toBe(0);
    expect(ds.session.idleAutoCompact!.waitingOnPerson).toBe(true);
    applyIdleAutoCompactSetting(ds.session, { enabled: false });
    expect(ds.session.idleAutoCompact!.waitingOnPerson).toBe(true);
    end();
    applyIdleAutoCompactSetting(ds.session, { enabled: true });
    keepWarm(ds, T0 + 60 * MIN);
    expect(sweep(ds, T0 + 60 * MIN)).toBe(0);
    expect(sweep(ds, T0 + 114 * MIN)).toBe(0);
    expect(sweep(ds, T0 + 115 * MIN)).toBe(1);
  });

  it('an ask with no deadline stops holding it back once someone has sent something else since', () => {
    const ds = idleSession();
    ds.lastHumanMessageAt = T0 - 5 * MIN; // the message that led to the ask
    waits[0]!.begin(ds);
    expect(sweep(ds, T0 + MIN)).toBe(0);
    expect(blockers(ds)).toEqual(['pending_ask']);
    ds.lastHumanMessageAt = T0 + 2 * MIN;
    noteIdleAutoCompactTurnStarted(ds, 'om_next', T0 + 2 * MIN);
    screen(ds, 'working', T0 + 2 * MIN + 1_000);
    expect(sweep(ds, T0 + 3 * MIN)).toBe(0);
    screen(ds, 'idle', T0 + 5 * MIN);
    expect(blockers(ds)).toEqual([]);
    expect(sweep(ds, T0 + 59 * MIN)).toBe(0);
    expect(sweep(ds, T0 + 60 * MIN)).toBe(1);
  });

  it('a later durable human message still releases a no-deadline ask after an ordinary restore', () => {
    const ds = idleSession();
    waits[0]!.begin(ds);
    expect(sweep(ds, T0 + MIN)).toBe(0);
    ds.lastHumanMessageAt = T0 + 2 * MIN;
    ds.session.lastHumanMessageAt = new Date(T0 + 2 * MIN).toISOString();
    expect(sweep(ds, T0 + 3 * MIN)).toBe(0);
    expect(saved!.lastHumanMessageAt).toBe(ds.session.lastHumanMessageAt);

    // restoreActiveSessions rebuilds the runtime-only numeric field as absent;
    // the durable Session timestamp survives and must carry the same decision.
    const restarted = afterRestart();
    expect(restarted.lastHumanMessageAt).toBeUndefined();
    expect(blockers(restarted)).toEqual([]);
  });

  it('an ask with no deadline stops holding it back after a day', () => {
    const ds = idleSession();
    waits[0]!.begin(ds);
    expect(sweep(ds, T0 + 24 * 60 * MIN - 1)).toBe(0);
    expect(blockers(ds)).toEqual(['pending_ask']);
    expect(sweep(ds, T0 + 24 * 60 * MIN)).toBe(0);
    expect(blockers(ds)).toEqual([]);
    keepWarm(ds, T0 + 25 * 60 * MIN);
    expect(sweep(ds, T0 + 25 * 60 * MIN)).toBe(1);
  });

  it('an ask with a deadline holds it back until answered or expired, whatever else is said', () => {
    const ds = idleSession();
    setCardDispatcher({ send: async () => ({ messageId: 'om_card' }), onSettle: () => {} });
    void registerAsk({
      larkAppId: APP, chatId: CHAT, rootMessageId: 'om_root', sessionId: ds.session.sessionId, timeoutMs: 60 * MIN,
      questions: [{ prompt: 'ship it?', options: [{ key: 'yes', label: 'yes' }], multiSelect: false }],
    });
    ds.lastHumanMessageAt = T0 + 2 * MIN;
    expect(blockers(ds)).toEqual(['pending_ask']);
  });

  it('a deadline ask whose deadline passed no longer holds even before the broker settles it', () => {
    // Date is faked but timers are real, so the 60m timeout has not fired; the
    // ask is still listed as pending while its absolute deadline is in the past.
    const ds = idleSession();
    setCardDispatcher({ send: async () => ({ messageId: 'om_card' }), onSettle: () => {} });
    void registerAsk({
      larkAppId: APP, chatId: CHAT, rootMessageId: 'om_root', sessionId: ds.session.sessionId, timeoutMs: 60 * MIN,
      questions: [{ prompt: 'ship it?', options: [{ key: 'yes', label: 'yes' }], multiSelect: false }],
    });
    expect(blockers(ds)).toEqual(['pending_ask']);
    vi.setSystemTime(T0 + 61 * MIN);
    expect(blockers(ds)).toEqual([]);
  });

  it('another session\'s waits and background tasks do not hold it back', () => {
    const ds = idleSession();
    const other = idleSession('other001-0000-0000-0000-000000000000');
    for (const wait of waits) wait.begin(other);
    ds.backgroundTaskCount = 2;
    expect(sweep(ds, T0 + 54 * MIN)).toBe(0);
    expect(sweep(ds, T0 + 55 * MIN)).toBe(1);
  });

  it('an expired authorization no longer counts', () => {
    const ds = idleSession();
    ds.authorizationContinuationUntil = T0 + 10 * MIN;
    expect(sweep(ds, T0 + 9 * MIN)).toBe(0);
    expect(autoCompactBlockers(__testOnly_autoCompactSnapshot(ds))).toEqual(['awaiting_authorization']);
    expect(sweep(ds, T0 + 10 * MIN)).toBe(0);
    expect(autoCompactBlockers(__testOnly_autoCompactSnapshot(ds))).toEqual([]);
  });
});
