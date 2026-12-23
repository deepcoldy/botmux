import { localeForBot } from '../i18n/index.js';

function lookupHint(locale: 'zh' | 'en', allowed = false): string {
  if (allowed) return locale === 'en'
    ? 'Read this group’s messages if needed.'
    : '可按需查阅本群原文。';
  return locale === 'en'
    ? 'History lookup is disabled.'
    : '禁止查阅历史原文。';
}

/** Localized, model-facing progress hint. Progress mode never injects raw
 *  message bodies; this is the only content the model receives about the gap. */
export function progressHintText(appId: string, options: {
  topic: boolean;
  verified: boolean;
  allowHistoryLookup?: boolean;
  total?: number;
  earliest?: number | null;
  cachedTotal?: number;
  locale?: 'zh' | 'en';
}): string {
  const locale = options.locale ?? (localeForBot(appId) === 'en' ? 'en' : 'zh');
  const { topic, verified, total = 0, earliest = null, cachedTotal } = options;
  const scope = locale === 'en' ? (topic ? 'This topic' : 'The main chat') : (topic ? '本话题' : '本群顶层');
  const guidance = lookupHint(locale, options.allowHistoryLookup);

  if (!verified) {
    const cached = typeof cachedTotal === 'number' && cachedTotal > 0
      ? (locale === 'en' ? ` (last count: ${cachedTotal})` : `（上次统计 ${cachedTotal} 条）`)
      : '';
    const unverified = locale === 'en'
      ? `${scope}: new-message count unverified${cached}.`
      : `${scope}新增条数未核实${cached}。`;
    return `${unverified} ${guidance}`;
  }

  const earliestLabel = earliest === null || earliest === undefined ? '' : `，最早 ${formatEarliest(earliest, locale)}`;
  if (locale === 'en') {
    const when = earliest === null || earliest === undefined ? '' : `, earliest ${formatEarliest(earliest, 'en')}`;
    return `${scope}: ${total} new message${total === 1 ? '' : 's'}${when}. ${guidance}`;
  }
  return `${scope}新增 ${total} 条${earliestLabel}。${guidance}`;
}

/** Date + wall time + explicit short timezone offset so the boundary is not
 *  ambiguous across days or host time zones. */
export function formatEarliest(epochMs: number, locale: 'zh' | 'en'): string {
  try {
    return new Intl.DateTimeFormat(locale === 'en' ? 'en-US' : 'zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZoneName: 'shortOffset',
    }).format(new Date(epochMs));
  } catch {
    return new Date(epochMs).toISOString();
  }
}

/** The fallback sentence used when a progress bundle is missing but the group
 *  is in progress mode (e.g. a read raced with preparation). */
export function progressUnverifiedFallback(appId: string, allowHistoryLookup = false): string {
  const locale = localeForBot(appId) === 'en' ? 'en' : 'zh';
  const count = locale === 'en' ? 'The new-message count is unverified.' : '新增条数未核实。';
  return `<shared_group_context>${count} ${lookupHint(locale, allowHistoryLookup)}</shared_group_context>`;
}
