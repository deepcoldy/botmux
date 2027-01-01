import { getBot, type BotConfig } from '../bot-registry.js';
import { sendableCardLink } from '../im/lark/local-address-context.js';
import { supportsSessionPrivateGuidance } from '../utils/duty-turn.js';
import { sessionHistoryPath } from './session-history-route.js';
import type { DaemonSession } from './types.js';
import { resolveDashboardOrigin } from './workbench-link.js';
import { resolveStreamingCardTurnId } from './owner-dm-terminal-url.js';
import { personalSubstituteOwnerDmFrozenCard, personalSubstituteOwnerDmTarget } from './personal-substitute-owner-dm-card.js';
import type { PersonalSubstituteOwnerDmCardContext } from '../types.js';

export function sessionHistoryLinkFor(ds: Pick<DaemonSession, 'larkAppId' | 'session'>): string | undefined {
  let bot: BotConfig;
  try { bot = getBot(ds.larkAppId).config; } catch { return undefined; }
  if (!bot.sessionHistoryLinkInCard || !supportsSessionPrivateGuidance(ds.session, bot)) return undefined;
  const origin = resolveDashboardOrigin();
  if (!origin) return undefined;
  const url = `${origin}${sessionHistoryPath(ds.session.sessionId)}`;
  return sendableCardLink(url, ds.larkAppId) ? url : undefined;
}

export function streamingCardSession(
  ds: DaemonSession,
  options?: { turnId?: string; existingOwnerDmCard?: boolean },
): {
  sessionId: string;
  historyUrl?: string;
  personalSubstituteOwnerDm?: PersonalSubstituteOwnerDmCardContext;
} {
  const turnId = resolveStreamingCardTurnId(ds, options?.turnId);
  const ownerDm = options?.existingOwnerDmCard
    ? personalSubstituteOwnerDmFrozenCard(ds, turnId)
    : personalSubstituteOwnerDmTarget(ds, turnId);
  return {
    sessionId: ds.session.sessionId,
    historyUrl: sessionHistoryLinkFor(ds),
    ...(ownerDm ? { personalSubstituteOwnerDm: ownerDm.context } : {}),
  };
}
