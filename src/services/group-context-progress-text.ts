import { localeForBot } from '../i18n/index.js';

/** Localized, model-facing progress hint. Progress mode never injects raw
 *  message bodies; this is the only content the model receives about the gap. */
export function progressHintText(appId: string, options: {
  topic: boolean;
  verified: boolean;
  total?: number;
  earliest?: number | null;
  cachedTotal?: number;
  locale?: 'zh' | 'en';
}): string {
  const locale = options.locale ?? (localeForBot(appId) === 'en' ? 'en' : 'zh');
  const { topic, verified, total = 0, earliest = null, cachedTotal } = options;
  const scope = locale === 'en' ? (topic ? 'This topic' : 'The main chat') : (topic ? '本话题' : '本群顶层');
  const doNotRead = locale === 'en'
    ? 'No raw history is provided; do not call history/quoted. Ask the user for any missing information.'
    : '未提供历史原文；请勿调用 history/quoted，缺少关键信息时请用户补充。';

  if (!verified) {
    const cached = typeof cachedTotal === 'number' && cachedTotal > 0
      ? (locale === 'en' ? ` (last count: ${cachedTotal})` : `（上次统计 ${cachedTotal} 条）`)
      : '';
    const unverified = locale === 'en'
      ? `${scope} since the last prompt: the new-message count is unverified${cached}.`
      : `${scope}自上次提示后新增条数未核实${cached}。`;
    return `${unverified}${doNotRead}`;
  }

  const earliestLabel = earliest === null || earliest === undefined ? '' : `，最早 ${formatEarliest(earliest, locale)}`;
  if (locale === 'en') {
    const when = earliest === null || earliest === undefined ? '' : `, earliest ${formatEarliest(earliest, 'en')}`;
    return `${scope} since the last prompt: ${total} new message${total === 1 ? '' : 's'}${when}. ${doNotRead}`;
  }
  return `${scope}自上次提示后新增 ${total} 条${earliestLabel}。${doNotRead}`;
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
export function progressUnverifiedFallback(appId: string): string {
  const locale = localeForBot(appId) === 'en' ? 'en' : 'zh';
  return locale === 'en'
    ? '<shared_group_context>The new-message count is unverified. Do not call history/quoted; ask the user for missing information.</shared_group_context>'
    : '<shared_group_context>新增条数未核实。请勿调用 history/quoted，缺少关键信息时请用户补充。</shared_group_context>';
}
