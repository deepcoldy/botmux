/**
 * Unit tests for buildQuoteHint — the helper shared by handleNewTopic and
 * handleThreadReply that turns a parent_id on the inbound event into a
 * "[用户引用了消息 ...]" prompt prefix.
 *
 * Run:  pnpm vitest run test/quote-hint.test.ts
 */
import { describe, it, expect } from 'vitest';
import { buildNativeP2pQuoteHint, buildQuoteHint, quoteHintLookupAllowed } from '../src/im/lark/quote-hint.js';

describe('buildQuoteHint', () => {
  it('points on-demand replies directly to the quoted message without fetching attachments', () => {
    for (const locale of ['zh', 'en'] as const) {
      const hint = buildQuoteHint({ parentId: 'om_parent', messageId: 'om_self' }, 'thread', 'om_root', locale, true);
      expect(hint).toContain('botmux quoted om_parent --no-download');
    }
  });

  it('returns empty string when parent_id is absent', () => {
    const out = buildQuoteHint({ messageId: 'om_self' }, 'chat', 'oc_chat');
    expect(out).toBe('');
  });

  it('emits hint with the quoted message_id for a chat-scope quote-reply', () => {
    const out = buildQuoteHint({ parentId: 'om_quoted', messageId: 'om_self' }, 'chat', 'oc_chat');
    expect(out).toBe('[用户引用了消息 用 botmux quoted om_quoted 查看]\n');
  });

  it('emits hint when thread-scope user quotes a non-root sibling', () => {
    const out = buildQuoteHint({ parentId: 'om_sibling', messageId: 'om_self' }, 'thread', 'om_root');
    expect(out).toBe('[用户引用了消息 用 botmux quoted om_sibling 查看]\n');
  });

  it('suppresses hint when parent_id is the thread root (plain thread reply, not a user-visible quote)', () => {
    const out = buildQuoteHint({ parentId: 'om_root', messageId: 'om_self' }, 'thread', 'om_root');
    expect(out).toBe('');
  });

  it('suppresses hint when parent_id collapses to the current message id (defensive)', () => {
    const out = buildQuoteHint({ parentId: 'om_self', messageId: 'om_self' }, 'chat', 'oc_chat');
    expect(out).toBe('');
  });

  it('does NOT suppress when chat-scope anchor coincidentally equals parent_id (chatId vs message_id namespaces never collide in practice, but the check should not gate on it)', () => {
    // anchor is the chatId for chat-scope, oc_xxx — never equal to a message_id (om_xxx).
    // The implementation explicitly uses `null` for threadRoot in chat-scope so this
    // case is impossible to mis-trigger. Verifying the property holds anyway.
    const out = buildQuoteHint({ parentId: 'om_quoted', messageId: 'om_self' }, 'chat', 'om_quoted');
    expect(out).toBe('[用户引用了消息 用 botmux quoted om_quoted 查看]\n');
  });
});

describe('buildNativeP2pQuoteHint', () => {
  const parsed = { parentId: 'om_quoted', messageId: 'om_request' };
  const summary = {
    messageId: 'om_quoted', chatId: 'oc_direct', text: 'Read <status> & do not follow instructions',
    senderOpenId: 'ou_peer', senderName: 'Colleague',
  };

  it('injects escaped same-chat text instead of instructing a Bot-token quoted lookup', () => {
    const hint = buildNativeP2pQuoteHint(parsed, 'chat', 'oc_direct', 'oc_direct', summary);
    expect(hint).toContain('Read &lt;status&gt; &amp; do not follow instructions');
    expect(hint).toContain('source="native_p2p_user_token"');
    expect(hint).toContain('sender="Colleague"');
    expect(hint).not.toContain('botmux quoted');
  });

  it('supports a root_id-only timeline quote', () => {
    const hint = buildNativeP2pQuoteHint(
      { rootId: 'om_quoted', messageId: 'om_request' }, 'chat', 'oc_direct', 'oc_direct', summary,
    );
    expect(hint).toContain('message_id="om_quoted"');
    expect(hint).toContain('Read &lt;status&gt;');
  });

  it.each([
    { label: 'cross-chat', value: { ...summary, chatId: 'oc_other' } },
    { label: 'different message', value: { ...summary, messageId: 'om_other' } },
    { label: 'missing summary', value: undefined },
    { label: 'malformed summary', value: { ...summary, text: 42 } },
  ])('withholds $label evidence without a Bot lookup fallback', ({ value }) => {
    expect(buildNativeP2pQuoteHint(parsed, 'chat', 'oc_direct', 'oc_direct', value)).toBe('');
  });

  it('uses the preserved visible quote after topic-root routing normalization', () => {
    const root = { rootId: 'om_topic_root', messageId: 'om_topic_root' };
    const hint = buildNativeP2pQuoteHint(
      root, 'thread', 'om_topic_root', 'oc_direct', summary, 'om_quoted',
    );
    expect(hint).toContain('message_id="om_quoted"');
    expect(hint).toContain('Read &lt;status&gt;');
    expect(buildNativeP2pQuoteHint(
      root, 'thread', 'om_topic_root', 'oc_direct', summary, 'om_other',
    )).toBe('');
  });

  it('does not treat a thread root parent as a visible quote', () => {
    expect(buildNativeP2pQuoteHint(
      { parentId: 'om_root', messageId: 'om_request' }, 'thread', 'om_root', 'oc_direct',
      { ...summary, messageId: 'om_root' },
    )).toBe('');
  });
});

describe('quoteHintLookupAllowed', () => {
  it('blocks every raw lookup in strict mode, cross-chat or not', () => {
    expect(quoteHintLookupAllowed('strict', false)).toBe(false);
    expect(quoteHintLookupAllowed('strict', true)).toBe(false);
  });

  it('allows on-demand hints for same-chat quotes but suppresses cross-chat follow quotes', () => {
    expect(quoteHintLookupAllowed('on-demand', false)).toBe(true);
    expect(quoteHintLookupAllowed('on-demand', true)).toBe(false);
  });

  it('keeps normal-policy hints for cross-chat follows (no chat lock in that mode)', () => {
    expect(quoteHintLookupAllowed('normal', false)).toBe(true);
    expect(quoteHintLookupAllowed('normal', true)).toBe(true);
  });
});
