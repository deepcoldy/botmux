import type { TrustedCaller } from '../types.js';
import type { TriggerUserAuthConfig } from '../services/trigger-user-auth.js';
import type { TurnSpeaker } from './turn-speakers.js';

const OPEN_ID_RE = /^ou_[A-Za-z0-9]+$/;
const UNION_ID_RE = /^on_[A-Za-z0-9]+$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+$/;

export interface VerifiedBotActorOwner {
  openId: string;
  unionId: string;
  email: string;
  sourceBotOpenId: string;
  sourceBotUnionId?: string;
}

/** A host-minted annotation marks a turn whose stored personal identity can
 * only be released while the live bot-owner promotion still resolves. */
export function hasConfiguredBotOwnerAttestation(
  trustedCaller: TrustedCaller | null | undefined,
): boolean {
  return trustedCaller?.senderType === 'bot' && trustedCaller.botOwner?.source === 'bot_config';
}

/** Compare every credential-relevant field, not just the target-app open_id. */
export function sameVerifiedBotActorOwner(
  left: VerifiedBotActorOwner | null | undefined,
  right: VerifiedBotActorOwner | null | undefined,
): boolean {
  return !!left && !!right
    && left.openId === right.openId
    && left.unionId === right.unionId
    && left.email === right.email
    && left.sourceBotOpenId === right.sourceBotOpenId
    && left.sourceBotUnionId === right.sourceBotUnionId;
}

export interface ResolveBotActorOwnerInput {
  policy: Pick<TriggerUserAuthConfig, 'enabled' | 'allowBotActorOwner'> | null | undefined;
  trustedCaller: TrustedCaller | null | undefined;
  callerOpenId?: string;
  speakers?: readonly TurnSpeaker[];
  provenanceIncomplete?: boolean;
  blockedOpenIds?: readonly string[];
}

/**
 * Resolve the host-attested human owner of a calling bot for local actor and
 * personal-credential consumers (`actor current`, `auth request/status`,
 * `lark-cli --as user`, and governed CLI turn identity).
 *
 * Strictly opt-in and fail-closed:
 * - Requires `triggerUserAuth.enabled === true` AND `allowBotActorOwner === true`.
 * - Requires a positively identified bot turn (`senderType === 'bot'`) whose
 *   `trustedCaller.botOwner` was minted from canonical `bots.json`
 *   (`source: 'bot_config'`).
 * - Refuses incomplete provenance, caller mismatches, self-aliasing, blocked
 *   owners, or any merged turn where another person spoke into the turn.
 */
export function resolveConfiguredBotOwnerActor(
  input: ResolveBotActorOwnerInput,
): VerifiedBotActorOwner | undefined {
  if (input.policy?.enabled !== true || input.policy.allowBotActorOwner !== true) {
    return undefined;
  }
  if (input.provenanceIncomplete === true) return undefined;

  const caller = input.trustedCaller;
  if (!caller || caller.senderType !== 'bot') return undefined;

  const sourceBotOpenId = caller.requestUserOpenId;
  if (!sourceBotOpenId || !OPEN_ID_RE.test(sourceBotOpenId)) return undefined;
  if (input.callerOpenId !== undefined && input.callerOpenId !== sourceBotOpenId) {
    return undefined;
  }

  const botOwner = caller.botOwner;
  if (!botOwner || botOwner.source !== 'bot_config') return undefined;
  if (!OPEN_ID_RE.test(botOwner.openId) || !UNION_ID_RE.test(botOwner.unionId)) {
    return undefined;
  }
  const email = botOwner.email.trim();
  if (!email || email !== email.toLowerCase() || !EMAIL_RE.test(email)) {
    return undefined;
  }
  if (botOwner.openId === sourceBotOpenId) return undefined;

  if (input.blockedOpenIds?.includes(botOwner.openId)) return undefined;

  // If another human spoke into this same turn (a merged follow-up), refuse to
  // run under the calling bot's owner credentials.
  if (input.speakers?.some(speaker => speaker.openId !== botOwner.openId)) {
    return undefined;
  }

  return {
    openId: botOwner.openId,
    unionId: botOwner.unionId,
    email,
    sourceBotOpenId,
    ...(caller.requestUserUnionId ? { sourceBotUnionId: caller.requestUserUnionId } : {}),
  };
}

export function botActorOwnerAuditLine(args: {
  route: 'current-actor' | 'lark-tool-identity' | 'auth-request' | 'auth-check' | 'provider-auth-request' | 'turn-cli-identity';
  appId: string;
  sessionId: string;
  turnId: string;
  owner: VerifiedBotActorOwner;
  result?: string;
}): string {
  const parts = [
    `[bot-actor-owner:audit]`,
    `route=${args.route}`,
    `bot=${args.appId}`,
    `session=${args.sessionId}`,
    `turn=${args.turnId}`,
    `source_bot=${args.owner.sourceBotOpenId}`,
    `owner=${args.owner.openId}`,
  ];
  if (args.result) parts.push(`result=${args.result}`);
  return parts.join(' ');
}
