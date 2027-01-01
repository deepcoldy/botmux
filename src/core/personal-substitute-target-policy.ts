import type { BotConfig } from '../bot-registry.js';
import type { PersonalSubstituteGlobalConfig } from './personal-substitute-config.js';
import { guestGuardSupport } from './guest-guard/support.js';
import { substituteReadOnlySupportReason } from './substitute-mode-policy.js';
import { applyGuestToolPolicyToPersonalSubstitute } from './guest-tool-policy.js';
import { supportsTranscriptReplyDeliveryForBot } from './zero-prompt-support.js';
import { evaluateNativeOwnerSendGate } from './native-owner-send-policy.js';

// Codex App delivers a signed runner final without a file transcript. Only
// admit that exception for isolated substitutes, never ordinary CLI sessions.
export function supportsSubstituteDelivery(
  bot: Pick<BotConfig, 'cliId' | 'sandbox' | 'guestToolPolicy' | 'wrapperCli' | 'cliLaunchMode' | 'backendType'>,
  restricted: boolean,
): boolean {
  if (bot.cliId === 'codex-app') return restricted && bot.sandbox !== 'scratch';
  // Guests of a CLI without a tool hook run in the file sandbox, whatever the
  // Bot's own setting: their replies have to be readable from outside it.
  const support = restricted && bot.guestToolPolicy === 'guarded' ? guestGuardSupport(bot) : undefined;
  const sandbox = support?.ok && support.enforcement === 'sandbox' ? 'oncall' : bot.sandbox;
  return supportsTranscriptReplyDeliveryForBot(bot.cliId, { sandbox });
}

export type PersonalSubstituteTargetValidation =
  | { ok: true }
  | { ok: false; error: string };

/** Shared by ordinary Settings writes and one-click migration. Owner replies
 * always need transcript delivery, independently of the optional read-only
 * preset; an apiOnly Bot has no daemon that can accept the turn at all. */
export function validatePersonalSubstituteTargetBot(
  bot: BotConfig,
  personal: PersonalSubstituteGlobalConfig,
): PersonalSubstituteTargetValidation {
  if (bot.apiOnly === true) return { ok: false, error: 'personalSubstitute_target_apiOnly' };
  if (personal.enabled === true) {
    personal = applyGuestToolPolicyToPersonalSubstitute(personal, bot);
    const usesNativePlatform = personal.transport === 'platform';
    const usesNativePrivateBotP2p = personal.nativeP2pEnabled === true && personal.enableDm !== false;
    if ((usesNativePlatform && !evaluateNativeOwnerSendGate(bot, 'personal_substitute_platform').allowed)
        || (usesNativePrivateBotP2p && !evaluateNativeOwnerSendGate(bot, 'personal_substitute_private_bot').allowed)) {
      return { ok: false, error: 'native_owner_send_disabled' };
    }
    const targets = personal.targets ?? bot.substituteMode?.targets ?? [];
    if (!targets.some(target => !!(target.openId || target.userId || target.unionId))) {
      return { ok: false, error: 'personalSubstitute_targets_required' };
    }
    const restricted = personal.readOnlyTools !== false;
    if (restricted) {
      if (personal.effectiveGuestToolPolicy === 'guarded') {
        const support = guestGuardSupport(bot);
        if (!support.ok) return { ok: false, error: `personalSubstitute_guest_guard_${support.reason}` };
      } else {
        const unsupported = substituteReadOnlySupportReason(bot);
        if (unsupported) return { ok: false, error: `personalSubstitute_read_only_${unsupported}` };
      }
    }
    if (!supportsSubstituteDelivery(bot, restricted)) {
      return { ok: false, error: 'personalSubstitute_transcript_unsupported' };
    }
  }
  return { ok: true };
}
