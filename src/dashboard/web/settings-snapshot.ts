const SETTINGS_SNAPSHOT_TTL_MS = 30_000;
let cardBrandLabel: { value: boolean; expiresAt: number } | undefined;
// One process-wide sequence covers shell auth, SettingsPage and Bot Defaults.
// A response may commit only while its request is still the newest operation.
let settingsGeneration = 0;

function writeCardBrandLabelSnapshot(settings: unknown, now: number): void {
  if (!settings || typeof settings !== 'object') return;
  const value = (settings as { cardBrandLabel?: unknown }).cardBrandLabel;
  if (typeof value === 'boolean') {
    cardBrandLabel = { value, expiresAt: now + SETTINGS_SNAPSHOT_TTL_MS };
  }
}

/** Start a settings GET. Successful PUTs and newer GETs invalidate this token. */
export function beginDashboardSettingsRead(): number {
  return ++settingsGeneration;
}

/** Commit a GET only if no newer GET or confirmed write has intervened. */
export function acceptDashboardSettingsRead(settings: unknown, generation: number, now = Date.now()): boolean {
  if (generation !== settingsGeneration) return false;
  writeCardBrandLabelSnapshot(settings, now);
  return true;
}

/** Accept an authoritative document already returned by a successful PUT. */
export function acceptDashboardSettingsSnapshot(settings: unknown, now = Date.now()): void {
  settingsGeneration++;
  writeCardBrandLabelSnapshot(settings, now);
}

export function cachedCardBrandLabelEnabled(now = Date.now()): boolean | undefined {
  return cardBrandLabel && now < cardBrandLabel.expiresAt ? cardBrandLabel.value : undefined;
}
