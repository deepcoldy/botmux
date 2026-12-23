import { isTopicHeader, parseTopicHeader } from '../core/topic-header.js';

/** Reuse the canonical topic parser; this selects background, never routes tasks. */
export function groupContextQuery(content: string, options?: { configuredTrigger?: boolean; renderedPrompt?: string }): string | undefined {
  if (options?.configuredTrigger) return (options.renderedPrompt ?? content).trim() || undefined;
  const header = parseTopicHeader(content);
  if (header !== null) return isTopicHeader(header) ? header.prompt.trim() || undefined : undefined;
  const query = content.trim();
  // A bare @mention (nothing left after stripping mentions) asks the bot to
  // look at the conversation above: background is the whole point, so prepare
  // it with an empty query. Only commands skip preparation.
  return /^[/!]/.test(query) ? undefined : query;
}

export interface GroupContextTurnRequest {
  appId: string;
  chatId: string;
  turnId: string;
  query: string;
  createTime: number;
  rootId?: string;
  /** Physical conversation boundary, distinct from session reply-mode. */
  scope?: 'main' | 'thread' | 'all';
  threadId?: string;
  sessionId?: string;
  epoch?: string;
}

export async function bounded<T>(work: (signal: AbortSignal) => Promise<T>, timeoutMs: number): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error('history_timeout'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort();
  }
}
