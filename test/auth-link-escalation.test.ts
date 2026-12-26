import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as registry from '../src/bot-registry.js';
import * as client from '../src/im/lark/client.js';
import * as binding from '../src/platform/binding.js';
import * as relay from '../src/platform/auth-link-relay-client.js';
import * as identity from '../src/core/platform-credential-source.js';
import { t } from '../src/i18n/index.js';
import {
  outOfRangeEscalation,
  renderAdminOutOfRangeNotice,
  sanitizeOutOfRangeContext,
  __testOnly_resetAdminNotices,
  type OutOfRangeContext,
} from '../src/core/auth-link-escalation.js';

let appId: string;
let sequence = 0;
const ADMIN_NOTICE_MS = 60 * 60_000;

beforeEach(() => {
  appId = `cli_escalation_${++sequence}`;
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-04T00:00:00Z'));
  vi.spyOn(registry, 'getBot').mockReturnValue({ config: { larkAppId: appId, name: 'Test bot' } } as any);
  vi.spyOn(registry, 'getDashboardAdminOpenIds').mockReturnValue(['ou_admin1', 'ou_admin2', 'ou_requester']);
  vi.spyOn(binding, 'readPlatformBinding').mockReturnValue(null);
  vi.spyOn(client, 'sendUserMessage').mockResolvedValue('om_notice');
  vi.spyOn(client, 'getCachedChatName').mockReturnValue(undefined);
  vi.spyOn(client, 'getChatNameAndMode').mockResolvedValue({ name: null, mode: 'group' } as any);
  __testOnly_resetAdminNotices();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const fullContext: OutOfRangeContext = {
  chatId: 'oc_demo_chat',
  chatType: 'group',
  chatName: 'AI 编程协作群',
  messageId: 'om_demo_msg',
  rootMessageId: 'om_demo_root',
  threadId: 'omt_demo_topic',
  reason: 'subscribe_doc',
  provider: 'lark-cli',
  scopes: ['im:message:readonly', 'docx:document:write'],
};

function cardMarkdown(callIndex = 0): { title: string; markdown: string } {
  const call = vi.mocked(client.sendUserMessage).mock.calls[callIndex]!;
  const card = JSON.parse(call[2] as string);
  expect(card.schema).toBe('2.0');
  expect(card.header.template).toBe('orange');
  return { title: card.header.title.content, markdown: card.body.elements[0].content };
}

describe('outOfRangeEscalation', () => {
  it('shares concurrent admin notices and sends again after one hour', async () => {
    let finish!: (id: string) => void;
    vi.mocked(client.sendUserMessage).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const first = outOfRangeEscalation(appId, 'ou_requester').notifyAdmins();
    const second = outOfRangeEscalation(appId, 'ou_requester').notifyAdmins();
    expect(client.sendUserMessage).toHaveBeenCalledTimes(1);
    finish('om_notice');
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(client.sendUserMessage).toHaveBeenCalledTimes(2);
    expect(vi.mocked(client.sendUserMessage).mock.calls.map(call => call[1])).toEqual(['ou_admin1', 'ou_admin2']);
    // The admin notice now carries source AppLinks only; it must never carry
    // an authorization URL/token from the delivery flow.
    expect(vi.mocked(client.sendUserMessage).mock.calls[0][3]).toBe('interactive');
    const firstCard = cardMarkdown(0).markdown;
    expect(firstCard).not.toMatch(/oauth|token=|secret|authUrl/i);
    vi.advanceTimersByTime(59 * 60_000);
    expect(await outOfRangeEscalation(appId, 'ou_requester').notifyAdmins()).toBe(true);
    expect(client.sendUserMessage).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(60_000);
    expect(await outOfRangeEscalation(appId, 'ou_requester').notifyAdmins()).toBe(true);
    expect(client.sendUserMessage).toHaveBeenCalledTimes(4);
  });

  it('falls back to a text notice with the link when the card send fails', async () => {
    // Deterministic Feishu card content rejection (230099) and any other card
    // failure alike: the plain-text transport must still reach every admin.
    vi.mocked(client.sendUserMessage).mockImplementation(async (_app, _to, content, msgType) => {
      if (msgType === 'interactive') {
        throw Object.assign(new Error('card content rejected'), { code: 230099 });
      }
      return 'om_text';
    });
    const told = await outOfRangeEscalation(appId, 'ou_requester', undefined, {
      chatId: 'oc_demo_chat', chatType: 'group', reason: 'login',
    }).notifyAdmins();
    expect(told).toBe(true);
    const calls = vi.mocked(client.sendUserMessage).mock.calls;
    // admin1: card rejected -> text fallback; admin2: card rejected -> text fallback.
    expect(calls.map(c => c[3])).toEqual(['interactive', 'text', 'interactive', 'text']);
    const textCall = calls[1]!;
    expect(textCall[3]).toBe('text');
    expect(textCall[2]).toContain('https://applink.feishu.cn/client/chat/open?openChatId=oc_demo_chat');
  });

  it('retries after all admin sends failed', async () => {
    vi.mocked(client.sendUserMessage).mockRejectedValue(new Error('unavailable'));
    expect(await outOfRangeEscalation(appId, 'ou_requester').notifyAdmins()).toBe(false);
    vi.mocked(client.sendUserMessage).mockResolvedValue('om_notice');
    expect(await outOfRangeEscalation(appId, 'ou_requester').notifyAdmins()).toBe(true);
    // Each of the two admins attempts card + text on the failed round, then a
    // successful card per admin on the retry round.
    expect(client.sendUserMessage).toHaveBeenCalledTimes(6);
  });

  it('stops sending to further admins when the request expires during a send', async () => {
    let current = true;
    let finish!: (id: string) => void;
    vi.mocked(client.sendUserMessage).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const sending = outOfRangeEscalation(appId, 'ou_requester', () => current).notifyAdmins();
    current = false;
    finish('om_notice');
    expect(await sending).toBe(true);
    expect(client.sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it('does not fall back to text after the egress fence cancels the card write', async () => {
    let current = true;
    vi.mocked(client.sendUserMessage).mockImplementationOnce(async (...args: any[]) => {
      current = false;
      await args[6]?.beforeWrite?.();
      return 'om_notice';
    });
    expect(await outOfRangeEscalation(appId, 'ou_requester', () => current).notifyAdmins()).toBe(false);
    expect(client.sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it('uses the person union_id and stops a relay invalidated during lookup', async () => {
    vi.mocked(binding.readPlatformBinding).mockReturnValue({ platformUrl: 'https://platform.example.test', machineToken: 'mt-test', machineId: 'm-test' } as any);
    let current = true;
    const lookup = vi.spyOn(identity, 'platformUnionIdFor').mockResolvedValue('on_requester');
    const send = vi.spyOn(relay, 'relayAuthLinkViaPlatform').mockImplementation(async (_, opts) => opts?.isCurrent?.() === false ? 'unavailable' : 'sent');
    const escalation = outOfRangeEscalation(appId, 'ou_requester', () => current);
    expect(await escalation.relayViaPlatform!('authorization text')).toBe('sent');
    expect(send).toHaveBeenCalledExactlyOnceWith({ unionId: 'on_requester', appId, text: 'authorization text' }, { isCurrent: expect.any(Function) });
    lookup.mockImplementationOnce(async () => { current = false; return 'on_requester'; });
    expect(await escalation.relayViaPlatform!('expired text')).toBe('unavailable');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('checks the request again when an admin send leaves the egress queue', async () => {
    let current = true;
    vi.mocked(client.sendUserMessage).mockImplementationOnce(async (...args: any[]) => {
      current = false;
      await args[6]?.beforeWrite?.();
      return 'om_notice';
    });
    expect(await outOfRangeEscalation(appId, 'ou_requester', () => current).notifyAdmins()).toBe(false);
    expect(client.sendUserMessage).toHaveBeenCalledTimes(1);
  });
});

describe('admin notice context rendering', () => {
  it('renders the full group/topic/message/scope context in card and text', () => {
    const rendered = renderAdminOutOfRangeNotice(appId, 'ou_requester', 'Test bot', fullContext, 'zh');
    const card = JSON.parse(rendered.card);
    const markdown = card.body.elements[0].content as string;
    expect(markdown).toContain('omt_demo_topic');
    expect(markdown).toContain('client/thread/open');
    expect(markdown).toContain('open_chat_id=oc_demo_chat');
    expect(markdown).toContain('open_thread_id=omt_demo_topic');
    expect(markdown).toContain('AI 编程协作群');
    expect(markdown).toContain('om_demo_msg');
    expect(markdown).toContain('om_demo_root');
    expect(markdown).toContain('im:message:readonly');
    expect(markdown).toContain('docx:document:write');
    expect(markdown).toContain('lark-cli');
    expect(markdown).toContain(t('auth_link.admin_reason_subscribe_doc', undefined, 'zh'));
    expect(markdown).toContain('<at id=ou_requester></at>');
    expect(card.header.title.content).toContain('Test bot');

    // The plain-text fallback carries the bare clickable topic AppLink and the
    // text-message mention syntax (not the card `<at id=>` form).
    expect(rendered.text).toContain('https://applink.feishu.cn/client/thread/open');
    expect(rendered.text).toContain('<at user_id="ou_requester"></at>');
    expect(rendered.text).toContain('om_demo_msg');
    expect(rendered.text).not.toContain('<at id=');
  });

  it('builds a chat-only AppLink when no native topic id is known', () => {
    const rendered = renderAdminOutOfRangeNotice(appId, 'ou_requester', 'Test bot', {
      chatId: 'oc_demo_chat', chatType: 'group', messageId: 'om_demo_msg',
      reason: 'resource_attachment', scopes: ['im:resource'],
    }, 'zh');
    expect(rendered.card).toContain('client/chat/open?openChatId=oc_demo_chat');
    expect(rendered.card).not.toContain('client/thread/open');
    expect(rendered.text).toContain('查看原群聊：https://applink.feishu.cn/client/chat/open?openChatId=oc_demo_chat');
    expect(rendered.card).toContain('im:resource');
    expect(rendered.card).toContain(t('auth_link.admin_reason_resource_attachment', undefined, 'zh'));
  });

  it('degrades to an unknown-source notice with no context (backward compatible)', () => {
    const rendered = renderAdminOutOfRangeNotice(appId, 'ou_requester', 'Test bot', undefined, 'zh');
    expect(() => JSON.parse(rendered.card)).not.toThrow();
    expect(rendered.card).not.toContain('applink.');
    expect(rendered.text).toContain(t('auth_link.admin_notice_source_unknown', undefined, 'zh'));
    expect(rendered.text).toContain('Test bot');
    expect(rendered.text).toContain('ou_requester');
  });

  it('uses the Lark applink host for a lark-brand bot', () => {
    vi.mocked(registry.getBot).mockReturnValue({ config: { larkAppId: appId, name: 'Test bot', brand: 'lark' } } as any);
    const rendered = renderAdminOutOfRangeNotice(appId, 'ou_requester', 'Test bot', {
      chatId: 'oc_demo_chat', chatType: 'group',
    }, 'en');
    expect(rendered.brand).toBe('lark');
    expect(rendered.card).toContain('https://applink.larksuite.com/client/chat/open');
    expect(rendered.text).toContain('https://applink.larksuite.com/client/chat/open');
    expect(rendered.card).not.toContain('applink.feishu.cn');
  });

  it('never renders URLs, tokens, secrets or invalid identifiers from context', () => {
    const malicious: OutOfRangeContext = {
      // Group name carries a phishing URL + markdown/mention injection.
      chatName: '群聊 [x](https://evil.example/auth?token=leaked-secret) <at user_id="ou_admin1"></at>',
      // Invalid / synthetic chat and message ids must not become links.
      chatId: 'doc:some-doc',
      messageId: 'msg_001',
      rootMessageId: 'omt_not_a_root',
      threadId: 'omt_ok_topic',
      reason: 'https://evil.example/oauth?secret=1',
      provider: 'bad provider!',
      scopes: ['im:message:readonly', 'https://evil.example/token', 'im:resource'],
    };
    const sanitized = sanitizeOutOfRangeContext(malicious);
    expect(sanitized.chatId).toBeUndefined();
    expect(sanitized.messageId).toBeUndefined();
    expect(sanitized.rootMessageId).toBeUndefined();
    expect(sanitized.threadId).toBe('omt_ok_topic');
    expect(sanitized.reason).toBe('generic');
    expect(sanitized.provider).toBeUndefined();
    expect(sanitized.scopes).toEqual(['im:message:readonly', 'im:resource']);
    expect(sanitized.chatName).not.toContain('http');
    expect(sanitized.chatName).not.toContain('[');
    expect(sanitized.chatName).not.toContain('<at');

    const rendered = renderAdminOutOfRangeNotice(appId, 'ou_requester', 'Test bot', malicious, 'zh');
    const combined = rendered.card + rendered.text;
    expect(combined).not.toContain('evil.example');
    expect(combined).not.toContain('token=');
    expect(combined).not.toContain('secret');
    expect(combined).not.toContain('leaked');
    expect(combined).not.toContain('ou_admin1');
    // The valid topic id still yields a legitimate AppLink.
    expect(rendered.card).toContain('omt_ok_topic');
  });

  it('does not build a group link for a p2p source chat', () => {
    const rendered = renderAdminOutOfRangeNotice(appId, 'ou_requester', 'Test bot', {
      chatId: 'oc_dm_chat', chatType: 'p2p', messageId: 'om_dm_msg',
    }, 'zh');
    expect(rendered.card).not.toContain('client/chat/open');
    expect(rendered.card).toContain(t('auth_link.admin_notice_source_p2p', undefined, 'zh'));
    expect(rendered.text).toContain('om_dm_msg');
  });

  it('resolves the chat name from cache or a best-effort chat lookup', async () => {
    const context: OutOfRangeContext = { chatId: 'oc_demo_chat', chatType: 'group', reason: 'login' };

    vi.mocked(client.getCachedChatName).mockReturnValue('缓存群名');
    await outOfRangeEscalation(appId, 'ou_requester', undefined, context).notifyAdmins();
    expect(client.getChatNameAndMode).not.toHaveBeenCalled();
    expect(cardMarkdown(0).markdown).toContain('缓存群名');

    vi.mocked(client.getCachedChatName).mockReturnValue(undefined);
    vi.mocked(client.getChatNameAndMode).mockResolvedValue({ name: 'API 群名', mode: 'group' } as any);
    vi.mocked(client.sendUserMessage).mockClear();
    vi.mocked(client.getChatNameAndMode).mockClear();
    __testOnly_resetAdminNotices();
    await outOfRangeEscalation(appId, 'ou_requester', undefined, context).notifyAdmins();
    expect(client.getChatNameAndMode).toHaveBeenCalledWith(appId, 'oc_demo_chat');
    expect(cardMarkdown(0).markdown).toContain('API 群名');
  });

  it('does not fetch a chat name for synthetic chat ids', async () => {
    await outOfRangeEscalation(appId, 'ou_requester', undefined, {
      chatId: 'http_async_abc', chatType: 'group',
    }).notifyAdmins();
    expect(client.getChatNameAndMode).not.toHaveBeenCalled();
    expect(cardMarkdown(0).markdown).toContain(t('auth_link.admin_notice_source_unknown', undefined, 'zh'));
  });

  it('keeps the 60-minute per-bot/per-person dedup window with context', async () => {
    const context: OutOfRangeContext = { chatId: 'oc_demo_chat', chatType: 'group', reason: 'auth_request' };
    await outOfRangeEscalation(appId, 'ou_requester', undefined, context).notifyAdmins();
    expect(client.sendUserMessage).toHaveBeenCalledTimes(2);
    await outOfRangeEscalation(appId, 'ou_requester', undefined, context).notifyAdmins();
    expect(client.sendUserMessage).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(ADMIN_NOTICE_MS);
    await outOfRangeEscalation(appId, 'ou_requester', undefined, context).notifyAdmins();
    expect(client.sendUserMessage).toHaveBeenCalledTimes(4);
  });
});
