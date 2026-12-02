/**
 * Usage provider attribution — explicit, fail-closed per-bot/per-model
 * provider resolution for the token usage ledger.
 *
 * Botmux orchestrates external CLIs and does not intercept model HTTP traffic.
 * Provider labels therefore come only from explicit configuration (e.g. a bot's
 * `usageProvider` block in bots.json or an explicit call-site override); when
 * absent, attribution remains undefined rather than guessing from model names.
 */
import type { ModelTokenUsage } from './model-token-usage.js';

export interface UsageProviderConfig {
  /** Fallback provider for models without a more specific rule in `models`. */
  default?: string;
  /** Exact model id or trailing-wildcard prefix (`ep-*`) -> provider label. */
  models?: Record<string, string>;
}

export type UsageProviderInput = string | UsageProviderConfig;

const MAX_PROVIDER_NAME_LEN = 128;
const MAX_PATTERN_LEN = 256;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const RESERVED_MODEL_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
]);

/** Normalize a single provider label; invalid or empty values return undefined. */
export function normalizeUsageProviderName(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_PROVIDER_NAME_LEN) {
    return undefined;
  }
  return trimmed;
}

function normalizeModelPattern(raw: string): string | undefined {
  if (CONTROL_CHAR_RE.test(raw)) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_PATTERN_LEN || RESERVED_MODEL_KEYS.has(trimmed)) {
    return undefined;
  }
  const starIdx = trimmed.indexOf('*');
  if (starIdx !== -1) {
    // Only a single trailing wildcard with a non-empty prefix (e.g. `ep-*`) is
    // supported; bare `*` duplicates `default` and mid-string globs are rejected.
    if (starIdx !== trimmed.length - 1 || starIdx === 0) return undefined;
  }
  return trimmed;
}

/**
 * Loosely parse a bot's `usageProvider` config from bots.json:
 * - `"openai"` -> `{ default: "openai" }`
 * - `{ default?: string, models?: Record<string, string> }` -> normalized copy
 * Invalid entries are dropped; completely empty configs return undefined.
 */
export function normalizeUsageProviderConfig(raw: unknown): UsageProviderConfig | undefined {
  if (typeof raw === 'string') {
    const name = normalizeUsageProviderName(raw);
    return name ? { default: name } : undefined;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const result: UsageProviderConfig = {};

  const def = normalizeUsageProviderName(obj.default);
  if (def) result.default = def;

  if (obj.models && typeof obj.models === 'object' && !Array.isArray(obj.models)) {
    const models: Record<string, string> = {};
    for (const [rawPattern, rawProvider] of Object.entries(obj.models as Record<string, unknown>)) {
      const pattern = normalizeModelPattern(rawPattern);
      const provider = normalizeUsageProviderName(rawProvider);
      if (pattern && provider) models[pattern] = provider;
    }
    if (Object.keys(models).length > 0) result.models = models;
  }

  if (result.default === undefined && result.models === undefined) return undefined;
  return result;
}

/**
 * Resolve the provider for one model id from explicit config.
 * Precedence: exact model match -> longest trailing-`*` prefix -> `config.default` -> undefined.
 * When `modelId` is empty (unknown model), `config.default` applies only if
 * `config.models` cannot route any model to a different provider (fail-closed).
 */
export function resolveUsageProvider(
  modelId: string | undefined,
  config?: UsageProviderConfig,
): string | undefined {
  const normalized = normalizeUsageProviderConfig(config);
  if (!normalized) return undefined;
  const model = typeof modelId === 'string' ? modelId.trim() : '';
  if (!model) {
    if (!normalized.default) return undefined;
    if (normalized.models && Object.values(normalized.models).some(p => p !== normalized.default)) {
      return undefined;
    }
    return normalized.default;
  }
  if (normalized.models) {
    if (Object.prototype.hasOwnProperty.call(normalized.models, model)) {
      return normalized.models[model];
    }
    let bestPrefix = '';
    let bestProvider: string | undefined;
    for (const [pattern, provider] of Object.entries(normalized.models)) {
      if (!pattern.endsWith('*')) continue;
      const prefix = pattern.slice(0, -1);
      if (prefix.length > 0 && model.startsWith(prefix) && prefix.length > bestPrefix.length) {
        bestPrefix = prefix;
        bestProvider = provider;
      }
    }
    if (bestProvider) return bestProvider;
  }
  return normalized.default;
}

export interface RecordProviderAttribution {
  /** Top-level provider; omitted when a multi-model turn spans multiple or unattributed providers. */
  provider?: string;
  /** Per-model provider aligned with `deltas` when multi-model attribution is present. */
  modelProviders?: Array<string | undefined>;
}

/**
 * Resolve record-level and per-model provider attribution for one ledger delta.
 * Explicit `explicitProvider` overrides `config`; otherwise `config` resolves each model.
 */
export function resolveRecordProviderAttribution(args: {
  explicitProvider?: string;
  config?: UsageProviderConfig;
  model: string;
  deltas?: ModelTokenUsage[];
}): RecordProviderAttribution {
  const explicit = normalizeUsageProviderName(args.explicitProvider);
  const normalizedConfig = normalizeUsageProviderConfig(args.config);
  if (args.deltas && args.deltas.length > 0) {
    const modelProviders = args.deltas.map(delta => explicit ?? resolveUsageProvider(delta.model, normalizedConfig));
    const first = modelProviders[0];
    const uniform = first !== undefined && modelProviders.every(p => p === first);
    return {
      ...(uniform ? { provider: first } : {}),
      modelProviders,
    };
  }
  const provider = explicit ?? resolveUsageProvider(args.model, normalizedConfig);
  return provider ? { provider } : {};
}
