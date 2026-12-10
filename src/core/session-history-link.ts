import { getBot, type BotConfig } from '../bot-registry.js';
import { sendableCardLink } from '../im/lark/local-address-context.js';
import { supportsSessionPrivateGuidance } from '../utils/duty-turn.js';
import { sessionHistoryPath } from './session-history-route.js';
import type { DaemonSession } from './types.js';
import { resolveDashboardOrigin } from './workbench-link.js';

export function sessionHistoryLinkFor(ds: Pick<DaemonSession, 'larkAppId' | 'session'>): string | undefined {
  let bot: BotConfig;
  try { bot = getBot(ds.larkAppId).config; } catch { return undefined; }
  if (!bot.sessionHistoryLinkInCard || !supportsSessionPrivateGuidance(ds.session, bot)) return undefined;
  const origin = resolveDashboardOrigin();
  if (!origin) return undefined;
  const url = `${origin}${sessionHistoryPath(ds.session.sessionId)}`;
  return sendableCardLink(url, ds.larkAppId) ? url : undefined;
}

export function streamingCardSession(ds: DaemonSession): { sessionId: string; historyUrl?: string } {
  return { sessionId: ds.session.sessionId, historyUrl: sessionHistoryLinkFor(ds) };
}
