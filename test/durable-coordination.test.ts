import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DURABLE_INBOX_LANE_LARK_MESSAGE,
  DURABLE_INBOX_LANE_SESSION_CONTROL,
  DURABLE_OUTBOX_FIFO_LANE_LARK_CLOSE_COMMAND,
  type SessionLease,
} from '../src/services/durable-coordination.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';

const tempDirs: string[] = [];

function makeStore(now: () => number, name = 'coordination.db'): SqliteDurableCoordinationStore {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-durable-coordination-'));
  tempDirs.push(dir);
  return new SqliteDurableCoordinationStore(join(dir, name), { now });
}

function acquired(result: Awaited<ReturnType<SqliteDurableCoordinationStore['acquireSessionLease']>>): SessionLease {
  expect(result.kind).toBe('acquired');
  if (result.kind !== 'acquired') throw new Error('expected acquired lease');
  return result.lease;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('SQLite durable coordination contract', () => {
  it('uses monotonic session epochs and fences stale state writers', async () => {
    let now = 100;
    const store = makeStore(() => now);
    const first = acquired(await store.acquireSessionLease({
      sessionKey: 'session-1', ownerId: 'worker-a', leaseDurationMs: 50,
    }));
    expect(first).toEqual({ sessionKey: 'session-1', ownerId: 'worker-a', epoch: 1, leaseUntil: 150 });

    now = 120;
    expect(await store.acquireSessionLease({
      sessionKey: 'session-1', ownerId: 'worker-b', leaseDurationMs: 50,
    })).toMatchObject({ kind: 'occupied', ownerId: 'worker-a', epoch: 1 });

    const created = await store.writeSession({
      lease: first, expectedRevision: null, value: { status: 'active' },
    });
    expect(created).toMatchObject({ kind: 'written', record: { revision: 1 } });
    expect(await store.writeSession({
      lease: first, expectedRevision: null, value: { status: 'duplicate-create' },
    })).toMatchObject({ kind: 'conflict', current: { revision: 1 } });

    now = 150;
    const takeover = acquired(await store.acquireSessionLease({
      sessionKey: 'session-1', ownerId: 'worker-b', leaseDurationMs: 50,
    }));
    expect(takeover.epoch).toBe(2);
    now = 151;
    expect(await store.writeSession({
      lease: first, expectedRevision: 1, value: { status: 'late' },
    })).toEqual({ kind: 'stale_lease' });

    expect(await store.writeSession({
      lease: takeover, expectedRevision: 1, value: { status: 'owned-by-b' },
    })).toMatchObject({ kind: 'written', record: { revision: 2, value: { status: 'owned-by-b' } } });
    now = 160;
    expect(await store.releaseSessionLease(takeover)).toMatchObject({
      kind: 'applied', lease: { leaseUntil: 160 },
    });
    const reacquired = acquired(await store.acquireSessionLease({
      sessionKey: 'session-1', ownerId: 'worker-b', leaseDurationMs: 50,
    }));
    expect(reacquired.epoch).toBe(3);
    await store.close();
  });

  it('lists canonical Sessions in stable key order with a bounded cursor', async () => {
    const store = makeStore(() => 100);
    for (const key of ['session-c', 'session-a', 'session-b']) {
      const lease = acquired(await store.acquireSessionLease({
        sessionKey: key,
        ownerId: 'worker-a',
        leaseDurationMs: 50,
      }));
      await store.writeSession({ lease, expectedRevision: null, value: { key } });
    }

    const first = await store.listSessions({ limit: 2 });
    expect(first.records.map(row => row.sessionKey)).toEqual(['session-a', 'session-b']);
    expect(first.nextSessionKey).toBe('session-b');
    const second = await store.listSessions({ afterSessionKey: first.nextSessionKey, limit: 2 });
    expect(second.records.map(row => row.sessionKey)).toEqual(['session-c']);
    expect(second.nextSessionKey).toBeUndefined();
    await expect(store.listSessions({ limit: 0 })).rejects.toThrow(/between 1 and 1000/);
    await store.close();
  });

  it('keeps auxiliary state outside the canonical Session list', async () => {
    const store = makeStore(() => 10);
    const lease = acquired(await store.acquireSessionLease({
      sessionKey: 'auxiliary::recalls::chat-a', ownerId: 'worker-a', leaseDurationMs: 10,
    }));
    await expect(store.writeAuxiliaryState({
      lease, expectedRevision: null, value: { type: 'recalls', ids: ['om_1'] },
    })).resolves.toMatchObject({
      kind: 'written',
      record: { stateKey: 'auxiliary::recalls::chat-a', revision: 1 },
    });
    await expect(store.readAuxiliaryState('auxiliary::recalls::chat-a')).resolves.toMatchObject({
      stateKey: 'auxiliary::recalls::chat-a',
      revision: 1,
      value: { type: 'recalls', ids: ['om_1'] },
    });
    await expect(store.listSessions({ limit: 10 })).resolves.toEqual({ records: [] });
    await store.close();
  });

  it('rejects stale lease renewal and both Session CAS mismatch legs', async () => {
    let now = 1;
    const store = makeStore(() => now);
    const first = acquired(await store.acquireSessionLease({
      sessionKey: 'session-existing', ownerId: 'worker-a', leaseDurationMs: 10,
    }));
    await store.writeSession({ lease: first, expectedRevision: null, value: { revision: 1 } });
    expect(await store.writeSession({
      lease: first, expectedRevision: 2, value: { revision: 2 },
    })).toMatchObject({ kind: 'conflict', current: { revision: 1 } });

    const missing = acquired(await store.acquireSessionLease({
      sessionKey: 'session-missing', ownerId: 'worker-a', leaseDurationMs: 10,
    }));
    expect(await store.writeSession({
      lease: missing, expectedRevision: 1, value: { impossible: true },
    })).toEqual({ kind: 'conflict' });

    now = 11;
    expect(await store.renewSessionLease({ lease: first, leaseDurationMs: 10 }))
      .toEqual({ kind: 'stale' });
    const takeover = acquired(await store.acquireSessionLease({
      sessionKey: 'session-existing', ownerId: 'worker-b', leaseDurationMs: 10,
    }));
    expect(takeover.epoch).toBe(2);
    expect(await store.renewSessionLease({ lease: first, leaseDurationMs: 10 }))
      .toEqual({ kind: 'stale' });
    now = 12;
    expect(await store.renewSessionLease({ lease: takeover, leaseDurationMs: 10 }))
      .toMatchObject({ kind: 'applied', lease: { ownerId: 'worker-b', epoch: 2, leaseUntil: 22 } });
    await store.close();
  });

  it('deduplicates inbox events and serializes each partition without blocking others', async () => {
    let now = 10;
    const store = makeStore(() => now);
    expect(await store.enqueueInbox({
      eventId: 'event-1', partitionKey: 'chat-a', payload: { b: 2, a: 1 }, visibleAt: 0, createdAt: 1,
    })).toEqual({ kind: 'inserted' });
    expect(await store.enqueueInbox({
      eventId: 'event-1', partitionKey: 'chat-a', payload: { a: 1, b: 2 }, visibleAt: 9, createdAt: 9,
    })).toEqual({ kind: 'duplicate' });
    expect(await store.enqueueInbox({
      eventId: 'event-1', partitionKey: 'chat-a', payload: { a: 9 }, visibleAt: 0, createdAt: 1,
    })).toEqual({ kind: 'conflict' });
    expect(await store.enqueueInbox({
      eventId: 'event-1', lane: DURABLE_INBOX_LANE_SESSION_CONTROL,
      partitionKey: 'chat-a', payload: { b: 2, a: 1 }, visibleAt: 0, createdAt: 1,
    })).toEqual({ kind: 'conflict' });
    await store.enqueueInbox({
      eventId: 'event-2', partitionKey: 'chat-a', payload: { n: 2 }, visibleAt: 0, createdAt: 2,
    });
    await store.enqueueInbox({
      eventId: 'event-3', partitionKey: 'chat-b', payload: { n: 3 }, visibleAt: 0, createdAt: 3,
    });

    const first = await store.claimNextInbox({ workerId: 'worker-a', leaseDurationMs: 10 });
    expect(first).toMatchObject({ event: { eventId: 'event-1' }, attempts: 1, claimEpoch: 1 });
    const parallel = await store.claimNextInbox({ workerId: 'worker-b', leaseDurationMs: 10 });
    expect(parallel).toMatchObject({ event: { eventId: 'event-3' } });
    expect(await store.claimNextInbox({ workerId: 'worker-c', leaseDurationMs: 10 })).toBeUndefined();

    now = 11;
    expect(await store.completeInboxClaim(parallel!)).toEqual({ kind: 'applied' });
    now = 20;
    const reclaimed = await store.claimNextInbox({ workerId: 'worker-b', leaseDurationMs: 10 });
    expect(reclaimed).toMatchObject({
      event: { eventId: 'event-1' }, workerId: 'worker-b', attempts: 2, claimEpoch: 2,
    });
    now = 21;
    expect(await store.completeInboxClaim(first!)).toEqual({ kind: 'stale' });
    expect(await store.completeInboxClaim(reclaimed!)).toEqual({ kind: 'applied' });
    expect(await store.claimNextInbox({ workerId: 'worker-c', leaseDurationMs: 10 }))
      .toMatchObject({ event: { eventId: 'event-2' } });
    await store.close();
  });

  it('deduplicates realtime and REST snapshots of one Lark receive event by immutable identity', async () => {
    const store = makeStore(() => 10);
    const eventId = 'im.message.receive_v1:cli_test:om_same';
    const partitionKey = 'lark-message-routing:cli_test:oc_chat';
    expect(await store.enqueueInbox({
      eventId,
      partitionKey,
      payload: {
        version: 1,
        type: 'lark.im.message.receive_v1',
        larkAppId: 'cli_test',
        event: {
          message: {
            message_id: 'om_same', chat_id: 'oc_chat', chat_type: 'group',
            message_type: 'text', content: '{"text":"same"}', create_time: '1',
          },
          sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        },
      },
      visibleAt: 10,
      createdAt: 10,
    })).toEqual({ kind: 'inserted' });
    expect(await store.enqueueInbox({
      eventId,
      partitionKey,
      payload: {
        version: 1,
        type: 'lark.im.message.receive_v1',
        larkAppId: 'cli_test',
        event: {
          message: {
            message_id: 'om_same', chat_id: 'oc_chat', chat_type: 'group',
            msg_type: 'text', body: { content: '{"text":"same"}' }, create_time: '1',
          },
          sender: { sender_id: { open_id: 'ou_user' } },
        },
      },
      visibleAt: 11,
      createdAt: 11,
    })).toEqual({ kind: 'duplicate' });
    for (const changed of [
      { message: { chat_id: 'oc_other' } },
      { message: { content: '{"text":"/restart"}' } },
      { sender: { sender_id: { open_id: 'ou_other' } } },
      { sender: { sender_id: { open_id: 'ou_user', union_id: 'on_other' } } },
    ]) {
      const message = {
        message_id: 'om_same', chat_id: 'oc_chat', chat_type: 'group',
        message_type: 'text', content: '{"text":"same"}', create_time: '1',
        ...(changed.message ?? {}),
      };
      expect(await store.enqueueInbox({
        eventId,
        partitionKey,
        payload: {
          version: 1,
          type: 'lark.im.message.receive_v1',
          larkAppId: 'cli_test',
          event: {
            message,
            sender: changed.sender ?? { sender_id: { open_id: 'ou_user' } },
          },
        },
        visibleAt: 11,
        createdAt: 11,
      })).toEqual({ kind: 'conflict' });
    }
    expect(await store.enqueueInbox({
      eventId,
      partitionKey,
      payload: {
        version: 1,
        type: 'lark.im.message.receive_v1',
        larkAppId: 'cli_test',
        event: {
          event: {
            message: {
              message_id: 'om_same', chat_id: 'oc_chat', chat_type: 'group',
              message_type: 'text', content: '{"text":"same"}', create_time: '1',
            },
            sender: { sender_id: { open_id: 'ou_nested_other' } },
          },
        },
      },
      visibleAt: 11,
      createdAt: 11,
    })).toEqual({ kind: 'conflict' });

    const mentionedEventId = 'im.message.receive_v1:cli_test:om_mentioned';
    const mentioned = {
      version: 1,
      type: 'lark.im.message.receive_v1',
      larkAppId: 'cli_test',
      event: {
        message: {
          message_id: 'om_mentioned', chat_id: 'oc_chat', chat_type: 'group',
          message_type: 'text', content: '{"text":"@user hi"}', create_time: '2',
          mentions: [{ key: '@_user_1', name: 'User', id: { open_id: 'ou_mentioned', union_id: 'on_a' } }],
        },
        sender: { sender_id: { open_id: 'ou_user' } },
      },
    } as const;
    expect(await store.enqueueInbox({
      eventId: mentionedEventId,
      partitionKey,
      payload: mentioned,
      visibleAt: 12,
      createdAt: 12,
    })).toEqual({ kind: 'inserted' });
    expect(await store.enqueueInbox({
      eventId: mentionedEventId,
      partitionKey,
      payload: {
        ...mentioned,
        event: {
          ...mentioned.event,
          message: {
            ...mentioned.event.message,
            mentions: [{ key: '@_user_1', name: 'User', id: { open_id: 'ou_mentioned', union_id: 'on_b' } }],
          },
        },
      },
      visibleAt: 13,
      createdAt: 13,
    })).toEqual({ kind: 'conflict' });
    expect(await store.enqueueInbox({
      eventId: mentionedEventId,
      partitionKey,
      payload: {
        ...mentioned,
        event: {
          ...mentioned.event,
          message: {
            ...mentioned.event.message,
            mentions: [{ key: '@_user_1', name: 'Renamed User', id: { open_id: 'ou_mentioned', union_id: 'on_a' } }],
          },
        },
      },
      visibleAt: 13,
      createdAt: 13,
    })).toEqual({ kind: 'duplicate' });
    const cardEventId = 'im.message.receive_v1:cli_test:om_card';
    const card = {
      ...mentioned,
      event: {
        ...mentioned.event,
        message: {
          ...mentioned.event.message,
          message_id: 'om_card',
          message_type: 'interactive',
          content: '{"title":null,"elements":[[{"tag":"text","text":"请升级至最新版本客户端，以查看内容"}]]}',
        },
      },
    };
    expect(await store.enqueueInbox({
      eventId: cardEventId,
      partitionKey,
      payload: card,
      visibleAt: 14,
      createdAt: 14,
    })).toEqual({ kind: 'inserted' });
    expect(await store.enqueueInbox({
      eventId: cardEventId,
      partitionKey,
      payload: {
        ...card,
        event: {
          ...card.event,
          message: {
            ...card.event.message,
            content: '{"schema":"2.0","body":{"elements":[{"tag":"markdown","content":"same card"}]}}',
          },
        },
      },
      visibleAt: 15,
      createdAt: 15,
    })).toEqual({ kind: 'duplicate' });
    const fullCardEventId = 'im.message.receive_v1:cli_test:om_full_card';
    const fullCard = {
      ...card,
      event: {
        ...card.event,
        message: {
          ...card.event.message,
          message_id: 'om_full_card',
          content: '{"schema":"2.0","body":{"elements":[{"tag":"markdown","content":"first"}]}}',
        },
      },
    };
    expect(await store.enqueueInbox({
      eventId: fullCardEventId,
      partitionKey,
      payload: fullCard,
      visibleAt: 16,
      createdAt: 16,
    })).toEqual({ kind: 'inserted' });
    expect(await store.enqueueInbox({
      eventId: fullCardEventId,
      partitionKey,
      payload: {
        ...fullCard,
        event: {
          ...fullCard.event,
          message: {
            ...fullCard.event.message,
            content: '{"schema":"2.0","body":{"elements":[{"tag":"markdown","content":"changed"}]}}',
          },
        },
      },
      visibleAt: 17,
      createdAt: 17,
    })).toEqual({ kind: 'conflict' });
    expect(await store.enqueueInbox({
      eventId,
      partitionKey,
      payload: {
        version: 1,
        type: 'lark.im.message.receive_v1',
        larkAppId: 'cli_test',
        event: { message: { message_id: 'om_other', chat_id: 'oc_chat' } },
      },
      visibleAt: 12,
      createdAt: 12,
    })).toEqual({ kind: 'conflict' });
    await store.close();
  });

  it('atomically fences inbox insertion with the current ingress lease', async () => {
    let now = 10;
    const store = makeStore(() => now);
    const lease = acquired(await store.acquireSessionLease({
      sessionKey: 'botmux.ingress:lark:cli_test',
      ownerId: 'ingress-a',
      leaseDurationMs: 10,
    }));
    const event = {
      eventId: 'im.message.receive_v1:cli_test:om_fenced',
      partitionKey: 'lark-message-routing:cli_test:oc_chat',
      payload: {
        version: 1,
        type: 'lark.im.message.receive_v1',
        larkAppId: 'cli_test',
        event: { message: { message_id: 'om_fenced', chat_id: 'oc_chat' } },
      },
      visibleAt: 10,
      createdAt: 10,
    } as const;

    await expect(store.enqueueInboxWithLease({ lease, event }))
      .resolves.toEqual({ kind: 'inserted' });
    now = 20;
    await expect(store.enqueueInboxWithLease({ lease, event: { ...event, eventId: 'event-late' } }))
      .resolves.toEqual({ kind: 'stale_lease' });
    expect(await store.claimNextInbox({ workerId: 'worker', leaseDurationMs: 10 }))
      .toMatchObject({ event: { eventId: event.eventId } });
    await store.close();
  });

  it('isolates inbox lanes and lets an owner claim only its local partitions', async () => {
    const store = makeStore(() => 10);
    await store.enqueueInbox({
      eventId: 'control-a', lane: DURABLE_INBOX_LANE_SESSION_CONTROL,
      partitionKey: 'session-a', payload: { action: 'close' }, visibleAt: 0, createdAt: 1,
    });
    await store.enqueueInbox({
      eventId: 'message-a', lane: DURABLE_INBOX_LANE_LARK_MESSAGE,
      partitionKey: 'session-a', payload: { type: 'message' }, visibleAt: 0, createdAt: 2,
    });
    await store.enqueueInbox({
      eventId: 'control-b', lane: DURABLE_INBOX_LANE_SESSION_CONTROL,
      partitionKey: 'session-b', payload: { action: 'resume' }, visibleAt: 0, createdAt: 3,
    });

    expect(await store.claimNextInbox({
      workerId: 'control-none', lane: DURABLE_INBOX_LANE_SESSION_CONTROL,
      partitionKeys: [], leaseDurationMs: 20,
    })).toBeUndefined();
    const message = await store.claimNextInbox({
      workerId: 'message-worker', lane: DURABLE_INBOX_LANE_LARK_MESSAGE,
      leaseDurationMs: 20,
    });
    expect(message).toMatchObject({
      event: { eventId: 'message-a', lane: DURABLE_INBOX_LANE_LARK_MESSAGE },
    });
    const controlB = await store.claimNextInbox({
      workerId: 'owner-b', lane: DURABLE_INBOX_LANE_SESSION_CONTROL,
      partitionKeys: ['session-b'], leaseDurationMs: 20,
    });
    expect(controlB).toMatchObject({
      event: { eventId: 'control-b', lane: DURABLE_INBOX_LANE_SESSION_CONTROL },
    });
    const controlA = await store.claimNextInbox({
      workerId: 'owner-a', lane: DURABLE_INBOX_LANE_SESSION_CONTROL,
      partitionKeys: ['session-a', 'session-a'], leaseDurationMs: 20,
    });
    expect(controlA).toMatchObject({
      event: { eventId: 'control-a', lane: DURABLE_INBOX_LANE_SESSION_CONTROL },
    });
    await store.close();
  });

  it('claims inbox partitions by literal prefix without treating underscores as wildcards', async () => {
    const store = makeStore(() => 10);
    await store.enqueueInbox({
      eventId: 'prefix-other', lane: DURABLE_INBOX_LANE_SESSION_CONTROL,
      partitionKey: 'lark-session-control:cliXtest:remote', payload: {}, visibleAt: 0, createdAt: 1,
    });
    await store.enqueueInbox({
      eventId: 'prefix-match', lane: DURABLE_INBOX_LANE_SESSION_CONTROL,
      partitionKey: 'lark-session-control:cli_test:local', payload: {}, visibleAt: 0, createdAt: 2,
    });

    const claim = await store.claimNextInbox({
      workerId: 'prefix-worker',
      lane: DURABLE_INBOX_LANE_SESSION_CONTROL,
      partitionKeyPrefix: 'lark-session-control:cli_test:',
      leaseDurationMs: 20,
    });
    expect(claim?.event.eventId).toBe('prefix-match');
    await expect(store.claimNextInbox({
      workerId: 'invalid-filter',
      lane: DURABLE_INBOX_LANE_SESSION_CONTROL,
      partitionKeys: ['lark-session-control:cli_test:local'],
      partitionKeyPrefix: 'lark-session-control:cli_test:',
      leaseDurationMs: 20,
    })).rejects.toThrow('mutually exclusive');
    await store.close();
  });

  it('orders one partition by store insertion sequence instead of client timestamps or ids', async () => {
    let now = 10;
    const store = makeStore(() => now);
    await store.enqueueInbox({
      eventId: 'event-z-first', partitionKey: 'chat-a', payload: { order: 1 },
      visibleAt: 0, createdAt: 9_000,
    });
    await store.enqueueInbox({
      eventId: 'event-a-second', partitionKey: 'chat-a', payload: { order: 2 },
      visibleAt: 0, createdAt: 1,
    });

    const first = await store.claimNextInbox({ workerId: 'worker-a', leaseDurationMs: 20 });
    expect(first?.event.eventId).toBe('event-z-first');
    expect(await store.claimNextInbox({ workerId: 'worker-b', leaseDurationMs: 20 })).toBeUndefined();
    now = 11;
    expect(await store.completeInboxClaim(first!)).toEqual({ kind: 'applied' });
    const second = await store.claimNextInbox({ workerId: 'worker-b', leaseDurationMs: 20 });
    expect(second?.event.eventId).toBe('event-a-second');
    await store.close();
  });

  it('backfills deterministic inbox and outbox sequence rows when order tables are missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-durable-sequence-migration-'));
    tempDirs.push(dir);
    const path = join(dir, 'coordination.db');
    const first = new SqliteDurableCoordinationStore(path, { now: () => 10 });
    await first.enqueueInbox({
      eventId: 'legacy-b', partitionKey: 'chat-a', payload: { order: 2 }, visibleAt: 0, createdAt: 2,
    });
    await first.enqueueInbox({
      eventId: 'legacy-a', partitionKey: 'chat-a', payload: { order: 1 }, visibleAt: 0, createdAt: 1,
    });
    const lease = acquired(await first.acquireSessionLease({
      sessionKey: 'legacy-session', ownerId: 'legacy-worker', leaseDurationMs: 100,
    }));
    await first.enqueueOutbox({
      lease,
      message: {
        messageId: 'legacy-outbox-b', sessionKey: 'legacy-session', payload: { order: 2 },
        visibleAt: 0, createdAt: 2,
      },
    });
    await first.enqueueOutbox({
      lease,
      message: {
        messageId: 'legacy-outbox-a', sessionKey: 'legacy-session', payload: { order: 1 },
        visibleAt: 0, createdAt: 1,
      },
    });
    await first.close();

    const raw = openDatabaseSyncOrThrow(path);
    raw.exec('DROP TABLE durable_inbox_order; DROP TABLE durable_outbox_order;');
    raw.close();

    const reopened = new SqliteDurableCoordinationStore(path, { now: () => 10 });
    const claim = await reopened.claimNextInbox({ workerId: 'worker-a', leaseDurationMs: 20 });
    expect(claim?.event.eventId).toBe('legacy-a');
    const reservation = await reopened.reserveNextOutbox({ workerId: 'sender-a', leaseDurationMs: 20 });
    expect(reservation?.record.messageId).toBe('legacy-outbox-a');
    await reopened.close();
  });

  it('upgrades version 1 inbox rows into the default Lark message lane', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-durable-lane-migration-'));
    tempDirs.push(dir);
    const path = join(dir, 'coordination.db');
    const first = new SqliteDurableCoordinationStore(path, { now: () => 10 });
    await first.enqueueInbox({
      eventId: 'legacy-message', partitionKey: 'chat-a', payload: {}, visibleAt: 0, createdAt: 1,
    });
    await first.close();

    const raw = openDatabaseSyncOrThrow(path);
    raw.exec('DROP INDEX durable_inbox_lane_claim_idx;');
    raw.exec('DROP INDEX durable_inbox_lane_partition_claim_idx;');
    raw.exec('ALTER TABLE durable_inbox DROP COLUMN lane;');
    raw.prepare(
      'UPDATE durable_coordination_meta SET schema_version = 1 WHERE singleton = 1',
    ).run();
    raw.close();

    const reopened = new SqliteDurableCoordinationStore(path, { now: () => 10 });
    const claim = await reopened.claimNextInbox({
      workerId: 'message-worker',
      lane: DURABLE_INBOX_LANE_LARK_MESSAGE,
      leaseDurationMs: 20,
    });
    expect(claim).toMatchObject({
      event: { eventId: 'legacy-message', lane: DURABLE_INBOX_LANE_LARK_MESSAGE },
    });
    await reopened.close();
  });

  it('upgrades version 2 stores with control operations and auxiliary state', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-durable-control-migration-'));
    tempDirs.push(dir);
    const path = join(dir, 'coordination.db');
    const first = new SqliteDurableCoordinationStore(path, { now: () => 10 });
    await first.close();

    const raw = openDatabaseSyncOrThrow(path);
    raw.exec('DROP TABLE durable_control_operations;');
    raw.prepare(
      'UPDATE durable_coordination_meta SET schema_version = 2 WHERE singleton = 1',
    ).run();
    raw.close();

    const reopened = new SqliteDurableCoordinationStore(path, { now: () => 11 });
    const lease = acquired(await reopened.acquireSessionLease({
      sessionKey: 'session-migrated', ownerId: 'worker-a', leaseDurationMs: 100,
    }));
    expect(await reopened.enqueueControlOperation({
      lease,
      operation: {
        operationId: 'control-migrated',
        sessionKey: 'session-migrated',
        payload: { action: 'close' },
        createdAt: 11,
      },
    })).toEqual({ kind: 'inserted' });
    expect(await reopened.readControlOperation('control-migrated')).toMatchObject({
      state: 'pending', attempts: 0,
    });
    await reopened.close();

    const migrated = openDatabaseSyncOrThrow(path);
    expect(migrated.prepare(
      'SELECT schema_version FROM durable_coordination_meta WHERE singleton = 1',
    ).get()).toEqual({ schema_version: 6 });
    migrated.close();
  });

  it('upgrades version 3 stores with the auxiliary state table', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-durable-auxiliary-migration-'));
    tempDirs.push(dir);
    const path = join(dir, 'coordination.db');
    const first = new SqliteDurableCoordinationStore(path, { now: () => 10 });
    await first.close();

    const raw = openDatabaseSyncOrThrow(path);
    raw.exec('DROP TABLE durable_auxiliary_state;');
    raw.prepare(
      'UPDATE durable_coordination_meta SET schema_version = 3 WHERE singleton = 1',
    ).run();
    raw.close();

    const reopened = new SqliteDurableCoordinationStore(path, { now: () => 11 });
    const lease = acquired(await reopened.acquireSessionLease({
      sessionKey: 'auxiliary::migrated', ownerId: 'worker-a', leaseDurationMs: 100,
    }));
    await expect(reopened.writeAuxiliaryState({
      lease, expectedRevision: null, value: { migrated: true },
    })).resolves.toMatchObject({ kind: 'written', record: { revision: 1 } });
    await reopened.close();
  });

  it('fences outbox FIFO independently per session lane', async () => {
    const store = makeStore(() => 1);
    const lease = acquired(await store.acquireSessionLease({
      sessionKey: 'session-lanes', ownerId: 'worker-a', leaseDurationMs: 100,
    }));
    const enqueue = async (messageId: string, closeCommand = false) => {
      await store.enqueueOutbox({
        lease,
        message: {
          messageId, sessionKey: 'session-lanes', payload: {}, visibleAt: 1, createdAt: 1,
          ...(closeCommand ? { fifoLane: DURABLE_OUTBOX_FIFO_LANE_LARK_CLOSE_COMMAND } : {}),
        },
      });
    };
    await enqueue('card-ambiguous');
    await enqueue('close-notice-1', true);
    await enqueue('ordinary-main');
    await enqueue('close-notice-2', true);

    const card = await store.reserveNextOutbox({ workerId: 'sender-card', leaseDurationMs: 20 });
    expect(card?.record.messageId).toBe('card-ambiguous');
    const cardAttempt = await store.beginOutboxAttempt({ reservation: card! });
    if (cardAttempt.kind !== 'applied') throw new Error('expected card attempt');
    await store.markOutboxAmbiguous({ attempt: cardAttempt.attempt, error: 'card outcome unknown' });

    const firstNotice = await store.reserveNextOutbox({ workerId: 'sender-notice-1', leaseDurationMs: 20 });
    expect(firstNotice?.record.messageId).toBe('close-notice-1');
    const firstNoticeAttempt = await store.beginOutboxAttempt({ reservation: firstNotice! });
    if (firstNoticeAttempt.kind !== 'applied') throw new Error('expected notice attempt');
    await store.markOutboxAmbiguous({ attempt: firstNoticeAttempt.attempt, error: 'notice outcome unknown' });
    expect(await store.reserveNextOutbox({ workerId: 'sender-blocked', leaseDurationMs: 20 })).toBeUndefined();

    await store.completeOutboxAttempt({
      attempt: firstNoticeAttempt.attempt, receipt: { platformMessageId: 'om_late_notice' },
    });
    const secondNotice = await store.reserveNextOutbox({ workerId: 'sender-notice-2', leaseDurationMs: 20 });
    expect(secondNotice?.record.messageId).toBe('close-notice-2');
    expect(await store.reserveNextOutbox({ workerId: 'sender-main', leaseDurationMs: 20 })).toBeUndefined();
    await store.close();
  });

  it('keeps ambiguous reconciliation FIFO isolated per session lane', async () => {
    // Sync-resolution regression: the master-new reserveAmbiguousOutbox fence
    // must carry the same fifo_lane predicate as reserveNextOutbox. A fresh
    // cross-lane ambiguous row (too new to be a reconciliation candidate) must
    // not fence an older ambiguous row in the close-command lane.
    let clock = 100;
    const dir = mkdtempSync(join(tmpdir(), 'botmux-durable-ambiguous-lane-'));
    tempDirs.push(dir);
    const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'), { now: () => clock });
    const lease = acquired(await store.acquireSessionLease({
      sessionKey: 'session-amb-lanes', ownerId: 'worker-a', leaseDurationMs: 1000,
    }));
    const enqueue = async (messageId: string, lane: 'main' | typeof DURABLE_OUTBOX_FIFO_LANE_LARK_CLOSE_COMMAND) => {
      await store.enqueueOutbox({
        lease,
        message: {
          messageId, sessionKey: 'session-amb-lanes', payload: {}, visibleAt: 1, createdAt: 1,
          fifoLane: lane,
        },
      });
    };
    await enqueue('main-cross', 'main');
    await enqueue('close-target', DURABLE_OUTBOX_FIFO_LANE_LARK_CLOSE_COMMAND);

    clock = 1000;
    const mainRes = await store.reserveNextOutbox({ workerId: 'w', leaseDurationMs: 20 });
    expect(mainRes?.record.messageId).toBe('main-cross');
    const mainBegin = await store.beginOutboxAttempt({ reservation: mainRes! });
    if (mainBegin.kind !== 'applied') throw new Error('expected main attempt');
    clock = 9000;
    await store.markOutboxAmbiguous({ attempt: mainBegin.attempt, error: 'main outcome unknown' });

    clock = 100;
    const closeRes = await store.reserveNextOutbox({ workerId: 'w', leaseDurationMs: 20 });
    expect(closeRes?.record.messageId).toBe('close-target');
    const closeBegin = await store.beginOutboxAttempt({ reservation: closeRes! });
    if (closeBegin.kind !== 'applied') throw new Error('expected close attempt');
    await store.markOutboxAmbiguous({ attempt: closeBegin.attempt, error: 'close outcome unknown' });

    clock = 10_000;
    const reconciled = await store.reserveAmbiguousOutbox({
      workerId: 'amb', leaseDurationMs: 20, minAmbiguousAgeMs: 5000,
    });
    expect(reconciled?.record.messageId).toBe('close-target');
    await store.close();
  });

  it('migrates persisted text-close notices into the close-command lane', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-durable-close-lane-migration-'));
    tempDirs.push(dir);
    const path = join(dir, 'coordination.db');
    const first = new SqliteDurableCoordinationStore(path, { now: () => 1 });
    const lease = acquired(await first.acquireSessionLease({
      sessionKey: 'session-migrated-close', ownerId: 'worker-a', leaseDurationMs: 100,
    }));
    const operationId = 'lark-command.session-control:cli_test:om_close';
    await first.enqueueControlOperation({
      lease,
      operation: {
        operationId, sessionKey: 'session-migrated-close', createdAt: 1,
        payload: { action: 'close' },
      },
    });
    const operationAttempt = await first.beginControlOperationAttempt({ lease, operationId });
    if (operationAttempt.kind !== 'applied') throw new Error('expected control attempt');
    expect(await first.completeControlOperationAttempt({
      attempt: operationAttempt.attempt,
      result: {
        version: 1, type: 'botmux.lark.session-control-result',
        action: 'close', sessionId: 'session-migrated-close', status: 'closed',
      },
    })).toMatchObject({ kind: 'applied' });
    const digest = createHash('sha256').update(operationId, 'utf8').digest('hex');
    const noticeId = `control_notice_${digest}`;
    for (const messageId of [`control_update_${digest}`, noticeId, 'control_notice_unrelated']) {
      await first.enqueueOutbox({
        lease,
        message: {
          messageId, sessionKey: 'session-migrated-close', payload: {}, visibleAt: 1, createdAt: 1,
        },
      });
    }
    const card = await first.reserveNextOutbox({ workerId: 'sender-card', leaseDurationMs: 20 });
    const cardAttempt = await first.beginOutboxAttempt({ reservation: card! });
    if (cardAttempt.kind !== 'applied') throw new Error('expected card attempt');
    await first.markOutboxAmbiguous({ attempt: cardAttempt.attempt, error: 'legacy card outcome unknown' });
    await first.close();

    const legacy = openDatabaseSyncOrThrow(path);
    legacy.exec('ALTER TABLE durable_outbox DROP COLUMN fifo_lane;');
    legacy.prepare(
      'UPDATE durable_coordination_meta SET schema_version = 4 WHERE singleton = 1',
    ).run();
    legacy.close();

    const reopened = new SqliteDurableCoordinationStore(path, { now: () => 2 });
    const legacyReplay = {
      lease,
      message: {
        messageId: noticeId, sessionKey: 'session-migrated-close', payload: {}, visibleAt: 1, createdAt: 1,
      },
    };
    expect(await reopened.enqueueOutbox(legacyReplay)).toEqual({ kind: 'duplicate' });
    expect(await reopened.enqueueOutbox({
      ...legacyReplay,
      message: { ...legacyReplay.message, fifoLane: 'main' as const },
    })).toEqual({ kind: 'conflict' });
    const notice = await reopened.reserveNextOutbox({ workerId: 'sender-notice', leaseDurationMs: 20 });
    expect(notice?.record.messageId).toBe(noticeId);
    const noticeAttempt = await reopened.beginOutboxAttempt({ reservation: notice! });
    if (noticeAttempt.kind !== 'applied') throw new Error('expected migrated notice attempt');
    await reopened.completeOutboxAttempt({
      attempt: noticeAttempt.attempt, receipt: { platformMessageId: 'om_migrated_notice' },
    });
    expect(await reopened.reserveNextOutbox({ workerId: 'sender-main', leaseDurationMs: 20 })).toBeUndefined();
    await reopened.close();

    const migrated = openDatabaseSyncOrThrow(path);
    expect(migrated.prepare('SELECT fifo_lane FROM durable_outbox WHERE message_id = ?').get(noticeId))
      .toEqual({ fifo_lane: DURABLE_OUTBOX_FIFO_LANE_LARK_CLOSE_COMMAND });
    expect(migrated.prepare('SELECT fifo_lane FROM durable_outbox WHERE message_id = ?').get(`control_update_${digest}`))
      .toEqual({ fifo_lane: 'main' });
    expect(migrated.prepare('SELECT fifo_lane FROM durable_outbox WHERE message_id = ?').get('control_notice_unrelated'))
      .toEqual({ fifo_lane: 'main' });
    expect(migrated.prepare(
      'SELECT schema_version FROM durable_coordination_meta WHERE singleton = 1',
    ).get()).toEqual({ schema_version: 6 });
    migrated.close();
  });

  it('retries claimed inbox work only after the requested visibility time', async () => {
    let now = 1;
    const store = makeStore(() => now);
    await store.enqueueInbox({
      eventId: 'event-retry', partitionKey: 'chat-a', payload: {}, visibleAt: 0, createdAt: 1,
    });
    await store.enqueueInbox({
      eventId: 'event-later', partitionKey: 'chat-a', payload: {}, visibleAt: 0, createdAt: 2,
    });
    const claim = await store.claimNextInbox({ workerId: 'worker-a', leaseDurationMs: 20 });
    now = 2;
    expect(await store.retryInboxClaim({ claim: claim!, visibleAt: 30 })).toEqual({ kind: 'applied' });
    now = 29;
    expect(await store.claimNextInbox({ workerId: 'worker-b', leaseDurationMs: 20 })).toBeUndefined();
    now = 30;
    const retried = await store.claimNextInbox({ workerId: 'worker-b', leaseDurationMs: 20 });
    expect(retried).toMatchObject({ event: { eventId: 'event-retry' }, attempts: 2 });
    expect(await store.claimNextInbox({ workerId: 'worker-c', leaseDurationMs: 20 })).toBeUndefined();
    now = 31;
    expect(await store.completeInboxClaim(retried!)).toEqual({ kind: 'applied' });
    expect(await store.claimNextInbox({ workerId: 'worker-c', leaseDurationMs: 20 }))
      .toMatchObject({ event: { eventId: 'event-later' } });
    await store.close();
  });

  it('rejects inbox renewal after expiry or takeover', async () => {
    let now = 1;
    const store = makeStore(() => now);
    await store.enqueueInbox({
      eventId: 'event-renew', partitionKey: 'chat-a', payload: {}, visibleAt: 0, createdAt: 1,
    });
    const first = await store.claimNextInbox({ workerId: 'worker-a', leaseDurationMs: 10 });
    if (!first) throw new Error('expected first inbox claim');
    now = 11;
    expect(await store.renewInboxClaim({ claim: first, leaseDurationMs: 10 }))
      .toEqual({ kind: 'stale' });
    const takeover = await store.claimNextInbox({ workerId: 'worker-b', leaseDurationMs: 10 });
    if (!takeover) throw new Error('expected inbox takeover');
    expect(takeover.claimEpoch).toBe(2);
    expect(await store.renewInboxClaim({ claim: first, leaseDurationMs: 10 }))
      .toEqual({ kind: 'stale' });
    now = 12;
    expect(await store.renewInboxClaim({ claim: takeover, leaseDurationMs: 10 }))
      .toMatchObject({ kind: 'applied', claim: { workerId: 'worker-b', claimEpoch: 2, claimUntil: 22 } });
    await store.close();
  });

  it('fences stale inbox tokens after the same worker reclaims an expired event', async () => {
    let now = 1;
    const store = makeStore(() => now);
    await store.enqueueInbox({
      eventId: 'event-same-worker-reclaim', partitionKey: 'chat-a', payload: {}, visibleAt: 0, createdAt: 1,
    });
    const first = await store.claimNextInbox({ workerId: 'worker-a', leaseDurationMs: 10 });
    if (!first) throw new Error('expected first inbox claim');

    now = 11;
    const reclaimed = await store.claimNextInbox({ workerId: 'worker-a', leaseDurationMs: 10 });
    if (!reclaimed) throw new Error('expected same-worker inbox reclaim');
    expect(reclaimed).toMatchObject({ workerId: 'worker-a', claimEpoch: 2, attempts: 2, claimUntil: 21 });

    now = 12;
    expect(await store.renewInboxClaim({ claim: first, leaseDurationMs: 10 }))
      .toEqual({ kind: 'stale' });
    expect(await store.completeInboxClaim(first)).toEqual({ kind: 'stale' });
    expect(await store.retryInboxClaim({ claim: first, visibleAt: 30 }))
      .toEqual({ kind: 'stale' });

    const renewed = await store.renewInboxClaim({ claim: reclaimed, leaseDurationMs: 10 });
    expect(renewed).toMatchObject({
      kind: 'applied', claim: { workerId: 'worker-a', claimEpoch: 2, claimUntil: 22 },
    });
    if (renewed.kind !== 'applied') throw new Error('expected reclaimed inbox renewal');
    expect(await store.completeInboxClaim(renewed.claim)).toEqual({ kind: 'applied' });
    await store.close();
  });

  it('fences outbox creation and keeps a stable message id across safe retries', async () => {
    let now = 100;
    const store = makeStore(() => now);
    const lease = acquired(await store.acquireSessionLease({
      sessionKey: 'session-1', ownerId: 'worker-a', leaseDurationMs: 50,
    }));
    const message = {
      messageId: 'message-1', sessionKey: 'session-1', payload: { text: 'hello' }, visibleAt: 100, createdAt: 100,
    } as const;
    now = 101;
    expect(await store.enqueueOutbox({ lease, message })).toEqual({ kind: 'inserted' });
    now = 102;
    expect(await store.enqueueOutbox({ lease, message })).toEqual({ kind: 'duplicate' });
    expect(await store.enqueueOutbox({
      lease, message: { ...message, payload: { text: 'changed' } },
    })).toEqual({ kind: 'conflict' });
    expect(await store.enqueueOutbox({
      lease,
      message: { ...message, messageId: 'message-2', payload: { text: 'second' }, createdAt: 101 },
    })).toEqual({ kind: 'inserted' });

    const reservation = await store.reserveNextOutbox({ workerId: 'sender-a', leaseDurationMs: 20 });
    now = 103;
    const firstAttempt = await store.beginOutboxAttempt({ reservation: reservation! });
    expect(firstAttempt).toMatchObject({ kind: 'applied', attempt: { attempt: 1 } });
    if (firstAttempt.kind !== 'applied') throw new Error('expected first attempt');
    now = 104;
    expect(await store.retryOutboxAttempt({
      attempt: firstAttempt.attempt, visibleAt: 130, error: 'connection refused before dispatch',
    })).toMatchObject({ kind: 'applied', record: { state: 'pending', attempts: 1 } });
    now = 129;
    expect(await store.reserveNextOutbox({ workerId: 'sender-b', leaseDurationMs: 20 })).toBeUndefined();

    now = 130;
    const retried = await store.reserveNextOutbox({ workerId: 'sender-b', leaseDurationMs: 20 });
    now = 131;
    const secondAttempt = await store.beginOutboxAttempt({ reservation: retried! });
    expect(secondAttempt).toMatchObject({ kind: 'applied', attempt: { attempt: 2 } });
    if (secondAttempt.kind !== 'applied') throw new Error('expected second attempt');
    now = 132;
    expect(await store.completeOutboxAttempt({
      attempt: secondAttempt.attempt, receipt: { platformMessageId: 'om_1' },
    })).toMatchObject({
      kind: 'applied',
      record: { state: 'delivered', attempts: 2, receipt: { platformMessageId: 'om_1' } },
    });
    const secondMessage = await store.reserveNextOutbox({ workerId: 'sender-c', leaseDurationMs: 20 });
    expect(secondMessage).toMatchObject({ record: { messageId: 'message-2' } });
    now = 133;
    const secondMessageAttempt = await store.beginOutboxAttempt({ reservation: secondMessage! });
    if (secondMessageAttempt.kind !== 'applied') throw new Error('expected second message attempt');
    now = 134;
    expect(await store.completeOutboxAttempt({
      attempt: secondMessageAttempt.attempt, receipt: { platformMessageId: 'om_2' },
    })).toMatchObject({ kind: 'applied', record: { state: 'delivered' } });
    now = 200;
    expect(await store.reserveNextOutbox({ workerId: 'sender-c', leaseDurationMs: 20 })).toBeUndefined();

    const takeover = acquired(await store.acquireSessionLease({
      sessionKey: 'session-1', ownerId: 'worker-b', leaseDurationMs: 50,
    }));
    expect(takeover.epoch).toBe(2);
    expect(await store.enqueueOutbox({
      lease, message: { ...message, messageId: 'late-message' },
    })).toEqual({ kind: 'stale_lease' });
    await store.close();
  });

  it('orders one Session outbox by store insertion sequence instead of client timestamps or ids', async () => {
    let now = 10;
    const store = makeStore(() => now);
    const lease = acquired(await store.acquireSessionLease({
      sessionKey: 'session-order', ownerId: 'worker-a', leaseDurationMs: 100,
    }));
    await store.enqueueOutbox({
      lease,
      message: {
        messageId: 'message-z-first', sessionKey: 'session-order', payload: { order: 1 },
        visibleAt: 0, createdAt: 9_000,
      },
    });
    await store.enqueueOutbox({
      lease,
      message: {
        messageId: 'message-a-second', sessionKey: 'session-order', payload: { order: 2 },
        visibleAt: 0, createdAt: 1,
      },
    });

    const first = await store.reserveNextOutbox({ workerId: 'sender-a', leaseDurationMs: 20 });
    expect(first?.record.messageId).toBe('message-z-first');
    const attempt = await store.beginOutboxAttempt({ reservation: first! });
    if (attempt.kind !== 'applied') throw new Error('expected first outbox attempt');
    now = 11;
    expect(await store.completeOutboxAttempt({
      attempt: attempt.attempt, receipt: { platformMessageId: 'om_first' },
    })).toMatchObject({ kind: 'applied', record: { state: 'delivered' } });
    const second = await store.reserveNextOutbox({ workerId: 'sender-b', leaseDurationMs: 20 });
    expect(second?.record.messageId).toBe('message-a-second');
    await store.close();
  });

  it('allows outbox delivery for different sessions to run in parallel', async () => {
    let now = 1;
    const store = makeStore(() => now);
    const leaseA = acquired(await store.acquireSessionLease({
      sessionKey: 'session-a', ownerId: 'worker-a', leaseDurationMs: 100,
    }));
    const leaseB = acquired(await store.acquireSessionLease({
      sessionKey: 'session-b', ownerId: 'worker-b', leaseDurationMs: 100,
    }));
    await store.enqueueOutbox({
      lease: leaseA,
      message: { messageId: 'message-a', sessionKey: 'session-a', payload: {}, visibleAt: 1, createdAt: 1 },
    });
    await store.enqueueOutbox({
      lease: leaseB,
      message: { messageId: 'message-b', sessionKey: 'session-b', payload: {}, visibleAt: 1, createdAt: 2 },
    });

    expect(await store.reserveNextOutbox({ workerId: 'sender-a', leaseDurationMs: 10 }))
      .toMatchObject({ record: { messageId: 'message-a' } });
    expect(await store.reserveNextOutbox({ workerId: 'sender-b', leaseDurationMs: 10 }))
      .toMatchObject({ record: { messageId: 'message-b' } });
    await store.close();
  });

  it('turns an expired side-effect attempt ambiguous instead of replaying it', async () => {
    let now = 1;
    const store = makeStore(() => now);
    const lease = acquired(await store.acquireSessionLease({
      sessionKey: 'session-1', ownerId: 'worker-a', leaseDurationMs: 100,
    }));
    await store.enqueueOutbox({
      lease,
      message: {
        messageId: 'message-ambiguous', sessionKey: 'session-1', payload: { text: 'hello' },
        visibleAt: 1, createdAt: 1,
      },
    });
    now = 2;
    const reservation = await store.reserveNextOutbox({ workerId: 'sender-a', leaseDurationMs: 10 });
    now = 3;
    const begun = await store.beginOutboxAttempt({ reservation: reservation! });
    if (begun.kind !== 'applied') throw new Error('expected begun attempt');

    now = 12;
    expect(await store.reserveNextOutbox({ workerId: 'sender-b', leaseDurationMs: 10 })).toBeUndefined();
    expect(await store.readOutbox('message-ambiguous')).toMatchObject({
      state: 'ambiguous', attempts: 1, lastError: 'delivery attempt lease expired before receipt',
    });
    expect(await store.retryOutboxAttempt({
      attempt: begun.attempt, visibleAt: 30, error: 'must not reopen result-unknown work',
    })).toEqual({ kind: 'stale' });
    expect(await store.markOutboxAmbiguous({
      attempt: begun.attempt, error: 'already ambiguous',
    })).toEqual({ kind: 'stale' });
    expect(await store.readOutbox('message-ambiguous')).toMatchObject({
      state: 'ambiguous', attempts: 1,
    });
    // Exact delayed receipt may still settle the same attempt. A different claim epoch/attempt cannot.
    now = 13;
    expect(await store.completeOutboxAttempt({
      attempt: { ...begun.attempt, attempt: begun.attempt.attempt + 1 },
      receipt: { platformMessageId: 'om_wrong_attempt' },
    })).toEqual({ kind: 'stale' });
    expect(await store.completeOutboxAttempt({
      attempt: begun.attempt, receipt: { platformMessageId: 'om_late' },
    })).toMatchObject({ kind: 'applied', record: { state: 'delivered' } });
    now = 14;
    expect(await store.completeOutboxAttempt({
      attempt: { ...begun.attempt, claimEpoch: begun.attempt.claimEpoch + 1 },
      receipt: { platformMessageId: 'om_wrong' },
    })).toEqual({ kind: 'stale' });

    await store.enqueueOutbox({
      lease,
      message: {
        messageId: 'message-explicit-ambiguous', sessionKey: 'session-1', payload: { text: 'later' },
        visibleAt: 14, createdAt: 2,
      },
    });
    const nextReservation = await store.reserveNextOutbox({ workerId: 'sender-a', leaseDurationMs: 10 });
    const nextAttempt = await store.beginOutboxAttempt({ reservation: nextReservation! });
    if (nextAttempt.kind !== 'applied') throw new Error('expected explicit ambiguous attempt');
    expect(await store.markOutboxAmbiguous({
      attempt: nextAttempt.attempt, error: 'transport outcome unknown',
    })).toMatchObject({ kind: 'applied', record: { state: 'ambiguous' } });
    expect(await store.retryOutboxAttempt({
      attempt: nextAttempt.attempt, visibleAt: 40, error: 'must stay ambiguous',
    })).toEqual({ kind: 'stale' });
    expect(await store.completeOutboxAttempt({
      attempt: nextAttempt.attempt, receipt: { platformMessageId: 'om_delayed' },
    })).toMatchObject({ kind: 'applied', record: { state: 'delivered' } });
    await store.close();
  });

  it('atomically commits canonical control state, permanent proof and idempotent outbox', async () => {
    let now = 10;
    const store = makeStore(() => now);
    const lease = acquired(await store.acquireSessionLease({
      sessionKey: 'session-atomic', ownerId: 'worker-a', leaseDurationMs: 100,
    }));
    await store.writeSession({ lease, expectedRevision: null, value: { status: 'active' } });
    const operation = {
      operationId: 'control-atomic', sessionKey: 'session-atomic', payload: { action: 'close' }, createdAt: 1,
    } as const;
    await store.enqueueControlOperation({ lease, operation });
    const begun = await store.beginControlOperationAttempt({ lease, operationId: operation.operationId });
    if (begun.kind !== 'applied') throw new Error('expected control attempt');
    await store.completeControlOperationAttempt({ attempt: begun.attempt, result: { status: 'closed' } });
    await store.enqueueOutbox({
      lease,
      message: {
        messageId: 'control_update_atomic', sessionKey: 'session-atomic', payload: { content: 'original' },
        visibleAt: 10, createdAt: 1,
      },
    });

    expect(await store.commitControlOperationCanonical({
      lease,
      operationId: operation.operationId,
      expectedRevision: 1,
      value: { status: 'closed' },
      outbox: [{
        messageId: 'control_update_atomic', sessionKey: 'session-atomic', payload: { content: 'conflict' },
        visibleAt: 10, createdAt: 1,
      }],
    })).toEqual({ kind: 'outbox_conflict', messageId: 'control_update_atomic' });
    expect(await store.readSession('session-atomic')).toMatchObject({ revision: 1, value: { status: 'active' } });
    expect((await store.readControlOperation(operation.operationId))?.reconciliation).toBeUndefined();
    expect(await store.readOutbox('control_update_atomic')).toMatchObject({ payload: { content: 'original' } });
    expect(await store.readOutbox('control_notice_atomic')).toBeUndefined();

    expect(await store.commitControlOperationCanonical({
      lease,
      operationId: operation.operationId,
      expectedRevision: 1,
      value: { status: 'closed' },
      outbox: [
        { messageId: 'batch-duplicate', sessionKey: 'session-atomic', payload: { content: 'one' }, visibleAt: 10, createdAt: 1 },
        { messageId: 'batch-duplicate', sessionKey: 'session-atomic', payload: { content: 'two' }, visibleAt: 10, createdAt: 1 },
      ],
    })).toEqual({ kind: 'outbox_conflict', messageId: 'batch-duplicate' });
    expect(await store.readSession('session-atomic')).toMatchObject({ revision: 1, value: { status: 'active' } });
    expect((await store.readControlOperation(operation.operationId))?.reconciliation).toBeUndefined();
    expect(await store.readOutbox('batch-duplicate')).toBeUndefined();

    expect(await store.commitControlOperationCanonical({
      lease,
      operationId: operation.operationId,
      expectedRevision: 1,
      value: { status: 'closed' },
      outbox: [
        {
          messageId: 'control_notice_atomic', sessionKey: 'session-atomic', payload: { content: 'closed' },
          visibleAt: 10, createdAt: 1,
        },
        {
          messageId: 'control_update_atomic', sessionKey: 'session-atomic', payload: { content: 'original' },
          visibleAt: 10, createdAt: 1,
        },
      ],
    })).toMatchObject({ kind: 'written', record: { revision: 2, value: { status: 'closed' } } });
    expect((await store.readControlOperation(operation.operationId))?.reconciliation)
      .toMatchObject({ kind: 'canonical_commit', canonicalRevision: 2 });
    expect(await store.readOutbox('control_notice_atomic')).toMatchObject({ payload: { content: 'closed' } });
    expect(await store.readOutbox('control_update_atomic')).toMatchObject({ payload: { content: 'original' } });

    const committedRecord = await store.readSession('session-atomic');
    const committedOperation = await store.readControlOperation(operation.operationId);
    expect(await store.commitControlOperationCanonical({
      lease,
      operationId: operation.operationId,
      expectedRevision: 2,
      value: { status: 'closed' },
      outbox: [
        {
          messageId: 'control_notice_atomic', sessionKey: 'session-atomic', payload: { content: 'closed' },
          visibleAt: 10, createdAt: 1,
        },
        {
          messageId: 'control_update_atomic', sessionKey: 'session-atomic', payload: { content: 'original' },
          visibleAt: 10, createdAt: 1,
        },
      ],
    })).toEqual({ kind: 'written', record: committedRecord });
    expect(await store.readSession('session-atomic')).toEqual(committedRecord);
    expect(await store.readControlOperation(operation.operationId)).toEqual(committedOperation);

    now = 111;
    expect(await store.commitControlOperationCanonical({
      lease,
      operationId: operation.operationId,
      expectedRevision: 2,
      value: { status: 'active' },
      outbox: [],
    })).toEqual({ kind: 'stale_lease' });
    expect(await store.readSession('session-atomic')).toMatchObject({ revision: 2, value: { status: 'closed' } });
    await store.close();
  });

  it('deduplicates stable control operation ids and only retries proven pre-effect failures', async () => {
    let now = 1;
    const store = makeStore(() => now);
    const lease = acquired(await store.acquireSessionLease({
      sessionKey: 'session-control', ownerId: 'worker-a', leaseDurationMs: 100,
    }));
    const operation = {
      operationId: 'control:event-1',
      sessionKey: 'session-control',
      payload: { action: 'close', expectedGeneration: 3 },
      createdAt: 1,
    } as const;
    await expect(store.enqueueControlOperation({
      lease,
      operation: { ...operation, sessionKey: 'session-other' },
    })).rejects.toThrow(/sessionKey must match the fencing lease/);
    expect(await store.enqueueControlOperation({ lease, operation })).toEqual({ kind: 'inserted' });
    expect(await store.enqueueControlOperation({
      lease, operation: { ...operation, createdAt: 99 },
    })).toEqual({ kind: 'duplicate' });
    expect(await store.enqueueControlOperation({
      lease, operation: { ...operation, payload: { action: 'resume' } },
    })).toEqual({ kind: 'conflict' });

    now = 2;
    const first = await store.beginControlOperationAttempt({
      lease, operationId: operation.operationId,
    });
    expect(first).toMatchObject({
      kind: 'applied',
      record: { state: 'attempting', attempts: 1, originEpoch: 1 },
      attempt: { ownerId: 'worker-a', leaseEpoch: 1, attempt: 1 },
    });
    if (first.kind !== 'applied') throw new Error('expected first control attempt');
    expect(await store.completeControlOperationAttempt({
      attempt: { ...first.attempt, sessionKey: 'session-other' },
      result: { closed: true },
    })).toEqual({ kind: 'stale' });
    now = 3;
    expect(await store.retryControlOperationAttempt({
      attempt: first.attempt,
      error: 'provider rejected before dispatch',
    })).toMatchObject({
      kind: 'applied', record: { state: 'pending', attempts: 1 },
    });
    expect(await store.completeControlOperationAttempt({
      attempt: first.attempt, result: { closed: true },
    })).toEqual({ kind: 'stale' });

    now = 4;
    const second = await store.beginControlOperationAttempt({
      lease, operationId: operation.operationId,
    });
    expect(second).toMatchObject({
      kind: 'applied', record: { state: 'attempting', attempts: 2 },
    });
    if (second.kind !== 'applied') throw new Error('expected second control attempt');
    expect(await store.markControlOperationAmbiguous({
      attempt: first.attempt,
      error: 'old attempt must not mutate the new attempt',
    })).toEqual({ kind: 'stale' });
    now = 5;
    expect(await store.completeControlOperationAttempt({
      attempt: second.attempt,
      result: { status: 'closed', remoteGeneration: 3 },
    })).toMatchObject({
      kind: 'applied',
      record: {
        state: 'completed',
        attempts: 2,
        result: { status: 'closed', remoteGeneration: 3 },
      },
    });
    expect(await store.beginControlOperationAttempt({
      lease, operationId: operation.operationId,
    })).toMatchObject({ kind: 'not_pending', record: { state: 'completed' } });
    await store.close();
  });

  it('rejects stale begin tokens and freezes the same owner after its lease epoch changes', async () => {
    let now = 1;
    const store = makeStore(() => now);
    const firstLease = acquired(await store.acquireSessionLease({
      sessionKey: 'session-same-owner', ownerId: 'worker-a', leaseDurationMs: 10,
    }));
    await store.enqueueControlOperation({
      lease: firstLease,
      operation: {
        operationId: 'control:pending-stale-lease',
        sessionKey: 'session-same-owner',
        payload: { action: 'close' },
        createdAt: 1,
      },
    });
    await store.enqueueControlOperation({
      lease: firstLease,
      operation: {
        operationId: 'control:same-owner-new-epoch',
        sessionKey: 'session-same-owner',
        payload: { action: 'resume' },
        createdAt: 1,
      },
    });
    expect(await store.beginControlOperationAttempt({
      lease: firstLease,
      operationId: 'control:same-owner-new-epoch',
    })).toMatchObject({ kind: 'applied', attempt: { leaseEpoch: 1 } });

    now = 11;
    const takeover = acquired(await store.acquireSessionLease({
      sessionKey: 'session-same-owner', ownerId: 'worker-a', leaseDurationMs: 100,
    }));
    expect(takeover.epoch).toBe(2);
    expect(await store.beginControlOperationAttempt({
      lease: firstLease,
      operationId: 'control:pending-stale-lease',
    })).toEqual({ kind: 'stale_lease' });
    expect(await store.beginControlOperationAttempt({
      lease: takeover,
      operationId: 'control:same-owner-new-epoch',
    })).toMatchObject({
      kind: 'not_pending',
      record: {
        state: 'ambiguous',
        attempts: 1,
        lastError: 'control attempt lost its session lease before result',
      },
    });
    await store.close();
  });

  it('freezes an attempting control operation on lease takeover but accepts its exact late result', async () => {
    let now = 1;
    const store = makeStore(() => now);
    const firstLease = acquired(await store.acquireSessionLease({
      sessionKey: 'session-takeover', ownerId: 'worker-a', leaseDurationMs: 10,
    }));
    await store.enqueueControlOperation({
      lease: firstLease,
      operation: {
        operationId: 'control:takeover',
        sessionKey: 'session-takeover',
        payload: { action: 'resume' },
        createdAt: 1,
      },
    });
    const begun = await store.beginControlOperationAttempt({
      lease: firstLease, operationId: 'control:takeover',
    });
    if (begun.kind !== 'applied') throw new Error('expected begun control attempt');

    now = 11;
    const takeover = acquired(await store.acquireSessionLease({
      sessionKey: 'session-takeover', ownerId: 'worker-b', leaseDurationMs: 100,
    }));
    expect(takeover.epoch).toBe(2);
    expect(await store.beginControlOperationAttempt({
      lease: takeover, operationId: 'control:takeover',
    })).toMatchObject({
      kind: 'not_pending',
      record: {
        state: 'ambiguous',
        attempts: 1,
        lastError: 'control attempt lost its session lease before result',
      },
    });
    expect(await store.retryControlOperationAttempt({
      attempt: begun.attempt, error: 'must not replay result-unknown work',
    })).toEqual({ kind: 'stale' });

    now = 12;
    expect(await store.completeControlOperationAttempt({
      attempt: begun.attempt,
      result: { status: 'resumed', generation: 4 },
    })).toMatchObject({
      kind: 'applied',
      record: { state: 'completed', result: { status: 'resumed', generation: 4 } },
    });
    await store.close();
  });

  it('leaves ambiguous control work closed until backend reconciliation proves the outcome', async () => {
    let now = 1;
    const store = makeStore(() => now);
    const firstLease = acquired(await store.acquireSessionLease({
      sessionKey: 'session-reconcile', ownerId: 'worker-a', leaseDurationMs: 10,
    }));
    await store.enqueueControlOperation({
      lease: firstLease,
      operation: {
        operationId: 'control:reconcile-completed',
        sessionKey: 'session-reconcile',
        payload: { action: 'close' },
        createdAt: 1,
      },
    });
    const firstAttempt = await store.beginControlOperationAttempt({
      lease: firstLease, operationId: 'control:reconcile-completed',
    });
    if (firstAttempt.kind !== 'applied') throw new Error('expected first reconcile attempt');

    now = 11;
    const takeover = acquired(await store.acquireSessionLease({
      sessionKey: 'session-reconcile', ownerId: 'worker-b', leaseDurationMs: 100,
    }));
    await store.beginControlOperationAttempt({
      lease: takeover, operationId: 'control:reconcile-completed',
    });
    await expect(store.reconcileControlOperation({
      lease: takeover,
      operationId: 'control:reconcile-completed',
      expectedAttempt: 1,
      outcome: { kind: 'completed', result: {}, evidence: null },
    })).rejects.toThrow(/evidence must be non-null/);
    expect(await store.reconcileControlOperation({
      lease: firstLease,
      operationId: 'control:reconcile-completed',
      expectedAttempt: 1,
      outcome: { kind: 'completed', result: {}, evidence: { source: 'backend' } },
    })).toEqual({ kind: 'stale_lease' });
    expect(await store.reconcileControlOperation({
      lease: takeover,
      operationId: 'control:reconcile-completed',
      expectedAttempt: 2,
      outcome: { kind: 'completed', result: {}, evidence: { source: 'backend' } },
    })).toEqual({ kind: 'stale' });
    expect(await store.reconcileControlOperation({
      lease: takeover,
      operationId: 'control:reconcile-completed',
      expectedAttempt: 1,
      outcome: {
        kind: 'completed',
        result: { status: 'closed' },
        evidence: { source: 'backend', remoteState: 'missing' },
      },
    })).toMatchObject({
      kind: 'applied',
      record: {
        state: 'completed',
        result: { status: 'closed' },
        reconciliation: {
          kind: 'completed', evidence: { source: 'backend', remoteState: 'missing' },
        },
      },
    });

    now = 12;
    await store.enqueueControlOperation({
      lease: takeover,
      operation: {
        operationId: 'control:reconcile-not-applied',
        sessionKey: 'session-reconcile',
        payload: { action: 'resume' },
        createdAt: 12,
      },
    });
    const notAppliedAttempt = await store.beginControlOperationAttempt({
      lease: takeover, operationId: 'control:reconcile-not-applied',
    });
    if (notAppliedAttempt.kind !== 'applied') throw new Error('expected not-applied attempt');
    expect(await store.markControlOperationAmbiguous({
      attempt: notAppliedAttempt.attempt, error: 'transport result unknown',
    })).toMatchObject({ kind: 'applied', record: { state: 'ambiguous' } });
    now = 13;
    expect(await store.reconcileControlOperation({
      lease: takeover,
      operationId: 'control:reconcile-not-applied',
      expectedAttempt: 1,
      outcome: {
        kind: 'not_applied',
        evidence: { source: 'backend', terminal: true },
        error: 'backend proved the request was not applied',
      },
    })).toMatchObject({
      kind: 'applied',
      record: {
        state: 'pending',
        attempts: 1,
        reconciliation: {
          kind: 'not_applied', evidence: { source: 'backend', terminal: true },
        },
      },
    });
    expect(await store.reconcileControlOperation({
      lease: takeover,
      operationId: 'control:reconcile-not-applied',
      expectedAttempt: 1,
      outcome: {
        kind: 'completed',
        result: { status: 'must-not-complete-pending' },
        evidence: { source: 'backend', terminal: true },
      },
    })).toEqual({ kind: 'stale' });
    expect(await store.completeControlOperationAttempt({
      attempt: notAppliedAttempt.attempt,
      result: { status: 'resumed' },
    })).toEqual({ kind: 'stale' });
    const retried = await store.beginControlOperationAttempt({
      lease: takeover, operationId: 'control:reconcile-not-applied',
    });
    expect(retried).toMatchObject({
      kind: 'applied', record: { state: 'attempting', attempts: 2 },
    });
    await store.close();
  });

  it('persists coordination state across store reopen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-durable-coordination-'));
    tempDirs.push(dir);
    const path = join(dir, 'coordination.db');
    let now = 1;
    const first = new SqliteDurableCoordinationStore(path, { now: () => now });
    const lease = acquired(await first.acquireSessionLease({
      sessionKey: 'session-1', ownerId: 'worker-a', leaseDurationMs: 10,
    }));
    now = 2;
    await first.writeSession({ lease, expectedRevision: null, value: { persisted: true } });
    await first.close();

    const reopened = new SqliteDurableCoordinationStore(path, { now: () => now });
    expect(await reopened.readSession('session-1')).toMatchObject({
      revision: 1, value: { persisted: true }, updatedAt: 2,
    });
    now = 11;
    const takeover = acquired(await reopened.acquireSessionLease({
      sessionKey: 'session-1', ownerId: 'worker-b', leaseDurationMs: 10,
    }));
    expect(takeover.epoch).toBe(2);
    await reopened.close();
  });

  it('supports readSessionLease, listAuxiliaryStates, outbox larkAppId scoping, and ambiguous outbox reconciliation', async () => {
    let now = 100;
    const store = makeStore(() => now);
    const lease = acquired(await store.acquireSessionLease({
      sessionKey: 'sess-1', ownerId: 'owner-a', leaseDurationMs: 50,
    }));
    expect(await store.readSessionLease('sess-1')).toEqual(lease);
    now = 150;
    expect(await store.readSessionLease('sess-1')).toBeUndefined();

    // listAuxiliaryStates pages by prefix
    now = 200;
    for (const suffix of ['a', 'b', 'c']) {
      const key = `auxiliary::pref::${suffix}`;
      const auxLease = acquired(await store.acquireSessionLease({
        sessionKey: key, ownerId: 'owner-a', leaseDurationMs: 50,
      }));
      await store.writeAuxiliaryState({ lease: auxLease, expectedRevision: null, value: { suffix } });
    }
    const page1 = await store.listAuxiliaryStates({ prefix: 'auxiliary::pref::', limit: 2 });
    expect(page1.records.map(r => r.stateKey)).toEqual(['auxiliary::pref::a', 'auxiliary::pref::b']);
    expect(page1.nextStateKey).toBe('auxiliary::pref::b');
    const page2 = await store.listAuxiliaryStates({
      prefix: 'auxiliary::pref::', afterStateKey: page1.nextStateKey, limit: 2,
    });
    expect(page2.records.map(r => r.stateKey)).toEqual(['auxiliary::pref::c']);
    expect(page2.nextStateKey).toBeUndefined();

    // outbox larkAppId scoping + ambiguous reserve/requeue/abandon
    const outLease = acquired(await store.acquireSessionLease({
      sessionKey: 'sess-out', ownerId: 'owner-a', leaseDurationMs: 500,
    }));
    await store.enqueueOutbox({
      lease: outLease,
      message: {
        messageId: 'out-1',
        sessionKey: 'sess-out',
        payload: { larkAppId: 'cli_a', text: 'first' },
        visibleAt: now,
        createdAt: now,
      },
    });
    expect(await store.reserveNextOutbox({ workerId: 'w-b', leaseDurationMs: 50, larkAppId: 'cli_b' })).toBeUndefined();
    const reserved = await store.reserveNextOutbox({ workerId: 'w-a', leaseDurationMs: 50, larkAppId: 'cli_a' });
    const begun = await store.beginOutboxAttempt({ reservation: reserved! });
    if (begun.kind !== 'applied') throw new Error('expected applied');
    await store.markOutboxAmbiguous({ attempt: begun.attempt, error: 'timeout' });

    // Too fresh to reserve as ambiguous
    expect(await store.reserveAmbiguousOutbox({
      workerId: 'reconciler', leaseDurationMs: 50, minAmbiguousAgeMs: 100, larkAppId: 'cli_a',
    })).toBeUndefined();

    now = 350;
    const amb1 = await store.reserveAmbiguousOutbox({
      workerId: 'reconciler', leaseDurationMs: 50, minAmbiguousAgeMs: 100, larkAppId: 'cli_a',
    });
    expect(amb1?.record.messageId).toBe('out-1');
    const requeued = await store.requeueAmbiguousOutbox({ reservation: amb1!, error: 'safe retry' });
    expect(requeued).toMatchObject({ kind: 'applied', record: { state: 'pending' } });

    // Re-attempt, mark ambiguous again, then abandon
    const reserved2 = await store.reserveNextOutbox({ workerId: 'w-a', leaseDurationMs: 50, larkAppId: 'cli_a' });
    const begun2 = await store.beginOutboxAttempt({ reservation: reserved2! });
    if (begun2.kind !== 'applied') throw new Error('expected applied');
    await store.markOutboxAmbiguous({ attempt: begun2.attempt, error: 'timeout-2' });
    now = 500;
    const amb2 = await store.reserveAmbiguousOutbox({
      workerId: 'reconciler', leaseDurationMs: 50, minAmbiguousAgeMs: 100, larkAppId: 'cli_a',
    });
    const abandoned = await store.abandonAmbiguousOutbox({
      reservation: amb2!,
      receipt: { kind: 'abandoned', reason: 'expired' },
      error: 'expired',
    });
    expect(abandoned).toMatchObject({ kind: 'applied', record: { state: 'delivered' } });
    await store.close();
  });

  it('fences deleteAuxiliaryState by lease and exact revision CAS', async () => {
    let now = 100;
    const store = makeStore(() => now);
    const key = 'auxiliary::gc-test::k1';
    const lease = acquired(await store.acquireSessionLease({
      sessionKey: key, ownerId: 'owner-a', leaseDurationMs: 100,
    }));

    expect(await store.deleteAuxiliaryState({ lease, expectedRevision: 1 }))
      .toEqual({ kind: 'not_found' });

    const w1 = await store.writeAuxiliaryState({
      lease, expectedRevision: null, value: { v: 1 },
    });
    expect(w1).toMatchObject({ kind: 'written', record: { revision: 1 } });

    const w2 = await store.writeAuxiliaryState({
      lease, expectedRevision: 1, value: { v: 2 },
    });
    expect(w2).toMatchObject({ kind: 'written', record: { revision: 2 } });

    // Stale expectedRevision returns conflict and preserves the row.
    expect(await store.deleteAuxiliaryState({ lease, expectedRevision: 1 }))
      .toMatchObject({ kind: 'conflict', current: { stateKey: key, revision: 2, value: { v: 2 } } });
    expect(await store.readAuxiliaryState(key)).toMatchObject({ revision: 2 });

    // Expired lease returns stale_lease and preserves the row.
    now = 250;
    expect(await store.deleteAuxiliaryState({ lease, expectedRevision: 2 }))
      .toEqual({ kind: 'stale_lease' });
    expect(await store.readAuxiliaryState(key)).toMatchObject({ revision: 2 });

    // Fresh lease with exact expectedRevision deletes cleanly.
    const lease2 = acquired(await store.acquireSessionLease({
      sessionKey: key, ownerId: 'owner-b', leaseDurationMs: 100,
    }));
    expect(await store.deleteAuxiliaryState({ lease: lease2, expectedRevision: 2 }))
      .toEqual({ kind: 'deleted' });
    expect(await store.readAuxiliaryState(key)).toBeUndefined();
    expect(await store.deleteAuxiliaryState({ lease: lease2, expectedRevision: 2 }))
      .toEqual({ kind: 'not_found' });

    // Recreating a deleted key must advance revision monotonically past deleted
    // revisions so a stale caller holding an older expectedRevision cannot delete
    // the new incarnation (ABA prevention).
    const recreated = await store.writeAuxiliaryState({
      lease: lease2, expectedRevision: null, value: { v: 'recreated' },
    });
    expect(recreated).toMatchObject({ kind: 'written', record: { stateKey: key, revision: 3 } });
    expect(await store.deleteAuxiliaryState({ lease: lease2, expectedRevision: 1 }))
      .toMatchObject({ kind: 'conflict', current: { stateKey: key, revision: 3, value: { v: 'recreated' } } });
    expect(await store.deleteAuxiliaryState({ lease: lease2, expectedRevision: 2 }))
      .toMatchObject({ kind: 'conflict', current: { stateKey: key, revision: 3, value: { v: 'recreated' } } });
    expect(await store.readAuxiliaryState(key)).toMatchObject({ revision: 3, value: { v: 'recreated' } });
    await store.close();
  });

  it('reports inbox row lifecycle states accurately via readInboxStatus (#4070)', async () => {
    let now = 1_000;
    const store = makeStore(() => now);
    const eventId = 'evt-status-1';

    expect(await store.readInboxStatus(eventId)).toBeUndefined();

    expect(await store.enqueueInbox({
      eventId,
      partitionKey: 'part-1',
      payload: { msg: 'hi' },
      visibleAt: now,
      createdAt: now,
    })).toEqual({ kind: 'inserted' });
    expect(await store.readInboxStatus(eventId)).toEqual({
      eventId,
      state: 'queued',
      updatedAt: 1_000,
    });

    now = 2_000;
    const claim = await store.claimNextInbox({
      workerId: 'w1',
      partitionKeys: ['part-1'],
      leaseDurationMs: 10_000,
    });
    expect(claim?.event.eventId).toBe(eventId);
    expect(await store.readInboxStatus(eventId)).toEqual({
      eventId,
      state: 'claimed',
      updatedAt: 2_000,
    });

    now = 3_000;
    expect(await store.retryInboxClaim({ claim: claim!, visibleAt: 3_500 })).toEqual({ kind: 'applied' });
    expect(await store.readInboxStatus(eventId)).toEqual({
      eventId,
      state: 'queued',
      updatedAt: 3_000,
    });

    now = 4_000;
    const claim2 = await store.claimNextInbox({
      workerId: 'w2',
      partitionKeys: ['part-1'],
      leaseDurationMs: 10_000,
    });
    now = 5_000;
    expect(await store.completeInboxClaim(claim2!)).toEqual({ kind: 'applied' });
    expect(await store.readInboxStatus(eventId)).toEqual({
      eventId,
      state: 'completed',
      updatedAt: 5_000,
      completedAt: 5_000,
    });

    await store.close();
  });
});
