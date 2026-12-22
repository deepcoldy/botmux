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
  legacyPtyWarningEmitted = true;
  logger.warn("[backend] backendType/BACKEND_TYPE=pty 已移除，本次已自动映射为 hc（herdr-core）；请更新配置，不要再使用 pty");
}

/** True only for the retired spelling (case/space tolerant). Used to preserve
 * the migration origin through layers that normalize the value to `hc`. */
export function isLegacyPtyBackend(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return value.trim().toLowerCase() === 'pty';
}

/**
 * The worker's legacy-pty compatibility branch must stay reachable even though
 * every config/session read normalizes `pty` to `hc` before the init message is
 * built. Aggregate the surviving origin signals at the spawn chokepoint.
 */
export function legacyPtyMigrationSignal(input: {
  sessionMigratedFrom?: string;
  botMigratedFrom?: string;
  envBackendType?: string;
}): boolean {
  return input.sessionMigratedFrom === 'pty'
    || input.botMigratedFrom === 'pty'
    || isLegacyPtyBackend(input.envBackendType);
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
