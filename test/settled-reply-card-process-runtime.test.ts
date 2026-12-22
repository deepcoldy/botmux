import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stat } from 'node:fs/promises';
import { config } from '../src/config.js';
import { getBot } from '../src/bot-registry.js';
import {
  __testOnlyClearSettledReplyCardProcessTimers, __testOnlySettledReplyCardProcessInFlight,
  runSettledReplyCardProcess, scheduleSettledReplyCardProcess, settleTurnReplyCardTerminal, sweepSettledReplyCardProcess,
} from '../src/core/turn-reply-card.js';
import { OncallGroupStore } from '../src/services/oncall-group-store.js';
import { OncallPrivateIntakeStore } from '../src/services/oncall-private-intake.js';
import { withFileLock } from '../src/utils/file-lock.js';
import { deleteMessage, updateMessage } from '../src/im/lark/client.js';
import { TurnReplyCardStore, type TurnReplyCardTransport } from '../src/services/turn-reply-card.js';
import { buildTurnReplyCard } from '../src/im/lark/turn-reply-card.js';
import { buildCanonicalFinalReplyCard } from '../src/im/lark/md-card.js';
import { replyFooterPresentation } from '../src/services/reply-card-render.js';

vi.mock('../src/config.js', () => ({ config: { session: { dataDir: '' } } }));
vi.mock('../src/core/cost-calculator.js', () => ({ getSessionUsageSnapshot: vi.fn(() => ({ context: null, tokens: null })) }));
vi.mock('../src/im/lark/card-handler.js', () => ({ resolveCardOperatorUnionId: vi.fn() }));
vi.mock('../src/bot-registry.js', () => ({ normalizeCostDisplay: () => 'off', resolveCostDisplay: () => 'off', DEFAULT_COST_DISPLAY: 'off', getBot: vi.fn(), normalizeUsageDisplay: () => 'off' }));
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

const realSetTimeout = globalThis.setTimeout;
async function yieldIO() { for (let i = 0; i < 10; i++) await stat(tmpdir()); }
// 定时器回调不等 settle 跑完（fire-and-forget），所以除了等 p 本身，还要等到点触发的 settle 全部落定。
// 高负载下 Bun I/O 线程池可能短时落后于热 dentry 缓存的 stat(tmpdir())：
// 前 40 轮保持零真实睡眠快路径，之后穿插真实 5ms 让渡并按真实墙钟上界（15s）收敛，
// 避免 300 轮紧循环在几十毫秒内耗尽并误报 clock drain timed out（#5854）。
async function drain<T>(p: Promise<T>): Promise<T> {
  let done = false; const watched = p.finally(() => { done = true; });
  const settled = () => done && __testOnlySettledReplyCardProcessInFlight() === 0;
  const startedAt = performance.now();
  const maxWallMs = 15_000;
  let iterations = 0;
  for (; iterations < 2_000 && !settled(); iterations++) {
    await yieldIO();
    await vi.advanceTimersByTimeAsync(50);
    if (settled()) break;
    if (iterations >= 40) {
      if (performance.now() - startedAt >= maxWallMs) break;
      await new Promise<void>(resolve => realSetTimeout(resolve, 5));
    }
  }
  if (!settled()) {
    throw new Error(
      `clock drain timed out (done=${done}, inFlight=${__testOnlySettledReplyCardProcessInFlight()}, ` +
      `iterations=${iterations}, elapsedMs=${Math.round(performance.now() - startedAt)})`,
    );
  }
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

  it('does not read Oncall stores on the default keep paths', async () => {
    setMode(undefined);
    await store.update(key, { kind: 'terminal', phase: 'completed', completedAtMs: Date.now() }, io);
    const request = vi.spyOn(OncallGroupStore.prototype, 'getRequest');
    const intake = vi.spyOn(OncallPrivateIntakeStore.prototype, 'find');
    scheduleSettledReplyCardProcess(key, store.read(key)!);
    expect(await runSettledReplyCardProcess(key)).toBeUndefined();
    await sweepSettledReplyCardProcess(key.larkAppId);
    expect(request).not.toHaveBeenCalled(); expect(intake).not.toHaveBeenCalled();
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

  it('strip does not reintroduce the session name on a cross-topic card', async () => {
    const NAME = '跨话题会话名';
    bot.config.replyFooterSession = true;
    setMode('strip');
    const named = buildCanonicalFinalReplyCard({ brand: '', markdown: answer,
      presentation: replyFooterPresentation({ replyFooterSession: true }, key.sessionId, NAME) });
    await store.update(key, { kind: 'final', text: answer, card: named, source: 'explicit' }, io);
    const record = store.read(key)!;
    record.deliveredTarget = { mode: 'quote', rootMessageId: 'om_other_topic_msg' };
    writeFileSync(join(store.directory, `${store.id(key)}.json`), JSON.stringify(record));
    await terminal();
    vi.mocked(updateMessage).mockClear();
    await drain(vi.advanceTimersByTimeAsync(DELAY + 1_000));
    expect(updateMessage).toHaveBeenCalledTimes(1);
    const card = vi.mocked(updateMessage).mock.calls[0][2] as string;
    expect(card).not.toContain(NAME);
    expect(card).toContain('sid: session_');
    expect(hasPanel(card)).toBe(false);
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

  it('does not strip at the short recall point when a late answer lands while the settle waits on the store lock', async () => {
    setMode('recall', DELAY, 5_000);
    await terminal('nothing_to_send');
    // 先算出晚到答复落盘后的记录，再把磁盘还原成「还没有答复」，用来在持锁期间原样写入。
    const file = (store as any).path(key) as string;
    const before = readFileSync(file, 'utf8');
    await store.update(key, { kind: 'final', text: answer, card: buildCanonicalFinalReplyCard({ markdown: answer }), source: 'explicit' }, io);
    const after = readFileSync(file, 'utf8');
    writeFileSync(file, before);
    vi.mocked(updateMessage).mockClear();
    // 晚到答复持有存储锁、尚未落盘时，短延迟到点：settle 只能排在锁后面等；之后答复落盘、放锁。
    // 持锁期间由回调自行推进假时钟，放锁后再 drain，避免外层 drain 并发抢推假时钟导致锁等待提前超时。
    await withFileLock(file, async () => {
      await vi.advanceTimersByTimeAsync(5_000 + 1_000);
      for (let i = 0; i < 20; i++) { await yieldIO(); await vi.advanceTimersByTimeAsync(50); }
      expect(__testOnlySettledReplyCardProcessInFlight()).toBe(1);
      writeFileSync(file, after);
    });
    await drain(Promise.resolve());
    expect(deleteMessage).not.toHaveBeenCalled(); expect(updateMessage).not.toHaveBeenCalled();
    expect(store.read(key)!.processSettled).toBeUndefined();
    await drain(vi.advanceTimersByTimeAsync(DELAY));
    expect(deleteMessage).not.toHaveBeenCalled();
    expect(store.read(key)!.processSettled).toBe('stripped');
  });

  const handOffToHuman = () => {
    const source = { appId: key.larkAppId, sessionId: key.sessionId, chatId: input.chatId, messageId: 'om_existing', questionId: key.turnId, answer: '' };
    const oncall = new OncallGroupStore(dir); oncall.registerTurn(key.larkAppId, key.sessionId, key.turnId); oncall.recordSource(source);
    oncall.claim(source); oncall.finish(source, { status: 'succeeded', openChatId: 'oc_human' }, oncall.getRequest(source)!.attemptId);
  };

  it.each(['keep', 'oncall'] as const)('honors %s while the fired recall waits for the store lock', async change => {
    setMode('recall', DELAY, 5_000);
    await store.update(key, { kind: 'terminal', phase: 'completed', silent: true, completedAtMs: Date.now() }, io);
    const file = (store as any).path(key) as string;
    let settling!: Promise<unknown>;
    await drain(withFileLock(file, async () => {
      settling = runSettledReplyCardProcess(key, 'recall');
      await yieldIO();
      if (change === 'keep') setMode(undefined);
      else bot.config.oncallGroup = { enabled: true, chatIds: [input.chatId] };
    }));
    expect(await drain(settling)).toBeUndefined();
    expect(deleteMessage).not.toHaveBeenCalled(); expect(updateMessage).not.toHaveBeenCalled();
    expect(store.read(key)?.processSettled).toBeUndefined();
  });

  it('re-checks a handoff that succeeds inside the beforeEffect window', async () => {
    setMode('recall');
    await store.update(key, { kind: 'terminal', phase: 'completed', silent: true, completedAtMs: Date.now() }, io);
    let armed = true;
    Object.defineProperty(bot.config, 'apiOnly', { configurable: true, get: () => {
      if (armed) { armed = false; handOffToHuman(); }
      return false;
    } });
    expect(await runSettledReplyCardProcess(key, 'recall')).toBeUndefined();
    expect(armed).toBe(false);
    expect(deleteMessage).not.toHaveBeenCalled(); expect(updateMessage).not.toHaveBeenCalled();
    expect(store.read(key)?.processSettled).toBeUndefined();
  });

  it('skips an active private Oncall intake without a group handoff request', async () => {
    setMode('recall');
    bot.config.oncallGroup = { enabled: true, chatIds: ['oc_group'] };
    new OncallPrivateIntakeStore(dir).record({
      appId: key.larkAppId, groupChatId: 'oc_group', groupMessageId: 'om_group',
      chatId: input.chatId, rootMessageId: input.rootId, ownerOpenId: 'ou_owner', createdAtMs: Date.now(),
    });
    await store.update(key, { kind: 'terminal', phase: 'completed', silent: true, completedAtMs: Date.now() }, io);
    expect(await runSettledReplyCardProcess(key)).toBeUndefined();
    expect(deleteMessage).not.toHaveBeenCalled(); expect(updateMessage).not.toHaveBeenCalled();
    expect(store.read(key)?.processSettled).toBeUndefined();
  });

  it('fails closed when Oncall state is unreadable', async () => {
    setMode('strip');
    await store.update(key, { kind: 'final', text: answer,
      card: buildCanonicalFinalReplyCard({ markdown: answer }), source: 'explicit' }, io);
    await store.update(key, { kind: 'terminal', phase: 'completed', completedAtMs: Date.now() }, io);
    vi.spyOn(OncallGroupStore.prototype, 'getRequest').mockImplementation(() => { throw new Error('corrupt oncall state'); });
    vi.mocked(updateMessage).mockClear();
    expect(await runSettledReplyCardProcess(key)).toBeUndefined();
    expect(updateMessage).not.toHaveBeenCalled(); expect(deleteMessage).not.toHaveBeenCalled();
    expect(store.read(key)?.processSettled).toBeUndefined();
  });

  it('does not recall the card of a turn handed to a human Oncall group', async () => {
    setMode('recall');
    handOffToHuman();
    await terminal('nothing_to_send');
    await drain(vi.advanceTimersByTimeAsync(DELAY * 2));
    await drain(sweepSettledReplyCardProcess(key.larkAppId));
    expect(deleteMessage).not.toHaveBeenCalled();
    expect(store.read(key)!.processSettled).toBeUndefined();
  });

  it('re-checks the Oncall hand-off under the store lock, not before waiting for it', async () => {
    setMode('strip');
    await store.update(key, { kind: 'final', text: answer, card: buildCanonicalFinalReplyCard({ markdown: answer }), source: 'explicit' }, io);
    await terminal();
    vi.mocked(updateMessage).mockClear();
    const file = (store as any).path(key) as string;
    // 到点时卡还没转交人工；settle 排在锁后面等的时候，转交成功落盘。
    await withFileLock(file, async () => {
      await vi.advanceTimersByTimeAsync(DELAY + 1_000);
      for (let i = 0; i < 20; i++) { await yieldIO(); await vi.advanceTimersByTimeAsync(50); }
      expect(__testOnlySettledReplyCardProcessInFlight()).toBe(1);
      handOffToHuman();
    });
    await drain(Promise.resolve());
    expect(updateMessage).not.toHaveBeenCalled();
    expect(store.read(key)!.processSettled).toBeUndefined();
  });

  it('leaves a card alone once its turn was handed to a human Oncall group, even after the group is unlisted', async () => {
    setMode('strip');
    handOffToHuman();
    await store.update(key, { kind: 'final', text: answer, card: buildCanonicalFinalReplyCard({ markdown: answer }), source: 'explicit' }, io);
    await terminal();
    vi.mocked(updateMessage).mockClear();
    await drain(vi.advanceTimersByTimeAsync(DELAY * 2));
    await drain(sweepSettledReplyCardProcess(key.larkAppId));
    expect(updateMessage).not.toHaveBeenCalled(); expect(deleteMessage).not.toHaveBeenCalled();
    expect(store.read(key)!.processSettled).toBeUndefined();
  });

  describe('after a daemon restart', () => {
    const finishedAgo = async (ageMs: number) => {
      await store.update(key, { kind: 'terminal', phase: 'completed', silent: true, completedAtMs: NOW - ageMs }, io);
      __testOnlyClearSettledReplyCardProcessTimers();
    };
    it('defers an overdue recall when a late final lands during catch-up lock waiting', async () => {
      setMode('recall', DELAY, 5_000); await finishedAgo(6_000);
      const file = (store as any).path(key) as string;
      const before = readFileSync(file, 'utf8');
      await store.update(key, { kind: 'final', text: answer,
        card: buildCanonicalFinalReplyCard({ markdown: answer }), source: 'explicit' }, io);
      const after = readFileSync(file, 'utf8');
      writeFileSync(file, before);
      vi.mocked(updateMessage).mockClear();
      let sweeping!: Promise<void>;
      await withFileLock(file, async () => {
        sweeping = sweepSettledReplyCardProcess(key.larkAppId);
        await yieldIO();
        writeFileSync(file, after);
      });
      await drain(sweeping);
      expect(store.read(key)?.processSettled).toBeUndefined();
      expect(updateMessage).not.toHaveBeenCalled(); expect(deleteMessage).not.toHaveBeenCalled();
      await drain(vi.advanceTimersByTimeAsync(DELAY));
      expect(store.read(key)?.processSettled).toBe('stripped');
    });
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
