import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createOrderingChatModeWarmer,
  larkInboxOrderingKey,
  resolveLarkInboxOrderingKey,
  resolveLarkUpdatedOrdering,
  resolveLarkUpdatedOrderingWithin,
} from '../src/services/durable-inbox-ordering.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import { durableLarkMessageEvent, parseDurableLarkMessageClaim } from '../src/services/durable-inbox-shadow.js';

function event(message: Record<string, unknown>) {
  return {
    sender: { sender_type: 'user' },
    message: {
      message_id: 'om_reply',
      chat_id: 'oc_topic_group',
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text: '@_user_1 continue' }),
      ...message,
    },
  };
}

describe('durable inbox ordering key', () => {
  it('keys a topic reply by its topic root and a new topic by itself', () => {
    expect(larkInboxOrderingKey({
      data: event({ root_id: 'om_root', thread_id: 'omt_topic' }),
      chatMode: 'topic',
    })).toBe('om_root');
    expect(larkInboxOrderingKey({ data: event({}), chatMode: 'topic' })).toBe('om_reply');
  });

  it('keeps every row a barrier unless the chat is known to be a topic group', () => {
    const reply = event({ root_id: 'om_root', thread_id: 'omt_topic' });
    expect(larkInboxOrderingKey({ data: reply, chatMode: 'group' })).toBeUndefined();
    expect(larkInboxOrderingKey({ data: reply, chatMode: undefined })).toBeUndefined();
    expect(larkInboxOrderingKey({
      data: event({ chat_type: 'p2p', root_id: 'om_root', thread_id: 'omt_topic' }),
      chatMode: 'topic',
    })).toBeUndefined();
  });

  it('keys a row from a stale topology and refreshes it in background instead of falling back to a chat-wide barrier', () => {
    const reply = event({ root_id: 'om_root', thread_id: 'omt_topic' });
    const refreshed: string[] = [];
    const resolve = (known: { mode: 'topic' | 'group'; fresh: boolean } | undefined) => resolveLarkInboxOrderingKey({
      data: reply,
      chatId: 'oc_topic_group',
      lastKnownChatMode: () => known,
      refreshChatMode: chatId => refreshed.push(chatId),
    });

    expect(resolve({ mode: 'topic', fresh: false })).toBe('om_root');
    expect(refreshed).toEqual(['oc_topic_group']);
    expect(resolve({ mode: 'topic', fresh: true })).toBe('om_root');
    expect(refreshed).toEqual(['oc_topic_group']);
    expect(resolve(undefined)).toBeUndefined();
    expect(resolve({ mode: 'group', fresh: false })).toBeUndefined();
    expect(refreshed).toHaveLength(3);
  });

  it.each(['image', 'file', 'audio', 'media', 'post', 'merge_forward', 'interactive'])(
    'keys a topic reply of type %s without inspecting its content',
    messageType => {
      expect(larkInboxOrderingKey({
        data: event({ message_type: messageType, content: '{}', root_id: 'om_root', thread_id: 'omt_topic' }),
        chatMode: 'topic',
      })).toBe('om_root');
    },
  );

  it.each(['/stop', '/close', '/status', '/card'])(
    'keys a topic reply containing %s, but treats it as a barrier without a thread',
    command => {
      const content = JSON.stringify({ text: `@_user_1 ${command}` });
      const reply = event({ root_id: 'om_root', thread_id: 'omt_topic', content });
      expect(larkInboxOrderingKey({ data: reply, chatMode: 'topic' })).toBe('om_root');
      expect(larkInboxOrderingKey({ data: event({ root_id: 'om_quoted', content }), chatMode: 'topic' })).toBeUndefined();
    },
  );

  it('does not use a quote alone as a topic anchor and does not trust malformed anchors', () => {
    expect(larkInboxOrderingKey({ data: event({ root_id: 'om_quoted' }), chatMode: 'topic' })).toBe('om_reply');
    expect(larkInboxOrderingKey({ data: event({ thread_id: 'omt_new' }), chatMode: 'topic' })).toBe('om_reply');
    expect(larkInboxOrderingKey({
      data: event({ root_id: 'om_', thread_id: 'omt_topic' }), chatMode: 'topic',
    })).toBeUndefined();
    expect(larkInboxOrderingKey({
      data: event({ root_id: 'om_root', thread_id: 'not-a-thread' }), chatMode: 'topic',
    })).toBeUndefined();
  });

  it('keeps top-level commands, unanchored attachments, and special events as barriers', () => {
    const postCommand = event({
      message_type: 'post',
      content: JSON.stringify({ title: '', content: [[{ tag: 'at', user_id: 'ou_bot' }, { tag: 'text', text: ' /grant' }]] }),
    });
    expect(larkInboxOrderingKey({ data: postCommand, chatMode: 'topic' })).toBeUndefined();
    for (const eventType of ['lark.im.message.updated_v1', 'lark.im.message.recalled_v1'] as const) {
      expect(larkInboxOrderingKey({
        eventType,
        data: event({ root_id: 'om_root', thread_id: 'omt_topic' }),
        chatMode: 'topic',
      })).toBeUndefined();
    }
    expect(larkInboxOrderingKey({
      data: event({ message_type: 'image', content: '{}' }),
      chatMode: 'topic',
    })).toBeUndefined();
  });

  it('stores the key in the row payload without altering parsed event data', () => {
    const data = event({ root_id: 'om_root', thread_id: 'omt_topic' });
    const keyed = durableLarkMessageEvent({
      larkAppId: 'cli_test',
      eventId: 'im.message.receive_v1:cli_test:om_reply',
      partitionKey: 'lark-message-routing:cli_test:oc_topic_group',
      data,
      orderingKey: 'om_root',
      now: 5,
    });
    expect((keyed.payload as Record<string, unknown>).orderingKey).toBe('om_root');
    const claim = { event: keyed, workerId: 'w', claimEpoch: 1, claimUntil: 10, attempts: 1 };
    expect(parseDurableLarkMessageClaim(claim)).toMatchObject({ messageId: 'om_reply', data, orderingKey: 'om_root' });
  });
});

describe('edit ordering inheritance and chat mode warmer', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const newStore = () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-inbox-ordering-'));
    dirs.push(dir);
    return new SqliteDurableCoordinationStore(join(dir, 'coordination.sqlite'), { now: () => 1_000 });
  };
  const partitionKey = 'lark-message-routing:cli_app:oc_topic_group';
  const receive = (messageId: string, rootId: string) => durableLarkMessageEvent({
    larkAppId: 'cli_app',
    eventId: `im.message.receive_v1:cli_app:${messageId}`,
    partitionKey,
    data: event({ message_id: messageId, root_id: rootId, thread_id: `omt_${rootId}` }),
    orderingKey: rootId,
    now: 1,
  });
  const edit = (messageId: string, rootId: string, text = '@_user_1 continue') =>
    event({ message_id: messageId, root_id: rootId, content: JSON.stringify({ text }) });

  it('joins the receive row ordering key so different topics run in parallel', async () => {
    const store = newStore();
    for (const [messageId, rootId] of [['om_a', 'om_root_a'], ['om_b', 'om_root_b']] as const) {
      await store.enqueueInbox(receive(messageId, rootId));
      const ordering = await resolveLarkUpdatedOrdering({
        larkAppId: 'cli_app',
        data: edit(messageId, rootId),
        readOrderingKey: eventId => store.readInboxOrderingKey(eventId),
        timeoutMs: 1_000,
      });
      expect(ordering).toEqual({ orderingKey: rootId, source: 'receive-row' });
      await store.enqueueInbox(durableLarkMessageEvent({
        larkAppId: 'cli_app',
        eventType: 'lark.im.message.updated_v1',
        eventId: `im.message.updated_v1:cli_app:${messageId}`,
        partitionKey,
        data: edit(messageId, rootId),
        orderingKey: ordering.orderingKey,
        now: 2,
      }));
    }
    const claim = (worker: string) => store.claimNextInbox({ workerId: worker, leaseDurationMs: 60_000 });
    const first = await claim('w1');
    const second = await claim('w2');
    expect(first?.event.eventId).toBe('im.message.receive_v1:cli_app:om_a');
    expect(second?.event.eventId).toBe('im.message.receive_v1:cli_app:om_b');
    expect(await claim('w3')).toBeUndefined();
    await store.completeInboxClaim(first!);
    expect((await claim('w3'))?.event.eventId).toBe('im.message.updated_v1:cli_app:om_a');
    await store.close();
  });

  it('exposes the receive row partition needed to route a recalled chatless edit', async () => {
    const store = newStore();
    await store.enqueueInbox(receive('om_partition', 'om_root_partition'));

    await expect(store.readInboxOrderingKey('im.message.receive_v1:cli_app:om_partition')).resolves.toEqual({
      orderingKey: 'om_root_partition',
      partitionKey,
    });
    await store.close();
  });

  it('deduplicates a live edit replayed with authoritative recall metadata', async () => {
    const store = newStore();
    const input = {
      larkAppId: 'cli_app',
      eventType: 'lark.im.message.updated_v1' as const,
      eventId: 'im.message.updated_v1:cli_app:evt_live_then_gone',
      partitionKey,
      data: { event_id: 'evt_live_then_gone', message: { message_id: 'om_live_then_gone', chat_id: 'oc_topic_group' } },
    };
    await expect(store.enqueueInbox(durableLarkMessageEvent({ ...input, now: 1 }))).resolves.toEqual({ kind: 'inserted' });
    await expect(store.enqueueInbox(durableLarkMessageEvent({
      ...input, authoritativeRecall: true, now: 2,
    }))).resolves.toEqual({ kind: 'duplicate' });
    await store.close();
  });

  it('waits briefly for a delayed receive row and then joins its topic', async () => {
    const store = newStore();
    let clock = 0;
    const slept: number[] = [];
    const ordering = await resolveLarkUpdatedOrderingWithin({
      larkAppId: 'cli_app',
      data: edit('om_a', 'om_root_a'),
      readOrderingKey: eventId => store.readInboxOrderingKey(eventId),
      timeoutMs: 1_000,
      waitMs: 1_000,
      retryIntervalMs: 100,
      now: () => clock,
      sleep: async ms => {
        slept.push(ms);
        clock += ms;
        if (clock >= 200) await store.enqueueInbox(receive('om_a', 'om_root_a'));
      },
    });
    expect(ordering).toEqual({ orderingKey: 'om_root_a', source: 'receive-row', waitedMs: 200 });
    expect(slept).toEqual([100, 100]);
    await store.close();
  });

  it('coalesces chat mode warmups and respects timeout', async () => {
    let cached: { mode: 'topic'; fresh: boolean } | undefined;
    let fetches = 0;
    let resolveFetch!: () => void;
    const warmer = createOrderingChatModeWarmer({
      lastKnownChatMode: () => cached,
      fetchChatMode: () => {
        fetches += 1;
        return new Promise<void>(resolve => {
          resolveFetch = () => {
            cached = { mode: 'topic', fresh: true };
            resolve();
          };
        });
      },
      timeoutMs: 200,
    });
    const p1 = warmer('oc_topic_group', 'event-warmup-1');
    const p2 = warmer('oc_topic_group', 'event-warmup-1');
    expect(p1).toBeDefined();
    expect(p2).toBeDefined();
    expect(fetches).toBe(1);
    resolveFetch();
    await Promise.all([p1, p2]);
    expect(warmer('oc_topic_group')).toBeUndefined();
  });
});
