import { describe, expect, it, vi } from 'vitest';
import * as cardWrites from '../src/core/card-element-writes.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TurnReplyCardStore } from '../src/services/turn-reply-card.js';
import { buildTurnReplyCard } from '../src/im/lark/turn-reply-card.js';
import { nextCardSequence } from '../src/core/card-element-writes.js';
import {
  holdNextStepSubmission,
  editableSuggestionIsCurrent,
  nextStepIdle,
  noteNextStepCard,
  noteNextStepSuggestion,
  noteNextStepTurnStarted,
  type NextStepIo,
} from '../src/core/next-step-suggestion.js';
import { NEXT_STEP_ELEMENT_ID } from '../src/im/lark/next-step-card.js';
import { PromptSuggestionPublisher, promptSuggestionReportTurn } from '../src/utils/prompt-suggestion-publisher.js';
import type { DaemonSession } from '../src/core/types.js';

function session(id = 'sess-next-step', currentTurnId?: string): DaemonSession {
  return { session: { sessionId: id }, larkAppId: 'cli_app', chatId: 'oc_chat', currentTurnId } as unknown as DaemonSession;
}

/** A sent legacy reply card: body, hr, chrome row with the footer inside. */
const LEGACY_CARD = JSON.stringify({ schema: '2.0', body: { elements: [
  { tag: 'markdown', content: 'answer' },
  { tag: 'hr' },
  { tag: 'column_set', element_id: 'botmux_reply_actions', columns: [{ tag: 'column', elements: [
    { tag: 'markdown', element_id: 'botmux_reply_footer', content: 'signature' },
  ] }] },
] } });

type Write =
  | { op: 'insert'; messageId: string; placement: unknown; text: string; sequence: number }
  | { op: 'replace'; messageId: string; text: string; sequence: number }
  | { op: 'remove'; messageId: string; sequence: number };

function buttonText(element: Record<string, any>): string {
  return element.columns[1].elements[0].text.content;
}

/** The sent card as Lark returns it, with the row when a write landed it. */
function cardWithRow(): string {
  const card = JSON.parse(LEGACY_CARD);
  card.body.elements.splice(2, 0, { tag: 'column_set', element_id: NEXT_STEP_ELEMENT_ID, columns: [] });
  return JSON.stringify(card);
}

function fakeIo(overrides: Partial<NextStepIo> = {}) {
  const writes: Write[] = [];
  const rows = new Set<string>();
  let clock = Date.UTC(2026, 10, 15, 1, 0, 0);
  const io: NextStepIo = {
    enabled: () => true,
    locale: () => 'zh',
    issue: (_ds, prompt) => ({ payload: `payload:${prompt}`, sig: 'sig' }),
    readCard: async (_ds, messageId) => rows.has(messageId) ? cardWithRow() : LEGACY_CARD,
    cardId: async messageId => `card_${messageId}`,
    insert: async (_ds, _cardId, messageId, placement, element, sequence) => {
      expect(element.element_id).toBe(NEXT_STEP_ELEMENT_ID);
      rows.add(messageId);
      writes.push({ op: 'insert', messageId, placement, text: buttonText(element), sequence });
    },
    replace: async (_ds, _cardId, messageId, element, sequence) => {
      writes.push({ op: 'replace', messageId, text: buttonText(element), sequence });
    },
    remove: async (_ds, _cardId, messageId, sequence) => { rows.delete(messageId); writes.push({ op: 'remove', messageId, sequence }); },
    now: () => clock,
    warn: vi.fn(),
    ...overrides,
  };
  return { io, writes, tick: (ms: number) => { clock += ms; } };
}

describe('next-step row placement', () => {
  it('waits for the turn card and then inserts above its footer row', async () => {
    const ds = session();
    const { io, writes } = fakeIo();
    noteNextStepTurnStarted(ds, 'turn-1', io);
    noteNextStepSuggestion(ds, 'turn-1', 'CI 绿了就合', io);
    await nextStepIdle(ds);
    expect(writes).toEqual([]);
    noteNextStepCard(ds, 'turn-1', { kind: 'legacy', messageId: 'om_answer' }, io);
    await nextStepIdle(ds);
    expect(writes).toMatchObject([{ op: 'insert', messageId: 'om_answer', text: 'CI 绿了就合',
      placement: { type: 'insert_before', targetElementId: 'botmux_reply_actions' } }]);
  });

  it('places a suggestion that arrives after the card, and updates it in place', async () => {
    const ds = session();
    const { io, writes, tick } = fakeIo();
    noteNextStepTurnStarted(ds, 'turn-1', io);
    noteNextStepCard(ds, 'turn-1', { kind: 'legacy', messageId: 'om_answer' }, io);
    noteNextStepSuggestion(ds, 'turn-1', '查 CI 结果', io);
    await nextStepIdle(ds);
    tick(10);
    noteNextStepSuggestion(ds, 'turn-1', '查 CI 结果', io);
    noteNextStepSuggestion(ds, 'turn-1', '可以合了', io);
    await nextStepIdle(ds);
    expect(writes.map(write => [write.op, 'text' in write ? write.text : ''])).toEqual([
      ['insert', '查 CI 结果'], ['replace', '可以合了'],
    ]);
  });

  it('removes the row when the next turn starts and ignores the older turn afterwards', async () => {
    const ds = session();
    const { io, writes } = fakeIo();
    noteNextStepTurnStarted(ds, 'turn-1', io);
    noteNextStepCard(ds, 'turn-1', { kind: 'legacy', messageId: 'om_one' }, io);
    noteNextStepSuggestion(ds, 'turn-1', '确认发版', io);
    await nextStepIdle(ds);
    noteNextStepTurnStarted(ds, 'turn-2', io);
    // Late facts about turn-1 (a slow suggestion, a replayed terminal).
    noteNextStepSuggestion(ds, 'turn-1', '确认发版 v3.59.9', io);
    noteNextStepCard(ds, 'turn-1', { kind: 'legacy', messageId: 'om_one' }, io);
    await nextStepIdle(ds);
    expect(writes.map(write => [write.op, write.messageId])).toEqual([['insert', 'om_one'], ['remove', 'om_one']]);
  });

  it('removes a row whose insert was still in flight when the next turn started', async () => {
    const ds = session();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { io, writes } = fakeIo();
    const insert = io.insert;
    let started = false;
    io.insert = async (...args) => { started = true; await gate; return insert(...args); };
    noteNextStepTurnStarted(ds, 'turn-1', io);
    noteNextStepCard(ds, 'turn-1', { kind: 'legacy', messageId: 'om_one' }, io);
    noteNextStepSuggestion(ds, 'turn-1', '继续盯 MR 到合入', io);
    await vi.waitFor(() => expect(started).toBe(true));
    noteNextStepTurnStarted(ds, 'turn-2', io);
    release();
    await nextStepIdle(ds);
    expect(writes.map(write => write.op)).toEqual(['insert', 'remove']);
  });

  it('removes a row inserted by the only write in flight when the next turn started', async () => {
    const ds = session();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { io, writes } = fakeIo();
    const insert = io.insert;
    let started = false;
    io.insert = async (...args) => { started = true; await gate; return insert(...args); };
    noteNextStepTurnStarted(ds, 'turn-1', io);
    noteNextStepSuggestion(ds, 'turn-1', '继续盯 MR 到合入', io);
    await nextStepIdle(ds);
    // The card settles last: its single write is the only one queued.
    noteNextStepCard(ds, 'turn-1', { kind: 'legacy', messageId: 'om_one' }, io);
    await vi.waitFor(() => expect(started).toBe(true));
    noteNextStepTurnStarted(ds, 'turn-2', io);
    release();
    await nextStepIdle(ds);
    expect(writes.map(write => write.op)).toEqual(['insert', 'remove']);
  });

  it('never puts an older turn back once the next one started', async () => {
    const ds = session();
    const { io, writes } = fakeIo();
    noteNextStepTurnStarted(ds, 'turn-1', io);
    noteNextStepTurnStarted(ds, 'turn-2', io);
    // turn-1's card and suggestion arrive late, in this order.
    noteNextStepCard(ds, 'turn-1', { kind: 'legacy', messageId: 'om_one' }, io);
    noteNextStepSuggestion(ds, 'turn-1', '确认发版', io);
    await nextStepIdle(ds);
    expect(writes).toEqual([]);
  });

  it('removes a row whose insert outcome was unknown (a timeout after it landed)', async () => {
    const ds = session();
    const { io, writes } = fakeIo();
    const insert = io.insert;
    io.insert = async (...args) => { await insert(...args); throw new Error('socket timeout'); };
    noteNextStepTurnStarted(ds, 'turn-1', io);
    noteNextStepCard(ds, 'turn-1', { kind: 'legacy', messageId: 'om_one' }, io);
    await nextStepIdle(ds);
    noteNextStepSuggestion(ds, 'turn-1', '查 CI 结果', io);
    await nextStepIdle(ds);
    noteNextStepTurnStarted(ds, 'turn-2', io);
    await nextStepIdle(ds);
    expect(writes.map(write => [write.op, write.messageId])).toEqual([['insert', 'om_one'], ['remove', 'om_one']]);
  });

  it('retries a failed removal without holding up the next card', async () => {
    const ds = session();
    const { io, writes } = fakeIo();
    const remove = io.remove;
    let failures = 1;
    io.remove = async (...args) => { if (failures-- > 0) throw new Error('provider 5xx'); return remove(...args); };
    noteNextStepTurnStarted(ds, 'turn-1', io);
    noteNextStepCard(ds, 'turn-1', { kind: 'legacy', messageId: 'om_one' }, io);
    noteNextStepSuggestion(ds, 'turn-1', 'a', io);
    await nextStepIdle(ds);
    noteNextStepTurnStarted(ds, 'turn-2', io);
    noteNextStepCard(ds, 'turn-2', { kind: 'legacy', messageId: 'om_two' }, io);
    noteNextStepSuggestion(ds, 'turn-2', 'b', io);
    await nextStepIdle(ds);
    noteNextStepTurnStarted(ds, 'turn-3', io);
    await nextStepIdle(ds);
    expect(writes.map(write => [write.op, write.messageId])).toEqual([
      ['insert', 'om_one'], ['insert', 'om_two'], ['remove', 'om_one'], ['remove', 'om_two'],
    ]);
  });

  it('clears a unified row whose publication failed after the record was written', async () => {
    const ds = session();
    const { io } = fakeIo();
    const published: Array<string | undefined> = [];
    let fail = true;
    const card = { kind: 'unified' as const, publish: async (next: { text: string } | undefined) => {
      published.push(next?.text);
      if (fail) { fail = false; throw new Error('PATCH failed after the record was persisted'); }
    } };
    noteNextStepTurnStarted(ds, 'turn-1', io);
    noteNextStepCard(ds, 'turn-1', card, io);
    await nextStepIdle(ds);
    noteNextStepSuggestion(ds, 'turn-1', '确认发版', io);
    await nextStepIdle(ds);
    noteNextStepTurnStarted(ds, 'turn-2', io);
    await nextStepIdle(ds);
    expect(published).toEqual(['确认发版', undefined]);
  });

  it('after a restart, lets the session lineage decide which turn is current', async () => {
    const ds = session('sess-restarted', 'turn-2');
    const { io, writes } = fakeIo();
    // A replayed older terminal arrives first: it must not claim the session.
    noteNextStepCard(ds, 'turn-1', { kind: 'legacy', messageId: 'om_one' }, io);
    noteNextStepSuggestion(ds, 'turn-1', '旧推荐', io);
    noteNextStepCard(ds, 'turn-2', { kind: 'legacy', messageId: 'om_two' }, io);
    noteNextStepSuggestion(ds, 'turn-2', '新推荐', io);
    await nextStepIdle(ds);
    expect(writes.map(write => [write.op, write.messageId, 'text' in write ? write.text : ''])).toEqual([
      ['insert', 'om_two', '新推荐'],
    ]);
  });

  it('moves to the next turn card instead of updating the old one', async () => {
    const ds = session();
    const { io, writes } = fakeIo();
    noteNextStepTurnStarted(ds, 'turn-1', io);
    noteNextStepCard(ds, 'turn-1', { kind: 'legacy', messageId: 'om_one' }, io);
    noteNextStepSuggestion(ds, 'turn-1', '查 CI 结果', io);
    await nextStepIdle(ds);
    noteNextStepTurnStarted(ds, 'turn-2', io);
    noteNextStepCard(ds, 'turn-2', { kind: 'legacy', messageId: 'om_two' }, io);
    noteNextStepSuggestion(ds, 'turn-2', '可以合了', io);
    await nextStepIdle(ds);
    expect(writes.map(write => [write.op, write.messageId])).toEqual([
      ['insert', 'om_one'], ['remove', 'om_one'], ['insert', 'om_two'],
    ]);
  });

  it('applies facts that arrive together as their latest state', async () => {
    const ds = session();
    const { io, writes } = fakeIo();
    noteNextStepTurnStarted(ds, 'turn-1', io);
    noteNextStepCard(ds, 'turn-1', { kind: 'legacy', messageId: 'om_one' }, io);
    noteNextStepSuggestion(ds, 'turn-1', '查 CI 结果', io);
    noteNextStepSuggestion(ds, 'turn-1', '可以合了', io);
    await nextStepIdle(ds);
    expect(writes.map(write => [write.op, 'text' in write ? write.text : ''])).toEqual([['insert', '可以合了']]);
  });

  it('makes no card writes while the bot switch is off', async () => {
    const ds = session();
    const { io, writes } = fakeIo({ enabled: () => false });
    const readCard = vi.spyOn(io, 'readCard');
    noteNextStepTurnStarted(ds, 'turn-1', io);
    noteNextStepCard(ds, 'turn-1', { kind: 'legacy', messageId: 'om_answer' }, io);
    noteNextStepSuggestion(ds, 'turn-1', 'CI 绿了就合', io);
    await nextStepIdle(ds);
    expect(writes).toEqual([]);
    expect(readCard).not.toHaveBeenCalled();
  });

  it('leaves a card it cannot read or edit alone', async () => {
    const ds = session();
    const { io, writes } = fakeIo({ readCard: async () => undefined });
    noteNextStepTurnStarted(ds, 'turn-1', io);
    noteNextStepCard(ds, 'turn-1', { kind: 'legacy', messageId: 'om_gone' }, io);
    noteNextStepSuggestion(ds, 'turn-1', 'CI 绿了就合', io);
    await nextStepIdle(ds);
    expect(writes).toEqual([]);
  });

  it('retries an unacknowledged write by what the card shows', async () => {
    const ds = session();
    const { io, writes } = fakeIo();
    const insert = io.insert;
    let timeouts = 1;
    io.insert = async (...args) => { await insert(...args); if (timeouts-- > 0) throw new Error('socket timeout'); };
    noteNextStepCard(ds, 'turn-1', { kind: 'legacy', messageId: 'om_one' }, io);
    await nextStepIdle(ds);
    noteNextStepSuggestion(ds, 'turn-1', 'a', io);
    await nextStepIdle(ds);
    noteNextStepSuggestion(ds, 'turn-1', 'b', io);
    await nextStepIdle(ds);
    // The timed-out insert had landed: the next write replaces, never a second row.
    expect(writes.map(write => [write.op, 'text' in write ? write.text : ''])).toEqual([['insert', 'a'], ['replace', 'b']]);
  });

  it('replaces instead of inserting twice when the card already carries a row', async () => {
    const ds = session();
    const withRow = JSON.parse(LEGACY_CARD);
    withRow.body.elements.splice(2, 0, { tag: 'column_set', element_id: NEXT_STEP_ELEMENT_ID, columns: [] });
    const { io, writes } = fakeIo({ readCard: async () => JSON.stringify(withRow) });
    noteNextStepCard(ds, 'turn-1', { kind: 'legacy', messageId: 'om_answer' }, io);
    noteNextStepSuggestion(ds, 'turn-1', 'CI 绿了就合', io);
    await nextStepIdle(ds);
    expect(writes.map(write => write.op)).toEqual(['replace']);
  });

  it('writes each card with a sequence above the footer receipt and strictly increasing', async () => {
    const ds = session();
    const { io, writes } = fakeIo();
    noteNextStepTurnStarted(ds, 'turn-1', io);
    noteNextStepCard(ds, 'turn-1', { kind: 'legacy', messageId: 'om_seq' }, io);
    noteNextStepSuggestion(ds, 'turn-1', 'a', io);
    await nextStepIdle(ds);
    noteNextStepSuggestion(ds, 'turn-1', 'b', io);
    await nextStepIdle(ds);
    noteNextStepTurnStarted(ds, 'turn-2', io);
    await nextStepIdle(ds);
    const sequences = writes.map(write => write.sequence);
    expect(sequences).toHaveLength(3);
    expect(sequences[0]).toBeGreaterThan(1);
    expect(sequences[1]).toBeGreaterThan(sequences[0]);
    expect(sequences[2]).toBeGreaterThan(sequences[1]);
  });

  it('keeps sequences increasing across restarts (clock based)', () => {
    const before = nextCardSequence('om_restart', Date.UTC(2026, 10, 15, 1, 0, 0));
    expect(nextCardSequence('om_other_process', Date.UTC(2026, 10, 15, 1, 0, 5))).toBeGreaterThan(before);
  });

  it('publishes and clears through the unified record', async () => {
    const ds = session();
    const { io } = fakeIo();
    const published: Array<string | undefined> = [];
    const card = { kind: 'unified' as const, publish: async (next: { text: string } | undefined) => { published.push(next?.text); } };
    noteNextStepTurnStarted(ds, 'turn-1', io);
    noteNextStepCard(ds, 'turn-1', card, io);
    noteNextStepSuggestion(ds, 'turn-1', '看下 bun-test 跑完没', io);
    await nextStepIdle(ds);
    noteNextStepTurnStarted(ds, 'turn-2', io);
    await nextStepIdle(ds);
    expect(published).toEqual(['看下 bun-test 跑完没', undefined]);
  });

  it('keeps going after a failed write', async () => {
    const ds = session();
    const warn = vi.fn();
    let fail = true;
    const { io, writes } = fakeIo({ warn });
    const insert = io.insert;
    io.insert = async (...args) => { if (fail) { fail = false; throw new Error('provider 5xx'); } return insert(...args); };
    noteNextStepCard(ds, 'turn-1', { kind: 'legacy', messageId: 'om_retry' }, io);
    await nextStepIdle(ds);
    noteNextStepSuggestion(ds, 'turn-1', 'a', io);
    await nextStepIdle(ds);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('provider 5xx'));
    noteNextStepSuggestion(ds, 'turn-1', 'b', io);
    await nextStepIdle(ds);
    expect(writes.map(write => [write.op, 'text' in write ? write.text : ''])).toEqual([['insert', 'b']]);
  });
});

describe('PromptSuggestionPublisher', () => {
  const t1 = { turnId: 't1', dispatchAttempt: 2 };
  it('sends only an idle, turn-owned suggestion, once per turn and text', () => {
    const publisher = new PromptSuggestionPublisher();
    publisher.observe('CI 绿了就合', t1);
    expect(publisher.take('working', t1)).toBeUndefined();
    expect(publisher.take('idle', {})).toBeUndefined();
    expect(publisher.take('idle', t1)).toEqual({ text: 'CI 绿了就合', turnId: 't1', dispatchAttempt: 2 });
    expect(publisher.take('idle', t1)).toBeUndefined();
    // A draft hides it for a while; the same suggestion coming back is not news.
    publisher.observe(undefined, t1);
    expect(publisher.take('idle', t1)).toBeUndefined();
    publisher.observe('CI 绿了就合', t1);
    expect(publisher.take('idle', t1)).toBeUndefined();
    publisher.observe('可以合了', t1);
    expect(publisher.take('idle', t1)?.text).toBe('可以合了');
    // The same text seen again under the next turn is that turn's suggestion.
    publisher.observe('可以合了', { turnId: 't2' });
    expect(publisher.take('idle', { turnId: 't2' })).toEqual({ text: '可以合了', turnId: 't2' });
  });

  it('reports a suggestion for the turn that answers it, keyed by the screen\'s own turn', () => {
    const publisher = new PromptSuggestionPublisher();
    publisher.observe('push 一下', t1);
    const folded = { turnId: 't2', dispatchAttempt: 1 };
    expect(publisher.take('idle', t1, folded)).toEqual({ text: 'push 一下', turnId: 't2', dispatchAttempt: 1 });
    expect(publisher.take('idle', t1, folded)).toBeUndefined();
  });

  it('reports the same text again once it answers a newly folded turn', () => {
    const publisher = new PromptSuggestionPublisher();
    publisher.observe('push 一下', t1);
    expect(publisher.take('idle', t1)?.turnId).toBe('t1');
    // t2's terminal (folded into t1) goes out after the first report.
    expect(publisher.take('idle', t1, { turnId: 't2' })).toEqual({ text: 'push 一下', turnId: 't2' });
  });

  it('answers the newest type-ahead turn the CLI folded into the screen\'s turn', () => {
    const ended = new Set(['t1', 't2']);
    const isEnded = (turnId: string) => ended.has(turnId);
    const folded = { turnId: 't2', dispatchAttempt: 1, into: 't1' };
    expect(promptSuggestionReportTurn(t1, folded, isEnded)).toEqual({ turnId: 't2', dispatchAttempt: 1 });
    // While the screen's own turn runs, the folded one is not answered yet.
    expect(promptSuggestionReportTurn({ turnId: 't0' }, { ...folded, into: 't0' }, isEnded)).toEqual({ turnId: 't0' });
    // A turn folded into an earlier screen turn says nothing about this one.
    expect(promptSuggestionReportTurn({ turnId: 't3' }, folded, () => true)).toEqual({ turnId: 't3' });
    expect(promptSuggestionReportTurn(t1, undefined, isEnded)).toBe(t1);
  });

  it('never publishes a frame captured under the previous turn as the new turn\'s', () => {
    const publisher = new PromptSuggestionPublisher();
    publisher.observe('确认发版', t1);
    // The next turn's input is written; no frame has been captured since.
    expect(publisher.take('idle', { turnId: 't2' })).toBeUndefined();
  });
});

it('requests generation for the current settled card once and never shows a late edit on its successor', async () => {
  const ds = session();
  const requestSuggestion = vi.fn(() => true);
  const { io } = fakeIo({ requestSuggestion });
  const publish = vi.fn(async () => {});
  const card = { kind: 'unified', publish } as const;
  noteNextStepTurnStarted(ds, 'turn-1', io);
  expect(requestSuggestion).not.toHaveBeenCalled();
  noteNextStepCard(ds, 'turn-1', card, io, 3);
  noteNextStepCard(ds, 'turn-1', card, io, 3);
  expect(requestSuggestion).toHaveBeenCalledExactlyOnceWith(ds, 'turn-1', 3);
  noteNextStepTurnStarted(ds, 'turn-2', io);
  noteNextStepSuggestion(ds, 'turn-1', '迟到的建议', io, true);
  await nextStepIdle(ds);
  expect(publish).not.toHaveBeenCalled();
});

describe('editableSuggestionIsCurrent staleness gate', () => {
  const facts = {
    currentTurnId: 'turn-1',
    lastTurnTerminalTurnId: 'turn-1',
    lastTurnTerminalStatus: 'completed',
    lastTurnTerminalDispatchAttempt: 2,
  };

  it('accepts the matching turn at the matching dispatch attempt', () => {
    expect(editableSuggestionIsCurrent(facts, { turnId: 'turn-1', dispatchAttempt: 2 })).toBe(true);
  });

  it('treats two absent dispatch attempts as equal (pre-attempt terminals)', () => {
    const noAttempt = { currentTurnId: 'turn-1', lastTurnTerminalTurnId: 'turn-1', lastTurnTerminalStatus: 'completed' };
    expect(editableSuggestionIsCurrent(noAttempt, { turnId: 'turn-1' })).toBe(true);
  });

  it.each([
    ['a newer current turn', { ...facts, currentTurnId: 'turn-2' }, { turnId: 'turn-1', dispatchAttempt: 2 }],
    ['a non-completed terminal', { ...facts, lastTurnTerminalStatus: 'failed' }, { turnId: 'turn-1', dispatchAttempt: 2 }],
    ['a terminal belonging to another turn', { ...facts, lastTurnTerminalTurnId: 'turn-2' }, { turnId: 'turn-1', dispatchAttempt: 2 }],
    ['a stale dispatch attempt', facts, { turnId: 'turn-1', dispatchAttempt: 1 }],
    ['an attempt arriving after an attempt-less terminal', facts, { turnId: 'turn-1' }],
  ])('rejects %s', (_label, variantFacts, msg) => {
    expect(editableSuggestionIsCurrent(variantFacts, msg)).toBe(false);
  });
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

it('invalidates a legacy insert already queued behind the same card write lock', async () => {
  const ds = session();
  const { io, writes } = fakeIo();
  const messageId = 'om_lock_queue_submission';
  noteNextStepTurnStarted(ds, 'turn-1', io);
  noteNextStepCard(ds, 'turn-1', { kind: 'legacy', messageId }, io);
  await nextStepIdle(ds);
  const locked = deferred();
  const unlock = deferred();
  const blocker = cardWrites.withCardWriteLock(messageId, async () => { locked.resolve(); await unlock.promise; });
  await locked.promise;
  const queued = deferred();
  const serialize = cardWrites.serializeCardWrite;
  const spy = vi.spyOn(cardWrites, 'serializeCardWrite').mockImplementation((...args) => {
    const write = serialize(...args);
    if (args[0] === messageId) queued.resolve();
    return write;
  });
  try {
    noteNextStepSuggestion(ds, 'turn-1', 'draft', io);
    await queued.promise;
    const release = holdNextStepSubmission(ds, messageId, io);
    noteNextStepTurnStarted(ds, 'turn-2', io);
    release(true);
    unlock.resolve();
    await blocker;
    await nextStepIdle(ds);
    expect(writes).toEqual([]);
  } finally { unlock.resolve(); spy.mockRestore(); }
});

it.each(['freeze-first', 'guard-mismatch'] as const)('reconciles a unified publication already in flight (%s)', async order => {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-next-step-race-'));
  const store = new TurnReplyCardStore(dir);
  const ds = session();
  const key = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'turn-1' };
  let body = '';
  const transport = {
    beforeEffect: () => {}, isWithdrawn: () => false, send: async () => 'om_racing_unified',
    patch: async (_message: string, content: string) => { body = content; },
    render: (record: any) => buildTurnReplyCard(record, { showProcess: true, showToolResults: false }),
  };
  const { io } = fakeIo();
  const publishing = deferred();
  const proceed = deferred();
  const card = { kind: 'unified' as const, publish: async (next: any) => {
    if (next?.text === 'draft2') { publishing.resolve(); await proceed.promise; }
    await store.update(key, { kind: 'next_step', nextStep: next }, transport);
  } };
  try {
    await store.prepare(key, { mode: 'unified', chatId: ds.chatId, rootId: 'om_root' });
    await store.update(key, { kind: 'terminal', phase: 'completed' }, transport);
    noteNextStepTurnStarted(ds, 'turn-1', io);
    noteNextStepCard(ds, 'turn-1', card, io);
    noteNextStepSuggestion(ds, 'turn-1', 'draft1', io, true);
    await nextStepIdle(ds);
    const first = store.read(key)!.nextStep!;
    noteNextStepSuggestion(ds, 'turn-1', 'draft2', io, true);
    await publishing.promise;
    const release = holdNextStepSubmission(ds, 'om_racing_unified', io);
    noteNextStepTurnStarted(ds, 'turn-2', io);
    if (order === 'guard-mismatch') {
      proceed.resolve();
      await nextStepIdle(ds);
    }
    const frozen = await store.update(key, { kind: 'next_step_sent', messageId: 'om_racing_unified',
      payload: first.payload, sig: first.sig, prompt: 'confirmed draft1' }, transport);
    release(frozen.record.nextStep?.sent === true);
    proceed.resolve();
    await nextStepIdle(ds);
    if (order === 'freeze-first') {
      expect(store.read(key)?.nextStep).toMatchObject({ text: 'confirmed draft1', payload: first.payload, sent: true });
      expect(body).not.toContain('botmux_next_step_prompt');
      expect(body).toContain('confirmed draft1');
    } else {
      expect(frozen.delivered).toBe(false);
      expect(frozen.record.nextStep?.sent).toBeUndefined();
      expect(store.read(key)?.nextStep).toBeUndefined();
      expect(body).not.toContain('botmux_next_step');
    }
  } finally { proceed.resolve(); rmSync(dir, { recursive: true, force: true }); }
});
