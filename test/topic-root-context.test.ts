/**
 * Behavioral tests for inbound topic-context & bare-@mention hints
 * (`src/im/lark/topic-root-context.ts`).
 *
 * Locks:
 *   1. Zero first-turn network fetch (hint-only contract).
 *   2. Authoritative topic-reply detection via `thread_id` (eliminating false
 *      positives on main-timeline quotes while covering withdrawn-root and
 *      rootless-recovered topic replies).
 *   3. Accurate scope-aware hints (`thread`-scope vs `chat`-scope folded topics).
 *   4. First-turn / fresh-session parity (new-topic & thread-reply auto-create)
 *      and subsequent group-topic `@mention` hints with consecutive-trigger dedup.
 *   5. Bare `@mention` detection & context-aware guidance (text + rich post),
 *      strictly honoring `/context-sharing` (`normal` / `on-demand` / `strict`),
 *      solo groups, DMs, attachments, and suppression gates.
 *
 * Run:  bun run vitest run test/topic-root-context.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { t } from '../src/i18n/index.js';

// Mock the (previously used) network / side-effecting deps purely to ASSERT
// they are never called — the hint approach must do zero first-turn fetch.
vi.mock('../src/im/lark/client.js', () => ({
  getMessageDetail: vi.fn(),
  listThreadMessages: vi.fn(),
}));
vi.mock('../src/im/lark/merge-forward.js', () => ({
  expandMergeForward: vi.fn(),
}));
vi.mock('../src/core/session-manager.js', () => ({
  downloadResources: vi.fn(),
  formatAttachmentsHint: vi.fn(() => ''),
}));

import {
  TOPIC_CONTEXT_HINT_STALE_IDLE_MS,
  advanceTopicContextHintPendingTurn,
  buildInboundTopicContext,
  buildTopicThreadContext,
  isBareSelfMention,
  isExistingTopicReply,
  isMessageMentioningSelf,
  isTopicContextHintStillPending,
  recordTopicContextHintPending,
  resolveBareSelfMentionPromptBody,
  resolveEffectiveMessageMentions,
  resolveExistingTopicRootId,
  type InboundTopicContextInput,
  type TopicContextHintDedupSession,
} from '../src/im/lark/topic-root-context.js';
import { buildQuoteHint } from '../src/im/lark/quote-hint.js';
import { parseEventMessage } from '../src/im/lark/message-parser.js';
import { getMessageDetail, listThreadMessages } from '../src/im/lark/client.js';
import { expandMergeForward } from '../src/im/lark/merge-forward.js';
import { downloadResources } from '../src/core/session-manager.js';

const getMessageDetailMock = getMessageDetail as unknown as ReturnType<typeof vi.fn>;
const listThreadMessagesMock = listThreadMessages as unknown as ReturnType<typeof vi.fn>;
const expandMergeForwardMock = expandMergeForward as unknown as ReturnType<typeof vi.fn>;
const downloadResourcesMock = downloadResources as unknown as ReturnType<typeof vi.fn>;

const SELF = { botOpenId: 'ou_bot_self', larkAppId: 'cli_bot_self' };

function baseInput(overrides: Partial<InboundTopicContextInput> = {}): InboundTopicContextInput {
  return {
    scope: 'thread',
    chatType: 'group',
    messageId: 'om_cur',
    rootId: 'om_root',
    parentId: 'om_root',
    threadId: 'omt_topic_1',
    hasActiveSession: false,
    explicitlyMentionedThisBot: true,
    bareSelfMention: false,
    hasQuoteHint: false,
    lookupPolicy: 'normal',
    locale: 'zh',
    ...overrides,
  };
}

function assertZeroNetworkCalls(): void {
  expect(listThreadMessagesMock).not.toHaveBeenCalled();
  expect(getMessageDetailMock).not.toHaveBeenCalled();
  expect(expandMergeForwardMock).not.toHaveBeenCalled();
  expect(downloadResourcesMock).not.toHaveBeenCalled();
}

beforeEach(() => {
  getMessageDetailMock.mockReset();
  listThreadMessagesMock.mockReset();
  expandMergeForwardMock.mockReset();
  downloadResourcesMock.mockReset();
});

describe('buildTopicThreadContext (hint mode, zero-fetch)', () => {
  it('emits a hint that points the CLI at botmux history', () => {
    const out = buildTopicThreadContext();
    expect(out).toContain('话题');
    expect(out).toContain('botmux history');
    expect(out.endsWith('\n')).toBe(true);
  });

  it('is a HINT, not a transcript: carries no count and no message bodies/senders', () => {
    const out = buildTopicThreadContext();
    // No exact count is claimed (the old {count} floor-count is gone).
    expect(out).not.toMatch(/\d+\s*条/);
    expect(out).not.toContain(':'); // no "sender: body" transcript lines
  });

  it('performs ZERO first-turn network fetch (the core of the P2 fix)', () => {
    buildTopicThreadContext();
    assertZeroNetworkCalls();
  });

  it('is synchronous (returns a string, not a Promise)', () => {
    const out = buildTopicThreadContext();
    expect(typeof out).toBe('string');
  });

  it('renders the English hint under an en locale', () => {
    const out = buildTopicThreadContext('en');
    expect(out).toContain('botmux history');
    expect(out.toLowerCase()).toContain('topic');
    expect(out).not.toContain(':');
  });
});

describe('isExistingTopicReply & resolveExistingTopicRootId', () => {
  it('recognizes a normal topic reply (root_id + thread_id, root_id !== message_id)', () => {
    const pos = { messageId: 'om_reply', rootId: 'om_root', parentId: 'om_root', threadId: 'omt_1' };
    expect(isExistingTopicReply(pos)).toBe(true);
    expect(resolveExistingTopicRootId(pos)).toBe('om_root');
  });

  it('rejects a main-timeline quote reply (root_id without thread_id)', () => {
    const pos = { messageId: 'om_reply', rootId: 'om_earlier', parentId: 'om_earlier' };
    expect(isExistingTopicReply(pos)).toBe(false);
    expect(resolveExistingTopicRootId(pos)).toBeUndefined();
  });

  it('rejects a native topic opening seed (thread_id without root_id/parent_id/recovery)', () => {
    const pos = { messageId: 'om_seed', threadId: 'omt_1' };
    expect(isExistingTopicReply(pos)).toBe(false);
    expect(resolveExistingTopicRootId(pos)).toBeUndefined();
  });

  it('rejects a self-referencing root_id === message_id', () => {
    const pos = { messageId: 'om_seed', rootId: 'om_seed', parentId: 'om_seed', threadId: 'omt_1' };
    expect(isExistingTopicReply(pos)).toBe(false);
    expect(resolveExistingTopicRootId(pos)).toBeUndefined();
  });

  it('recognizes a withdrawn-root topic reply (thread_id + parent_id, no root_id)', () => {
    const pos = { messageId: 'om_reply', rootId: '', parentId: 'om_prev', threadId: 'omt_1' };
    expect(isExistingTopicReply(pos)).toBe(true);
    expect(resolveExistingTopicRootId(pos)).toBeUndefined();
  });

  it('recognizes a rootless "also send to chat" reply via recoveredThreadRootId', () => {
    const pos = { messageId: 'om_reply', rootId: '', threadId: 'omt_1', recoveredThreadRootId: 'om_root' };
    expect(isExistingTopicReply(pos)).toBe(true);
    expect(resolveExistingTopicRootId(pos)).toBe('om_root');
  });

  it('does not treat recoveredThreadRootId without thread_id as a topic reply', () => {
    const pos = { messageId: 'om_reply', recoveredThreadRootId: 'om_root' };
    expect(isExistingTopicReply(pos)).toBe(false);
    expect(resolveExistingTopicRootId(pos)).toBeUndefined();
  });
});

describe('isMessageMentioningSelf', () => {
  it('matches raw WS mentions, parsed app_id mentions, and post inline at nodes (open_id & app_id)', () => {
    expect(isMessageMentioningSelf({
      rawMessage: {
        mentions: [{ key: '@_user_1', name: 'MyBot', id: { open_id: SELF.botOpenId } }],
      },
      msgType: 'text',
      self: SELF,
    })).toBe(true);

    expect(isMessageMentioningSelf({
      msgType: 'text',
      mentions: [{ key: '@_user_1', name: 'MyBot', appId: SELF.larkAppId, idType: 'app_id' }],
      self: { larkAppId: SELF.larkAppId },
    })).toBe(true);

    expect(isMessageMentioningSelf({
      msgType: 'post',
      rawPostContent: JSON.stringify({
        zh_cn: { content: [[{ tag: 'at', user_id: SELF.larkAppId, user_name: 'MyBot' }]] },
      }),
      self: { larkAppId: SELF.larkAppId },
    })).toBe(true);
  });

  it('rejects @all, other members, and empty self identity', () => {
    expect(isMessageMentioningSelf({
      rawMessage: { mentions: [{ key: '@_all', name: '所有人', id: { open_id: 'all' } }] },
      msgType: 'text',
      mentions: [{ key: '@_all', name: '所有人', openId: 'all' }],
      self: SELF,
    })).toBe(false);

    expect(isMessageMentioningSelf({
      rawMessage: { mentions: [{ key: '@_user_1', name: 'Other', id: { open_id: 'ou_other' } }] },
      msgType: 'text',
      self: SELF,
    })).toBe(false);

    expect(isMessageMentioningSelf({
      rawMessage: { mentions: [{ key: '@_user_1', name: 'MyBot', id: { open_id: SELF.botOpenId } }] },
      msgType: 'text',
      self: {},
    })).toBe(false);
  });
});

describe('isBareSelfMention', () => {
  it('detects bare @bot in a plain text message parsed by parseEventMessage', () => {
    const { parsed, resources } = parseEventMessage({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_1' } },
      message: {
        message_id: 'om_bare_1',
        chat_id: 'oc_group_1',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1   ' }),
        mentions: [{ key: '@_user_1', name: 'MyBot', id: { open_id: SELF.botOpenId } }],
      },
    } as any);

    expect(isBareSelfMention({
      msgType: parsed.msgType,
      content: parsed.content,
      rawPostContent: parsed.rawPostContent,
      mentions: parsed.mentions,
      self: SELF,
      resourceCount: resources.length,
    })).toBe(true);
  });

  it.each(['zh_cn', 'ja_jp'])('detects bare @bot in a %s post with inline at and empty mentions[]', locale => {
    const { parsed, resources } = parseEventMessage({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_1' } },
      message: {
        message_id: 'om_bare_post',
        chat_id: 'oc_group_1',
        chat_type: 'group',
        message_type: 'post',
        content: JSON.stringify({
          [locale]: {
            title: '',
            content: [[{ tag: 'at', user_id: SELF.botOpenId, user_name: 'MyBot' }]],
          },
        }),
      },
    } as any);

    expect(isBareSelfMention({
      msgType: parsed.msgType,
      content: parsed.content,
      rawPostContent: parsed.rawPostContent,
      mentions: parsed.mentions,
      self: SELF,
      resourceCount: resources.length,
    })).toBe(true);
  });

  it('returns false when prose, a post title, another member @mention, or an attachment is present', () => {
    expect(isBareSelfMention({
      msgType: 'text',
      content: '@MyBot 帮我看下',
      mentions: [{ key: '@_user_1', name: 'MyBot', openId: SELF.botOpenId }],
      self: SELF,
      resourceCount: 0,
    })).toBe(false);

    expect(isBareSelfMention({
      msgType: 'text',
      content: '@MyBot @Alice',
      mentions: [
        { key: '@_user_1', name: 'MyBot', openId: SELF.botOpenId },
        { key: '@_user_2', name: 'Alice', openId: 'ou_alice' },
      ],
      self: SELF,
      resourceCount: 0,
    })).toBe(false);

    const postWithTitle = parseEventMessage({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_1' } },
      message: {
        message_id: 'om_post_title',
        chat_id: 'oc_group_1',
        chat_type: 'group',
        message_type: 'post',
        content: JSON.stringify({
          zh_cn: {
            title: '线上告警',
            content: [[{ tag: 'at', user_id: SELF.botOpenId, user_name: 'MyBot' }]],
          },
        }),
      },
    } as any);
    expect(isBareSelfMention({
      msgType: postWithTitle.parsed.msgType,
      content: postWithTitle.parsed.content,
      rawPostContent: postWithTitle.parsed.rawPostContent,
      mentions: postWithTitle.parsed.mentions,
      self: SELF,
      resourceCount: postWithTitle.resources.length,
    })).toBe(false);

    expect(isBareSelfMention({
      msgType: 'post',
      content: '@MyBot',
      mentions: [{ key: '@_user_1', name: 'MyBot', openId: SELF.botOpenId }],
      self: SELF,
      resourceCount: 1,
    })).toBe(false);

    expect(isBareSelfMention({
      msgType: 'interactive',
      content: '@MyBot',
      mentions: [{ key: '@_user_1', name: 'MyBot', openId: SELF.botOpenId }],
      self: SELF,
      resourceCount: 0,
    })).toBe(false);

    expect(isBareSelfMention({
      msgType: 'text',
      content: '@MyBot',
      mentions: [{ key: '@_user_1', name: 'MyBot', openId: SELF.botOpenId }],
      self: SELF,
      resourceCount: 0,
      hasPromptRewrite: true,
    })).toBe(false);

    expect(isBareSelfMention({
      msgType: 'text',
      content: '@MyBot',
      mentions: [{ key: '@_user_1', name: 'MyBot', openId: SELF.botOpenId }],
      self: SELF,
      resourceCount: 0,
      hasForwardSeed: true,
    })).toBe(false);
  });

  it('fails closed when another mention shares the same display name as this bot', () => {
    expect(isBareSelfMention({
      msgType: 'text',
      content: '@SameName',
      mentions: [
        { key: '@_user_1', name: 'SameName', openId: SELF.botOpenId },
        { key: '@_user_2', name: 'SameName', openId: 'ou_other' },
      ],
      self: SELF,
      resourceCount: 0,
    })).toBe(false);
  });

  it('returns false when this bot was not explicitly mentioned', () => {
    expect(isBareSelfMention({
      msgType: 'text',
      content: '   ',
      mentions: [],
      self: SELF,
      resourceCount: 0,
    })).toBe(false);
  });
});

describe('resolveEffectiveMessageMentions', () => {
  it('unions structured mentions with inline post at nodes omitted from mentions[]', () => {
    const post = parseEventMessage({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_1' } },
      message: {
        message_id: 'om_post_mentions',
        chat_id: 'oc_group_1',
        chat_type: 'group',
        message_type: 'post',
        content: JSON.stringify({
          zh_cn: {
            title: '',
            content: [
              [{ tag: 'at', user_id: SELF.botOpenId, user_name: 'MyBot' }],
              [{ tag: 'at', user_id: 'ou_other', user_name: 'Alice' }],
            ],
          },
        }),
      },
    } as any);

    const effective = resolveEffectiveMessageMentions({
      msgType: 'post',
      rawPostContent: post.parsed.rawPostContent,
      mentions: post.parsed.mentions,
    });
    expect(effective.map(m => m.openId)).toEqual([SELF.botOpenId, 'ou_other']);
  });
});

describe('resolveBareSelfMentionPromptBody', () => {
  const bareInput = (overrides: Record<string, unknown> = {}) => ({
    content: '@lcy',
    bareSelfMention: true,
    bareMentionHint: 'hint\n',
    msgType: 'text',
    mentions: [{ key: '@_user_1', name: 'lcy', openId: SELF.botOpenId }],
    self: SELF,
    ...overrides,
  });

  it('removes the addressing self @ by structured identity so the CLI body is empty', () => {
    expect(resolveBareSelfMentionPromptBody(bareInput())).toBe('');
  });

  it('matches the bot by app_id when open_id is absent', () => {
    expect(resolveBareSelfMentionPromptBody(bareInput({
      content: '@AppBot',
      mentions: [{ key: '@_user_1', name: 'AppBot', appId: SELF.larkAppId }],
      self: { botOpenId: undefined, larkAppId: SELF.larkAppId },
    }))).toBe('');
  });

  it.each(['zh_cn', 'ko_kr'])('strips inline at nodes missing from mentions[] in a %s post', locale => {
    const post = parseEventMessage({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_1' } },
      message: {
        message_id: 'om_bare_post_strip',
        chat_id: 'oc_group_1',
        chat_type: 'group',
        message_type: 'post',
        content: JSON.stringify({
          [locale]: {
            title: '',
            content: [[{ tag: 'at', user_id: SELF.botOpenId, user_name: 'MyBot' }]],
          },
        }),
      },
    } as any);

    expect(resolveBareSelfMentionPromptBody({
      content: post.parsed.content,
      bareSelfMention: true,
      bareMentionHint: 'hint\n',
      msgType: post.parsed.msgType,
      rawPostContent: post.parsed.rawPostContent,
      mentions: post.parsed.mentions,
      self: SELF,
    })).toBe('');
  });

  it('keeps the literal body when the bare hint was not delivered (zero-injection/suppressed lane)', () => {
    const original = '@lcy';
    expect(resolveBareSelfMentionPromptBody(bareInput({ bareMentionHint: '' }))).toBe(original);
  });

  it('keeps the literal body for non-bare turns even when a hint is present', () => {
    const original = '@lcy 帮我看下 @Alice';
    expect(resolveBareSelfMentionPromptBody(bareInput({
      content: original,
      bareSelfMention: false,
      mentions: [
        { key: '@_user_1', name: 'lcy', openId: SELF.botOpenId },
        { key: '@_user_2', name: 'Alice', openId: 'ou_alice' },
      ],
    }))).toBe(original);
  });
});

describe('buildInboundTopicContext — first turn, folded topics, and quote boundaries', () => {
  it('emits first_turn_topic for a fresh thread-scope session inside an existing topic (zero fetch)', () => {
    const res = buildInboundTopicContext(baseInput());
    expect(res.kind).toBe('first_turn_topic');
    expect(res.emittedTopicHint).toBe(true);
    expect(res.topicHint).toContain('botmux history');
    expect(res.topicHint).toContain('--limit');
    expect(res.topicHint).toContain('botmux quoted');
    expect(res.bareMentionHint).toBe('');
    assertZeroNetworkCalls();
  });

  it('also emits first_turn_topic on withdrawn-root and rootless-recovered topic replies', () => {
    const withdrawn = buildInboundTopicContext(baseInput({
      rootId: '',
      parentId: 'om_earlier_reply',
      threadId: 'omt_withdrawn',
    }));
    expect(withdrawn.kind).toBe('first_turn_topic');
    expect(withdrawn.emittedTopicHint).toBe(true);

    const recovered = buildInboundTopicContext(baseInput({
      rootId: '',
      parentId: undefined,
      threadId: 'omt_rootless',
      recoveredThreadRootId: 'om_recovered_root',
    }));
    expect(recovered.kind).toBe('first_turn_topic');
    expect(recovered.emittedTopicHint).toBe(true);
  });

  it('does NOT emit a false-positive topic hint for a main-timeline quote reply (root_id without thread_id)', () => {
    const quoteHint = buildQuoteHint({ parentId: 'om_quoted', messageId: 'om_cur' }, 'chat', 'oc_group_1', 'zh');
    expect(quoteHint).toContain('botmux quoted om_quoted');

    const res = buildInboundTopicContext(baseInput({
      scope: 'chat',
      rootId: 'om_quoted',
      parentId: 'om_quoted',
      threadId: undefined,
      hasQuoteHint: quoteHint.length > 0,
    }));
    expect(res.kind).toBe('none');
    expect(res.text).toBe('');
    expect(res.emittedTopicHint).toBe(false);
  });

  it('gives an accurate topic-root quoted hint when a real topic reply folds into a chat-scope session (rootId !== parentId)', () => {
    const res = buildInboundTopicContext(baseInput({
      scope: 'chat',
      rootId: 'om_topic_root',
      parentId: 'om_reply_2',
      threadId: 'omt_folded',
      hasQuoteHint: true,
    }));
    expect(res.kind).toBe('folded_topic_root');
    expect(res.emittedTopicHint).toBe(true);
    expect(res.topicHint).toContain('botmux quoted om_topic_root');
    // Must never falsely claim `botmux history` defaults to this thread in a chat-scope session.
    expect(res.topicHint).not.toContain('botmux history');
  });

  it('avoids duplicating the root hint when a folded chat-scope reply directly quotes the topic root (parentId === rootId)', () => {
    const quoteHint = buildQuoteHint({ parentId: 'om_topic_root', messageId: 'om_cur' }, 'chat', 'oc_group_1', 'zh');
    expect(quoteHint).toContain('botmux quoted om_topic_root');

    const res = buildInboundTopicContext(baseInput({
      scope: 'chat',
      rootId: 'om_topic_root',
      parentId: 'om_topic_root',
      threadId: 'omt_folded',
      hasQuoteHint: true,
    }));
    expect(res.kind).toBe('none');
    expect(res.text).toBe('');
  });
});

describe('buildInboundTopicContext — subsequent @mentions, consecutive dedup, and /context-sharing policies', () => {
  it('emits subsequent_topic_mention on an explicit @mention in an active multi-member group topic', () => {
    const res = buildInboundTopicContext(baseInput({
      hasActiveSession: true,
      sessionHasPriorHistory: true,
      topicHintAlreadyIssued: false,
      soloSession: false,
    }));
    expect(res.kind).toBe('subsequent_topic_mention');
    expect(res.emittedTopicHint).toBe(true);
    expect(res.dedupedTopicHint).toBe(false);
    expect(res.topicHint).toContain('botmux history');
    expect(res.topicHint).toContain('--limit');
    expect(res.topicHint).toContain('botmux quoted');
  });

  it('suppresses subsequent_topic_mention when a rapid consecutive @mention is already pending settlement', () => {
    const res = buildInboundTopicContext(baseInput({
      hasActiveSession: true,
      sessionHasPriorHistory: true,
      topicHintAlreadyIssued: true,
    }));
    expect(res.kind).toBe('none');
    expect(res.text).toBe('');
    expect(res.emittedTopicHint).toBe(false);
    expect(res.dedupedTopicHint).toBe(true);
  });

  it('suppresses subsequent_topic_mention before the opening turn has established session history', () => {
    const res = buildInboundTopicContext(baseInput({
      hasActiveSession: true,
      sessionHasPriorHistory: false,
      topicHintAlreadyIssued: false,
    }));
    expect(res.kind).toBe('none');
    expect(res.text).toBe('');
    expect(res.dedupedTopicHint).toBe(false);
  });

  it('respects /context-sharing on-demand and strict policies without duplicating or bypassing them', () => {
    // Non-bare first turn & subsequent turn: both on-demand and strict stay quiet.
    for (const lookupPolicy of ['on-demand', 'strict'] as const) {
      for (const hasActiveSession of [false, true]) {
        const res = buildInboundTopicContext(baseInput({
          hasActiveSession,
          sessionHasPriorHistory: hasActiveSession,
          lookupPolicy,
          bareSelfMention: false,
        }));
        expect(res.kind, `${lookupPolicy}/${hasActiveSession}`).toBe('none');
        expect(res.text, `${lookupPolicy}/${hasActiveSession}`).toBe('');
        expect(res.emittedTopicHint, `${lookupPolicy}/${hasActiveSession}`).toBe(false);
      }
    }

    // Bare @mention under strict: NEVER mentions history or quoted lookups.
    for (const hasActiveSession of [false, true]) {
      const strictTopic = buildInboundTopicContext(baseInput({
        hasActiveSession,
        sessionHasPriorHistory: hasActiveSession,
        lookupPolicy: 'strict',
        bareSelfMention: true,
        hasQuoteHint: false,
      }));
      expect(strictTopic.kind).toBe('bare_mention');
      expect(strictTopic.text).not.toContain('botmux history');
      expect(strictTopic.text).not.toContain('botmux quoted');
    }

    // Bare @mention under on-demand: never emits unrestricted `botmux history` or attachment-download hints.
    const onDemandTopic = buildInboundTopicContext(baseInput({
      hasActiveSession: true,
      sessionHasPriorHistory: true,
      lookupPolicy: 'on-demand',
      bareSelfMention: true,
      hasQuoteHint: false,
    }));
    expect(onDemandTopic.kind).toBe('on_demand_topic_bare_mention');
    expect(onDemandTopic.topicHint).toBe('');
    expect(onDemandTopic.bareMentionHint).not.toContain('botmux history');
    expect(onDemandTopic.bareMentionHint).not.toContain('botmux quoted');

    const onDemandQuoted = buildInboundTopicContext(baseInput({
      scope: 'chat',
      rootId: 'om_quoted',
      parentId: 'om_quoted',
      threadId: undefined,
      lookupPolicy: 'on-demand',
      bareSelfMention: true,
      hasQuoteHint: true,
    }));
    expect(onDemandQuoted.kind).toBe('quoted_bare_mention');
    expect(onDemandQuoted.topicHint).toBe('');
    expect(onDemandQuoted.bareMentionHint).not.toContain('botmux history');

    const onDemandTopLevel = buildInboundTopicContext(baseInput({
      scope: 'chat',
      rootId: undefined,
      parentId: undefined,
      threadId: undefined,
      lookupPolicy: 'on-demand',
      bareSelfMention: true,
      hasQuoteHint: false,
    }));
    expect(onDemandTopLevel.kind).toBe('bare_mention');
  });

  it('suppresses subsequent_topic_mention for unmentioned follow-ups, solo groups, DMs, forward seeds, and suppressed turns', () => {
    const cases: Array<[string, Partial<InboundTopicContextInput>]> = [
      ['unmentioned follow-up', { explicitlyMentionedThisBot: false }],
      ['solo 1v1 group', { soloSession: true }],
      ['p2p DM', { chatType: 'p2p' }],
      ['coalesced forward seed', { hasForwardSeed: true }],
      ['suppressed (zeroInjection / cross-chat / reentry)', { suppressed: true }],
    ];
    for (const [label, override] of cases) {
      const res = buildInboundTopicContext(baseInput({
        hasActiveSession: true,
        sessionHasPriorHistory: true,
        ...override,
      }));
      expect(res.kind, label).toBe('none');
      expect(res.text, label).toBe('');
      expect(res.emittedTopicHint, label).toBe(false);
    }
  });
});

describe('buildInboundTopicContext — bare @mention handling under normal policy', () => {
  it('pairs first-turn topic hint with bare-mention guidance on first bare @ in an existing topic', () => {
    const res = buildInboundTopicContext(baseInput({ bareSelfMention: true }));
    expect(res.kind).toBe('first_turn_topic_bare_mention');
    expect(res.emittedTopicHint).toBe(true);
    expect(res.topicHint).toContain('botmux history');
    expect(res.bareMentionHint).toBeTruthy();
    expect(res.text).toBe(res.topicHint + res.bareMentionHint);
  });

  it('emits subsequent_topic_bare_mention on bare @ in an active topic even when consecutive-mention dedup is armed', () => {
    const res = buildInboundTopicContext(baseInput({
      hasActiveSession: true,
      sessionHasPriorHistory: true,
      topicHintAlreadyIssued: true,
      bareSelfMention: true,
    }));
    expect(res.kind).toBe('subsequent_topic_bare_mention');
    expect(res.emittedTopicHint).toBe(true);
    expect(res.topicHint).toBe('');
    expect(res.bareMentionHint).toContain('botmux history');
  });

  it('selects the non-multi-person bare guidance (no follow-up/history template) in DM / solo / opening', () => {
    const genericTopicHint = `${t('prompt.bare_mention_topic', undefined, 'zh')}\n`;
    const followupHint = `${t('prompt.bare_mention_topic_followup', undefined, 'zh')}\n`;
    const nonMultiPerson: Array<[string, Partial<InboundTopicContextInput>]> = [
      ['p2p DM', { chatType: 'p2p' }],
      ['verified solo group', { soloSession: true }],
      ['opening window without prior history', { sessionHasPriorHistory: false }],
    ];
    for (const [label, override] of nonMultiPerson) {
      const res = buildInboundTopicContext(baseInput({
        hasActiveSession: true,
        sessionHasPriorHistory: true,
        bareSelfMention: true,
        ...override,
      }));
      expect(res.kind, label).toBe('subsequent_topic_bare_mention');
      // Behavior-level template selection: the generic topic guidance, never the
      // multi-person follow-up template (which carries the history pointer).
      expect(res.bareMentionHint, label).toBe(genericTopicHint);
      expect(res.bareMentionHint, label).not.toBe(followupHint);
      expect(res.bareMentionHint, label).not.toContain('botmux history');
      // This guidance has no history pointer, so it must not arm the dedup witness.
      expect(res.emittedTopicHint, label).toBe(false);
    }
  });

  it('arms the witness for the multi-person bare follow-up that does carry history guidance', () => {
    const res = buildInboundTopicContext(baseInput({
      hasActiveSession: true,
      sessionHasPriorHistory: true,
      bareSelfMention: true,
    }));
    expect(res.bareMentionHint).toBe(`${t('prompt.bare_mention_topic_followup', undefined, 'zh')}\n`);
    expect(res.bareMentionHint).toContain('botmux history');
    expect(res.emittedTopicHint).toBe(true);
  });

  it('prefers quoted guidance when a bare @ in an active/fresh thread quotes a non-root reply (P3 regression)', () => {
    const quotedHint = `${t('prompt.bare_mention_quoted', undefined, 'zh')}\n`;
    const active = buildInboundTopicContext(baseInput({
      hasActiveSession: true,
      sessionHasPriorHistory: true,
      parentId: 'om_mid_reply',
      hasQuoteHint: true,
      bareSelfMention: true,
    }));
    expect(active.kind).toBe('quoted_bare_mention');
    expect(active.emittedTopicHint).toBe(false);
    expect(active.bareMentionHint).toBe(quotedHint);

    const fresh = buildInboundTopicContext(baseInput({
      hasActiveSession: false,
      parentId: 'om_mid_reply',
      hasQuoteHint: true,
      bareSelfMention: true,
    }));
    expect(fresh.kind).toBe('first_turn_topic_bare_mention');
    expect(fresh.topicHint).toContain('botmux history');
    expect(fresh.bareMentionHint).toBe(quotedHint);
  });

  it('emits quoted_bare_mention on a main-timeline quote bare @ without falsely claiming topic history', () => {
    const res = buildInboundTopicContext(baseInput({
      scope: 'chat',
      rootId: 'om_quoted',
      parentId: 'om_quoted',
      threadId: undefined,
      hasQuoteHint: true,
      bareSelfMention: true,
    }));
    expect(res.kind).toBe('quoted_bare_mention');
    expect(res.emittedTopicHint).toBe(false);
    expect(res.topicHint).toBe('');
    expect(res.bareMentionHint).toBeTruthy();
    expect(res.bareMentionHint).not.toContain('botmux history');
  });

  it('emits bare_mention on a top-level bare @ with no topic and no quote', () => {
    const res = buildInboundTopicContext(baseInput({
      scope: 'chat',
      rootId: undefined,
      parentId: undefined,
      threadId: undefined,
      hasQuoteHint: false,
      bareSelfMention: true,
    }));
    expect(res.kind).toBe('bare_mention');
    expect(res.emittedTopicHint).toBe(false);
    expect(res.topicHint).toBe('');
    expect(res.bareMentionHint).toBeTruthy();
    expect(res.bareMentionHint).not.toContain('botmux history');
  });

  it('handles bare @ in a folded chat-scope topic reply (with rootId !== parentId vs parentId === rootId)', () => {
    const withDistinctRoot = buildInboundTopicContext(baseInput({
      scope: 'chat',
      hasActiveSession: true,
      rootId: 'om_root',
      parentId: 'om_mid',
      threadId: 'omt_folded',
      hasQuoteHint: true,
      bareSelfMention: true,
    }));
    expect(withDistinctRoot.kind).toBe('folded_topic_root_bare_mention');
    expect(withDistinctRoot.topicHint).toContain('botmux quoted om_root');
    expect(withDistinctRoot.bareMentionHint).toBeTruthy();

    const quotingRootDirectly = buildInboundTopicContext(baseInput({
      scope: 'chat',
      hasActiveSession: true,
      rootId: 'om_root',
      parentId: 'om_root',
      threadId: 'omt_folded',
      hasQuoteHint: true,
      bareSelfMention: true,
    }));
    expect(quotingRootDirectly.kind).toBe('quoted_bare_mention');
    expect(quotingRootDirectly.topicHint).toBe('');
    expect(quotingRootDirectly.bareMentionHint).toBeTruthy();
  });

  it('renders English hints cleanly under locale=en without ASCII colon transcript markers', () => {
    const variants: Array<Partial<InboundTopicContextInput>> = [
      { hasActiveSession: false, bareSelfMention: false },
      { hasActiveSession: false, bareSelfMention: true },
      { hasActiveSession: true, sessionHasPriorHistory: true, bareSelfMention: false },
      { hasActiveSession: true, sessionHasPriorHistory: true, bareSelfMention: true },
      { scope: 'chat', rootId: 'om_r', parentId: 'om_p', threadId: 'omt_1', hasQuoteHint: true, bareSelfMention: true },
      { scope: 'chat', rootId: undefined, parentId: undefined, threadId: undefined, bareSelfMention: true },
      { lookupPolicy: 'on-demand', bareSelfMention: true },
      { lookupPolicy: 'strict', bareSelfMention: true },
    ];
    for (const override of variants) {
      const res = buildInboundTopicContext(baseInput({ locale: 'en', ...override }));
      expect(res.text.length).toBeGreaterThan(0);
      expect(res.text.endsWith('\n')).toBe(true);
      expect(res.text).not.toContain(':');
    }
  });
});

describe('consecutive-trigger topic-hint dedup lifecycle', () => {
  it('dedupes rapid bursts while pendingRepo / initialStartPending / working, and re-arms after settlement or idle edge', () => {
    const ds: TopicContextHintDedupSession = {
      worker: { killed: false },
      currentTurnId: 'om_1',
      lastScreenStatus: 'idle',
      idleSinceAt: 900, // stale idle from an earlier turn
    };

    recordTopicContextHintPending(ds, 'om_1', 1000);
    expect(isTopicContextHintStillPending(ds, 1200)).toBe(true);

    ds.lastScreenStatus = 'working';
    ds.idleSinceAt = undefined;
    ds.currentTurnId = 'om_2';
    advanceTopicContextHintPendingTurn(ds, 'om_2');
    expect(isTopicContextHintStillPending(ds, 5000)).toBe(true);

    ds.completedIdleTurnId = 'om_2';
    expect(isTopicContextHintStillPending(ds, 5500)).toBe(false);

    ds.completedIdleTurnId = undefined;
    ds.silentIdleTurnId = 'om_2';
    expect(isTopicContextHintStillPending(ds, 5600)).toBe(false);

    ds.silentIdleTurnId = undefined;
    ds.failedIdleTurnId = 'om_2';
    expect(isTopicContextHintStillPending(ds, 5700)).toBe(false);

    ds.failedIdleTurnId = undefined;
    ds.currentTurnId = 'om_3';
    ds.completedIdleTurnId = 'om_3';
    expect(isTopicContextHintStillPending(ds, 5800)).toBe(false);
  });

  it('re-arms on send-mode PTY idle edge (idleSinceAt >= at), stale-idle safety valve, or worker exit', () => {
    const ds: TopicContextHintDedupSession = {
      worker: { killed: false },
      currentTurnId: 'om_1',
      lastScreenStatus: 'working',
    };
    recordTopicContextHintPending(ds, 'om_1', 10_000);
    expect(isTopicContextHintStillPending(ds, 12_000)).toBe(true);

    ds.lastScreenStatus = 'idle';
    ds.idleSinceAt = 12_500;
    expect(isTopicContextHintStillPending(ds, 12_600)).toBe(false);

    ds.idleSinceAt = 5_000;
    expect(isTopicContextHintStillPending(ds, 10_000 + TOPIC_CONTEXT_HINT_STALE_IDLE_MS - 1)).toBe(true);
    expect(isTopicContextHintStillPending(ds, 10_000 + TOPIC_CONTEXT_HINT_STALE_IDLE_MS)).toBe(false);

    const opening: TopicContextHintDedupSession = { worker: null, pendingRepo: true };
    recordTopicContextHintPending(opening, 'om_open', 20_000);
    expect(isTopicContextHintStillPending(opening, 25_000)).toBe(true);
    opening.pendingRepo = false;
    opening.initialStartPending = true;
    expect(isTopicContextHintStillPending(opening, 25_000)).toBe(true);

    opening.initialStartPending = false;
    expect(isTopicContextHintStillPending(opening, 25_000)).toBe(false);
  });
});
