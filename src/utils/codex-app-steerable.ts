import type { SubstituteTrigger } from '../types.js';

/**
 * Codex App steer authorization (Blocking 1, decision A) from INBOUND SOURCE
 * FACTS only — the single source of truth shared by both admission twins
 * (handleNewTopicAdmitted + handleThreadReplyAdmitted), so a plain-human turn is
 * authorized identically whether it opens a new topic or continues one (R6/R7-B1).
 *
 * FAIL-CLOSED by construction (R7-B1): authorization requires either a POSITIVE
 * `humanSender` (senderType === 'user' AND not a known peer bot), or a known peer
 * bot carrying the explicit `@steer` directive. Both lanes must also have no
 * control-rewrite / dedicated-receiver signal. Anything not positively matched
 * by one of those lanes stays forced-serial.
 *
 * The operator switch `botToBotSerialInput` (global default ON, per-bot
 * tri-state override) relaxes ONLY the foreign-bot lane: when the effective
 * value is `false`, the daemon passes `allowForeignBotSteer: true`, so an
 * ordinary peer-bot message may enter the steerable lane exactly like a human
 * message (the switch-off semantics: bots are treated as humans on steer-capable
 * runtimes). Every safety gate below — adopted sessions, foreign-bot substitute triggers,
 * control rewrites, message listeners, VC meeting receivers/origins and
 * cross-chat follow-ups — still independently forces serial, and the explicit
 * `@steer` directive remains the default-on lane's positive key.
 */
interface SteerFacts {
  humanSender: boolean;
  adopted: boolean;
  isForeignBot: boolean;
  isBotSenderType: boolean;
  explicitBotSteer: boolean;
  /**
   * Operator policy: the effective `botToBotSerialInput` for this bot is OFF,
   * so a foreign bot's ordinary message is allowed to steer the active Codex
   * App turn (same lane as a plain human). Defaults to false — absent callers
   * keep the #4583 behaviour where only an explicit `@steer` cuts in.
   */
  allowForeignBotSteer?: boolean;
  substituteTrigger: boolean;
  codexAppSubstituteSteer?: boolean;
  codexAppMixedSubstituteSteer?: boolean;
  directGroupBotMention?: boolean;
  controlRewrite: boolean;
  messageListener: boolean;
  vcMeetingReceiver: boolean;
  vcMeetingImTurnOrigin: boolean;
  crossChatFollowUp: boolean;
}

export function computeCodexAppSteerable(facts: SteerFacts): boolean {
  return !facts.substituteTrigger && eligibleForSteering(facts);
}

function eligibleForSteering(facts: SteerFacts): boolean {
  const plainHuman = facts.humanSender
    && !facts.isForeignBot
    && !facts.isBotSenderType;
  const foreignBotSteer = !facts.substituteTrigger && facts.isForeignBot
    && (facts.explicitBotSteer === true || facts.allowForeignBotSteer === true);

  return (plainHuman || foreignBotSteer)
    && !facts.adopted
    && !facts.controlRewrite
    && !facts.messageListener
    && !facts.vcMeetingReceiver
    && !facts.vcMeetingImTurnOrigin
    && !facts.crossChatFollowUp;
}

export interface CodexAppSteerPolicy {
  codexAppSteerable?: true;
  codexAppReceiveSteer?: true;
  codexAppSubstituteKey?: string;
}

/** The runner is session-local. Only the authenticated sender and configured
 * target identify a substitute conversation within that session. */
export function codexAppAdmissionPolicy(
  facts: SteerFacts,
  sender?: string,
  trigger?: SubstituteTrigger,
): CodexAppSteerPolicy {
  const mixed = facts.codexAppSubstituteSteer === true && facts.codexAppMixedSubstituteSteer === true
    && facts.humanSender && !facts.isForeignBot && !facts.isBotSenderType && sender
    ? 'mixed:' + encodeURIComponent(sender) + ':' : undefined;
  if (!facts.substituteTrigger) {
    if (!computeCodexAppSteerable(facts)) return {};
    return mixed && facts.directGroupBotMention ? { codexAppSubstituteKey: mixed } : { codexAppSteerable: true };
  }
  if (facts.codexAppSubstituteSteer !== true || !trigger || !sender || !eligibleForSteering(facts)) return {};
  // The merge lane is scoped to inputs that actually mention the substitute
  // target, matching the documented "continuous @-mentions" contract. Mention-less
  // synthetic triggers (prefix-free personal DM or requireMention=false keyword
  // routes) are legitimate substitute turns but stay serial until that broader
  // scope is explicitly supported and documented.
  if (!hasExplicitMentionEvidence(trigger)) return {};
  const target = trigger.target;
  // App-only targets are legal substitute targets (bot/app identities carry no
  // human open_id/union_id/user_id); appId is part of the scoped key below.
  if (!target.appId && !target.openId && !target.unionId && !target.userId) return {};
  const key = JSON.stringify([sender, target.appId, target.openId, target.unionId, target.userId]);
  return { codexAppSubstituteKey: mixed ? mixed + key : key };
}

// A direct mention has the sender prefix only. A target-bearing key always
// ends in a JSON array. Only the direct side can match by prefix.
export function isMixedDirectKey(key?: string): boolean {
  return !!key && key.startsWith('mixed:') && key.endsWith(':');
}

export function matchesSteerScope(root?: string, next?: string): boolean {
  if (root === next) return true;
  // A mixed direct root may accept an authorized unscoped card answer. Once
  // that answer collapses the bound scope, no scoped direct sender may re-enter.
  if (!next) return isMixedDirectKey(root);
  if (!root) return false;
  return (isMixedDirectKey(root) && next.startsWith(root))
    || (isMixedDirectKey(next) && root.startsWith(next));
}

// Only accepted inputs bind the turn. A later direct mention cannot remove
// the first target, even if the turn itself began with a direct mention.
export function boundSteerKey(accepted: readonly { input: { codexAppSubstituteKey?: string } }[]): string | undefined {
  const root = accepted[0]?.input.codexAppSubstituteKey;
  if (!isMixedDirectKey(root)) return root;
  // Once an ordinary unscoped input participates, no target can join this turn.
  const binding = accepted.find(item => !isMixedDirectKey(item.input.codexAppSubstituteKey));
  return binding ? binding.input.codexAppSubstituteKey : root;
}

/** A real inbound mention (group or personal @) leaves observation evidence;
 *  synthetic DM / keyword triggers do not. */
export function hasExplicitMentionEvidence(trigger: SubstituteTrigger): boolean {
  return !!trigger.observedMention || trigger.personalEvidence?.targetMentioned === true;
}

/** Never downgrade a scoped grant to unrestricted steering. */
export function codexAppSteerFields(input: CodexAppSteerPolicy): CodexAppSteerPolicy {
  if (input.codexAppSubstituteKey) return { codexAppSubstituteKey: input.codexAppSubstituteKey };
  return input.codexAppReceiveSteer === true ? { codexAppReceiveSteer: true }
    : input.codexAppSteerable === true ? { codexAppSteerable: true } : {};
}

export function codexAppRootCanReceiveSteer(input?: CodexAppSteerPolicy): boolean {
  return !!input?.codexAppSubstituteKey || input?.codexAppSteerable === true || input?.codexAppReceiveSteer === true;
}
