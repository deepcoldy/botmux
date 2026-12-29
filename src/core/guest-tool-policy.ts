import type { BotConfig } from '../bot-registry.js';
import type { PersonalSubstituteGlobalConfig } from './personal-substitute-config.js';

/** The single per-Bot visitor tool policy. Missing means legacy-compatible read;
 * an explicit value, including "off", is authoritative for AI-substitute turns. */
export type GuestToolPolicy = 'off' | 'readonly' | 'tiered';
export type GuestToolPolicySource = 'configured' | 'legacy-substitute' | 'legacy-sandbox' | 'default';

export interface ResolvedGuestToolPolicy {
  mode: GuestToolPolicy;
  source: GuestToolPolicySource;
}

export function normalizeGuestToolPolicy(raw: unknown): GuestToolPolicy | undefined {
  if (raw === undefined) return undefined;
  if (raw === 'off' || raw === 'readonly' || raw === 'tiered') return raw;
  throw new Error(`guestToolPolicy must be off, readonly or tiered, got ${JSON.stringify(raw)}`);
}

type PolicyBot = Pick<BotConfig, 'larkAppId' | 'sandbox' | 'guestToolPolicy' | 'substituteMode'>;
type LegacyPersonal = Pick<PersonalSubstituteGlobalConfig,
  'enabled' | 'targetBotAppId' | 'tieredAccessEnabled' | 'readOnlyTools' | 'enableDm' | 'dmScope'>;

function legacyPersonalTargetsBot(bot: PolicyBot, personal: LegacyPersonal | undefined): personal is LegacyPersonal {
  return personal?.enabled === true && personal.targetBotAppId === bot.larkAppId;
}

/** No migration write is required: legacy restrictions remain effective until an
 * operator explicitly saves the Bot-level policy. Explicit "off" is distinguishable
 * from an absent field and therefore cannot silently erase the legacy default. */
export function resolveGuestToolPolicy(
  bot: PolicyBot,
  personal?: LegacyPersonal,
): ResolvedGuestToolPolicy {
  if (bot.guestToolPolicy !== undefined) return { mode: bot.guestToolPolicy, source: 'configured' };
  if (legacyPersonalTargetsBot(bot, personal)) {
    if (personal.tieredAccessEnabled === true
        || (personal.enableDm !== false && personal.dmScope === 'all_internal_human')) {
      return { mode: 'tiered', source: 'legacy-substitute' };
    }
    if (personal.readOnlyTools !== false) return { mode: 'readonly', source: 'legacy-substitute' };
  }
  // The per-Bot substitute block remains supported until one-click migration.
  // An active machine-wide policy for another Bot owns the global lane and
  // suppresses that legacy owner-reply mode, so do not infer its policy here.
  if (personal?.enabled !== true
      && bot.substituteMode
      && (bot.substituteMode.enabled === true || bot.substituteMode.replyAsOwner === true)
      && bot.substituteMode.readOnlyTools === true) {
    return { mode: 'readonly', source: 'legacy-substitute' };
  }
  if (bot.sandbox === 'readonly') return { mode: 'readonly', source: 'legacy-sandbox' };
  return { mode: 'off', source: 'default' };
}

/** Runtime-only projection consumed by every existing personal-substitute gate.
 * The persisted global legacy booleans remain untouched for downgrade recovery. */
export function applyGuestToolPolicyToPersonalSubstitute<T extends {
  targetBotAppId?: string | null;
  tieredAccessEnabled?: boolean;
  readOnlyTools?: boolean;
} | undefined>(
  personal: T,
  bot: Pick<BotConfig, 'larkAppId' | 'guestToolPolicy'>,
): NonNullable<T> {
  if (!personal || bot.guestToolPolicy === undefined || personal.targetBotAppId !== bot.larkAppId) return personal as NonNullable<T>;
  const mode = bot.guestToolPolicy;
  return {
    ...personal,
    effectiveGuestToolPolicy: mode,
    tieredAccessEnabled: mode === 'tiered',
    readOnlyTools: mode !== 'off',
  } as NonNullable<T>;
}

/** Enabling tiered access admits writes after approval; disabling any restriction
 * admits them directly. Both transitions need informed, server-checked consent. */
export function guestToolPolicyChangeRequiresConfirmation(before: GuestToolPolicy, after: GuestToolPolicy): boolean {
  return before !== after && (after === 'off' || after === 'tiered');
}
