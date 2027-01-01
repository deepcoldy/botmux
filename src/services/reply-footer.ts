import { normalizeReplyFooterCost, type ReplyFooterCost } from './reply-turn-cost.js';
import type { CardUsageSnapshot } from '../im/lark/md-card.js';

/** 各项默认值也决定 Dashboard 排序和 bots.json 的稀疏存储。 */
export const REPLY_FOOTER_DEFAULTS = {
  replyFooterEnabled: true,
  replyFooterBrand: true,
  replyFooterConsole: true,
  replyFooterModel: true,
  replyFooterEffortSource: true,
  replyFooterUsage: true,
  replyFooterTokens: false,
  replyFooterQuotaRemaining: false,
  replyFooterQuotaReset: false,
  replyFooterRecipients: true,
  replyFooterSession: false,
  replyFooterContextSharing: true,
  replyFooterVoice: true,
  replyFooterCompact: false,
} as const;
export type ReplyFooterKey = keyof typeof REPLY_FOOTER_DEFAULTS;
export const REPLY_FOOTER_KEYS = Object.keys(REPLY_FOOTER_DEFAULTS) as readonly ReplyFooterKey[];

export const REPLY_FOOTER_TEMPLATE_MAX_CHARS = 256;
export const REPLY_FOOTER_EXTRA_MAX_CHARS = 128;

/**
 * Supported placeholders for `replyFooterTemplate`.
 * Recipients are intentionally excluded and always rendered last after
 * `REPLY_CARD_FOOTER_MARKER` so parser/relay mention stripping stays intact.
 */
export const REPLY_FOOTER_TEMPLATE_PLACEHOLDERS = [
  'brand',
  'console',
  'trace',
  'model',
  'usage',
  'context',
  'quota',
  'quotaRemaining',
  'quota5hPct',
  'quota5hRemainingPct',
  'quota5hReset',
  'quota7dPct',
  'quota7dRemainingPct',
  'quota7dReset',
  'credits',
  'cost',
  'tokens',
  'tokensRaw',
  'inputTokens',
  'outputTokens',
  'cacheHit',
  'cacheHitPct',
  'extension',
  'timing',
  'waiting',
  'duration',
  'session',
  'contextSharing',
  'extra',
] as const;
export type ReplyFooterTemplatePlaceholder = typeof REPLY_FOOTER_TEMPLATE_PLACEHOLDERS[number];

const TEMPLATE_PLACEHOLDER_SET = new Set<string>(REPLY_FOOTER_TEMPLATE_PLACEHOLDERS);
const TEMPLATE_PLACEHOLDER_RE = /\{([A-Za-z][A-Za-z0-9]*)\}/g;
const TEMPLATE_SEGMENT_SPLIT_RE = /(\s+[·|]\s+|\s*·\s*)/;
const TEMPLATE_BRACKET_RE = /([([（【])([^()[\]（）【】]*?)([)\]）】])/g;

/**
 * Normalize a custom footer template: collapse control/format/newline characters
 * (including U+2063 so templates cannot forge footer markers or session-name
 * delimiters), neutralize `<`/`>` so templates cannot inject `<at>` or HTML tags,
 * and enforce the max length. Returns `undefined` when blank or invalid.
 */
export function normalizeReplyFooterTemplate(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/</g, '＜')
    .replace(/>/g, '＞');
  if (!cleaned) return undefined;
  if (Array.from(cleaned).length > REPLY_FOOTER_TEMPLATE_MAX_CHARS) return undefined;
  return cleaned;
}

/**
 * Normalize per-reply `--footer-extra` text: collapse control/format/newline
 * characters (including U+2063), neutralize `<`/`>` to prevent `<at>` or HTML
 * injection, and enforce the max length. Returns `undefined` when blank or over limit.
 */
export function normalizeReplyFooterExtra(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/</g, '＜')
    .replace(/>/g, '＞');
  if (!cleaned) return undefined;
  if (Array.from(cleaned).length > REPLY_FOOTER_EXTRA_MAX_CHARS) return undefined;
  return cleaned;
}

export interface ReplyFooterTemplateRequirements {
  needsContext: boolean;
  needsTokens: boolean;
  needsCost: boolean;
  needsTiming: boolean;
  needsSession: boolean;
  needsExtras: boolean;
}

export function replyFooterTemplateRequirements(template: string | undefined): ReplyFooterTemplateRequirements {
  const found = new Set<string>();
  if (template) {
    for (const match of template.matchAll(TEMPLATE_PLACEHOLDER_RE)) {
      if (TEMPLATE_PLACEHOLDER_SET.has(match[1]!)) found.add(match[1]!);
    }
  }
  return {
    needsContext: found.has('context') || found.has('quota') || found.has('quotaRemaining')
      || found.has('quota5hPct') || found.has('quota5hRemainingPct') || found.has('quota5hReset')
      || found.has('quota7dPct') || found.has('quota7dRemainingPct') || found.has('quota7dReset')
      || found.has('usage'),
    needsTokens: found.has('tokens') || found.has('tokensRaw') || found.has('inputTokens')
      || found.has('outputTokens') || found.has('cacheHit') || found.has('cacheHitPct'),
    needsCost: found.has('cost') || found.has('usage'),
    needsTiming: found.has('waiting') || found.has('duration') || found.has('timing'),
    needsSession: found.has('session'),
    // Credits / extension segments are usage-family fields carried by the full
    // snapshot but stripped by the selective cost/tokens-only projection; ask
    // for them explicitly so a template referencing them does not render blank.
    needsExtras: found.has('credits') || found.has('extension'),
  };
}

/**
 * Render a normalized `replyFooterTemplate` against resolved metric strings.
 * Empty bracketed sub-clauses (e.g. `(缓存 {cacheHitPct})`) and segments whose
 * known placeholders all resolve empty are omitted along with adjacent separators.
 */
export function renderReplyFooterTemplate(
  template: string,
  values: Partial<Record<ReplyFooterTemplatePlaceholder, string | null | undefined>>,
): string | null {
  const tokens = template.split(TEMPLATE_SEGMENT_SPLIT_RE);
  const renderedSegments: Array<{ text: string; sepBefore: string }> = [];
  let pendingSep = '';
  for (let i = 0; i < tokens.length; i++) {
    const part = tokens[i]!;
    if (i % 2 === 1) {
      pendingSep = part;
      continue;
    }
    const rawSegment = part.trim();
    if (!rawSegment) continue;
    const knownInSegment: string[] = [];
    for (const match of rawSegment.matchAll(TEMPLATE_PLACEHOLDER_RE)) {
      if (TEMPLATE_PLACEHOLDER_SET.has(match[1]!)) knownInSegment.push(match[1]!);
    }
    if (knownInSegment.length === 0) {
      renderedSegments.push({ text: rawSegment, sepBefore: pendingSep });
      continue;
    }
    const hasAnyValue = knownInSegment.some(name => {
      const val = values[name as ReplyFooterTemplatePlaceholder];
      return typeof val === 'string' && val.length > 0;
    });
    if (!hasAnyValue) continue;
    // Strip optional bracketed sub-clauses whose known placeholders are all empty.
    const withoutEmptyBrackets = rawSegment.replace(TEMPLATE_BRACKET_RE, (full, _open, inner: string) => {
      const innerKnown: string[] = [];
      for (const match of inner.matchAll(TEMPLATE_PLACEHOLDER_RE)) {
        if (TEMPLATE_PLACEHOLDER_SET.has(match[1]!)) innerKnown.push(match[1]!);
      }
      if (innerKnown.length === 0) return full;
      const innerHasValue = innerKnown.some(name => {
        const val = values[name as ReplyFooterTemplatePlaceholder];
        return typeof val === 'string' && val.length > 0;
      });
      return innerHasValue ? full : '';
    });
    const replaced = withoutEmptyBrackets
      .replace(TEMPLATE_PLACEHOLDER_RE, (full, name: string) => {
        if (!TEMPLATE_PLACEHOLDER_SET.has(name)) return full;
        return values[name as ReplyFooterTemplatePlaceholder] ?? '';
      })
      .replace(/\s+/g, ' ')
      .trim();
    if (!replaced) continue;
    renderedSegments.push({ text: replaced, sepBefore: pendingSep });
  }
  if (renderedSegments.length === 0) return null;
  let out = renderedSegments[0]!.text;
  for (let i = 1; i < renderedSegments.length; i++) {
    out += (renderedSegments[i]!.sepBefore || ' · ') + renderedSegments[i]!.text;
  }
  return out;
}

export type ReplyFooterPreferences = Partial<Record<ReplyFooterKey, boolean>> & {
  replyFooterTemplate?: string;
  replyFooterCost?: ReplyFooterCost;
};

/** Only explicit booleans and sanitized templates are accepted; unknown keys never cross IPC/env boundaries. */
export function normalizeReplyFooter(value: unknown): ReplyFooterPreferences {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const raw = value as Record<string, unknown>;
  const prefs: ReplyFooterPreferences = Object.fromEntries(REPLY_FOOTER_KEYS.flatMap(key =>
    typeof raw[key] === 'boolean' ? [[key, raw[key]]] : []));
  const template = normalizeReplyFooterTemplate(raw.replyFooterTemplate);
  if (template) prefs.replyFooterTemplate = template;
  const cost = normalizeReplyFooterCost(raw.replyFooterCost);
  if (cost) prefs.replyFooterCost = cost;
  return prefs;
}

/** Host-injected snapshot for env-only sends; malformed input uses defaults. */
export function parseReplyFooterEnv(value: string | undefined): ReplyFooterPreferences {
  try { return normalizeReplyFooter(JSON.parse(value ?? '{}')); }
  catch { return {}; }
}

/**
 * Project a full usage snapshot down to only the metrics a footer policy/template
 * is allowed to show. Context occupancy and account quota are always dropped;
 * cost / cumulative tokens / credits / extension segments are retained only when
 * explicitly requested. Shared by the daemon reply-card snapshot and the
 * `botmux send` offline fallback so the two paths cannot diverge.
 */
export function selectFooterUsageFields(
  full: Pick<CardUsageSnapshot, 'tokens' | 'replyCost' | 'cost' | 'credits' | 'extensionSegments'>,
  opts: { includeTokens?: boolean; includeCost?: boolean; includeExtras?: boolean },
): Pick<CardUsageSnapshot, 'context' | 'quota' | 'tokens' | 'replyCost' | 'cost' | 'credits' | 'extensionSegments'> {
  return {
    // Selective reply-footers never carry context occupancy or account quota;
    // explicit undefined keys also neutralize the same fields when this projection
    // is spread over a legacy/old-daemon snapshot that still contains them.
    context: null,
    quota: undefined,
    tokens: opts.includeTokens ? full.tokens : null,
    ...(full.replyCost ? { replyCost: full.replyCost } : {}),
    cost: opts.includeCost && full.cost ? full.cost : undefined,
    credits: opts.includeExtras && typeof full.credits === 'number' ? full.credits : undefined,
    extensionSegments: opts.includeExtras && Array.isArray(full.extensionSegments) && full.extensionSegments.length > 0
      ? full.extensionSegments
      : undefined,
  };
}

/**
 * Project a snapshot received from the daemon `/usage` IPC (including a legacy
 * daemon that still returns full context/quota and no extension segments) for
 * the `botmux send` reply footer. Runtime identity fields on the snapshot
 * (model/effort/variant/display name) are preserved; only the gated metric
 * fields are neutralized. `fullUsage` (usageDisplay=footer or template needs
 * context) passes the snapshot through unchanged.
 */
export function projectSendUsageSnapshot(
  snapshot: CardUsageSnapshot,
  runtime: Pick<CardUsageSnapshot, 'model' | 'reasoningEffort'>,
  opts: { fullUsage: boolean; includeTokens: boolean; includeCost: boolean; includeExtras: boolean },
): CardUsageSnapshot {
  if (opts.fullUsage) return { ...runtime, ...snapshot };
  return {
    ...runtime,
    ...snapshot,
    ...selectFooterUsageFields(snapshot, {
      includeTokens: opts.includeTokens,
      includeCost: opts.includeCost,
      includeExtras: opts.includeExtras,
    }),
  } as CardUsageSnapshot;
}

/** One effective policy for every footer block, including actions and custom cards. */
export function resolveReplyFooterPolicy(preferences: ReplyFooterPreferences = {}) {
  const enabled = preferences.replyFooterEnabled !== false;
  const usage = enabled && preferences.replyFooterUsage !== false;
  const template = enabled ? normalizeReplyFooterTemplate(preferences.replyFooterTemplate) : undefined;
  const templateReqs = replyFooterTemplateRequirements(template);
  return {
    enabled,
    compact: preferences.replyFooterCompact === true,
    brand: enabled && preferences.replyFooterBrand !== false,
    console: enabled && preferences.replyFooterConsole !== false,
    model: enabled && preferences.replyFooterModel !== false,
    // Also applies to model identity in the live status card, independently of footer visibility.
    effortSource: preferences.replyFooterEffortSource !== false,
    usage,
    tokens: usage && (preferences.replyFooterTokens === true || templateReqs.needsTokens),
    quotaRemaining: usage && preferences.replyFooterQuotaRemaining === true,
    quotaReset: usage && preferences.replyFooterQuotaReset === true,
    recipients: enabled && preferences.replyFooterRecipients !== false,
    session: enabled && (preferences.replyFooterSession === true || templateReqs.needsSession),
    contextSharing: enabled && preferences.replyFooterContextSharing !== false,
    voice: enabled && preferences.replyFooterVoice !== false,
    template,
    templateReqs,
  };
}
