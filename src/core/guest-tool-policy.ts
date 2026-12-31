import type { BotConfig } from '../bot-registry.js';
import type { PersonalSubstituteGlobalConfig } from './personal-substitute-config.js';

/** The single per-Bot visitor tool policy, for ordinary visitors and the AI
 * substitute alike. Missing means legacy-compatible read; an explicit value,
 * including "off", is authoritative for AI-substitute turns.
 *
 *   off      — visitors get the same tools as the owner
 *   guarded  — safe reads run, everything else waits for the owner's approval
 *   readonly — a fixed set of host-side read tools, no shell, no approvals */
export const GUEST_TOOL_POLICIES = ['off', 'guarded', 'readonly'] as const;
export type GuestToolPolicy = (typeof GUEST_TOOL_POLICIES)[number];
/** Under these policies a turn without proof of its sender is a visitor's. */
export function isGuestRestrictingPolicy(policy: GuestToolPolicy | undefined): boolean {
  return policy === 'readonly' || policy === 'guarded';
}

export type GuestToolPolicySource = 'configured' | 'legacy-substitute' | 'legacy-sandbox' | 'default';

export interface ResolvedGuestToolPolicy {
  mode: GuestToolPolicy;
  source: GuestToolPolicySource;
}

/** Persisted "tiered" is a retired, more restrictive mode. Reads degrade it to
 * read-only rather than failing startup or silently dropping all restrictions.
 * New writes pass rejectLegacyTiered so a stale client cannot recreate it. */
export function normalizeGuestToolPolicy(
  raw: unknown,
  options: { rejectLegacyTiered?: boolean } = {},
): GuestToolPolicy | undefined {
  if (raw === undefined) return undefined;
  if (raw === 'tiered' && !options.rejectLegacyTiered) return 'readonly';
  if (GUEST_TOOL_POLICIES.includes(raw as GuestToolPolicy)) return raw as GuestToolPolicy;
  const allowed = GUEST_TOOL_POLICIES.join(', ');
  if (raw === 'tiered') throw new Error(`guestToolPolicy "tiered" has been removed; use one of ${allowed}`);
  throw new Error(`guestToolPolicy must be one of ${allowed}, got ${JSON.stringify(raw)}`);
}

type LegacyPersonal = Pick<PersonalSubstituteGlobalConfig,
  'enabled' | 'targetBotAppId' | 'readOnlyTools' | 'enableDm'> & {
    /** Retired persisted switch, accepted only for fail-closed read migration. */
    tieredAccessEnabled?: boolean;
  };

type PolicyBot = Pick<BotConfig, 'larkAppId' | 'sandbox' | 'guestToolPolicy' | 'substituteMode'>;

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
    // Both the retired approval mode and the legacy default-on DM lane admitted
    // more than plain read-only. Their safe two-mode projection is read-only,
    // including when an old tiered block also carried readOnlyTools=false.
    if (personal.tieredAccessEnabled === true || personal.enableDm !== false || personal.readOnlyTools !== false) {
      return { mode: 'readonly', source: 'legacy-substitute' };
    }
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
 * Storage normalization handles retired global fields; an explicit Bot policy
 * takes effect without requiring a synchronous global-config migration write. */
export function applyGuestToolPolicyToPersonalSubstitute<T extends {
  targetBotAppId?: string | null;
  readOnlyTools?: boolean;
  enableDm?: boolean;
} | undefined>(
  personal: T,
  bot: Pick<BotConfig, 'larkAppId' | 'guestToolPolicy' | 'legacyUniqueOwnerRequired'>,
): NonNullable<T> {
  if (!personal || personal.targetBotAppId !== bot.larkAppId) return personal as NonNullable<T>;
  if (bot.guestToolPolicy === undefined) {
    // Before the unified Bot policy existed, enabling human DMs implicitly
    // selected the retired approval lane even with readOnlyTools=false. Preserve
    // its restriction on every runtime scene; resolving the UI alone is not enough.
    return personal.enableDm !== false && personal.readOnlyTools === false
      ? { ...personal, readOnlyTools: true } as NonNullable<T>
      : personal as NonNullable<T>;
  }
  const mode = bot.guestToolPolicy;
  return {
    ...personal,
    effectiveGuestToolPolicy: mode,
    readOnlyTools: mode !== 'off',
    ...(bot.legacyUniqueOwnerRequired === true ? { legacyUniqueOwnerRequired: true } : {}),
  } as NonNullable<T>;
}

const GUEST_TOOL_AUTHORITY: Record<GuestToolPolicy, number> = { readonly: 0, guarded: 1, off: 2 };

/** Any step towards more visitor authority needs informed consent. */
export function guestToolPolicyChangeRequiresConfirmation(before: GuestToolPolicy, after: GuestToolPolicy): boolean {
  return GUEST_TOOL_AUTHORITY[after] > GUEST_TOOL_AUTHORITY[before];
}

type PolicySwitches = {
  enabled?: boolean;
  readOnlyTools?: boolean;
  effectiveGuestToolPolicy?: GuestToolPolicy;
  targetBotAppId?: string | null;
  enableDm?: boolean;
  /** Raw locked blocks can still contain the retired persisted switch. */
  tieredAccessEnabled?: boolean;
};

/** Audience expansion is independent of the selected tool mode. Opening every
 * internal human DM needs consent even when those guests remain read-only. */
export function widensPersonalSubstituteAudience(before: PolicySwitches, after: PolicySwitches): boolean {
  if (after.enabled !== true || after.enableDm === false) return false;
  return before.enabled !== true || before.enableDm === false
    || before.targetBotAppId !== after.targetBotAppId;
}

function guestToolPolicyOf(config: PolicySwitches): GuestToolPolicy {
  if (config.effectiveGuestToolPolicy !== undefined) return config.effectiveGuestToolPolicy;
  // Legacy human-DM activation and raw tiered blocks implied the retired
  // restricted lane. Treat both as restricted so stale saves cannot unlock.
  return config.readOnlyTools !== false || config.enableDm !== false || config.tieredAccessEnabled === true
    ? 'readonly' : 'off';
}

/** Enabling an unrestricted owner substitute, moving it to another Bot, or
 * giving its visitors more authority requires explicit informed consent. */
export function loosensGuestAccess(before: PolicySwitches, after: PolicySwitches): boolean {
  if (after.enabled !== true) return false;
  const next = guestToolPolicyOf(after);
  if (!before.enabled || before.targetBotAppId !== after.targetBotAppId) return next === 'off';
  return guestToolPolicyChangeRequiresConfirmation(guestToolPolicyOf(before), next);
}
