import { describe, expect, it, vi } from 'vitest';
import type { PluginRegistryFile } from '../src/core/plugins/types.js';
import { inboundPolicy } from '../src/core/personal-substitute-inbound-source.js';
import { PersonalSubstituteInboundPoller } from '../src/core/personal-substitute-inbound.js';
import {
  createImUserBridgeGateway,
  type ImUserBridgeGatewayLogger,
} from '../src/core/plugins/im-user-bridge/gateway.js';
import {
  isValidImUserBridgeChatId,
  isValidImUserBridgeMessageId,
  parseImUserBridgeInboundMessage,
  parseImUserBridgeInboundPollRequest,
  parseImUserBridgeInboundPollResponse,
  parseImUserBridgeStatusResponse,
  parsePluginImUserBridgeContribution,
  PLUGIN_IM_USER_BRIDGE_INBOUND_MAX_MESSAGES,
  PLUGIN_IM_USER_BRIDGE_INBOUND_MAX_TEXT_LENGTH,
  truncateInboundTextForModel,
  type ImUserBridgeInboundMessage,
  type ImUserBridgeInboundPollRequest,
} from '../src/core/plugins/im-user-bridge/protocol.js';

const inboundMessage: ImUserBridgeInboundMessage = {
  eventId: 'event-1',
  providerMessageId: '9007199254740991',
  openMessageId: 'om_owner_message',
  chatId: 'oc_group',
  providerChatId: '739182',
  openChatId: 'oc_group',
  chatType: 'group',
  chatMode: 'topic',
  chatName: '脱敏示例群',
  isExternal: false,
  rootMessageId: 'om_root',
  parentMessageId: '90000',
  threadId: 'thread-1',
  sender: { userId: 'owner-user', senderType: 'user', isSelf: false, name: '同事甲' },
  mentions: [{ key: '@_user_1', userId: 'owner-user', name: '本人', isSelf: true }],
  text: '@本人 /ai hi',
  hasAttachments: false,
  createdAtMs: 1_700_000_000_000,
};

function registry(withInbound: boolean): PluginRegistryFile {
  return {
    schemaVersion: 1,
    plugins: {
      bridge: {
        id: 'bridge',
        packageName: 'bridge-package',
        version: '1.0.0',
        source: { type: 'local', spec: '/tmp/bridge' },
        manifest: { schemaVersion: 1, id: 'bridge', service: { mode: 'manual' } },
        contributions: {
          imUserBridge: {
            schemaVersion: 1,
            platforms: ['lark'],
            capabilities: withInbound ? ['status', 'send', 'inbound'] : ['status', 'send'],
            endpoints: {
              status: '/status',
              send: '/send',
              ...(withInbound ? { inboundPoll: '/botmux/im-user-bridge/inbound/poll' } : {}),
            },
          },
        },
        installedAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
      },
    },
  };
}

function gateway(
  withInbound: boolean,
  request: (url: string, init: any) => Promise<Response>,
  responseMaxBytes?: number,
  log?: ImUserBridgeGatewayLogger,
) {
  return createImUserBridgeGateway({
    readRegistry: () => registry(withInbound),
    resolveTarget: () => ({ ok: true, host: '127.0.0.1', port: 45123, token: 'test-token', pid: 1, processStart: 'start' }),
    request,
    ...(responseMaxBytes !== undefined ? { inboundResponseMaxBytes: responseMaxBytes } : {}),
    ...(log ? { log } : {}),
  });
}

const requestBody: ImUserBridgeInboundPollRequest = {
  platform: 'lark', sessionId: 'personal-substitute', since: 'now', waitSec: 20, limit: 50,
};

function inboundResponse(messages: unknown[]): Record<string, unknown> {
  return {
    ok: true, platform: 'lark', cursor: 'cursor-2', self: { userId: 'owner-user' }, messages,
  };
}

describe('generic imUserBridge inbound protocol', () => {
  it('round-trips both v1 policies through the gateway and rejects malformed policies before dispatch', async () => {
    const legacy = inboundPolicy({ triggerPrefixes: ['ask'] });
    delete legacy.groupRequirePrefix;
    delete legacy.dmRequirePrefix;
    const split = { ...legacy, groupTriggerPrefixes: [], dmTriggerPrefixes: ['ask'],
      groupRequirePrefix: true, dmRequirePrefix: false };
    const sent: unknown[] = [];
    const bridge = gateway(true, async (_url, init) => {
      sent.push(JSON.parse(String(init.body)).effectivePolicy);
      return Response.json(inboundResponse([]));
    });
    const poll = (effectivePolicy: unknown) => bridge.pollInbound('lark',
      { ...requestBody, effectivePolicy } as ImUserBridgeInboundPollRequest, { enabledPluginIds: ['bridge'], bridgePluginId: 'bridge' });
    for (const policy of [legacy, split, { ...legacy, triggerPrefixes: [] }]) {
      expect((await poll(policy)).ok).toBe(true);
      expect(sent.at(-1)).toEqual(policy);
    }
    for (const patch of [{ version: 2 }, { allowChatIds: undefined }, { excludeChatIds: ['bad'] },
      { triggerPrefixes: undefined }, { groupTriggerPrefixes: null }, { dmTriggerPrefixes: 'ask' },
      { dmTriggerPrefixes: [''] }, { groupTriggerPrefixes: ['a b'] }, { triggerPrefixes: ['\u200b'] },
      { groupTriggerPrefixes: ['/OK'] }, { dmTriggerPrefixes: ['/reject'] }, { triggerPrefixes: ['/cancel'] },
      { groupRequirePrefix: 0 }, { dmRequirePrefix: 'false' }, { dmRequirePrefix: null }]) {
      expect((await poll({ ...split, ...patch })).ok).toBe(false);
    }
    expect(sent).toHaveLength(3);
  });

  it('accepts an inbound-only service but never selects it for explicit or automatic sends', async () => {
    const contribution = parsePluginImUserBridgeContribution({
      schemaVersion: 1, platforms: ['lark'], capabilities: ['status', 'inbound'],
      endpoints: { status: '/status', inboundPoll: '/poll' },
    });
    expect(contribution.endpoints).not.toHaveProperty('send');
    const status = { ok: true, ready: true, authenticated: true };
    expect(parseImUserBridgeStatusResponse({
      ...status, capabilities: ['status', 'inbound', 'send'],
    }, 'lark', contribution.capabilities).capabilities).toEqual(['status', 'inbound']);
    for (const capabilities of [['status'], ['inbound'], ['send', 'status']]) {
      expect(() => parseImUserBridgeStatusResponse({ ...status, capabilities }, 'lark', contribution.capabilities)).toThrow();
    }
    expect(() => parsePluginImUserBridgeContribution({ ...contribution, capabilities: ['status', 'send'] })).toThrow();
    const records = registry(true);
    records.plugins.bridge.contributions!.imUserBridge = contribution;
    const request = vi.fn();
    const bridge = createImUserBridgeGateway({ readRegistry: () => records, request });
    for (const bridgePluginId of [undefined, 'bridge']) {
      const result = await bridge.send('lark', {
        platform: 'lark', sessionId: 'session', chatId: 'oc_group', scope: 'chat', text: 'hello',
      }, { enabledPluginIds: ['bridge'], bridgePluginId });
      expect(result).toMatchObject({ ok: false, code: bridgePluginId ? 'bridge_plugin_not_found' : 'no_bridge_available' });
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('keeps legacy status+send declarations valid and requires an endpoint only for inbound', () => {
    expect(parsePluginImUserBridgeContribution({
      schemaVersion: 1,
      platforms: ['lark'],
      capabilities: ['status', 'send'],
      endpoints: { status: '/status', send: '/send' },
    }).endpoints).toEqual({ status: '/status', send: '/send' });
    expect(() => parsePluginImUserBridgeContribution({
      schemaVersion: 1,
      platforms: ['lark'],
      capabilities: ['status', 'send', 'inbound'],
      endpoints: { status: '/status', send: '/send' },
    })).toThrow('plugin_im_user_bridge_inbound_endpoint_required');
  });

  it('validates aligned identities, numeric provider ids and complete message envelopes', () => {
    expect(parseImUserBridgeInboundMessage(inboundMessage)).toEqual(inboundMessage);
    expect(parseImUserBridgeInboundPollRequest(requestBody)).toEqual(requestBody);
    expect(parseImUserBridgeInboundPollResponse({
      ok: true, platform: 'lark', cursor: 'cursor-2', self: { userId: 'owner-user' }, messages: [inboundMessage],
    }, 'lark')).toMatchObject({ cursor: 'cursor-2', self: { userId: 'owner-user' }, messages: [{ eventId: 'event-1' }] });
    expect(() => parseImUserBridgeInboundPollRequest({ ...requestBody, waitSec: 61 })).toThrow('invalid_plugin_im_user_bridge_inbound_request');
    expect(() => parseImUserBridgeInboundMessage({ ...inboundMessage, sender: { ...inboundMessage.sender, isSelf: 'yes' } })).toThrow('invalid_plugin_im_user_bridge_inbound_message');
  });

  it('drops host-only quote summaries from generic plugin wire', () => {
    const parsed = parseImUserBridgeInboundMessage({
      ...inboundMessage,
      nativeQuotedMessageId: 'om_root',
      quotedMessage: {
        messageId: 'om_root', chatId: 'oc_other', text: 'forged cross-chat context', senderOpenId: 'ou_attacker',
      },
    });
    expect(parsed.nativeQuotedMessageId).toBeUndefined();
    expect(parsed.quotedMessage).toBeUndefined();
    expect(JSON.stringify(parsed)).not.toContain('forged cross-chat context');
  });

  it('rejects self-chat evidence copied to a different peer, chat, or group', () => {
    const ownerSelfChat = { chatId: 'oc_self', peerOpenId: 'ou_me' };
    const dm = { ...inboundMessage, chatId: 'oc_self', openChatId: 'oc_self', providerChatId: 'oc_self',
      chatType: 'p2p', chatMode: 'direct', ownerSelfChat, sender: { openId: 'ou_me', isSelf: true, senderType: 'user' } };
    expect(parseImUserBridgeInboundMessage(dm).ownerSelfChat).toEqual(ownerSelfChat);
    for (const patch of [
      { ownerSelfChat: true }, { ownerSelfChat: { ...ownerSelfChat, chatId: 'oc_elsewhere' } },
      { ownerSelfChat: { ...ownerSelfChat, peerOpenId: 'ou_elsewhere' } }, { chatType: 'group', chatMode: 'group' },
    ]) expect(() => parseImUserBridgeInboundMessage({ ...dm, ...patch })).toThrow('invalid_plugin_im_user_bridge_inbound_message');
  });

  it('accepts aligned internal and external peer evidence while rejecting contradictions', () => {
    const internalPeer: ImUserBridgeInboundMessage = {
      ...inboundMessage,
      eventId: 'peer-internal', chatId: 'oc_dm', providerChatId: 'oc_dm', openChatId: 'oc_dm',
      chatType: 'p2p', chatMode: 'direct', isExternal: false,
      sender: { openId: 'ou_guest', senderType: 'user', isSelf: false }, mentions: [],
      p2pPeer: { chatId: 'oc_dm', peerOpenId: 'ou_guest', isOwnerSelfChat: false, isExternal: false },
    };
    const externalPeer: ImUserBridgeInboundMessage = {
      ...internalPeer, eventId: 'peer-external', isExternal: true,
      p2pPeer: { ...internalPeer.p2pPeer!, isExternal: true },
    };
    expect(parseImUserBridgeInboundMessage(internalPeer)).toEqual(internalPeer);
    expect(parseImUserBridgeInboundMessage(externalPeer)).toEqual(externalPeer);
    // The new owner-authored colleague shape is host-only native evidence. A
    // generic plugin cannot assert it by pairing an owner sender with a peer.
    expect(() => parseImUserBridgeInboundMessage({
      ...internalPeer,
      sender: { openId: 'ou_owner', senderType: 'user', isSelf: true },
    })).toThrow('invalid_plugin_im_user_bridge_inbound_message');

    for (const patch of [
      { isExternal: false },
      { p2pPeer: { ...externalPeer.p2pPeer!, isExternal: false } },
      { p2pPeer: { ...externalPeer.p2pPeer!, isExternal: 'true' } },
      { p2pPeer: { ...externalPeer.p2pPeer!, peerOpenId: 'ou_other' } },
      { providerChatId: 'oc_other' },
      { openChatId: 'oc_other' },
      { chatType: 'group', chatMode: 'group' },
      {
        ownerSelfChat: { chatId: 'oc_dm', peerOpenId: 'ou_guest' },
        sender: { ...externalPeer.sender, isSelf: true },
        p2pPeer: { ...externalPeer.p2pPeer!, isOwnerSelfChat: true },
      },
    ]) {
      expect(() => parseImUserBridgeInboundMessage({ ...externalPeer, ...patch }))
        .toThrow('invalid_plugin_im_user_bridge_inbound_message');
    }
  });

  it('isolates malformed entries while preserving valid messages and the batch cursor', () => {
    const result = parseImUserBridgeInboundPollResponse(inboundResponse([
      { ...inboundMessage, eventId: 'bad-chat', chatId: 'https://attacker.invalid' },
      { ...inboundMessage, eventId: 'missing-sender', sender: undefined },
      { ...inboundMessage, eventId: 'bad-external', isExternal: 'false' },
      { ...inboundMessage, eventId: 'valid-tail', text: '/ai run' },
    ]), 'lark');
    expect(result).toMatchObject({ cursor: 'cursor-2', droppedCount: 3 });
    expect(result.messages.map(message => message.eventId)).toEqual(['valid-tail']);
  });

  it('keeps long inbound text intact for classification and caps only model input', () => {
    const longMessage = parseImUserBridgeInboundMessage({
      ...inboundMessage, eventId: 'long-log', text: 'x'.repeat(18_391),
    });
    expect(longMessage.text).toHaveLength(18_391);

    const prefix = 'a'.repeat(PLUGIN_IM_USER_BRIDGE_INBOUND_MAX_TEXT_LENGTH - 1);
    const overflow = `${prefix}😀discarded-tail`;
    const parsedOverflow = parseImUserBridgeInboundMessage({
      ...inboundMessage, eventId: 'unicode-overflow', text: overflow,
    });
    // The parser must preserve the full original: dedup fingerprints, owner
    // signatures and pause/resume classification all depend on the tail.
    expect(parsedOverflow.text).toBe(overflow);
    expect(Array.from(parsedOverflow.text)).toHaveLength(
      Array.from(overflow).length,
    );

    // Only the model-facing prompt is capped, by code point, pair-safe.
    const modelText = truncateInboundTextForModel(parsedOverflow.text);
    expect(modelText).toBe(`${prefix}😀`);
    expect(Array.from(modelText)).toHaveLength(PLUGIN_IM_USER_BRIDGE_INBOUND_MAX_TEXT_LENGTH);

    expect(parseImUserBridgeInboundMessage({
      ...inboundMessage, eventId: 'allowed-whitespace', text: 'line 1\nline 2\tend\r',
    }).text).toBe('line 1\nline 2\tend\r');
    expect(() => parseImUserBridgeInboundMessage({
      ...inboundMessage, eventId: 'forbidden-control', text: 'safe\u0000unsafe',
    })).toThrow('invalid_plugin_im_user_bridge_inbound_message');
  });

  it('keeps malformed top-level poll envelopes fail closed', () => {
    const valid = inboundResponse([]);
    const oversized = inboundResponse(Array.from(
      { length: PLUGIN_IM_USER_BRIDGE_INBOUND_MAX_MESSAGES + 1 }, () => inboundMessage,
    ));
    const cases: Array<{ raw: unknown; code: string }> = [
      { raw: { ...valid, ok: false }, code: 'invalid_plugin_im_user_bridge_inbound_response' },
      { raw: { ...valid, platform: 'other' }, code: 'plugin_im_user_bridge_platform_mismatch' },
      { raw: { ...valid, cursor: undefined }, code: 'invalid_plugin_im_user_bridge_inbound_response' },
      { raw: { ...valid, self: {} }, code: 'invalid_plugin_im_user_bridge_inbound_response' },
      { raw: { ...valid, messages: {} }, code: 'invalid_plugin_im_user_bridge_inbound_response' },
      { raw: oversized, code: 'invalid_plugin_im_user_bridge_inbound_response' },
    ];
    for (const { raw, code } of cases) {
      expect(() => parseImUserBridgeInboundPollResponse(raw, 'lark')).toThrow(code);
    }
  });

  it('accepts provider numeric ids for send chat, quote and thread routing', () => {
    expect(isValidImUserBridgeChatId('739182')).toBe(true);
    expect(isValidImUserBridgeChatId('oc_group')).toBe(true);
    expect(isValidImUserBridgeMessageId('90000')).toBe(true);
    expect(isValidImUserBridgeMessageId('om_root')).toBe(true);
    expect(isValidImUserBridgeChatId('https://attacker.invalid')).toBe(false);
    expect(isValidImUserBridgeMessageId('../message')).toBe(false);
  });

  it('polls through the declared generic endpoint and advances the opaque cursor', async () => {
    const calls: Array<{ url: string; body: any }> = [];
    const bridge = gateway(true, async (url, init) => {
      const body = JSON.parse(String(init.body));
      calls.push({ url, body });
      return Response.json({ ok: true, cursor: body.since === 'now' ? 'cursor-1' : 'cursor-2', self: { userId: 'owner-user' }, messages: [] });
    });
    const first = await bridge.pollInbound('lark', requestBody, { enabledPluginIds: ['bridge'], bridgePluginId: 'bridge' });
    expect(first).toMatchObject({ ok: true, result: { cursor: 'cursor-1' } });
    const second = await bridge.pollInbound('lark', { ...requestBody, since: 'cursor-1' }, { enabledPluginIds: ['bridge'], bridgePluginId: 'bridge' });
    expect(second).toMatchObject({ ok: true, result: { cursor: 'cursor-2' } });
    expect(calls.map(call => call.url)).toEqual([
      'http://127.0.0.1:45123/botmux/im-user-bridge/inbound/poll',
      'http://127.0.0.1:45123/botmux/im-user-bridge/inbound/poll',
    ]);
    expect(calls[0].body).toMatchObject({ since: 'now', waitSec: 20, platform: 'lark' });
  });

  it('advances the poller past long and malformed entries without retrying the poison cursor', async () => {
    const requests: string[] = [];
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const longText = 'x'.repeat(18_391);
    const bridge = gateway(true, async (_url, init) => {
      const body = JSON.parse(String(init.body));
      requests.push(body.since);
      if (requests.length === 1) {
        return Response.json(inboundResponse([
          { ...inboundMessage, eventId: 'long-log', text: longText },
          { ...inboundMessage, eventId: 'poison', chatId: 'invalid-chat', text: 'poison-body-test-token' },
          { ...inboundMessage, eventId: 'normal-trigger', text: '@本人 /ai hi' },
        ]));
      }
      return new Promise<Response>(resolve => {
        const finish = () => resolve(Response.json(inboundResponse([])));
        if (init.signal?.aborted) finish();
        else init.signal?.addEventListener('abort', finish, { once: true });
      });
    }, undefined, log);
    vi.spyOn(bridge, 'probeStatus').mockResolvedValue({
      platform: 'lark', available: true,
      bridges: [{
        pluginId: 'bridge', displayName: 'Bridge', platform: 'lark', ready: true, authenticated: true,
        capabilities: ['status', 'send', 'inbound'],
      }],
    });
    const delivered: ImUserBridgeInboundMessage[] = [];
    const poller = new PersonalSubstituteInboundPoller({
      larkAppId: 'cli_target',
      readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target' }),
      enabledPluginIds: () => ['bridge'],
      gateway: bridge,
      deliver: async message => { delivered.push(message); },
      reconcileIntervalMs: 60_000,
      sleep: async (_ms, signal) => new Promise<boolean>(resolve => {
        if (signal.aborted) { resolve(false); return; }
        signal.addEventListener('abort', () => resolve(false), { once: true });
      }),
    });
    poller.start();
    try {
      await vi.waitFor(() => { expect(requests).toContain('cursor-2'); });
    } finally {
      await poller.stop();
    }
    expect(requests).toEqual(['now', 'cursor-2']);
    expect(delivered.map(message => message.eventId)).toEqual(['long-log', 'normal-trigger']);
    expect(delivered[0]?.text).toBe(longText);
    expect(log.warn).toHaveBeenCalledTimes(1);
    const warning = String(log.warn.mock.calls[0]?.[0]);
    expect(warning).toContain('droppedCount=1');
    expect(warning).toContain('acceptedCount=2');
    expect(warning).not.toContain('poison-body');
    expect(warning).not.toContain('test-token');
  });

  it('fails closed with an old plugin, oversized responses and malformed success payloads', async () => {
    const old = await gateway(false, async () => { throw new Error('must not call'); })
      .pollInbound('lark', requestBody, { enabledPluginIds: ['bridge'] });
    expect(old).toMatchObject({ ok: false, code: 'no_bridge_available' });

    const oversized = await gateway(true, async () => Response.json({
      ok: true, cursor: 'x'.repeat(200), self: { userId: 'owner-user' }, messages: [],
    }), 64).pollInbound('lark', requestBody, { enabledPluginIds: ['bridge'], bridgePluginId: 'bridge' });
    expect(oversized).toMatchObject({ ok: false, code: 'plugin_im_user_bridge_response_too_large' });

    const malformed = await gateway(true, async () => Response.json({ ok: true, cursor: 'c', self: {}, messages: [] }))
      .pollInbound('lark', requestBody, { enabledPluginIds: ['bridge'], bridgePluginId: 'bridge' });
    expect(malformed).toMatchObject({ ok: false, code: 'invalid_plugin_im_user_bridge_inbound_response' });
  });

  it('sends to a numeric provider chat without a Bot Open Chat id', async () => {
    let sent: any;
    const bridge = gateway(true, async (_url, init) => {
      sent = JSON.parse(String(init.body));
      return Response.json({ ok: true, messageId: '123456' });
    });
    const outcome = await bridge.send('lark', {
      platform: 'lark', sessionId: 's', chatId: '739182', scope: 'chat', text: 'hello',
    }, { enabledPluginIds: ['bridge'], bridgePluginId: 'bridge' });
    expect(outcome).toMatchObject({ ok: true, result: { messageId: '123456' } });
    expect(sent.chatId).toBe('739182');
  });
});
