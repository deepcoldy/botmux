import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  reply: vi.fn(),
  forward: vi.fn(),
  delete: vi.fn(),
  request: vi.fn(),
  emitHookEvent: vi.fn(),
  sharing: false,
  observePublished: vi.fn(),
  getObservedMessage: vi.fn(),
}));

vi.mock('../src/services/group-context-settings-store.js', () => ({ getGroupContextSettings: () => ({ enabled: mocks.sharing, mode: 'history' }) }));
vi.mock('../src/services/group-context-runtime.js', () => ({ observePublishedGroupMessage: mocks.observePublished }));
vi.mock('../src/services/group-context-store.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/group-context-store.js')>(),
  getGroupContextMessage: mocks.getObservedMessage,
}));

vi.mock('../src/bot-registry.js', () => ({
  getBotClient: () => ({
    im: { v1: { message: { create: mocks.create, reply: mocks.reply, forward: mocks.forward, delete: mocks.delete } } },
    request: mocks.request,
  }),
  getAllBots: () => [],
  getBot: vi.fn(),
  formatLarkError: (value: unknown) => String(value),
  loadBotConfigs: () => [],
}));

vi.mock('../src/services/hook-runner.js', () => ({
  emitHookEvent: mocks.emitHookEvent,
}));

import { deleteMessage, forwardMessage, replyMessage, resetOutboundBodyMemoForTest, sendMessage, sendUserMessage, urgentMessage } from '../src/im/lark/client.js';
import { takeLarkDeliveryTarget } from '../src/im/lark/delivery-target.js';
import {
  setSessionHistoryLiveObserver,
  type SessionHistoryLiveObservation,
} from '../src/dashboard/session-history-live-bridge.js';
import { getCardSnapshotEntry, sessionHistoryCardCache } from '../src/dashboard/session-history-card-cache.js';

describe('Lark outbound hook provider replay suppression', () => {
  it.each(['create', 'reply'] as const)('preserves the provider rejection code from %s for report recovery', async method => {
    mocks[method].mockResolvedValueOnce({ code: 230002, msg: 'bot not in chat' });
    const action = method === 'create' ? sendMessage('app', 'oc_chat', 'body') : replyMessage('app', 'om_root', 'body');
    await expect(action).rejects.toMatchObject({ code: 230002 });
    expect(mocks.emitHookEvent).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    resetOutboundBodyMemoForTest();
    setSessionHistoryLiveObserver(undefined);
    mocks.create.mockReset().mockResolvedValue({ code: 0, data: { message_id: 'om_send' } });
    mocks.reply.mockReset().mockResolvedValue({ code: 0, data: { message_id: 'om_reply' } });
    mocks.delete.mockReset().mockResolvedValue({ code: 0 });
    mocks.request.mockReset().mockResolvedValue({ code: 0 });
    mocks.emitHookEvent.mockReset();
    mocks.sharing = false;
    mocks.observePublished.mockReset();
    mocks.getObservedMessage.mockReset();
  });

  it('records actual provider destinations for one-time unified delivery evidence', async () => {
    mocks.reply.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_reply_actual', chat_id: 'oc_home', root_id: 'om_original' } });
    await replyMessage('app', 'om_original', 'body', 'text', true);
    expect(takeLarkDeliveryTarget('app', 'om_reply_actual')).toEqual({
      mode: 'thread', rootMessageId: 'om_original', chatId: 'oc_home',
    });
    expect(takeLarkDeliveryTarget('app', 'om_reply_actual')).toBeUndefined();

    mocks.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_send_actual', chat_id: 'oc_home' } });
    await sendMessage('app', 'oc_home', 'body');
    expect(takeLarkDeliveryTarget('app', 'om_send_actual')).toEqual({ mode: 'plain', chatId: 'oc_home' });
  });

  it('reports only a native topic for a confirmed root in the target chat', async () => {
    const onRootTopic = vi.fn();
    for (const patch of [
      { chat_id: 'oc_other' }, { chat_id: undefined }, { parent_id: 'om_parent' }, { root_id: 'om_other' },
      { thread_id: 'om_root' }, { thread_id: undefined }, {},
    ]) {
      mocks.create.mockResolvedValueOnce({
        code: 0, data: { message_id: 'om_root', chat_id: 'oc_chat', thread_id: 'omt_daily', ...patch },
      });
      await sendMessage('app', 'oc_chat', 'report', 'text', undefined, undefined, { onRootTopic });
    }
    expect(onRootTopic).toHaveBeenCalledOnce();
    expect(onRootTopic).toHaveBeenCalledWith('omt_daily');
  });

  it('keeps the ordinary first-send hook', async () => {
    await sendMessage('app', 'oc_chat', 'answer', 'text', 'stable-uuid', { sessionId: 'sid' });

    expect(mocks.emitHookEvent).toHaveBeenCalledOnce();
    expect(mocks.emitHookEvent).toHaveBeenCalledWith('outbound.send', expect.objectContaining({
      messageId: 'om_send',
      uuid: 'stable-uuid',
      sessionId: 'sid',
    }));
  });

  it('publishes acknowledged outbound content and session binding to the warm-cache bridge', async () => {
    const observations: SessionHistoryLiveObservation[] = [];
    setSessionHistoryLiveObserver(observation => { observations.push(observation); });
    await sendMessage('app', 'oc_chat', 'answer', 'text', undefined, { sessionId: 'sid' });
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      kind: 'message', source: 'outbound', larkAppId: 'app', chatId: 'oc_chat', sessionId: 'sid',
      message: { message_id: 'om_send', msg_type: 'text', body: { content: '{"text":"answer"}' } },
    });
  });

  it('prefers the provider-returned body for idempotent replay over the current request body', async () => {
    const observations: SessionHistoryLiveObservation[] = [];
    setSessionHistoryLiveObserver(observation => observations.push(observation));
    const originalContent = JSON.stringify({ text: 'original actually sent' });
    mocks.create.mockResolvedValueOnce({
      code: 0,
      data: { message_id: 'om_send', chat_id: 'oc_chat', body: { content: originalContent } },
    });
    await sendMessage('app', 'oc_chat', 'changed request was not sent', 'text', 'stable-uuid');
    expect(observations).toHaveLength(1);
    const observed = observations[0] as Extract<SessionHistoryLiveObservation, { kind: 'message' }>;
    expect(observed.message.body.content).toBe(originalContent);
  });

  it('recovers the original body on an idempotent replay whose provider receipt omits content', async () => {
    const observations: SessionHistoryLiveObservation[] = [];
    setSessionHistoryLiveObserver(observation => observations.push(observation));
    const original = JSON.stringify({ text: 'original sent' });
    const replayUuid = `replay-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    // First send: provider echoes the original body and confirms the chat.
    mocks.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_replay', chat_id: 'oc_chat', body: { content: original } } });
    await sendMessage('app', 'oc_chat', 'original sent', 'text', replayUuid);
    // Replay with a changed request body; provider returns only the original id, no content.
    mocks.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_replay' } });
    await sendMessage('app', 'oc_chat', 'changed request not sent', 'text', replayUuid);
    expect(observations).toHaveLength(2);
    const replayObs = observations[1] as Extract<SessionHistoryLiveObservation, { kind: 'message' }>;
    expect(replayObs.message.body.content).toBe(original);
  });

  it('suppresses a UUID replay reused across a different chat binding', async () => {
    const observations: SessionHistoryLiveObservation[] = [];
    setSessionHistoryLiveObserver(observation => observations.push(observation));
    const uuid = `cross-chat-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const secretA = JSON.stringify({ text: 'CHAT_A_SECRET_5623' });
    // First delivery to chat A echoes the secret body and confirms chat A.
    mocks.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_a', chat_id: 'oc_A', body: { content: secretA } } });
    await sendMessage('app', 'oc_A', 'CHAT_A_SECRET_5623', 'text', uuid, { sessionId: 'sidA' });
    // Same app+UUID replayed aimed at chat B; provider receipt omits the body.
    mocks.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_a' } });
    await sendMessage('app', 'oc_B', 'a different request body', 'text', uuid, { sessionId: 'sidB' });

    expect(observations).toHaveLength(1);
    const only = observations[0] as Extract<SessionHistoryLiveObservation, { kind: 'message' }>;
    expect(only.chatId).toBe('oc_A');
    expect(only.message.message_id).toBe('om_a');
  });

  it('suppresses a UUID replay whose session binding differs', async () => {
    const observations: SessionHistoryLiveObservation[] = [];
    setSessionHistoryLiveObserver(observation => observations.push(observation));
    const uuid = `cross-sid-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    mocks.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_s', chat_id: 'oc_chat', body: { content: '{"text":"sid-A"}' } } });
    await sendMessage('app', 'oc_chat', 'sid-A', 'text', uuid, { sessionId: 'sidA' });
    mocks.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_s' } });
    await sendMessage('app', 'oc_chat', 'sid-B', 'text', uuid, { sessionId: 'sidB' });
    expect(observations).toHaveLength(1);
    expect((observations[0] as any).sessionId).toBe('sidA');
  });

  it('scopes the body memo by lark app so equal UUIDs do not leak across apps', async () => {
    const observations: SessionHistoryLiveObservation[] = [];
    setSessionHistoryLiveObserver(observation => observations.push(observation));
    const uuid = `cross-app-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    // App A first send: provider echoes A's body and confirms the shared chat.
    // A cold stable-UUID receipt without an echoed body would be fail-closed.
    const bodyA = JSON.stringify({ text: 'BOT_A_SECRET_5623' });
    mocks.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_appA', chat_id: 'oc_shared', body: { content: bodyA } } });
    await sendMessage('appA', 'oc_shared', 'BOT_A_SECRET_5623', 'text', uuid);
    // App B reuses the identical UUID string; it must recover its OWN body, not A's.
    const bodyB = JSON.stringify({ text: 'BOT_B_BODY_5623' });
    mocks.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_appB', chat_id: 'oc_shared', body: { content: bodyB } } });
    await sendMessage('appB', 'oc_shared', 'BOT_B_BODY_5623', 'text', uuid);

    expect(observations).toHaveLength(2);
    const a = observations[0] as Extract<SessionHistoryLiveObservation, { kind: 'message' }>;
    const b = observations[1] as Extract<SessionHistoryLiveObservation, { kind: 'message' }>;
    expect(a.larkAppId).toBe('appA');
    expect(a.message.body.content).toContain('BOT_A_SECRET_5623');
    expect(b.larkAppId).toBe('appB');
    expect(b.message.body.content).toContain('BOT_B_BODY_5623');
    expect(b.message.body.content).not.toContain('BOT_A_SECRET_5623');
  });

  it('scopes the body memo by operation so send and reply UUIDs do not share a body', async () => {
    const observations: SessionHistoryLiveObservation[] = [];
    setSessionHistoryLiveObserver(observation => observations.push(observation));
    const uuid = `cross-op-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    mocks.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_send_op', chat_id: 'oc_chat', body: { content: JSON.stringify({ text: 'SEND_BODY_5623' }) } } });
    await sendMessage('app', 'oc_chat', 'SEND_BODY_5623', 'text', uuid);
    // Same UUID on the reply API is a distinct operation namespace.
    mocks.reply.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_reply_op', chat_id: 'oc_chat', root_id: 'om_root', body: { content: JSON.stringify({ text: 'REPLY_BODY_5623' }) } } });
    await replyMessage('app', 'om_root', 'REPLY_BODY_5623', 'text', false, uuid, { chatId: 'oc_chat' });
    expect(observations).toHaveLength(2);
    const replyObs = observations[1] as Extract<SessionHistoryLiveObservation, { kind: 'message' }>;
    expect(replyObs.message.body.content).toContain('REPLY_BODY_5623');
    expect(replyObs.message.body.content).not.toContain('SEND_BODY_5623');
  });

  it('suppresses a reply replay whose retry adds a root the original delivery lacked', async () => {
    const observations: SessionHistoryLiveObservation[] = [];
    setSessionHistoryLiveObserver(observation => observations.push(observation));
    const uuid = `reply-root-asym-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    // First delivery: non-thread reply, no root_id in the receipt, chat confirmed,
    // and the provider echoes the body so the cold stable-UUID gate can accept it.
    mocks.reply.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_reply_asym', chat_id: 'oc_chat', body: { content: JSON.stringify({ text: 'non-thread body' }) } } });
    await replyMessage('app', 'om_target', 'non-thread body', 'text', false, uuid, { chatId: 'oc_chat' });
    // Retry: now in a thread and the receipt carries a new root B.
    mocks.reply.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_reply_asym', root_id: 'om_root_B' } });
    await replyMessage('app', 'om_target', 'thread body', 'text', true, uuid, { chatId: 'oc_chat' });
    expect(observations).toHaveLength(1);
    expect((observations[0] as Extract<SessionHistoryLiveObservation, { kind: 'message' }>).rootMessageId).toBeUndefined();
  });

  it('memoizes the provider-delivered body so a later no-content replay recovers it, not the request body', async () => {
    const observations: SessionHistoryLiveObservation[] = [];
    setSessionHistoryLiveObserver(observation => observations.push(observation));
    const uuid = `delivered-body-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const providerA = JSON.stringify({ text: 'PROVIDER_DELIVERED_A_5623' });
    // First request sends B but the provider echoes the actually-stored A, and
    // the receipt confirms the same chat binding.
    mocks.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_da', chat_id: 'oc_chat', body: { content: providerA } } });
    await sendMessage('app', 'oc_chat', 'REQUEST_B_NOT_SENT', 'text', uuid);
    // Replay with a changed request C and a receipt that omits the body.
    mocks.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_da' } });
    await sendMessage('app', 'oc_chat', 'REQUEST_C_NOT_SENT', 'text', uuid);
    expect(observations).toHaveLength(2);
    const replay = observations[1] as Extract<SessionHistoryLiveObservation, { kind: 'message' }>;
    expect(replay.message.body.content).toBe(providerA);
    expect(replay.message.body.content).not.toContain('REQUEST_B');
    expect(replay.message.body.content).not.toContain('REQUEST_C');
  });

  it('does not attribute a cold-memo UUID replay echoing another chat secret to the retry chat', async () => {
    const observations: SessionHistoryLiveObservation[] = [];
    setSessionHistoryLiveObserver(observation => observations.push(observation));
    const uuid = `cold-replay-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const secretA = JSON.stringify({ text: 'CHAT_A_ORIGINAL_SECRET_5623' });
    // Original delivery to chat A.
    mocks.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_cold_a', chat_id: 'oc_A', body: { content: secretA } } });
    await sendMessage('app', 'oc_A', 'CHAT_A_ORIGINAL_SECRET_5623', 'text', uuid);
    expect(observations).toHaveLength(1);
    // Simulate process restart / memo eviction.
    resetOutboundBodyMemoForTest();
    // Replay the same UUID aimed at chat B; provider idempotency returns A's
    // original message and body, with no chat_id in this receipt variant.
    mocks.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_cold_a', body: { content: secretA } } });
    await sendMessage('app', 'oc_B', 'CHAT_B_NEW_REQUEST', 'text', uuid);
    // The ambiguous cross-binding replay must be suppressed, not written under B.
    expect(observations).toHaveLength(1);
    expect(JSON.stringify(observations[0])).not.toContain('CHAT_B_NEW_REQUEST');
    expect((observations[0] as Extract<SessionHistoryLiveObservation, { kind: 'message' }>).chatId).toBe('oc_A');
  });

  it('suppresses a cold replay whose provider receipt binds a different chat', async () => {
    const observations: SessionHistoryLiveObservation[] = [];
    setSessionHistoryLiveObserver(observation => observations.push(observation));
    const uuid = `cold-replay-bind-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    resetOutboundBodyMemoForTest();
    // Cold memo but the receipt authoritatively reports the original chat A while
    // the retry targets B.
    mocks.create.mockResolvedValueOnce({
      code: 0,
      data: { message_id: 'om_cold_b', chat_id: 'oc_A', body: { content: JSON.stringify({ text: 'A_SECRET' }) } },
    });
    await sendMessage('app', 'oc_B', 'B request', 'text', uuid);
    expect(observations).toHaveLength(0);
  });

  it('rejects a cold stable-UUID verbatim echo that lacks binding metadata', async () => {
    const observations: SessionHistoryLiveObservation[] = [];
    setSessionHistoryLiveObserver(observation => observations.push(observation));
    const uuid = `cold-verbatim-stable-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    resetOutboundBodyMemoForTest();
    // Same body text but the receipt carries no chat/root: the returned message id
    // could belong to another binding. A caller-stable UUID must not be accepted
    // on verbatim content alone.
    const verbatim = JSON.stringify({ text: 'SAME_BODY_5623' });
    mocks.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_original_other_binding', body: { content: verbatim } } });
    await sendMessage('app', 'oc_B', 'SAME_BODY_5623', 'text', uuid);
    expect(observations).toHaveLength(0);
  });

  it('accepts a cold random-UUID verbatim echo (necessarily a new send)', async () => {
    const observations: SessionHistoryLiveObservation[] = [];
    setSessionHistoryLiveObserver(observation => observations.push(observation));
    resetOutboundBodyMemoForTest();
    const verbatim = JSON.stringify({ text: 'RANDOM_NEW_SEND_5623' });
    mocks.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_random_new', body: { content: verbatim } } });
    // No explicit uuid -> dedupeUuid mints a fresh random one.
    await sendMessage('app', 'oc_chat', 'RANDOM_NEW_SEND_5623', 'text');
    expect(observations).toHaveLength(1);
  });

  it('rejects a cold reply echo when only chat matches but the required root is unconfirmed', async () => {
    const observations: SessionHistoryLiveObservation[] = [];
    setSessionHistoryLiveObserver(observation => observations.push(observation));
    const uuid = `cold-root-only-chat-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    resetOutboundBodyMemoForTest();
    const rootSecret = JSON.stringify({ text: 'ROOT_A_SECRET_5623' });
    // Receipt confirms the chat but omits root_id while the retry targets root B.
    mocks.reply.mockResolvedValueOnce({
      code: 0,
      data: { message_id: 'om_root_a', chat_id: 'oc_chat', body: { content: rootSecret } },
    });
    await replyMessage('app', 'om_root_B', 'retry B body', 'text', true, uuid, { chatId: 'oc_chat' });
    expect(observations).toHaveLength(0);
  });

  it('does not overwrite an original interactive card snapshot with an unsent retry card', async () => {
    sessionHistoryCardCache.clear();
    const uuid = `card-replay-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const cardA = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'ORIGINAL_CARD_A' }] } });
    const cardB = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'UNSENT_CARD_B' }] } });
    // Original delivery: provider echoes A and confirms the chat.
    mocks.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_card_replay', chat_id: 'oc_chat', body: { content: cardA } } });
    await sendMessage('app', 'oc_chat', cardA, 'interactive', uuid);
    // Replay with a different (never-sent) card B; provider still returns A.
    mocks.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_card_replay', chat_id: 'oc_chat', body: { content: cardA } } });
    await sendMessage('app', 'oc_chat', cardB, 'interactive', uuid);
    let snapshot = JSON.stringify(getCardSnapshotEntry('om_card_replay')?.card ?? {});
    expect(snapshot).toContain('ORIGINAL_CARD_A');
    expect(snapshot).not.toContain('UNSENT_CARD_B');

    // Replay whose receipt omits the body must not rewrite the snapshot with B.
    mocks.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_card_replay', chat_id: 'oc_chat' } });
    await sendMessage('app', 'oc_chat', cardB, 'interactive', uuid);
    snapshot = JSON.stringify(getCardSnapshotEntry('om_card_replay')?.card ?? {});
    expect(snapshot).toContain('ORIGINAL_CARD_A');
    expect(snapshot).not.toContain('UNSENT_CARD_B');
    sessionHistoryCardCache.clear();
  });

  it('records the provider-returned chatId on a reply card snapshot when hookContext is absent', async () => {
    sessionHistoryCardCache.clear();
    const uuid = `reply-chatid-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const card = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'REPLY_CARD' }] } });
    mocks.reply.mockResolvedValueOnce({
      code: 0,
      data: { message_id: 'om_reply_chat', chat_id: 'oc_B', body: { content: card } },
    });
    // No hookContext (7th arg) so the only chat binding is the provider receipt.
    await replyMessage('app', 'om_root', card, 'interactive', false, uuid, undefined);
    const entry = getCardSnapshotEntry('om_reply_chat');
    expect(entry).toBeTruthy();
    expect(entry?.chatId).toBe('oc_B');
    sessionHistoryCardCache.clear();
  });

  it('uses the echoed body when a warm UUID returns a different message id', async () => {
    const observations: SessionHistoryLiveObservation[] = [];
    setSessionHistoryLiveObserver(observation => observations.push(observation));
    const uuid = `msgid-change-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    mocks.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_old', chat_id: 'oc_chat', body: { content: JSON.stringify({ text: 'old body' }) } } });
    await sendMessage('app', 'oc_chat', 'old body', 'text', uuid);
    // A different returned id WITH an echoed provider body is authoritative.
    mocks.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_new', chat_id: 'oc_chat', body: { content: JSON.stringify({ text: 'new body' }) } } });
    await sendMessage('app', 'oc_chat', 'new body', 'text', uuid);
    expect(observations).toHaveLength(2);
    const second = observations[1] as Extract<SessionHistoryLiveObservation, { kind: 'message' }>;
    expect(second.message.message_id).toBe('om_new');
    expect(second.message.body.content).toContain('new body');
    expect(second.message.body.content).not.toContain('old body');
  });

  it('fails closed when a warm UUID returns a different id without an echoed body', async () => {
    const observations: SessionHistoryLiveObservation[] = [];
    setSessionHistoryLiveObserver(observation => observations.push(observation));
    const uuid = `msgid-change-nobody-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    mocks.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_old2', chat_id: 'oc_chat', body: { content: JSON.stringify({ text: 'old body' }) } } });
    await sendMessage('app', 'oc_chat', 'old body', 'text', uuid);
    // New id but no body proof: must not attribute the current request body.
    mocks.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_new2', chat_id: 'oc_chat' } });
    await sendMessage('app', 'oc_chat', 'changed body', 'text', uuid);
    expect(observations).toHaveLength(1);
    expect((observations[0] as Extract<SessionHistoryLiveObservation, { kind: 'message' }>).message.message_id).toBe('om_old2');
  });

  it('fails closed on a cold stable-UUID no-body receipt that matches chat and root', async () => {
    const observations: SessionHistoryLiveObservation[] = [];
    setSessionHistoryLiveObserver(observation => observations.push(observation));
    const uuid = `cold-idonly-binding-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    resetOutboundBodyMemoForTest();
    // Provider returns the original id plus matching locators but NO body. Chat
    // and root prove destination only, not that a possibly-changed body was sent.
    mocks.create.mockResolvedValueOnce({
      code: 0,
      data: { message_id: 'om_original_bound', chat_id: 'oc_chat', root_id: 'om_root', body: undefined },
    });
    await sendMessage('app', 'oc_chat', 'changed unsent body', 'text', uuid);
    expect(observations).toHaveLength(0);
  });

  it('fails closed on a cold stable-UUID receipt that returns only the original id', async () => {
    const observations: SessionHistoryLiveObservation[] = [];
    setSessionHistoryLiveObserver(observation => observations.push(observation));
    const uuid = `cold-idonly-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    resetOutboundBodyMemoForTest();
    mocks.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_original' } });
    await sendMessage('app', 'oc_chat', 'changed not sent', 'text', uuid);
    expect(observations).toHaveLength(0);
  });

  it('emits a recall tombstone when an already-withdrawn delete is accepted', async () => {
    const observations: SessionHistoryLiveObservation[] = [];
    setSessionHistoryLiveObserver(observation => observations.push(observation));
    mocks.delete.mockResolvedValueOnce({ code: 230011, msg: 'message already recalled' });
    const accepted = await deleteMessage('app', 'om_already', { acceptWithdrawn: true });
    expect(accepted).toBe(true);
    expect(observations).toEqual([
      expect.objectContaining({ kind: 'recall', larkAppId: 'app', messageId: 'om_already' }),
    ]);
  });

  it('writes the recall tombstone even when acceptWithdrawn defaults to false, but still returns false', async () => {
    const observations: SessionHistoryLiveObservation[] = [];
    setSessionHistoryLiveObserver(observation => observations.push(observation));
    mocks.delete.mockResolvedValueOnce({ code: 230011, msg: 'message already recalled' });
    const accepted = await deleteMessage('app', 'om_already_default');
    expect(accepted).toBe(false);
    expect(observations).toEqual([
      expect.objectContaining({ kind: 'recall', larkAppId: 'app', messageId: 'om_already_default' }),
    ]);
  });

  it('records published content without relying on self-message echo only when opted in', async () => {
    await sendMessage('app', 'oc_chat', 'not recorded');
    expect(mocks.observePublished).not.toHaveBeenCalled();
    mocks.sharing = true;
    await sendMessage('app', 'oc_chat', 'shared conclusion');
    expect(mocks.observePublished).toHaveBeenCalledWith('app', expect.objectContaining({
      message_id: 'om_send', chat_id: 'oc_chat', body: { content: '{"text":"shared conclusion"}' },
    }), undefined, { conversationScope: 'main' });
    mocks.reply.mockResolvedValue({ code: 0, data: { message_id: 'om_reply', chat_id: 'oc_chat' } });
    mocks.getObservedMessage.mockReturnValue({ messageId: 'om_parent', conversationScope: 'main' });
    await replyMessage('app', 'om_parent', 'shared reply');
    expect(mocks.observePublished).toHaveBeenLastCalledWith('app', expect.objectContaining({ message_id: 'om_reply', chat_id: 'oc_chat' }), undefined, {});
  });

  it.each(['send', 'reply'] as const)('records the content acknowledged by the provider for %s, prose as written', async kind => {
    mocks.sharing = true;
    mocks.reply.mockResolvedValue({ code: 0, data: { message_id: 'om_reply', chat_id: 'oc_chat' } });
    const raw = '协作说明：[协作技能](/home/alice/.agents/skills/collaboration/SKILL.md)';
    const action = kind === 'send' ? sendMessage('app', 'oc_chat', raw) : replyMessage('app', 'om_parent', raw);
    await action;
    const wire = (kind === 'send' ? mocks.create : mocks.reply).mock.calls[0][0].data.content;
    expect(JSON.parse(wire).text).toBe(raw);
    expect(mocks.observePublished.mock.calls[0][1].body.content).toBe(wire);
    expect(mocks.emitHookEvent.mock.calls[0][1].content).toBe(JSON.parse(wire).text);
  });

  it('carries actual publication destination when provider receipts omit topic metadata', async () => {
    mocks.sharing = true;
    await sendMessage('app', 'oc_chat', 'flat');
    expect(mocks.observePublished).toHaveBeenLastCalledWith('app', expect.any(Object), undefined,
      { conversationScope: 'main' });
    mocks.reply.mockResolvedValue({ code: 0, data: { message_id: 'om_reply', chat_id: 'oc_chat' } });
    mocks.getObservedMessage.mockImplementation((_app, _chat, messageId) => ({ messageId, conversationScope: 'main' }));
    await replyMessage('app', 'om_root', 'topic reply', 'text', true);
    expect(mocks.observePublished).toHaveBeenLastCalledWith('app', expect.any(Object), undefined,
      { conversationScope: 'thread', rootId: 'om_root' });
    await replyMessage('app', 'om_quote', 'flat quote', 'text', false);
    expect(mocks.observePublished).toHaveBeenLastCalledWith('app', expect.any(Object), undefined,
      {});
  });

  it('allows a native event to classify a sparse reply whose target was historically main', async () => {
    const store = await vi.importActual<typeof import('../src/services/group-context-store.js')>('../src/services/group-context-store.js');
    const runtime = await vi.importActual<typeof import('../src/services/group-context-runtime.js')>('../src/services/group-context-runtime.js');
    const ingest = await import('../src/services/group-context-ingest.js');
    const directory = mkdtempSync(join(tmpdir(), 'botmux-sparse-reply-'));
    const previousDirectory = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = directory;
    store._resetGroupContextStoreForTest();
    try {
      mocks.sharing = true;
      mocks.getObservedMessage.mockImplementation(store.getGroupContextMessage);
      mocks.observePublished.mockImplementation(runtime.observePublishedGroupMessage);
      store.upsertGroupContextMessage('app', { messageId: 'om_parent', chatId: 'oc_chat', conversationScope: 'main', senderId: 'ou_user', senderType: 'user', msgType: 'text', text: 'main starter', createTime: Date.now() - 10 });
      mocks.reply.mockResolvedValue({ code: 0, data: { message_id: 'om_reply', chat_id: 'oc_chat' } });
      await replyMessage('app', 'om_parent', 'reply body', 'text', false);
      const sparse = store.getGroupContextMessage('app', 'oc_chat', 'om_reply')!;
      expect(sparse).toMatchObject({ conversationScope: undefined, parentId: 'om_parent' });
      ingest.setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' as const }));
      ingest.ingestGroupContextEvent('app', {
        sender: { sender_type: 'app', sender_id: { app_id: 'app' } },
        message: { message_id: 'om_reply', chat_id: 'oc_chat', chat_type: 'group', message_type: 'text', content: '{"text":"reply body"}', create_time: String(sparse.createTime), root_id: 'om_parent', parent_id: 'om_parent', thread_id: 'omt_created_later' },
      });
      expect(store.getGroupContextMessage('app', 'oc_chat', 'om_reply')).toMatchObject({ conversationScope: 'thread', rootId: 'om_parent', threadId: 'omt_created_later' });
      expect(mocks.request).not.toHaveBeenCalled();
    } finally {
      ingest.setGroupContextSettingsResolver(undefined);
      store._resetGroupContextStoreForTest();
      if (previousDirectory === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = previousDirectory;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('inherits an observed native topic when reply_in_thread is omitted', async () => {
    mocks.sharing = true;
    mocks.reply.mockResolvedValue({ code: 0, data: { message_id: 'om_reply', chat_id: 'oc_chat' } });
    mocks.getObservedMessage.mockReturnValue({ messageId: 'om_nested', rootId: 'om_root', threadId: 'omt_topic', conversationScope: 'thread' });
    await replyMessage('app', 'om_nested', 'inherited topic', 'text', false);
    expect(mocks.observePublished).toHaveBeenLastCalledWith('app', expect.any(Object), undefined,
      { conversationScope: 'thread', rootId: 'om_root', threadId: 'omt_topic' });
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it('inherits the current native topic of a starter originally observed in main chat', async () => {
    mocks.sharing = true;
    mocks.reply.mockResolvedValue({ code: 0, data: { message_id: 'om_reply', chat_id: 'oc_chat' } });
    mocks.getObservedMessage.mockReturnValue({ messageId: 'om_seed', threadId: 'omt_later', conversationScope: 'main' });
    await replyMessage('app', 'om_seed', 'inherited topic', 'text', false);
    expect(mocks.observePublished).toHaveBeenLastCalledWith('app', expect.any(Object), undefined,
      { conversationScope: 'thread', rootId: 'om_seed', threadId: 'omt_later' });
  });

  it('leaves an unknown sparse root-only reply unclassified', async () => {
    mocks.sharing = true;
    mocks.reply.mockResolvedValue({ code: 0, data: { message_id: 'om_reply', chat_id: 'oc_chat', root_id: 'om_reply_tree' } });
    await replyMessage('app', 'om_unknown', 'unknown destination', 'text', false);
    expect(mocks.observePublished).toHaveBeenLastCalledWith('app', expect.any(Object), undefined, {});
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it('does not invent a canonical root for a forced-thread reply to an unknown nested target', async () => {
    mocks.sharing = true;
    mocks.reply.mockResolvedValue({ code: 0, data: { message_id: 'om_reply', chat_id: 'oc_chat' } });
    await replyMessage('app', 'om_unknown_nested', 'topic reply', 'text', true);
    expect(mocks.observePublished).toHaveBeenLastCalledWith('app', expect.any(Object), undefined,
      { conversationScope: 'thread' });
  });

  it('keeps the observed canonical root for a forced-thread reply to a nested target', async () => {
    mocks.sharing = true;
    mocks.reply.mockResolvedValue({ code: 0, data: { message_id: 'om_reply', chat_id: 'oc_chat' } });
    mocks.getObservedMessage.mockReturnValue({ messageId: 'om_nested', rootId: 'om_root', conversationScope: 'thread' });
    await replyMessage('app', 'om_nested', 'topic reply', 'text', true);
    expect(mocks.observePublished).toHaveBeenLastCalledWith('app', expect.any(Object), undefined,
      { conversationScope: 'thread', rootId: 'om_root' });
  });

  it('uses a known main quote as the new topic seed instead of its quoted reply-tree root', async () => {
    mocks.sharing = true;
    mocks.reply.mockResolvedValue({ code: 0, data: { message_id: 'om_reply', chat_id: 'oc_chat' } });
    mocks.getObservedMessage.mockReturnValue({ messageId: 'om_quote', rootId: 'om_quoted', conversationScope: 'main' });
    await replyMessage('app', 'om_quote', 'new topic reply', 'text', true);
    expect(mocks.observePublished).toHaveBeenLastCalledWith('app', expect.any(Object), undefined,
      { conversationScope: 'thread', rootId: 'om_quote' });
  });

  it('uses authoritative native receipt metadata before the observed target destination', async () => {
    mocks.sharing = true;
    mocks.reply.mockResolvedValue({ code: 0, data: { message_id: 'om_reply', chat_id: 'oc_chat', root_id: 'om_actual', thread_id: 'omt_actual' } });
    mocks.getObservedMessage.mockReturnValue({ messageId: 'om_target', rootId: 'om_prior', threadId: 'omt_prior', conversationScope: 'thread' });
    await replyMessage('app', 'om_target', 'native answer', 'text', false);
    expect(mocks.observePublished).toHaveBeenLastCalledWith('app', expect.any(Object), undefined,
      { conversationScope: 'thread', rootId: 'om_actual', threadId: 'omt_actual' });
  });

  it('does not turn a recording failure into a failed send or a duplicate publication', async () => {
    mocks.sharing = true;
    mocks.observePublished.mockImplementation(() => { throw new Error('disk busy'); });
    await expect(sendMessage('app', 'oc_chat', 'answer')).resolves.toBe('om_send');
    expect(mocks.create).toHaveBeenCalledOnce();
  });

  it.each(['send', 'reply'] as const)('records an explicit native author only after a successful plain text %s', async kind => {
    mocks.sharing = true;
    mocks.getObservedMessage.mockReturnValue({ messageId: 'om_parent', conversationScope: 'main' });
    const groupContextAuthorOrigin = { appId: 'app', chatId: 'oc_chat', sessionId: 'sid', turnId: 'om_turn', epoch: 'native' };
    let acknowledge!: (value: unknown) => void;
    (kind === 'send' ? mocks.create : mocks.reply).mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve; }));
    const publishing = kind === 'send'
      ? sendMessage('app', 'oc_chat', 'Native text', 'text', undefined, undefined, { groupContextAuthorOrigin })
      : replyMessage('app', 'om_parent', 'Native text', 'text', false, undefined, undefined, { groupContextAuthorOrigin });
    await vi.waitFor(() => expect(acknowledge).toBeTypeOf('function'));
    expect(mocks.observePublished).not.toHaveBeenCalled();
    acknowledge({ code: 0, data: { message_id: 'om_native' } });
    await publishing;
    expect(mocks.observePublished).toHaveBeenCalledWith('app', expect.objectContaining({
      message_id: 'om_native', chat_id: 'oc_chat', body: { content: '{"text":"Native text"}' },
    }), groupContextAuthorOrigin, kind === 'send' ? { conversationScope: 'main' } : {});
    expect(mocks.emitHookEvent.mock.calls.at(-1)?.[1]).not.toHaveProperty('groupContextAuthorOrigin');
    mocks.observePublished.mockClear();
    (kind === 'send' ? mocks.create : mocks.reply).mockRejectedValueOnce(new Error('provider failed'));
    const failed = kind === 'send'
      ? sendMessage('app', 'oc_chat', 'Not published', 'text', undefined, undefined, { groupContextAuthorOrigin })
      : replyMessage('app', 'om_parent', 'Not published', 'text', false, undefined, { chatId: 'oc_chat' }, { groupContextAuthorOrigin });
    await expect(failed).rejects.toThrow('provider failed');
    expect(mocks.observePublished).not.toHaveBeenCalled();
  });

  it('does not repeat send/reply hooks while reconciling an accepted provider UUID', async () => {
    await sendMessage(
      'app',
      'oc_chat',
      'answer',
      'text',
      'stable-send',
      { sessionId: 'sid' },
      { suppressHook: true },
    );
    await replyMessage(
      'app',
      'om_parent',
      'answer',
      'text',
      true,
      'stable-reply',
      { sessionId: 'sid' },
      { suppressHook: true },
    );

    expect(mocks.create).toHaveBeenCalledOnce();
    expect(mocks.reply).toHaveBeenCalledOnce();
    expect(mocks.emitHookEvent).not.toHaveBeenCalled();
  });

  it('fences the post-provider hook and forwards its frozen managed origin', async () => {
    const beforeHook = vi.fn(async () => {});
    const hookOrigin = {
      ipcPort: 4310,
      sessionId: 'sid',
      capability: 'ab'.repeat(32),
      turnId: 'turn-1',
      dispatchAttempt: 2,
    };
    await sendMessage(
      'app', 'oc_chat', 'answer', 'text', undefined, { sessionId: 'sid' },
      { beforeHook, hookOrigin },
    );

    expect(beforeHook).toHaveBeenCalledOnce();
    expect(mocks.create.mock.invocationCallOrder[0])
      .toBeLessThan(beforeHook.mock.invocationCallOrder[0]!);
    expect(beforeHook.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.emitHookEvent.mock.invocationCallOrder[0]!);
    expect(mocks.emitHookEvent).toHaveBeenCalledWith(
      'outbound.send',
      expect.objectContaining({ messageId: 'om_send', content: 'answer' }),
      { managedOrigin: hookOrigin },
    );
  });

  it('drops only the hook when authority is revoked after provider acceptance', async () => {
    const beforeHook = vi.fn(async () => { throw new Error('origin rotated'); });
    await expect(sendMessage(
      'app', 'oc_chat', 'answer', 'text', undefined, { sessionId: 'sid' },
      { beforeHook },
    )).resolves.toBe('om_send');
    expect(beforeHook).toHaveBeenCalledOnce();
    expect(mocks.emitHookEvent).not.toHaveBeenCalled();
  });

  it('sends each Buzz mode through the matching PATCH endpoint', async () => {
    for (const mode of ['app', 'sms', 'phone'] as const) {
      await urgentMessage('app', 'om_send', ['ou_user', 'ou_user'], mode);
      expect(mocks.request).toHaveBeenLastCalledWith({
        method: 'PATCH',
        url: `/open-apis/im/v1/messages/om_send/urgent_${mode}`,
        params: { user_id_type: 'open_id' },
        data: { user_id_list: ['ou_user'] },
      });
    }
  });
});

describe('Lark send gate retry keeps one dedupe uuid', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.create.mockReset();
    mocks.reply.mockReset();
    mocks.forward.mockReset();
    mocks.request.mockReset();
    mocks.emitHookEvent.mockReset();
  });
  afterEach(() => { vi.useRealTimers(); });

  const transient502 = () => Object.assign(new Error('Request failed with status code 502'), {
    isAxiosError: true, response: { status: 502, data: {} },
  });

  it.each(['create', 'reply'] as const)('%s single-attempt delivery never retries a provider rejection or unknown result', async method => {
    for (const status of [429, 502]) {
      const error = Object.assign(new Error('provider_failure'), { isAxiosError: true, response: { status, data: {} } });
      mocks[method].mockReset().mockRejectedValue(error);
      const beforeWrite = vi.fn();
      const action = method === 'create'
        ? sendMessage(`single-${method}-${status}`, 'oc_chat', 'body', 'text', undefined, undefined, { singleAttempt: true, beforeWrite })
        : replyMessage(`single-${method}-${status}`, 'om_root', 'body', 'text', true, undefined, undefined, { singleAttempt: true, beforeWrite });
      const rejected = expect(action).rejects.toBe(error);
      await vi.advanceTimersByTimeAsync(10_000);
      await rejected;
      expect(mocks[method]).toHaveBeenCalledTimes(1);
      expect(beforeWrite).toHaveBeenCalledTimes(1);
    }
  });

  it.each(['create', 'reply'] as const)('%s retried after a lost response reuses the same uuid', async method => {
    mocks[method]
      .mockRejectedValueOnce(transient502())
      .mockResolvedValueOnce({ code: 0, data: { message_id: 'om_ok' } });
    const action = method === 'create'
      ? sendMessage('app-retry-uuid', 'oc_chat', 'body')
      : replyMessage('app-retry-uuid', 'om_root', 'body');
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(action).resolves.toBe('om_ok');

    expect(mocks[method]).toHaveBeenCalledTimes(2);
    const uuids = mocks[method].mock.calls.map(c => c[0].data.uuid);
    expect(uuids[0]).toEqual(expect.any(String));
    expect(uuids[0]).not.toBe('');
    expect(uuids[1]).toBe(uuids[0]);
    expect(uuids[0]).toMatch(/^[A-Za-z0-9_-]{1,50}$/);
  });

  // A per-operation constant would also satisfy the retry tests above, so each
  // primitive that mints a token needs its own cross-call independence check.
  it.each(['send', 'reply', 'forward', 'dm'] as const)('separate %s calls without a caller uuid do not share one', async operation => {
    mocks.create.mockResolvedValue({ code: 0, data: { message_id: 'om_x' } });
    mocks.reply.mockResolvedValue({ code: 0, data: { message_id: 'om_x' } });
    mocks.forward.mockResolvedValue({ code: 0, data: { message_id: 'om_x' } });
    const call = operation === 'send' ? () => sendMessage('app-retry-uuid', 'oc_chat', 'a')
      : operation === 'reply' ? () => replyMessage('app-retry-uuid', 'om_root', 'a')
        : operation === 'forward' ? () => forwardMessage('app-retry-uuid', 'om_src', 'oc_dest')
          : () => sendUserMessage('app-retry-uuid', 'ou_user', 'a');
    await call();
    await call();
    const uuids = operation === 'forward'
      ? mocks.forward.mock.calls.map(c => c[0].params.uuid)
      : operation === 'reply'
        ? mocks.reply.mock.calls.map(c => c[0].data.uuid)
        : mocks.create.mock.calls.map(c => c[0].data.uuid);
    expect(uuids[0]).toEqual(expect.any(String));
    expect(uuids[1]).not.toBe(uuids[0]);
  });

  it.each(['send', 'reply'] as const)('%s does not leak the generated uuid into the outbound hook', async operation => {
    mocks.create.mockResolvedValue({ code: 0, data: { message_id: 'om_x' } });
    mocks.reply.mockResolvedValue({ code: 0, data: { message_id: 'om_x' } });
    if (operation === 'send') {
      await sendMessage('app-retry-uuid', 'oc_chat', 'a', 'text', undefined, { sessionId: 's' });
    } else {
      await replyMessage('app-retry-uuid', 'om_root', 'a', 'text', false, undefined, { sessionId: 's' });
    }
    // The wire must still carry a token; only the hook payload stays clean.
    const wire = operation === 'send'
      ? mocks.create.mock.calls[0][0].data.uuid
      : mocks.reply.mock.calls[0][0].data.uuid;
    expect(wire).toEqual(expect.any(String));
    expect(mocks.emitHookEvent).toHaveBeenCalledOnce();
    expect(mocks.emitHookEvent.mock.calls[0][1].uuid).toBeUndefined();
  });

  it('a caller-supplied uuid is sent unchanged on every gate retry', async () => {
    mocks.create
      .mockRejectedValueOnce(transient502())
      .mockResolvedValueOnce({ code: 0, data: { message_id: 'om_ok' } });
    const action = sendMessage('app-retry-uuid', 'oc_chat', 'body', 'text', 'caller-uuid');
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(action).resolves.toBe('om_ok');
    expect(mocks.create.mock.calls.map(c => c[0].data.uuid)).toEqual(['caller-uuid', 'caller-uuid']);
  });

  it('replyMessage sends a caller-supplied uuid unchanged across HTTP 500 code=2200 gate retries', async () => {
    const http500Code2200 = () => Object.assign(new Error('Request failed with status code 500'), {
      isAxiosError: true,
      response: { status: 500, data: { code: 2200, msg: 'internal error' } },
    });
    mocks.reply
      .mockRejectedValueOnce(http500Code2200())
      .mockRejectedValueOnce(http500Code2200())
      .mockResolvedValueOnce({ code: 0, data: { message_id: 'om_reply_ok' } });
    const action = replyMessage('app-retry-uuid', 'om_root', '{"card":1}', 'interactive', true, 'sc_t_0123456789abcdef0123456789abcdef');
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(action).resolves.toBe('om_reply_ok');
    expect(mocks.reply.mock.calls.map(c => c[0].data.uuid)).toEqual([
      'sc_t_0123456789abcdef0123456789abcdef',
      'sc_t_0123456789abcdef0123456789abcdef',
      'sc_t_0123456789abcdef0123456789abcdef',
    ]);
    expect(mocks.reply.mock.calls.every(c => c[0].data.reply_in_thread === true)).toBe(true);
  });

  it('normalizes whitespace-only and >50-char/non-URL-safe caller uuids to wire-safe <=50-char tokens', async () => {
    mocks.create.mockResolvedValue({ code: 0, data: { message_id: 'om_ok' } });
    mocks.reply.mockResolvedValue({ code: 0, data: { message_id: 'om_reply_ok' } });

    await sendMessage('app-retry-uuid', 'oc_chat', 'body', 'text', '   ');
    await sendMessage('app-retry-uuid', 'oc_chat', 'body', 'text', '   ');
    const blank1 = mocks.create.mock.calls[0][0].data.uuid;
    const blank2 = mocks.create.mock.calls[1][0].data.uuid;
    expect(blank1).toMatch(/^[A-Za-z0-9_-]{1,50}$/);
    expect(blank2).toMatch(/^[A-Za-z0-9_-]{1,50}$/);
    expect(blank1).not.toBe(blank2);

    const oversized = `vc_678901234567_overflow_${'a.b'.repeat(20)}`;
    await replyMessage('app-retry-uuid', 'om_root', 'body', 'text', true, oversized);
    await replyMessage('app-retry-uuid', 'om_root', 'body', 'text', true, oversized);
    const norm1 = mocks.reply.mock.calls[0][0].data.uuid;
    const norm2 = mocks.reply.mock.calls[1][0].data.uuid;
    expect(norm1).toMatch(/^u_[0-9a-f]{32}$/);
    expect(norm1.length).toBeLessThanOrEqual(50);
    expect(norm2).toBe(norm1);
  });

  it('thread reply keeps reply_in_thread and the uuid across a retry', async () => {
    mocks.reply
      .mockRejectedValueOnce(transient502())
      .mockResolvedValueOnce({ code: 0, data: { message_id: 'om_ok' } });
    const action = replyMessage('app-retry-uuid', 'om_root', 'body', 'text', true);
    await vi.advanceTimersByTimeAsync(10_000);
    await action;
    const [first, second] = mocks.reply.mock.calls.map(c => c[0].data);
    expect(first.reply_in_thread).toBe(true);
    expect(second.reply_in_thread).toBe(true);
    // Assert the shape first: comparing only `second.uuid === first.uuid` would
    // pass with both undefined, so it cannot prove the wire token exists.
    expect(first.uuid).toEqual(expect.any(String));
    expect(first.uuid).toMatch(/^[A-Za-z0-9_-]{1,50}$/);
    expect(second.uuid).toBe(first.uuid);
  });

  it('forward retried after a lost response reuses the same uuid in params', async () => {
    mocks.forward
      .mockRejectedValueOnce(transient502())
      .mockResolvedValueOnce({ code: 0, data: { message_id: 'om_fwd' } });
    const action = forwardMessage('app-retry-uuid', 'om_src', 'oc_dest');
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(action).resolves.toBe('om_fwd');

    expect(mocks.forward).toHaveBeenCalledTimes(2);
    const params = mocks.forward.mock.calls.map(c => c[0].params);
    expect(params[0].receive_id_type).toBe('chat_id');
    expect(params[0].uuid).toEqual(expect.any(String));
    expect(params[0].uuid).toMatch(/^[A-Za-z0-9_-]{1,50}$/);
    expect(params[1].uuid).toBe(params[0].uuid);
  });

  it('sendUserMessage retry reuses one uuid', async () => {
    mocks.create
      .mockRejectedValueOnce(transient502())
      .mockResolvedValueOnce({ code: 0, data: { message_id: 'om_dm' } });
    const action = sendUserMessage('app-retry-uuid', 'ou_user', 'hi');
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(action).resolves.toBe('om_dm');
    const uuids = mocks.create.mock.calls.map(c => c[0].data.uuid);
    expect(uuids[0]).toEqual(expect.any(String));
    expect(uuids[1]).toBe(uuids[0]);
  });

  // requestOptions takes a DIFFERENT wire branch (generic c.request instead of
  // the SDK create). Deadline DMs (codex notifier, card delivery) all go through
  // it, so it needs its own retry-reuse anchor.
  it('sendUserMessage retry on the deadline request branch reuses one uuid', async () => {
    mocks.request
      .mockRejectedValueOnce(transient502())
      .mockResolvedValueOnce({ code: 0, data: { message_id: 'om_dm_deadline' } });
    const action = sendUserMessage('app-retry-uuid', 'ou_user', 'hi', 'text', undefined, { timeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(action).resolves.toBe('om_dm_deadline');
    expect(mocks.request).toHaveBeenCalledTimes(2);
    const uuids = mocks.request.mock.calls.map(c => c[0].data.uuid);
    expect(uuids[0]).toEqual(expect.any(String));
    expect(uuids[1]).toBe(uuids[0]);
  });
});
