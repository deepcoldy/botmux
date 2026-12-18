import { describe, expect, it, vi } from 'vitest';
import { sendSubstituteOwnerFinal, SubstituteOwnerSendError } from '../src/core/substitute-owner-reply.js';
import type { ImUserBridgeGateway } from '../src/core/plugins/im-user-bridge/gateway.js';

function gatewayWith(send: ReturnType<typeof vi.fn>): ImUserBridgeGateway {
  return {
    send: async (...args: any[]) => {
      await args[2]?.beforeSend?.();
      return send(...args);
    },
  } as unknown as ImUserBridgeGateway;
}

const bot: any = {
  plugins: ['generic_lark_bridge'],
  steward: { ownerSendSignature: '— steward' },
  substituteMode: { replyAsOwner: true, ownerSendSignature: '— steward' },
};

const base = {
  global: { plugins: [] },
  sessionId: 'session-1',
  chatId: 'oc_chat',
  clientRequestId: 'stable-final-key',
  text: 'answer',
};

describe('substitute owner-identity final delivery', () => {
  it('discovers a generic enabled bridge and appends matching signatures only once', async () => {
    const send = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      pluginId: 'generic_lark_bridge',
      result: { ok: true, platform: 'lark', messageId: 'om_owner' },
    });
    const effectHooks = {
      beforeProviderEffect: vi.fn(),
      providerRequestStarted: vi.fn(),
      providerRequestNotDelivered: vi.fn(),
    };
    const result = await sendSubstituteOwnerFinal({
      ...base,
      bot,
      target: { mode: 'thread', rootMessageId: 'om_root' },
      gateway: gatewayWith(send),
      effectHooks,
    });
    expect(result).toEqual({ messageId: 'om_owner', pluginId: 'generic_lark_bridge' });
    expect(effectHooks.beforeProviderEffect).toHaveBeenCalledTimes(1);
    expect(effectHooks.providerRequestStarted).toHaveBeenCalledTimes(1);
    expect(effectHooks.providerRequestNotDelivered).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith('lark', expect.objectContaining({
      sessionId: 'session-1',
      chatId: 'oc_chat',
      scope: 'thread',
      rootMessageId: 'om_root',
      clientRequestId: 'stable-final-key',
      text: 'answer\n\n— steward',
    }), expect.objectContaining({ enabledPluginIds: ['generic_lark_bridge'] }));
    expect(send.mock.calls[0][1].text.match(/— steward/g)).toHaveLength(1);
  });

  it('maps quote reply mode to the original message', async () => {
    const send = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      pluginId: 'another_bridge',
      result: { ok: true, platform: 'lark', messageId: 'om_quote' },
    });
    await sendSubstituteOwnerFinal({
      ...base,
      bot: { ...bot, substituteMode: { replyAsOwner: true, ownerSendSignature: '— substitute' } },
      text: 'answer\n\n— substitute',
      target: { mode: 'quote', rootMessageId: 'om_trigger' },
      gateway: gatewayWith(send),
    });
    expect(send.mock.calls[0][1]).toMatchObject({ scope: 'chat', replyToMessageId: 'om_trigger' });
    expect(send.mock.calls[0][1].text).toBe('answer\n\n— substitute');
  });

  it('fails closed when no ready bridge can send', async () => {
    const send = vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      code: 'bridge_not_ready',
      message: 'not ready',
      candidates: [],
    });
    const effectHooks = {
      beforeProviderEffect: vi.fn(), providerRequestStarted: vi.fn(), providerRequestNotDelivered: vi.fn(),
    };
    const promise = sendSubstituteOwnerFinal({
      ...base,
      bot,
      target: { mode: 'plain', chatId: 'oc_chat' },
      gateway: gatewayWith(send),
      effectHooks,
    });
    await expect(promise).rejects.toMatchObject({
      name: 'SubstituteOwnerSendError',
      code: 'bridge_not_ready',
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(effectHooks.providerRequestNotDelivered).toHaveBeenCalledTimes(1);
  });

  it('keeps a timeout attempt uncertain instead of claiming it was not delivered', async () => {
    const send = vi.fn().mockResolvedValue({
      ok: false, status: 504, code: 'plugin_im_user_bridge_timeout', message: 'timeout',
    });
    const effectHooks = {
      beforeProviderEffect: vi.fn(), providerRequestStarted: vi.fn(), providerRequestNotDelivered: vi.fn(),
    };
    await expect(sendSubstituteOwnerFinal({
      ...base,
      bot,
      target: { mode: 'plain', chatId: 'oc_chat' },
      gateway: gatewayWith(send),
      effectHooks,
    })).rejects.toMatchObject({ code: 'plugin_im_user_bridge_timeout' });
    expect(effectHooks.providerRequestStarted).toHaveBeenCalledTimes(1);
    expect(effectHooks.providerRequestNotDelivered).not.toHaveBeenCalled();
  });

  it('cannot be used when replyAsOwner is off', async () => {
    const send = vi.fn();
    await expect(sendSubstituteOwnerFinal({
      ...base,
      bot: { ...bot, substituteMode: { replyAsOwner: false } },
      target: { mode: 'plain', chatId: 'oc_chat' },
      gateway: gatewayWith(send),
    })).rejects.toBeInstanceOf(SubstituteOwnerSendError);
    expect(send).not.toHaveBeenCalled();
  });
});
