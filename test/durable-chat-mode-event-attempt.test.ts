import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockLarkGet = vi.fn();
vi.mock('../src/im/lark/lark-get.js', () => ({
  larkGet: (...args: any[]) => mockLarkGet(...args),
  larkRequestDeadline: () => undefined,
}));
vi.mock('../src/bot-registry.js', () => ({ getBotClient: vi.fn(() => ({})) }));
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  createChatModeEventAttempt,
  getChatMode,
  getChatModeStrict,
  getLastKnownChatMode,
  type ChatModeEventAttempt,
} from '../src/im/lark/client.js';
import { ChatModeEventAttemptRegistry } from '../src/im/lark/chat-mode-event-attempt.js';
import {
  createOrderingChatModeWarmer,
  resolveLarkInboxOrdering,
} from '../src/services/durable-inbox-ordering.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import {
  durableLarkMessageEvent,
  parseDurableLarkMessageClaim,
} from '../src/services/durable-inbox-shadow.js';

const APP = 'cli_chat_mode_event_attempt';
const CHAT = 'oc_chat_mode_event_attempt';

function inbound(messageId: string, chatId: string) {
  return {
    sender: { sender_type: 'user' },
    message: {
      message_id: messageId,
      chat_id: chatId,
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text: 'hello' }),
    },
  };
}

let chatSequence = 0;

describe('durable chat-mode event attempts', () => {
  const dirs: string[] = [];
  const stores = new Set<SqliteDurableCoordinationStore>();
  let registry: ChatModeEventAttemptRegistry;
  let store: SqliteDurableCoordinationStore;
  let dir: string;
  let chatId: string;
  let warmer: ReturnType<typeof createOrderingChatModeWarmer>;

  const newStore = (path: string): SqliteDurableCoordinationStore => {
    const opened = new SqliteDurableCoordinationStore(path, { now: () => 1_000 });
    stores.add(opened);
    return opened;
  };

  const ingest = async (messageId: string): Promise<string> => {
    const eventId = `im.message.receive_v1:${APP}:${messageId}`;
    registry.acquire(eventId, APP, chatId);
    // Deliberately finish the warmer before ordering starts. Global single-flight
    // alone cannot cover this serial shape once its Promise has settled.
    await warmer(chatId, eventId);
    let background: Promise<unknown> | undefined;
    resolveLarkInboxOrdering({
      data: inbound(messageId, chatId),
      chatId,
      lastKnownChatMode: id => getLastKnownChatMode(APP, id),
      refreshChatMode: id => {
        const attempt = registry.peek(eventId);
        background = attempt?.larkAppId === APP && attempt.chatId === id
          ? attempt.resolveLenient()
          : getChatMode(APP, id);
      },
    });
    await background;
    await store.enqueueInbox(durableLarkMessageEvent({
      larkAppId: APP,
      eventId,
      partitionKey: `lark-message-routing:${APP}:${chatId}`,
      data: inbound(messageId, chatId),
      now: 1_000,
    }));
    return eventId;
  };

  const consume = async (messageId: string, expected: 'group' | 'topic' = 'group'): Promise<void> => {
    const claim = await store.claimNextInbox({ workerId: 'event-attempt-worker', leaseDurationMs: 60_000 });
    expect(claim?.event.eventId).toBe(`im.message.receive_v1:${APP}:${messageId}`);
    const message = parseDurableLarkMessageClaim(claim!);
    const attempt = registry.claim(message.eventId, APP, chatId, claim);
    try {
      // This is the same method decideRoutingWithSource invokes from the
      // canonical in-memory context; the dispatcher wiring has its own test.
      await expect(attempt.resolveLenient()).resolves.toBe(expected);
    } finally {
      registry.release(message.eventId, attempt);
      await store.completeInboxClaim(claim!);
    }
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-11T00:00:00Z'));
    mockLarkGet.mockReset();
    chatId = `${CHAT}_${chatSequence++}`;
    registry = new ChatModeEventAttemptRegistry(createChatModeEventAttempt);
    dir = mkdtempSync(join(tmpdir(), 'botmux-chat-mode-event-attempt-'));
    dirs.push(dir);
    store = newStore(join(dir, 'coordination.sqlite'));
    warmer = createOrderingChatModeWarmer({
      lastKnownChatMode: id => getLastKnownChatMode(APP, id),
      fetchChatMode: (chatId, eventId) => eventId
        ? registry.acquire(eventId, APP, chatId).resolveStrict()
        : getChatModeStrict(APP, chatId),
      timeoutMs: 300,
    });
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const opened of stores) await opened.close();
    stores.clear();
    for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true });
  });

  it('uses one request across serial warmer, ordering and consumer stages, then retries the next event', async () => {
    mockLarkGet.mockRejectedValue(new Error('timeout of 15000ms exceeded'));

    const firstEvent = await ingest('om_event_serial_1');
    // Raw failure remains strict-unknown even though the lenient route is group.
    await expect(registry.peek(firstEvent)!.resolveStrict()).resolves.toBe('unknown');
    await consume('om_event_serial_1');
    expect(mockLarkGet).toHaveBeenCalledOnce();

    // The consumer released the first event. No settled failure is retained for
    // the next durable event, so recovery can succeed on that later query.
    mockLarkGet.mockResolvedValue({ code: 0, data: { chat_mode: 'group' } });
    await ingest('om_event_serial_2');
    await consume('om_event_serial_2');
    expect(mockLarkGet).toHaveBeenCalledTimes(2);
    expect(getCachedModeForAssertion(chatId)).toBe('group');
  });

  it('keeps a raw attempt for each overlapping event while the client coalesces their underlying call', async () => {
    let rejectLookup!: (error: Error) => void;
    mockLarkGet.mockReturnValueOnce(new Promise((_, reject) => { rejectLookup = reject; }));

    const first = ingest('om_event_overlap_1');
    const second = ingest('om_event_overlap_2');
    expect(mockLarkGet).toHaveBeenCalledOnce();
    rejectLookup(new Error('read ECONNRESET'));
    await Promise.all([first, second]);

    await consume('om_event_overlap_1');
    await consume('om_event_overlap_2');
    // Both events acquired their attempt while the global lookup was pending;
    // neither may need a compensating query merely because the warmer coalesced.
    expect(mockLarkGet).toHaveBeenCalledOnce();

    mockLarkGet.mockRejectedValue(new Error('read ECONNRESET'));
    await ingest('om_event_after_overlap');
    await consume('om_event_after_overlap');
    expect(mockLarkGet).toHaveBeenCalledTimes(2);
  });

  it('re-queries after the process-local registry is replaced and SQLite is reopened', async () => {
    mockLarkGet.mockRejectedValue(new Error('read ECONNRESET'));
    await ingest('om_event_registry_restart');
    await store.close();
    stores.delete(store);

    // The durable eventId survives; the old in-memory Promise does not.
    registry = new ChatModeEventAttemptRegistry(createChatModeEventAttempt);
    store = newStore(join(dir, 'coordination.sqlite'));
    await consume('om_event_registry_restart');
    expect(mockLarkGet).toHaveBeenCalledTimes(2);
  });

  it('does not release the original queued attempt when a duplicate arrives', async () => {
    mockLarkGet.mockResolvedValueOnce({ code: 0, data: { chat_mode: 'topic' } });
    await getChatModeStrict(APP, chatId);
    vi.advanceTimersByTime(5 * 60 * 1000 + 1);
    mockLarkGet.mockRejectedValueOnce(new Error('read ECONNRESET'));
    const eventId = await ingest('om_event_duplicate_delivery');

    const originalAttempt = registry.peek(eventId);
    expect(originalAttempt).toBeDefined();
    const duplicateResult = await store.enqueueInbox(durableLarkMessageEvent({
      larkAppId: APP,
      eventId,
      partitionKey: `lark-message-routing:${APP}:${chatId}`,
      data: inbound('om_event_duplicate_delivery', chatId),
      now: 1_000,
    }));
    expect(duplicateResult).toEqual({ kind: 'duplicate' });
    // Duplicate ingestion deliberately has no delivery-side release. The real
    // consumer may have claimed SQLite but not yet entered canonical dispatch.
    expect(registry.peek(eventId)).toBe(originalAttempt);

    // A fresh query here would see the API failure and incorrectly route group.
    mockLarkGet.mockResolvedValue({ code: 500, msg: 'still unavailable' });
    await consume('om_event_duplicate_delivery', 'topic');
    expect(mockLarkGet).toHaveBeenCalledTimes(2);
  });

  it('fences consumer release and replaces an older claim incarnation', () => {
    const factory = (larkAppId: string, chatId: string): ChatModeEventAttempt => ({
      larkAppId,
      chatId,
      resolveStrict: vi.fn(async () => 'unknown' as const),
      resolveLenient: vi.fn(async () => 'group' as const),
    });
    const local = new ChatModeEventAttemptRegistry(factory);
    const first = local.acquire('event-retry', APP, CHAT);
    expect(local.acquire('event-retry', APP, CHAT)).toBe(first);

    local.release('event-retry', first);
    const second = local.acquire('event-retry', APP, CHAT);
    expect(second).not.toBe(first);
    local.release('event-retry', first);
    expect(local.peek('event-retry')).toBe(second);

    const firstClaim = {};
    const replacementClaim = {};
    expect(local.claim('event-retry', APP, CHAT, firstClaim)).toBe(second);
    const replacement = local.claim('event-retry', APP, CHAT, replacementClaim);
    expect(replacement).not.toBe(second);
    local.release('event-retry', second);
    expect(local.peek('event-retry')).toBe(replacement);
    local.release('event-retry', replacement);
    expect(local.peek('event-retry')).toBeUndefined();
  });
});

function getCachedModeForAssertion(chatId: string) {
  return getLastKnownChatMode(APP, chatId)?.mode;
}
