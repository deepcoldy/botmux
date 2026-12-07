import { describe, expect, it, vi } from 'vitest';

const captured = vi.hoisted(() => ({ handlers: {} as Record<string, Function> }));
vi.mock('@larksuiteoapi/node-sdk', () => {
  class Client { constructor(_options: unknown) {} }
  class WSClient {
    constructor(_options: unknown) {}
    start = vi.fn(async () => {});
    close = vi.fn();
    getConnectionStatus = vi.fn(() => ({ state: 'connected', reconnectAttempts: 0 }));
  }
  class EventDispatcher {
    register(handlers: Record<string, Function>) { captured.handlers = handlers; return this; }
  }
  return { Client, WSClient, EventDispatcher, LoggerLevel: { info: 2 } };
});

import { createLarkEventDispatcherRuntime } from '../src/im/lark/event-dispatcher.js';
import { parseBotConfigsFromText, registerBot, getBot } from '../src/bot-registry.js';
import { classifySlash } from '../src/core/command-router.js';

describe('external authorization CLI slash admission', () => {
  it('gates /compact before the daemon can admit its passthrough turn', async () => {
    const appId = 'cli_external_slash_probe';
    const [cfg] = parseBotConfigsFromText(JSON.stringify([{
      larkAppId: appId, larkAppSecret: 'secret', p2pOpen: true, allowedUsers: ['ou_actor'],
    }]));
    registerBot(cfg);
    getBot(appId).botOpenId = 'ou_bot';
    const gate = vi.fn(async () => 'park' as const);
    const handleNewTopic = vi.fn(async (_data: any, ctx: any) => { ctx.ingressAdmission.admitted = true; });
    const runtime = createLarkEventDispatcherRuntime(appId, 'secret', {
      handleNewTopic,
      handleThreadReply: vi.fn(),
      handleCardAction: vi.fn(),
      authorizeExternalActor: gate,
      isSessionOwner: () => false,
      resolveDurableSession: () => ({ sessionId: 'session-slash', larkAppId: appId, chatId: 'oc_dm', status: 'active', scope: 'chat' }),
    } as any);
    try {
      const data = {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_actor' } },
        message: {
          message_id: 'om_slash_compact', chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'text',
          content: JSON.stringify({ text: '/compact' }), mentions: [],
        },
      };
      const eventId = `im.message.receive_v1:${appId}:om_slash_compact`;
      await runtime.processDurableMessage({
        eventType: 'lark.im.message.receive_v1', eventId, partitionKey: `lark-message-routing:${appId}:oc_dm`,
        larkAppId: appId, messageId: 'om_slash_compact', data, attempts: 1,
      } as any, {
        claim: { event: { eventId, partitionKey: 'partition', payload: {}, visibleAt: 1, createdAt: 1 }, workerId: 'probe', claimEpoch: 1, claimUntil: Date.now() + 60_000, attempts: 1 },
        signal: new AbortController().signal,
        queuePostAdmissionOutput: () => undefined,
      } as any);
      const route = classifySlash({
        text: '/compact', cliId: 'claude-code', passthrough: new Set(['/compact']),
        coldStartPassthrough: new Set(['/compact']), multilineCommands: new Set(), phase: 'none',
        context: 'newTopic', senderIsBot: false, hasAttachments: false,
      } as any);
      expect(route.kind).toBe('passthrough');
      expect(gate).toHaveBeenCalledOnce();
      expect(handleNewTopic).not.toHaveBeenCalled();
    } finally {
      runtime.close();
    }
  });
});
