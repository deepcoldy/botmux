const SETTINGS_SNAPSHOT_TTL_MS = 30_000;
let cardBrandLabel: { value: boolean; expiresAt: number } | undefined;
// One process-wide sequence covers shell auth, SettingsPage and Bot Defaults.
// A response may commit only while its request is still the newest operation.
let settingsGeneration = 0;
let personalSubstituteTarget: string | null | undefined;
let personalSubstituteTargetEpoch = 0;

function writeCardBrandLabelSnapshot(settings: unknown, now: number): void {
  if (!settings || typeof settings !== 'object') return;
  const value = (settings as { cardBrandLabel?: unknown }).cardBrandLabel;
  if (typeof value === 'boolean') {
    cardBrandLabel = { value, expiresAt: now + SETTINGS_SNAPSHOT_TTL_MS };
  }
}

function writePersonalSubstituteTargetSnapshot(settings: unknown): void {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return;
  // Bot Defaults also accepts a partial { cardBrandLabel } document here. An
  // absent section is unknown, not an authoritative target=null transition.
  if (!Object.prototype.hasOwnProperty.call(settings, 'personalSubstitute')) return;
  const rawPersonal = (settings as { personalSubstitute?: unknown }).personalSubstitute;
  let next: string | null;
  if (rawPersonal === null) {
    next = null;
  } else if (rawPersonal && typeof rawPersonal === 'object' && !Array.isArray(rawPersonal)) {
    const rawTarget = (rawPersonal as { targetBotAppId?: unknown }).targetBotAppId;
    next = typeof rawTarget === 'string' && rawTarget.trim() ? rawTarget.trim() : null;
  } else {
    return;
  }
  if (personalSubstituteTarget !== undefined && next !== personalSubstituteTarget) {
    personalSubstituteTargetEpoch++;
  }
  personalSubstituteTarget = next;
}

/**
 * Monotonic epoch of accepted parent target changes. Same-target revisions do
 * not advance it; A→B→A does, even if React has not committed either snapshot.
 */
export function getDashboardPersonalSubstituteTargetEpoch(): number {
  return personalSubstituteTargetEpoch;
}

/** Start a settings GET. Successful PUTs and newer GETs invalidate this token. */
export function beginDashboardSettingsRead(): number {
  return ++settingsGeneration;
}

/** Commit a GET only if no newer GET or confirmed write has intervened. */
export function acceptDashboardSettingsRead(settings: unknown, generation: number, now = Date.now()): boolean {
  if (generation !== settingsGeneration) return false;
  writeCardBrandLabelSnapshot(settings, now);
  writePersonalSubstituteTargetSnapshot(settings);
  return true;
}

/** Accept an authoritative document already returned by a successful PUT. */
export function acceptDashboardSettingsSnapshot(settings: unknown, now = Date.now()): void {
  settingsGeneration++;
  writeCardBrandLabelSnapshot(settings, now);
  writePersonalSubstituteTargetSnapshot(settings);
}

export function cachedCardBrandLabelEnabled(now = Date.now()): boolean | undefined {
  return cardBrandLabel && now < cardBrandLabel.expiresAt ? cardBrandLabel.value : undefined;
}
