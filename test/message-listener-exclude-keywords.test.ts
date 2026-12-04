import { describe, expect, it, vi } from 'vitest';
import { normalizeListenerContentPolicy } from '../src/services/message-listener-content-policy.js';
import { messageListenerConfigFromUpdate, sanitizeMessageListenerUpdate } from '../src/services/message-listener-store.js';
import { buildListenerSavePayload, listenerDraftKey, patchListenerContentPolicy } from '../src/dashboard/web/listener-draft.js';
import {
  evaluateMessageListener, evaluateMessageListenerWithDocumentTitles, matchesContentPolicy,
  previewMessageListenerMatches,
} from '../src/services/message-listener.js';
import type { MessageListenerData } from '../src/dashboard/web/roles.js';

const rule = (contentPolicy: MessageListenerData['contentPolicy']): MessageListenerData => ({
  enabled: true, prompt: 'triage', senderPolicy: { mode: 'all_except_excluded' }, contentPolicy,
});
const message = (text: string, id = 'om_test') => ({
  message_id: id, message_type: 'text', chat_type: 'group', content: JSON.stringify({ text }),
  mentions: [{ key: '@_user_1', id: { open_id: 'ou_target' } }],
});
const input = (text: string, contentPolicy: MessageListenerData['contentPolicy']) => ({
  bot: { botOpenId: 'ou_self', config: { larkAppId: 'cli_listener', globalMessageListener: rule(contentPolicy) } } as any,
  chatId: 'oc_test', message: message(text), senderOpenId: 'ou_sender', senderTypeRaw: 'user', explicitlyMentionedThisBot: false,
});

describe('listener hard keyword exclusions', () => {
  it('supports exclusion-only rules with case-insensitive literal substrings', () => {
    const policy = { excludeKeywords: ['测试', 'recovered', '(a+)+$'] };
    expect(matchesContentPolicy('CPU 告警', policy)).toBe(true);
    expect(matchesContentPolicy('CPU 测试告警', policy)).toBe(false);
    expect(matchesContentPolicy('Error RECOVERED', policy)).toBe(false);
    expect(matchesContentPolicy('pattern is (a+)+$ here', policy)).toBe(false);
    expect(matchesContentPolicy('a'.repeat(100_000) + '!', policy)).toBe(true);
    expect(matchesContentPolicy('CPU 测试告警', { excludeKeywords: [] })).toBe(true);
    expect(matchesContentPolicy('anything', { excludeKeywords: [''] })).toBe(true);
  });

  it.each(['any', 'all'] as const)('rejects any excluded term despite positive text and native mentions under %s', matchMode => {
    const policy = { includeKeywords: ['告警'], includeMentionedOpenIds: ['ou_target'], excludeKeywords: ['测试', '已恢复'], matchMode };
    expect(evaluateMessageListener(input('告警 @_user_1', policy))).toBeDefined();
    expect(evaluateMessageListener(input('测试告警 @_user_1', policy))).toBeUndefined();
    expect(evaluateMessageListener(input('告警已恢复 @_user_1', policy))).toBeUndefined();
    expect(evaluateMessageListener(input('测试 @_user_1', { includeMentionedOpenIds: ['ou_target'], excludeKeywords: ['测试'], matchMode }))).toBeUndefined();
  });

  it('applies the same exclusion to realtime, REST backfill and preview', () => {
    const policy = { excludeKeywords: ['测试'] };
    const base = input('告警', policy);
    const messages = [message('测试告警', 'om_blocked'), message('告警', 'om_allowed')];
    for (const msg of messages) {
      const expected = msg.message_id === 'om_allowed';
      expect(!!evaluateMessageListener({ ...base, message: msg })).toBe(expected);
      const rest = { ...msg, message_type: undefined, content: undefined, msg_type: 'text', body: { content: msg.content } };
      expect(!!evaluateMessageListener({ ...base, message: rest })).toBe(expected);
    }
    expect(previewMessageListenerMatches({
      bot: base.bot, chatId: base.chatId, messages, limit: 5,
      senderForMessage: () => ({ senderOpenId: 'ou_sender', senderTypeRaw: 'user' }),
    }).map(match => match.messageId)).toEqual(['om_allowed']);
    expect(evaluateMessageListener({ ...base, explicitlyMentionedThisBot: true })).toBeUndefined();
  });

  it('filters the extracted content of rich posts and interactive cards', () => {
    const base = input('', { excludeKeywords: ['测试'] });
    base.bot.config.globalMessageListener.messagePolicy = { includeMsgTypes: ['post', 'interactive'] };
    for (const text of ['测试告警', '告警']) {
      for (const [message_type, content] of [
        ['post', { zh_cn: { title: text, content: [[{ tag: 'text', text: 'body' }]] } }],
        ['interactive', { elements: [{ tag: 'markdown', content: text }] }],
      ] as const) {
        expect(!!evaluateMessageListener({ ...base, message: { ...message(text), message_type, content: JSON.stringify(content) } })).toBe(text === '告警');
      }
    }
  });

  it('does not resolve titles for locally excluded messages and rejects excluded resolved titles', async () => {
    const policy = { includeKeywords: ['告警'], excludeKeywords: ['测试', '已恢复'], resolveDocumentTitles: true };
    const resolveDocumentTitles = vi.fn(async () => ['CPU 告警']);
    await expect(evaluateMessageListenerWithDocumentTitles(input('测试 https://example.feishu.cn/docx/DocToken', policy), { resolveDocumentTitles })).resolves.toBeUndefined();
    expect(resolveDocumentTitles).not.toHaveBeenCalled();
    await expect(evaluateMessageListenerWithDocumentTitles(input('https://example.feishu.cn/docx/DocToken', policy), { resolveDocumentTitles })).resolves.toBeDefined();
    resolveDocumentTitles.mockResolvedValue(['CPU 告警已恢复']);
    await expect(evaluateMessageListenerWithDocumentTitles(input('https://example.feishu.cn/docx/DocToken', policy), { resolveDocumentTitles })).resolves.toBeUndefined();
  });
});

describe('exclusion keyword persistence', () => {
  it('normalizes exclusion-only policies without dropping them at save time', () => {
    expect(normalizeListenerContentPolicy({ excludeKeywords: [' 测试 ', '测试', '', 7, null], matchMode: 'all', resolveDocumentTitles: true }))
      .toEqual({ excludeKeywords: ['测试'] });
    expect(normalizeListenerContentPolicy({ excludeKeywords: ['', ' ', 7] })).toBeUndefined();
    expect(normalizeListenerContentPolicy({ excludeKeywords: '测试' })).toBeUndefined();
    const draft = rule({ excludeKeywords: [' 测试 ', '测试', ''] });
    const payload = buildListenerSavePayload(draft, () => undefined);
    const update = sanitizeMessageListenerUpdate(JSON.parse(JSON.stringify(payload)));
    const saved = messageListenerConfigFromUpdate(update!);
    expect(saved?.contentPolicy).toEqual({ excludeKeywords: ['测试'] });
    expect(evaluateMessageListener(input('测试告警', saved?.contentPolicy))).toBeUndefined();
    expect(evaluateMessageListener(input('告警', saved?.contentPolicy))).toBeDefined();
  });

  it('preserves both filters when editing other content settings and tracks exclusion changes', () => {
    const original = rule({ includeKeywords: ['告警'], excludeKeywords: ['测试'], resolveDocumentTitles: true });
    const patched = patchListenerContentPolicy(original, { matchMode: 'all', includeMentionedOpenIds: ['ou_target'] });
    expect(buildListenerSavePayload(patched, () => undefined).contentPolicy).toEqual({
      includeKeywords: ['告警'], excludeKeywords: ['测试'], resolveDocumentTitles: true, matchMode: 'all', includeMentionedOpenIds: ['ou_target'],
    });
    const exclusionOnly = patchListenerContentPolicy(patched, { includeKeywords: [], includeMentionedOpenIds: undefined });
    expect(buildListenerSavePayload(exclusionOnly, () => undefined).contentPolicy).toEqual({ excludeKeywords: ['测试'] });
    const cleared = patchListenerContentPolicy(exclusionOnly, { excludeKeywords: [] });
    expect(buildListenerSavePayload(cleared, () => undefined).contentPolicy).toBeUndefined();
    expect(listenerDraftKey(cleared)).not.toBe(listenerDraftKey(exclusionOnly));
  });
});
