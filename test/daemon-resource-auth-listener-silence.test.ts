import { describe, expect, it, vi } from 'vitest';
import { loadDaemonFunction } from './helpers/daemon-function-harness.js';
import {
  isMessageListenerTaskAnchor,
  isSilentMessageListenerSession,
} from '../src/core/message-listener-silence.js';
import { sessionKey } from '../src/core/types.js';

const APP = 'cli_listener_resource';

function loadWrapper(activeSessions: Map<string, unknown>) {
  const suppressed = loadDaemonFunction<(appId: string, anchor: string, silentMessageListener?: boolean) => boolean>(
    'resourceAuthReplySuppressed',
    {
      isMessageListenerTaskAnchor,
      isSilentMessageListenerSession,
      activeSessions,
      sessionKey,
    },
  );
  const offer = vi.fn(async (_input: any) => 'delivered' as const);
  const sessionReply = vi.fn(async () => 'om_reply');
  const wrapper = loadDaemonFunction<
    (input: {
      appId: string;
      senderOpenId?: string;
      chatId: string;
      privateChat: boolean;
      anchor: string;
      silentMessageListener?: boolean;
      kind: 'attachment' | 'audio';
    }) => Promise<string>
  >('offerDaemonResourceDownloadAuthorization', {
    resourceAuthReplySuppressed: suppressed,
    offerResourceDownloadAuthorization: offer,
    sessionReply,
  });
  return { wrapper, offer, sessionReply };
}

const baseInput = {
  appId: APP,
  senderOpenId: 'ou_sender',
  chatId: 'oc_group',
  privateChat: false,
  silentMessageListener: false,
  kind: 'attachment' as const,
};

describe('offerDaemonResourceDownloadAuthorization listener silence', () => {
  it('does not issue or DM an authorization card for a message-listener anchor', async () => {
    const { wrapper, offer } = loadWrapper(new Map());
    const result = await wrapper({ ...baseInput, anchor: `ml:om_source_1` });
    expect(result).toBe('cancelled');
    expect(offer).not.toHaveBeenCalled();
  });

  it('does not issue for a silent listener session bound to a normal anchor', async () => {
    const anchor = 'om_normal_root';
    const sessions = new Map([
      [sessionKey(anchor, APP), { session: { messageListenerRun: { sourceMessageId: 'om_x', replyMode: 'none' } } }],
    ]);
    const { wrapper, offer } = loadWrapper(sessions);
    const result = await wrapper({ ...baseInput, anchor });
    expect(result).toBe('cancelled');
    expect(offer).not.toHaveBeenCalled();
  });

  it('does not issue for a live silent listener before its session is registered', async () => {
    const { wrapper, offer, sessionReply } = loadWrapper(new Map());
    const result = await wrapper({
      ...baseInput,
      anchor: 'om_live_silent_listener',
      silentMessageListener: true,
    });
    expect(result).toBe('cancelled');
    if (result === 'unavailable') {
      await sessionReply('om_live_silent_listener', 'legacy /login notice');
    }
    expect(offer).not.toHaveBeenCalled();
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('forwards the inline provider-write fence to sessionReply', async () => {
    const { wrapper, offer, sessionReply } = loadWrapper(new Map());
    offer.mockImplementationOnce(async input => {
      expect(input.replyCard).toEqual(expect.any(Function));
      await input.replyCard('{}', async () => undefined);
      return 'delivered';
    });
    const result = await wrapper({ ...baseInput, anchor: 'om_private', privateChat: true });
    expect(result).toBe('delivered');
    expect(sessionReply.mock.calls[0]?.[0]).toBe('om_private');
    expect(sessionReply.mock.calls[0]?.[5]?.beforeWrite).toEqual(expect.any(Function));
  });

  it('forwards explicit bot-sender classification to the authorization core', async () => {
    const { wrapper, offer } = loadWrapper(new Map());
    await wrapper({
      ...baseInput,
      anchor: 'om_bot_sender',
      senderType: 'app',
      senderIsBot: true,
    });
    expect(offer).toHaveBeenCalledOnce();
    expect(offer.mock.calls[0]?.[0]).toMatchObject({
      senderType: 'app',
      senderIsBot: true,
    });
  });

  it('keeps the private card flow for an ordinary group session', async () => {
    const anchor = 'om_normal_root';
    const sessions = new Map([
      [sessionKey(anchor, APP), { session: { chatType: 'group' } }],
    ]);
    const { wrapper, offer } = loadWrapper(sessions);
    const result = await wrapper({ ...baseInput, anchor });
    expect(result).toBe('delivered');
    expect(offer).toHaveBeenCalledOnce();
    expect(offer.mock.calls[0]?.[0]).toMatchObject({
      appId: APP,
      chatId: 'oc_group',
      privateChat: false,
    });
  });
});

// 源码结构护栏(K2)：tryDispatchSuperAgentInbound 埋在 daemon 闭包中，没有可导入
// seam；这里切出真实函数，断言附件授权上下文携带话题锚点。
describe('super-agent attachment authorization anchors', () => {
  it('forwards message/root/topic ids to the authorization offer', async () => {
    const offer = vi.fn(async (_input: unknown) => 'delivered' as const);
    const tryHandleInbound = vi.fn(async (inbound: { resolveAttachments?: () => Promise<unknown> }) => {
      await inbound.resolveAttachments?.();
      return { handled: true };
    });
    const fn = loadDaemonFunction<
      (ctx: Record<string, unknown>, input: Record<string, unknown>) => Promise<boolean>
    >('tryDispatchSuperAgentInbound', {
      activeSuperAgentService: { tryHandleInbound },
      formatAttachmentsHint: vi.fn(() => ''),
      resolveAssistantSpawn: vi.fn(() => ({ kind: 'other' })),
      downloadResources: vi.fn(async () => ({ needLogin: true, attachments: [] })),
      offerDaemonResourceDownloadAuthorization: offer,
      crossChatFollowUpIsCurrent: vi.fn(() => true),
      markIngressAdmitted: vi.fn(),
      logger: { warn: vi.fn() },
    });

    const handled = await fn({}, {
      larkAppId: APP,
      chatId: 'oc_group',
      chatType: 'group',
      scope: 'thread',
      messageId: 'om_super_msg',
      rootId: 'om_super_root',
      threadId: 'omt_super_topic',
      text: 'see attachment',
      senderOpenId: 'ou_sender',
      resources: [{ file_key: 'file_v1' }],
    });

    expect(handled).toBe(true);
    expect(offer).toHaveBeenCalledOnce();
    expect(offer.mock.calls[0]?.[0]).toMatchObject({
      chatId: 'oc_group',
      messageId: 'om_super_msg',
      rootMessageId: 'om_super_root',
      threadId: 'omt_super_topic',
      kind: 'attachment',
    });
  });
});
