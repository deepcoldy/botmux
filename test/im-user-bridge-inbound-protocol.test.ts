import { describe, expect, it } from 'vitest';
import type { PluginRegistryFile } from '../src/core/plugins/types.js';
import { createImUserBridgeGateway } from '../src/core/plugins/im-user-bridge/gateway.js';
import {
  isValidImUserBridgeChatId,
  isValidImUserBridgeMessageId,
  parseImUserBridgeInboundMessage,
  parseImUserBridgeInboundPollRequest,
  parseImUserBridgeInboundPollResponse,
  parsePluginImUserBridgeContribution,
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

function gateway(withInbound: boolean, request: (url: string, init: any) => Promise<Response>, responseMaxBytes?: number) {
  return createImUserBridgeGateway({
    readRegistry: () => registry(withInbound),
    resolveTarget: () => ({ ok: true, host: '127.0.0.1', port: 45123, token: 'test-token', pid: 1, processStart: 'start' }),
    request,
    ...(responseMaxBytes !== undefined ? { inboundResponseMaxBytes: responseMaxBytes } : {}),
  });
}

const requestBody: ImUserBridgeInboundPollRequest = {
  platform: 'lark', sessionId: 'personal-substitute', since: 'now', waitSec: 20, limit: 50,
};

describe('generic imUserBridge inbound protocol', () => {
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
    expect(() => parseImUserBridgeInboundPollResponse({ ok: true, cursor: 'c', self: {}, messages: [{ ...inboundMessage, chatMode: 'direct' }] }, 'lark')).toThrow();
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
