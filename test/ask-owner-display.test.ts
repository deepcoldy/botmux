import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  _getPending, _resetForTest, getAskSnapshot, invalidateAll, registerHostAsk, releaseExplicitAskHandoff,
  restorePersistedAsks, setAskPersistStore, setAskOwnerResolver, setCanTalkChecker, setCardDispatcher, submitCustomReply, explicitAskSnapshot,
} from '../src/core/ask-broker.js';
import { createAskOwnerResolver } from '../src/core/ask-owner-answer.js';
import { createAskPersistStore } from '../src/core/ask-persist-store.js';
import { createExplicitAskContinuation, readExplicitAskCardResult } from '../src/core/explicit-ask-continuation.js';
import type { CreateAskInput, PendingAsk } from '../src/core/ask-types.js';
import { buildTurnReplyCard } from '../src/im/lark/turn-reply-card.js';
import { deadlineLine } from '../src/im/lark/ask-card-look.js';
import { TurnReplyCardStore, type TurnReplyCardTransport } from '../src/services/turn-reply-card.js';

const key = { larkAppId: 'app', sessionId: 'session', turnId: 'turn' };
const route = { chatId: 'oc_chat', rootMessageId: 'om_root' };
const askInput: CreateAskInput = {
  larkAppId: key.larkAppId, sessionId: key.sessionId, ...route,
  originKind: 'host_explicit', requestId: 'ask', timeoutMs: 60_000,
  answererOpenId: 'ou_collaborator',
  questions: [{ prompt: 'Which review thread?', inputMode: 'text', multiSelect: false, options: [] }],
};
const presentation = { showProcess: true, showToolResults: true, canStop: false };
let dir: string;
let store: TurnReplyCardStore;
let card: PendingAsk;
let waiting: ReturnType<typeof registerHostAsk>;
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

function wireBroker() {
  setCanTalkChecker(() => true);
  setAskOwnerResolver(createAskOwnerResolver({
    session: () => ({ ...key, ...route, ownerOpenId: 'ou_owner' }),
    botOwner: () => undefined, canOperate: () => admin, isPeerBot: () => false,
  }));
  setCardDispatcher({ async send(ask) { card = ask; return { messageId: 'om_reply' }; } });
  setAskPersistStore(createAskPersistStore(join(dir, 'ask-store')));
}

beforeEach(async () => {
  vi.useFakeTimers(); _resetForTest();
  dir = mkdtempSync(join(tmpdir(), 'ask-owner-display-'));
  store = new TurnReplyCardStore(dir); admin = true;
  wireBroker();
  io = { render: record => buildTurnReplyCard(record, presentation), getLiveAsk: getAskSnapshot,
    getDurableAskResult: (ask, id) => readExplicitAskCardResult(join(dir, 'receipts'), ask, id),
    beforeEffect: () => {}, isWithdrawn: () => false,
    send: async body => { remote = body; return 'om_reply'; }, patch: async (_id, body) => { remote = body; } };
  await store.prepare(key, { mode: 'unified', chatId: route.chatId, rootId: route.rootMessageId });
  await store.update(key, { kind: 'start' }, io);
  waiting = registerHostAsk(askInput);
  await vi.advanceTimersByTimeAsync(0);
  await store.update(key, { kind: 'ask', entry: { ask: card } }, io);
});
afterEach(() => {
  invalidateAll('test cleanup'); _resetForTest(); vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

async function answerAndRestore() {
  expect(store.read(key)!.asks?.[0]?.result).toBeUndefined();
  expect(submitCustomReply({ askId: card.askId, by: 'ou_collaborator', text: 'answer before card write' })).toBe('accepted');
  await expect(waiting).resolves.toMatchObject({ kind: 'answered', by: 'ou_collaborator' });
  // The answer is durable, but the reply-card result write was lost in the crash.
  expect(store.read(key)!.asks?.[0]?.result).toBeUndefined();
  _resetForTest(); wireBroker();
  expect(restorePersistedAsks(Date.now(), key.larkAppId)).toBe(1);
  expect(_getPending(card.askId)?.result).toMatchObject({ kind: 'answered', comment: 'answer before card write' });
}

async function recoverWithCurrentOrphans(target: TurnReplyCardStore) {
  const record = target.read(key)!;
  const orphanAskIds = (record.asks ?? []).filter(entry => !entry.result && !getAskSnapshot(entry.ask.askId))
    .map(entry => entry.ask.askId);
  await target.update(key, { kind: 'recover', orphanAskIds }, io);
}

async function answerAndReleaseBeforeRecovery() {
  const continuation = createExplicitAskContinuation({ dir: join(dir, 'receipts'), appId: key.larkAppId,
    register: registerHostAsk, releaseHandoff: releaseExplicitAskHandoff, snapshot: explicitAskSnapshot,
    canResume: () => true, dispatch: async () => true, onError: error => { throw error; } });
  const answer = continuation.wait({ ...askInput, requestId: 'ask' });
  expect(submitCustomReply({ askId: card.askId, by: 'ou_collaborator', text: 'receipt owns the accepted answer' })).toBe('accepted');
  await expect(answer).resolves.toMatchObject({ kind: 'answered', by: 'ou_collaborator' });
  await expect(waiting).resolves.toMatchObject({ kind: 'answered' });
  expect(store.read(key)?.asks?.[0]?.result).toBeUndefined();
  _resetForTest(); wireBroker();
  expect(restorePersistedAsks(Date.now(), key.larkAppId)).toBe(0);
}

describe('owner presentation in persisted reply cards', () => {
  it('recovers a receipted answer when the continuation released the handoff before the first recovery', async () => {
    await answerAndReleaseBeforeRecovery();
    await recoverWithCurrentOrphans(new TurnReplyCardStore(dir));
    expect(store.read(key)?.asks?.[0]?.result).toMatchObject({ kind: 'answered', by: 'ou_collaborator',
      comment: 'receipt owns the accepted answer' });
    expect(remote).toContain('receipt owns the accepted answer');
    expect(store.read(key)?.asks?.[0]?.ask).not.toHaveProperty('ownerAnswererOpenId');
    rmSync(join(dir, 'receipts'), { recursive: true });
    _resetForTest(); wireBroker();
    await recoverWithCurrentOrphans(new TurnReplyCardStore(dir));
    expect(store.read(key)?.asks?.[0]?.result).toMatchObject({ kind: 'answered', by: 'ou_collaborator' });
    expect(remote).toContain('receipt owns the accepted answer');
  });

  it.each(['nonce', 'ask', 'app', 'session', 'chat', 'root', 'questions', 'message', 'origin', 'gateway', 'delivery'] as const)
  ('does not adopt an unrelated durable receipt: %s', async mismatch => {
    await answerAndReleaseBeforeRecovery();
    const other = { ...card };
    if (mismatch === 'nonce') other.nonce = 'other';
    if (mismatch === 'ask') other.askId = 'other';
    if (mismatch === 'app') other.larkAppId = 'other';
    if (mismatch === 'session') other.sessionId = 'other';
    if (mismatch === 'chat') other.chatId = 'other';
    if (mismatch === 'root') other.rootMessageId = 'other';
    if (mismatch === 'questions') other.questions = [{ ...card.questions[0]!, prompt: 'Another question' }];
    if (mismatch === 'origin') other.originKind = 'explicit';
    if (mismatch === 'gateway') other.nativeGatewayOrigin = { turnId: 'turn', workerGeneration: 1 };
    if (mismatch === 'delivery') other.deliveryTarget = { kind: 'document-author', openId: 'ou_author',
      turnId: 'turn', fileToken: 'file', commentId: 'comment' };
    expect(readExplicitAskCardResult(join(dir, 'receipts'), other, mismatch === 'message' ? 'other' : 'om_reply'))
      .toBeUndefined();
  });

  it('reads a pre-nonce receipt only for its exact delivered message', async () => {
    await answerAndReleaseBeforeRecovery();
    const file = join(dir, 'receipts', readdirSync(join(dir, 'receipts'))[0]!);
    const receipt = JSON.parse(readFileSync(file, 'utf8'));
    delete receipt.card.nonce;
    writeFileSync(file, JSON.stringify(receipt));
    const legacy = { ...card, requestId: undefined };
    expect(readExplicitAskCardResult(join(dir, 'receipts'), legacy, 'om_reply')).toMatchObject({ kind: 'answered' });
    expect(readExplicitAskCardResult(join(dir, 'receipts'), legacy, 'other')).toBeUndefined();
    expect(() => readExplicitAskCardResult(join(dir, 'receipts'), legacy)).toThrow(/binding/);
  });

  it('keeps a legacy receipt with insufficient card metadata retryable instead of orphaning it', async () => {
    await answerAndReleaseBeforeRecovery();
    const file = join(dir, 'receipts', readdirSync(join(dir, 'receipts'))[0]!);
    const receipt = JSON.parse(readFileSync(file, 'utf8'));
    delete receipt.card.nonce;
    delete receipt.card.cardMessageId;
    writeFileSync(file, JSON.stringify(receipt));
    expect(() => readExplicitAskCardResult(join(dir, 'receipts'), card, 'om_reply')).toThrow(/binding/);
    await expect(recoverWithCurrentOrphans(new TurnReplyCardStore(dir))).rejects.toThrow(/binding/);
    expect(store.read(key)?.asks?.[0]?.result).toBeUndefined();
  });

  it('keeps a pending display retryable when its receipt cannot be read', async () => {
    await answerAndReleaseBeforeRecovery();
    const file = join(dir, 'receipts', readdirSync(join(dir, 'receipts'))[0]!);
    writeFileSync(file, '{');
    await expect(recoverWithCurrentOrphans(new TurnReplyCardStore(dir))).rejects.toThrow();
    expect(store.read(key)?.asks?.[0]?.result).toBeUndefined();
  });

  it('rejects a structurally malformed matching result without persisting it', async () => {
    await answerAndReleaseBeforeRecovery();
    const file = join(dir, 'receipts', readdirSync(join(dir, 'receipts'))[0]!);
    const receipt = JSON.parse(readFileSync(file, 'utf8'));
    receipt.result = { kind: 'answered' };
    writeFileSync(file, JSON.stringify(receipt));
    expect(() => readExplicitAskCardResult(join(dir, 'receipts'), card, 'om_reply')).toThrow();
    await expect(recoverWithCurrentOrphans(new TurnReplyCardStore(dir))).rejects.toThrow();
    expect(store.read(key)?.asks?.[0]?.result).toBeUndefined();
  });

  it.each([null, false, 0, ''])('rejects a falsy malformed result without orphaning: %j', async value => {
    await answerAndReleaseBeforeRecovery();
    const file = join(dir, 'receipts', readdirSync(join(dir, 'receipts'))[0]!);
    const receipt = JSON.parse(readFileSync(file, 'utf8'));
    receipt.result = value;
    writeFileSync(file, JSON.stringify(receipt));
    expect(() => readExplicitAskCardResult(join(dir, 'receipts'), card, 'om_reply')).toThrow();
    await expect(recoverWithCurrentOrphans(new TurnReplyCardStore(dir))).rejects.toThrow();
    expect(store.read(key)?.asks?.[0]?.result).toBeUndefined();
  });

  it('recovers an intact matching receipt despite an unrelated corrupt file', async () => {
    mkdirSync(join(dir, 'receipts'));
    writeFileSync(join(dir, 'receipts', `${'0'.repeat(64)}.json`), '{');
    await answerAndReleaseBeforeRecovery();
    await recoverWithCurrentOrphans(new TurnReplyCardStore(dir));
    expect(store.read(key)?.asks?.[0]?.result).toMatchObject({ kind: 'answered', by: 'ou_collaborator' });
    expect(remote).toContain('receipt owns the accepted answer');
  });

  it('settles an orphan even when an unrelated receipt file is corrupt', async () => {
    await answerAndReleaseBeforeRecovery();
    rmSync(join(dir, 'receipts'), { recursive: true, force: true });
    mkdirSync(join(dir, 'receipts'));
    writeFileSync(join(dir, 'receipts', `${'0'.repeat(64)}.json`), '{');
    await recoverWithCurrentOrphans(new TurnReplyCardStore(dir));
    expect(store.read(key)?.asks?.[0]?.result).toMatchObject({ kind: 'invalidated' });
  });

  it('replays a failed same-content forced PATCH after an earlier recovery', async () => {
    await recoverWithCurrentOrphans(new TurnReplyCardStore(dir));
    let patchCount = 0;
    const patch = io.patch;
    io.forcePatch = true;
    io.patch = async () => { throw new Error('forced PATCH failed'); };
    await expect(store.update(key, { kind: 'ask', entry: { ask: card } }, io)).rejects.toThrow('forced PATCH failed');
    expect(store.read(key)?.pendingPatch?.content).toBe(store.read(key)?.lastCard);
    io.forcePatch = false;
    io.patch = async (...args) => { patchCount++; return patch(...args); };
    await recoverWithCurrentOrphans(new TurnReplyCardStore(dir));
    expect(patchCount).toBe(1);
    expect(store.read(key)?.pendingPatch).toBeUndefined();
  });

  it('strips runtime owner hints on disk and on reading an older record without changing the live snapshot', () => {
    const file = join(store.directory, `${store.id(key)}.json`);
    const disk = JSON.parse(readFileSync(file, 'utf8'));
    expect(disk.asks[0].ask).not.toHaveProperty('ownerAnswererOpenId');
    expect(disk.asks[0].ask.requestId).toBe('ask');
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

  it('does not reuse the previous Ask footer when a short process advances to another question', async () => {
    const first = card;
    expect(submitCustomReply({ askId: first.askId, by: 'ou_collaborator', text: 'first answered' })).toBe('accepted');
    const firstResult = await waiting;
    void registerHostAsk({ ...askInput, requestId: 'next', answererOpenId: 'ou_other_admin' });
    await vi.advanceTimersByTimeAsync(0);
    const second = card;
    expect(second.askId).not.toBe(first.askId);
    const record = store.read(key)!;
    record.asks![0]!.result = firstResult;
    record.asks![0]!.ask.settled = true;
    record.asks!.push({ ask: second });
    record.activity?.push({ kind: 'ask', id: second.askId });
    _resetForTest();
    const { ownerAnswererOpenId: _owner, ...secondWithoutOwner } = second;
    const expected = deadlineLine(secondWithoutOwner, 'zh');
    const normal = buildTurnReplyCard(record, presentation);
    expect(markdown(JSON.parse(normal)).some(content => content.startsWith(expected))).toBe(true);
    const shortProcess = buildTurnReplyCard(record, { ...presentation, preserveStoredAskFooter: true });
    expect(markdown(JSON.parse(shortProcess)).some(content => content.startsWith(expected))).toBe(true);
    expect(hasFooter(shortProcess, first)).toBe(false);
  });

  it('preserves the last host-rendered owner footer for an unconnected short-process publisher', () => {
    _resetForTest();
    const record = store.read(key)!;
    expect(hasFooter(buildTurnReplyCard(record, presentation), card)).toBe(false);
    const shortProcess = buildTurnReplyCard(record, { ...presentation, preserveStoredAskFooter: true });
    expect(hasFooter(shortProcess, card)).toBe(true);
  });

  it.each(['text', 'number'] as const)('preserves the host footer for a real %s input form in a short process', async type => {
    const previous = card;
    expect(submitCustomReply({ askId: previous.askId, by: 'ou_collaborator', text: 'first answered' })).toBe('accepted');
    const result = await waiting;
    await store.update(key, { kind: 'ask', entry: { ask: previous, result } }, io);
    void registerHostAsk({ ...askInput, requestId: 'form', answererOpenId: 'ou_form_collaborator', questions: [
      { prompt: 'Input form question', input: { type }, multiSelect: false, options: [] },
    ] });
    await vi.advanceTimersByTimeAsync(0);
    const form = card;
    await store.update(key, { kind: 'ask', entry: { ask: form } }, io);
    expect(hasFooter(remote, form)).toBe(true);
    _resetForTest();
    const record = store.read(key)!;
    expect(hasFooter(buildTurnReplyCard(record, presentation), form)).toBe(false);
    const shortProcess = buildTurnReplyCard(record, { ...presentation, preserveStoredAskFooter: true });
    expect(hasFooter(shortProcess, form)).toBe(true);
    expect(hasFooter(shortProcess, previous)).toBe(false);
  });

  it('preserves a legacy numeric footer id when the record contains only the same Ask', () => {
    _resetForTest();
    const record = store.read(key)!;
    const previous = JSON.parse(record.lastCard!);
    const footer = previous.body.elements.find((element: any) => element.tag === 'markdown'
      && typeof element.element_id === 'string' && element.element_id.startsWith('botmux_turn_control_ask_'));
    expect(footer).toBeDefined();
    footer.element_id = 'botmux_turn_control_ask_4';
    record.lastCard = JSON.stringify(previous);
    const upgraded = buildTurnReplyCard(record, { ...presentation, preserveStoredAskFooter: true });
    expect(hasFooter(upgraded, card)).toBe(true);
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

  it('renders the accepted answer when the working card has not recorded settlement yet', async () => {
    expect(submitCustomReply({ askId: card.askId, by: 'ou_collaborator', text: 'answer before card write' })).toBe('accepted');
    await expect(waiting).resolves.toMatchObject({ kind: 'answered' });
    expect(store.read(key)!.asks?.[0]?.result).toBeUndefined();
    const rendered = buildTurnReplyCard(store.read(key)!, presentation);
    expect(rendered).toContain('Which review thread?');
    expect(rendered).toContain('answer before card write');
  });

  it('persists the live answered result during the first recovery', async () => {
    await answerAndRestore();
    const restarted = new TurnReplyCardStore(dir);
    await recoverWithCurrentOrphans(restarted);
    const entry = restarted.read(key)?.asks?.[0];
    expect(entry?.result).toMatchObject({ kind: 'answered', by: 'ou_collaborator', comment: 'answer before card write' });
    expect(entry?.ask.settled).toBe(true);
    expect(entry?.ask).not.toHaveProperty('ownerAnswererOpenId');
    expect(remote).toContain('Which review thread?');
    expect(remote).toContain('answer before card write');
  });

  it('keeps the accepted result after handoff release and a later recovery without a live broker entry', async () => {
    await answerAndRestore();
    await recoverWithCurrentOrphans(new TurnReplyCardStore(dir));
    releaseExplicitAskHandoff(askInput);
    _resetForTest(); wireBroker();
    expect(restorePersistedAsks(Date.now(), key.larkAppId)).toBe(0);
    const restarted = new TurnReplyCardStore(dir);
    await recoverWithCurrentOrphans(restarted);
    expect(restarted.read(key)?.asks?.[0]?.result).toMatchObject({ kind: 'answered', comment: 'answer before card write' });
    expect(remote).toContain('answer before card write');
    expect(remote).not.toContain('Task no longer awaiting this answer');
  });

  it('lets a durable live answer replace a provisional runtime invalidation during recovery', async () => {
    await store.update(key, { kind: 'terminal', phase: 'ambiguous', disconnected: true, orphanAskIds: [card.askId] }, io);
    expect(store.read(key)?.asks?.[0]).toMatchObject({ result: { kind: 'invalidated' }, runtimeInvalidated: true });
    expect(submitCustomReply({ askId: card.askId, by: 'ou_collaborator', text: 'answer after runtime close' })).toBe('accepted');
    await expect(waiting).resolves.toMatchObject({ kind: 'answered' });
    _resetForTest(); wireBroker();
    expect(restorePersistedAsks(Date.now(), key.larkAppId)).toBe(1);
    const restarted = new TurnReplyCardStore(dir);
    await recoverWithCurrentOrphans(restarted);
    const entry = restarted.read(key)?.asks?.[0];
    expect(entry?.result).toMatchObject({ kind: 'answered', comment: 'answer after runtime close' });
    expect(entry?.runtimeInvalidated).toBeUndefined();
    expect(remote).toContain('answer after runtime close');
  });

  it('re-renders a live answer instead of replaying a stale pending PATCH body', async () => {
    const patch = io.patch;
    io.patch = async () => { throw new Error('stale PATCH retained'); };
    await expect(store.update(key, { kind: 'terminal', phase: 'ambiguous', disconnected: true, orphanAskIds: [card.askId] }, io))
      .rejects.toThrow('stale PATCH retained');
    io.patch = patch;
    expect(submitCustomReply({ askId: card.askId, by: 'ou_collaborator', text: 'answer supersedes stale patch' })).toBe('accepted');
    await expect(waiting).resolves.toMatchObject({ kind: 'answered' });
    _resetForTest(); wireBroker();
    expect(restorePersistedAsks(Date.now(), key.larkAppId)).toBe(1);
    const restarted = new TurnReplyCardStore(dir);
    await recoverWithCurrentOrphans(restarted);
    expect(restarted.read(key)?.asks?.[0]?.result).toMatchObject({ kind: 'answered', comment: 'answer supersedes stale patch' });
    expect(remote).toContain('answer supersedes stale patch');
    expect(remote).not.toContain('Task no longer awaiting this answer');
  });

  it('recomputes orphans when the live entry disappears behind a stale caller selection', async () => {
    await answerAndRestore();
    io.getLiveAsk = () => {
      releaseExplicitAskHandoff(askInput);
      _resetForTest();
      return undefined;
    };
    const restarted = new TurnReplyCardStore(dir);
    await restarted.update(key, { kind: 'recover', orphanAskIds: [] }, io);
    expect(restarted.read(key)?.asks?.[0]?.result).toMatchObject({ kind: 'invalidated' });
  });

  it('invalidates a permanently missing live Ask without reviving its owner hint', async () => {
    _resetForTest();
    rmSync(join(dir, 'ask-store'), { recursive: true, force: true });
    wireBroker();
    expect(restorePersistedAsks(Date.now(), key.larkAppId)).toBe(0);
    const restarted = new TurnReplyCardStore(dir);
    await recoverWithCurrentOrphans(restarted);
    const entry = restarted.read(key)?.asks?.[0];
    expect(entry?.result).toMatchObject({ kind: 'invalidated' });
    expect(entry?.ask).not.toHaveProperty('ownerAnswererOpenId');
    expect(remote).toContain('Which review thread?');
  });
});
