import { describe, expect, it } from 'vitest';
import {
  evaluateMessageListener,
  matchesContentPolicy,
  previewMessageListenerMatches,
  resolveEffectiveMessageListener,
} from '../src/services/message-listener.js';

describe('message-listener contentPolicy and effective rule resolution', () => {
  const bot = (config: any = {}, botOpenId = 'ou_self'): any => ({ botOpenId, config: { larkAppId: 'app_listener', ...config } });
  const textMessage = (overrides: Record<string, unknown> = {}) => ({
    message_id: 'om_msg', chat_id: 'oc_chat', chat_type: 'group', message_type: 'text',
    content: JSON.stringify({ text: 'CPU 告警持续 5 分钟，ERROR 500' }), ...overrides,
  });
  const listenerConfig = (contentPolicy: unknown, extra: Record<string, unknown> = {}) => ({
    enabled: true, prompt: '判断是否需要响应告警',
    senderPolicy: { includeSenderOpenIds: ['ou_allowed'], includeSenderTypes: ['user'] },
    messagePolicy: { includeMsgTypes: ['text'], scope: 'top_level' },
    ...(contentPolicy ? { contentPolicy } : {}), ...extra,
  });
  const evaluate = (config: any, messageOverrides: Record<string, unknown> = {}, mention = false) =>
    evaluateMessageListener({
      bot: bot({ messageListeners: { oc_chat: config } }),
      chatId: 'oc_chat', message: textMessage(messageOverrides),
      senderOpenId: 'ou_allowed', senderTypeRaw: 'user', explicitlyMentionedThisBot: mention,
    });

  it('matchesContentPolicy handles absent/empty, case-insensitive substrings, any/all modes, and literal regex metacharacters', () => {
    expect(matchesContentPolicy('任意文本', undefined)).toBe(true);
    expect(matchesContentPolicy('任意文本', {})).toBe(true);
    expect(matchesContentPolicy('任意文本', { includeKeywords: [] })).toBe(true);
    expect(matchesContentPolicy('CPU 告警持续 5 分钟', { includeKeywords: ['告警'] })).toBe(true);
    expect(matchesContentPolicy('CPU 告警持续 5 分钟', { includeKeywords: ['报警'] })).toBe(false);
    expect(matchesContentPolicy('ERROR 500', { includeKeywords: ['error'] })).toBe(true);
    expect(matchesContentPolicy('Error 500', { includeKeywords: ['ERROR'] })).toBe(true);
    expect(matchesContentPolicy('出报错了', { includeKeywords: ['报错'] })).toBe(true);
    expect(matchesContentPolicy('ERROR 500', { includeKeywords: ['不存在', '500'], matchMode: 'any' })).toBe(true);
    expect(matchesContentPolicy('plain text', { includeKeywords: ['nope', 'nada'], matchMode: 'any' })).toBe(false);
    expect(matchesContentPolicy('ERROR 500', { includeKeywords: ['不存在', '500'] })).toBe(true);
    expect(matchesContentPolicy('ERROR 500', { includeKeywords: ['error', '500'], matchMode: 'all' })).toBe(true);
    expect(matchesContentPolicy('ERROR 500', { includeKeywords: ['error', '不存在'], matchMode: 'all' })).toBe(false);

    const evilLooking = '(a+)+$';
    expect(matchesContentPolicy('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!!', { includeKeywords: [evilLooking] })).toBe(false);
    expect(matchesContentPolicy('pattern is (a+)+$ here', { includeKeywords: [evilLooking] })).toBe(true);
    const started = Date.now();
    expect(matchesContentPolicy('a'.repeat(100_000) + '!', { includeKeywords: [evilLooking] })).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('evaluateMessageListener and previewMessageListenerMatches apply contentPolicy without affecting @-mentions', () => {
    expect(evaluate(listenerConfig({ includeKeywords: ['告警'] }))).toMatchObject({ messageText: 'CPU 告警持续 5 分钟，ERROR 500' });
    expect(evaluate(listenerConfig({ includeKeywords: ['磁盘满'] }))).toBeUndefined();
    expect(evaluate(listenerConfig({ includeKeywords: ['告警', '500'], matchMode: 'all' }))).toBeDefined();
    expect(evaluate(listenerConfig({ includeKeywords: ['告警', '磁盘满'], matchMode: 'all' }))).toBeUndefined();
    expect(evaluate(listenerConfig(undefined))).toBeDefined();
    expect(evaluate(listenerConfig(null))).toBeDefined();
    expect(evaluate(listenerConfig({ includeKeywords: [] }))).toBeDefined();
    expect(evaluate(listenerConfig({ includeKeywords: ['不可能出现的词'] }), {}, true)).toBeUndefined();
    expect(evaluate(listenerConfig({ includeKeywords: ['告警'] }), {}, true)).toBeUndefined();

    const matches = previewMessageListenerMatches({
      bot: bot({ messageListeners: { oc_chat: listenerConfig({ includeKeywords: ['告警'] }) } }),
      chatId: 'oc_chat',
      messages: [
        textMessage({ message_id: 'om_1', content: JSON.stringify({ text: '无关内容' }) }),
        textMessage({ message_id: 'om_2', content: JSON.stringify({ text: 'CPU 告警' }) }),
      ],
      limit: 5,
      senderForMessage: () => ({ senderOpenId: 'ou_allowed', senderTypeRaw: 'user' }),
    });
    expect(matches.map(m => m.messageId)).toEqual(['om_2']);
  });

  it('resolveEffectiveMessageListener resolves global, disabled override, custom override, and legacy fallback precedence', () => {
    const global = { enabled: true, prompt: 'global', replyPolicy: { mode: 'chat' as const, sessionMode: 'per_message' as const } };
    const custom = { enabled: true, prompt: 'custom', replyPolicy: { mode: 'thread' as const, sessionMode: 'per_message' as const } };
    expect(resolveEffectiveMessageListener(bot({ globalMessageListener: global }), 'oc_new')).toBe(global);
    expect(resolveEffectiveMessageListener(bot({ globalMessageListener: global, groupMessageListenerOverrides: { oc_off: { mode: 'disabled' } } }), 'oc_off')).toBeUndefined();
    const effective = resolveEffectiveMessageListener(bot({ globalMessageListener: global, groupMessageListenerOverrides: { oc_custom: { mode: 'custom', listener: custom } } }), 'oc_custom');
    expect(effective).toBe(custom);
    expect(effective?.replyPolicy?.mode).toBe('thread');
    expect(resolveEffectiveMessageListener(bot({ messageListeners: { oc_old: custom } }), 'oc_old')).toBe(custom);
    expect(resolveEffectiveMessageListener(bot({
      globalMessageListener: global,
      messageListeners: { oc_changed: custom },
      groupMessageListenerOverrides: { oc_changed: { mode: 'disabled' } },
    }), 'oc_changed')).toBeUndefined();
  });
});
