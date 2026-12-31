import type { Page } from 'playwright';
import type { PlaywrightAgent } from '@midscene/web/playwright';
import { messageTag, openNativeTopicForMessage, openThreadForMessage } from './helpers.js';

/**
 * Try the established topic-list path first. If its virtualized list stays
 * stale, open the exact root message already visible in the main conversation
 * through its native topic toolbar instead of declaring the topic missing.
 * Kept in a small module so bot factories do not import a whole scenario file.
 */
export async function openTopicWithNativeFallback(
  agent: PlaywrightAgent,
  page: Page,
  msg: string,
  ops: { openFromList?: () => Promise<void>; openNative?: () => Promise<void> } = {},
): Promise<void> {
  const openFromList = ops.openFromList
    ?? (() => openThreadForMessage(agent, { timeoutMs: 120_000, msgHint: msg, page }));
  const openNative = ops.openNative ?? (() => openNativeTopicForMessage(agent, page, msg));
  try {
    await openFromList();
  } catch (listError) {
    try {
      await openNative();
    } catch (nativeError) {
      throw new AggregateError(
        [listError, nativeError],
        `Could not open topic ${messageTag(msg)} from the list or its root message`,
      );
    }
  }
}
