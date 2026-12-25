/**
 * Dual-engine (Vitest + Bun) tests for:
 *  - async `share_chat` chat-name resolution & failure degradation
 *  - `<p>…</p>` unwrapping in routing text extraction & nonsupport resolution
 *  - Plan A chat-scope / p2p forward-seed eligibility and wait window bounds
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockGetMessageDetail = vi.fn();
const mockGetChatName = vi.fn();

vi.mock('../src/im/lark/client.js', () => ({
  getMessageDetail: (...args: any[]) => mockGetMessageDetail(...args),
  getChatName: (...args: any[]) => mockGetChatName(...args),
}));

import {
  parseEventMessage,
  resolveNonsupportMessage,
} from '../src/im/lark/message-parser.js';
import {
  CHAT_SCOPE_FORWARD_FOLLOWUP_DEFAULT_WAIT_MS,
  CHAT_SCOPE_FORWARD_SEED_TYPES,
  extractMessageTextForRouting,
  extractPostSignatureText,
  resolveChatForwardFollowupWaitMs,
} from '../src/im/lark/event-dispatcher.js';

function makeEvent(msgType: string, content: string, messageId = 'om_share_1'): any {
  return {
    sender: { sender_id: { open_id: 'ou_user_1' }, sender_type: 'user' },
    message: {
      message_id: messageId,
      message_type: msgType,
      content,
      chat_id: 'oc_origin',
      chat_type: 'group',
      create_time: '1700000000000',
    },
  };
}

describe('share_chat async resolution (resolveNonsupportMessage)', () => {
  beforeEach(() => {
    mockGetMessageDetail.mockReset();
    mockGetChatName.mockReset();
  });

  it('enriches share_chat with the resolved group name while keeping chat_id', async () => {
    const targetChatId = 'oc_7fe75f3febb0561368395d896a1c6816';
    mockGetChatName.mockResolvedValueOnce('botmux 联调群');
    const ev = makeEvent('share_chat', JSON.stringify({ chat_id: targetChatId }));

    await resolveNonsupportMessage(ev, 'cli_app_1');
    const { parsed } = parseEventMessage(ev);

    expect(mockGetChatName).toHaveBeenCalledWith('cli_app_1', targetChatId, expect.objectContaining({ timeoutMs: expect.any(Number) }));
    expect(parsed.content).toBe(`[分享群名片: botmux 联调群 (${targetChatId})]`);
  });

  it('degrades cleanly to chat_id format when getChatName returns null (no permission)', async () => {
    const targetChatId = 'oc_7fe75f3febb0561368395d896a1c6816';
    mockGetChatName.mockResolvedValueOnce(null);
    const ev = makeEvent('share_chat', JSON.stringify({ chat_id: targetChatId }));

    await resolveNonsupportMessage(ev, 'cli_app_1');
    const { parsed } = parseEventMessage(ev);

    expect(parsed.content).toBe(`[分享群名片 (chat_id: ${targetChatId})]`);
  });

  it('never throws or blocks delivery when getChatName rejects or throws synchronously', async () => {
    const targetChatId = 'oc_7fe75f3febb0561368395d896a1c6816';
    mockGetChatName.mockRejectedValueOnce(new Error('network error'));
    const ev = makeEvent('share_chat', JSON.stringify({ chat_id: targetChatId }));

    await expect(resolveNonsupportMessage(ev, 'cli_app_1')).resolves.toBeUndefined();
    expect(parseEventMessage(ev).parsed.content).toBe(`[分享群名片 (chat_id: ${targetChatId})]`);

    mockGetChatName.mockImplementationOnce(() => { throw new Error('sync failure'); });
    const ev2 = makeEvent('share_chat', JSON.stringify({ chat_id: targetChatId }), 'om_share_sync_throw');
    await expect(resolveNonsupportMessage(ev2, 'cli_app_1')).resolves.toBeUndefined();
    expect(parseEventMessage(ev2).parsed.content).toBe(`[分享群名片 (chat_id: ${targetChatId})]`);
  });

  it('skips getChatName when share_chat already carries a non-empty name behind an empty chat_name', async () => {
    const targetChatId = 'oc_inline_fallback';
    const ev = makeEvent('share_chat', JSON.stringify({ chat_id: targetChatId, chat_name: '', name: '研发群' }));

    await resolveNonsupportMessage(ev, 'cli_app_1');
    expect(mockGetChatName).not.toHaveBeenCalled();
    expect(parseEventMessage(ev).parsed.content).toBe(`[分享群名片: 研发群 (${targetChatId})]`);
  });

  it('resolves nonsupport → share_chat and nonsupport → <p> text cleanly', async () => {
    const targetChatId = 'oc_nested_group';
    mockGetMessageDetail.mockResolvedValueOnce({
      items: [{ msg_type: 'share_chat', body: { content: JSON.stringify({ chat_id: targetChatId }) } }],
    });
    mockGetChatName.mockResolvedValueOnce('目标群');
    const shareEv = makeEvent('nonsupport', '{}', 'om_ns_share');
    await resolveNonsupportMessage(shareEv, 'cli_app_1');
    expect(parseEventMessage(shareEv).parsed.content).toBe(`[分享群名片: 目标群 (${targetChatId})]`);

    mockGetMessageDetail.mockResolvedValueOnce({
      items: [{ msg_type: 'text', body: { content: JSON.stringify({ text: '<p>/status</p>' }) } }],
    });
    const textEv = makeEvent('nonsupport', '{}', 'om_ns_text');
    await resolveNonsupportMessage(textEv, 'cli_app_1');
    expect(textEv.message.content).toBe(JSON.stringify({ text: '/status' }));
    expect(parseEventMessage(textEv).parsed.content).toBe('/status');
  });
});

describe('extractMessageTextForRouting & Plan A forward-seed policy', () => {
  it('unwraps <p>…</p> text in routing peek while keeping literal <p> text intact', () => {
    expect(extractMessageTextForRouting({
      content: JSON.stringify({ text: '<p>继续推进下</p>' }),
    })).toBe('继续推进下');
    expect(extractMessageTextForRouting({
      content: JSON.stringify({ text: '<p>/status</p>' }),
    })).toBe('/status');
    expect(extractMessageTextForRouting({
      content: JSON.stringify({ text: '<p>@_user_1 /status</p>' }),
      mentions: [{ key: '@_user_1', name: 'BotA' }],
    })).toBe('@BotA /status');
    expect(extractMessageTextForRouting({
      content: JSON.stringify({ text: '<p>a</p><p>b</p>' }),
    })).toBe('a\nb');
    expect(extractMessageTextForRouting({
      content: JSON.stringify({ text: 'HTML 里有 <p>foo</p> 标签' }),
    })).toBe('HTML 里有 <p>foo</p> 标签');
  });

  it('extracts md and legacy quote projections for signature recognition', () => {
    const legacy = JSON.stringify({
      zh_cn: { content: [[{ tag: 'text', text: 'answer' }], [{ tag: 'text', text: '> 本条消息由AI回答' }]] },
    });
    expect(extractPostSignatureText({ content: legacy })).toBe('answer\n> 本条消息由AI回答');
    const markdown = JSON.stringify({
      zh_cn: { content: [[{ tag: 'text', text: 'answer' }], [{ tag: 'md', text: '> 本条消息由AI回答' }]] },
    });
    expect(extractPostSignatureText({ content: markdown })).toBe('answer\n> 本条消息由AI回答');
    expect(extractPostSignatureText({ content: JSON.stringify({ text: 'plain' }) })).toBeNull();
  });

  it('caps chat-scope forward wait to 700ms and respects BOTMUX_FORWARD_FOLLOWUP_WAIT_MS=0 kill switch', () => {
    expect(resolveChatForwardFollowupWaitMs(0)).toBe(0);
    expect(resolveChatForwardFollowupWaitMs(-1)).toBe(0);
    expect(resolveChatForwardFollowupWaitMs(300)).toBe(300);
    expect(resolveChatForwardFollowupWaitMs(1_500)).toBe(CHAT_SCOPE_FORWARD_FOLLOWUP_DEFAULT_WAIT_MS);
    expect(resolveChatForwardFollowupWaitMs(1_500)).toBeLessThanOrEqual(1_500);
  });

  it('excludes plain text from chat-scope forward seed types and includes the 9 non-text seed types', () => {
    expect(CHAT_SCOPE_FORWARD_SEED_TYPES.has('text')).toBe(false);
    for (const type of [
      'share_chat',
      'share_user',
      'merge_forward',
      'file',
      'image',
      'media',
      'audio',
      'interactive',
      'post',
    ]) {
      expect(CHAT_SCOPE_FORWARD_SEED_TYPES.has(type)).toBe(true);
    }
  });
});
