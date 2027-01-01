/**
 * Auto-compaction policy layers.
 *
 * Two layers share one shape, like `providerRecovery` and
 * `idleAutoCompact`: the machine-wide default in `~/.botmux/config.json`
 * (flat `dashboard.autoCompactEnabled` / `autoCompactThreshold` /
 * `autoCompactMaxTokens` / `autoCompactNotify` fields, parsed by global-config.ts) and the
 * per-bot override in `bots.json` (`autoCompact` block). Each field
 * resolves independently: bot value, else global value, else unset.
 *
 * `maxTokens` needs an explicit disable marker: a bot that sets `0` or
 * `null` turns off a global cap without falling back to it. The
 * normalizer keeps that marker; the resolver is the only place that
 * turns it into "no cap". A missing layer means the feature stays off.
 *
 * `notify` only decides whether the topic gets the compaction status card;
 * it never affects when or whether a compaction runs, nor the streaming card
 * (see `disableStreamingCard` / `noCardChats`). That card is also the only
 * place an unfinished compaction shows up in the topic, so `none` leaves it
 * to the log.
 */

/** `all` (the default) posts the compaction status card; `none` leaves it out. */
export type AutoCompactNotifyMode = 'all' | 'none';
export const AUTO_COMPACT_NOTIFY_MODES: readonly AutoCompactNotifyMode[] = ['all', 'none'];

export interface AutoCompactConfig {
  enabled?: boolean;
  /** Context percent (1-100) that fires compaction. Absent inherits. */
  threshold?: number;
  /** Absolute used-token cap. `0` or `null` disables a global cap. */
  maxTokens?: number | null;
  /** Whether the topic gets the status card. Absent inherits. */
  notify?: AutoCompactNotifyMode;
}

export interface ResolvedAutoCompactPolicy {
  enabled: boolean;
  threshold?: number;
  maxTokens?: number;
  /** Only present when a layer sets it; absent = `all`. */
  notify?: AutoCompactNotifyMode;
}

export interface AutoCompactGlobalLayer {
  enabled?: boolean;
  threshold?: number;
  maxTokens?: number;
  notify?: AutoCompactNotifyMode;
}

const KEYS = new Set(['enabled', 'threshold', 'maxTokens', 'notify']);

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
  if (input.notify !== undefined && input.notify !== null) {
    if (!AUTO_COMPACT_NOTIFY_MODES.includes(input.notify as AutoCompactNotifyMode)) {
      throw new Error(`autoCompact.notify must be one of ${AUTO_COMPACT_NOTIFY_MODES.join(', ')}`);
    }
    out.notify = input.notify as AutoCompactNotifyMode;
  }
  return Object.keys(out).length > 0 ? out : undefined;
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
  const notify = botLayer?.notify ?? globalLayer?.notify;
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
    ...(notify !== undefined ? { notify } : {}),
  };
}
