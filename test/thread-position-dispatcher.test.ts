import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Lark from '@larksuiteoapi/node-sdk';

const capturedLarkHandlers = new Map<string, Record<string, Function>>();
vi.mock('@larksuiteoapi/node-sdk', () => {
  class MockEventDispatcher {
    register(handlers: Record<string, Function>) {
      capturedLarkHandlers.set('latest', handlers);
      return this;
    }
  }
  class MockWSClient {
    start = vi.fn(async () => {});
    close = vi.fn();
    getConnectionStatus = vi.fn(() => 'connected');
  }
  class MockClient {}
  return { Client: MockClient, EventDispatcher: MockEventDispatcher, WSClient: MockWSClient,
    LoggerLevel: { warn: 2, info: 3, debug: 4 } };
});
vi.mock('../src/im/lark/transport/resilient-ws-client.js', () => ({
  createResilientWsClient: (options: ConstructorParameters<typeof Lark.WSClient>[0]) => new Lark.WSClient(options),
}));

import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import { createLarkEventDispatcherRuntime } from '../src/im/lark/event-dispatcher.js';
import { threadPositionCache } from '../src/im/lark/thread-position-cache.js';
import { setGroupContextSettingsResolver, _resetGroupContextIngestForTest } from '../src/services/group-context-ingest.js';
import { _resetCacheForTest as resetTriggeredMessages } from '../src/services/triggered-message-store.js';
import {
  setSessionHistoryLiveObserver,
  type SessionHistoryLiveObservation,
} from '../src/dashboard/session-history-live-bridge.js';

const APP = 'cli_board_positions';
const USER = 'ou_board_owner';
let runtime: ReturnType<typeof createLarkEventDispatcherRuntime>;
let persistPrimaryGroupContextRecall: ReturnType<typeof vi.fn>;

beforeEach(() => {
  __testOnly_resetBotRegistry();
  resetTriggeredMessages();
  registerBot({ larkAppId: APP, larkAppSecret: 'secret', cliId: 'claude-code', allowedUsers: [USER] });
  setGroupContextSettingsResolver(() => ({ enabled: false, maxContextChars: 4000 }));
  persistPrimaryGroupContextRecall = vi.fn(async () => undefined);
  runtime = createLarkEventDispatcherRuntime(APP, 'secret', {
    handleNewTopic: vi.fn(async () => {}), handleThreadReply: vi.fn(async () => {}), captureHumanInput: () => true,
  }, 'feishu', undefined, {
    enqueuePrimary: vi.fn(async () => ({ kind: 'inserted' })), persistPrimaryGroupContextRecall,
  });
  runtime.connect();
});
afterEach(() => {
  runtime.close();
  _resetGroupContextIngestForTest();
  resetTriggeredMessages();
  setSessionHistoryLiveObserver(undefined);
  __testOnly_resetBotRegistry();
});

function received(thread: string, messageId?: string) {
  return {
    sender: { sender_type: 'user', sender_id: { open_id: USER } },
    message: { message_id: messageId, thread_id: thread, chat_id: 'oc_board',
      chat_type: 'group', message_type: 'text', content: JSON.stringify({ text: 'progress' }) },
  };
}
function consume(eventType: 'lark.im.message.receive_v1' | 'lark.im.message.recalled_v1', data: unknown, messageId: string) {
  return runtime.processDurableMessage({
    eventType, eventId: `${eventType}:${APP}:${messageId}`, partitionKey: `lark-message-routing:${APP}:oc_board`,
    larkAppId: APP, messageId, attempts: 1, data,
  }, {
    claim: { event: { eventId: messageId, partitionKey: messageId, payload: {}, visibleAt: 1, createdAt: 1 },
      workerId: 'primary-worker', claimEpoch: 1, claimUntil: Date.now() + 60_000, attempts: 1 },
    signal: new AbortController().signal, queuePostAdmissionOutput: () => undefined,
  });
}

describe('board position dispatcher observations', () => {
  it('refreshes 73 -> 74 -> 73 for nested canonical-only delivery with a fallback message ID and threadless recall', async () => {
    const thread = 'omt_board_canonical';
    const messageId = 'om_board_canonical';
    const data = { event: received(thread) };
    const load = vi.fn(async () => 73).mockResolvedValueOnce(73).mockResolvedValueOnce(74);
    await threadPositionCache.refresh(APP, [thread], load)?.wait;
    expect(threadPositionCache.get(APP, thread)).toBe(73);
    await consume('lark.im.message.receive_v1', data, messageId);
    expect(load).toHaveBeenCalledOnce();
    await threadPositionCache.refresh(APP, [thread], load)?.wait;
    expect(threadPositionCache.get(APP, thread)).toBe(74);
    await consume('lark.im.message.receive_v1', data, messageId);
    expect(threadPositionCache.refresh(APP, [thread], load)).toBeUndefined();
    expect(load).toHaveBeenCalledTimes(2);
    await consume('lark.im.message.recalled_v1', { event: {
      chat_id: 'oc_board', message_id: messageId, recall_time: String(Date.now()),
    } }, messageId);
    expect(load).toHaveBeenCalledTimes(2);
    await threadPositionCache.refresh(APP, [thread], load)?.wait;
    expect(threadPositionCache.get(APP, thread)).toBe(73);
    expect(load).toHaveBeenCalledTimes(3);
    expect(persistPrimaryGroupContextRecall).not.toHaveBeenCalled();
  });
  it('keeps the SDK refresh fresh when canonical delivery follows its completion', async () => {
    const thread = 'omt_board_sdk_canonical';
    const messageId = 'om_board_sdk_canonical';
    const data = received(thread, messageId);
    const load = vi.fn(async () => 74).mockResolvedValueOnce(73);
    await threadPositionCache.refresh(APP, [thread], load)?.wait;
    await capturedLarkHandlers.get('latest')!['im.message.receive_v1']!(data);
    expect(load).toHaveBeenCalledOnce();
    await threadPositionCache.refresh(APP, [thread], load)?.wait;
    expect(threadPositionCache.get(APP, thread)).toBe(74);
    await consume('lark.im.message.receive_v1', data, messageId);
    expect(threadPositionCache.refresh(APP, [thread], load)).toBeUndefined();
    expect(load).toHaveBeenCalledTimes(2);
  });
  it('publishes normalized receive and recall observations to the daemon warm-cache bridge', async () => {
    const observations: SessionHistoryLiveObservation[] = [];
    setSessionHistoryLiveObserver(observation => { observations.push(observation); });
    const receivedEvent = received('omt_history_bridge', 'om_history_bridge');
    await capturedLarkHandlers.get('latest')!['im.message.receive_v1']!(receivedEvent);
    await capturedLarkHandlers.get('latest')!['im.message.recalled_v1']!({
      event: { chat_id: 'oc_board', message_id: 'om_history_bridge', recall_time: '1234' },
    });
    expect(observations[0]).toMatchObject({
      kind: 'message', source: 'inbound', larkAppId: APP, message: receivedEvent,
    });
    expect(observations[1]).toMatchObject({
      kind: 'recall', larkAppId: APP, chatId: 'oc_board', messageId: 'om_history_bridge', recallTime: '1234',
    });
  });
});
