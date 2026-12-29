import { describe, expect, it, vi } from 'vitest';
import {
  extractReactedMessagePreview,
  formatReactionCreatedPrompt,
  buildReactionRoutingContext,
  buildReactionSyntheticMessage,
  handleReactionCreated,
  isMessageAuthoredByThisBot,
  matchesReactionEventEmoji,
  normalizeReactionEventTriggerConfig,
  parseReactionCreatedEvent,
  reactionEventDedupeKey,
  reactionEventTurnId,
  selectExactReactionTargetMessage,
  selectReactionSessionTarget,
  type ReactionActiveSessionCandidate,
  type ReactionCreatedEvent,
  type ReactionEventRuntime,
} from '../src/im/lark/reaction-event.js';

describe('normalizeReactionEventTriggerConfig & matchesReactionEventEmoji', () => {
  it('stays off for missing, false, disabled, or invalid inputs', () => {
    expect(normalizeReactionEventTriggerConfig(undefined)).toBeUndefined();
    expect(normalizeReactionEventTriggerConfig(null)).toBeUndefined();
    expect(normalizeReactionEventTriggerConfig(false)).toBeUndefined();
    expect(normalizeReactionEventTriggerConfig('OK')).toBeUndefined();
    expect(normalizeReactionEventTriggerConfig(['OK'])).toBeUndefined();
    expect(normalizeReactionEventTriggerConfig({ enabled: false, emojis: ['OK'] })).toBeUndefined();
  });

  it('normalizes true shorthand and object configs with trimmed, deduped emojis', () => {
    expect(normalizeReactionEventTriggerConfig(true)).toEqual({ enabled: true });
    expect(normalizeReactionEventTriggerConfig({ enabled: true })).toEqual({ enabled: true });
    expect(normalizeReactionEventTriggerConfig({ enabled: true, emojis: [] })).toEqual({ enabled: true });
    expect(normalizeReactionEventTriggerConfig({ enabled: true, emojis: 'OK' })).toBeUndefined();
    expect(normalizeReactionEventTriggerConfig({ enabled: true, emojis: ['', '  '] })).toBeUndefined();
    expect(normalizeReactionEventTriggerConfig({ enabled: true, emojis: [' OK ', 'THUMBSUP', 'OK', 42] })).toEqual({
      enabled: true,
      emojis: ['OK', 'THUMBSUP'],
    });
  });

  it('matches emoji_type case-sensitively against allowlist or accepts all when omitted', () => {
    expect(matchesReactionEventEmoji(undefined, 'OK')).toBe(false);
    expect(matchesReactionEventEmoji({ enabled: false }, 'OK')).toBe(false);
    expect(matchesReactionEventEmoji({ enabled: true }, 'OK')).toBe(true);
    expect(matchesReactionEventEmoji({ enabled: true }, '')).toBe(false);
    expect(matchesReactionEventEmoji({ enabled: true, emojis: ['OK'] }, 'OK')).toBe(true);
    expect(matchesReactionEventEmoji({ enabled: true, emojis: ['OK'] }, 'ok')).toBe(false);
    expect(matchesReactionEventEmoji({ enabled: true, emojis: ['OK'] }, 'THUMBSUP')).toBe(false);
  });
});

describe('parseReactionCreatedEvent & dedupe helpers', () => {
  it('parses flat SDK im.message.reaction.created_v1 payload', () => {
    const parsed = parseReactionCreatedEvent({
      event_id: 'evt_react_1',
      message_id: 'om_target_1',
      reaction_type: { emoji_type: 'OK' },
      operator_type: 'user',
      user_id: { open_id: 'ou_human', union_id: 'on_human' },
      action_time: '1700000000000',
    });
    expect(parsed).toEqual({
      messageId: 'om_target_1',
      emojiType: 'OK',
      operatorType: 'user',
      operatorOpenId: 'ou_human',
      operatorUnionId: 'on_human',
      actionTime: '1700000000000',
      eventId: 'evt_react_1',
    });
    expect(reactionEventDedupeKey(parsed!)).toBe('id:evt_react_1');
    expect(reactionEventTurnId(parsed!)).toMatch(/^reaction_[a-f0-9]{24}$/);
    expect(reactionEventTurnId(parsed!)).toBe(reactionEventTurnId(parsed!));
  });

  it('parses nested V2 envelope and reads event_id from header', () => {
    const parsed = parseReactionCreatedEvent({
      header: { event_id: 'evt_v2_1', event_type: 'im.message.reaction.created_v1' },
      event: {
        message_id: 'om_target_2',
        reaction_type: { emoji_type: 'THUMBSUP' },
        operator_type: 'user',
        user_id: { open_id: 'ou_human' },
        action_time: 1700000000456,
      },
    });
    expect(parsed).toEqual({
      messageId: 'om_target_2',
      emojiType: 'THUMBSUP',
      operatorType: 'user',
      operatorOpenId: 'ou_human',
      actionTime: '1700000000456',
      eventId: 'evt_v2_1',
    });
  });

  it('falls back to action_time dedupe key when event_id is absent', () => {
    const parsed = parseReactionCreatedEvent({
      message_id: 'om_target_3',
      reaction_type: { emoji_type: 'OK' },
      operator_type: 'user',
      user_id: { open_id: 'ou_human' },
      action_time: '1700000000999',
    });
    expect(parsed?.eventId).toBeUndefined();
    expect(reactionEventDedupeKey(parsed!)).toBe('ts:1700000000999:om_target_3:OK:ou_human');
  });

  it('rejects app/bot reactions and malformed payloads', () => {
    expect(parseReactionCreatedEvent(null)).toBeUndefined();
    expect(parseReactionCreatedEvent({})).toBeUndefined();
    expect(parseReactionCreatedEvent({
      message_id: 'om_1',
      reaction_type: { emoji_type: 'OK' },
      operator_type: 'app',
      app_id: 'cli_self',
      user_id: { open_id: 'ou_human' },
    })).toBeUndefined();
    expect(parseReactionCreatedEvent({
      message_id: 'om_1',
      reaction_type: { emoji_type: 'OK' },
      operator_type: 'user',
      user_id: { user_id: 'u_only' },
    })).toBeUndefined();
    expect(parseReactionCreatedEvent({
      message_id: 'om_1',
      reaction_type: { emoji_type: 'OK' },
      user_id: { open_id: 'ou_human' },
    })).toBeUndefined();
    expect(parseReactionCreatedEvent({
      message_id: 'om_1',
      operator_type: 'user',
      user_id: { open_id: 'ou_human' },
    })).toBeUndefined();
  });
});

describe('target message readback, authorship, and preview extraction', () => {
  it('selects only the exact message_id and verifies bot authorship', () => {
    const readback = {
      items: [
        { message_id: 'om_other', chat_id: 'oc_1', sender: { sender_type: 'app', id_type: 'app_id', id: 'cli_self' } },
        {
          message_id: 'om_bot_msg',
          chat_id: 'oc_1',
          root_id: 'om_root_1',
          parent_id: 'om_parent_1',
          thread_id: 'omt_1',
          msg_type: 'text',
          deleted: false,
          sender: { sender_type: 'app', id_type: 'app_id', id: 'cli_self' },
          body: { content: JSON.stringify({ text: '任务已完成，可否退群？' }) },
        },
      ],
    };

    const detail = selectExactReactionTargetMessage(readback, 'om_bot_msg');
    expect(detail).toBeDefined();
    expect(isMessageAuthoredByThisBot(detail!, 'cli_self', 'ou_self')).toBe(true);
    expect(isMessageAuthoredByThisBot(detail!, 'cli_other', 'ou_other')).toBe(false);
    expect(extractReactedMessagePreview(detail!)).toBe('任务已完成，可否退群？');

    expect(selectExactReactionTargetMessage(readback, 'om_missing')).toBeUndefined();
  });

  it('rejects human-authored messages and accepts bot open_id authorship', () => {
    const humanDetail = selectExactReactionTargetMessage({
      items: [{
        message_id: 'om_human',
        chat_id: 'oc_1',
        sender: { sender_type: 'user', id_type: 'open_id', id: 'ou_human' },
      }],
    }, 'om_human')!;
    expect(isMessageAuthoredByThisBot(humanDetail, 'cli_self', 'ou_self')).toBe(false);

    const botByOpenId = selectExactReactionTargetMessage({
      items: [{
        message_id: 'om_bot_open',
        chat_id: 'oc_1',
        sender: { sender_type: 'bot', id_type: 'open_id', id: 'ou_self' },
      }],
    }, 'om_bot_open')!;
    expect(isMessageAuthoredByThisBot(botByOpenId, 'cli_self', 'ou_self')).toBe(true);
    expect(isMessageAuthoredByThisBot(botByOpenId, 'cli_self', 'ou_other')).toBe(false);
  });

  it('extracts concise sanitized preview from post and interactive cards and truncates long text', () => {
    const postDetail = selectExactReactionTargetMessage({
      items: [{
        message_id: 'om_post',
        chat_id: 'oc_1',
        msg_type: 'post',
        body: { content: JSON.stringify({ title: '排查结论', content: [[{ tag: 'text', text: '问题已修复\n请确认' }]] }) },
      }],
    }, 'om_post')!;
    expect(extractReactedMessagePreview(postDetail)).toBe('排查结论 问题已修复 请确认');

    const cardDetail = selectExactReactionTargetMessage({
      items: [{
        message_id: 'om_card',
        chat_id: 'oc_1',
        msg_type: 'interactive',
        body: { content: JSON.stringify({ header: { title: { content: '结果' } }, body: { elements: [{ content: '已完成，可否退群？' }] } }) },
      }],
    }, 'om_card')!;
    expect(extractReactedMessagePreview(cardDetail)).toBe('结果 — 已完成，可否退群？');

    const longText = 'A'.repeat(300);
    const longDetail = selectExactReactionTargetMessage({
      items: [{ message_id: 'om_long', chat_id: 'oc_1', msg_type: 'text', body: { content: JSON.stringify({ text: longText }) } }],
    }, 'om_long')!;
    const preview = extractReactedMessagePreview(longDetail, 20)!;
    expect(preview.length).toBe(20);
    expect(preview.endsWith('…')).toBe(true);
  });
});

describe('selectReactionSessionTarget', () => {
  const baseSession = (overrides: Partial<ReactionActiveSessionCandidate>): ReactionActiveSessionCandidate => ({
    sessionId: 'sess_1',
    larkAppId: 'cli_self',
    chatId: 'oc_group_1',
    chatType: 'group',
    scope: 'thread',
    anchor: 'om_root_1',
    rootMessageId: 'om_root_1',
    status: 'active',
    ...overrides,
  });

  it('matches active thread-scope session by rootId, messageId, or parentId', () => {
    const sessions = [baseSession({})];
    expect(selectReactionSessionTarget({
      larkAppId: 'cli_self',
      chatId: 'oc_group_1',
      chatType: 'group',
      messageId: 'om_reply_1',
      rootId: 'om_root_1',
      activeSessions: sessions,
    })).toEqual({
      sessionId: 'sess_1',
      chatId: 'oc_group_1',
      chatType: 'group',
      scope: 'thread',
      anchor: 'om_root_1',
    });

    // Reacting directly to a bot-authored root message
    expect(selectReactionSessionTarget({
      larkAppId: 'cli_self',
      chatId: 'oc_group_1',
      chatType: 'group',
      messageId: 'om_root_1',
      activeSessions: sessions,
    })?.sessionId).toBe('sess_1');
  });

  it('matches by larkThreadId when rootId is omitted and fails closed on ambiguous ownership', () => {
    const s1 = baseSession({ sessionId: 'sess_t1', larkThreadId: 'omt_1' });
    expect(selectReactionSessionTarget({
      larkAppId: 'cli_self',
      chatId: 'oc_group_1',
      chatType: 'group',
      messageId: 'om_reply_rootless',
      threadId: 'omt_1',
      activeSessions: [s1],
    })?.sessionId).toBe('sess_t1');

    const s2 = baseSession({ sessionId: 'sess_t2', anchor: 'om_root_2', rootMessageId: 'om_root_2', larkThreadId: 'omt_1' });
    expect(selectReactionSessionTarget({
      larkAppId: 'cli_self',
      chatId: 'oc_group_1',
      chatType: 'group',
      messageId: 'om_reply_rootless',
      threadId: 'omt_1',
      activeSessions: [s1, s2],
    })).toBeUndefined();
  });

  it('falls back to chat-scope session in the same chat and ignores closed/special/other-chat sessions', () => {
    const chatSession = baseSession({
      sessionId: 'sess_chat',
      scope: 'chat',
      anchor: 'oc_group_1',
      rootMessageId: 'om_first',
    });
    expect(selectReactionSessionTarget({
      larkAppId: 'cli_self',
      chatId: 'oc_group_1',
      chatType: 'group',
      messageId: 'om_any_bot_msg',
      activeSessions: [chatSession],
    })).toEqual({
      sessionId: 'sess_chat',
      chatId: 'oc_group_1',
      chatType: 'group',
      scope: 'chat',
      anchor: 'oc_group_1',
    });

    const ineligible: ReactionActiveSessionCandidate[] = [
      baseSession({ sessionId: 'closed', status: 'closed' }),
      baseSession({ sessionId: 'other_chat', chatId: 'oc_other' }),
      baseSession({ sessionId: 'other_app', larkAppId: 'cli_other' }),
      baseSession({ sessionId: 'substitute', personalSubstituteSessionLane: true }),
      baseSession({ sessionId: 'principal', principalLane: { laneId: 'principal-a' } }),
      baseSession({ sessionId: 'readonly', readOnlySessionLane: true }),
      baseSession({ sessionId: 'vc', vcMeetingReceiver: { meetingId: 'm1' } }),
    ];
    expect(selectReactionSessionTarget({
      larkAppId: 'cli_self',
      chatId: 'oc_group_1',
      chatType: 'group',
      messageId: 'om_reply_1',
      rootId: 'om_root_1',
      activeSessions: ineligible,
    })).toBeUndefined();
  });

  it('uses chat reply alias when a chat-scope session replied into a thread', () => {
    const chatSession = baseSession({
      sessionId: 'sess_chat',
      scope: 'chat',
      anchor: 'oc_group_1',
    });
    const target = selectReactionSessionTarget({
      larkAppId: 'cli_self',
      chatId: 'oc_group_1',
      chatType: 'group',
      messageId: 'om_reply_in_thread',
      rootId: 'om_alias_root',
      threadId: 'omt_alias',
      activeSessions: [chatSession],
      resolveChatReplyAlias: rootId => rootId === 'om_alias_root'
        ? { chatId: 'oc_group_1', sessionId: 'sess_chat', anchor: 'oc_group_1' }
        : null,
    });
    expect(target).toMatchObject({
      sessionId: 'sess_chat',
      scope: 'chat',
      replyRootId: 'om_alias_root',
      threadId: 'omt_alias',
    });
  });

  it('does not fold an unrelated native topic into a chat-scope session', () => {
    const chatSession = baseSession({
      sessionId: 'sess_chat',
      scope: 'chat',
      anchor: 'oc_group_1',
    });
    expect(selectReactionSessionTarget({
      larkAppId: 'cli_self',
      chatId: 'oc_group_1',
      chatType: 'group',
      messageId: 'om_topic_reply',
      rootId: 'om_other_root',
      threadId: 'omt_other',
      activeSessions: [chatSession],
      resolveChatReplyAlias: () => null,
    })).toBeUndefined();
  });

  it('fails closed when one session has distinct principal runtime anchors', () => {
    const sessions = [
      baseSession({ sessionId: 'sess_lane', runtimeRoutingAnchor: 'principal-a' }),
      baseSession({ sessionId: 'sess_lane', runtimeRoutingAnchor: 'principal-b' }),
    ];
    expect(selectReactionSessionTarget({
      larkAppId: 'cli_self',
      chatId: 'oc_group_1',
      chatType: 'group',
      messageId: 'om_reply_1',
      rootId: 'om_root_1',
      activeSessions: sessions,
    })).toBeUndefined();
  });
});

describe('reaction synthetic turn payload', () => {
  const target = {
    sessionId: 'sess_1',
    chatId: 'oc_1',
    chatType: 'group' as const,
    scope: 'chat' as const,
    anchor: 'oc_1',
    replyRootId: 'om_thread_root',
    threadId: 'omt_1',
  };
  const input = {
    larkAppId: 'cli_self',
    event: {
      messageId: 'om_target',
      emojiType: 'OK',
      operatorType: 'user' as const,
      operatorOpenId: 'ou_human',
      actionTime: '123',
    },
    target,
    turnId: 'reaction_abc',
    prompt: 'prompt',
    operatorOpenId: 'ou_human',
    operatorUnionId: 'on_human',
  };

  it('keeps a chat-scope alias turn in the reacted thread and carries routing context', () => {
    expect(buildReactionSyntheticMessage(input).message).toMatchObject({
      message_id: 'reaction_abc',
      root_id: 'om_thread_root',
      thread_id: 'omt_1',
      chat_id: 'oc_1',
    });
    expect(buildReactionRoutingContext(input)).toMatchObject({
      larkAppId: 'cli_self',
      scope: 'chat',
      replyRootId: 'om_thread_root',
      reactionEventTrigger: { targetMessageId: 'om_target', emojiType: 'OK' },
      ingressAdmission: { admitted: false },
    });
  });
});

describe('handleReactionCreated', () => {
  const baseEvent: ReactionCreatedEvent = {
    messageId: 'om_bot_ask_leave',
    emojiType: 'OK',
    operatorType: 'user',
    operatorOpenId: 'ou_owner',
    eventId: 'evt_ok_1',
    actionTime: '1700000000000',
  };

  function makeRuntime(overrides: Partial<ReactionEventRuntime> = {}): ReactionEventRuntime {
    return {
      larkAppId: 'cli_self',
      selfBotOpenId: 'ou_self_bot',
      config: { enabled: true, emojis: ['OK'] },
      isKnownPeerBot: () => false,
      getMessageDetail: vi.fn(async () => ({
        items: [{
          message_id: 'om_bot_ask_leave',
          chat_id: 'oc_ext_group',
          root_id: 'om_topic_root',
          msg_type: 'text',
          deleted: false,
          sender: { sender_type: 'app', id_type: 'app_id', id: 'cli_self' },
          body: { content: JSON.stringify({ text: '任务已完成，可否退群？' }) },
        }],
      })),
      resolveChatType: vi.fn(async () => 'group' as const),
      resolveUnionId: vi.fn(async () => 'on_owner'),
      isTalkAllowed: vi.fn(() => true),
      resolveSession: vi.fn(() => ({
        sessionId: 'sess_ext',
        chatId: 'oc_ext_group',
        chatType: 'group' as const,
        scope: 'thread' as const,
        anchor: 'om_topic_root',
      })),
      dispatch: vi.fn(async () => {}),
      ...overrides,
    };
  }

  it('dispatches a synthetic turn for an authorized human reaction on a bot-authored message', async () => {
    const runtime = makeRuntime();
    const result = await handleReactionCreated(baseEvent, runtime);
    expect(result.handled).toBe(true);
    expect(runtime.dispatch).toHaveBeenCalledTimes(1);
    const dispatched = (runtime.dispatch as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(dispatched.turnId).toMatch(/^reaction_[a-f0-9]{24}$/);
    expect(dispatched.operatorOpenId).toBe('ou_owner');
    expect(dispatched.operatorUnionId).toBe('on_owner');
    expect(dispatched.target).toEqual({
      sessionId: 'sess_ext',
      chatId: 'oc_ext_group',
      chatType: 'group',
      scope: 'thread',
      anchor: 'om_topic_root',
    });
    expect(dispatched.prompt).toBe(formatReactionCreatedPrompt({
      messageId: 'om_bot_ask_leave',
      emojiType: 'OK',
      messagePreview: '任务已完成，可否退群？',
    }));
  });

  it('ignores reactions when disabled, emoji filtered, or from self/peer bots before calling getMessageDetail', async () => {
    const disabledRuntime = makeRuntime({ config: undefined });
    expect(await handleReactionCreated(baseEvent, disabledRuntime)).toEqual({ handled: false, reason: 'disabled' });
    expect(disabledRuntime.getMessageDetail).not.toHaveBeenCalled();

    const filteredRuntime = makeRuntime({ config: { enabled: true, emojis: ['DONE'] } });
    expect(await handleReactionCreated(baseEvent, filteredRuntime)).toEqual({ handled: false, reason: 'emoji_filtered' });
    expect(filteredRuntime.getMessageDetail).not.toHaveBeenCalled();

    const selfRuntime = makeRuntime();
    expect(await handleReactionCreated({ ...baseEvent, operatorOpenId: 'ou_self_bot' }, selfRuntime))
      .toEqual({ handled: false, reason: 'self_or_peer_bot' });
    expect(selfRuntime.getMessageDetail).not.toHaveBeenCalled();

    const peerRuntime = makeRuntime({ isKnownPeerBot: id => id === 'ou_peer_bot' });
    expect(await handleReactionCreated({ ...baseEvent, operatorOpenId: 'ou_peer_bot' }, peerRuntime))
      .toEqual({ handled: false, reason: 'self_or_peer_bot' });
    expect(peerRuntime.getMessageDetail).not.toHaveBeenCalled();
  });

  it('fails closed on readback error, deleted message, non-bot message, unknown chat mode, unauthorized operator, or missing session', async () => {
    const readErrRuntime = makeRuntime({ getMessageDetail: vi.fn(async () => { throw new Error('network'); }) });
    expect(await handleReactionCreated(baseEvent, readErrRuntime)).toEqual({ handled: false, reason: 'readback_failed' });

    const deletedRuntime = makeRuntime({
      getMessageDetail: vi.fn(async () => ({
        items: [{
          message_id: 'om_bot_ask_leave',
          chat_id: 'oc_ext_group',
          deleted: true,
          sender: { sender_type: 'app', id_type: 'app_id', id: 'cli_self' },
        }],
      })),
    });
    expect(await handleReactionCreated(baseEvent, deletedRuntime)).toEqual({ handled: false, reason: 'message_deleted' });

    const recalledRuntime = makeRuntime({
      getMessageDetail: vi.fn(async () => ({
        items: [{
          message_id: 'om_bot_ask_leave',
          chat_id: 'oc_ext_group',
          is_recalled: true,
          sender: { sender_type: 'app', id_type: 'app_id', id: 'cli_self' },
        }],
      })),
    });
    expect(await handleReactionCreated(baseEvent, recalledRuntime)).toEqual({ handled: false, reason: 'message_deleted' });

    const humanMsgRuntime = makeRuntime({
      getMessageDetail: vi.fn(async () => ({
        items: [{
          message_id: 'om_bot_ask_leave',
          chat_id: 'oc_ext_group',
          sender: { sender_type: 'user', id_type: 'open_id', id: 'ou_someone' },
        }],
      })),
    });
    expect(await handleReactionCreated(baseEvent, humanMsgRuntime)).toEqual({ handled: false, reason: 'not_bot_message' });
    expect(humanMsgRuntime.isTalkAllowed).not.toHaveBeenCalled();

    const unknownChatRuntime = makeRuntime({ resolveChatType: vi.fn(async () => undefined) });
    expect(await handleReactionCreated(baseEvent, unknownChatRuntime)).toEqual({ handled: false, reason: 'chat_type_unknown' });
    expect(unknownChatRuntime.isTalkAllowed).not.toHaveBeenCalled();

    const deniedRuntime = makeRuntime({ isTalkAllowed: vi.fn(() => false) });
    expect(await handleReactionCreated(baseEvent, deniedRuntime)).toEqual({ handled: false, reason: 'unauthorized' });
    expect(deniedRuntime.dispatch).not.toHaveBeenCalled();

    const noSessionRuntime = makeRuntime({ resolveSession: vi.fn(() => undefined) });
    expect(await handleReactionCreated(baseEvent, noSessionRuntime)).toEqual({ handled: false, reason: 'no_active_session' });
    expect(noSessionRuntime.dispatch).not.toHaveBeenCalled();
  });
});
