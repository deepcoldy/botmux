import type { Page } from 'playwright';
import type { PlaywrightAgent } from '@midscene/web/playwright';
import {
  clickChatFilter,
  isClosedTargetError,
  MESSAGES_FILTER,
  MessengerNavigationError,
  messageTag,
  openNativeTopicForMessage,
  openThreadForMessage,
} from './helpers.js';
import { scenarioSignal } from './scenario-lifecycle.js';

export type TopicOpenRoute = 'list' | 'native';

/** Only the list opener's explicit topic-open failures are recoverable here. */
function isRecoverableTopicOpenError(error: unknown): boolean {
  if (error instanceof MessengerNavigationError || isClosedTargetError(error)) return false;
  return error instanceof Error && error.message.startsWith('openThreadForMessage:');
}

/**
 * Try the established topic-list path first. If its virtualized list stays
 * stale, open the exact root message already visible in the main conversation
 * through its native topic toolbar instead of declaring the topic missing.
 * Kept in a small module so bot factories do not import a whole scenario file.
 *
 * The native opener accepts either a wide topic or a narrow side panel. The
 * returned route lets Codex opt its later helpers into panel-aware operation;
 * conversation keeps its existing panel-only behavior and ignores the route.
 */
export async function openTopicWithNativeFallback(
  agent: PlaywrightAgent,
  page: Page,
  msg: string,
  ops: { openFromList?: () => Promise<void>; openNative?: () => Promise<void> } = {},
): Promise<TopicOpenRoute> {
  const openFromList = ops.openFromList
    ?? (() => openThreadForMessage(agent, { timeoutMs: 120_000, msgHint: msg, page }));
  const openNative = ops.openNative ?? (() => openNativeTopicForMessage(agent, page, msg));
  try {
    await openFromList();
    return 'list';
  } catch (listError) {
    // A stage timeout aborts the whole lifecycle and starts cleanup. Never
    // begin more UI work in that state, even for an otherwise recoverable
    // stale-list error.
    scenarioSignal()?.throwIfAborted();
    if (!isRecoverableTopicOpenError(listError)) throw listError;
    // openThreadForMessage may leave the 话题 filter selected. Its empty
    // state removes the main-conversation root that native hover needs, so
    // first restore 消息 when that entry exists. A full-width topic without
    // the entry keeps its current view and remains best-effort. The restore
    // itself must not become a new failure condition for the native opener:
    // a missing entry returns false and a transient click/wait error is only
    // warned. The abort check after the restore covers both its resolve and
    // reject paths, so a cancelled stage never starts native UI work.
    try {
      await clickChatFilter(page, MESSAGES_FILTER);
    } catch (filterError) {
      const reason = filterError instanceof Error
        ? filterError.message.split('\n')[0]
        : String(filterError);
      console.warn(`[e2e] Restoring the 消息 filter before native topic open failed: ${reason}`);
    }
    scenarioSignal()?.throwIfAborted();
    try {
      await openNative();
      return 'native';
    } catch (nativeError) {
      scenarioSignal()?.throwIfAborted();
      throw new AggregateError(
        [listError, nativeError],
        `Could not open topic ${messageTag(msg)} from the list or its root message`,
      );
    }
  }
}
