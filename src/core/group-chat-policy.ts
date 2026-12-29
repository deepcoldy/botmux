/**
 * Per-bot default and per-chat override policy for Feishu group free talk
 * (separate controls for humans vs. other bots) and unattended bot-to-bot
 * round governance (unlimited / confirm every N rounds / pause at N rounds).
 *
 * Pure functions only — zero filesystem or registry I/O so daemon, dispatcher,
 * dashboard, and unit tests all share one authoritative semantics layer.
 *
 * Invariants:
 *  - Unconfigured bot + chat resolves to `{ humans: 'restricted', bots: 'restricted',
 *    botRounds: { mode: 'unlimited', maxRounds: 10 } }` — 100% legacy behavior.
 *  - Per-chat overrides are preserved verbatim (including explicit `'restricted'`
 *    or `{ mode: 'unlimited' }`) so a chat can reverse-override a permissive bot
 *    default or stay pinned if the bot default later changes.
 *  - Only regular groups and topic groups consume this policy; DMs (`p2p`) and
 *    session groups (`p2pMode='group'`) are strictly excluded at call sites.
 *  - Free talk grants `canTalk` ONLY — never `canOperate`, never bypasses
 *    `blockedUsers`, never alters `@` addressing / listener behavior.
 */

export type GroupAccessSetting = 'open' | 'restricted';
export type GroupAccessOverride = 'inherit' | GroupAccessSetting;

export type BotRoundMode = 'unlimited' | 'confirm' | 'pause';
export type BotRoundOverrideMode = 'inherit' | BotRoundMode;

export const BOT_ROUND_DEFAULT_MAX_ROUNDS = 10;
export const BOT_ROUND_MIN_MAX_ROUNDS = 1;
export const BOT_ROUND_MAX_MAX_ROUNDS = 1000;

export interface BotRoundPolicyConfig {
  mode: BotRoundMode;
  /** Valid when `mode === 'confirm' || mode === 'pause'`; integer in [1, 1000], default 10. */
  maxRounds?: number;
}

export interface GroupChatPolicyConfig {
  humans?: GroupAccessSetting;
  bots?: GroupAccessSetting;
  botRounds?: BotRoundPolicyConfig;
}

export interface GroupChatPolicyOverride {
  humans?: GroupAccessSetting;
  bots?: GroupAccessSetting;
  botRounds?: BotRoundPolicyConfig;
}

export type PolicyFieldSource = 'chat' | 'bot' | 'default';

export interface ResolvedAccessField {
  effective: GroupAccessSetting;
  source: PolicyFieldSource;
  override: GroupAccessSetting | null;
  botDefault: GroupAccessSetting;
}

export interface ResolvedBotRoundPolicy {
  mode: BotRoundMode;
  maxRounds: number;
}

export interface ResolvedBotRoundsField {
  effective: ResolvedBotRoundPolicy;
  source: PolicyFieldSource;
  override: BotRoundPolicyConfig | null;
  botDefault: ResolvedBotRoundPolicy;
}

export interface ResolvedGroupChatPolicy {
  humans: ResolvedAccessField;
  bots: ResolvedAccessField;
  botRounds: ResolvedBotRoundsField;
  hasAnyOverride: boolean;
}

export interface GroupChatPolicyConfigInput {
  groupChatPolicy?: GroupChatPolicyConfig;
  chatGroupChatPolicies?: Record<string, GroupChatPolicyOverride>;
}

const CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{1,128}$/;

export function isValidGroupChatPolicyChatId(chatId: unknown): chatId is string {
  return typeof chatId === 'string' && CHAT_ID_RE.test(chatId);
}

export function coerceBotRoundMaxRounds(value: unknown): number | undefined {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= BOT_ROUND_MIN_MAX_ROUNDS
    && value <= BOT_ROUND_MAX_MAX_ROUNDS
    ? value
    : undefined;
}

function isAccessSetting(value: unknown): value is GroupAccessSetting {
  return value === 'open' || value === 'restricted';
}

function isBotRoundMode(value: unknown): value is BotRoundMode {
  return value === 'unlimited' || value === 'confirm' || value === 'pause';
}

function normalizeBotRoundConfigLenient(raw: unknown): BotRoundPolicyConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (!isBotRoundMode(obj.mode)) return undefined;
  if (obj.mode === 'unlimited') return { mode: 'unlimited' };
  const maxRounds = coerceBotRoundMaxRounds(obj.maxRounds) ?? BOT_ROUND_DEFAULT_MAX_ROUNDS;
  return { mode: obj.mode, maxRounds };
}

/**
 * Lenient parser for persisted bot-level `groupChatPolicy` in `bots.json`.
 * Strips built-in defaults (`restricted` / `unlimited`) so untouched bots keep
 * `groupChatPolicy === undefined`.
 */
export function normalizeGroupChatPolicyConfig(raw: unknown): GroupChatPolicyConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: GroupChatPolicyConfig = {};
  if (obj.humans === 'open') out.humans = 'open';
  if (obj.bots === 'open') out.bots = 'open';
  const rounds = normalizeBotRoundConfigLenient(obj.botRounds);
  if (rounds && rounds.mode !== 'unlimited') out.botRounds = rounds;
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Lenient parser for persisted per-chat override `chatGroupChatPolicies[chatId]`.
 * Preserves explicit `'restricted'` and `{ mode: 'unlimited' }` so reverse
 * overrides survive restarts.
 */
export function normalizeChatGroupChatPolicyOverride(raw: unknown): GroupChatPolicyOverride | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: GroupChatPolicyOverride = {};
  if (isAccessSetting(obj.humans)) out.humans = obj.humans;
  if (isAccessSetting(obj.bots)) out.bots = obj.bots;
  const rounds = normalizeBotRoundConfigLenient(obj.botRounds);
  if (rounds) out.botRounds = rounds;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeChatGroupChatPolicyMap(raw: unknown): Record<string, GroupChatPolicyOverride> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, GroupChatPolicyOverride> = {};
  for (const [chatId, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!isValidGroupChatPolicyChatId(chatId)) continue;
    const normalized = normalizeChatGroupChatPolicyOverride(entry);
    if (normalized) out[chatId] = normalized;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Strict parser for a `botRounds` object on write paths. Throws on invalid values. */
export function strictNormalizeBotRoundPolicy(
  raw: unknown,
  opts: { allowInherit?: boolean } = {},
): BotRoundPolicyConfig | null {
  if (raw === null || raw === undefined) return null;
  if (opts.allowInherit && raw === 'inherit') return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('botRounds must be an object');
  }
  const obj = raw as Record<string, unknown>;
  if (opts.allowInherit && obj.mode === 'inherit') return null;
  if (!isBotRoundMode(obj.mode)) {
    throw new Error('botRounds.mode must be unlimited, confirm, or pause');
  }
  if (obj.mode === 'unlimited') {
    return { mode: 'unlimited' };
  }
  if (obj.maxRounds === undefined || obj.maxRounds === null || obj.maxRounds === '') {
    return { mode: obj.mode, maxRounds: BOT_ROUND_DEFAULT_MAX_ROUNDS };
  }
  const parsed = coerceBotRoundMaxRounds(obj.maxRounds);
  if (parsed === undefined) {
    throw new Error(
      `botRounds.maxRounds must be an integer ${BOT_ROUND_MIN_MAX_ROUNDS}..${BOT_ROUND_MAX_MAX_ROUNDS}`,
    );
  }
  return { mode: obj.mode, maxRounds: parsed };
}

/**
 * Strict full/partial patch normalizer for bot-level `groupChatPolicy`.
 * Returns the merged, compact bot-level config (or `undefined` when all fields
 * are back to built-in defaults).
 */
export function applyBotGroupChatPolicyPatch(
  current: GroupChatPolicyConfig | undefined,
  rawPatch: unknown,
): GroupChatPolicyConfig | undefined {
  if (rawPatch === null) return undefined;
  if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) {
    throw new Error('groupChatPolicy must be an object or null');
  }
  const obj = rawPatch as Record<string, unknown>;
  if (obj.reset === true || obj.clear === true || obj.clearAll === true) return undefined;

  const next: GroupChatPolicyConfig = { ...(current ?? {}) };

  if ('humans' in obj) {
    if (obj.humans === null || obj.humans === undefined || obj.humans === 'restricted') {
      delete next.humans;
    } else if (obj.humans === 'open') {
      next.humans = 'open';
    } else {
      throw new Error('groupChatPolicy.humans must be open or restricted');
    }
  }

  if ('bots' in obj) {
    if (obj.bots === null || obj.bots === undefined || obj.bots === 'restricted') {
      delete next.bots;
    } else if (obj.bots === 'open') {
      next.bots = 'open';
    } else {
      throw new Error('groupChatPolicy.bots must be open or restricted');
    }
  }

  if ('botRounds' in obj) {
    const parsed = strictNormalizeBotRoundPolicy(obj.botRounds, { allowInherit: false });
    if (!parsed || parsed.mode === 'unlimited') {
      delete next.botRounds;
    } else {
      next.botRounds = parsed;
    }
  }

  return normalizeGroupChatPolicyConfig(next);
}

/**
 * Strict partial/clear patch normalizer for per-chat `chatGroupChatPolicies[chatId]`.
 * Setting a field to `'inherit'` or `null` clears that field's override so it
 * inherits the bot default. Setting `{ clearAll: true }` or `null` removes all
 * overrides for this chat.
 */
export function applyChatGroupChatPolicyPatch(
  current: GroupChatPolicyOverride | undefined,
  rawPatch: unknown,
): GroupChatPolicyOverride | undefined {
  if (rawPatch === null) return undefined;
  if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) {
    throw new Error('chat groupChatPolicy patch must be an object or null');
  }
  const obj = rawPatch as Record<string, unknown>;
  if (obj.clearAll === true || obj.clear === true || obj.reset === true) return undefined;

  const next: GroupChatPolicyOverride = { ...(current ?? {}) };

  if ('humans' in obj) {
    if (obj.humans === null || obj.humans === undefined || obj.humans === 'inherit') {
      delete next.humans;
    } else if (isAccessSetting(obj.humans)) {
      next.humans = obj.humans;
    } else {
      throw new Error('humans must be inherit, open, or restricted');
    }
  }

  if ('bots' in obj) {
    if (obj.bots === null || obj.bots === undefined || obj.bots === 'inherit') {
      delete next.bots;
    } else if (isAccessSetting(obj.bots)) {
      next.bots = obj.bots;
    } else {
      throw new Error('bots must be inherit, open, or restricted');
    }
  }

  if ('botRounds' in obj) {
    const parsed = strictNormalizeBotRoundPolicy(obj.botRounds, { allowInherit: true });
    if (!parsed) {
      delete next.botRounds;
    } else {
      next.botRounds = parsed;
    }
  }

  return normalizeChatGroupChatPolicyOverride(next);
}

/**
 * Strict whole-object normalizer for `/botconfig set groupChatPolicy <json>`.
 */
export function strictNormalizeBotGroupChatPolicy(raw: unknown): GroupChatPolicyConfig | undefined {
  return applyBotGroupChatPolicyPatch(undefined, raw);
}

/** Resolve effective policy + field provenance for `(bot, chatId)`. */
export function resolveGroupChatPolicy(
  config: GroupChatPolicyConfigInput | undefined,
  chatId?: string,
): ResolvedGroupChatPolicy {
  const botPolicy = config?.groupChatPolicy;
  const chatOverride = chatId ? config?.chatGroupChatPolicies?.[chatId] : undefined;

  const botHumans: GroupAccessSetting = botPolicy?.humans === 'open' ? 'open' : 'restricted';
  const overrideHumans: GroupAccessSetting | null = chatOverride?.humans ?? null;
  const effectiveHumans: GroupAccessSetting = overrideHumans ?? botHumans;
  const humansSource: PolicyFieldSource = overrideHumans !== null
    ? 'chat'
    : botPolicy?.humans !== undefined
      ? 'bot'
      : 'default';

  const botBots: GroupAccessSetting = botPolicy?.bots === 'open' ? 'open' : 'restricted';
  const overrideBots: GroupAccessSetting | null = chatOverride?.bots ?? null;
  const effectiveBots: GroupAccessSetting = overrideBots ?? botBots;
  const botsSource: PolicyFieldSource = overrideBots !== null
    ? 'chat'
    : botPolicy?.bots !== undefined
      ? 'bot'
      : 'default';

  const botRoundsResolved: ResolvedBotRoundPolicy = botPolicy?.botRounds
    ? {
        mode: botPolicy.botRounds.mode,
        maxRounds: botPolicy.botRounds.mode === 'unlimited'
          ? BOT_ROUND_DEFAULT_MAX_ROUNDS
          : (coerceBotRoundMaxRounds(botPolicy.botRounds.maxRounds) ?? BOT_ROUND_DEFAULT_MAX_ROUNDS),
      }
    : { mode: 'unlimited', maxRounds: BOT_ROUND_DEFAULT_MAX_ROUNDS };

  const overrideRounds: BotRoundPolicyConfig | null = chatOverride?.botRounds ?? null;
  const effectiveRounds: ResolvedBotRoundPolicy = overrideRounds
    ? {
        mode: overrideRounds.mode,
        maxRounds: overrideRounds.mode === 'unlimited'
          ? BOT_ROUND_DEFAULT_MAX_ROUNDS
          : (coerceBotRoundMaxRounds(overrideRounds.maxRounds) ?? BOT_ROUND_DEFAULT_MAX_ROUNDS),
      }
    : botRoundsResolved;
  const roundsSource: PolicyFieldSource = overrideRounds !== null
    ? 'chat'
    : botPolicy?.botRounds !== undefined
      ? 'bot'
      : 'default';

  return {
    humans: {
      effective: effectiveHumans,
      source: humansSource,
      override: overrideHumans,
      botDefault: botHumans,
    },
    bots: {
      effective: effectiveBots,
      source: botsSource,
      override: overrideBots,
      botDefault: botBots,
    },
    botRounds: {
      effective: effectiveRounds,
      source: roundsSource,
      override: overrideRounds,
      botDefault: botRoundsResolved,
    },
    hasAnyOverride: overrideHumans !== null || overrideBots !== null || overrideRounds !== null,
  };
}

/**
 * Whether any free-talk rule (`humans: 'open'` or `bots: 'open'`) is declared
 * at either bot default or per-chat scope. Used by `botHasConfiguredAllowlist`
 * so configuring free talk never accidentally falls through to `open` (operate-all).
 */
export function hasConfiguredGroupFreeTalk(config: GroupChatPolicyConfigInput | undefined): boolean {
  if (!config) return false;
  if (config.groupChatPolicy?.humans === 'open' || config.groupChatPolicy?.bots === 'open') {
    return true;
  }
  if (config.chatGroupChatPolicies) {
    for (const override of Object.values(config.chatGroupChatPolicies)) {
      if (override?.humans === 'open' || override?.bots === 'open') return true;
    }
  }
  return false;
}
