import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import MarkdownIt from 'markdown-it';
import { TurnReplyCardStore, type ReplyCardAsk, type TurnReplyCardRecord, type TurnReplyCardTransport } from '../src/services/turn-reply-card.js';
import { buildTurnReplyCard, publicReplyCardActivity, publicReplyCardTools, replyCardPresentation } from '../src/im/lark/turn-reply-card.js';
import { parseBotConfigsFromText } from '../src/bot-registry.js';
import { TURN_REPLY_CARD_MAX_BYTES, turnReplyCardRequestBytes } from '../src/im/lark/turn-reply-card-size.js';
import { stampBotmuxCallbackMarkers } from '../src/im/lark/callback-button-marker.js';
import type { CotEntry } from '../src/types.js';
import { hasPriorUncertainCardAttempt } from '../src/im/lark/card-text-fallback.js';
import { buildCanonicalFinalReplyCard } from '../src/im/lark/md-card.js';
import { cardMarkdownImageReferences, FEISHU_IMG_KEY } from '../src/im/lark/card-markdown-image-references.js';
import { shouldSuppressBridgeEmit } from '../src/services/bridge-fallback-gate.js';
import { extractCardContent } from '../src/im/lark/message-parser.js';
import { extractCotEntries } from '../src/services/claude-transcript.js';
import { projectGroupContextCard } from '../src/im/lark/group-context-card.js';
import { t } from '../src/i18n/index.js';

const key = { larkAppId: 'app_test', sessionId: 'session', turnId: 'om_turn' };
const input = { mode: 'unified' as const, chatId: 'oc_chat', rootId: 'om_root' };
const presentation = { showProcess: true, showToolResults: true, canStop: true };
const finalEvent = (text = '完整答复', source: 'explicit' | 'bridge' = 'explicit') => ({
  kind: 'final' as const, text, card: buildCanonicalFinalReplyCard({ markdown: text }), source,
});

it('reads the unified card tool visibility from bot config, defaulting to visible', () => {
  const configs = parseBotConfigsFromText(JSON.stringify([
    { larkAppId: 'app_hidden', larkAppSecret: 'secret', replyCardShowTools: false },
    { larkAppId: 'app_default', larkAppSecret: 'secret' },
  ]));
  expect(replyCardPresentation(configs[0], 'oc_any').showTools).toBe(false);
  expect(replyCardPresentation(configs[1], 'oc_any').showTools).toBe(true);
});

it('keeps the initial answer compact while preserving stop and the final answer renderer', () => {
  const record: TurnReplyCardRecord = { ...key, ...input, version: 1, phase: 'working', createdAtMs: 1,
    nativeCot: true, progress: [], tools: [], usage: { context: null, tokens: null } };
  const initial = JSON.parse(buildTurnReplyCard(record, presentation));
  const live = { ...presentation, executionLine: '工具执行中 · 本轮已运行 7 秒 · 排队 2 条' };
  expect(buildTurnReplyCard(record, live)).toContain(live.executionLine);
  expect(buildTurnReplyCard({ ...record, phase: 'completed' }, live)).not.toContain(live.executionLine);
  expect(initial.body.elements.some((e: any) => ['botmux_turn_status', 'botmux_turn_usage'].includes(e.element_id))).toBe(false);
  const controls = initial.body.elements.find((e: any) => e.element_id === 'botmux_reply_actions');
  const stop = controls.columns.flatMap((c: any) => c.elements).find((e: any) => e.tag === 'button');
  expect(stop).toMatchObject({ size: 'small', behaviors: [{ type: 'callback', value: { action: 'stop_turn', reply_card_turn_id: key.turnId } }] });
  for (const canStop of [true, false]) {
    const raw = buildTurnReplyCard(record, { ...presentation, canStop });
    const card = JSON.parse(raw);
    const blankRows = card.body.elements.filter((element: any) => element.tag === 'markdown'
      && !String(element.content ?? '').replace(/<[^>]*>|\u2063/g, '').trim());
    expect(blankRows).toEqual([]);
    expect(projectGroupContextCard(raw)).toEqual({ kind: 'runtime' });
  }
  const final = JSON.parse(buildTurnReplyCard({ ...record, phase: 'completed', finalCard: finalEvent().card, finalText: '完整答复' }, presentation));
  expect(extractCardContent(JSON.stringify(final))).toContain('完整答复');
});

describe('one reply card per turn', () => {
  let dir: string;
  let store: TurnReplyCardStore;
  let cards: Map<string, string>;
  let io: TurnReplyCardTransport;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-reply-test-'));
    store = new TurnReplyCardStore(dir);
    cards = new Map();
    io = {
      render: record => buildTurnReplyCard(record, presentation),
      beforeEffect: vi.fn(), isWithdrawn: error => error instanceof Error && error.message === 'withdrawn',
      send: vi.fn(async (content, uuid) => { cards.set(uuid, content); return uuid; }),
      patch: vi.fn(async (id, content) => { if (!cards.has(id)) throw Error('unknown card'); cards.set(id, content); }),
    };
    await store.prepare(key, input);
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('only repaints a live card on quiet transitions, never creates or reopens one', async () => {
    const quiet = { kind: 'phase', phase: 'waiting', existingOnly: true } as const;
    await store.update(key, quiet, io);
    expect(io.send).not.toHaveBeenCalled();
    await store.update(key, { kind: 'start' }, io);
    expect((await store.update(key, quiet, io)).record.phase).toBe('waiting');
    expect((await store.update(key, { ...quiet, phase: 'working' }, io)).record.phase).toBe('working');
    expect(io.patch).toHaveBeenCalledTimes(2);
    await store.update(key, { kind: 'phase', phase: 'stopping' }, io);
    expect((await store.update(key, quiet, io)).record.phase).toBe('stopping');
    expect(io.send).toHaveBeenCalledTimes(1);
  });

  // Native thinking that the barrier confirmed live carries passive progress.
  // 'legacy' = an older daemon/CLI barrier that resolves without a visibility answer.
  const nativeTurn = async (turnId: string, liveThinking: boolean | 'legacy' = true) => {
    const nativeKey = { ...key, turnId };
    await store.prepare(nativeKey, { ...input, nativeCot: true });
    io.beforeCreate = vi.fn(async () => liveThinking === 'legacy' ? undefined : liveThinking);
    return nativeKey;
  };
  const nativeAsk = (askId: string) => ({ ask: {
    askId, nonce: 'nonce', larkAppId: key.larkAppId, sessionId: key.sessionId,
    chatId: input.chatId, rootMessageId: input.rootId, createdAt: 1, deadlineAt: 60001, settled: false,
    questions: [{ prompt: 'Continue?', options: [{ key: 'yes', label: 'Yes' }, { key: 'no', label: 'No' }], multiSelect: false }],
  } }) as ReplyCardAsk;

  // The store keeps the canonical un-collapsed activity; display collapsing is
  // a render-time behaviour, so assertions about duplicate/blank thinking read
  // the process panel the user actually sees.
  const processPanelContent = (record: TurnReplyCardRecord = store.read(key)!) => {
    const card = JSON.parse(buildTurnReplyCard(record, presentation));
    return card.body.elements.find((element: any) => element.tag === 'collapsible_panel').elements[0].content as string;
  };

  it('keeps active questions visible and allows quiet updates after an answer', async () => {
    const quiet = { kind: 'phase', phase: 'waiting', existingOnly: true } as const;
    const entry = nativeAsk('question');
    await store.update(key, { kind: 'start' }, io);
    await store.update(key, { kind: 'ask', entry }, io);
    expect((await store.update(key, quiet, io)).record.phase).toBe('working');
    await store.update(key, { kind: 'ask', entry: { ...entry, result: {
      kind: 'answered', answers: [['yes']], by: 'ou_user', comment: null, timedOut: false,
    } } }, io);
    expect((await store.update(key, quiet, io)).record.phase).toBe('waiting');
    await store.update(key, { kind: 'ask', entry: nativeAsk('next') }, io);
    expect((await store.update(key, { ...quiet, phase: 'working' }, io)).record.phase).toBe('working');
  });

  // Assert branch selection through the i18n key and card structure rather
  // than pinning user-facing wording.
  const silentReceipt = (locale: 'zh' | 'en' = 'zh') =>
    t('worker.turn_terminal_receipt.silent_superseded', undefined, locale);
  const cardElements = (record: TurnReplyCardRecord, locale: 'zh' | 'en' = 'zh') =>
    JSON.parse(buildTurnReplyCard(record, locale === 'zh' ? presentation : { ...presentation, locale })).body.elements as any[];
  const statusElement = (record: TurnReplyCardRecord, locale: 'zh' | 'en' = 'zh') =>
    cardElements(record, locale).find((element: any) => element.element_id === 'botmux_turn_status');
  const progressElements = (record: TurnReplyCardRecord, locale: 'zh' | 'en' = 'zh') =>
    cardElements(record, locale).filter((element: any) => String(element.element_id ?? '').startsWith('botmux_turn_progress'));

  it('keeps native CoT progress off the answer surface and publishes one final after reopening', async () => {
    const nativeKey = await nativeTurn('om_native_quiet');
    for (const event of [{ kind: 'start' as const }, { kind: 'progress' as const, text: 'I will check the evidence.' },
      { kind: 'tools' as const, tools: [{ id: 'tool', name: 'Read', subject: 'evidence' }] }]) {
      expect((await store.update(nativeKey, event, io)).delivered).toBe(false);
    }
    expect(io.send).not.toHaveBeenCalled();
    expect(store.read(nativeKey)).toMatchObject({ progress: ['I will check the evidence.'], nativeCotReady: true, nativeCotVisible: true });
    const reopened = new TurnReplyCardStore(dir);
    await reopened.update(nativeKey, finalEvent('Verified answer'), io);
    await reopened.update(nativeKey, { kind: 'terminal', phase: 'completed' }, io);
    expect(io.send).toHaveBeenCalledTimes(1);
    expect(io.beforeCreate).toHaveBeenCalledTimes(1);
    expect(reopened.read(nativeKey)).toMatchObject({ finalDelivered: true, phase: 'completed', finalText: 'Verified answer' });
  });

  it.each([true, false])('keeps a single provider progress surface and receipt (native live=%s)', async live => {
    const nativeKey = await nativeTurn('om_provider_receipt', live);
    await store.update(nativeKey, { kind: 'start' }, io);
    const progress = await store.update(nativeKey, { kind: 'progress', text: 'Checking totals', requireMessageId: true }, io);
    expect(progress.messageId).toEqual(expect.any(String));
    const reopened = new TurnReplyCardStore(dir);
    const record = reopened.read(nativeKey)!;
    expect(record.nativeCotVisible).toBeFalsy();
    if (live) expect(record.nativeCotHandedBack).toBe(true);
    await reopened.update(nativeKey, { kind: 'tools', tools: [{ id: 'lookup', name: 'Lookup' }] }, io);
    const final = await reopened.update(nativeKey, finalEvent('12 records'), io);
    expect(final.messageId).toBe(progress.messageId);
    expect(processPanelContent(final.record)).toContain('Lookup');
    expect(io.send).toHaveBeenCalledTimes(1);
  });

  it.each([false, 'legacy'] as const)('keeps the answer card as the progress surface when native thinking is not live (barrier=%s)', async live => {
    const nativeKey = await nativeTurn(`om_native_fallback_${live}`, live);
    expect((await store.update(nativeKey, { kind: 'start' }, io)).delivered).toBe(true);
    await store.update(nativeKey, { kind: 'progress', text: 'Still running the suite' }, io);
    expect(io.send).toHaveBeenCalledTimes(1);
    expect(io.patch).toHaveBeenCalledTimes(1);
    expect(store.read(nativeKey)).toMatchObject({ nativeCotReady: true, messageId: expect.any(String) });
    expect(store.read(nativeKey)?.nativeCotVisible).toBeUndefined();
    expect(extractCardContent(store.read(nativeKey)!.lastCard!)).toContain('Still running the suite');
    // The barrier ran once; later updates do not reopen native thinking.
    expect(io.beforeCreate).toHaveBeenCalledTimes(1);
  });

  it('does not create a completed progress card when a final was sent separately for notifications', async () => {
    const nativeKey = await nativeTurn('om_native_external_final');
    await store.update(nativeKey, { kind: 'progress', text: 'Intermediate status' }, io);
    expect(await store.noteExternalFinal(nativeKey, input.chatId)).toBe(true);
    await store.update(nativeKey, { kind: 'terminal', phase: 'completed' }, io);
    await new TurnReplyCardStore(dir).update(nativeKey, { kind: 'refresh' }, io);
    expect(io.send).not.toHaveBeenCalled();
    expect(store.read(nativeKey)).toMatchObject({ phase: 'completed', progress: ['Intermediate status'], externalFinal: true });
  });

  it('closes a native CoT turn that ended without any final with one completion card', async () => {
    const nativeKey = await nativeTurn('om_native_no_final');
    await store.update(nativeKey, { kind: 'progress', text: 'The answer only reached a progress send' }, io);
    expect(io.send).not.toHaveBeenCalled();
    // A final for another chat is not this conversation's closing message.
    expect(await store.noteExternalFinal(nativeKey, 'oc_elsewhere')).toBe(false);
    expect((await store.update(nativeKey, { kind: 'terminal', phase: 'completed' }, io)).delivered).toBe(true);
    expect(io.send).toHaveBeenCalledTimes(1);
    expect(extractCardContent(store.read(nativeKey)!.lastCard!)).toContain('The answer only reached a progress send');
    expect(store.read(nativeKey)?.externalFinal).toBeUndefined();
  });

  it('does not mark an answer that is already on the card as external', async () => {
    const nativeKey = await nativeTurn('om_native_card_final');
    await store.update(nativeKey, finalEvent('On the card'), io);
    expect(await store.noteExternalFinal(nativeKey, input.chatId)).toBe(false);
    expect(await store.noteExternalFinal({ ...key, turnId: 'om_unprepared' }, input.chatId)).toBe(false);
    expect(store.read(nativeKey)?.externalFinal).toBeUndefined();
  });

  it.each(['failed', 'cancelled', 'ambiguous'] as const)('publishes a native CoT %s outcome without requiring a final answer', async phase => {
    const nativeKey = await nativeTurn(`om_native_${phase}`);
    await store.update(nativeKey, { kind: 'progress', text: 'Intermediate status' }, io);
    expect(io.send).not.toHaveBeenCalled();
    await store.update(nativeKey, { kind: 'terminal', phase }, io);
    expect(io.send).toHaveBeenCalledTimes(1);
    expect(store.read(nativeKey)?.phase).toBe(phase);
  });

  it('still publishes an actionable question before a native CoT final answer', async () => {
    const nativeKey = await nativeTurn('om_native_ask');
    await store.update(nativeKey, { kind: 'ask', entry: nativeAsk('native_question') }, io);
    expect(io.send).toHaveBeenCalledTimes(1);
    expect(store.read(nativeKey)?.lastCard).toContain('Continue?');
  });

  it.each([false, true])('keeps updating and settling a native CoT card that is already visible (external final=%s)', async external => {
    const nativeKey = await nativeTurn(`om_native_existing_${external}`);
    const entry = nativeAsk(`native_existing_${external}`);
    expect((await store.update(nativeKey, { kind: 'start' }, io)).delivered).toBe(false);
    await store.update(nativeKey, { kind: 'ask', entry }, io);
    await store.update(nativeKey, { kind: 'ask', entry: { ...entry, result: {
      kind: 'answered', answers: [['yes']], by: 'ou_user', comment: null, timedOut: false,
    } as ReplyCardAsk['result'] } }, io);
    const patches = vi.mocked(io.patch).mock.calls.length;
    expect((await store.update(nativeKey, { kind: 'progress', text: 'Continuing after the answer' }, io)).delivered).toBe(true);
    expect(io.patch).toHaveBeenCalledTimes(patches + 1);
    const working = store.read(nativeKey)!.lastCard!;
    expect(extractCardContent(working)).toContain('Continuing after the answer');
    expect(working).toContain('stop_turn');
    if (external) expect(await store.noteExternalFinal(nativeKey, input.chatId)).toBe(true);
    await store.update(nativeKey, { kind: 'terminal', phase: 'completed' }, io);
    expect(io.send).toHaveBeenCalledTimes(1);
    expect(io.patch).toHaveBeenCalledTimes(patches + 2);
    const settled = store.read(nativeKey)!.lastCard!;
    expect(settled).not.toContain('stop_turn');
    expect(extractCardContent(settled)).toContain('Continuing after the answer');
  });

  it('hands progress back to the card once native thinking retires before the turn ends', async () => {
    const nativeKey = await nativeTurn('om_native_retired');
    let live = true;
    const daemon = { ...io, nativeThinkingLive: () => live };
    expect((await store.update(nativeKey, { kind: 'progress', text: 'Shown in native thinking' }, daemon)).delivered).toBe(false);
    expect(store.read(nativeKey)?.nativeCotVisible).toBe(true);
    // A newer turn's display replaced this one (or it failed, was switched off, or a restart lost it).
    live = false;
    // A CLI sender cannot see daemon display state; it relies on the persisted hand-back.
    expect((await store.update(nativeKey, { kind: 'progress', text: 'Before the daemon notices' }, io)).delivered).toBe(false);
    expect((await store.update(nativeKey, { kind: 'tools', tools: [{ id: 't', name: 'Bash', subject: 'npm test' }] }, daemon)).delivered).toBe(true);
    expect(io.send).toHaveBeenCalledTimes(1);
    expect(store.read(nativeKey)?.nativeCotVisible).toBeUndefined();
    expect(extractCardContent(store.read(nativeKey)!.lastCard!)).toContain('Before the daemon notices');
    expect((await store.update(nativeKey, { kind: 'progress', text: 'Now on the card' }, io)).delivered).toBe(true);
    expect(extractCardContent(store.read(nativeKey)!.lastCard!)).toContain('Now on the card');
    // The hand-back is final for this turn even if the daemon's view changes again.
    live = true;
    await store.update(nativeKey, { kind: 'progress', text: 'Still on the card' }, daemon);
    expect(store.read(nativeKey)?.nativeCotVisible).toBeUndefined();
    expect(io.send).toHaveBeenCalledTimes(1);
  });

  it('does not hand back at the turn end, so a separately sent final still adds no summary card', async () => {
    const nativeKey = await nativeTurn('om_native_end_handback');
    let live = true;
    const daemon = { ...io, nativeThinkingLive: () => live };
    await store.update(nativeKey, { kind: 'progress', text: 'Intermediate status' }, daemon);
    expect(await store.noteExternalFinal(nativeKey, input.chatId)).toBe(true);
    // The display failed, was lost to a restart, or aged out just before the terminal.
    live = false;
    expect((await store.update(nativeKey, { kind: 'terminal', phase: 'completed' }, daemon)).delivered).toBe(false);
    expect(io.send).not.toHaveBeenCalled();
    expect(store.read(nativeKey)).toMatchObject({ phase: 'completed', nativeCotVisible: true, externalFinal: true });
  });

  it('replays an unknown first native CoT POST after reopening even once nothing is actionable', async () => {
    const nativeKey = await nativeTurn('om_native_unknown_post');
    const entry = nativeAsk('native_unknown');
    vi.mocked(io.send).mockRejectedValueOnce(new Error('POST result unknown'));
    await expect(store.update(nativeKey, { kind: 'ask', entry }, io)).rejects.toThrow('POST result unknown');
    const pending = store.read(nativeKey)!.pendingCreate!.content;
    expect(pending).toContain('Continue?');
    const reopened = new TurnReplyCardStore(dir);
    await reopened.update(nativeKey, { kind: 'ask', entry: { ...entry, result: {
      kind: 'answered', answers: [['yes']], by: 'ou_user', comment: null, timedOut: false,
    } as ReplyCardAsk['result'] } }, io);
    expect(io.send).toHaveBeenCalledTimes(2);
    expect(vi.mocked(io.send).mock.calls[1]).toEqual([pending, vi.mocked(io.send).mock.calls[0][1]]);
    expect(reopened.read(nativeKey)).toMatchObject({ messageId: vi.mocked(io.send).mock.calls[0][1] });
    expect(reopened.read(nativeKey)?.pendingCreate).toBeUndefined();
  });

  it('shows native CoT progress on the card when the process is explicitly requested', async () => {
    const nativeKey = await nativeTurn('om_native_forced');
    await store.update(nativeKey, { kind: 'progress', text: 'Hidden by default' }, io);
    expect(io.send).not.toHaveBeenCalled();
    expect((await store.update(nativeKey, { kind: 'progress', text: 'Shown on request' }, { ...io, forceVisible: true })).delivered).toBe(true);
    expect(io.send).toHaveBeenCalledTimes(1);
    expect(extractCardContent(store.read(nativeKey)!.lastCard!)).toContain('Shown on request');
  });

  it.each(['completed', 'failed', 'cancelled', 'ambiguous', 'superseded'] as const)(
    'replays an unacknowledged %s PATCH without changing terminal facts or creating a card', async phase => {
      await store.update(key, { kind: 'start' }, io);
      vi.mocked(io.patch).mockRejectedValueOnce(new Error('PATCH unavailable'));
      await expect(store.update(key, { kind: 'terminal', phase, durationMs: 1234, completedAtMs: 5678 }, io))
        .rejects.toThrow('PATCH unavailable');
      const before = store.read(key)!;
      expect(before.pendingPatch).toMatchObject({ final: false });
      expect(before.pendingPatch?.content).not.toBe(before.lastCard);
      await new TurnReplyCardStore(dir).update(key, { kind: 'recover' }, io);
      const after = store.read(key)!;
      expect(after).toMatchObject({ phase, durationMs: 1234, completedAtMs: 5678,
        messageId: before.messageId, lastCard: before.pendingPatch!.content });
      expect(after.pendingPatch).toBeUndefined();
      expect(io.send).toHaveBeenCalledTimes(1);
      expect(cards.get(after.messageId!)).toBe(before.pendingPatch!.content);
      const patches = vi.mocked(io.patch).mock.calls.length;
      await store.update(key, { kind: 'recover' }, io);
      expect(io.patch).toHaveBeenCalledTimes(patches);
    },
  );

  it('retires duplicate notices atomically and retries an unacknowledged PATCH on the same card', async () => {
    await store.update(key, { kind: 'start' }, io);
    const retirement = { kind: 'display_retired' as const, notice: 'Transcript unavailable' };
    vi.mocked(io.patch).mockRejectedValueOnce(new Error('PATCH unavailable'));
    await expect(store.update(key, retirement, io)).rejects.toThrow('PATCH unavailable');
    expect(store.read(key)).toMatchObject({ phase: 'ambiguous', progress: [retirement.notice], publishPending: true });
    await Promise.all([store.update(key, retirement, io), store.update(key, retirement, io)]);
    expect(store.read(key)?.progress).toEqual([retirement.notice]);
    expect(store.read(key)?.pendingPatch).toBeUndefined();
    expect(io.send).toHaveBeenCalledTimes(1);
    expect(cards.size).toBe(1);
  });

  it('keeps an already-published final answer when a late missing-transcript notice arrives', async () => {
    await store.update(key, { kind: 'start' }, io);
    await store.update(key, finalEvent('Actual answer'), io);
    await store.update(key, { kind: 'terminal', phase: 'ambiguous', notice: 'Transcript unavailable' }, io);
    expect(store.read(key)?.progress).toEqual([]);
    expect(store.read(key)?.finalText).toBe('Actual answer');
    expect(io.send).toHaveBeenCalledTimes(1);
    expect([...cards.values()][0]).not.toContain('Transcript unavailable');
  });

  it.each([false, true])('completes an acknowledged answer through display retirement (final ACK was lost=%s)', async lost => {
    await store.update(key, { kind: 'start' }, io);
    if (lost) vi.mocked(io.patch).mockRejectedValueOnce(new Error('ACK lost'));
    const final = store.update(key, finalEvent('Actual answer'), io);
    if (lost) await expect(final).rejects.toThrow('ACK lost'); else await final;
    await store.update(key, { kind: 'display_retired', notice: 'Capture unavailable' }, io);
    expect(store.read(key)).toMatchObject({ phase: 'completed', finalDelivered: true });
    expect(JSON.parse([...cards.values()][0]).body.elements.find((e: any) => e.element_id === 'botmux_turn_status')?.content).toContain('已完成');
    expect(io.send).toHaveBeenCalledTimes(1);
  });

  it('retains display-only retirement across recovery and accepts the late final on the same card', async () => {
    await store.update(key, { kind: 'start' }, io);
    await store.update(key, { kind: 'display_retired', notice: 'Capture unavailable' }, io);
    await new TurnReplyCardStore(dir).update(key, { kind: 'recover' }, io);
    await store.update(key, finalEvent('Late answer'), io);
    expect(store.read(key)).toMatchObject({ phase: 'completed', finalDelivered: true });
    expect(store.read(key)?.disconnected).not.toBe(true);
    expect(io.send).toHaveBeenCalledTimes(1);
  });

  it('normalizes display retirement when recovery acknowledges the previously uncertain final PATCH', async () => {
    await store.update(key, { kind: 'start' }, io);
    vi.mocked(io.patch).mockRejectedValueOnce(new Error('ACK lost'));
    await expect(store.update(key, finalEvent('Actual answer'), io)).rejects.toThrow('ACK lost');
    vi.mocked(io.patch).mockRejectedValueOnce(new Error('ACK lost'));
    await expect(store.update(key, { kind: 'display_retired', notice: 'Capture unavailable' }, io)).rejects.toThrow('ACK lost');
    expect(store.read(key)?.finalDelivered).not.toBe(true);
    await new TurnReplyCardStore(dir).update(key, { kind: 'recover' }, io);
    expect(store.read(key)).toMatchObject({ phase: 'completed', finalDelivered: true });
    expect(io.send).toHaveBeenCalledTimes(1);
  });

  it.each(['failed', 'cancelled', 'superseded'] as const)('preserves a real %s terminal after final publication and display retirement', async phase => {
    await store.update(key, { kind: 'start' }, io);
    await store.update(key, { kind: 'terminal', phase }, io);
    await store.update(key, finalEvent('Partial answer'), io);
    await store.update(key, { kind: 'display_retired', notice: 'Capture unavailable' }, io);
    expect(store.read(key)?.phase).toBe(phase);
    expect(store.read(key)?.displayRetired).not.toBe(true);
  });

  it.each(['ambiguous', 'queued'] as const)('converges an interrupted %s card when an explicit final arrives later', async phase => {
    const lateKey = { ...key, turnId: `om_late_final_${phase}` };
    await store.prepare(lateKey, input);
    if (phase === 'ambiguous') {
      await store.update(lateKey, { kind: 'start' }, io);
      await store.update(lateKey, { kind: 'terminal', phase, disconnected: true }, io);
    } else {
      // A queued zombie is already visible; an unpublished first final is the
      // normal fast-turn shape and must not be treated as recovery evidence.
      await store.update(lateKey, { kind: 'refresh' }, io);
      expect(store.read(lateKey)?.messageId).toBeDefined();
    }
    await store.update(lateKey, finalEvent('Late recovered answer'), io);
    expect(store.read(lateKey)).toMatchObject({ phase: 'completed', finalDelivered: true, finalText: 'Late recovered answer' });
    expect(store.read(lateKey)?.disconnected).toBeUndefined();
  });

  it('keeps a later failed terminal authoritative when the first final arrives before start', async () => {
    await store.update(key, finalEvent('Failure explanation'), io);
    expect(store.read(key)?.phase).toBe('queued');
    await store.update(key, { kind: 'terminal', phase: 'failed' }, io);
    expect(store.read(key)?.phase).toBe('failed');
  });

  it('reconciles an already-delivered final on an ambiguous card during recovery', async () => {
    await store.update(key, { kind: 'start' }, io);
    await store.update(key, finalEvent('Answer already acknowledged'), io);
    await store.update(key, { kind: 'terminal', phase: 'ambiguous' }, io);
    expect(store.read(key)).toMatchObject({ phase: 'ambiguous', finalDelivered: true });
    await new TurnReplyCardStore(dir).update(key, { kind: 'recover' }, io);
    expect(store.read(key)).toMatchObject({ phase: 'completed', finalDelivered: true });
    expect(store.read(key)?.disconnected).toBeUndefined();
  });

  it('does not eagerly complete a queued card on a failure final; the failed terminal owns the outcome', async () => {
    const failFinalKey = { ...key, turnId: 'om_failure_final' };
    await store.prepare(failFinalKey, input);
    await store.update(failFinalKey, { ...finalEvent('tool image upload failed'), failure: true }, io);
    // The failure final is still recorded as the carrier, but must not flip the
    // phase to completed before the authoritative failed terminal arrives.
    const afterFinal = store.read(failFinalKey)!;
    expect(afterFinal.finalDelivered).toBe(true);
    expect(afterFinal.phase).toBe('queued');
    await store.update(failFinalKey, { kind: 'terminal', phase: 'failed' }, io);
    expect(store.read(failFinalKey)).toMatchObject({ phase: 'failed', finalDelivered: true });
  });

  it('does not complete a failure final during recovery before its failed terminal', async () => {
    const recoveryKey = { ...key, turnId: 'om_failure_final_recovery' };
    await store.prepare(recoveryKey, input);
    await store.update(recoveryKey, { ...finalEvent('failure diagnostic', 'bridge'), failure: true }, io);
    expect(store.read(recoveryKey)).toMatchObject({ phase: 'queued', finalDelivered: true, failureFinal: true });

    await new TurnReplyCardStore(dir).update(recoveryKey, { kind: 'recover' }, io);
    expect(store.read(recoveryKey)).toMatchObject({ phase: 'ambiguous', disconnected: true, finalDelivered: true, failureFinal: true });

    await store.update(recoveryKey, { kind: 'terminal', phase: 'failed' }, io);
    expect(store.read(recoveryKey)).toMatchObject({ phase: 'failed', finalDelivered: true });
  });

  it('lets an authoritative failed terminal settle an ambiguous failure-final card', async () => {
    const ambiguousKey = { ...key, turnId: 'om_failure_final_ambiguous' };
    await store.prepare(ambiguousKey, input);
    await store.update(ambiguousKey, { kind: 'start' }, io);
    await store.update(ambiguousKey, { kind: 'terminal', phase: 'ambiguous' }, io);
    await store.update(ambiguousKey, { ...finalEvent('failure diagnostic', 'bridge'), failure: true }, io);
    expect(store.read(ambiguousKey)).toMatchObject({ phase: 'ambiguous', finalDelivered: true });

    await store.update(ambiguousKey, { kind: 'terminal', phase: 'failed' }, io);
    expect(store.read(ambiguousKey)).toMatchObject({ phase: 'failed', finalDelivered: true });
  });

  it('does not upgrade an ambiguous failure-final card to completed on a bare completed terminal', async () => {
    const bareKey = { ...key, turnId: 'om_failure_final_bare_completed' };
    await store.prepare(bareKey, input);
    await store.update(bareKey, { kind: 'start' }, io);
    await store.update(bareKey, { kind: 'terminal', phase: 'ambiguous' }, io);
    await store.update(bareKey, { ...finalEvent('failure diagnostic', 'bridge'), failure: true }, io);
    await store.update(bareKey, { kind: 'terminal', phase: 'completed' }, io);
    expect(store.read(bareKey)).toMatchObject({ phase: 'ambiguous', failureFinal: true });

    await store.update(bareKey, { kind: 'terminal', phase: 'failed' }, io);
    expect(store.read(bareKey)).toMatchObject({ phase: 'failed', failureFinal: true });
  });

  it('does not let a late normal final upgrade a failure-final card or mask its failed terminal', async () => {
    const lateKey = { ...key, turnId: 'om_failure_final_late_normal' };
    await store.prepare(lateKey, input);
    await store.update(lateKey, { kind: 'start' }, io);
    await store.update(lateKey, { kind: 'terminal', phase: 'ambiguous' }, io);
    await store.update(lateKey, { ...finalEvent('FAILURE-DIAGNOSTIC', 'bridge'), failure: true }, io);
    await store.update(lateKey, finalEvent('delayed normal answer', 'bridge'), io);
    expect(store.read(lateKey)).toMatchObject({ phase: 'ambiguous', failureFinal: true, finalText: 'FAILURE-DIAGNOSTIC' });

    await store.update(lateKey, { kind: 'terminal', phase: 'failed' }, io);
    expect(store.read(lateKey)).toMatchObject({ phase: 'failed', failureFinal: true, finalText: 'FAILURE-DIAGNOSTIC' });
  });

  it('settles an authoritative failed terminal together with its queued-count update', async () => {
    const queuedKey = { ...key, turnId: 'om_failure_with_queued_count' };
    await store.prepare(queuedKey, input);
    await store.update(queuedKey, { kind: 'start' }, io);
    await store.update(queuedKey, { kind: 'terminal', phase: 'ambiguous', unprocessedQueuedCount: 1 }, io);
    await store.update(queuedKey, {
      kind: 'terminal', phase: 'failed', unprocessedQueuedCount: 2,
      durationMs: 1_200, completedAtMs: 2_200,
    }, io);
    expect(store.read(queuedKey)).toMatchObject({
      phase: 'failed', unprocessedQueuedCount: 2, durationMs: 1_200, completedAtMs: 2_200,
    });
  });

  it('does not upgrade an ambiguous card to completed from a bare completed terminal without a final receipt', async () => {
    const bareKey = { ...key, turnId: 'om_bare_completed_no_final' };
    await store.prepare(bareKey, input);
    await store.update(bareKey, { kind: 'start' }, io);
    // The inactivity timeout settles ambiguous WITHOUT disconnected; that is the
    // case the finalDelivered guard protects.
    await store.update(bareKey, {
      kind: 'terminal', phase: 'ambiguous', durationMs: 1000, completedAtMs: 2000,
    }, io);
    await store.update(bareKey, {
      kind: 'terminal', phase: 'completed', durationMs: 1200, completedAtMs: 2200,
    }, io);
    expect(store.read(bareKey)).toMatchObject({ phase: 'ambiguous' });
    expect(store.read(bareKey)?.finalDelivered).not.toBe(true);
  });

  it('keeps progressDelivered monotonic: an explicit false after real progress cannot downgrade it', async () => {
    const monoKey = { ...key, turnId: 'om_progress_monotonic' };
    await store.prepare(monoKey, input);
    await store.update(monoKey, { kind: 'start' }, io);
    await store.update(monoKey, { kind: 'progress', text: '已经完成一半分析' }, io);
    await store.update(monoKey, { kind: 'terminal', phase: 'ambiguous', progressDelivered: true }, io);
    expect(store.read(monoKey)?.progressDelivered).toBe(true);
    // A repeated/replayed terminal whose daemon-side evidence read missed the
    // progress must not flip the durable flag back to false.
    await store.update(monoKey, { kind: 'terminal', phase: 'ambiguous', progressDelivered: false }, io);
    expect(store.read(monoKey)?.progressDelivered).toBe(true);
    const rendered = progressElements(store.read(monoKey)!);
    expect(rendered.some(element => String(element.content).includes(
      t('worker.turn_terminal_receipt.missing_final_progress', undefined, 'zh'),
    ))).toBe(true);
    expect(rendered.some(element => String(element.content).includes('已经完成一半分析'))).toBe(true);
  });

  it('does not append the generic missing-final warning when the terminal carried its own notice', async () => {
    const noticeKey = { ...key, turnId: 'om_terminal_notice' };
    await store.prepare(noticeKey, input);
    await store.update(noticeKey, { kind: 'start' }, io);
    await store.update(noticeKey, {
      kind: 'terminal', phase: 'ambiguous', notice: '⌛ 已按配置收敛并尝试中断',
    }, io);
    const rendered = progressElements(store.read(noticeKey)!);
    expect(rendered.some(element => String(element.content).includes('已按配置收敛'))).toBe(true);
    expect(rendered.some(element => String(element.content).includes('本轮未产出任何回复'))).toBe(false);
    expect(rendered.some(element => String(element.content).includes('已发出阶段结果'))).toBe(false);
  });

  it('replays the same PATCH after its remote acceptance was not acknowledged', async () => {
    await store.update(key, { kind: 'start' }, io);
    const patch = io.patch;
    io.patch = vi.fn(async (id, content) => { await patch(id, content); throw new Error('ACK lost'); });
    await expect(store.update(key, { kind: 'terminal', phase: 'cancelled' }, io)).rejects.toThrow('ACK lost');
    const pending = store.read(key)!.pendingPatch!;
    io.patch = vi.fn(patch);
    vi.mocked(io.patch).mockClear();
    await new TurnReplyCardStore(dir).update(key, { kind: 'recover' }, io);
    expect(io.patch).toHaveBeenCalledExactlyOnceWith(store.read(key)!.messageId, pending.content);
    expect(cards.size).toBe(1);
  });

  it('persists a sent next-step through failed publication and recovery without restoring the form', async () => {
    const next = { text: 'draft', payload: 'p', sig: 's', editable: true as const };
    await store.update(key, finalEvent('answer'), io);
    await store.update(key, { kind: 'terminal', phase: 'completed' }, io);
    await store.update(key, { kind: 'next_step', nextStep: next }, io);
    const messageId = store.read(key)!.messageId!;
    expect(store.findByMessageId(key.larkAppId, messageId)).toMatchObject(key);
    expect(store.findByMessageId('other-app', messageId)).toBeUndefined();
    const patch = io.patch;
    io.patch = vi.fn(async () => { throw new Error('ACK lost'); });
    await expect(store.update(key, { kind: 'next_step_sent', messageId, payload: 'p', sig: 's', prompt: 'edited' }, io))
      .rejects.toThrow('ACK lost');
    expect(store.read(key)?.nextStep).toMatchObject({ text: 'edited', sent: true });
    io.patch = vi.fn(patch);
    await new TurnReplyCardStore(dir).update(key, { kind: 'recover' }, io);
    expect(store.read(key)?.lastCard).not.toContain('botmux_next_step_prompt');
    expect(store.read(key)?.lastCard).toContain('edited');
    await store.update(key, { kind: 'next_step', nextStep: next }, io);
    expect(store.read(key)?.nextStep).toMatchObject({ text: 'edited', sent: true });
    await store.update(key, { kind: 'next_step', nextStep: { ...next, text: 'late draft', payload: 'new-p', sig: 'new-s' } }, io);
    expect(store.read(key)?.nextStep).toMatchObject({ text: 'edited', sent: true });
    await store.update(key, { kind: 'next_step' }, io);
    expect(store.read(key)?.nextStep).toMatchObject({ text: 'edited', sent: true });
    expect(store.read(key)?.lastCard).not.toContain('botmux_next_step_prompt');
    expect(io.send).toHaveBeenCalledTimes(1);
  });

  it('skips a corrupt earlier record when finding a valid card by message id', async () => {
    await store.update(key, { kind: 'start' }, io);
    const corrupt = join(store.directory, '00000000000000000000000000000000.json');
    writeFileSync(corrupt, '{broken');
    expect(store.findByMessageId(key.larkAppId, store.read(key)!.messageId!)).toMatchObject(key);
    expect(store.findByMessageId(key.larkAppId, 'missing')).toBeUndefined();
  });

  it('never follows a symlink while finding a card by message id', async () => {
    await store.update(key, { kind: 'start' }, io);
    const original = store.read(key)!;
    const otherKey = { ...key, turnId: 'om_symlink' };
    const target = join(dir, 'outside.json');
    writeFileSync(target, JSON.stringify({ ...original, ...otherKey, messageId: 'om_outside' }));
    symlinkSync(target, join(store.directory, store.id(otherKey) + '.json'));
    expect(store.findByMessageId(key.larkAppId, 'om_outside')).toBeUndefined();
    expect(store.findByMessageId(key.larkAppId, original.messageId!)).toMatchObject(key);
  });

  it('ignores a submission for a different message or signed suggestion', async () => {
    const next = { text: 'draft', payload: 'p', sig: 's', editable: true as const };
    await store.update(key, finalEvent('answer'), io);
    await store.update(key, { kind: 'terminal', phase: 'completed' }, io);
    await store.update(key, { kind: 'next_step', nextStep: next }, io);
    const messageId = store.read(key)!.messageId!;
    vi.mocked(io.patch).mockClear();
    for (const overrides of [{ messageId: 'other' }, { payload: 'other' }, { sig: 'other' }]) {
      await store.update(key, { kind: 'next_step_sent', messageId, payload: 'p', sig: 's', prompt: 'edited', ...overrides }, io);
    }
    expect(store.read(key)?.nextStep).toEqual(next);
    expect(io.patch).not.toHaveBeenCalled();
  });

  it('sets and clears the next-step row after completion, never by overflowing the answer', async () => {
    const next = { text: 'CI 绿了就合', payload: 'p', sig: 's' };
    await store.update(key, { kind: 'start' }, io);
    io.sendOverflow = vi.fn(async () => 'om_file');
    // An answer that fits on its own, but not together with the row.
    const fits = (text: string) => (['working', 'completed'] as const).every(phase => turnReplyCardRequestBytes(
      buildTurnReplyCard({ ...store.read(key)!, phase, finalCard: finalEvent(text).card, finalText: text }, presentation),
      input.chatId) <= TURN_REPLY_CARD_MAX_BYTES);
    let answer = '';
    for (const chunk of [4096, 1024, 256, 64, 16, 4, 1]) {
      while (fits(answer + '答'.repeat(chunk))) answer += '答'.repeat(chunk);
    }
    await store.update(key, finalEvent(answer), io);
    await store.update(key, { kind: 'terminal', phase: 'completed' }, io);
    expect(io.sendOverflow).not.toHaveBeenCalled();
    await store.update(key, { kind: 'next_step', nextStep: next }, io);
    expect(store.read(key)).toMatchObject({ nextStep: next, finalDelivered: true });
    expect(store.read(key)?.overflowMessageId).toBeUndefined();
    expect(io.sendOverflow).not.toHaveBeenCalled();
    expect(store.read(key)!.lastCard).not.toContain('botmux_next_step');
    // A shorter answer has room: the row shows, and clearing takes it off again.
    const roomyKey = { ...key, turnId: 'om_roomy' };
    await store.prepare(roomyKey, input);
    await store.update(roomyKey, { kind: 'start' }, io);
    await store.update(roomyKey, finalEvent('短答复'), io);
    await store.update(roomyKey, { kind: 'terminal', phase: 'completed' }, io);
    await store.update(roomyKey, { kind: 'next_step', nextStep: next }, io);
    expect(store.read(roomyKey)!.lastCard).toContain('botmux_next_step');
    await store.update(roomyKey, { kind: 'next_step' }, io);
    expect(store.read(roomyKey)?.nextStep).toBeUndefined();
    expect(store.read(roomyKey)!.lastCard).not.toContain('botmux_next_step');
  });

  it('leaves the next-step row off when chrome added after fitting would overflow the answer', async () => {
    const next = { text: 'CI 绿了就合', payload: 'p'.repeat(600), sig: 's'.repeat(43) };
    // Like the on-call control: the transport attaches it to the card that
    // buildTurnReplyCard already sized, and it is larger than the row.
    const control = { tag: 'column_set', element_id: 'botmux_oncall_group', columns: [{ tag: 'column', elements: [
      { tag: 'markdown', content: '人'.repeat(600) },
    ] }] };
    const withControl = (card: string) => {
      const parsed = JSON.parse(card);
      parsed.body.elements.push(control);
      return JSON.stringify(parsed);
    };
    io.render = record => withControl(buildTurnReplyCard(record, presentation));
    io.sendOverflow = vi.fn(async () => 'om_file');
    await store.update(key, { kind: 'start' }, io);
    // The largest answer whose card still fits once the control is on.
    const fits = (text: string) => (['working', 'completed'] as const).every(phase => turnReplyCardRequestBytes(
      io.render({ ...store.read(key)!, phase, finalCard: finalEvent(text).card, finalText: text }),
      input.chatId) <= TURN_REPLY_CARD_MAX_BYTES);
    let answer = '';
    for (const chunk of [4096, 1024, 256, 64, 16, 4, 1]) {
      while (fits(answer + '答'.repeat(chunk))) answer += '答'.repeat(chunk);
    }
    await store.update(key, finalEvent(answer), io);
    await store.update(key, { kind: 'terminal', phase: 'completed' }, io);
    // Sized on its own, the card still has room for the row...
    expect(buildTurnReplyCard({ ...store.read(key)!, nextStep: next }, presentation)).toContain('botmux_next_step');
    await store.update(key, { kind: 'next_step', nextStep: next }, io);
    // ...but with the control on it would not fit: the row stays off instead.
    expect(io.sendOverflow).not.toHaveBeenCalled();
    expect(store.read(key)?.overflowMessageId).toBeUndefined();
    expect(store.read(key)!.lastCard).not.toContain('botmux_next_step');
    expect(store.read(key)!.lastCard).toContain('答'.repeat(50));
  });

  it('drops the recap panel before the next-step row when chrome added after fitting would overflow the answer', async () => {
    const next = { text: 'CI 绿了就合', payload: 'p', sig: 's' };
    const markdown = '本轮改了终端渲染，测试已过。'.repeat(8);
    // Like the on-call control: attached by the transport to a card that
    // buildTurnReplyCard already sized, and larger than the panel.
    const control = { tag: 'column_set', element_id: 'botmux_oncall_group', columns: [{ tag: 'column', elements: [
      { tag: 'markdown', content: '人'.repeat(600) },
    ] }] };
    const withControl = (card: string) => {
      const parsed = JSON.parse(card);
      parsed.body.elements.push(control);
      return JSON.stringify(parsed);
    };
    io.render = record => withControl(buildTurnReplyCard(record, presentation));
    io.sendOverflow = vi.fn(async () => 'om_file');
    await store.update(key, { kind: 'start' }, io);
    // The largest answer whose card still fits with the control and the row on.
    const fits = (text: string) => (['working', 'completed'] as const).every(phase => turnReplyCardRequestBytes(
      io.render({ ...store.read(key)!, phase, finalCard: finalEvent(text).card, finalText: text, nextStep: next }),
      input.chatId) <= TURN_REPLY_CARD_MAX_BYTES);
    let answer = '';
    for (const chunk of [4096, 1024, 256, 64, 16, 4, 1]) {
      while (fits(answer + '答'.repeat(chunk))) answer += '答'.repeat(chunk);
    }
    await store.update(key, finalEvent(answer), io);
    await store.update(key, { kind: 'terminal', phase: 'completed' }, io);
    await store.update(key, { kind: 'next_step', nextStep: next }, io);
    expect(store.read(key)!.lastCard).toContain('botmux_next_step');
    // Sized on its own, the card still has room for the panel...
    expect(buildTurnReplyCard({ ...store.read(key)!, recap: { markdown } }, presentation)).toContain('botmux_turn_recap');
    await store.update(key, { kind: 'recap', markdown }, io);
    // ...but with the control on it would not fit: the panel goes first, the row stays.
    expect(io.sendOverflow).not.toHaveBeenCalled();
    expect(store.read(key)?.overflowMessageId).toBeUndefined();
    expect(store.read(key)!.lastCard).not.toContain('botmux_turn_recap');
    expect(store.read(key)!.lastCard).toContain('botmux_next_step');
    expect(store.read(key)!.lastCard).toContain('答'.repeat(50));
  });

  it('recovers an undelivered final and its existing overflow attachment without uploading again', async () => {
    await store.update(key, { kind: 'start' }, io);
    io.sendOverflow = vi.fn(async () => 'om_file');
    vi.mocked(io.patch).mockRejectedValue(new Error('PATCH unavailable'));
    await expect(store.update(key, finalEvent('Long answer '.repeat(8000)), io)).rejects.toThrow('PATCH unavailable');
    await expect(store.update(key, { kind: 'terminal', phase: 'completed' }, io)).rejects.toThrow('PATCH unavailable');
    expect(store.read(key)).toMatchObject({ phase: 'completed', overflowMessageId: 'om_file', pendingPatch: { final: true } });
    expect(store.read(key)?.finalDelivered).not.toBe(true);
    vi.mocked(io.patch).mockImplementation(async (id, content) => { cards.set(id, content); });
    await new TurnReplyCardStore(dir).update(key, { kind: 'recover' }, io);
    expect(store.read(key)).toMatchObject({ phase: 'completed', finalDelivered: true, overflowMessageId: 'om_file' });
    expect(store.read(key)?.pendingPatch).toBeUndefined();
    expect(io.sendOverflow).toHaveBeenCalledTimes(1);
    expect(io.send).toHaveBeenCalledTimes(1);
  });

  it('retains a failed recovery for another attempt and never recreates a withdrawn card', async () => {
    await store.update(key, { kind: 'start' }, io);
    vi.mocked(io.patch).mockRejectedValue(new Error('PATCH unavailable'));
    await expect(store.update(key, { kind: 'terminal', phase: 'cancelled' }, io)).rejects.toThrow();
    await expect(store.update(key, { kind: 'recover' }, io)).rejects.toThrow('PATCH unavailable');
    expect(store.read(key)?.pendingPatch).toBeDefined();
    vi.mocked(io.patch).mockRejectedValue(new Error('withdrawn'));
    await expect(store.update(key, { kind: 'recover' }, io)).rejects.toThrow('withdrawn');
    expect(store.read(key)?.withdrawn).toBe(true);
    vi.mocked(io.patch).mockClear();
    await store.update(key, { kind: 'recover' }, io);
    expect(io.patch).not.toHaveBeenCalled();
    expect(io.send).toHaveBeenCalledTimes(1);
  });

  it('persists image fallback during recovery before an unknown PATCH result', async () => {
    await store.update(key, { kind: 'start' }, io);
    vi.mocked(io.patch).mockRejectedValue(new Error('PATCH unavailable'));
    await expect(store.update(key, finalEvent('Answer. ![Preview](img_v3_rejected)'), io)).rejects.toThrow();
    await expect(store.update(key, { kind: 'terminal', phase: 'completed' }, io)).rejects.toThrow();
    vi.mocked(io.patch).mockImplementation(async (id, content) => {
      if (content.includes('![Preview]')) throw new Error('ErrCode: 200570; card contains invalid image keys (code: 230099)');
      cards.set(id, content);
      throw new Error('ACK lost');
    });
    await expect(store.update(key, { kind: 'recover' }, io)).rejects.toThrow('ACK lost');
    const pending = store.read(key)!.pendingPatch!;
    expect(pending.content).toContain('[Image omitted]');
    expect(pending.content).not.toContain('![Preview]');
    vi.mocked(io.patch).mockImplementation(async (id, content) => { cards.set(id, content); });
    await store.update(key, { kind: 'recover' }, io);
    expect(store.read(key)).toMatchObject({ phase: 'completed', omitImages: true, finalDelivered: true, lastCard: pending.content });
    expect(cards.size).toBe(1);
  });

  it('does not replay an obsolete payload when a newer revision fails before rendering', async () => {
    await store.update(key, { kind: 'start' }, io);
    vi.mocked(io.patch).mockRejectedValueOnce(new Error('PATCH unavailable'));
    await expect(store.update(key, { kind: 'progress', text: 'Old progress' }, io)).rejects.toThrow();
    const render = io.render;
    io.render = () => { throw new Error('render failed'); };
    await expect(store.update(key, { kind: 'terminal', phase: 'cancelled' }, io)).rejects.toThrow('render failed');
    io.render = render;
    vi.mocked(io.patch).mockClear();
    await store.update(key, { kind: 'recover' }, io);
    expect(io.patch).toHaveBeenCalledTimes(1);
    expect(vi.mocked(io.patch).mock.calls[0][1]).toContain('已停止');
    expect(store.read(key)).toMatchObject({ phase: 'cancelled' });
    expect(store.read(key)?.pendingPatch).toBeUndefined();
  });

  it('keeps an undelivered final hidden when recovering a legacy ambiguous record', async () => {
    await store.update(key, { kind: 'start' }, io);
    vi.mocked(io.patch).mockRejectedValue(new Error('PATCH unavailable'));
    await expect(store.update(key, finalEvent('LEGACY-UNDELIVERED-ANSWER'), io)).rejects.toThrow();
    await expect(store.update(key, { kind: 'terminal', phase: 'ambiguous' }, io)).rejects.toThrow();
    const legacy = store.read(key)!;
    delete legacy.pendingPatch;
    delete legacy.publishPending;
    writeFileSync(join(store.directory, `${store.id(key)}.json`), JSON.stringify(legacy));
    vi.mocked(io.patch).mockImplementation(async (id, content) => { cards.set(id, content); });
    await store.update(key, { kind: 'recover' }, io);
    expect(store.read(key)?.phase).toBe('ambiguous');
    expect(store.read(key)?.finalDelivered).not.toBe(true);
    expect(cards.get(legacy.messageId!)).not.toContain('LEGACY-UNDELIVERED-ANSWER');
  });

  it.each(['render', 'journal'] as const)('preserves legacy final visibility after a recovery %s failure', async failure => {
    await store.update(key, { kind: 'start' }, io);
    vi.mocked(io.patch).mockRejectedValue(new Error('PATCH unavailable'));
    await expect(store.update(key, finalEvent('LEGACY-UNDELIVERED-ANSWER'), io)).rejects.toThrow();
    await expect(store.update(key, { kind: 'terminal', phase: 'ambiguous' }, io)).rejects.toThrow();
    const legacy = store.read(key)!;
    delete legacy.pendingPatch;
    delete legacy.publishPending;
    writeFileSync(join(store.directory, `${store.id(key)}.json`), JSON.stringify(legacy));
    const render = io.render;
    const write = (store as any).write.bind(store);
    let restore: () => void;
    if (failure === 'render') {
      io.render = () => { throw new Error('recovery interrupted'); };
      restore = () => { io.render = render; };
    } else {
      const fault = vi.spyOn(store as any, 'write').mockImplementation((k: any, record: any) => {
        if (record.pendingPatch) throw new Error('recovery interrupted');
        return write(k, record);
      });
      restore = () => fault.mockRestore();
    }
    await expect(store.update(key, { kind: 'recover' }, io)).rejects.toThrow('recovery interrupted');
    expect(store.read(key)).toMatchObject({ publishPending: true, recoveryHideFinal: true });
    restore();
    vi.mocked(io.patch).mockImplementation(async (id, content) => { cards.set(id, content); });
    await new TurnReplyCardStore(dir).update(key, { kind: 'recover' }, io);
    expect(store.read(key)?.finalDelivered).not.toBe(true);
    expect(cards.get(legacy.messageId!)).not.toContain('LEGACY-UNDELIVERED-ANSWER');
    expect(store.read(key)?.publishPending).toBeUndefined();
    expect(store.read(key)?.recoveryHideFinal).toBeUndefined();
  });

  it('replaying the ambiguous settle card never marks an unseen final as delivered', async () => {
    await store.update(key, { kind: 'start' }, io);
    vi.mocked(io.patch).mockRejectedValue(new Error('PATCH unavailable'));
    // A non-terminal turn whose final PATCH was never acknowledged; the process
    // dies before the terminal event, so startup recovery settles the still-
    // working card as ambiguous and hides the unproven final.
    await expect(store.update(key, finalEvent('UNSEEN-ANSWER-PROBE'), io)).rejects.toThrow();
    expect(store.read(key)?.phase).toBe('working');
    await expect(store.update(key, { kind: 'recover' }, io)).rejects.toThrow();
    expect(store.read(key)).toMatchObject({ phase: 'ambiguous', pendingPatch: { final: false } });
    vi.mocked(io.patch).mockImplementation(async (id, content) => { cards.set(id, content); });
    await new TurnReplyCardStore(dir).update(key, { kind: 'recover' }, io);
    expect(store.read(key)?.finalDelivered).not.toBe(true);
    expect(cards.get(store.read(key)!.messageId!)).not.toContain('UNSEEN-ANSWER-PROBE');
  });

  it('settles a superseded turn after its in-flight initial POST is acknowledged', async () => {
    let acknowledge!: () => void;
    const send = io.send;
    io.send = vi.fn(async (content, uuid) => {
      await new Promise<void>(resolve => { acknowledge = resolve; });
      return send(content, uuid);
    });
    const start = store.update(key, { kind: 'start' }, io);
    await vi.waitFor(() => expect(io.send).toHaveBeenCalledTimes(1));
    const supersede = store.update(key, { kind: 'terminal', phase: 'superseded' }, io);
    acknowledge();
    await start;
    const retired = await supersede;
    expect(retired.record.phase).toBe('superseded');
    expect(cards.size).toBe(1);
    expect(io.send).toHaveBeenCalledTimes(1);
    expect(cards.get(retired.messageId!)).toContain('已由后续消息接续');
  });

  it('replays an unknown initial POST with its original UUID before marking it superseded', async () => {
    const send = io.send;
    io.send = vi.fn(async (content, uuid) => {
      await send(content, uuid);
      throw new Error('connection lost after acceptance');
    });
    await expect(store.update(key, { kind: 'start' }, io)).rejects.toThrow('connection lost');
    const original = vi.mocked(io.send).mock.calls[0];
    io.send = vi.fn(send);
    const retired = await new TurnReplyCardStore(dir).update(key, { kind: 'terminal', phase: 'superseded' }, io);
    expect(vi.mocked(io.send).mock.calls[0]).toEqual(original);
    expect(cards.size).toBe(1);
    expect(retired.record.pendingCreate).toBeUndefined();
    expect(cards.get(retired.messageId!)).toContain('已由后续消息接续');
  });

  it('silently retires a pure unpublished display under the publication barrier without creating a card', async () => {
    const retired = await store.update(key, { kind: 'display_retired', silent: true }, io);
    expect(retired.delivered).toBe(false);
    expect(io.beforeEffect).toHaveBeenCalledOnce();
    expect(io.send).not.toHaveBeenCalled();
    expect(io.patch).not.toHaveBeenCalled();
    expect(store.read(key)).toMatchObject({ phase: 'completed', displayRetired: true, progress: [] });
    const persisted = store.read(key);
    const replay = await new TurnReplyCardStore(dir).update(key, { kind: 'display_retired', silent: true }, io);
    expect(replay.delivered).toBe(false);
    expect(store.read(key)).toEqual(persisted);
    expect(io.send).not.toHaveBeenCalled();
    expect(io.patch).not.toHaveBeenCalled();
    await new TurnReplyCardStore(dir).update(key, { kind: 'recover' }, io);
    expect(io.send).not.toHaveBeenCalled();
  });

  it('replays silent native-CoT retirement without creating a ghost bubble or answer card', async () => {
    const nativeKey = await nativeTurn('om_native_silent_replay');
    await store.noteExternalFinal(nativeKey, input.chatId);
    await store.update(nativeKey, { kind: 'display_retired', silent: true }, io);
    const persisted = store.read(nativeKey);
    await new TurnReplyCardStore(dir).update(nativeKey, { kind: 'display_retired', silent: true }, io);
    expect(store.read(nativeKey)).toEqual(persisted);
    expect(io.beforeCreate).not.toHaveBeenCalled();
    expect(io.send).not.toHaveBeenCalled();
    expect(io.patch).not.toHaveBeenCalled();
  });

  it('replays an unknown initial POST with its original UUID before silently retiring its display', async () => {
    const send = io.send;
    io.send = vi.fn(async (content, uuid) => {
      await send(content, uuid);
      throw new Error('connection lost after acceptance');
    });
    await expect(store.update(key, { kind: 'start' }, io)).rejects.toThrow('connection lost');
    const original = vi.mocked(io.send).mock.calls[0];
    io.send = vi.fn(send);
    const retired = await new TurnReplyCardStore(dir).update(key, { kind: 'display_retired', silent: true }, io);
    expect(vi.mocked(io.send).mock.calls[0]).toEqual(original);
    expect(io.patch).toHaveBeenCalledOnce();
    expect(retired.record).toMatchObject({
      messageId: original[1], phase: 'completed', displayRetired: true,
    });
    expect(retired.record.pendingCreate).toBeUndefined();
    expect(retired.record.pendingPatch).toBeUndefined();
    expect(retired.record.publishPending).toBeUndefined();
  });

  it.each(['working', 'completed'] as const)('publishes a persisted %s final instead of treating its unseen record as an empty display', async phase => {
    const answer = finalEvent('FINAL-PERSISTED-BEFORE-PUBLICATION');
    const legacy = { ...store.read(key)!, phase,
      finalCard: answer.card, finalText: answer.text, finalSource: answer.source };
    writeFileSync(join(store.directory, `${store.id(key)}.json`), JSON.stringify(legacy));
    const retired = await store.update(key, { kind: 'display_retired', silent: true }, io);
    expect(io.send).toHaveBeenCalledOnce();
    expect(retired.record).toMatchObject({ phase: 'completed', finalText: answer.text, finalDelivered: true });
    expect(cards.get(retired.messageId!)).toContain(answer.text);
  });

  it('preserves an existing terminal outcome and its facts during silent retirement', async () => {
    const terminal = { ...store.read(key)!, phase: 'failed' as const,
      progress: ['original failure'], durationMs: 456, completedAtMs: 123 };
    writeFileSync(join(store.directory, `${store.id(key)}.json`), JSON.stringify(terminal));
    await new TurnReplyCardStore(dir).update(key, { kind: 'display_retired', silent: true }, io);
    const retired = store.read(key)!;
    expect(retired).toMatchObject({
      phase: 'failed', progress: ['original failure'], durationMs: 456, completedAtMs: 123,
    });
    expect(retired.displayRetired).not.toBe(true);
    expect(io.beforeEffect).toHaveBeenCalled();
    expect(io.send).toHaveBeenCalledOnce();
    expect(cards.get(retired.messageId!)).toContain('original failure');
  });

  it('leaves an unpublished record untouched when the publication barrier rejects ownership', async () => {
    const before = store.read(key);
    io.beforeEffect = vi.fn(() => { throw new Error('stale worker'); });
    await expect(store.update(key, { kind: 'display_retired', silent: true }, io)).rejects.toThrow('stale worker');
    expect(store.read(key)).toEqual(before);
    expect(io.send).not.toHaveBeenCalled();
    expect(io.patch).not.toHaveBeenCalled();
  });

  it('keeps the pending diagram POST unchanged when its first receipt is missing', async () => {
    const event = { ...finalEvent(), card: buildCanonicalFinalReplyCard({
      markdown: '![Mermaid](img_v3_flow)', mermaidWidths: new Map([['img_v3_flow', 360]]),
    }) };
    const rejected = new Error('ErrCode: 10002; img mode is not supported (code: 230099)');
    const send = vi.fn(io.send).mockRejectedValueOnce(new Error('ACK lost')).mockRejectedValueOnce(rejected);
    await expect(store.update(key, event, { ...io, send })).rejects.toThrow('ACK lost');
    await expect(new TurnReplyCardStore(dir).update(key, event, { ...io, send })).rejects.toBe(rejected);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
    expect(hasPriorUncertainCardAttempt(rejected)).toBe(true);
    expect(store.read(key)?.pendingCreate?.content).toContain('360px');
  });

  it('rechecks the POST deduplication window after a slow diagram rejection', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      const event = { ...finalEvent(), card: buildCanonicalFinalReplyCard({
        markdown: '![Mermaid](img_v3_flow)', mermaidWidths: new Map([['img_v3_flow', 360]]),
      }) };
      const send = vi.fn(async () => {
        now.mockReturnValue(Date.now() + 241_000);
        throw new Error('ErrCode: 10002; invalid column width (code: 230099)');
      });
      await expect(store.update(key, event, { ...io, send })).rejects.toThrow('window expired');
      expect(send).toHaveBeenCalledTimes(1);
    } finally { now.mockRestore(); }
  });

  it.each([false, true])('persists full-width diagrams before an interrupted retry (existing=%s)', async existing => {
    if (existing) await store.update(key, { kind: 'start' }, io);
    const event = { ...finalEvent('source', 'bridge'), card: buildCanonicalFinalReplyCard({
      markdown: '**Title**\n\n![Mermaid](img_v3_flow)\n\nEnd',
      mermaidWidths: new Map([['img_v3_flow', 360]]),
    }) };
    const attempts: { content: string; identity: string }[] = [];
    const send = io.send;
    const patch = io.patch;
    const deliver = async (content: string, identity: string) => {
      attempts.push({ content, identity });
      if (attempts.length === 1) throw new Error('ErrCode: 10002; invalid column width (code: 230099)');
      if (existing) await patch(identity, content);
      else await send(content, identity);
      if (attempts.length === 2) throw new Error('connection reset after acceptance');
      return identity;
    };
    io.send = (content, uuid) => deliver(content, uuid);
    io.patch = async (id, content) => { await deliver(content, id); };
    await expect(store.update(key, event, io)).rejects.toThrow('connection reset');
    const record = store.read(key)!;
    expect(record.finalText).toBe('source');
    expect(record.finalCard).not.toContain('bm_mermaid_');
    expect(record.omitImages).not.toBe(true);
    expect((record.pendingPatch ?? record.pendingCreate)?.content).toBe(attempts[1].content);
    expect(attempts[0].content).toContain('360px');
    const result = await new TurnReplyCardStore(dir).update(key, event, io);
    expect(attempts).toHaveLength(3);
    expect(new Set(attempts.map(a => a.identity)).size).toBe(1);
    if (!existing) expect(attempts[1]).toEqual(attempts[2]);
    for (const { content } of attempts.slice(1)) {
      expect(content).not.toContain('bm_mermaid_');
      expect(content).toContain('![](img_v3_flow)');
      expect(content).toContain('**Title**');
    }
    expect(result.record.lastCard).toBe(attempts[2].content);
    expect(result.record.finalDelivered).toBe(true);
    expect(cards.size).toBe(1);
  });

  it.each([false, true])('persists an image-free final after provider rejection with an existing card=%s', async existing => {
    if (existing) await store.update(key, { kind: 'start' }, io);
    const send = io.send;
    const patch = io.patch;
    const rejectImages = (content: string) => {
      if (content.includes('![Preview]')) {
        throw new Error('ErrCode: 200570; card contains invalid image keys (code: 230099)');
      }
    };
    io.send = vi.fn(async (content, uuid) => { rejectImages(content); return send(content, uuid); });
    io.patch = vi.fn(async (id, content) => { rejectImages(content); return patch(id, content); });
    const final = await store.update(key, finalEvent('Answer. ![Preview](img_v3_rejected)', 'bridge'), io);
    expect(final.delivered).toBe(true);
    expect(final.card).toContain('Answer.');
    expect(final.card).toContain('[Image omitted]');
    expect(final.record.finalCard).not.toContain('![Preview]');
    expect(final.record.lastCard).toBe(final.card);
    expect(cards.size).toBe(1);
    if (!existing) {
      expect(vi.mocked(io.send).mock.calls.map(call => call[1])).toEqual([final.messageId, final.messageId]);
      expect(io.patch).not.toHaveBeenCalled();
    }
    const recovered = new TurnReplyCardStore(dir);
    const terminal = await recovered.update(key, { kind: 'terminal', phase: 'completed' }, io);
    expect(terminal.messageId).toBe(final.messageId);
    expect(terminal.card).not.toContain('![Preview]');
    expect(terminal.card).toContain('Answer.');
    expect(terminal.record.finalDelivered).toBe(true);
    expect(terminal.record.lastCard).toBe(cards.get(final.messageId ?? ''));
    expect(cards.size).toBe(1);
  });

  it.each([false, true])('recovers an unknown image-free delivery result with an existing card=%s', async existing => {
    if (existing) await store.update(key, { kind: 'start' }, io);
    const send = io.send;
    const patch = io.patch;
    const requests: { content: string; identity: string }[] = [];
    let disconnect = true;
    const deliver = async (content: string, identity: string) => {
      requests.push({ content, identity });
      if (content.includes('![Preview]')) {
        throw new Error('ErrCode: 200570; card contains invalid image keys (code: 230099)');
      }
      if (existing) await patch(identity, content);
      else await send(content, identity);
      if (disconnect) { disconnect = false; throw new Error('connection reset after acceptance'); }
      return identity;
    };
    io.send = (content, uuid) => deliver(content, uuid);
    io.patch = async (id, content) => { await deliver(content, id); };
    const event = finalEvent('Answer. ![Preview](img_v3_rejected)', 'bridge');
    await expect(store.update(key, event, io)).rejects.toThrow('connection reset');
    expect(store.read(key)?.finalDelivered).not.toBe(true);
    const recovered = new TurnReplyCardStore(dir);
    const final = await recovered.update(key, event, io);
    expect(requests).toHaveLength(3);
    expect(requests[2].identity).toBe(requests[1].identity);
    // POST retries freeze the exact body; PATCH may refresh elapsed time.
    if (!existing) expect(requests[2]).toEqual(requests[1]);
    expect(requests[2].content).not.toContain('![Preview]');
    expect(requests[2].content).toContain('Answer.');
    expect(final.record.finalCard).not.toContain('![Preview]');
    expect(final.record.lastCard).toBe(requests[2].content);
    expect(cards.size).toBe(1);
    expect(final.record.finalDelivered).toBe(true);
  });

  it.each([false, true])('rechecks ownership before an image fallback with an existing card=%s', async existing => {
    if (existing) await store.update(key, { kind: 'start' }, io);
    let owned = true;
    io.beforeEffect = () => { if (!owned) throw new Error('stale worker'); };
    const reject = vi.fn(async () => {
      owned = false;
      throw new Error('ErrCode: 200570; card contains invalid image keys (code: 230099)');
    });
    io.send = reject;
    io.patch = reject;
    await expect(store.update(key, finalEvent('Answer. ![Preview](img_v3_rejected)'), io)).rejects.toThrow('stale worker');
    expect(reject).toHaveBeenCalledOnce();
    expect(store.read(key)?.finalDelivered).not.toBe(true);
  });

  it('keeps the exact pending body after an unrelated card rejection', async () => {
    const send = io.send;
    io.send = vi.fn().mockRejectedValueOnce(new Error('Invalid card schema (code: 230099)')).mockImplementation(send);
    const event = finalEvent('Answer. ![Preview](img_v3_valid)');
    await expect(store.update(key, event, io)).rejects.toThrow('Invalid card schema');
    const pending = store.read(key)?.pendingCreate;
    expect(pending?.content).toContain('![Preview](img_v3_valid)');
    const final = await new TurnReplyCardStore(dir).update(key, event, io);
    expect(vi.mocked(io.send).mock.calls[1]).toEqual(vi.mocked(io.send).mock.calls[0]);
    expect(final.record.finalCard).toContain('![Preview](img_v3_valid)');
  });

  it('updates tools, progress and final in the original message, then preserves it for the next turn', async () => {
    const start = await store.update(key, { kind: 'start' }, io);
    await store.update(key, { kind: 'progress', text: '正在检查仓库' }, io);
    await store.update(key, { kind: 'tools', tools: [{ id: 't1', name: 'Read', subject: 'README.md', result: 'contents' }] }, io);
    const final = await store.update(key, finalEvent(), io);
    await store.update(key, { kind: 'terminal', phase: 'completed', durationMs: 1400 }, io);
    expect(final.messageId).toBe(start.messageId);
    expect(io.send).toHaveBeenCalledTimes(1);
    const body = cards.get(start.messageId!)!;
    expect(body).toContain('完整答复');
    expect(body).toContain('正在检查仓库');
    expect(body).toContain('README.md');
    expect(body).toContain('collapsible_panel');
    const historyText = extractCardContent(body);
    expect(historyText).toContain('完整答复');
    expect(historyText).toContain('README.md');
    expect(body).not.toContain('stop_turn');
    const nextKey = { ...key, turnId: 'om_next' };
    await store.prepare(nextKey, input);
    await store.update(nextKey, { kind: 'start' }, io);
    expect(cards.size).toBe(2);
    expect(cards.get(start.messageId!)).toBe(body);
  });

  it('keeps thinking in unified cards while hiding tool calls and commands', async () => {
    io.render = record => buildTurnReplyCard(record, { ...presentation, showTools: false });
    const started = await store.update(key, { kind: 'start' }, io);
    await store.update(key, { kind: 'tools',
      tools: [{ id: 't1', name: 'ExecCommand', subject: 'SECRET_TOOL_COMMAND_MARKER', result: 'SECRET_RESULT_MARKER' }],
      activity: [
        { kind: 'thinking', id: 'thinking:1', text: 'VISIBLE_THINKING_MARKER' },
        { kind: 'tool', id: 't1' },
      ],
    }, io);
    const workingCard = cards.get(started.messageId!)!;
    const finalCard = (await store.update(key, finalEvent(), io)).card!;
    const completedCard = (await store.update(key, { kind: 'terminal', phase: 'completed' }, io)).card!;
    for (const card of [workingCard, finalCard, completedCard]) {
      expect(card).toContain('VISIBLE_THINKING_MARKER');
      expect(card).not.toContain('SECRET_TOOL_COMMAND_MARKER');
      expect(card).not.toContain('SECRET_RESULT_MARKER');
      expect(card).not.toContain('ExecCommand');
      // gate①: the panel title must not leak a tool count either.
      expect(card).not.toContain('次工具调用');
    }
    expect(store.read(key)?.tools).toHaveLength(1);
    // English rendering: singular "tool call" must be hidden too (covers both
    // "tool call" and "tool calls"); positive assertions pin the fixture.
    const hiddenEn = buildTurnReplyCard(store.read(key)!, { ...presentation, showTools: false, locale: 'en' });
    expect(hiddenEn).not.toContain('tool call');
    const shownZh = buildTurnReplyCard(store.read(key)!, { ...presentation, showTools: true });
    expect(shownZh).toContain('次工具调用');
    const shownEn = buildTurnReplyCard(store.read(key)!, { ...presentation, showTools: true, locale: 'en' });
    expect(shownEn).toContain('tool call');
  });

  it('retains tools across a burst of progress patches without losing stored history or creating another message', async () => {
    const tools = Array.from({ length: 5 }, (_, i) => ({ id: `t${i}`, name: `TOOL_${i}`, subject: '' }));
    const start = await store.update(key, { kind: 'tools', tools }, io);
    for (let i = 0; i < 30; i++) {
      await store.update(key, { kind: 'progress', text: `PROGRESS_${i}` }, io);
    }
    await store.update(key, finalEvent(), io);
    await store.update(key, { kind: 'terminal', phase: 'completed' }, io);
    expect(io.send).toHaveBeenCalledTimes(1);
    expect(new Set(vi.mocked(io.patch).mock.calls.map(([id]) => id))).toEqual(new Set([start.messageId]));
    const final = new TurnReplyCardStore(dir).read(key)!;
    expect(final.progress).toHaveLength(30);
    expect(final.activity).toHaveLength(35);
    expect(final.tools).toEqual(tools);
    const body = cards.get(start.messageId!)!;
    expect(body).toContain('完整答复');
    for (const tool of tools) expect(body).toContain(`**${tool.name}**`);
    expect(body).toContain('PROGRESS_29');
    expect(body).toContain('PROGRESS_0');
  });

  it.each([false, true])('preserves interim narration in the same card with extended thinking=%s', async withThinking => {
    const entries: CotEntry[] = [
      { kind: 'text', text: '先检查项目配置' },
      { kind: 'tool_call', id: 'read', name: 'Read', args: '{}', subject: 'config.ts' },
      { kind: 'tool_result', id: 'read', result: 'config contents' },
      { kind: 'text', text: '配置已确认，继续运行测试' },
      { kind: 'tool_call', id: 'test', name: 'Bash', args: '{}', subject: 'bun run test' },
      ...(withThinking ? [{ kind: 'thinking' as const, text: '确认两项检查的结果一致' }] : []),
    ];
    const update = (snapshot: CotEntry[]) => store.update(key, {
      kind: 'tools', tools: publicReplyCardTools(snapshot, true), activity: publicReplyCardActivity(snapshot),
    }, io);
    const started = await update(entries.slice(0, 3));
    await update(entries);
    await update(entries); // Repeated cumulative snapshots must not duplicate narration.

    const persisted = new TurnReplyCardStore(dir).read(key)!;
    expect(persisted.activity?.map(item => item.kind)).toEqual([
      'thinking', 'tool', 'thinking', 'tool', ...(withThinking ? ['thinking'] : []),
    ]);
    const narration = ['先检查项目配置', '配置已确认，继续运行测试', ...(withThinking ? ['确认两项检查的结果一致'] : [])];
    expect(persisted.activity?.flatMap(item => item.kind === 'thinking' ? [item.text] : [])).toEqual(narration);
    expect(persisted.tools).toEqual([
      { id: 'read', name: 'Read', subject: 'config.ts', completed: true, result: 'config contents' },
      { id: 'test', name: 'Bash', subject: 'bun run test' },
    ]);
    for (const text of narration) expect(cards.get(started.messageId!)).toContain(text);

    await store.update(key, finalEvent(), io);
    await store.update(key, { kind: 'terminal', phase: 'completed' }, io);
    expect(io.send).toHaveBeenCalledTimes(1);
    const finished = new TurnReplyCardStore(dir).read(key)!;
    expect(finished.messageId).toBe(started.messageId);
    expect(finished.finalText).toBe('完整答复');
    const history = extractCardContent(cards.get(started.messageId!)!);
    for (const text of narration) expect(history.split(text)).toHaveLength(2);
    const hidden = buildTurnReplyCard(finished, { ...presentation, showProcess: false });
    expect(hidden).toContain('完整答复');
    for (const text of narration) expect(hidden).not.toContain(text);
  });

  it('truncates only the card view of oversized CLI activity without sending an extra file or losing stored text', async () => {
    const narration = '旁白\n'.repeat(5000);
    const subject = '完整命令参数'.repeat(1000);
    const result = '完整工具结果\n'.repeat(5000);
    const entries: CotEntry[] = [
      { kind: 'text', text: narration },
      { kind: 'tool_call', id: 'long', name: 'Bash', args: '{}', subject },
      { kind: 'tool_result', id: 'long', result },
    ];
    io.sendOverflow = vi.fn(async () => 'om_unwanted');
    const start = await store.update(key, { kind: 'tools', tools: publicReplyCardTools(entries, true), activity: publicReplyCardActivity(entries) }, io);
    await store.update(key, { kind: 'progress', text: '正在整理结果' }, io);
    await store.update(key, finalEvent(), io);
    await store.update(key, { kind: 'terminal', phase: 'completed' }, io);
    expect(io.send).toHaveBeenCalledTimes(1);
    expect(io.sendOverflow).not.toHaveBeenCalled();
    for (const [, body] of vi.mocked(io.patch).mock.calls) {
      expect(body).toContain('已截断');
      expect(turnReplyCardRequestBytes(body, input.chatId)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    }
    const saved = new TurnReplyCardStore(dir).read(key)!;
    expect(saved.activity).toContainEqual({ kind: 'thinking', id: 'thinking:0', text: narration });
    expect(saved.tools).toEqual([{ id: 'long', name: 'Bash', subject, result, completed: true }]);
    expect(saved.finalDelivered).toBe(true);
    expect(cards.get(start.messageId!)!).toContain('完整答复');
  });

  it('selects the deliberate-silence receipt branch for a nothing-to-send turn', async () => {
    await store.update(key, { kind: 'start' }, io);
    await store.update(key, { kind: 'terminal', phase: 'completed', silent: true }, io);
    const saved = store.read(key)!;
    expect(saved.silentTurn).toBe(true);
    // Branch selection is pinned through the i18n key, not the wording.
    expect(progressElements(saved, 'zh')[0].content).toContain(silentReceipt('zh'));
    expect(progressElements(saved, 'en')[0].content).toContain(silentReceipt('en'));
    expect(statusElement(saved)).toBeDefined();
  });

  it('selects the generic missing-answer branch for a completed turn that was not deliberately silent', async () => {
    await store.update(key, { kind: 'start' }, io);
    await store.update(key, { kind: 'terminal', phase: 'completed' }, io);
    const saved = store.read(key)!;
    expect(saved.silentTurn).toBeUndefined();
    const bodies = progressElements(saved);
    expect(bodies).toHaveLength(1);
    expect(bodies[0].content.trim().length).toBeGreaterThan(0);
    expect(buildTurnReplyCard(saved, presentation)).not.toContain(silentReceipt());
  });

  it('shows the worktree preparation stage instead of a generic waiting label', async () => {
    const stageKey = { ...key, turnId: 'om_worktree_stage' };
    await store.prepare(stageKey, input);
    await store.update(stageKey, { kind: 'stage', stage: 'worktree_preparing' }, io);
    const saved = store.read(stageKey)!;
    expect(saved).toMatchObject({ phase: 'working', stage: 'worktree_preparing' });
    const bodies = progressElements(saved);
    expect(bodies.some(element => String(element.content).includes(
      t('worker.turn_reply_stage.worktree_preparing', undefined, 'zh'),
    ))).toBe(true);
  });

  it('distinguishes delivered partial progress from a turn that produced no reply', async () => {
    await store.update(key, { kind: 'start' }, io);
    await store.update(key, { kind: 'progress', text: '已完成截图，正在上传' }, io);
    await store.update(key, { kind: 'terminal', phase: 'completed' }, io);
    const withProgress = progressElements(store.read(key)!);
    expect(withProgress.some(element => String(element.content).includes(
      t('worker.turn_terminal_receipt.missing_final_progress', undefined, 'zh'),
    ))).toBe(true);

    const emptyKey = { ...key, turnId: 'om_no_progress_at_all' };
    await store.prepare(emptyKey, input);
    await store.update(emptyKey, { kind: 'terminal', phase: 'completed', progressDelivered: false }, io);
    const withoutProgress = progressElements(store.read(emptyKey)!);
    expect(withoutProgress.some(element => String(element.content).includes(
      t('worker.turn_terminal_receipt.missing_final_no_output', undefined, 'zh'),
    ))).toBe(true);
  });

  it('renders no reply-status body when the final was delivered as a separate message, even with a silent terminal', async () => {
    await store.update(key, { kind: 'start' }, io);
    // `botmux send` already delivered the answer externally (cli noteExternalFinal).
    expect(await store.noteExternalFinal(key, input.chatId)).toBe(true);
    // The worker still classifies the bare sentinel turn as nothing_to_send.
    await store.update(key, { kind: 'terminal', phase: 'completed', silent: true }, io);
    const saved = store.read(key)!;
    expect(saved.externalFinal).toBe(true);
    expect(saved.silentTurn).toBe(true);
    // Delivery fact overrides the silence inference: no receipt, no missing-answer warning.
    expect(buildTurnReplyCard(saved, presentation)).not.toContain(silentReceipt());
    expect(progressElements(saved)).toHaveLength(0);
    expect(statusElement(saved)).toBeDefined();
  });

  it('renders no missing-answer warning for an externally delivered turn without a silence marker', async () => {
    await store.update(key, { kind: 'start' }, io);
    await store.noteExternalFinal(key, input.chatId);
    await store.update(key, { kind: 'terminal', phase: 'completed' }, io);
    const saved = store.read(key)!;
    expect(progressElements(saved)).toHaveLength(0);
    expect(buildTurnReplyCard(saved, presentation)).not.toContain(silentReceipt());
  });

  it('still shows live progress text on an externally delivered turn when progress exists', async () => {
    await store.update(key, { kind: 'start' }, io);
    await store.update(key, { kind: 'progress', text: '正在核对' }, io);
    await store.noteExternalFinal(key, input.chatId);
    await store.update(key, { kind: 'terminal', phase: 'completed', silent: true }, io);
    const bodies = progressElements(store.read(key)!);
    expect(bodies).toHaveLength(1);
    expect(bodies[0].content).toContain('正在核对');
    expect(buildTurnReplyCard(store.read(key)!, presentation)).not.toContain(silentReceipt());
  });

  it('shrinks the card to a receipt once the answer went out apart, keeping progress in the collapsed activity', () => {
    const base = { ...key, version: 1 as const, mode: 'unified' as const, chatId: 'oc_test', rootId: 'om_root', createdAtMs: 1,
      phase: 'completed' as const, durationMs: 3000, progress: ['earlier note', 'latest note'], tools: [], externalFinal: true };
    const elements = (over: object) => JSON.parse(buildTurnReplyCard({ ...base, ...over } as any,
      { showProcess: true, showToolResults: false, canStop: false })).body.elements as any[];
    const receipt = elements({ answerApart: true });
    expect(receipt.map(e => e.element_id).filter((id: string) => id?.startsWith('botmux_turn_')))
      .toEqual(['botmux_turn_status', 'botmux_turn_process']);
    expect(receipt.find(e => e.element_id === 'botmux_turn_process')).toMatchObject({ expanded: false });
    expect(JSON.stringify(receipt)).toContain('latest note');
    // Still running, or another reason for the separate message: unchanged.
    for (const over of [{ answerApart: true, phase: 'working' }, {}]) {
      expect(elements(over).find(e => e.element_id === 'botmux_turn_progress_0')?.content).toContain('latest note');
    }
  });

  it('hands a refused answer\'s attachment over, so a later answer repeating earlier progress is not taken for it', async () => {
    let refuse = true;
    const refusing = { ...io, sendOverflow: async () => 'om_attachment', patch: async () => { if (refuse) throw new Error('refused'); } };
    await store.update(key, { kind: 'progress', text: 'short' }, { ...refusing, patch: async () => {} });
    const long = '长'.repeat(20_000);
    const card = (text: string) => JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: text }] } });
    await expect(store.update(key, { kind: 'final', text: long, card: card(long), source: 'explicit' }, refusing)).rejects.toThrow('refused');
    expect(await store.noteRejectedFinalDeliveredExternally(key, input.chatId, { delivered: false, source: 'explicit', apart: true }))
      .toMatchObject({ updated: true, attachmentMessageId: 'om_attachment' });
    refuse = false;
    await store.update(key, { kind: 'final', text: 'short', card: card('short'), source: 'explicit' }, refusing);
    expect(store.read(key)).toMatchObject({ finalDelivered: true, finalText: 'short' });
    expect(store.read(key)?.overflowMessageId).toBeUndefined();
  });

  it('keeps final-patch uncertainty through a failed re-render and clears it only on delivery', async () => {
    await store.update(key, { kind: 'start' }, io);
    vi.mocked(io.patch).mockRejectedValueOnce(new Error('provider ACK lost'));
    await expect(store.update(key, finalEvent(), io)).rejects.toThrow('provider ACK lost');
    expect(store.read(key)?.pendingPatch?.final).toBe(true);

    // The next state revision invalidates the old body, then fails before it can
    // install another pendingPatch. The historical uncertainty must survive.
    await expect(store.update(key, finalEvent(), {
      ...io, render: () => { throw new Error('render interrupted'); },
    })).rejects.toThrow('render interrupted');
    let saved = store.read(key)!;
    expect(saved.pendingPatch).toBeUndefined();
    expect(saved.finalPatchMayHaveCommitted).toBe(true);

    await store.update(key, finalEvent(), io);
    saved = store.read(key)!;
    expect(saved.finalDelivered).toBe(true);
    expect(saved.finalPatchMayHaveCommitted).toBeUndefined();
  });

  it('does not set a refresh flag when externalFinal is marked before the terminal settles', async () => {
    await store.update(key, { kind: 'start' }, io);
    await store.noteExternalFinal(key, input.chatId);
    // Not terminal/published yet: the upcoming terminal update renders the flag itself.
    expect(store.read(key)!.publishPending).toBeUndefined();
    await store.update(key, { kind: 'terminal', phase: 'completed', silent: true }, io);
    expect(store.read(key)!.publishPending).toBeUndefined();
  });

  it.each([
    ['silent', { phase: 'completed' as const, silent: true }, true],
    ['non-silent', { phase: 'completed' as const }, false],
  ])('refreshes an already-published terminal card when externalFinal arrives late (%s)', async (_name, terminalEvent, isSilent) => {
    await store.update(key, { kind: 'start' }, io);
    await store.update(key, { kind: 'terminal', ...terminalEvent }, io);
    const published = store.read(key)!;
    expect(published.messageId).toBeDefined();
    if (isSilent) expect(published.lastCard).toContain(silentReceipt());
    const patchesBefore = vi.mocked(io.patch).mock.calls.length;

    // The CLI marks external delivery only after the card has settled.
    expect(await store.noteExternalFinal(key, input.chatId)).toBe(true);
    const marked = store.read(key)!;
    expect(marked.externalFinal).toBe(true);
    expect(marked.publishPending).toBe(true);

    // The daemon-side publisher's recover/sweep picks up the dirty flag and
    // re-renders (the CLI process itself has no transport).
    await new TurnReplyCardStore(dir).update(key, { kind: 'recover' }, io);
    const recovered = store.read(key)!;
    expect(vi.mocked(io.patch).mock.calls.length).toBeGreaterThan(patchesBefore);
    expect(recovered.publishPending).toBeUndefined();
    expect(recovered.lastCard).not.toContain(silentReceipt());
    expect(progressElements(recovered)).toHaveLength(0);
  });

  it('re-renders instead of replaying a stale pendingPatch when externalFinal invalidates it', async () => {
    // The terminal PATCH fails, leaving a pendingPatch that carries the wrong body.
    const realPatch = vi.mocked(io.patch).getMockImplementation()!;
    vi.mocked(io.patch).mockImplementation(async () => { throw new Error('PATCH unavailable'); });
    await store.update(key, { kind: 'start' }, io);
    await expect(store.update(key, { kind: 'terminal', phase: 'completed', silent: true }, io)).rejects.toThrow('PATCH unavailable');
    const stuck = store.read(key)!;
    expect(stuck.pendingPatch).toBeDefined();
    expect(stuck.pendingPatch!.content).toContain(silentReceipt());

    // Transport recovers; the external-final mark is a render revision.
    vi.mocked(io.patch).mockImplementation(realPatch);
    expect(await store.noteExternalFinal(key, input.chatId)).toBe(true);
    const marked = store.read(key)!;
    expect(marked.externalFinal).toBe(true);
    expect(marked.pendingPatch).toBeUndefined();
    expect(marked.publishPending).toBe(true);

    // recover must re-render from the latest record, not replay the stale body.
    const patchesBefore = vi.mocked(io.patch).mock.calls.length;
    await new TurnReplyCardStore(dir).update(key, { kind: 'recover' }, io);
    const recovered = store.read(key)!;
    expect(vi.mocked(io.patch).mock.calls.length).toBeGreaterThan(patchesBefore);
    expect(recovered.pendingPatch).toBeUndefined();
    expect(recovered.publishPending).toBeUndefined();
    expect(recovered.lastCard).not.toContain(silentReceipt());
    expect(progressElements(recovered)).toHaveLength(0);

    // A second recover is now a genuine no-op.
    const patchesAfter = vi.mocked(io.patch).mock.calls.length;
    await new TurnReplyCardStore(dir).update(key, { kind: 'recover' }, io);
    expect(vi.mocked(io.patch).mock.calls.length).toBe(patchesAfter);
  });

  it('keeps the refresh evidence when the re-render PATCH after a late mark also fails', async () => {
    const realPatch = vi.mocked(io.patch).getMockImplementation()!;
    vi.mocked(io.patch).mockImplementation(async () => { throw new Error('PATCH unavailable'); });
    await store.update(key, { kind: 'start' }, io);
    await expect(store.update(key, { kind: 'terminal', phase: 'completed', silent: true }, io)).rejects.toThrow('PATCH unavailable');
    vi.mocked(io.patch).mockImplementation(realPatch);
    await store.noteExternalFinal(key, input.chatId);

    // recover re-renders, but this PATCH fails too: evidence must survive.
    vi.mocked(io.patch).mockImplementation(async () => { throw new Error('still down'); });
    await expect(new TurnReplyCardStore(dir).update(key, { kind: 'recover' }, io)).rejects.toThrow('still down');
    const failed = store.read(key)!;
    expect(failed.publishPending).toBe(true);
    // The persisted pendingPatch now carries the CORRECT (external-final) body.
    expect(failed.pendingPatch).toBeDefined();
    expect(failed.pendingPatch!.content).not.toContain(silentReceipt());

    // Next recover replays that correct body and clears the evidence on success.
    vi.mocked(io.patch).mockImplementation(realPatch);
    await new TurnReplyCardStore(dir).update(key, { kind: 'recover' }, io);
    const recovered = store.read(key)!;
    expect(recovered.publishPending).toBeUndefined();
    expect(recovered.pendingPatch).toBeUndefined();
    expect(recovered.lastCard).not.toContain(silentReceipt());
  });

  it('preserves a forced same-content republish when externalFinal invalidates its pendingPatch', async () => {
    // An unresolved Ask means externalFinal does not change the rendered body.
    await store.update(key, { kind: 'start' }, io);
    await store.update(key, { kind: 'ask', entry: nativeAsk('force-ask') }, io);
    // Disconnected terminal publishes the card and establishes lastCard.
    await store.update(key, { kind: 'terminal', phase: 'ambiguous', disconnected: true }, io);
    const lastCardBefore = store.read(key)!.lastCard;

    // A forced same-content republish fails: pendingPatch content equals lastCard.
    const realPatch = vi.mocked(io.patch).getMockImplementation()!;
    vi.mocked(io.patch).mockImplementation(async () => { throw new Error('provider pre-click restore'); });
    const forceIo: TurnReplyCardTransport = { ...io, forcePatch: true };
    await expect(store.update(key, { kind: 'refresh' }, forceIo)).rejects.toThrow('pre-click restore');
    const stuck = store.read(key)!;
    expect(stuck.pendingPatch!.content).toBe(stuck.lastCard);

    // Transport recovers with a normal io (no forcePatch); the mark invalidates
    // the pendingPatch but must keep the forced-republish intent.
    vi.mocked(io.patch).mockImplementation(realPatch);
    expect(await store.noteExternalFinal(key, input.chatId)).toBe(true);
    expect(store.read(key)!.pendingPatch).toBeUndefined();
    expect(store.read(key)!.forceRepublish).toBe(true);

    // recover renders an identical body but still PATCHes once, then clears all evidence.
    const patchesBefore = vi.mocked(io.patch).mock.calls.length;
    await new TurnReplyCardStore(dir).update(key, { kind: 'recover' }, io);
    const recovered = store.read(key)!;
    expect(vi.mocked(io.patch).mock.calls.length).toBeGreaterThan(patchesBefore);
    expect(recovered.lastCard).toBe(lastCardBefore);
    expect(recovered.forceRepublish).toBeUndefined();
    expect(recovered.publishPending).toBeUndefined();
    expect(recovered.pendingPatch).toBeUndefined();
  });

  it('does not set forceRepublish when the invalidated pendingPatch carried a changed body', async () => {
    await store.update(key, { kind: 'start' }, io);
    await store.update(key, { kind: 'terminal', phase: 'completed', silent: true }, io);
    // Simulate a failed PATCH whose body DIFFERS from lastCard: a normal stale-body
    // replay (a real state change that never got acknowledged), not a forced
    // same-content republish.
    const seeded = store.read(key)!;
    seeded.pendingPatch = { content: `${seeded.lastCard}#changed`, final: false };
    writeFileSync(join(store.directory, `${store.id(key)}.json`), JSON.stringify(seeded));
    expect(await store.noteExternalFinal(key, input.chatId)).toBe(true);
    const marked = new TurnReplyCardStore(dir).read(key)!;
    expect(marked.forceRepublish).toBeUndefined();
    expect(marked.pendingPatch).toBeUndefined();
    expect(marked.publishPending).toBe(true);
  });

  it('never marks a user-cancelled turn as deliberately silent', async () => {
    await store.update(key, { kind: 'start' }, io);
    await store.update(key, { kind: 'phase', phase: 'stopping' }, io);
    await store.update(key, { kind: 'terminal', phase: 'completed', silent: true }, io);
    const saved = store.read(key)!;
    expect(saved.phase).toBe('cancelled');
    expect(saved.silentTurn).toBeUndefined();
    // The cancelled phase still renders a status row, but never the silence branch.
    expect(statusElement(saved)).toBeDefined();
    expect(buildTurnReplyCard(saved, presentation)).not.toContain(silentReceipt());
  });

  it('reconciles a persisted silent completed turn to failed when later evidence proves a required reply was missing', async () => {
    await store.update(key, { kind: 'start' }, io);
    await store.update(key, { kind: 'terminal', phase: 'completed', silent: true }, io);
    expect(store.read(key)!.silentTurn).toBe(true);
    // Historical replay (after restart) carries the fail-closed failed terminal.
    await store.update(key, { kind: 'terminal', phase: 'failed', silent: true }, io);
    const saved = store.read(key)!;
    expect(saved.phase).toBe('failed');
    expect(saved.silentTurn).toBeUndefined();
    // A failed status row is rendered, but the deliberate-silence branch is gone.
    expect(statusElement(saved)).toBeDefined();
    expect(buildTurnReplyCard(saved, presentation)).not.toContain(silentReceipt());
  });

  it('does not reconcile a silent completed turn once a final answer has been delivered', async () => {
    await store.update(key, { kind: 'start' }, io);
    await store.update(key, { kind: 'terminal', phase: 'completed', silent: true }, io);
    await store.update(key, { kind: 'final', text: '迟到的答复', source: 'explicit', card: finalEvent('迟到的答复').card }, io);
    const before = JSON.stringify(store.read(key)!.phase) + JSON.stringify(store.read(key)!.silentTurn);
    await store.update(key, { kind: 'terminal', phase: 'failed', silent: true }, io);
    const saved = store.read(key)!;
    expect(JSON.stringify(saved.phase) + JSON.stringify(saved.silentTurn)).toBe(before);
    expect(saved.phase).toBe('completed');
  });

  it('leaves the ordinary idempotent gate intact for non-silent terminal corrections', async () => {
    await store.update(key, { kind: 'start' }, io);
    await store.update(key, { kind: 'terminal', phase: 'completed' }, io);
    await store.update(key, { kind: 'terminal', phase: 'failed' }, io);
    // Only the narrow completed+silent → failed reconciliation is open.
    expect(store.read(key)!.phase).toBe('completed');
    expect(store.read(key)!.silentTurn).toBeUndefined();
  });

  it('drops the silence marker when a retired silent card later settles as failed', async () => {
    await store.update(key, { kind: 'start' }, io);
    await store.update(key, { kind: 'terminal', phase: 'completed', silent: true }, io);
    // Simulate a record whose display was retired before the failed evidence came.
    const retired = store.read(key)!;
    retired.displayRetired = true;
    writeFileSync(join(store.directory, `${store.id(key)}.json`), JSON.stringify(retired));
    await new TurnReplyCardStore(dir).update(key, { kind: 'terminal', phase: 'failed', silent: true }, io);
    const saved = new TurnReplyCardStore(dir).read(key)!;
    expect(saved.phase).toBe('failed');
    expect(saved.silentTurn).toBeUndefined();
    expect(buildTurnReplyCard(saved, presentation)).not.toContain(silentReceipt());
  });

  it('keeps the public terminal cap marker when private thinking is hidden', () => {
    expect(publicReplyCardActivity([
      { kind: 'thinking', text: 'private reasoning' },
      { kind: 'thinking', text: '…' },
    ], false)).toEqual([{ kind: 'thinking', id: 'thinking:1', text: '…' }]);
  });

  it('keeps blank thinking out of the canonical record and shows a repeated paragraph once per stage', async () => {
    const entries: CotEntry[] = [
      { kind: 'thinking', text: 'THINK_X' }, { kind: 'thinking', text: '  \n' }, { kind: 'thinking', text: 'THINK_X' },
      { kind: 'thinking', text: 'THINK_Y' },
    ];
    const snapshot = publicReplyCardActivity(entries);
    await store.update(key, { kind: 'tools', tools: [], activity: snapshot }, io);
    // Blank thinking never enters the canonical record; repeats stay stored for
    // idempotent replay but collapse to one visible paragraph at render time.
    expect(store.read(key)!.activity!.filter(item => item.kind === 'thinking').map(item => (item as any).text))
      .toEqual(['THINK_X', 'THINK_X', 'THINK_Y']);
    expect(processPanelContent().split('\n').filter(line => line.startsWith('💭')))
      .toEqual(['💭 THINK_X', '💭 THINK_Y']);
    // Replaying the exact same snapshot must not change the stored sequence.
    const beforeReplay = JSON.stringify(store.read(key)!.activity);
    await store.update(key, { kind: 'tools', tools: [], activity: snapshot }, io);
    expect(JSON.stringify(store.read(key)!.activity)).toBe(beforeReplay);
    expect(processPanelContent().split('\n').filter(line => line.startsWith('💭')))
      .toEqual(['💭 THINK_X', '💭 THINK_Y']);
  });

  it('keeps the same thinking text when a tool call separates the two occurrences', async () => {
    const entries: CotEntry[] = [
      { kind: 'thinking', text: 'THINK_X' }, { kind: 'tool_call', id: 't0', name: 'Bash', args: '{}' },
      { kind: 'thinking', text: 'THINK_X' },
    ];
    await store.update(key, { kind: 'tools', tools: publicReplyCardTools(entries, true), activity: publicReplyCardActivity(entries) }, io);
    expect(store.read(key)!.activity!.map(item => item.kind)).toEqual(['thinking', 'tool', 'thinking']);
  });

  it.each(['progress', 'ask'] as const)(
    'keeps a re-emitted thinking paragraph when a store-only %s stage delimits the two snapshots', async stage => {
      await store.update(key, { kind: 'tools', tools: [], activity: publicReplyCardActivity([
        { kind: 'thinking', text: 'THINK_X' },
      ]) }, io);
      if (stage === 'progress') await store.update(key, { kind: 'progress', text: '阶段分隔' }, io);
      else await store.update(key, { kind: 'ask', entry: nativeAsk('stage-ask') }, io);
      // The cumulative snapshot carries the paragraph at two source positions;
      // the store-only delimiter is absent from this snapshot.
      await store.update(key, { kind: 'tools', tools: [], activity: publicReplyCardActivity([
        { kind: 'thinking', text: 'THINK_X' }, { kind: 'text', text: 'THINK_X' },
      ]) }, io);
      expect(store.read(key)!.activity!.map(item => item.kind)).toEqual(['thinking', stage, 'thinking']);
      // The two stages each show the paragraph once in the rendered panel.
      expect(processPanelContent().split('\n').filter(line => line === '💭 THINK_X')).toHaveLength(2);
    });

  it.each(['progress', 'ask'] as const)(
    'does not resurrect collapsed thinking when the identical snapshot is replayed after a store-only %s', async stage => {
      const snapshot = publicReplyCardActivity([
        { kind: 'thinking', text: 'THINK_X' }, { kind: 'thinking', text: 'THINK_X' },
      ]);
      await store.update(key, { kind: 'tools', tools: [], activity: snapshot }, io);
      if (stage === 'progress') await store.update(key, { kind: 'progress', text: '阶段分隔' }, io);
      else await store.update(key, { kind: 'ask', entry: nativeAsk('replay-ask') }, io);
      const beforeReplay = JSON.stringify(store.read(key)!.activity);
      await store.update(key, { kind: 'tools', tools: [], activity: snapshot }, io);
      expect(JSON.stringify(store.read(key)!.activity)).toBe(beforeReplay);
      // Only the first stage's paragraph is visible; the replay adds nothing.
      expect(processPanelContent().split('\n').filter(line => line === '💭 THINK_X')).toHaveLength(1);
    });

  it('merges adjacent thinking entries whose text differs only in whitespace at render time', async () => {
    const entries: CotEntry[] = [
      { kind: 'thinking', text: '同一段\n思考' }, { kind: 'thinking', text: ' 同一段  思考 ' },
    ];
    await store.update(key, { kind: 'tools', tools: [], activity: publicReplyCardActivity(entries) }, io);
    // The canonical record preserves both source positions and original text.
    const thinking = store.read(key)!.activity!.filter(item => item.kind === 'thinking');
    expect(thinking).toHaveLength(2);
    expect(thinking[0]).toMatchObject({ id: 'thinking:0', text: '同一段\n思考' });
    // The rendered panel shows the paragraph once, using the first occurrence.
    expect(processPanelContent()).toBe('💭 同一段\n思考');
  });

  it('strips stacked trailing citations and citation-before-sentinel in publicReplyCardActivity (#5562)', () => {
    const oai = '<oai-mem-citation>\n<citation_entries>MEMORY.md:10</citation_entries>\n<rollout_ids>1</rollout_ids>\n</oai-mem-citation>';
    const trae = '<trae-mem-citation>\n<citation_entries>MEMORY.md:12</citation_entries>\n<rollout_ids>2</rollout_ids>\n</trae-mem-citation>';

    const activity = publicReplyCardActivity([
      { kind: 'text', text: `${trae}\n\nBOTMUX_NOTHING_TO_SEND` },
      { kind: 'text', text: `阶段一\n\n${oai}${trae}` },
      { kind: 'text', text: `阶段二\n\n${trae}\n\nBOTMUX_NOTHING_TO_SEND` },
    ], true, true);
    expect(activity).toEqual([
      { kind: 'thinking', id: 'thinking:1', text: '阶段一' },
      { kind: 'thinking', id: 'thinking:2', text: '阶段二' },
    ]);

    // Adopt mode (stripSentinels=false) still removes stacked trailing envelopes
    // while preserving literal sentinel lines verbatim.
    const adoptActivity = publicReplyCardActivity([
      { kind: 'text', text: `阶段三\n\nBOTMUX_NOTHING_TO_SEND\n\n${oai}\n${trae}` },
    ], true, false);
    expect(adoptActivity).toEqual([
      { kind: 'thinking', id: 'thinking:0', text: '阶段三\n\nBOTMUX_NOTHING_TO_SEND' },
    ]);
  });

  it('serializes independent publishers and fences progress after final delivery', async () => {
    const secondProcess = new TurnReplyCardStore(dir);
    let release!: () => void;
    const sending = new Promise<void>(resolve => { release = resolve; });
    const sendStarted = Promise.withResolvers<void>();
    io.send = vi.fn(async (content, uuid) => {
      sendStarted.resolve(); await sending;
      cards.set(uuid, content); return uuid;
    });
    const pendingProgress = store.update(key, { kind: 'progress', text: '进度' }, io);
    await sendStarted.promise;
    const pendingFinal = secondProcess.update(key, finalEvent(), io);
    release();
    await Promise.all([pendingProgress, pendingFinal]);
    await store.update(key, { kind: 'tools', tools: [] }, io);
    expect(io.send).toHaveBeenCalledTimes(1);
    expect([...cards.values()][0]).toContain('完整答复');
    expect(store.read(key)?.finalDelivered).toBe(true);
  });

  it('retries an uncertain first send with its original body and idempotency key', async () => {
    let first = true;
    const requests: { content: string; uuid: string }[] = [];
    io.send = vi.fn(async (content, uuid) => {
      requests.push({ content, uuid }); cards.set(uuid, content);
      if (first) { first = false; throw new Error('connection reset after acceptance'); }
      return uuid;
    });
    await expect(store.update(key, { kind: 'progress', text: '初始进度' }, io)).rejects.toThrow('connection reset');
    const restarted = new TurnReplyCardStore(dir);
    await restarted.update(key, finalEvent(), io);
    expect(requests[0]).toEqual(requests[1]);
    expect(cards.size).toBe(1);
    expect([...cards.values()][0]).toContain('完整答复');
  });

  it('does not claim a final was delivered when its PATCH failed', async () => {
    await store.update(key, { kind: 'start' }, io);
    const patch = io.patch;
    io.patch = vi.fn().mockRejectedValue(new Error('temporary error'));
    await expect(store.update(key, finalEvent(), io)).rejects.toThrow('temporary error');
    expect(store.read(key)?.finalDelivered).not.toBe(true);
    io.patch = patch;
    await store.update(key, finalEvent(), io);
    expect(store.read(key)?.finalDelivered).toBe(true);
    expect(io.send).toHaveBeenCalledTimes(1);
  });

  it('retries an unacknowledged terminal PATCH after restart without changing settled facts', async () => {
    const started = await store.update(key, { kind: 'start' }, io);
    const patch = io.patch;
    io.patch = vi.fn().mockRejectedValueOnce(new Error('temporary terminal error')).mockImplementation(patch);
    await expect(store.update(key, { kind: 'terminal', phase: 'completed', durationMs: 1400 }, io))
      .rejects.toThrow('temporary terminal error');
    expect(store.read(key)?.phase).toBe('completed');
    expect(cards.get(started.messageId!)!).toContain('处理中');

    const restarted = new TurnReplyCardStore(dir);
    await restarted.update(key, { kind: 'terminal', phase: 'failed', durationMs: 9000 }, io);
    expect(cards.get(started.messageId!)!).toContain('已完成 · 1.4s');
    expect(cards.get(started.messageId!)!).not.toContain('执行失败');
    expect(io.send).toHaveBeenCalledTimes(1);
    expect(io.patch).toHaveBeenCalledTimes(2);
  });

  it('does not recreate a user-withdrawn card', async () => {
    await store.update(key, { kind: 'start' }, io);
    io.patch = vi.fn().mockRejectedValue(new Error('withdrawn'));
    await expect(store.update(key, finalEvent(), io)).rejects.toThrow('withdrawn');
    await expect(store.update(key, finalEvent(), io)).rejects.toThrow('automatic recreation');
    expect(io.send).toHaveBeenCalledTimes(1);
  });

  it('rejects a destination change before publishing to another chat', async () => {
    await expect(store.prepare(key, { ...input, chatId: 'oc_other' })).rejects.toThrow('destination changed');
    expect(io.send).not.toHaveBeenCalled();
  });

  it('preserves all long untyped progress in an attachment when the turn ends', async () => {
    const text = '本轮已经完成的工作。'.repeat(1000);
    io.sendOverflow = vi.fn(async () => 'om_record');
    await store.update(key, { kind: 'progress', text }, io);
    await store.update(key, { kind: 'terminal', phase: 'completed' }, io);
    expect(io.sendOverflow).toHaveBeenCalledWith(text, expect.any(String));
    expect([...cards.values()][0]).toContain('Markdown 附件');
    expect(store.read(key)?.finalSource).toBeUndefined();
  });

  it('final-only accepts progress without a fabricated delivery or message ID', async () => {
    const finalOnly = { ...key, turnId: 'om_quiet' };
    await store.prepare(finalOnly, { ...input, mode: 'final-only' });
    const progress = await store.update(finalOnly, { kind: 'progress', text: '检查完文件' }, io);
    expect(progress.delivered).toBe(false);
    expect(progress.messageId).toBeUndefined();
    expect(io.send).not.toHaveBeenCalled();
    const final = await store.update(finalOnly, finalEvent(), io);
    expect(final.delivered).toBe(true);
    expect(cards.get(final.messageId!)!).toContain('检查完文件');
    expect(io.send).toHaveBeenCalledTimes(1);
  });

  it('handles terminal-before-final without adding a second message', async () => {
    await store.update(key, { kind: 'terminal', phase: 'completed', durationMs: 2000 }, io);
    await store.update(key, finalEvent(), io);
    expect(io.send).toHaveBeenCalledTimes(1);
    expect([...cards.values()][0]).toContain('完整答复');
    expect([...cards.values()][0]).toContain('2.0s');
  });

  it.each([false, true])('replaces a progress attachment with the actual late final (long=%s)', async long => {
    const progress = '公开进度'.repeat(1000);
    const answer = long ? '这是最终答复'.repeat(3000) : '这是实际最终答复';
    const attachments = new Map<string, string>();
    // Match Feishu's UUID deduplication: an existing UUID returns the old file.
    io.sendOverflow = vi.fn(async (text, uuid) => {
      if (!attachments.has(uuid)) attachments.set(uuid, text);
      return uuid;
    });
    const start = await store.update(key, { kind: 'progress', text: progress }, io);
    await store.update(key, { kind: 'terminal', phase: 'completed' }, io);
    const progressAttachment = store.read(key)!.overflowMessageId!;
    expect(attachments.get(progressAttachment)).toBe(progress);
    const restored = new TurnReplyCardStore(dir);
    await restored.update(key, finalEvent(answer), io);
    await restored.update(key, finalEvent(answer), io);
    const final = restored.read(key)!;
    expect(final.finalDelivered).toBe(true);
    expect(final.messageId).toBe(start.messageId);
    expect(io.send).toHaveBeenCalledTimes(1);
    const body = cards.get(start.messageId!)!;
    if (long) {
      expect(attachments.get(final.overflowMessageId!)).toBe(answer);
      expect(final.overflowMessageId).not.toBe(progressAttachment);
      expect(io.sendOverflow).toHaveBeenCalledTimes(2);
      expect(body).toContain('Markdown 附件');
    } else {
      expect(final.overflowMessageId).toBeUndefined();
      expect(body).toContain(answer);
      expect(body).not.toContain('Markdown 附件');
      expect(io.sendOverflow).toHaveBeenCalledTimes(1);
    }
    expect(turnReplyCardRequestBytes(body, input.chatId)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
  });

  it('reuses the attachment UUID after an uncertain send and renews it for a corrected undelivered final', async () => {
    const firstAnswer = '第一次长答复'.repeat(3000);
    const correctedAnswer = '修正后的长答复'.repeat(3000);
    const attachments = new Map<string, string>();
    const start = await store.update(key, { kind: 'start' }, io);
    let uncertain = true;
    io.sendOverflow = vi.fn(async (text, uuid) => {
      if (!attachments.has(uuid)) attachments.set(uuid, text);
      if (uncertain) { uncertain = false; throw new Error('uncertain file response'); }
      return uuid;
    });
    await expect(store.update(key, finalEvent(firstAnswer), io)).rejects.toThrow('uncertain file response');
    const restored = new TurnReplyCardStore(dir);
    vi.mocked(io.patch).mockRejectedValueOnce(new Error('temporary PATCH failure'));
    await expect(restored.update(key, finalEvent(firstAnswer), io)).rejects.toThrow('temporary PATCH failure');
    const calls = vi.mocked(io.sendOverflow).mock.calls;
    expect(calls[0]).toEqual(calls[1]);
    expect(attachments.size).toBe(1);
    expect(restored.read(key)!.finalDelivered).not.toBe(true);
    await restored.update(key, finalEvent(correctedAnswer), io);
    const final = restored.read(key)!;
    expect(attachments.size).toBe(2);
    expect(attachments.get(final.overflowMessageId!)).toBe(correctedAnswer);
    expect(final.finalDelivered).toBe(true);
    expect(final.messageId).toBe(start.messageId);
    expect(io.send).toHaveBeenCalledTimes(1);
  });

  it('acknowledges bridge fallback without replacing an explicit final', async () => {
    await store.update(key, finalEvent('用户已经收到的最终答复'), io);
    await store.update(key, finalEvent('更长的终端叙述'.repeat(100), 'bridge'), io);
    expect([...cards.values()][0]).toContain('用户已经收到的最终答复');
    expect([...cards.values()][0]).not.toContain('更长的终端叙述');
    expect(io.send).toHaveBeenCalledTimes(1);
  });

  it('retains the first mode and isolates app, session, turn and attempt', async () => {
    expect((await store.prepare(key, { ...input, mode: 'final-only' })).mode).toBe('unified');
    for (const alternate of [{ ...key, larkAppId: 'app_other' }, { ...key, sessionId: 'other' }, { ...key, dispatchAttempt: 1 }]) {
      expect(store.read(alternate)).toBeUndefined();
      await store.prepare(alternate, input);
      await store.update(alternate, finalEvent(), io);
    }
    expect(cards.size).toBe(3);
  });

  it('exports a large CJK answer in full and sends a bounded summary card once', async () => {
    const text = '这是完整的回答内容。'.repeat(6000);
    await store.update(key, { kind: 'tools', tools: [{ id: 't', name: 'Read', subject: 'large.txt', result: '长输出'.repeat(20_000) }] }, io);
    io.sendOverflow = vi.fn(async () => 'om_full_answer');
    await store.update(key, finalEvent(text), io);
    await store.update(key, finalEvent(text), io);
    expect(io.sendOverflow).toHaveBeenCalledTimes(1);
    expect(io.sendOverflow).toHaveBeenCalledWith(text, expect.any(String));
    const card = [...cards.values()][0];
    expect(turnReplyCardRequestBytes(card, input.chatId)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    expect(card).toContain('完整答复较长');
    expect(card).toContain('已截断');
    expect(store.read(key)?.finalText).toBe(text);
  });

  it('checks current authority again before a provider effect', async () => {
    io.beforeEffect = vi.fn().mockImplementation(() => { throw new Error('stale worker'); });
    await expect(store.update(key, finalEvent(), io)).rejects.toThrow('stale worker');
    expect(io.send).not.toHaveBeenCalled();
    expect(io.patch).not.toHaveBeenCalled();
  });
});

describe('public process and fallback compatibility', () => {
  function processRecord(toolCount: number, textCount: number): TurnReplyCardRecord {
    const tools = Array.from({ length: toolCount }, (_, i) => ({ id: `t${i}`, name: `TOOL_${i}`, subject: '', completed: true }));
    const progress = Array.from({ length: textCount }, (_, i) => `PROGRESS_${i}`);
    return {
      ...key, ...input, version: 1, phase: 'completed', createdAtMs: 0, tools, progress,
      activity: [
        ...tools.map(tool => ({ kind: 'tool' as const, id: tool.id })),
        ...progress.map((text, i) => ({ kind: 'progress' as const, id: `p${i}`, text })),
      ],
      finalCard: buildCanonicalFinalReplyCard({ markdown: '完整答复' }),
    };
  }

  function processPanel(record: TurnReplyCardRecord, options = presentation) {
    const card = JSON.parse(buildTurnReplyCard(record, options));
    return card.body.elements.find((element: any) => element.tag === 'collapsible_panel');
  }

  it('does not render blank or repeated thinking from a record persisted before the collapse', () => {
    const record: TurnReplyCardRecord = { ...key, ...input, version: 1, phase: 'completed', createdAtMs: 1, progress: [], tools: [],
      activity: [
        { kind: 'thinking', id: 'thinking:0', text: 'THINK_X' }, { kind: 'thinking', id: 'thinking:1', text: '' },
        { kind: 'thinking', id: 'thinking:2', text: 'THINK_X' }, { kind: 'thinking', id: 'thinking:3', text: 'THINK_Y' },
      ] };
    const card = JSON.parse(buildTurnReplyCard(record, presentation));
    const panel = card.body.elements.find((element: any) => element.tag === 'collapsible_panel');
    expect(panel.elements[0].content).toBe('💭 THINK_X\n💭 THINK_Y');
  });

  it('keeps the latest nonempty narration outside the collapsed panel after subsequent tool events', () => {
    const record = processRecord(2, 0);
    record.phase = 'working';
    delete record.finalCard;
    record.activity = [
      { kind: 'thinking', id: 'a', text: 'NARRATION_A' }, { kind: 'tool', id: 't0' },
      { kind: 'thinking', id: 'b', text: 'NARRATION_B' }, { kind: 'tool', id: 't1' },
      { kind: 'thinking', id: 'empty', text: '  \n' },
    ];
    const original = structuredClone(record);
    const card = JSON.parse(buildTurnReplyCard(record, presentation));
    const live: string[] = card.body.elements.filter((element: any) => element.tag === 'markdown').map((element: any) => element.content);
    expect(live).toContain('💭 NARRATION_B');
    expect(live.join('\n')).not.toContain('NARRATION_A');
    expect(live.join('\n')).toContain('**TOOL_1**');
    const panel = card.body.elements.find((element: any) => element.tag === 'collapsible_panel');
    expect(panel.expanded).toBe(false);
    expect(panel.elements[0].content).toContain('NARRATION_A');
    expect(panel.elements[0].content).toContain('NARRATION_B');
    expect(record).toEqual(original);
  });

  it.each(['hidden', 'pending-ask', 'final', 'completed', 'failed', 'cancelled'] as const)(
    'does not retain live narration in the %s view', view => {
      const record = processRecord(1, 0);
      record.phase = 'working';
      if (view !== 'final') delete record.finalCard;
      record.activity = [{ kind: 'thinking', id: 'a', text: 'NARRATION_A' }, { kind: 'tool', id: 't0' }];
      if (view === 'completed' || view === 'failed' || view === 'cancelled') record.phase = view;
      if (view === 'pending-ask') record.asks = [{ ask: {
        askId: 'a1', nonce: 'nonce', larkAppId: key.larkAppId, chatId: input.chatId,
        rootMessageId: input.rootId, sessionId: key.sessionId, createdAt: 0, deadlineAt: 10_000, settled: false,
        questions: [{ prompt: '继续吗？', multiSelect: false, options: [{ key: 'yes', label: '继续' }, { key: 'no', label: '停止' }] }],
      } }];
      const card = JSON.parse(buildTurnReplyCard(record, { ...presentation, showProcess: view !== 'hidden' }));
      // Every Markdown shown outside the collapsed process panel, however deeply nested.
      const visible = (node: any): string[] => !node || typeof node !== 'object' ? []
        : Array.isArray(node) ? node.flatMap(visible) : node.tag === 'collapsible_panel' ? []
          : [...(node.tag === 'markdown' ? [node.content] : []), ...Object.values(node).flatMap(visible)];
      const live = visible(card.body.elements).join('\n');
      expect(live).not.toContain('NARRATION_A');
      if (view === 'pending-ask') expect(live).toContain('继续吗');
      if (view === 'final') expect(live).toContain('完整答复');
      if (view === 'hidden') expect(JSON.stringify(card)).not.toContain('NARRATION_A');
      else expect(JSON.stringify(card)).toContain('NARRATION_A');
    },
  );

  it.each([[5, 30], [15, 15], [100, 5], [0, 100]])(
    'shows all %i tools and %i progress entries when the whole card fits', (tools, texts) => {
      const record = processRecord(tools, texts);
      const original = structuredClone(record);
      const panel = processPanel(record);
      const history: string = panel.elements[0].content;
      expect(history.match(/\*\*TOOL_\d+\*\*/g) ?? []).toHaveLength(tools);
      expect(history.match(/PROGRESS_\d+/g) ?? []).toHaveLength(texts);
      expect(history.match(/\*\*TOOL_\d+\*\*|PROGRESS_\d+/g)).toEqual([
        ...record.tools.map(tool => `**${tool.name}**`), ...record.progress,
      ]);
      expect(history).not.toContain('已截断');
      expect(panel.header.title.content).toBe(tools ? `📋 执行过程（${tools} 次工具调用）` : '📋 执行过程');
      expect(record).toEqual(original);
    },
  );

  it('preserves process content beyond 7000 bytes, including long individual entries, when the card fits', () => {
    const record = processRecord(1, 2);
    const narration = '旁白内容'.repeat(400);
    record.tools[0].subject = 'tool subject '.repeat(100);
    record.tools[0].result = 'tool output '.repeat(400);
    record.activity = [
      { kind: 'thinking', id: 'n', text: narration }, { kind: 'tool', id: 't0' },
      ...record.progress.map((text, i) => ({ kind: 'progress' as const, id: `p${i}`, text: text + '进度内容'.repeat(100) })),
    ];
    const card = buildTurnReplyCard(record, presentation);
    const history: string = processPanel(record).elements[0].content;
    expect(Buffer.byteLength(history)).toBeGreaterThan(7000);
    expect(history).toContain(narration);
    expect(history).toContain(record.tools[0].subject);
    expect(history).toContain(record.tools[0].result);
    expect(history).not.toContain('已截断');
    expect(turnReplyCardRequestBytes(card, record.chatId)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
  });

  it.each(['progress', 'thinking'] as const)('truncates overflowing %s while retaining a late tool and the final answer', kind => {
    const record = processRecord(1, 80);
    record.activity = [
      ...record.progress.map((text, i) => ({ kind, id: `p${i}`, text: `${text} ${'中文<>&🧠\\"'.repeat(200)}` })),
      { kind: 'tool', id: 't0' },
    ];
    const original = structuredClone(record);
    const card = buildTurnReplyCard(record, presentation);
    const history: string = processPanel(record).elements[0].content;
    expect(history).toContain('**TOOL_0**');
    expect(history).toContain('PROGRESS_79');
    expect(history).not.toContain('PROGRESS_0');
    expect(history.indexOf('PROGRESS_79')).toBeLessThan(history.indexOf('**TOOL_0**'));
    expect(history).toContain('已截断');
    expect(history).not.toContain('\uFFFD');
    expect(history).not.toContain('<');
    expect(card).toContain('完整答复');
    expect(turnReplyCardRequestBytes(card, record.chatId)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    expect(record).toEqual(original);
  });

  it('shares available card space across tools and text, with honest counts and original order', () => {
    const record = processRecord(80, 80);
    record.tools.forEach(tool => { tool.result = '输出'.repeat(300); });
    record.activity = record.tools.flatMap((tool, i) => [
      { kind: 'progress', id: `p${i}`, text: `${record.progress[i]} ${'进度'.repeat(300)}` },
      { kind: 'tool', id: tool.id },
    ]);
    const panel = processPanel(record);
    const history: string = panel.elements[0].content;
    const shownTools = (history.match(/\*\*TOOL_\d+\*\*/g) ?? []).length;
    expect(shownTools).toBeGreaterThan(0);
    expect(shownTools).toBeLessThan(80);
    expect(history).toContain('PROGRESS_79');
    expect(history).toContain('**TOOL_79**');
    const numbers = [...history.matchAll(/PROGRESS_(\d+)|\*\*TOOL_(\d+)\*\*/g)].map(match => Number(match[1] ?? match[2]));
    expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
    expect(panel.header.title.content).toBe(`📋 执行过程（已展示 ${shownTools} / 80 次工具调用）`);
    expect(turnReplyCardRequestBytes(buildTurnReplyCard(record, presentation), record.chatId)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
  });

  it('borrows unused narration space for tools when the whole card overflows', () => {
    const record = processRecord(100, 0);
    const output = 'x'.repeat(800);
    record.tools.forEach(tool => { tool.result = output; });
    const narration = ['NARRATION_A', 'NARRATION_B', 'NARRATION_C'];
    record.activity!.push(...narration.map(text => ({ kind: 'thinking' as const, id: text, text })));
    const card = buildTurnReplyCard(record, presentation);
    const panel = JSON.parse(card).body.elements.find((element: any) => element.tag === 'collapsible_panel');
    const history: string = panel.elements[0].content;
    const shownTools = (history.match(/\*\*TOOL_\d+\*\*/g) ?? []).length;
    // Even without labels or card overhead, half the entire request cannot
    // hold more than this many outputs. Showing more requires budget lending.
    const halfCardToolLimit = Math.floor(TURN_REPLY_CARD_MAX_BYTES / 2 / Buffer.byteLength(output));
    expect(shownTools).toBeGreaterThan(halfCardToolLimit);
    expect(history.split(output).length - 1).toBe(shownTools);
    expect(history).toContain('**TOOL_99**');
    for (const text of narration) expect(history).toContain(text);
    expect(history).toContain('已截断');
    expect(panel.header.title.content).toBe(`📋 执行过程（已展示 ${shownTools} / 100 次工具调用）`);
    expect(turnReplyCardRequestBytes(card, record.chatId)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
  });

  it.each(['```', '~~~~'])( 'closes a truncated %s code fence before later tools and the notice', fence => {
    const record = processRecord(1, 0);
    record.activity = [
      { kind: 'thinking', id: 'code', text: `运行示例\n${fence}text\n${'代码行\n'.repeat(10_000)}${fence}` },
      { kind: 'tool', id: 't0' },
    ];
    const history = processPanel(record).elements[0].content;
    const tokens = new MarkdownIt().parse(history, {});
    const code = tokens.find(token => token.type === 'fence');
    expect(code).toBeDefined();
    expect(code!.content).not.toContain('TOOL_0');
    expect(code!.content).not.toContain('已截断');
    const outsideCode = tokens.filter(token => token.type === 'inline').map(token => token.content).join('\n');
    expect(outsideCode).toContain('**TOOL_0**');
    expect(outsideCode).toContain('已截断');
    expect(turnReplyCardRequestBytes(buildTurnReplyCard(record, presentation), record.chatId)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
  });

  it.each(['```', '~~~~'])('contains a code fence cut by upstream tool-result extraction (%s)', fence => {
    const record = processRecord(0, 0);
    const entries: CotEntry[] = [
      { kind: 'tool_call', id: 'read', name: 'Read', args: '{}', subject: 'example.md' },
      ...extractCotEntries({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'read',
        content: `文件片段\n${fence}ts\n${'const example = 1;\n'.repeat(200)}${fence}`,
      }] } }),
      { kind: 'tool_call', id: 'next', name: 'NEXT_TOOL', args: '{}' },
    ];
    record.tools = publicReplyCardTools(entries, true);
    record.activity = publicReplyCardActivity(entries);
    const original = structuredClone(record);
    const history = processPanel(record).elements[0].content;
    const tokens = new MarkdownIt().parse(history, {});
    expect(tokens.find(token => token.type === 'fence')!.content).not.toContain('NEXT_TOOL');
    const outsideCode = tokens.filter(token => token.type === 'inline').map(token => token.content).join('\n');
    expect(outsideCode).toContain('**NEXT_TOOL**');
    expect(history).not.toContain('已截断'); // Whole card fits; upstream supplied the partial block.
    expect(record).toEqual(original);
  });

  it.each(['```echo hello```', '````code with ``` inside````'])(
    'keeps inline code %s from opening a block around later tools', inline => {
      const record = processRecord(2, 0);
      record.tools[0].result = inline;
      const history = processPanel(record).elements[0].content;
      const tokens = new MarkdownIt().parse(history, {});
      expect(tokens.some(token => token.type === 'fence')).toBe(false);
      expect(tokens.filter(token => token.type === 'inline').map(token => token.content).join('\n')).toContain('**TOOL_1**');
      expect(history).toContain(inline);
    },
  );

  it('gives a long final answer priority and keeps hidden-process semantics under truncation', () => {
    const record = processRecord(5, 80);
    record.activity = record.activity!.map(item => item.kind === 'progress' ? { ...item, text: item.text + 'x'.repeat(500) } : item);
    const count = () => (processPanel(record).elements[0].content.match(/PROGRESS_\d+/g) ?? []).length;
    const before = count();
    const finalText = '完整答复'.repeat(1400);
    record.finalCard = buildCanonicalFinalReplyCard({ markdown: finalText });
    const card = buildTurnReplyCard(record, presentation);
    expect(count()).toBeLessThan(before);
    expect(card).toContain(finalText);
    expect(turnReplyCardRequestBytes(card, record.chatId)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    const hidden = processPanel(record, { ...presentation, showProcess: false });
    expect(hidden.header.title.content).toBe('📋 本轮记录');
    expect(hidden.elements[0].content).toContain('已截断');
    expect(JSON.stringify(hidden)).not.toMatch(/TOOL_|次工具调用/);
    const english = JSON.parse(buildTurnReplyCard(record, { ...presentation, locale: 'en' }));
    expect(english.body.elements.find((element: any) => element.tag === 'collapsible_panel').elements[0].content).toContain('truncated');
  });

  it('counts stamped callbacks and both JSON serialization layers in its size estimate', () => {
    const raw = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'button',
      text: { tag: 'plain_text', content: '中文\n"\\'.repeat(100) },
      behaviors: [{ type: 'callback', value: { action: 'stop_turn' } }],
    }] } });
    const content = stampBotmuxCallbackMarkers(raw);
    const create = { msg_type: 'interactive', content, receive_id: input.chatId, uuid: 'brc_' + 'a'.repeat(32) };
    const reply = { msg_type: 'interactive', content, reply_in_thread: true, uuid: create.uuid };
    expect(content).toContain('__bm_cb');
    expect(turnReplyCardRequestBytes(raw, input.chatId)).toBe(Math.max(
      Buffer.byteLength(JSON.stringify(create)), Buffer.byteLength(JSON.stringify(reply)),
    ));
    expect(turnReplyCardRequestBytes(raw, input.chatId)).toBeGreaterThan(Buffer.byteLength(raw));
  });

  it('keeps responsive width and distinguishes tool types inside a shaded, collapsed activity panel', () => {
    const toolOutput = 'file contents\n\n```ts\nconst value = 1;\n\nconsole.log(value);\n```';
    const card = JSON.parse(buildTurnReplyCard({
      ...key, ...input, version: 1, phase: 'working', createdAtMs: 0, progress: [],
      tools: [
        { id: 'read', name: 'Read', subject: 'README.md', completed: true, result: toolOutput },
        { id: 'search', name: 'mcp__web__search', subject: 'card schema', completed: true },
        { id: 'bash', name: 'Bash', subject: 'bun run build', completed: true },
        { id: 'exec', name: 'exec_command', subject: 'bun run test' },
        { id: 'other', name: 'custom_tool', subject: 'custom input' },
      ],
    }, presentation));
    expect(card.config.width_mode).toBe('fill');
    expect(card.body.elements[0].content).toBe('💭 **处理中**');
    const panel = card.body.elements.find((element: any) => element.tag === 'collapsible_panel');
    expect(panel).toMatchObject({ expanded: false, background_color: 'grey-50', border: { corner_radius: '8px' } });
    expect(panel.header).toMatchObject({
      title: { content: '📋 执行过程（5 次工具调用）' },
      background_color: 'grey-50', icon_position: 'right', icon_expanded_angle: -180,
    });
    const history = panel.elements[0].content;
    expect(history).toContain('📖 **Read** ✓');
    expect(history).toContain('🔍 **mcp__web__search** ✓');
    expect(history).toContain('💻 **Bash** ✓');
    expect(history).toContain('💻 **exec_command** · bun run test');
    expect(history).toContain('🔧 **custom_tool**');
    expect(history).toContain(`README.md\n${toolOutput}\n🔍`);
    expect(history).toContain('card schema\n💻');
    expect(history).toContain('bun run build\n💻');
    expect(history).toContain('bun run test\n🔧');
  });

  it('keeps live usage when the unified card hides model information', () => {
    const card = JSON.parse(buildTurnReplyCard({
      ...key, ...input, version: 1, phase: 'working', createdAtMs: 0, progress: [], tools: [],
      usage: {
        context: { usedTokens: 6200, windowTokens: 128000, percentUsed: 4.8 },
        tokens: { in: 1100, out: 220 },
        model: 'kimi-k2.5',
        reasoningEffort: 'high',
      },
    }, { ...presentation, locale: 'en', showLiveUsage: true, showModelInfo: false }));
    const usage = card.body.elements.find((element: any) => element.element_id === 'botmux_turn_usage');
    expect(usage?.content).toContain('6.2K/128K');
    expect(usage?.content).not.toContain('kimi-k2.5');
    expect(usage?.content).not.toContain('high');
  });

  it('keeps final runtime identity in the footer without duplicating or replacing it on refresh', () => {
    const finalCard = buildCanonicalFinalReplyCard({ markdown: 'Answer',
      usage: { context: null, tokens: null, model: 'original-model', reasoningEffort: 'high' },
    });
    const card = JSON.parse(buildTurnReplyCard({
      ...key, ...input, version: 1, phase: 'completed', createdAtMs: 0, progress: [], tools: [], finalCard,
      usage: { context: null, tokens: null, model: 'later-model', reasoningEffort: 'low' },
    }, { ...presentation, showLiveUsage: true }));
    expect(JSON.stringify(card).match(/original-model/g)).toHaveLength(1);
    expect(JSON.stringify(card)).not.toContain('later-model');
    expect(card.body.elements.some((e: any) => e.element_id === 'botmux_turn_usage')).toBe(false);
  });

  it('keeps the canonical final card and public progress while hiding tools and their counts', () => {
    const finalCard = buildCanonicalFinalReplyCard({ markdown: '完整答复' });
    const canonical = JSON.parse(finalCard);
    const card = JSON.parse(buildTurnReplyCard({
      ...key, ...input, version: 1, phase: 'completed', createdAtMs: 0, durationMs: 1200,
      progress: ['检查完成'], finalCard,
      tools: [{ id: 't', name: 'Read', subject: 'secret.txt', result: 'hidden output' }],
    }, { ...presentation, showProcess: false }));
    expect(card.config).toEqual(canonical.config);
    expect(card.header).toEqual(canonical.header);
    // The shared-context purpose extends the invisible footer signature only.
    const visibleElements = JSON.parse(JSON.stringify(card.body.elements).replace(/\u2063/g, ''));
    for (const element of canonical.body.elements) expect(visibleElements).toContainEqual(element);
    expect(card.body.elements[0].content).toBe('✅ **已完成 · 1.2s**');
    const panel = card.body.elements.find((element: any) => element.tag === 'collapsible_panel');
    expect(panel.header.title.content).toBe('📋 本轮记录');
    expect(panel.elements[0].content).toBe('💬 检查完成');
    expect(JSON.stringify(card)).not.toMatch(/secret.txt|hidden output|次工具调用|stop_turn/);
  });

  it('shows a distinct failure state and localized activity header without exposing hidden outputs', () => {
    const body = buildTurnReplyCard({
      ...key, ...input, version: 1, phase: 'failed', createdAtMs: 0, durationMs: 1400, progress: [],
      tools: [{ id: 't', name: 'apply_patch', subject: 'src/index.ts', result: 'hidden output' }],
    }, { ...presentation, locale: 'en', showToolResults: false });
    expect(JSON.parse(body).body.elements[0].content).toBe('❌ **Failed · 1.4s**');
    expect(body).toContain('📋 Activity (1 tool call)');
    expect(body).toContain('✏️ **apply_patch**');
    expect(body).not.toContain('hidden output');
    expect(body).not.toContain('stop_turn');
  });

  it('omits raw thinking, permits results to be hidden and neutralizes tool mentions', () => {
    const tools = publicReplyCardTools([
      { kind: 'thinking', text: 'private reasoning' },
      { kind: 'tool_call', id: 't', name: 'Read', args: '{}', subject: '<at id=ou_test></at>' },
      { kind: 'tool_result', id: 't', result: 'sensitive tool output' },
    ], false);
    expect(tools).toHaveLength(1);
    expect(tools[0].result).toBeUndefined();
    const card = buildTurnReplyCard({ ...key, ...input, version: 1, phase: 'working', createdAtMs: 0, progress: [], tools }, presentation);
    expect(card).not.toContain('private reasoning');
    expect(card).not.toContain('<at');
    expect(card).not.toContain('sensitive tool output');
  });

  it('a managed progress marker cannot suppress the final; legacy sends retain their behavior', () => {
    const turn = { markTimeMs: 100, isLocal: false, finalText: '答案' };
    const marker = { sentAtMs: 200, contentLength: 5000 };
    expect(shouldSuppressBridgeEmit(turn, undefined, [{ ...marker, replyCardResponseKind: 'progress' }], false)).toBe(false);
    expect(shouldSuppressBridgeEmit(turn, undefined, [{ ...marker, replyCardResponseKind: 'final' }], false)).toBe(true);
    expect(shouldSuppressBridgeEmit(turn, undefined, [marker], false)).toBe(true);
  });

  // Regression: process text (narration, thinking, tool labels/results) has no
  // image-upload path; image syntax left in the collapsed panel makes Feishu
  // reject the WHOLE card (230099/200570 invalid image keys, panel included),
  // after which the whole-card fallback removes the body's valid images too.
  describe('process panel image syntax boundary', () => {
    const bodyKey = 'img_v3_body_validkey_0001';

    // Mirrors Feishu's card validation: image tokens inside markdown widgets
    // (anywhere, including the collapsed process panel) plus native img tags.
    function auditCard(cardJson: string) {
      const card = JSON.parse(cardJson);
      const markdownContents: string[] = [];
      const nativeImgKeys: string[] = [];
      const walk = (value: unknown): void => {
        if (Array.isArray(value)) { value.forEach(walk); return; }
        if (!value || typeof value !== 'object') return;
        const record = value as Record<string, unknown>;
        if (record.tag === 'markdown' && typeof record.content === 'string') markdownContents.push(record.content);
        if (record.tag === 'img' && typeof record.img_key === 'string') nativeImgKeys.push(record.img_key as string);
        Object.values(record).forEach(walk);
      };
      walk(card);
      const markdownImageSources = markdownContents.flatMap(content =>
        cardMarkdownImageReferences(content).map(reference => reference.source));
      const invalidMarkdownImageSources = markdownImageSources.filter(source => !FEISHU_IMG_KEY.test(source));
      const panel = card.body.elements.find((element: any) => element.tag === 'collapsible_panel');
      const panelMarkdown: string[] = [];
      const panelNativeImgKeys: string[] = [];
      if (panel) {
        const walkPanel = (value: unknown): void => {
          if (Array.isArray(value)) { value.forEach(walkPanel); return; }
          if (!value || typeof value !== 'object') return;
          const rec = value as Record<string, unknown>;
          if (rec.tag === 'markdown' && typeof rec.content === 'string') panelMarkdown.push(rec.content);
          if (rec.tag === 'img' && typeof rec.img_key === 'string') panelNativeImgKeys.push(rec.img_key as string);
          Object.values(rec).forEach(walkPanel);
        };
        walkPanel(panel);
      }
      const panelImageSources = panelMarkdown.flatMap(content =>
        cardMarkdownImageReferences(content).map(reference => reference.source));
      return {
        markdownImageSources, invalidMarkdownImageSources, nativeImgKeys, panelImageSources, panelNativeImgKeys,
        validBodyImageRefs: [...markdownImageSources.filter(source => FEISHU_IMG_KEY.test(source)), ...nativeImgKeys],
        panelContent: panel ? String(panel.elements[0].content) : '',
      };
    }

    function imageRecord(phase: TurnReplyCardRecord['phase'] = 'completed', withFinal = true): TurnReplyCardRecord {
      const record: TurnReplyCardRecord = {
        ...key, ...input, version: 1, phase, createdAtMs: 0,
        progress: ['旁白 ![图表](img:0) 结尾', '第二条进度 ![](img:0,1) 并排'],
        tools: [{
          id: 't0', name: 'bash', subject: 'show ![diagram](/tmp/diagram.png)', completed: true,
          result: '输出 ![截图](https://example.com/shot.png) 完成',
        }],
        activity: [
          { kind: 'thinking', id: 'th0', text: '思考 ![](img:0,1) 内联' },
          { kind: 'tool', id: 't0' },
          { kind: 'progress', id: 'p0', text: '旁白 ![图表](img:0) 结尾' },
          { kind: 'progress', id: 'p1', text: '第二条进度 ![](img:0,1) 并排' },
        ],
      };
      if (withFinal) record.finalCard = buildCanonicalFinalReplyCard({ markdown: `正文有效图片\n\n![](${bodyKey})` });
      return record;
    }

    it('neutralizes image syntax in thinking, progress, tool labels and results while keeping body images', () => {
      // This is the shape of every terminal PATCH: process panel and final body
      // coexist in one card, regardless of which side arrived first.
      const audit = auditCard(buildTurnReplyCard(imageRecord(), presentation));
      expect(audit.invalidMarkdownImageSources).toEqual([]);
      expect(audit.validBodyImageRefs).toEqual([bodyKey]);
      expect(audit.panelContent).toContain('[Image omitted]');
      // Transcript text around the removed tokens survives.
      expect(audit.panelContent).toContain('思考');
      expect(audit.panelContent).toContain('show ');
      expect(audit.panelContent).toContain(' 结尾');
      expect(audit.panelContent).toContain('输出 ');
      expect(audit.panelContent).toContain(' 完成');
    });

    it('sanitizes the live working view (narration and tool lines) before any final answer exists', () => {
      const cardJson = buildTurnReplyCard(imageRecord('working', false), presentation);
      const audit = auditCard(cardJson);
      expect(audit.invalidMarkdownImageSources).toEqual([]);
      expect(audit.validBodyImageRefs).toEqual([]);
      expect(cardJson).not.toContain('![');
    });

    it('strips key-shaped but unuploaded tokens from the process panel (hallucinated / another app key)', () => {
      // A token matching img_vN_… is NOT necessarily valid: models hallucinate
      // key-shaped strings, and keys are app-scoped so another app's key is
      // rejected here. The panel must strip ALL images, not only non-key ones.
      const alienKey = 'img_v3_02k_other_app_key_xyz789';
      const record = imageRecord();
      record.progress = [`引用他应用图片 ![图](${alienKey}) 结尾`];
      record.activity!.push({ kind: 'progress', id: 'p2', text: record.progress[0] });
      const audit = auditCard(buildTurnReplyCard(record, presentation));
      // The token survives only inside a now-ordinary LINK [图](key), which
      // Feishu does not validate as an image key — same shape the established
      // whole-card fallback emits. What matters: zero image tokens IN PANEL.
      expect(audit.panelImageSources).toEqual([]);
      expect(audit.panelNativeImgKeys).toEqual([]);
      expect(audit.panelContent).toContain('[Image omitted]');
      expect(audit.validBodyImageRefs).toEqual([bodyKey]);
    });

    it('strips key-shaped tokens on the single live progress branch, including the two-key image row', () => {
      // Regression for the working-phase gap: the latest single progress was
      // rendered through the BODY renderer, whose normalization keeps
      // key-shaped tokens and even promotes a two-key line to native img rows.
      const badA = 'img_v3_02k_hallucinated_key_aaaaaa';
      const badB = 'img_v3_02k_hallucinated_key_bbbbbb';
      const record = imageRecord('working', false);
      record.progress = [`预览 ![](${badA}) 尾\n\n![](${badA}) ![](${badB})`];
      record.tools = [];
      record.activity = [{ kind: 'progress', id: 'p0', text: record.progress[0] }];
      const cardJson = buildTurnReplyCard(record, presentation);
      const audit = auditCard(cardJson);
      expect(audit.markdownImageSources).toEqual([]);
      expect(audit.nativeImgKeys).toEqual([]);
      expect(cardJson).not.toContain('![');
      // The standalone two-key line must not have been promoted to a native
      // image row (no column_set carrying an img tag): audit already proves
      // zero native img keys above.
    });

    it('keeps stripping to a fixed point when replacement brackets resync an image out of a link destination (panel)', () => {
      // Nested-link carrier: the inner image is in the outer link's TEXT and
      // the key-shaped token is inert inside its DESTINATION. Replacing the
      // inner image inserts "[Image omitted] [" and re-forms the parse,
      // promoting the destination token to a live image on re-parse. A single
      // sanitizer pass leaked it and still rejected the whole card; the
      // fixed-point strip must leave zero image tokens in the panel.
      const alienKey = 'img_v3_02k_carrier_alien_key';
      const carrier = `x[![y](/tmp/y.png)!](![z](${alienKey}))`;
      const record = imageRecord();
      record.progress = [carrier];
      record.activity = [{ kind: 'progress', id: 'p0', text: carrier }];
      const audit = auditCard(buildTurnReplyCard(record, presentation));
      expect(audit.panelImageSources).toEqual([]);
      expect(audit.panelNativeImgKeys).toEqual([]);
      expect(audit.invalidMarkdownImageSources).toEqual([]);
      expect(audit.validBodyImageRefs).toEqual([bodyKey]);
    });

    it('keeps stripping to a fixed point on the live working branch carrier', () => {
      const alienKey = 'img_v3_02k_carrier_alien_key_live';
      const carrier = `x[![y](/tmp/y.png)!](![z](${alienKey}))`;
      const record = imageRecord('working', false);
      record.progress = [carrier];
      record.tools = [];
      record.activity = [{ kind: 'progress', id: 'p0', text: carrier }];
      const cardJson = buildTurnReplyCard(record, presentation);
      const audit = auditCard(cardJson);
      expect(audit.markdownImageSources).toEqual([]);
      expect(audit.nativeImgKeys).toEqual([]);
    });

    it('strips images that a display PREFIX makes live again by un-fencing the first line', () => {
      // Every process entry is rendered as `💬 `/`💭 ` + text, and tool lines are
      // joined with `\n`. That composition shifts line starts, so a leading
      // fence stops opening a block and image syntax that was inert inside it
      // becomes a live token AFTER the per-fragment strip already ran. Feishu
      // validates the composed card, so the assembled markdown must be clean.
      const alienKey = 'img_v3_02k_prefix_alien_key';
      const fenced = ['```markdown', `![架构图](${alienKey})`, '```'].join('\n');

      const panel = imageRecord();
      panel.progress = [fenced, '第二条'];
      panel.activity = [{ kind: 'progress', id: 'p0', text: fenced }, { kind: 'progress', id: 'p1', text: '第二条' }];
      const panelAudit = auditCard(buildTurnReplyCard(panel, presentation));
      expect(panelAudit.panelImageSources).toEqual([]);
      expect(panelAudit.invalidMarkdownImageSources).toEqual([]);
      expect(panelAudit.validBodyImageRefs).toEqual([bodyKey]);

      // Live thinking line has its own `💭 ` prefix in the body.
      const thinking = imageRecord('working', false);
      thinking.progress = ['处理中'];
      thinking.tools = [];
      thinking.activity = [{ kind: 'thinking', id: 'th0', text: fenced }];
      expect(auditCard(buildTurnReplyCard(thinking, presentation)).markdownImageSources).toEqual([]);

      // Tool lines are joined into one markdown element.
      const tools = imageRecord('working', false);
      tools.progress = ['处理中'];
      tools.tools = [{ id: 't0', name: 'bash', subject: fenced, result: fenced, completed: true }];
      tools.activity = [{ kind: 'tool', id: 't0' }];
      expect(auditCard(buildTurnReplyCard(tools, presentation)).markdownImageSources).toEqual([]);
    });

    it('strips images that the renderer’s own escaped-fence repair exposes on the live branch', () => {
      // The live branch feeds text to the BODY renderer, which first runs
      // `unescapeFenceLines`. A line of over-escaped backticks becomes a real
      // fence there, so image syntax that the sanitizer saw as inert code ends
      // up in prose and is rendered as a live image.
      const alienKey = 'img_v3_02k_escaped_fence_alien';
      const escaped = ['```', '\\`\\`\\`', `![架构图](${alienKey})`, '```'].join('\n');
      const record = imageRecord('working', false);
      record.progress = [escaped];
      record.tools = [];
      record.activity = [{ kind: 'progress', id: 'p0', text: escaped }];
      const audit = auditCard(buildTurnReplyCard(record, presentation));
      expect(audit.markdownImageSources).toEqual([]);
      expect(audit.nativeImgKeys).toEqual([]);
    });

    it('leaves fenced code, inline code, escaped syntax and ordinary links untouched in the process panel', () => {
      const text = [
        '围栏代码：',
        '```',
        '![fenced](img:0)',
        '```',
        '行内 `![inline](/tmp/in.png)` 代码',
        '转义 \\!\\[escaped](img:0) 文本',
        '普通[文档链接](https://example.com/docs?x=img:0)结尾',
      ].join('\n');
      const record = imageRecord('completed', false);
      record.progress = [text];
      record.tools = [];
      record.activity = [{ kind: 'progress', id: 'p0', text }];
      const audit = auditCard(buildTurnReplyCard(record, presentation));
      expect(audit.invalidMarkdownImageSources).toEqual([]);
      expect(audit.panelContent).toContain('![fenced](img:0)');
      expect(audit.panelContent).toContain('`![inline](/tmp/in.png)`');
      expect(audit.panelContent).toContain('\\!\\[escaped](img:0)');
      expect(audit.panelContent).toContain('[文档链接](https://example.com/docs?x=img:0)');
      expect(audit.panelContent).not.toContain('[Image omitted]');
    });

    it('neutralizes image syntax in pending ask questions and answered free-text summaries', () => {
      const askQuestion = (prompt: string) => ({
        askId: 'a1', nonce: 'nonce', larkAppId: key.larkAppId, chatId: input.chatId,
        rootMessageId: input.rootId, sessionId: key.sessionId, createdAt: 0, deadlineAt: 10_000, settled: false,
        questions: [{ prompt, multiSelect: false, options: [{ key: 'yes', label: '继续' }, { key: 'no', label: '停止' }] }],
      });
      // A pending question is model-authored display text rendered in the same card.
      const pending = imageRecord('waiting', false);
      pending.asks = [{ ask: askQuestion('请确认 ![q](img:0)？') }];
      const pendingAudit = auditCard(buildTurnReplyCard(pending, presentation));
      expect(pendingAudit.invalidMarkdownImageSources).toEqual([]);
      // An answered custom reply (user free text) is embedded INTO the process panel.
      const answered = imageRecord();
      answered.asks = [{ ask: askQuestion('问题'), result: {
        kind: 'answered' as const, answers: [[]], by: 'ou_user', comment: '用户原文 ![图](img:0,1)', timedOut: false as const,
      } }];
      answered.activity!.push({ kind: 'ask', id: 'a1' });
      const answeredAudit = auditCard(buildTurnReplyCard(answered, presentation));
      expect(answeredAudit.invalidMarkdownImageSources).toEqual([]);
      expect(answeredAudit.panelContent).toContain('用户原文 ');
      expect(answeredAudit.validBodyImageRefs).toEqual([bodyKey]);
    });

    it('neutralizes image syntax in the custom-input ask form question prompt', () => {
      // #ask-custom-input renders q.prompt through a dedicated form builder on
      // the same turn card; it must use the same image-safe escaper.
      const alienKey = 'img_v3_02k_form_alien_key_cccccc';
      const ask = {
        askId: 'a1', nonce: 'nonce', larkAppId: key.larkAppId, chatId: input.chatId,
        rootMessageId: input.rootId, sessionId: key.sessionId, createdAt: 0, deadlineAt: 10_000, settled: false,
        originKind: 'explicit' as const,
        questions: [{ prompt: `请填写 ![图](${alienKey})`, multiSelect: false, options: [{ key: 'ok', label: '确定' }] }],
      };
      const record = imageRecord('waiting', false);
      record.asks = [{ ask }];
      const cardJson = buildTurnReplyCard(record, presentation);
      const audit = auditCard(cardJson);
      expect(audit.markdownImageSources).toEqual([]);
      expect(cardJson).not.toContain('![');
    });

    it('publishes working PATCHes and the final PATCH without tripping the whole-card image fallback', async () => {
      const dir2 = mkdtempSync(join(tmpdir(), 'botmux-process-image-'));
      try {
        const store2 = new TurnReplyCardStore(dir2);
        const published: string[] = [];
        // Mimic Feishu's whole-card gate: any image key not uploaded by THIS
        // card rejects with 230099/200570, which drives the whole-card
        // fallback and the persistent omitImages downgrade.
        const gate = (content: string) => {
          published.push(content);
          const audit = auditCard(content);
          const illegal = [...audit.markdownImageSources, ...audit.nativeImgKeys].filter(source => source !== bodyKey);
          if (illegal.length) {
            throw Object.assign(new Error('card contains invalid image keys; ErrCode: 200570'), {
              code: 230099, msg: 'card contains invalid image keys; ErrCode: 200570',
            });
          }
        };
        const io2: TurnReplyCardTransport = {
          render: r => buildTurnReplyCard(r, presentation),
          beforeEffect: () => {}, isWithdrawn: e => e instanceof Error && e.message === 'withdrawn',
          send: vi.fn(async content => { gate(content); return 'om_card'; }),
          patch: vi.fn(async (_id, content) => { gate(content); }),
        };
        await store2.prepare(key, input);
        await store2.update(key, { kind: 'start' }, io2);
        await store2.update(key, {
          kind: 'tools',
          tools: [{ id: 't0', name: 'bash', subject: 'preview ![p](/tmp/p.png)', completed: false }],
          activity: [
            { kind: 'thinking', id: 'th0', text: '先想 ![](img:0,1)' },
            { kind: 'tool', id: 't0' },
          ],
        }, io2);
        // A single working-phase progress renders ONLY through the live body
        // branch (not yet the panel): a key-shaped hallucination here used to
        // reject the PATCH and permanently downgrade the turn's images.
        await store2.update(key, { kind: 'progress', text: `实时进度 ![](img_v3_02k_hallucinated_key_aaaaaa) 尾` }, io2);
        const finalCard = buildCanonicalFinalReplyCard({ markdown: `正文\n\n![](${bodyKey})` });
        await store2.update(key, { kind: 'final', text: '正文', card: finalCard, source: 'explicit' }, io2);
        await store2.update(key, { kind: 'terminal', phase: 'completed' }, io2);

        expect(published.length).toBeGreaterThan(0);
        for (const payload of published) {
          expect(auditCard(payload).invalidMarkdownImageSources).toEqual([]);
        }
        expect(auditCard(published.at(-1)!).validBodyImageRefs).toEqual([bodyKey]);
        // No rejected send => no fallback retry and no persistent downgrade.
        expect(io2.send).toHaveBeenCalledTimes(1);
        const stored = store2.read(key)!;
        expect(stored.omitImages).toBeUndefined();
        expect(stored.finalCard).toContain(bodyKey);
      } finally {
        rmSync(dir2, { recursive: true, force: true });
      }
    });
  });
});
