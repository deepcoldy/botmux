import { describe, expect, it } from 'vitest';
import { takeoverLarkInput } from '../src/services/takeover-lark-input.js';

const routing = { larkAppId: 'cli_test', chatId: 'oc_chat', messageId: 'om_request', anchor: 'om_root', scope: 'thread' };
function event(text: string) {
  return { token: 'must-not-persist', header: { token: 'must-not-persist' },
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_submitter', union_id: 'on_submitter' } },
    message: { message_id: 'om_request', chat_id: 'oc_chat', message_type: 'text', content: JSON.stringify({ text }) } };
}

describe('takeover original capture', () => {
  it('retains byte-exact raw content and identity without transport tokens or live capabilities', () => {
    const data = event('do not summarize\n  original request');
    const request = takeoverLarkInput(data, routing, 100);
    expect((request.original as any).message.content).toBe(data.message.content);
    expect((request.original as any).sender).toEqual(data.sender);
    expect(request.receivedAtMs).toBe(100);
    expect(JSON.stringify(request)).not.toContain('must-not-persist');
    data.message.content = 'mutated after intake';
    expect((request.original as any).message.content).not.toBe(data.message.content);
  });

  it.each(['/status', '/status ', '/status\n', '/status x', '/queue'])('preserves query boundaries for %j', text => {
    expect(takeoverLarkInput(event(text), routing, 100).text).toBe(text);
  });

  it('accepts dispatcher-marked cross-chat follow-up routing without rewriting the arrival payload', () => {
    const data = event('follow up'); data.message.chat_id = 'oc_arrival';
    const request = takeoverLarkInput(data, { ...routing, chatId: 'oc_source',
      crossChatThreadFollowUp: { sourceChatId: 'oc_source', followedChatId: 'oc_arrival',
        followedRootMessageId: 'om_dispatch', sourceSessionId: 'sess_source', scope: 'thread', anchor: 'om_root' },
    }, 100);
    expect(request.chatId).toBe('oc_source');
    expect(request.messageId).toBe('om_request');
    expect(request.senderId).toBe('ou_submitter');
    expect((request.original as any).message.chat_id).toBe('oc_arrival');
  });

  it('rejects a different message/chat binding before any storage', () => {
    expect(() => takeoverLarkInput(event('code'), { ...routing, chatId: 'oc_other' }, 100)).toThrow('identity');
    expect(() => takeoverLarkInput(event('code'), { ...routing, messageId: 'om_other' }, 100)).toThrow('identity');
    expect(() => takeoverLarkInput(event('code'), { ...routing, chatId: 'oc_other',
      crossChatThreadFollowUp: { sourceChatId: 'oc_source', followedChatId: 'oc_arrival',
        followedRootMessageId: 'om_dispatch', sourceSessionId: 'sess_source', scope: 'thread', anchor: 'om_root' },
    }, 100)).toThrow('identity');
  });
});
