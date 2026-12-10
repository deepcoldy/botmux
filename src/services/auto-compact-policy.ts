/**
 * Auto-compaction policy layers.
 *
 * Two layers share one shape, like `providerRecovery` and
 * `idleAutoCompact`: the machine-wide default in `~/.botmux/config.json`
 * (flat `dashboard.autoCompactEnabled` / `autoCompactThreshold` /
 * `autoCompactMaxTokens` fields, parsed by global-config.ts) and the
 * per-bot override in `bots.json` (`autoCompact` block). Each field
 * resolves independently: bot value, else global value, else unset.
 *
 * `maxTokens` needs an explicit disable marker: a bot that sets `0` or
 * `null` turns off a global cap without falling back to it. The
 * normalizer keeps that marker; the resolver is the only place that
 * turns it into "no cap". A missing layer means the feature stays off.
 */

export interface AutoCompactConfig {
  enabled?: boolean;
  /** Context percent (1-100) that fires compaction. Absent inherits. */
  threshold?: number;
  /** Absolute used-token cap. `0` or `null` disables a global cap. */
  maxTokens?: number | null;
}

export interface ResolvedAutoCompactPolicy {
  enabled: boolean;
  threshold?: number;
  maxTokens?: number;
}

export interface AutoCompactGlobalLayer {
  enabled?: boolean;
  threshold?: number;
  maxTokens?: number;
}

const KEYS = new Set(['enabled', 'threshold', 'maxTokens']);

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Strict normalizer for writes (`/botconfig set`, bots.json load):
 *  unknown keys and out-of-range values throw. `undefined`/`null`
 *  clears the layer, except `maxTokens: null`, which is an explicit
 *  disable marker and is kept. */
export function normalizeAutoCompactConfig(value: unknown): AutoCompactConfig | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('autoCompact must be an object');
  const input = value as Record<string, unknown>;
  const unknown = Object.keys(input).find(key => !KEYS.has(key));
  if (unknown) throw new Error(`Unknown autoCompact field: ${unknown}`);
  const out: AutoCompactConfig = {};
  if (input.enabled !== undefined && input.enabled !== null) {
    if (typeof input.enabled !== 'boolean') throw new Error('autoCompact.enabled must be boolean');
    out.enabled = input.enabled;
  }
  if (input.threshold !== undefined && input.threshold !== null) {
    const threshold = input.threshold;
    if (typeof threshold !== 'number' || !Number.isFinite(threshold)
      || threshold < 1 || threshold > 100) {
      throw new Error('autoCompact.threshold must be a number between 1 and 100');
    }
    out.threshold = Math.round(threshold);
  }
  if (input.maxTokens !== undefined) {
    const maxTokens = input.maxTokens;
    if (maxTokens === null || maxTokens === 0) {
      out.maxTokens = maxTokens;
    } else if (isPositiveSafeInteger(maxTokens)) {
      out.maxTokens = maxTokens;
    } else {
      throw new Error('autoCompact.maxTokens must be a positive safe integer, 0, or null');
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Lenient reader for hand-edited blocks: a malformed block is ignored whole. */
export function readAutoCompactConfig(raw: unknown): AutoCompactConfig | undefined {
  try { return normalizeAutoCompactConfig(raw); } catch { return undefined; }
}

/** Field-wise merge. The bot layer wins field by field, including an
 *  explicit cap disable: a bot `maxTokens` of `0`/`null` resolves to no
 *  cap even when the global layer sets one. */
export function resolveAutoCompactPolicy(
  globalLayer: AutoCompactGlobalLayer | undefined,
  botLayer: AutoCompactConfig | undefined,
): ResolvedAutoCompactPolicy {
  const enabled = botLayer?.enabled ?? globalLayer?.enabled ?? false;
  const threshold = botLayer?.threshold ?? globalLayer?.threshold;
  let maxTokens: number | undefined;
  if (botLayer && Object.hasOwn(botLayer, 'maxTokens') && botLayer.maxTokens !== undefined) {
    maxTokens = isPositiveSafeInteger(botLayer.maxTokens) ? botLayer.maxTokens : undefined;
  } else if (isPositiveSafeInteger(globalLayer?.maxTokens)) {
    maxTokens = globalLayer!.maxTokens;
  }
  return {
    enabled,
    ...(typeof threshold === 'number' && Number.isFinite(threshold)
      && threshold >= 1 && threshold <= 100 ? { threshold: Math.round(threshold) } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  };
}
