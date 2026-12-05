import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReplyCardWithdrawnError, TurnReplyCardStore, type ReplyCardAsk, type TurnReplyCardRecord, type TurnReplyCardTransport } from '../src/services/turn-reply-card.js';
import { buildTurnReplyCard } from '../src/im/lark/turn-reply-card.js';
import { buildCanonicalFinalReplyCard } from '../src/im/lark/md-card.js';
import { parseBotConfigsFromText } from '../src/bot-registry.js';
import { coerceConfigValue, findConfigField } from '../src/services/bot-config-store.js';
import {
  DEFAULT_SETTLED_REPLY_CARD_PROCESS_DELAY_MS, DEFAULT_SETTLED_REPLY_CARD_RECALL_DELAY_MS, resolveSettledReplyCardProcess, settledReplyCardProcessAction,
} from '../src/services/settled-reply-card-process.js';

const key = { larkAppId: 'app_settle', sessionId: 'session', turnId: 'om_turn' };
const input = { mode: 'unified' as const, chatId: 'oc_chat', rootId: 'om_root' };
const presentation = { showProcess: true, showToolResults: true, canStop: true };
const answer = '这是完整答复';
const finalEvent = () => ({
  kind: 'final' as const, text: answer, card: buildCanonicalFinalReplyCard({ markdown: answer }), source: 'explicit' as const,
});
const toolsEvent = () => ({
  kind: 'tools' as const,
  tools: [{ id: 't1', name: 'Bash', subject: 'ls', completed: true }],
  activity: [{ kind: 'thinking' as const, id: 'th1', text: '先看一下目录' }, { kind: 'tool' as const, id: 't1' }],
});
const hasPanel = (card: string) => JSON.parse(card).body.elements.some((e: any) => e.element_id === 'botmux_turn_process');

describe('settledReplyCardProcess config', () => {
  it('defaults to keep and ignores invalid values', () => {
    const [plain, strip, recall, bad] = parseBotConfigsFromText(JSON.stringify([
      { larkAppId: 'a1', larkAppSecret: 's' },
      { larkAppId: 'a2', larkAppSecret: 's', settledReplyCardProcess: 'strip', settledReplyCardProcessDelayMs: 1000 },
      { larkAppId: 'a3', larkAppSecret: 's', settledReplyCardProcess: 'recall' },
      { larkAppId: 'a4', larkAppSecret: 's', settledReplyCardProcess: 'delete', settledReplyCardProcessDelayMs: -5 },
    ]));
    expect(resolveSettledReplyCardProcess(plain)).toEqual({ mode: 'keep', delayMs: DEFAULT_SETTLED_REPLY_CARD_PROCESS_DELAY_MS, recallDelayMs: DEFAULT_SETTLED_REPLY_CARD_RECALL_DELAY_MS });
    expect(resolveSettledReplyCardProcess(strip)).toEqual({ mode: 'strip', delayMs: 1000, recallDelayMs: DEFAULT_SETTLED_REPLY_CARD_RECALL_DELAY_MS });
    expect(resolveSettledReplyCardProcess(recall)).toEqual({ mode: 'recall', delayMs: DEFAULT_SETTLED_REPLY_CARD_PROCESS_DELAY_MS, recallDelayMs: DEFAULT_SETTLED_REPLY_CARD_RECALL_DELAY_MS });
    expect(resolveSettledReplyCardProcess(bad)).toEqual({ mode: 'keep', delayMs: DEFAULT_SETTLED_REPLY_CARD_PROCESS_DELAY_MS, recallDelayMs: DEFAULT_SETTLED_REPLY_CARD_RECALL_DELAY_MS });
    expect(plain.settledReplyCardProcess).toBeUndefined();
  });

  it('is editable through /botconfig with range checks', () => {
    const mode = findConfigField('settledReplyCardProcess')!;
    const delay = findConfigField('settledReplyCardProcessDelayMs')!;
    expect(coerceConfigValue(mode, 'Recall')).toEqual({ ok: true, value: 'recall' });
    expect(coerceConfigValue(mode, 'delete')).toMatchObject({ ok: false });
    expect(coerceConfigValue(delay, '0')).toEqual({ ok: true, value: 0 });
    expect(coerceConfigValue(delay, '600000')).toEqual({ ok: true, value: 600000 });
    expect(coerceConfigValue(delay, '-1')).toMatchObject({ ok: false });
  });
});

describe('settledReplyCardProcessAction', () => {
  const base = (patch: Partial<TurnReplyCardRecord> = {}): TurnReplyCardRecord => ({
    ...key, ...input, version: 1, phase: 'completed', createdAtMs: 1, progress: [], tools: [], messageId: 'om_card', ...patch,
  });
  it.each(['failed', 'cancelled', 'ambiguous', 'superseded', 'working', 'waiting'] as const)('leaves a %s card alone', phase => {
    expect(settledReplyCardProcessAction(base({ phase }), 'strip')).toBeUndefined();
    expect(settledReplyCardProcessAction(base({ phase }), 'recall')).toBeUndefined();
  });
  it('leaves content-bearing non-completed cards alone when the phase gate is decisive', () => {
    // 上面的相位用例用空 progress 夹具，会被「过程是唯一记录」守卫提前挡住，
    // 即使删掉 phase !== 'completed' 也照绿。这里给非 completed 卡带上进度文字、
    // 思考与工具节点：此时只有相位守卫能拦住对进行中/失败卡的处理。
    for (const phase of ['failed', 'cancelled', 'ambiguous', 'superseded', 'working', 'waiting'] as const) {
      const rich = base({
        phase,
        progress: ['正在检索相关日志'],
        activity: [
          { kind: 'thinking', id: 'th-rich', text: '先确认这张卡的相位' },
          { kind: 'tool', id: 't-rich' },
        ],
        tools: [{ id: 't-rich', name: 'Bash', subject: 'grep', completed: true }],
      });
      expect(settledReplyCardProcessAction(rich, 'strip')).toBeUndefined();
      expect(settledReplyCardProcessAction(rich, 'recall')).toBeUndefined();
    }
  });
  it('leaves cards with an unanswered Ask, unsent, withdrawn, disconnected, processed or oncall cards alone', () => {
    const pending = { ask: { askId: 'a', settled: false } } as unknown as ReplyCardAsk;
    expect(settledReplyCardProcessAction(base({ asks: [pending] }), 'strip')).toBeUndefined();
    expect(settledReplyCardProcessAction(base({ messageId: undefined }), 'strip')).toBeUndefined();
    expect(settledReplyCardProcessAction(base({ withdrawn: true }), 'strip')).toBeUndefined();
    expect(settledReplyCardProcessAction(base({ disconnected: true }), 'strip')).toBeUndefined();
    expect(settledReplyCardProcessAction(base({ processSettled: 'stripped' }), 'strip')).toBeUndefined();
    expect(settledReplyCardProcessAction(base(), 'strip', { oncall: true })).toBeUndefined();
    expect(settledReplyCardProcessAction(base(), 'keep')).toBeUndefined();
  });
  it('recalls only when no answer stays on the card', () => {
    expect(settledReplyCardProcessAction(base({ externalFinal: true }), 'recall')).toBe('recall');
    expect(settledReplyCardProcessAction(base({ silentTurn: true }), 'recall')).toBe('recall');
    expect(settledReplyCardProcessAction(base({ finalCard: '{}' }), 'recall')).toBe('strip');
    expect(settledReplyCardProcessAction(base({ progress: ['进度说明'] }), 'recall')).toBe('strip');
    expect(settledReplyCardProcessAction(base({ externalFinal: true, nextStep: { label: 'x', prompt: 'y' } as any }), 'recall')).toBe('strip');
  });
  it('keeps a card whose process panel is the only record of the turn', () => {
    // 卡上只有「本轮没有提供最终答复，可查看下方过程记录」：去掉过程区会让提示落空
    expect(settledReplyCardProcessAction(base(), 'strip')).toBeUndefined();
    expect(settledReplyCardProcessAction(base(), 'recall')).toBeUndefined();
    expect(settledReplyCardProcessAction(base({ progress: ['进度说明'] }), 'strip')).toBe('strip');
  });
  it('strips instead of recalling when an overflow attachment went out with the card', () => {
    expect(settledReplyCardProcessAction(base({ silentTurn: true, overflowMessageId: 'om_file' }), 'recall')).toBe('strip');
    expect(settledReplyCardProcessAction(base({ externalFinal: true, overflowMessageId: 'om_file' }), 'recall')).toBe('strip');
  });
});

describe('TurnReplyCardStore.settleProcess', () => {
  let dir: string;
  let store: TurnReplyCardStore;
  let cards: Map<string, string>;
  let io: TurnReplyCardTransport;
  let recall: ReturnType<typeof vi.fn>;
  const settleIo = () => ({
    beforeEffect: io.beforeEffect, render: io.render, patch: io.patch, isWithdrawn: io.isWithdrawn, recall,
  });
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-settle-process-'));
    store = new TurnReplyCardStore(dir);
    cards = new Map();
    recall = vi.fn(async () => true);
    io = {
      render: record => buildTurnReplyCard(record, presentation),
      beforeEffect: vi.fn(), isWithdrawn: error => error instanceof Error && error.message === 'withdrawn',
      send: vi.fn(async (content, uuid) => { cards.set(uuid, content); return uuid; }),
      patch: vi.fn(async (id, content) => { cards.set(id, content); }),
    };
    await store.prepare(key, input);
    await store.update(key, { kind: 'start' }, io);
    await store.update(key, toolsEvent(), io);
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const finishWithAnswerInCard = async () => {
    await store.update(key, finalEvent(), io);
    await store.update(key, { kind: 'terminal', phase: 'completed', durationMs: 3000 }, io);
  };
  const finishWithExternalAnswer = async () => {
    await store.update(key, { kind: 'terminal', phase: 'completed', durationMs: 3000 }, io);
    await store.noteExternalFinal(key, input.chatId);
    await store.update(key, { kind: 'refresh' }, io);
  };
  const cardNow = () => cards.get(store.read(key)!.messageId!)!;

  it('keep leaves the card as it was', async () => {
    await finishWithAnswerInCard();
    const before = cardNow();
    expect(hasPanel(before)).toBe(true);
    vi.mocked(io.patch).mockClear();
    expect(await store.settleProcess(key, 'keep', settleIo())).toBeUndefined();
    expect(io.patch).not.toHaveBeenCalled();
    expect(recall).not.toHaveBeenCalled();
    expect(cardNow()).toBe(before);
  });

  it('strip removes the process panel but keeps the answer, and stays stripped on later redraws', async () => {
    await finishWithAnswerInCard();
    vi.mocked(io.patch).mockClear();
    expect(await store.settleProcess(key, 'strip', settleIo())).toBe('strip');
    expect(io.patch).toHaveBeenCalledTimes(1);
    expect(recall).not.toHaveBeenCalled();
    expect(hasPanel(cardNow())).toBe(false);
    expect(cardNow()).toContain(answer);
    expect(store.read(key)).toMatchObject({ processSettled: 'stripped', processStripped: true });
    await store.update(key, { kind: 'refresh' }, io);
    expect(hasPanel(cardNow())).toBe(false);
    // 处理过一次就不再动。
    vi.mocked(io.patch).mockClear();
    expect(await store.settleProcess(key, 'strip', settleIo())).toBeUndefined();
    expect(io.patch).not.toHaveBeenCalled();
  });

  it('recall withdraws the card when the answer went out as its own message', async () => {
    await finishWithExternalAnswer();
    const messageId = store.read(key)!.messageId!;
    vi.mocked(io.patch).mockClear();
    expect(await store.settleProcess(key, 'recall', settleIo())).toBe('recall');
    expect(recall).toHaveBeenCalledWith(messageId);
    expect(io.patch).not.toHaveBeenCalled();
    expect(store.read(key)).toMatchObject({ withdrawn: true, processSettled: 'recalled' });
    await expect(store.update(key, { kind: 'refresh' }, io)).rejects.toBeInstanceOf(ReplyCardWithdrawnError);
  });

  it('recall withdraws the status card of a turn that deliberately sent nothing', async () => {
    await store.update(key, { kind: 'terminal', phase: 'completed', silent: true }, io);
    expect(store.read(key)).toMatchObject({ silentTurn: true });
    expect(await store.settleProcess(key, 'recall', settleIo())).toBe('recall');
    expect(recall).toHaveBeenCalledWith(store.read(key)!.messageId);
    expect(store.read(key)!.withdrawn).toBe(true);
  });

  it('recall falls back to strip when the answer lives in the card', async () => {
    await finishWithAnswerInCard();
    expect(await store.settleProcess(key, 'recall', settleIo())).toBe('strip');
    expect(recall).not.toHaveBeenCalled();
    expect(hasPanel(cardNow())).toBe(false);
    expect(cardNow()).toContain(answer);
    expect(store.read(key)!.withdrawn).toBeUndefined();
  });

  it('recall falls back to strip when the provider refuses the withdrawal', async () => {
    await finishWithExternalAnswer();
    recall.mockResolvedValueOnce(false);
    expect(await store.settleProcess(key, 'recall', settleIo())).toBe('strip');
    expect(hasPanel(cardNow())).toBe(false);
    expect(store.read(key)).toMatchObject({ processSettled: 'stripped' });
    expect(store.read(key)!.withdrawn).toBeUndefined();
  });

  it.each(['failed', 'cancelled', 'ambiguous'] as const)('does not touch a %s card', async phase => {
    await store.update(key, { kind: 'terminal', phase }, io);
    const before = cardNow();
    vi.mocked(io.patch).mockClear();
    expect(await store.settleProcess(key, 'recall', settleIo())).toBeUndefined();
    expect(await store.settleProcess(key, 'strip', settleIo())).toBeUndefined();
    expect(recall).not.toHaveBeenCalled();
    expect(io.patch).not.toHaveBeenCalled();
    expect(cardNow()).toBe(before);
  });

  it('does not touch a card that is still running', async () => {
    vi.mocked(io.patch).mockClear();
    expect(await store.settleProcess(key, 'strip', settleIo())).toBeUndefined();
    expect(io.patch).not.toHaveBeenCalled();
  });

  it('keeps the card and does not mark it processed when the redraw fails', async () => {
    await finishWithAnswerInCard();
    vi.mocked(io.patch).mockRejectedValueOnce(new Error('network'));
    await expect(store.settleProcess(key, 'strip', settleIo())).rejects.toThrow('network');
    expect(store.read(key)!.processSettled).toBeUndefined();
    expect(store.read(key)!.processStripped).toBeUndefined();
    expect(await store.settleProcess(key, 'strip', settleIo())).toBe('strip');
  });

  it('defers instead of stripping early when a card scheduled for recall now holds the answer', async () => {
    await finishWithAnswerInCard();
    vi.mocked(io.patch).mockClear();
    const result = await store.settleProcess(key, 'recall', { ...settleIo(), scheduledFor: 'recall', delayMs: 3_600_000 });
    // 先取局部变量再断言：该用例要同时过 Vitest 与 Bun 测试运行器，
    // 不在 toMatchObject 的非对称匹配之后直接对内联表达式做数值比较（Bun+vitest-expect 互操作下会误报类型错误）。
    const deferMs = (result as { deferMs?: number }).deferMs;
    expect(typeof deferMs).toBe('number');
    expect(deferMs!).toBeGreaterThan(0);
    expect(result).toMatchObject({ deferMs: expect.any(Number) });
    expect(io.patch).not.toHaveBeenCalled(); expect(recall).not.toHaveBeenCalled();
    expect(store.read(key)!.processSettled).toBeUndefined();
    // 普通延迟也已到期：照常收起。
    expect(await store.settleProcess(key, 'recall', { ...settleIo(), scheduledFor: 'recall', delayMs: 0 })).toBe('strip');
  });

  it('uses live settings read under the lock for both mode and ordinary delay', async () => {
    await finishWithAnswerInCard();
    vi.mocked(io.patch).mockClear();
    const result = await store.settleProcess(key, 'strip', { ...settleIo(), scheduledFor: 'recall', delayMs: 1_000,
      resolveSettings: () => ({ mode: 'recall', delayMs: 120_000 }) });
    const deferMs = (result as { deferMs?: number }).deferMs;
    expect(typeof deferMs).toBe('number');
    expect(deferMs!).toBeGreaterThan(1_000);
    expect(deferMs!).toBeLessThanOrEqual(120_000);
    expect(io.patch).not.toHaveBeenCalled(); expect(recall).not.toHaveBeenCalled();
    expect(await store.settleProcess(key, 'recall', { ...settleIo(), scheduledFor: 'recall',
      resolveSettings: () => ({ mode: 'keep', delayMs: 120_000 }) })).toBeUndefined();
    expect(io.patch).not.toHaveBeenCalled(); expect(recall).not.toHaveBeenCalled();
  });

  it('evaluates a function oncall guard against the locked record', async () => {
    await finishWithAnswerInCard();
    const seen: string[] = [];
    expect(await store.settleProcess(key, 'strip', { ...settleIo(), oncall: r => { seen.push(r.turnId); return true; } })).toBeUndefined();
    expect(seen).toEqual([key.turnId]);
  });

  it('does not touch an oncall card', async () => {
    await finishWithAnswerInCard();
    vi.mocked(io.patch).mockClear();
    expect(await store.settleProcess(key, 'strip', { ...settleIo(), oncall: true })).toBeUndefined();
    expect(io.patch).not.toHaveBeenCalled();
  });
});
