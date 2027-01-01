import { getBot, getStrictOwnerOpenId } from '../bot-registry.js';
import type { Session } from '../types.js';
import {
  READ_ONLY_SESSION_LANES,
  botReadOnlySessionRoutingAnchor,
  botReadOnlyTurnDecision,
  botVisitorPolicy,
  type BotReadOnlyTurnDecision,
} from './bot-read-only-admission.js';
import { sessionKey } from './types.js';

/**
 * Whether ingress evidence must freeze this turn onto the Bot read-only
 * snapshot. A personal-substitute turn owns that decision through its
 * authenticated session lane; the composed mode's `readOnlyTools` default only
 * applies to legacy per-Bot substitute triggers. Bare group slash commands have
 * no trigger but can still carry a read-only personal lane.
 */
export function substituteRoutingReadOnly(input: {
  substituteTrigger?: { personalSubstitute?: boolean } | undefined;
  substituteMode?: { readOnlyTools?: boolean } | undefined;
  personalSubstituteLane?: string | undefined;
}): boolean {
  if (input.personalSubstituteLane === 'read-only' || input.personalSubstituteLane === 'guarded') return true;
  return input.substituteTrigger !== undefined
    && input.substituteTrigger.personalSubstitute !== true
    && input.substituteMode?.readOnlyTools === true;
}

/** Whether substitute admission already put this turn on a restricted lane. */
export function substituteTurnRestricted(
  trigger: { readOnly?: unknown; guestGuard?: unknown; sessionLane?: string } | undefined,
  personalSubstituteLane: string | undefined,
): boolean {
  return trigger?.readOnly !== undefined
    || trigger?.guestGuard !== undefined
    || [trigger?.sessionLane, personalSubstituteLane].some(lane => lane === 'read-only' || lane === 'guarded');
}

/**
 * Routing-time Bot read-only decision for the current sender.
 *
 * `substituteReadOnly` is the ingress-trust result that freezes a substitute
 * turn onto the cropped read-only snapshot; it forces the restricted lane even
 * when the Bot's strict owner would otherwise be exempt. `personalSubstituteLane`
 * marks an active personal-substitute trigger: an explicit Bot
 * `guestToolPolicy` then owns that lane, while legacy configs without the field
 * keep the old Bot sandbox floor.
 *
 * The result is request evidence only. Daemon admission recomputes the decision
 * from live Bot config and fails closed on any drift.
 *
 * A missing registry entry returns `undefined` instead of throwing: the daemon
 * side resolves the same live config and rejects/errors the turn before a
 * session is created, and lightweight routing tests build modes without a
 * registered Bot.
 */
export function resolveRoutingBotReadOnly(
  larkAppId: string,
  senderOpenId: string | undefined,
  senderType: string | undefined,
  substituteReadOnly: boolean,
  personalSubstituteLane = false,
): BotReadOnlyTurnDecision | undefined {
  let botConfig;
  try {
    botConfig = getBot(larkAppId).config;
  } catch {
    return undefined;
  }
  if (!botVisitorPolicy(botConfig)) return undefined;
  if (personalSubstituteLane && botConfig.guestToolPolicy !== undefined) return undefined;
  return botReadOnlyTurnDecision({
    sandbox: botConfig.sandbox,
    guestToolPolicy: botConfig.guestToolPolicy,
    strictOwnerOpenId: getStrictOwnerOpenId(larkAppId),
    senderOpenId,
    senderType,
    restricted: substituteReadOnly,
  });
}

/** The person a daemon-started session is opened for, as far as it is proven. */
export interface SessionBirthCaller {
  requestUserOpenId?: string;
  requestLarkAppId?: string;
  senderType?: string;
}

/**
 * Where a session that did not arrive as a Lark message lives: its registry key,
 * and the visitor decision to freeze at birth. Inbound messages compute the same
 * pair from their sender, so a schedule, a card click or a document comment and
 * the person's next message meet in one session. Without a proven caller the
 * session is a visitor's. Both values are unchanged for a Bot with no visitor
 * policy.
 */
export function sessionBirthRoute(
  larkAppId: string,
  visibleAnchor: string,
  caller?: SessionBirthCaller,
): { key: string; botReadOnly?: BotReadOnlyTurnDecision } {
  // An open_id only means something inside the app that issued it.
  const openId = caller?.requestLarkAppId === larkAppId ? caller.requestUserOpenId : undefined;
  const botReadOnly = resolveRoutingBotReadOnly(larkAppId, openId, caller?.senderType, false);
  return botReadOnly
    ? { key: sessionKey(botReadOnlySessionRoutingAnchor(visibleAnchor, botReadOnly.lane), larkAppId), botReadOnly }
    : { key: sessionKey(visibleAnchor, larkAppId) };
}

/** Whether this Bot has a session at a visible anchor, whoever it belongs to.
 * `owns` answers for one exact registry anchor. */
export function ownsVisibleAnchor(visibleAnchor: string, owns: (anchor: string) => boolean): boolean {
  return owns(visibleAnchor)
    || READ_ONLY_SESSION_LANES.some(lane => owns(botReadOnlySessionRoutingAnchor(visibleAnchor, lane)));
}

/** Whether a turn may run inside an existing session. The strict owner may use
 * any session; a visitor only one that is itself restricted at least as much. */
export function sessionAdmitsBotReadOnlyTurn(
  session: Pick<Session, 'guestGuard' | 'substituteReadOnly'>,
  turn: BotReadOnlyTurnDecision | undefined,
): boolean {
  if (!turn || turn.lane === 'unrestricted') return true;
  return !!session.substituteReadOnly || (turn.lane === 'guarded' && !!session.guestGuard);
}
