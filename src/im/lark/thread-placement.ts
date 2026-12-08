/**
 * Lark's authoritative answer to "is this message a reply inside a topic?".
 *
 * Lark sets `root_id` / `parent_id` on every reply, including a quote reply on
 * the chat's main timeline (引用气泡 / 快速回复). Only a message that really
 * lives inside a topic also carries `thread_id` — the official docs say a
 * missing `thread_id` means "not a topic message". Reading `root_id` alone
 * mistakes a main-timeline quote for a topic reply.
 *
 * Every consumer that needs this distinction — routing, cross-chat follow, and
 * the location metadata injected into the agent — must use this one helper, so
 * they can never disagree about where a message is.
 */
export interface LarkThreadReply {
  /** Root message of the topic the message was posted in. */
  rootMessageId: string;
  /** Lark topic ID (`omt_…` for native topics). */
  threadId: string;
  /** Message this one directly replies to, when Lark supplies it. */
  parentMessageId?: string;
}

export interface LarkMessagePosition {
  root_id?: unknown;
  parent_id?: unknown;
  thread_id?: unknown;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** A reply inside an existing Lark topic, or `undefined` for anything else:
 *  a top-level message, a quote reply on the main timeline (root_id without
 *  thread_id), or the opening message of a native topic (thread_id without
 *  root_id — it is the topic root itself, not a reply inside one). */
export function larkThreadReply(message: LarkMessagePosition | null | undefined): LarkThreadReply | undefined {
  const rootMessageId = nonEmpty(message?.root_id);
  const threadId = nonEmpty(message?.thread_id);
  if (!rootMessageId || !threadId) return undefined;
  const parentMessageId = nonEmpty(message?.parent_id);
  return { rootMessageId, threadId, ...(parentMessageId ? { parentMessageId } : {}) };
}
