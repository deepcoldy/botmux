import { describe, expect, it } from 'vitest';
import {
  buildOptimisticChatGrantMeta,
  CHAT_GRANT_EXPIRING_SOON_MS,
  describeChatGrantExpiry,
  describeChatGrantQuota,
  detectGrantMetaLocale,
  formatGrantCountdown,
  getGrantMetaCopy,
  grantBadgeStyle,
  parseChatGrantMeta,
} from '../src/dashboard/web/member-access-grant-meta.js';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe('member-access-grant-meta pure helpers', () => {
  it('detects zh/en locale from translator output without touching global i18n dictionaries', () => {
    expect(detectGrantMetaLocale(() => '已授权')).toBe('zh');
    expect(detectGrantMetaLocale(() => 'Granted')).toBe('en');
    // Key-echoing unit-test stubs default deterministically to zh.
    expect(detectGrantMetaLocale(key => key)).toBe('zh');
    expect(getGrantMetaCopy('zh').revokeChat).toBe('撤销');
    expect(getGrantMetaCopy('en').revokeChat).toBe('Revoke');
  });

  it('parses valid quota/expiresAt metadata and ignores malformed values', () => {
    expect(parseChatGrantMeta({ quota: { limit: 5.9, used: 2.1 }, expiresAt: 1_700_000_000_000 })).toEqual({
      quota: { limit: 5, used: 2 },
      expiresAt: 1_700_000_000_000,
    });
    expect(parseChatGrantMeta({ quota: { limit: 0, used: 0 }, expiresAt: -1 })).toEqual({});
    expect(parseChatGrantMeta({ quota: { limit: 3, used: -1 }, expiresAt: Number.NaN })).toEqual({});
    expect(parseChatGrantMeta(null)).toEqual({});
  });

  it('builds optimistic metadata from UI selector options', () => {
    const now = 1_700_000_000_000;
    expect(buildOptimisticChatGrantMeta('3', '3600000', now)).toEqual({
      quota: { limit: 3, used: 0 },
      expiresAt: now + 3_600_000,
    });
    expect(buildOptimisticChatGrantMeta('unlimited', 'permanent', now)).toEqual({});
    expect(buildOptimisticChatGrantMeta('10', 'permanent', now)).toEqual({
      quota: { limit: 10, used: 0 },
    });
    expect(buildOptimisticChatGrantMeta('unlimited', '28800000', now)).toEqual({
      expiresAt: now + 28_800_000,
    });
  });

  it('formats countdown strings across all buckets in zh and en', () => {
    expect(formatGrantCountdown(-1, 'zh')).toBe('已过期');
    expect(formatGrantCountdown(0, 'en')).toBe('Expired');
    expect(formatGrantCountdown(Number.NaN, 'en')).toBe('Expired');

    expect(formatGrantCountdown(1, 'zh')).toBe('剩 <1分钟');
    expect(formatGrantCountdown(59_999, 'en')).toBe('<1m left');

    expect(formatGrantCountdown(MINUTE, 'zh')).toBe('剩 1分钟');
    expect(formatGrantCountdown(15 * MINUTE, 'en')).toBe('15m left');

    expect(formatGrantCountdown(2 * HOUR, 'zh')).toBe('剩 2小时');
    expect(formatGrantCountdown(2 * HOUR, 'en')).toBe('2h left');
    expect(formatGrantCountdown(2 * HOUR + 35 * MINUTE, 'zh')).toBe('剩 2小时35分');
    expect(formatGrantCountdown(2 * HOUR + 35 * MINUTE, 'en')).toBe('2h 35m left');

    expect(formatGrantCountdown(7 * DAY, 'zh')).toBe('剩 7天');
    expect(formatGrantCountdown(7 * DAY, 'en')).toBe('7d left');
    expect(formatGrantCountdown(2 * DAY + 5 * HOUR, 'zh')).toBe('剩 2天5小时');
    expect(formatGrantCountdown(2 * DAY + 5 * HOUR, 'en')).toBe('2d 5h left');
  });

  it('classifies expiry tones accurately around the expiring-soon and expired boundaries', () => {
    const now = 1_700_000_000_000;

    expect(describeChatGrantExpiry(undefined, now, 'zh')).toEqual({
      label: '永久有效',
      tone: 'normal',
    });
    expect(describeChatGrantExpiry(undefined, now, 'en')).toEqual({
      label: 'Permanent',
      tone: 'normal',
    });

    // Strictly above 15m -> normal
    const safe = describeChatGrantExpiry(now + CHAT_GRANT_EXPIRING_SOON_MS + 1, now, 'zh');
    expect(safe.tone).toBe('normal');
    expect(safe.label).toBe('剩 15分钟');
    expect(safe.title).toBeTruthy();

    // Exactly 15m -> warning (expiring soon)
    const atBoundary = describeChatGrantExpiry(now + CHAT_GRANT_EXPIRING_SOON_MS, now, 'en');
    expect(atBoundary.tone).toBe('warning');
    expect(atBoundary.label).toBe('15m left');

    // Under 1 minute -> warning
    const underMinute = describeChatGrantExpiry(now + 30_000, now, 'zh');
    expect(underMinute.tone).toBe('warning');
    expect(underMinute.label).toBe('剩 <1分钟');

    // Exactly 0ms remaining -> danger (expired)
    const atZero = describeChatGrantExpiry(now, now, 'zh');
    expect(atZero.tone).toBe('danger');
    expect(atZero.label).toBe('已过期');

    // Past -> danger (expired)
    const past = describeChatGrantExpiry(now - 5_000, now, 'en');
    expect(past.tone).toBe('danger');
    expect(past.label).toBe('Expired');
  });

  it('classifies quota tones accurately across unlimited, fresh, normal, low, and exhausted states', () => {
    expect(describeChatGrantQuota(undefined, 'zh')).toEqual({ label: '不限额度', tone: 'normal' });
    expect(describeChatGrantQuota(undefined, 'en')).toEqual({ label: 'Unlimited', tone: 'normal' });

    // Fresh 1-shot grant has used=0 -> normal (not low warning yet)
    expect(describeChatGrantQuota({ limit: 1, used: 0 }, 'zh')).toEqual({ label: '余 1/1', tone: 'normal' });
    expect(describeChatGrantQuota({ limit: 10, used: 7 }, 'en')).toEqual({ label: '3/10 left', tone: 'normal' });

    // Low quota: <= 20% remaining after use, or exactly 1 remaining after use
    expect(describeChatGrantQuota({ limit: 10, used: 8 }, 'zh')).toEqual({ label: '余 2/10', tone: 'warning' });
    expect(describeChatGrantQuota({ limit: 3, used: 2 }, 'en')).toEqual({ label: '1/3 left', tone: 'warning' });

    // Exhausted: remaining <= 0
    expect(describeChatGrantQuota({ limit: 3, used: 3 }, 'zh')).toEqual({ label: '额度已尽 (0/3)', tone: 'danger' });
    expect(describeChatGrantQuota({ limit: 3, used: 5 }, 'en')).toEqual({ label: 'Quota exhausted (0/3)', tone: 'danger' });
  });

  it('maps tones to existing dashboard CSS variables', () => {
    expect(grantBadgeStyle('normal').color).toBe('var(--muted)');
    expect(grantBadgeStyle('warning').color).toBe('var(--warning)');
    expect(grantBadgeStyle('warning').border).toContain('var(--warning)');
    expect(grantBadgeStyle('danger').color).toBe('var(--danger)');
    expect(grantBadgeStyle('danger').border).toContain('var(--danger)');
  });
});
