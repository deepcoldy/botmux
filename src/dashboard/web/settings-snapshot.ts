const SETTINGS_SNAPSHOT_TTL_MS = 30_000;
let cardBrandLabel: { value: boolean; expiresAt: number } | undefined;

/** Accept the settings document already fetched by shell authentication or a
 * successful PUT. The short TTL covers first-screen consumers without turning
 * an external config edit into a process-lifetime stale value. */
export function acceptDashboardSettingsSnapshot(settings: unknown, now = Date.now()): void {
  if (!settings || typeof settings !== 'object') return;
  const value = (settings as { cardBrandLabel?: unknown }).cardBrandLabel;
  if (typeof value === 'boolean') {
    cardBrandLabel = { value, expiresAt: now + SETTINGS_SNAPSHOT_TTL_MS };
  }
}

export function cachedCardBrandLabelEnabled(now = Date.now()): boolean | undefined {
  return cardBrandLabel && now < cardBrandLabel.expiresAt ? cardBrandLabel.value : undefined;
}
