import type { BotConfig } from '../bot-registry.js';
import type { PersonalSubstituteGlobalConfig } from './personal-substitute-config.js';
import { substituteReadOnlySupportReason } from './substitute-mode-policy.js';
import { supportsTranscriptReplyDeliveryForBot } from './zero-prompt-support.js';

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
    const targets = personal.targets ?? bot.substituteMode?.targets ?? [];
    if (!targets.some(target => !!(target.openId || target.userId || target.unionId))) {
      return { ok: false, error: 'personalSubstitute_targets_required' };
    }
    if (personal.readOnlyTools !== false) {
      const unsupported = substituteReadOnlySupportReason(bot);
      if (unsupported) return { ok: false, error: `personalSubstitute_read_only_${unsupported}` };
    }
    if (!supportsTranscriptReplyDeliveryForBot(bot.cliId, { sandbox: bot.sandbox })) {
      return { ok: false, error: 'personalSubstitute_transcript_unsupported' };
    }
  }
  return { ok: true };
}
