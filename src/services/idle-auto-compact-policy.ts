/**
 * Defaults for the per-session idle auto-compact (`/idlecompact`,
 * core/idle-auto-compact.ts) and how loudly it reports to the topic.
 *
 * Two layers share one shape, like `providerRecovery`: the machine-wide
 * default in `~/.botmux/config.json` (`idleAutoCompact`) and the per-bot
 * override in `bots.json` (`idleAutoCompact`). Each field resolves
 * independently — bot value, else global value, else built-in default.
 *
 *  - `enabled` / `minutes`: what a session gets when nobody set it on that
 *    session. A session's own `/idlecompact on|off|<minutes>` or card button
 *    always wins, including an explicit off.
 *  - `notify`: which idle-compact notices go to the topic, for every session
 *    of the bot (explicitly enabled ones included). `all` (the default) sends
 *    each one; `compacted` drops the "skipped, context too small" notice but
 *    still sends a compact and every failure (refused, interrupted); `none`
 *    sends nothing and only logs.
 *
 * Missing on both layers = exactly the behavior before these settings
 * existed: off unless a session turns it on, every notice sent.
 *
 * Leaf module (no imports): config.json and bots.json readers load it.
 */

export const IDLE_AUTO_COMPACT_MIN_MINUTES = 1;
/** Must stay below the cache window so at least one sweep tick lands in it. */
export const IDLE_AUTO_COMPACT_MAX_MINUTES = 59;

export type IdleAutoCompactNotifyMode = 'all' | 'compacted' | 'none';
export const IDLE_AUTO_COMPACT_NOTIFY_MODES: readonly IdleAutoCompactNotifyMode[] = ['all', 'compacted', 'none'];

export interface IdleAutoCompactConfig {
  /** Default for sessions with no setting of their own. */
  enabled?: boolean;
  /** Default idle minutes (1–59) for those sessions; absent = 55. */
  minutes?: number;
  /** Which notices reach the topic. Absent = `all`. */
  notify?: IdleAutoCompactNotifyMode;
}

export interface ResolvedIdleAutoCompactPolicy {
  enabled: boolean;
  minutes?: number;
  notify: IdleAutoCompactNotifyMode;
}

const KEYS = new Set(['enabled', 'minutes', 'notify']);

/** Strict normalizer for writes (`/botconfig set`, bots.json load): unknown
 *  keys and out-of-range values throw. `undefined`/`null` clears the layer. */
export function normalizeIdleAutoCompactConfig(value: unknown): IdleAutoCompactConfig | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('idleAutoCompact must be an object');
  const input = value as Record<string, unknown>;
  const unknown = Object.keys(input).find(key => !KEYS.has(key));
  if (unknown) throw new Error(`Unknown idleAutoCompact field: ${unknown}`);
  const out: IdleAutoCompactConfig = {};
  if (input.enabled !== undefined && input.enabled !== null) {
    if (typeof input.enabled !== 'boolean') throw new Error('idleAutoCompact.enabled must be boolean');
    out.enabled = input.enabled;
  }
  if (input.minutes !== undefined && input.minutes !== null) {
    const minutes = input.minutes;
    if (typeof minutes !== 'number' || !Number.isInteger(minutes)
      || minutes < IDLE_AUTO_COMPACT_MIN_MINUTES || minutes > IDLE_AUTO_COMPACT_MAX_MINUTES) {
      throw new Error(`idleAutoCompact.minutes must be an integer between ${IDLE_AUTO_COMPACT_MIN_MINUTES} and ${IDLE_AUTO_COMPACT_MAX_MINUTES}`);
    }
    out.minutes = minutes;
  }
  if (input.notify !== undefined && input.notify !== null) {
    if (!(IDLE_AUTO_COMPACT_NOTIFY_MODES as readonly unknown[]).includes(input.notify)) {
      throw new Error(`idleAutoCompact.notify must be one of ${IDLE_AUTO_COMPACT_NOTIFY_MODES.join(', ')}`);
    }
    out.notify = input.notify as IdleAutoCompactNotifyMode;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Lenient reader for `config.json`: a malformed block is ignored whole. */
export function readIdleAutoCompactConfig(raw: unknown): IdleAutoCompactConfig | undefined {
  try { return normalizeIdleAutoCompactConfig(raw); } catch { return undefined; }
}

/** Field-wise merge: bot value, else global value, else built-in default. */
export function resolveIdleAutoCompactPolicy(
  globalLayer: IdleAutoCompactConfig | undefined,
  botLayer: IdleAutoCompactConfig | undefined,
): ResolvedIdleAutoCompactPolicy {
  const minutes = botLayer?.minutes ?? globalLayer?.minutes;
  return {
    enabled: (botLayer?.enabled ?? globalLayer?.enabled) === true,
    ...(minutes !== undefined ? { minutes } : {}),
    notify: botLayer?.notify ?? globalLayer?.notify ?? 'all',
  };
}
