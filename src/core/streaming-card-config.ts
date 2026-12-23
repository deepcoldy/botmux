import { getBot } from '../bot-registry.js';
import type { DaemonSession } from './types.js';

/**
 * Stable bot/chat configuration that suppresses a turn's live streaming card.
 * Unlike duty, substitute, handoff and group-join suppression, this fact is
 * recorded when a pending card turn is created so a later config toggle does
 * not rewrite the past turn's meaning. Callers that need legacy unknown-bot
 * behavior should catch getBot failures at their boundary.
 */
export function streamingCardConfigSuppressed(
  ds: Pick<DaemonSession, 'larkAppId' | 'chatId' | 'streamingCardForced'>,
): boolean {
  if (ds.streamingCardForced) return false;
  const cfg = getBot(ds.larkAppId).config;
  return cfg.disableStreamingCard === true
    || (!!ds.chatId && !!cfg.noCardChats?.includes(ds.chatId));
}
