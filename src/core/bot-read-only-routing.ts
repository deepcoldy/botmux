import { getBot, getStrictOwnerOpenId } from '../bot-registry.js';
import {
  botReadOnlyTurnDecision,
  type BotReadOnlyTurnDecision,
} from './bot-read-only-admission.js';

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
  if (input.personalSubstituteLane === 'read-only') return true;
  return input.substituteTrigger !== undefined
    && input.substituteTrigger.personalSubstitute !== true
    && input.substituteMode?.readOnlyTools === true;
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
  if (personalSubstituteLane && botConfig.guestToolPolicy !== undefined) return undefined;
  const decision = botReadOnlyTurnDecision({
    sandbox: botConfig.sandbox,
    guestToolPolicy: botConfig.guestToolPolicy,
    strictOwnerOpenId: getStrictOwnerOpenId(larkAppId),
    senderOpenId,
    senderType,
  });
  if (decision && substituteReadOnly) {
    return { active: true as const, readOnly: true, lane: 'read-only' as const };
  }
  return decision;
}
