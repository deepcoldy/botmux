import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stat } from 'node:fs/promises';
import { config } from '../src/config.js';
import { getBot } from '../src/bot-registry.js';
import {
  __testOnlyClearSettledReplyCardProcessTimers, settleTurnReplyCardTerminal, sweepSettledReplyCardProcess,
} from '../src/core/turn-reply-card.js';
import { deleteMessage, updateMessage } from '../src/im/lark/client.js';
import { TurnReplyCardStore, type TurnReplyCardTransport } from '../src/services/turn-reply-card.js';
import { buildTurnReplyCard } from '../src/im/lark/turn-reply-card.js';
import { buildCanonicalFinalReplyCard } from '../src/im/lark/md-card.js';

vi.mock('../src/config.js', () => ({ config: { session: { dataDir: '' } } }));
vi.mock('../src/core/cost-calculator.js', () => ({ getSessionUsageSnapshot: vi.fn(() => ({ context: null, tokens: null })) }));
vi.mock('../src/im/lark/card-handler.js', () => ({ resolveCardOperatorUnionId: vi.fn() }));
vi.mock('../src/bot-registry.js', () => ({ getBot: vi.fn(), normalizeUsageDisplay: () => 'off' }));
vi.mock('../src/im/lark/client.js', () => ({
  updateMessage: vi.fn(async () => {}), deleteMessage: vi.fn(async () => true), uploadFile: vi.fn(),
  MessageWithdrawnError: class extends Error {},
}));
vi.mock('../src/i18n/index.js', () => ({ localeForBot: () => 'zh', t: (key: string) => key }));
vi.mock('../src/services/group-context-runtime.js', () => ({ observePublishedGroupMessage: vi.fn() }));

const key = { larkAppId: 'app_settle_rt', sessionId: 'session_rt', turnId: 'om_rt' };
const input = { mode: 'unified' as const, chatId: 'oc_rt', rootId: 'om_root' };
const DELAY = 60_000;
const NOW = 1_000_000_000;
const answer = '运行时答复';

async function yieldIO() { for (let i = 0; i < 10; i++) await stat(tmpdir()); }
async function drain<T>(p: Promise<T>): Promise<T> {
  let done = false; const watched = p.finally(() => { done = true; });
  for (let i = 0; i < 300 && !done; i++) { await yieldIO(); await vi.advanceTimersByTimeAsync(50); }
  if (!done) throw new Error('clock drain timed out');
  return watched;
}

describe('settledReplyCardProcess scheduling and restart catch-up', () => {
  let dir: string; let store: TurnReplyCardStore; let io: TurnReplyCardTransport; let bot: any;
  const ds: any = {
    larkAppId: key.larkAppId, chatId: input.chatId, chatType: 'p2p', rootMessageId: input.rootId,
    session: { sessionId: key.sessionId, status: 'active', rootMessageId: input.rootId },
  };
  const setMode = (mode?: string, delay: number | undefined = DELAY, recallDelay: number | undefined = delay) => {
    bot.config.settledReplyCardProcess = mode; bot.config.settledReplyCardProcessDelayMs = delay;
    bot.config.settledReplyCardRecallDelayMs = recallDelay;
  };
  const terminal = (outputDisposition?: 'nothing_to_send') => drain(settleTurnReplyCardTerminal(
    ds, { turnId: key.turnId, status: 'completed', durationMs: 123, completedAtMs: Date.now(), ...(outputDisposition ? { outputDisposition } : {}) },
    async () => { throw Error('must patch existing card'); }, () => true));
  const withProcess = async () => {
    await store.update(key, { kind: 'tools', tools: [{ id: 't1', name: 'Bash', subject: 'ls', completed: true }],
      activity: [{ kind: 'thinking', id: 'th', text: '先看目录' }, { kind: 'tool', id: 't1' }] }, io);
  };
  const hasPanel = (card: string) => JSON.parse(card).body.elements.some((e: any) => e.element_id === 'botmux_turn_process');

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] }); vi.setSystemTime(NOW);
    dir = mkdtempSync('/tmp/botmux-settle-rt-'); config.session.dataDir = dir;
    store = new TurnReplyCardStore(dir);
    bot = { config: { apiOnly: false, larkAppId: key.larkAppId, replyCardMode: 'unified', cliId: 'claude-code' } };
    vi.mocked(getBot).mockReturnValue(bot);
    vi.mocked(updateMessage).mockReset(); vi.mocked(updateMessage).mockResolvedValue(undefined as any);
    vi.mocked(deleteMessage).mockReset(); vi.mocked(deleteMessage).mockResolvedValue(true);
    io = {
      render: r => buildTurnReplyCard(r, { canStop: true, showProcess: true, showToolResults: true }),
      beforeEffect: () => {}, isWithdrawn: () => false, send: async () => 'om_existing', patch: async () => {},
    };
    await store.prepare(key, input); await store.update(key, { kind: 'start' }, io);
    await withProcess();
  });
  afterEach(() => {
    __testOnlyClearSettledReplyCardProcessTimers();
    vi.restoreAllMocks(); vi.useRealTimers(); rmSync(dir, { recursive: true, force: true });
  });

  it('default keep never schedules anything', async () => {
    await store.update(key, { kind: 'final', text: answer, card: buildCanonicalFinalReplyCard({ markdown: answer }), source: 'explicit' }, io);
    await terminal();
    vi.mocked(updateMessage).mockClear();
    await vi.advanceTimersByTimeAsync(48 * 3_600_000);
    expect(updateMessage).not.toHaveBeenCalled(); expect(deleteMessage).not.toHaveBeenCalled();
  });

  it('strip redraws the card without the process panel after the delay', async () => {
    setMode('strip');
    await store.update(key, { kind: 'final', text: answer, card: buildCanonicalFinalReplyCard({ markdown: answer }), source: 'explicit' }, io);
    await terminal();
    vi.mocked(updateMessage).mockClear();
    await vi.advanceTimersByTimeAsync(DELAY - 1_000);
    expect(updateMessage).not.toHaveBeenCalled();
    await drain(vi.advanceTimersByTimeAsync(2_000));
    expect(updateMessage).toHaveBeenCalledTimes(1);
    const card = vi.mocked(updateMessage).mock.calls[0][2] as string;
    expect(hasPanel(card)).toBe(false); expect(card).toContain(answer);
    expect(deleteMessage).not.toHaveBeenCalled();
    expect(store.read(key)).toMatchObject({ processSettled: 'stripped' });
  });

  it('recall withdraws a card whose answer was sent as its own message', async () => {
    setMode('recall');
    await store.noteExternalFinal(key, input.chatId);
    await terminal();
    await vi.advanceTimersByTimeAsync(DELAY - 1_000);
    expect(deleteMessage).not.toHaveBeenCalled();
    await drain(vi.advanceTimersByTimeAsync(2_000));
    expect(deleteMessage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deleteMessage).mock.calls[0].slice(0, 2)).toEqual([key.larkAppId, 'om_existing']);
    expect(store.read(key)).toMatchObject({ withdrawn: true, processSettled: 'recalled' });
  });

  it('recall withdraws the status card of a turn that sent nothing', async () => {
    setMode('recall');
    await terminal('nothing_to_send');
    await drain(vi.advanceTimersByTimeAsync(DELAY + 1_000));
    expect(deleteMessage).toHaveBeenCalledTimes(1);
    expect(store.read(key)).toMatchObject({ silentTurn: true, withdrawn: true });
  });

  it('recall keeps a card that holds the answer, only strips it', async () => {
    setMode('recall');
    await store.update(key, { kind: 'final', text: answer, card: buildCanonicalFinalReplyCard({ markdown: answer }), source: 'explicit' }, io);
    await terminal();
    vi.mocked(updateMessage).mockClear();
    await drain(vi.advanceTimersByTimeAsync(DELAY + 1_000));
    expect(deleteMessage).not.toHaveBeenCalled();
    expect(updateMessage).toHaveBeenCalledTimes(1);
  });

  it('does not schedule a failed turn', async () => {
    setMode('recall');
    await drain(settleTurnReplyCardTerminal(ds, { turnId: key.turnId, status: 'failed', durationMs: 5 },
      async () => { throw Error('must patch existing card'); }, () => true));
    vi.mocked(updateMessage).mockClear();
    await drain(vi.advanceTimersByTimeAsync(DELAY * 3));
    expect(deleteMessage).not.toHaveBeenCalled(); expect(updateMessage).not.toHaveBeenCalled();
  });

  it('re-reads the setting when the timer fires', async () => {
    setMode('recall');
    await terminal('nothing_to_send');
    setMode(undefined);
    await drain(vi.advanceTimersByTimeAsync(DELAY + 1_000));
    expect(deleteMessage).not.toHaveBeenCalled();
    expect(store.read(key)!.processSettled).toBeUndefined();
  });

  it('recalls an answerless card after the short recall delay, well before the normal delay', async () => {
    setMode('recall', DELAY, 5_000);
    await terminal('nothing_to_send');
    await drain(vi.advanceTimersByTimeAsync(5_000 + 1_000));
    expect(deleteMessage).toHaveBeenCalledTimes(1);
  });

  it('defaults the recall delay to 10 seconds', async () => {
    setMode('recall'); bot.config.settledReplyCardRecallDelayMs = undefined;
    await terminal('nothing_to_send');
    await drain(vi.advanceTimersByTimeAsync(9_000));
    expect(deleteMessage).not.toHaveBeenCalled();
    await drain(vi.advanceTimersByTimeAsync(2_000));
    expect(deleteMessage).toHaveBeenCalledTimes(1);
  });

  it('does not strip early when an answer lands before the short recall delay fires', async () => {
    setMode('recall', DELAY, 5_000);
    await terminal('nothing_to_send');
    await store.update(key, { kind: 'final', text: answer, card: buildCanonicalFinalReplyCard({ markdown: answer }), source: 'explicit' }, io);
    await drain(vi.advanceTimersByTimeAsync(5_000 + 1_000));
    expect(deleteMessage).not.toHaveBeenCalled();
    expect(store.read(key)!.processSettled).toBeUndefined();
    await drain(vi.advanceTimersByTimeAsync(DELAY));
    expect(deleteMessage).not.toHaveBeenCalled();
    expect(store.read(key)!.processSettled).toBe('stripped');
  });

  describe('after a daemon restart', () => {
    const finishedAgo = async (ageMs: number) => {
      await store.update(key, { kind: 'terminal', phase: 'completed', silent: true, completedAtMs: NOW - ageMs }, io);
      __testOnlyClearSettledReplyCardProcessTimers();
    };
    it('settles a card whose delay already passed', async () => {
      setMode('recall'); await finishedAgo(DELAY + 5_000);
      await drain(sweepSettledReplyCardProcess(key.larkAppId));
      expect(deleteMessage).toHaveBeenCalledTimes(1);
    });
    it('re-arms a card for its remaining delay', async () => {
      setMode('recall'); await finishedAgo(DELAY - 20_000);
      await drain(sweepSettledReplyCardProcess(key.larkAppId));
      expect(deleteMessage).not.toHaveBeenCalled();
      await drain(vi.advanceTimersByTimeAsync(21_000));
      expect(deleteMessage).toHaveBeenCalledTimes(1);
    });
    it('re-arms a not-yet-due card even when the delay is longer than the catch-up window', async () => {
      setMode('recall', 48 * 3_600_000); await finishedAgo(25 * 3_600_000);
      await drain(sweepSettledReplyCardProcess(key.larkAppId));
      expect(deleteMessage).not.toHaveBeenCalled();
      await drain(vi.advanceTimersByTimeAsync(23 * 3_600_000 + 1_000));
      expect(deleteMessage).toHaveBeenCalledTimes(1);
    });
    it('skips cards that finished more than a day ago and does nothing under keep', async () => {
      setMode('recall'); await finishedAgo(25 * 3_600_000);
      await drain(sweepSettledReplyCardProcess(key.larkAppId));
      await drain(vi.advanceTimersByTimeAsync(DELAY * 2));
      expect(deleteMessage).not.toHaveBeenCalled();
      setMode(undefined);
      await finishedAgo(DELAY + 5_000);
      await drain(sweepSettledReplyCardProcess(key.larkAppId));
      expect(deleteMessage).not.toHaveBeenCalled();
    });
  });
});
