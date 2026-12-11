/**
 * Ordering key for one durable Lark message row.
 *
 * The inbox partition is the whole chat, so a follow-up waiting on one topic
 * (busy turn, pending provider receipt) used to hold back every other topic of
 * the same group. Rows that carry different ordering keys no longer wait for
 * each other; rows without a key stay barriers for the whole partition.
 *
 * In a topic group, replies with a native topic anchor share the root's key,
 * including attachments and slash commands. At the group top level, only
 * readable non-command text seeds a keyed row; commands such as /grant must
 * still keep their place in the whole-chat FIFO.
 */
import type { ChatMode } from '../im/lark/client.js';
import type { DurableLarkMessageEventType } from './durable-inbox-shadow.js';

const MAX_ORDERING_KEY_LENGTH = 256;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function plainText(messageType: unknown, content: unknown): string | undefined {
  if (typeof content !== 'string') return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(content); } catch { return undefined; }
  const body = record(parsed);
  if (!body) return undefined;
  if (messageType === 'text') return typeof body.text === 'string' ? body.text : undefined;
  if (messageType === 'post') {
    const post = record(body.content) ? body : record(body.zh_cn) ?? record(body.en_us) ?? body;
    const blocks = Array.isArray(post?.content) ? post.content : [];
    const parts: string[] = [];
    for (const line of blocks) {
      if (!Array.isArray(line)) continue;
      for (const item of line) {
        const node = record(item);
        if (node?.tag === 'text' && typeof node.text === 'string') parts.push(node.text);
      }
    }
    return parts.join('');
  }
  return undefined;
}

/** Whether the visible text starts with a slash command once @mentions are removed. */
function looksLikeCommand(text: string): boolean {
  const withoutMentions = text.replace(/@_user_\d+/g, '').replace(/<at\b[^>]*>.*?<\/at>/g, '');
  return withoutMentions.trimStart().startsWith('/');
}

/** Where a row's ordering came from, or why it stays a whole-chat barrier; for the enqueue log. */
export type LarkInboxOrdering =
  | { orderingKey: string; source: 'topic' | 'receive-row' }
  | { orderingKey?: undefined; reason: string };

function messageOf(data: unknown): Record<string, unknown> | undefined {
  const value = record(data);
  return record(value?.message) ?? record(record(value?.event)?.message);
}

/** Top-level text and posts can seed independent topics unless they are commands. */
function topicSeedBarrier(message: Record<string, unknown>): string | undefined {
  const messageType = message.message_type;
  if (messageType !== 'text' && messageType !== 'post') return 'not-text';
  const text = plainText(messageType, message.content);
  if (text === undefined) return 'no-text';
  return looksLikeCommand(text) ? 'command' : undefined;
}

function validOrderingKey(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_ORDERING_KEY_LENGTH && /^om_[A-Za-z0-9_-]+$/.test(value);
}

export function larkInboxOrdering(input: {
  eventType?: DurableLarkMessageEventType;
  data: unknown;
  chatMode: ChatMode | undefined;
}): LarkInboxOrdering {
  if ((input.eventType ?? 'lark.im.message.receive_v1') !== 'lark.im.message.receive_v1') {
    return { reason: 'event-type' };
  }
  if (input.chatMode === undefined) return { reason: 'chat-mode-unknown' };
  if (input.chatMode !== 'topic') return { reason: 'not-topic-chat' };
  const message = messageOf(input.data);
  if (!message) return { reason: 'no-message' };
  if (message.chat_type !== 'group') return { reason: 'not-group-message' };
  const { root_id: rootId, thread_id: threadId, message_id: messageId } = message;
  if (threadId != null && threadId !== '') {
    if (typeof threadId !== 'string' || !/^omt_[A-Za-z0-9_-]{1,196}$/.test(threadId)) {
      return { reason: 'no-anchor' };
    }
    if (rootId != null && rootId !== '') {
      return validOrderingKey(rootId) ? { orderingKey: rootId, source: 'topic' } : { reason: 'no-anchor' };
    }
  }
  // A quoted top-level message may carry root_id without thread_id. It is
  // not a reply in that topic; a native topic seed can carry only thread_id.
  const barrier = topicSeedBarrier(message);
  if (barrier) return { reason: barrier };
  return validOrderingKey(messageId) ? { orderingKey: messageId, source: 'topic' } : { reason: 'no-anchor' };
}

export function larkInboxOrderingKey(input: {
  eventType?: DurableLarkMessageEventType;
  data: unknown;
  chatMode: ChatMode | undefined;
}): string | undefined {
  return larkInboxOrdering(input).orderingKey;
}

/**
 * Ordering for a newly ingested message, from this process's chat-topology
 * cache. A missing topology leaves the row a whole-chat barrier, so a stale one
 * is still used: a chat almost never switches between topic and flat mode,
 * while every first message after a restart or a quiet spell would otherwise
 * become a barrier that a failing row could hold for its whole retry budget.
 * A missing or stale entry is refreshed in the background for the next row.
 */
export function resolveLarkInboxOrdering(input: {
  eventType?: DurableLarkMessageEventType;
  data: unknown;
  chatId: string | undefined;
  lastKnownChatMode: (chatId: string) => { mode: ChatMode; fresh: boolean } | undefined;
  refreshChatMode: (chatId: string) => void;
}): LarkInboxOrdering {
  if (!input.chatId) return { reason: 'no-chat' };
  const known = input.lastKnownChatMode(input.chatId);
  if (!known?.fresh) input.refreshChatMode(input.chatId);
  return larkInboxOrdering({ eventType: input.eventType, data: input.data, chatMode: known?.mode });
}

export function resolveLarkInboxOrderingKey(
  input: Parameters<typeof resolveLarkInboxOrdering>[0],
): string | undefined {
  return resolveLarkInboxOrdering(input).orderingKey;
}

/**
 * Ordering for an edit (`im.message.updated_v1`) of a message.
 *
 * An edit carries no thread_id, and root_id alone is not a topic signal (the
 * quote-bubble UI sets it on top-level messages), so its own fields cannot
 * place it. The receive row of the same message already did: the edit joins
 * that row's key, regardless of the edited content. If the receive row is
 * missing or a barrier, the edit stays a barrier too.
 */
export async function resolveLarkUpdatedOrdering(input: {
  larkAppId: string;
  data: unknown;
  readOrderingKey: ((eventId: string) => Promise<{ orderingKey: string | null } | undefined>) | undefined;
  timeoutMs: number;
}): Promise<LarkInboxOrdering> {
  if (!input.readOrderingKey) return { reason: 'store-unsupported' };
  const message = messageOf(input.data);
  if (!message) return { reason: 'no-message' };
  const messageId = message.message_id;
  if (!validOrderingKey(messageId)) return { reason: 'no-message' };
  if (message.chat_type !== 'group') return { reason: 'not-group-message' };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let row: { orderingKey: string | null } | undefined;
  try {
    row = await Promise.race([
      input.readOrderingKey(`im.message.receive_v1:${input.larkAppId}:${messageId}`),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), input.timeoutMs);
      }),
    ]);
  } catch {
    return { reason: 'receive-row-unreadable' };
  } finally {
    clearTimeout(timer);
  }
  if (!row) return { reason: 'receive-row-missing' };
  return validOrderingKey(row.orderingKey)
    ? { orderingKey: row.orderingKey, source: 'receive-row' }
    : { reason: 'receive-row-barrier' };
}

/**
 * {@link resolveLarkUpdatedOrdering}, waiting a bounded time for the receive row.
 *
 * When an edit arrives at one replica slightly before the receive event of the
 * same message reaches another replica, looking again every `retryIntervalMs`
 * until the row appears or `waitMs` runs out lets the edit inherit the topic
 * ordering key instead of falling back to a whole-chat barrier.
 */
export async function resolveLarkUpdatedOrderingWithin(
  input: Parameters<typeof resolveLarkUpdatedOrdering>[0] & {
    waitMs: number;
    retryIntervalMs: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<LarkInboxOrdering & { waitedMs: number }> {
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const started = now();
  for (;;) {
    const remaining = input.waitMs - (now() - started);
    const ordering = await resolveLarkUpdatedOrdering({
      ...input,
      timeoutMs: Math.max(1, Math.min(input.timeoutMs, remaining)),
    });
    const waitedMs = now() - started;
    if (ordering.orderingKey !== undefined || ordering.reason !== 'receive-row-missing'
        || waitedMs + input.retryIntervalMs > input.waitMs) {
      return { ...ordering, waitedMs };
    }
    await sleep(input.retryIntervalMs);
  }
}

/**
 * Learn a chat's topology before its first message is enqueued.
 *
 * With nothing cached (first message after a restart) the row would otherwise
 * become a whole-chat barrier while the lookup ran in the background. Wait for
 * one strict lookup per chat instead, bounded by `timeoutMs`; on failure or
 * timeout the row stays a barrier as before, and a late answer still fills the
 * cache. Returns `undefined` when nothing needs to wait.
 */
export function createOrderingChatModeWarmer(input: {
  lastKnownChatMode: (chatId: string) => { mode: ChatMode; fresh: boolean } | undefined;
  fetchChatMode: (chatId: string, eventId?: string) => Promise<unknown>;
  timeoutMs: number;
}): (chatId: string | undefined, eventId?: string) => Promise<void> | undefined {
  const inFlight = new Map<string, Promise<void>>();
  return (chatId, eventId) => {
    if (!chatId || input.lastKnownChatMode(chatId)) return undefined;
    // Bind every event to its own raw attempt. Cross-event coalescing is still
    // provided by the client's global single-flight; keying only by chat here
    // would leave a later event with no Promise to carry into its consumer.
    const lookupKey = eventId ?? chatId;
    let lookup = inFlight.get(lookupKey);
    if (!lookup) {
      lookup = input.fetchChatMode(chatId, eventId).then(() => undefined, () => undefined)
        .finally(() => inFlight.delete(lookupKey));
      inFlight.set(lookupKey, lookup);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      lookup,
      new Promise<void>(resolve => { timer = setTimeout(resolve, input.timeoutMs); }),
    ]).finally(() => clearTimeout(timer));
  };
}
