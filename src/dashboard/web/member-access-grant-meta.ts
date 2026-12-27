import type { CSSProperties } from 'react';
import {
  normalizeGrantDurationOption,
  normalizeGrantQuotaOption,
} from '../../services/grant-policy.js';

export interface ChatGrantQuota {
  limit: number;
  used: number;
}

export interface ChatGrantMeta {
  quota?: ChatGrantQuota;
  expiresAt?: number;
}

export type GrantMetaTone = 'normal' | 'warning' | 'danger';
export type GrantMetaLocale = 'zh' | 'en';

export interface GrantMetaBadge {
  label: string;
  tone: GrantMetaTone;
  title?: string;
}

export interface GrantMetaCopy {
  revokeChat: string;
  revokingChat: string;
  revokeChatOk: string;
  revokeChatFailed: string;
  quotaUnlimited: string;
  expiryPermanent: string;
  expiryExpired: string;
}

/** 15 分钟内到期判定为临期提醒。 */
export const CHAT_GRANT_EXPIRING_SOON_MS = 15 * 60 * 1000;
/** 已使用后剩余比例 <= 20% 或仅余 1 条时判定为低额度提醒。 */
export const CHAT_GRANT_LOW_QUOTA_RATIO = 0.2;

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const COPY_ZH: GrantMetaCopy = {
  revokeChat: '撤销',
  revokingChat: '撤销中…',
  revokeChatOk: '✓ 已撤销本群对话授权',
  revokeChatFailed: '撤销本群授权失败',
  quotaUnlimited: '不限额度',
  expiryPermanent: '永久有效',
  expiryExpired: '已过期',
};

const COPY_EN: GrantMetaCopy = {
  revokeChat: 'Revoke',
  revokingChat: 'Revoking…',
  revokeChatOk: '✓ Chat talk grant revoked',
  revokeChatFailed: 'Failed to revoke chat grant',
  quotaUnlimited: 'Unlimited',
  expiryPermanent: 'Permanent',
  expiryExpired: 'Expired',
};

/**
 * Detect zh/en locale from the active translator without modifying global i18n
 * tables. Falls back to zh for key-echoing test stubs.
 */
export function detectGrantMetaLocale(tr: (key: string) => string): GrantMetaLocale {
  const sample = tr('grantAdmin.grantedTag');
  if (/[\u4e00-\u9fff]/.test(sample)) return 'zh';
  if (sample !== 'grantAdmin.grantedTag' && sample.trim().length > 0) return 'en';
  return 'zh';
}

export function getGrantMetaCopy(locale: GrantMetaLocale): GrantMetaCopy {
  return locale === 'en' ? COPY_EN : COPY_ZH;
}

/** Parse validated quota/expiresAt metadata from a chat-grant subject payload. */
export function parseChatGrantMeta(raw: unknown): ChatGrantMeta {
  if (!raw || typeof raw !== 'object') return {};
  const obj = raw as Record<string, unknown>;
  let quota: ChatGrantQuota | undefined;
  const rawQuota = obj.quota;
  if (rawQuota && typeof rawQuota === 'object') {
    const q = rawQuota as Record<string, unknown>;
    if (
      typeof q.limit === 'number' && Number.isFinite(q.limit) && q.limit > 0
      && typeof q.used === 'number' && Number.isFinite(q.used) && q.used >= 0
    ) {
      quota = { limit: Math.floor(q.limit), used: Math.floor(q.used) };
    }
  }
  const expiresAt = typeof obj.expiresAt === 'number' && Number.isFinite(obj.expiresAt) && obj.expiresAt > 0
    ? obj.expiresAt
    : undefined;
  return {
    ...(quota ? { quota } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

/**
 * Fallback metadata derived from the UI selectors when an older daemon
 * succeeds a grant without echoing quota/expiresAt on the response subjects.
 */
export function buildOptimisticChatGrantMeta(
  quotaOption: string,
  durationOption: string,
  nowMs: number,
): ChatGrantMeta {
  const quotaLimit = normalizeGrantQuotaOption(quotaOption);
  const durationMs = normalizeGrantDurationOption(durationOption);
  return {
    ...(typeof quotaLimit === 'number' ? { quota: { limit: quotaLimit, used: 0 } } : {}),
    ...(typeof durationMs === 'number' ? { expiresAt: nowMs + durationMs } : {}),
  };
}

/** Format remaining milliseconds into a compact localized countdown string. */
export function formatGrantCountdown(remainingMs: number, locale: GrantMetaLocale): string {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
    return locale === 'en' ? COPY_EN.expiryExpired : COPY_ZH.expiryExpired;
  }
  if (remainingMs < MINUTE_MS) {
    return locale === 'en' ? '<1m left' : '剩 <1分钟';
  }
  if (remainingMs < HOUR_MS) {
    const mins = Math.floor(remainingMs / MINUTE_MS);
    return locale === 'en' ? `${mins}m left` : `剩 ${mins}分钟`;
  }
  if (remainingMs < DAY_MS) {
    const hours = Math.floor(remainingMs / HOUR_MS);
    const mins = Math.floor((remainingMs % HOUR_MS) / MINUTE_MS);
    if (mins > 0) return locale === 'en' ? `${hours}h ${mins}m left` : `剩 ${hours}小时${mins}分`;
    return locale === 'en' ? `${hours}h left` : `剩 ${hours}小时`;
  }
  const days = Math.floor(remainingMs / DAY_MS);
  const hours = Math.floor((remainingMs % DAY_MS) / HOUR_MS);
  if (hours > 0) return locale === 'en' ? `${days}d ${hours}h left` : `剩 ${days}天${hours}小时`;
  return locale === 'en' ? `${days}d left` : `剩 ${days}天`;
}

/** Build the compact remaining-quota badge label and warning/danger tone. */
export function describeChatGrantQuota(
  quota: ChatGrantQuota | undefined,
  locale: GrantMetaLocale,
): GrantMetaBadge {
  const copy = getGrantMetaCopy(locale);
  if (!quota) {
    return { label: copy.quotaUnlimited, tone: 'normal' };
  }
  const remaining = Math.max(0, quota.limit - quota.used);
  if (remaining <= 0) {
    return {
      label: locale === 'en' ? `Quota exhausted (0/${quota.limit})` : `额度已尽 (0/${quota.limit})`,
      tone: 'danger',
    };
  }
  const isLow = quota.used > 0 && (remaining === 1 || remaining / quota.limit <= CHAT_GRANT_LOW_QUOTA_RATIO);
  return {
    label: locale === 'en' ? `${remaining}/${quota.limit} left` : `余 ${remaining}/${quota.limit}`,
    tone: isLow ? 'warning' : 'normal',
  };
}

/** Build the compact expiry countdown badge label, tone, and hover timestamp. */
export function describeChatGrantExpiry(
  expiresAt: number | undefined,
  nowMs: number,
  locale: GrantMetaLocale,
): GrantMetaBadge {
  const copy = getGrantMetaCopy(locale);
  if (expiresAt === undefined || !Number.isFinite(expiresAt)) {
    return { label: copy.expiryPermanent, tone: 'normal' };
  }
  const remainingMs = expiresAt - nowMs;
  const tone: GrantMetaTone = remainingMs <= 0
    ? 'danger'
    : remainingMs <= CHAT_GRANT_EXPIRING_SOON_MS
      ? 'warning'
      : 'normal';
  return {
    label: formatGrantCountdown(remainingMs, locale),
    tone,
    title: new Date(expiresAt).toLocaleString(),
  };
}

/** Inline pill styling built strictly on existing dashboard CSS variables. */
export function grantBadgeStyle(tone: GrantMetaTone): CSSProperties {
  const base: CSSProperties = {
    display: 'inline-flex',
    alignItems: 'center',
    padding: '2px 6px',
    borderRadius: '999px',
    fontSize: '11px',
    lineHeight: 1.2,
    whiteSpace: 'nowrap',
  };
  if (tone === 'danger') {
    return {
      ...base,
      border: '1px solid var(--danger)',
      background: 'var(--danger-soft)',
      color: 'var(--danger)',
      fontWeight: 600,
    };
  }
  if (tone === 'warning') {
    return {
      ...base,
      border: '1px solid var(--warning)',
      background: 'var(--warning-soft)',
      color: 'var(--warning)',
      fontWeight: 600,
    };
  }
  return {
    ...base,
    border: '1px solid var(--border-soft)',
    background: 'var(--surface-muted)',
    color: 'var(--muted)',
  };
}
