import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sendSubstituteOwnerFinal, substituteOwnerTextRequestBytes, substituteOwnerTextRequestExceedsLimit, SubstituteOwnerSendError } from '../src/core/substitute-owner-reply.js';
import { PLUGIN_IM_USER_BRIDGE_REQUEST_MAX_BYTES } from '../src/core/plugins/im-user-bridge/protocol.js';
import type { ImUserBridgeGateway } from '../src/core/plugins/im-user-bridge/gateway.js';
import { OutputDeliveryJournal, type OutputProviderEffectHooks } from '../src/services/output-delivery-journal.js';
import { outputSnapshot } from '../src/services/universal-output-handoff.js';

function gatewayWith(send: ReturnType<typeof vi.fn>, reachesSend = true): ImUserBridgeGateway {
  return {
    send: async (...args: any[]) => {
      if (reachesSend) await args[2]?.beforeSend?.();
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

  it('forwards a reply.md attachment through the same owner idempotency boundary', async () => {
    const send = vi.fn().mockResolvedValue({
      ok: true, status: 200, pluginId: 'generic_lark_bridge',
      result: { ok: true, platform: 'lark', messageId: 'om_owner_file' },
    });
    const dataBase64 = Buffer.from('attachment-body').toString('base64');
    await sendSubstituteOwnerFinal({
      ...base,
      bot,
      target: { mode: 'thread', rootMessageId: 'om_root' },
      text: 'reply.md',
      attachments: [{ kind: 'file', name: 'reply.md', mimeType: 'text/markdown', dataBase64, size: 16 }],
      gateway: gatewayWith(send),
    });
    expect(send.mock.calls[0][1]).toMatchObject({
      text: expect.stringContaining('reply.md'),
      clientRequestId: 'stable-final-key',
      attachments: [{ kind: 'file', name: 'reply.md', mimeType: 'text/markdown', dataBase64, size: 16 }],
    });
  });

  it('sizes the exact text envelope, including signature, before selecting file fallback', () => {
    const input = { ...base, bot, target: { mode: 'quote' as const, rootMessageId: 'om_root' } };
    const payloadOverhead = substituteOwnerTextRequestBytes({ ...input, text: 'x' }) - 1;
    const atLimit = PLUGIN_IM_USER_BRIDGE_REQUEST_MAX_BYTES - payloadOverhead;
    expect(substituteOwnerTextRequestBytes({ ...input, text: 'x'.repeat(atLimit) }))
      .toBe(PLUGIN_IM_USER_BRIDGE_REQUEST_MAX_BYTES);
    expect(substituteOwnerTextRequestExceedsLimit({ ...input, text: 'x'.repeat(atLimit) })).toBe(false);
    expect(substituteOwnerTextRequestExceedsLimit({ ...input, text: 'x'.repeat(atLimit + 1) })).toBe(true);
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
      gateway: gatewayWith(send, false),
      effectHooks,
    });
    await expect(promise).rejects.toMatchObject({
      name: 'SubstituteOwnerSendError',
      code: 'bridge_not_ready',
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(effectHooks.providerRequestStarted).not.toHaveBeenCalled();
    expect(effectHooks.providerRequestNotDelivered).toHaveBeenCalledTimes(1);
  });

  it('keeps an upstream 503 uncertain so journal recovery cannot send a duplicate', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'botmux-substitute-owner-journal-'));
    const journal = new OutputDeliveryJournal(directory, 'cli_test');
    try {
      const output = {
        type: 'final_output' as const,
        sessionId: 'session-1', turnId: 'om_owner_turn', lastUuid: 'owner-final-uuid', content: 'answer',
      };
      const record = journal.accept(outputSnapshot('cli_test', output), {
        kind: 'im', context: {} as any, chatId: 'oc_chat', chatType: 'group',
      });
      expect(journal.claim(record.id, 'owner')).toBe(true);
      const send = vi.fn()
        .mockResolvedValueOnce({ ok: false, status: 503, code: 'plugin_im_user_bridge_http_status:503', message: 'upstream unavailable', providerAttempted: true })
        .mockResolvedValueOnce({ ok: true, status: 200, pluginId: 'generic_lark_bridge', result: { ok: true, platform: 'lark', messageId: 'om_duplicate' } });
      const gateway = gatewayWith(send);
      const dispatch = (effectHooks: OutputProviderEffectHooks) => sendSubstituteOwnerFinal({
        ...base, bot, target: { mode: 'plain', chatId: 'oc_chat' }, gateway, effectHooks,
      });

      await expect(journal.effect(record.id, 'owner', 'substitute-owner-final', dispatch))
        .rejects.toMatchObject({ name: 'SubstituteOwnerSendError' });
      await expect(journal.effect(record.id, 'owner', 'substitute-owner-final', dispatch))
        .rejects.toThrow('output_effect_unknown');
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      journal.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps a timeout attempt uncertain instead of claiming it was not delivered', async () => {
    const send = vi.fn().mockResolvedValue({
      ok: false, status: 504, code: 'plugin_im_user_bridge_timeout', message: 'timeout', providerAttempted: true,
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
