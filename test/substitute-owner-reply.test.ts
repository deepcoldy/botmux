import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sendSubstituteOwnerFinal, substituteOwnerTextRequestBytes, substituteOwnerTextRequestExceedsLimit, SubstituteOwnerSendError } from '../src/core/substitute-owner-reply.js';
import { PLUGIN_IM_USER_BRIDGE_REQUEST_MAX_BYTES } from '../src/core/plugins/im-user-bridge/protocol.js';
import type { ImUserBridgeGateway } from '../src/core/plugins/im-user-bridge/gateway.js';
import { OutputDeliveryJournal, type OutputProviderEffectHooks } from '../src/services/output-delivery-journal.js';
import { outputSnapshot } from '../src/services/universal-output-handoff.js';
import * as stateStore from '../src/services/personal-substitute-state-store.js';
import { isPersonalSubstituteOwnerMessage, isPersonalSubstituteOwnerOutboundEcho } from '../src/services/personal-substitute-state-store.js';

function gatewayWith(send: ReturnType<typeof vi.fn>, reachesSend = true): ImUserBridgeGateway {
  return {
    send: async (...args: any[]) => {
      if (reachesSend) await args[2]?.beforeSend?.(new AbortController().signal);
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
    expect(effectHooks.providerRequestStarted.mock.calls[0]?.[0]).toBeUndefined();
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

  it('enforces the machine-wide target for legacy and personal owner turns', async () => {
    const send = vi.fn().mockResolvedValue({
      ok: true, status: 200, pluginId: 'generic_lark_bridge', result: { ok: true, platform: 'lark', messageId: 'om_owner' },
    });
    const global = { plugins: [], personalSubstitute: { enabled: true as const, targetBotAppId: 'cli_target' } };
    await expect(sendSubstituteOwnerFinal({
      ...base,
      bot: { ...bot, larkAppId: 'cli_other' },
      global,
      target: { mode: 'plain', chatId: 'oc_chat' },
      gateway: gatewayWith(send),
    })).rejects.toMatchObject({ code: 'not_enabled' });
    expect(send).not.toHaveBeenCalled();

    await sendSubstituteOwnerFinal({
      ...base,
      bot: { ...bot, larkAppId: 'cli_target', substituteMode: { replyAsOwner: false } },
      global: { ...global, personalSubstitute: { ...global.personalSubstitute, ownerSendSignature: '— new config' } },
      ownerPolicy: { personal: true, ownerSendSignature: '— frozen personal' },
      target: { mode: 'plain', chatId: 'oc_chat' },
      gateway: gatewayWith(send),
    });
    expect(send.mock.calls[0][1].text).toBe('answer\n\n— frozen personal');
  });

  it('rejects a native-group turn without frozen prefix proof before platform grant', async () => {
    const owner = { openId: 'ou_owner', unionId: 'on_owner' };
    const requestGrant = vi.fn();
    const post = vi.fn();
    await expect(sendSubstituteOwnerFinal({
      ...base,
      bot: { ...bot, larkAppId: 'cli_target' },
      global: {
        plugins: [],
        personalSubstitute: {
          enabled: true, targetBotAppId: 'cli_target', transport: 'platform', targets: [owner],
        },
      },
      ownerPolicy: {
        personal: true,
        transport: 'platform',
        personalOwner: owner,
        personalBridge: {
          providerChatId: 'oc_chat',
          source: {
            chatType: 'group', chatMode: 'group', messageId: 'om_native',
            internal: true, nativeGroup: true,
          },
        },
      },
      target: { mode: 'quote', rootMessageId: 'om_native' },
      platform: { requestGrant, post },
    })).rejects.toMatchObject({ code: 'inbound_changed' });
    expect(requestGrant).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('rejects a legacy generic plugin group turn without prefix proof before gateway send', async () => {
    const owner = { openId: 'ou_owner', unionId: 'on_owner' };
    const send = vi.fn();
    await expect(sendSubstituteOwnerFinal({
      ...base,
      bot: { ...bot, larkAppId: 'cli_target' },
      global: {
        plugins: [],
        personalSubstitute: {
          enabled: true, targetBotAppId: 'cli_target', transport: 'plugin', targets: [owner],
          groupRequirePrefix: false,
        },
      },
      ownerPolicy: {
        personal: true,
        transport: 'plugin',
        personalOwner: owner,
        personalBridge: {
          providerChatId: 'oc_chat',
          source: { chatType: 'group', chatMode: 'group', messageId: 'om_legacy', internal: true },
        },
      },
      target: { mode: 'quote', rootMessageId: 'om_legacy' },
      gateway: gatewayWith(send),
    })).rejects.toMatchObject({ code: 'inbound_changed' });
    expect(send).not.toHaveBeenCalled();
  });

  it('enforces live external access for generic plugin groups with frozen prefix proof', async () => {
    const owner = { openId: 'ou_owner', unionId: 'on_owner' };
    const send = vi.fn().mockResolvedValue({
      ok: true, status: 200, pluginId: 'generic_lark_bridge',
      result: { ok: true, platform: 'lark', messageId: 'om_external_owner' },
    });
    const personalSubstitute = {
      enabled: true, targetBotAppId: 'cli_target', transport: 'plugin' as const,
      targets: [owner], allowExternal: true,
    };
    const input = {
      ...base,
      bot: { ...bot, larkAppId: 'cli_target' },
      global: { plugins: [], personalSubstitute },
      ownerPolicy: {
        personal: true as const, transport: 'plugin' as const, personalOwner: owner,
        personalBridge: {
          providerChatId: 'oc_chat',
          source: {
            chatType: 'group' as const, chatMode: 'group' as const, messageId: 'om_external',
            external: true, prefixedRequest: true as const, externalPrefixedRequest: true as const,
          },
        },
      },
      target: { mode: 'quote' as const, rootMessageId: 'om_external' },
      gateway: gatewayWith(send),
    };
    await expect(sendSubstituteOwnerFinal({
      ...input,
      global: { plugins: [], personalSubstitute: { ...personalSubstitute, allowExternal: false } },
    })).rejects.toMatchObject({ code: 'external_disabled' });
    expect(send).not.toHaveBeenCalled();

    await expect(sendSubstituteOwnerFinal(input)).resolves.toMatchObject({ messageId: 'om_external_owner' });
    expect(send).toHaveBeenCalledOnce();
  });

  it('uses the fixed personal default, never the steward signature, and preserves explicit empty', async () => {
    const send = vi.fn().mockResolvedValue({
      ok: true, status: 200, pluginId: 'generic_lark_bridge', result: { ok: true, platform: 'lark', messageId: '70001' },
    });
    const personalBase = {
      ...base,
      bot: { ...bot, larkAppId: 'cli_target', steward: { ownerSendSignature: '— steward must not leak' } },
      global: { plugins: [], personalSubstitute: { enabled: true, targetBotAppId: 'cli_target' } },
      target: { mode: 'quote' as const, rootMessageId: '70000' },
      gateway: gatewayWith(send),
    };
    await sendSubstituteOwnerFinal({ ...personalBase, ownerPolicy: { personal: true } });
    expect(send.mock.calls[0][1].text).toBe('answer\n\n本条消息由AI回答');
    await sendSubstituteOwnerFinal({ ...personalBase, ownerPolicy: { personal: true, ownerSendSignature: '' } });
    expect(send.mock.calls[1][1].text).toBe('answer');
  });

  it('recognizes an unsigned answer that comes back before the plugin returns its ID', async () => {
    const owner = { openId: 'ou_owner', unionId: 'on_owner' };
    const isEcho = (text: string, from = 'ou_owner') => isPersonalSubstituteOwnerOutboundEcho('cli_echo', {
      message_type: 'text', chat_id: 'oc_chat', content: JSON.stringify({ text }), create_time: String(Date.now()),
    }, { sender_type: 'user', sender_id: { open_id: from } });
    const answer = (clientRequestId: string, text: string, outcome: Record<string, unknown>) => {
      const during: boolean[] = [];
      const send = vi.fn(async () => {
        during.push(isEcho(text), isEcho(`${text} too`), isEcho(text, 'ou_other'));
        return outcome;
      });
      return sendSubstituteOwnerFinal({
        ...base, bot: { ...bot, larkAppId: 'cli_echo' }, text, clientRequestId,
        global: { plugins: [], personalSubstitute: { enabled: true, targetBotAppId: 'cli_echo', transport: 'plugin' as const, targets: [owner] } },
        ownerPolicy: { personal: true, transport: 'plugin', personalOwner: owner, ownerSendSignature: '' },
        target: { mode: 'quote', rootMessageId: 'om_question' }, gateway: gatewayWith(send),
      }).then(() => during, () => during);
    };
    await expect(answer('echo-sent', '/ai answers questions', {
      ok: true, status: 200, pluginId: 'generic_lark_bridge', result: { ok: true, platform: 'lark', messageId: 'om_answer' },
    })).resolves.toEqual([true, false, false]);
    // Once the provider may have accepted the body, keep the evidence on failure.
    await expect(answer('echo-uncertain', '/ai perhaps left', {
      ok: false, code: 'plugin_im_user_bridge_timeout', providerAttempted: true,
    })).resolves.toEqual([true, false, false]);
    expect(isEcho('/ai perhaps left')).toBe(true);
    // The owner may still type what was never sent.
    await expect(answer('echo-unsent', '/ai never left', { ok: false, code: 'no_provider', providerAttempted: false }))
      .resolves.toEqual([true, false, false]);
    expect(isEcho('/ai never left')).toBe(false);
  });

  it.each(['commit', 'note'] as const)('blocks the provider when unsigned echo evidence fails at %s', async fault => {
    const appId = `cli_echo_evidence_${fault}`;
    const owner = { openId: 'ou_owner', unionId: 'on_owner' };
    const text = `/ai unsent because ${fault}`;
    const send = vi.fn();
    const note = vi.spyOn(stateStore, 'notePersonalSubstituteOwnerOutbound');
    const commit = vi.spyOn(stateStore, 'commitPersonalSubstituteOwnerOutbound');
    if (fault === 'note') note.mockImplementationOnce(() => { throw new Error('fixture note failure'); });
    else commit.mockReturnValueOnce(false);
    const effectHooks = {
      beforeProviderEffect: vi.fn(), providerRequestStarted: vi.fn(), providerRequestNotDelivered: vi.fn(),
    };
    try {
      await expect(sendSubstituteOwnerFinal({
        ...base, bot: { ...bot, larkAppId: appId }, text, clientRequestId: `echo-evidence-${fault}`,
        global: { plugins: [], personalSubstitute: { enabled: true, targetBotAppId: appId, transport: 'plugin' as const, targets: [owner] } },
        ownerPolicy: { personal: true, transport: 'plugin', personalOwner: owner, ownerSendSignature: '' },
        target: { mode: 'quote', rootMessageId: 'om_question' }, gateway: gatewayWith(send), effectHooks,
      })).rejects.toMatchObject({ code: 'local_journal_unavailable' });
      expect(send).not.toHaveBeenCalled();
      expect(effectHooks.providerRequestNotDelivered).toHaveBeenCalledOnce();
      expect(isPersonalSubstituteOwnerOutboundEcho(appId, {
        message_type: 'text', chat_id: 'oc_chat', content: JSON.stringify({ text }), create_time: String(Date.now()),
      }, { sender_type: 'user', sender_id: { open_id: owner.openId, union_id: owner.unionId } })).toBe(false);
    } finally {
      note.mockRestore();
      commit.mockRestore();
    }
  });

  it('rolls back unsigned echo evidence when the pre-send authority fence throws', async () => {
    const appId = 'cli_echo_pre_fence';
    const owner = { openId: 'ou_owner', unionId: 'on_owner' };
    const text = '/ai rejected before the provider';
    let providerCalls = 0;
    const gateway = {
      send: async (_platform: string, _payload: unknown, options: any) => {
        await options.beforeSend();
        providerCalls += 1;
        return { ok: true, status: 200, pluginId: 'generic_lark_bridge', result: { ok: true, platform: 'lark', messageId: 'om_unexpected' } };
      },
    } as unknown as ImUserBridgeGateway;
    const effectHooks = {
      beforeProviderEffect: vi.fn(), providerRequestStarted: vi.fn(), providerRequestNotDelivered: vi.fn(),
    };
    await expect(sendSubstituteOwnerFinal({
      ...base, bot: { ...bot, larkAppId: appId }, text, clientRequestId: 'echo-pre-fence',
      global: { plugins: [], personalSubstitute: { enabled: true, targetBotAppId: appId, transport: 'plugin' as const, targets: [owner] } },
      ownerPolicy: { personal: true, transport: 'plugin', personalOwner: owner, ownerSendSignature: '' },
      target: { mode: 'quote', rootMessageId: 'om_question' }, gateway, effectHooks,
      assertCurrent: () => { throw new Error('stale session'); },
    })).rejects.toMatchObject({ code: 'session_not_current' });
    expect(providerCalls).toBe(0);
    expect(effectHooks.providerRequestNotDelivered).toHaveBeenCalledOnce();
    expect(isPersonalSubstituteOwnerOutboundEcho(appId, {
      message_type: 'text', chat_id: 'oc_chat', content: JSON.stringify({ text }), create_time: String(Date.now()),
    }, { sender_type: 'user', sender_id: { open_id: owner.openId, union_id: owner.unionId } })).toBe(false);
  });

  it('keeps unsigned echo evidence when the gateway fails after the authority fence', async () => {
    const appId = 'cli_echo_post_fence';
    const owner = { openId: 'ou_owner', unionId: 'on_owner' };
    const text = '/ai provider outcome unknown';
    const gateway = {
      send: async (_platform: string, _payload: unknown, options: any) => {
        await options.beforeSend();
        throw new Error('provider outcome unknown');
      },
    } as unknown as ImUserBridgeGateway;
    const effectHooks = {
      beforeProviderEffect: vi.fn(), providerRequestStarted: vi.fn(), providerRequestNotDelivered: vi.fn(),
    };
    await expect(sendSubstituteOwnerFinal({
      ...base, bot: { ...bot, larkAppId: appId }, text, clientRequestId: 'echo-post-fence',
      global: { plugins: [], personalSubstitute: { enabled: true, targetBotAppId: appId, transport: 'plugin' as const, targets: [owner] } },
      ownerPolicy: { personal: true, transport: 'plugin', personalOwner: owner, ownerSendSignature: '' },
      target: { mode: 'quote', rootMessageId: 'om_question' }, gateway, effectHooks,
    })).rejects.toThrow('provider outcome unknown');
    expect(effectHooks.providerRequestStarted).toHaveBeenCalledOnce();
    expect(effectHooks.providerRequestNotDelivered).not.toHaveBeenCalled();
    expect(isPersonalSubstituteOwnerOutboundEcho(appId, {
      message_type: 'text', chat_id: 'oc_chat', content: JSON.stringify({ text }), create_time: String(Date.now()),
    }, { sender_type: 'user', sender_id: { open_id: owner.openId, union_id: owner.unionId } })).toBe(true);
  });

  it('fails a frozen personal turn closed when its global target is removed or switched', async () => {
    const send = vi.fn();
    for (const personalSubstitute of [
      { enabled: false, targetBotAppId: 'cli_target' },
      { enabled: true, targetBotAppId: 'cli_new' },
    ]) {
      await expect(sendSubstituteOwnerFinal({
        ...base,
        bot: { ...bot, larkAppId: 'cli_target' },
        global: { plugins: [], personalSubstitute },
        ownerPolicy: { personal: true },
        target: { mode: 'plain', chatId: 'oc_chat' },
        gateway: gatewayWith(send),
      })).rejects.toMatchObject({ code: 'not_enabled' });
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('rechecks the live global target at the last provider-effect fence', async () => {
    let global = { plugins: [], personalSubstitute: { enabled: true, targetBotAppId: 'cli_target' } };
    const effectHooks = {
      beforeProviderEffect: vi.fn(), providerRequestStarted: vi.fn(), providerRequestNotDelivered: vi.fn(),
    };
    const gateway = {
      send: async (_platform: string, _request: unknown, options: any) => {
        global = { ...global, personalSubstitute: { enabled: true, targetBotAppId: 'cli_other' } };
        await options.beforeSend();
        return { ok: true, status: 200, pluginId: 'generic_lark_bridge', result: { ok: true, platform: 'lark', messageId: 'om_should_not_send' } };
      },
    } as unknown as ImUserBridgeGateway;
    await expect(sendSubstituteOwnerFinal({
      ...base,
      bot: { ...bot, larkAppId: 'cli_target' },
      global,
      readLiveGlobal: () => global,
      ownerPolicy: { personal: true },
      target: { mode: 'plain', chatId: 'oc_chat' },
      gateway,
      effectHooks,
    })).rejects.toMatchObject({ code: 'not_enabled' });
    expect(effectHooks.beforeProviderEffect).not.toHaveBeenCalled();
    expect(effectHooks.providerRequestStarted).not.toHaveBeenCalled();
    expect(effectHooks.providerRequestNotDelivered).toHaveBeenCalledOnce();
  });

  it('keeps the legacy plugin receipt after enabling personal intake', async () => {
    await sendSubstituteOwnerFinal({
      ...base, bot: { ...bot, larkAppId: 'cli_before_switch' },
      target: { mode: 'plain', chatId: 'oc_chat' },
      gateway: gatewayWith(vi.fn().mockResolvedValue({
        ok: true, status: 200, pluginId: 'generic_lark_bridge',
        result: { ok: true, platform: 'lark', messageId: '880012', openMessageId: 'om_before_switch' },
      })),
    });
    for (const id of ['880012', 'om_before_switch']) {
      expect(isPersonalSubstituteOwnerMessage('cli_before_switch', 'oc_chat', id)).toBe(true);
      expect(isPersonalSubstituteOwnerMessage('cli_other', 'oc_chat', id)).toBe(false);
    }
  });

  it('persists a successful personal answer message ID for echo suppression', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'botmux-personal-owner-echo-'));
    vi.stubEnv('SESSION_DATA_DIR', directory);
    try {
      await sendSubstituteOwnerFinal({
        ...base,
        bot: { ...bot, larkAppId: 'cli_target' },
        global: { plugins: [], personalSubstitute: { enabled: true, targetBotAppId: 'cli_target' } },
        ownerPolicy: {
          personal: true,
          ownerSendSignature: '— old frozen signature',
          personalBridge: { providerChatId: '70001', openChatId: 'oc_chat' },
        },
        target: { mode: 'plain', chatId: 'oc_chat' },
        gateway: gatewayWith(vi.fn().mockResolvedValue({
          ok: true, status: 200, pluginId: 'generic_lark_bridge',
          result: { ok: true, platform: 'lark', messageId: '80001', openMessageId: 'om_persistent_echo' },
        })),
      });
      expect(isPersonalSubstituteOwnerMessage('cli_target', 'oc_chat', 'om_persistent_echo')).toBe(true);
      expect(isPersonalSubstituteOwnerMessage('cli_target', 'oc_chat', '80001')).toBe(true);
      expect(isPersonalSubstituteOwnerMessage('cli_target', '70001', 'om_persistent_echo')).toBe(true);
      expect(isPersonalSubstituteOwnerMessage('cli_target', '70001', '80001')).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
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
