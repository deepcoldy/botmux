/** 各项默认值也决定 Dashboard 排序和 bots.json 的稀疏存储。 */
export const REPLY_FOOTER_DEFAULTS = {
  replyFooterEnabled: true,
  replyFooterBrand: true,
  replyFooterConsole: true,
  replyFooterModel: true,
  replyFooterEffortSource: true,
  replyFooterUsage: true,
  replyFooterRecipients: true,
  replyFooterSession: false,
  replyFooterVoice: true,
  replyFooterCompact: false,
} as const;
export type ReplyFooterKey = keyof typeof REPLY_FOOTER_DEFAULTS;
export const REPLY_FOOTER_KEYS = Object.keys(REPLY_FOOTER_DEFAULTS) as readonly ReplyFooterKey[];
export type ReplyFooterPreferences = Partial<Record<ReplyFooterKey, boolean>>;

/** Only explicit booleans are accepted; unknown keys never cross IPC/env boundaries. */
export function normalizeReplyFooter(value: unknown): ReplyFooterPreferences {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const raw = value as Record<string, unknown>;
  return Object.fromEntries(REPLY_FOOTER_KEYS.flatMap(key =>
    typeof raw[key] === 'boolean' ? [[key, raw[key]]] : []));
}

/** Host-injected snapshot for env-only sends; malformed input uses defaults. */
export function parseReplyFooterEnv(value: string | undefined): ReplyFooterPreferences {
  try { return normalizeReplyFooter(JSON.parse(value ?? '{}')); }
  catch { return {}; }
}

/** One effective policy for every footer block, including actions and custom cards. */
export function resolveReplyFooterPolicy(preferences: ReplyFooterPreferences = {}) {
  const enabled = preferences.replyFooterEnabled !== false;
  return {
    enabled,
    compact: preferences.replyFooterCompact === true,
    brand: enabled && preferences.replyFooterBrand !== false,
    console: enabled && preferences.replyFooterConsole !== false,
    model: enabled && preferences.replyFooterModel !== false,
    // Also applies to model identity in the live status card, independently of footer visibility.
    effortSource: preferences.replyFooterEffortSource !== false,
    usage: enabled && preferences.replyFooterUsage !== false,
    recipients: enabled && preferences.replyFooterRecipients !== false,
    session: enabled && preferences.replyFooterSession === true,
    voice: enabled && preferences.replyFooterVoice !== false,
  };
}
