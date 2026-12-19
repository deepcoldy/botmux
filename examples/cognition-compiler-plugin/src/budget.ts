import {
  TRUST_LEVELS,
  type AttentionBudgetDecision,
  type AttentionBudgetOverview,
  type AttentionBudgetPolicy,
  type FeedbackLogEntry,
  type MicroFeedbackVerdict,
  type OpenLoopRecord,
  type PersistedState,
  type TrustLevel,
} from './types.js';

export function trustLevelRank(level: TrustLevel): number {
  return TRUST_LEVELS.indexOf(level);
}

function parseTimezoneOffsetMinutes(tz: string): number | undefined {
  if (tz === 'UTC' || tz === 'Etc/UTC' || tz === 'GMT') return 0;
  if (tz === 'Asia/Shanghai' || tz === 'Asia/Chongqing' || tz === 'Asia/Hong_Kong') return 480;
  const match = /^([+-])(\d{2}):?(\d{2})$/.exec(tz.trim());
  if (!match) return undefined;
  const sign = match[1] === '-' ? -1 : 1;
  const hours = Number(match[2]);
  const mins = Number(match[3]);
  if (hours > 14 || mins > 59) return undefined;
  return sign * (hours * 60 + mins);
}

export function getLocalDayAndHour(now: Date, timezone: string): { day: string; hour: number } {
  const fixedOffset = parseTimezoneOffsetMinutes(timezone);
  if (fixedOffset !== undefined) {
    const shifted = new Date(now.getTime() + fixedOffset * 60_000);
    const y = shifted.getUTCFullYear();
    const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
    const d = String(shifted.getUTCDate()).padStart(2, '0');
    return { day: `${y}-${m}-${d}`, hour: shifted.getUTCHours() };
  }
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hour12: false,
    });
    const parts = fmt.formatToParts(now);
    const map: Record<string, string> = {};
    for (const part of parts) {
      map[part.type] = part.value;
    }
    const hourRaw = Number(map.hour ?? '0');
    const hour = hourRaw === 24 ? 0 : hourRaw;
    return {
      day: `${map.year ?? '1970'}-${map.month ?? '01'}-${map.day ?? '01'}`,
      hour: Number.isFinite(hour) ? hour : 0,
    };
  } catch {
    const y = now.getUTCFullYear();
    const m = String(now.getUTCMonth() + 1).padStart(2, '0');
    const d = String(now.getUTCDate()).padStart(2, '0');
    return { day: `${y}-${m}-${d}`, hour: now.getUTCHours() };
  }
}

export function isInQuietHours(policy: AttentionBudgetPolicy, now: Date = new Date()): boolean {
  if (policy.quietHoursStart === policy.quietHoursEnd) return false;
  const { hour } = getLocalDayAndHour(now, policy.timezone);
  if (policy.quietHoursStart < policy.quietHoursEnd) {
    return hour >= policy.quietHoursStart && hour < policy.quietHoursEnd;
  }
  return hour >= policy.quietHoursStart || hour < policy.quietHoursEnd;
}

export function normalizeBudgetDay(
  state: PersistedState,
  policy: AttentionBudgetPolicy,
  now: Date = new Date(),
): void {
  const { day } = getLocalDayAndHour(now, policy.timezone);
  if (state.budgetDay !== day) {
    state.budgetDay = day;
    state.nudgesUsedToday = 0;
  }
}

export function getBudgetOverview(
  state: PersistedState,
  policy: AttentionBudgetPolicy,
  now: Date = new Date(),
): AttentionBudgetOverview {
  const { day } = getLocalDayAndHour(now, policy.timezone);
  const used = state.budgetDay === day ? state.nudgesUsedToday : 0;
  return {
    dailyNudgeCap: policy.dailyNudgeCap,
    nudgesUsedToday: used,
    remainingNudges: Math.max(0, policy.dailyNudgeCap - used),
    inQuietHours: isInQuietHours(policy, now),
    cooldownMinutes: policy.cooldownMinutes,
    consecutiveNoisy: state.consecutiveNoisy,
  };
}

export function evaluateAttentionBudget(
  state: PersistedState,
  policy: AttentionBudgetPolicy,
  now: Date = new Date(),
): AttentionBudgetDecision {
  const trustLevel = state.trustLevel;
  if (trustLevel === 'L0') {
    return {
      allowed: false,
      delivery: 'shadow',
      reason: 'trust_level_L0_shadow_only',
      deferToDigest: false,
      countsAgainstQuota: false,
    };
  }

  if (isInQuietHours(policy, now)) {
    return {
      allowed: false,
      delivery: 'suppressed',
      reason: 'quiet_hours',
      deferToDigest: true,
      countsAgainstQuota: false,
    };
  }

  const { day } = getLocalDayAndHour(now, policy.timezone);
  const used = state.budgetDay === day ? state.nudgesUsedToday : 0;
  if (used >= policy.dailyNudgeCap) {
    return {
      allowed: false,
      delivery: 'suppressed',
      reason: 'daily_quota_exhausted',
      deferToDigest: true,
      countsAgainstQuota: false,
    };
  }

  if (state.lastNudgeAt && policy.cooldownMinutes > 0) {
    const lastMs = Date.parse(state.lastNudgeAt);
    if (Number.isFinite(lastMs) && now.getTime() - lastMs < policy.cooldownMinutes * 60_000) {
      return {
        allowed: false,
        delivery: 'suppressed',
        reason: 'cooldown_active',
        deferToDigest: true,
        countsAgainstQuota: false,
      };
    }
  }

  if (trustLevel === 'L1') {
    return {
      allowed: true,
      delivery: 'digest',
      reason: 'allowed_L1_digest',
      deferToDigest: false,
      countsAgainstQuota: true,
    };
  }

  if (trustLevel === 'L2') {
    return {
      allowed: true,
      delivery: 'live',
      reason: 'allowed_L2_proactive',
      deferToDigest: false,
      countsAgainstQuota: true,
    };
  }

  return {
    allowed: true,
    delivery: 'autonomous',
    reason: 'allowed_L3_scoped',
    deferToDigest: false,
    countsAgainstQuota: true,
  };
}

export function recordNudgeDelivered(
  state: PersistedState,
  policy: AttentionBudgetPolicy,
  now: Date = new Date(),
): void {
  normalizeBudgetDay(state, policy, now);
  state.nudgesUsedToday += 1;
  state.lastNudgeAt = now.toISOString();
}

export function applyMicroFeedbackToState(input: {
  state: PersistedState;
  policy: AttentionBudgetPolicy;
  loop?: OpenLoopRecord;
  verdict: MicroFeedbackVerdict;
  snoozeMinutes?: number;
  now?: Date;
}): {
  downgraded: boolean;
  previousTrustLevel: TrustLevel;
  newTrustLevel: TrustLevel;
} {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const { state, policy, loop, verdict } = input;
  const previousTrustLevel = state.trustLevel;
  let downgraded = false;

  if (verdict === 'dismissed_noisy') {
    state.consecutiveNoisy += 1;
    if (loop) {
      loop.status = 'dismissed';
      loop.updatedAt = nowIso;
    }
    const threshold = Math.max(1, policy.noisyDowngradeThreshold);
    if (state.consecutiveNoisy >= threshold && state.trustLevel !== 'L0') {
      state.trustLevel = 'L0';
      downgraded = true;
      state.auditLog.push({
        ts: nowIso,
        event: 'auto_downgrade',
        from: previousTrustLevel,
        to: 'L0',
        reason: `consecutive_dismissed_noisy (${state.consecutiveNoisy} >= ${threshold})`,
        meta: {
          consecutiveNoisy: state.consecutiveNoisy,
          threshold,
        },
      });
    }
  } else if (verdict === 'accepted') {
    state.consecutiveNoisy = 0;
    if (loop) {
      loop.status = 'resolved';
      loop.updatedAt = nowIso;
    }
  } else if (verdict === 'corrected') {
    state.consecutiveNoisy = 0;
    if (loop) {
      loop.status = 'resolved';
      loop.updatedAt = nowIso;
    }
  } else if (verdict === 'snoozed') {
    const minutes = input.snoozeMinutes ?? policy.snoozeMinutes;
    if (loop) {
      loop.snoozedUntil = new Date(now.getTime() + minutes * 60_000).toISOString();
      loop.status = 'watching';
      loop.updatedAt = nowIso;
    }
  }

  return {
    downgraded,
    previousTrustLevel,
    newTrustLevel: state.trustLevel,
  };
}

export function setTrustLevelWithAudit(
  state: PersistedState,
  nextLevel: TrustLevel,
  reason = 'manual_update',
  now: Date = new Date(),
): { previousTrustLevel: TrustLevel; newTrustLevel: TrustLevel; resetNoisy: boolean } {
  const previousTrustLevel = state.trustLevel;
  const resetNoisy = trustLevelRank(nextLevel) > trustLevelRank(previousTrustLevel);
  state.trustLevel = nextLevel;
  if (resetNoisy) {
    state.consecutiveNoisy = 0;
  }
  if (previousTrustLevel !== nextLevel) {
    state.auditLog.push({
      ts: now.toISOString(),
      event: 'trust_level_changed',
      from: previousTrustLevel,
      to: nextLevel,
      reason,
      meta: { resetNoisy },
    });
  }
  return { previousTrustLevel, newTrustLevel: nextLevel, resetNoisy };
}

export function computeShadowPrecision(entries: readonly FeedbackLogEntry[]): {
  precisionRate?: number;
  noisyRate: number;
  quietDayFalseNudges: number;
} {
  let accepted = 0;
  let corrected = 0;
  let noisy = 0;
  for (const entry of entries) {
    if (entry.verdict === 'accepted') accepted += 1;
    else if (entry.verdict === 'corrected') corrected += 1;
    else if (entry.verdict === 'dismissed_noisy') noisy += 1;
  }
  const scored = accepted + corrected + noisy;
  if (scored === 0) {
    return { precisionRate: undefined, noisyRate: 0, quietDayFalseNudges: 0 };
  }
  return {
    precisionRate: Math.round((accepted / scored) * 10000) / 10000,
    noisyRate: Math.round((noisy / scored) * 10000) / 10000,
    quietDayFalseNudges: noisy,
  };
}
