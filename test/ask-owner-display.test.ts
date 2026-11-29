import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _getPending, _resetForTest, invalidateAll, registerHostAsk, setAskOwnerResolver,
  setCanTalkChecker, setCardDispatcher } from '../src/core/ask-broker.js';
import { createAskOwnerResolver } from '../src/core/ask-owner-answer.js';
import type { PendingAsk } from '../src/core/ask-types.js';
import { buildTurnReplyCard } from '../src/im/lark/turn-reply-card.js';
import { deadlineLine } from '../src/im/lark/ask-card-look.js';
import { TurnReplyCardStore, type TurnReplyCardTransport } from '../src/services/turn-reply-card.js';

const key = { larkAppId: 'app', sessionId: 'session', turnId: 'turn' };
const route = { chatId: 'oc_chat', rootMessageId: 'om_root' };
const presentation = { showProcess: true, showToolResults: true, canStop: false };
let dir: string;
let store: TurnReplyCardStore;
let card: PendingAsk;
let admin: boolean;
let remote: string;
let io: TurnReplyCardTransport;
const markdown = (node: unknown): string[] => {
  if (!node || typeof node !== 'object') return [];
  const element = node as Record<string, unknown>;
  return [...(element.tag === 'markdown' && typeof element.content === 'string' ? [element.content] : []),
    ...Object.values(element).flatMap(markdown)];
};
const hasFooter = (body: string, ask: PendingAsk) => markdown(JSON.parse(body))
  .some(content => content.split('\n')[0] === deadlineLine(ask, 'zh'));

beforeEach(async () => {
  vi.useFakeTimers(); _resetForTest();
  dir = mkdtempSync(join(tmpdir(), 'ask-owner-display-'));
  store = new TurnReplyCardStore(dir); admin = true;
  setCanTalkChecker(() => true);
  setAskOwnerResolver(createAskOwnerResolver({
    session: () => ({ ...key, ...route, ownerOpenId: 'ou_owner' }),
    botOwner: () => undefined, canOperate: () => admin, isPeerBot: () => false,
  }));
  setCardDispatcher({ async send(ask) { card = ask; return { messageId: 'om_ask' }; } });
  io = { render: record => buildTurnReplyCard(record, presentation), beforeEffect: () => {}, isWithdrawn: () => false,
    send: async body => { remote = body; return 'om_reply'; }, patch: async (_id, body) => { remote = body; } };
  await store.prepare(key, { mode: 'unified', chatId: route.chatId, rootId: route.rootMessageId });
  await store.update(key, { kind: 'start' }, io);
  registerHostAsk({ ...key, ...route, originKind: 'host_explicit', requestId: 'ask', timeoutMs: 60_000,
    answererOpenId: 'ou_collaborator', questions: [{ prompt: 'Which review thread?', inputMode: 'text', multiSelect: false, options: [] }] });
  await vi.advanceTimersByTimeAsync(0);
  await store.update(key, { kind: 'ask', entry: { ask: card } }, io);
});
afterEach(() => {
  invalidateAll('test cleanup'); _resetForTest(); vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

describe('owner presentation in persisted reply cards', () => {
  it('strips runtime owner hints on disk and on reading an older record without changing the live snapshot', () => {
    const file = join(store.directory, `${store.id(key)}.json`);
    const disk = JSON.parse(readFileSync(file, 'utf8'));
    expect(disk.asks[0].ask).not.toHaveProperty('ownerAnswererOpenId');
    expect(card.ownerAnswererOpenId).toBe('ou_owner');
    expect(hasFooter(remote, card)).toBe(true);
    disk.asks[0].ask.ownerAnswererOpenId = 'ou_stale';
    writeFileSync(file, JSON.stringify(disk));
    expect(new TurnReplyCardStore(dir).read(key)?.asks?.[0]?.ask).not.toHaveProperty('ownerAnswererOpenId');
  });

  it.each(['progress', 'recovery'] as const)('refreshes the current owner policy during %s', async mode => {
    expect(hasFooter(remote, card)).toBe(true);
    const originalFooter = deadlineLine(card, 'zh');
    admin = false;
    const current = _getPending(card.askId)!;
    expect(current.ownerAnswererOpenId).toBeUndefined();
    const restarted = new TurnReplyCardStore(dir);
    await restarted.update(key, mode === 'recovery' ? { kind: 'recover' } : { kind: 'progress', text: 'Still working' }, io);
    expect(hasFooter(remote, current)).toBe(true);
    expect(markdown(JSON.parse(remote)).some(content => content.startsWith(originalFooter))).toBe(false);
    expect(restarted.read(key)?.asks?.[0]?.ask.settled).toBe(false);
  });

  it('does not restore an owner hint from display history when the live broker snapshot is unavailable', () => {
    const record = store.read(key)!;
    record.asks![0]!.ask.ownerAnswererOpenId = 'ou_stale';
    _resetForTest();
    const fallback = buildTurnReplyCard(record, presentation);
    const { ownerAnswererOpenId: _owner, ...withoutOwner } = card;
    expect(hasFooter(fallback, withoutOwner)).toBe(true);
  });

  it('refreshes owner policy when a recovery PATCH failed before permissions changed', async () => {
    const originalFooter = deadlineLine(card, 'zh');
    const patch = io.patch;
    io.patch = async () => { throw new Error('PATCH failed'); };
    await expect(store.update(key, { kind: 'recover' }, io)).rejects.toThrow('PATCH failed');
    admin = false;
    io.patch = patch;
    await new TurnReplyCardStore(dir).update(key, { kind: 'recover' }, io);
    expect(hasFooter(remote, _getPending(card.askId)!)).toBe(true);
    expect(markdown(JSON.parse(remote)).some(content => content.startsWith(originalFooter))).toBe(false);
  });
});
