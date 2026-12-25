import type { BackendType } from '../adapters/backend/types.js';
import { logger } from '../utils/logger.js';

export const BACKEND_TYPES: readonly BackendType[] = [
  'tmux', 'hc', 'herdr', 'zellij', 'zmx', 'riff', 'mojo', 'remote-runner', 'orca',
];

export const DEFAULT_LOCAL_BACKEND: BackendType = 'tmux';

let legacyPtyWarningEmitted = false;

/** Test-isolation hook; production parsing intentionally warns only once/process. */
export function resetLegacyBackendWarningForTests(): void {
  legacyPtyWarningEmitted = false;
}

export function warnLegacyPtyBackendOnce(): void {
  if (legacyPtyWarningEmitted) return;
  // The introspection getters are part of the concrete logger but many tests
  // substitute a partial logger with only info/warn/error/debug. A deprecation
  // notice must never throw (and thereby break backend resolution) on such a
  // double; treat a missing getter as "not silent" and emit the warning.
  const silent = typeof logger.isSilent === 'function' ? logger.isSilent() : false;
  const debug = typeof logger.isDebug === 'function' ? logger.isDebug() : false;
  if (silent && !debug) return;
  legacyPtyWarningEmitted = true;
  logger.warn("[backend] backendType/BACKEND_TYPE=pty 已移除，本次已自动映射为 hc（herdr-core）；请更新配置，不要再使用 pty");
}

/** True only for the retired spelling (case/space tolerant). Used to preserve
 * the migration origin through layers that normalize the value to `hc`. */
export function isLegacyPtyBackend(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return value.trim().toLowerCase() === 'pty';
}

/** Deserialize current or historical configuration. Unknown non-empty strings
 * remain visible to the existing validation/selection layer instead of being
 * silently replaced by a valid default. */
export function normalizeBackendType(value: unknown): BackendType | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === 'pty') {
    warnLegacyPtyBackendOnce();
    return 'hc';
  }
  // Only the retired spelling is case/space tolerant. Every other raw value is
  // preserved byte-for-byte so existing validators still reject near-misses
  // such as ` TMUX ` or `tmux ` instead of normalizing them into valid values.
  return value as BackendType;
}

/** Validate a NEW dashboard/CLI edit; the removed spelling is not re-written. */
export function parseEditableBackendType(value: unknown): BackendType | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  return (BACKEND_TYPES as readonly string[]).includes(normalized)
    ? normalized as BackendType
    : undefined;
}

/** Legacy rows and IPC snapshots can outlive the union's removed 'pty' member. */
export function backendTypeOrDefault(value: unknown, fallback: BackendType = DEFAULT_LOCAL_BACKEND): BackendType {
  return normalizeBackendType(value) ?? fallback;
}
