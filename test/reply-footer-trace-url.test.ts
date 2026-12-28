import { describe, expect, it } from 'vitest';
import { buildReplyCardFooter } from '../src/im/lark/md-card.js';
import { normalizeReplyCardPresentation, normalizeReplyTraceUrl } from '../src/services/reply-card-render.js';

describe('reply footer trajectory deep-link', () => {
  it('accepts credential-free #/insights deep links and rejects query tokens, hash tokens, or unsafe URLs', () => {
    const valid = 'https://m-host.example.com/#/insights?tab=sessions&sess=00000000-0000-4000-8000-000000000001&detail=trajectory';
    expect(normalizeReplyTraceUrl(valid)).toBe(valid);

    // Must reject ?t=<token> query strings and credential params inside hash fragments
    expect(normalizeReplyTraceUrl('https://m-abc.example.com/?t=secret-token#/insights?sess=123')).toBeUndefined();
    expect(normalizeReplyTraceUrl('https://m-abc.example.com/#/insights?t=secret-token&sess=123')).toBeUndefined();
    expect(normalizeReplyTraceUrl('https://m-abc.example.com/#/insights?token=secret&sess=123')).toBeUndefined();
    // Must reject non-root path, loose prefix (#/insights-evil), non-insights hashes, or markdown injection
    expect(normalizeReplyTraceUrl('https://m-abc.example.com/#/insights-evil?sess=123')).toBeUndefined();
    expect(normalizeReplyTraceUrl('https://m-abc.example.com/other#/insights?sess=123')).toBeUndefined();
    expect(normalizeReplyTraceUrl('https://m-abc.example.com/#/settings')).toBeUndefined();
    expect(normalizeReplyTraceUrl('https://m-abc.example.com/')).toBeUndefined();
    expect(normalizeReplyTraceUrl('javascript:alert(1)#/insights')).toBeUndefined();
    expect(normalizeReplyTraceUrl(`${valid})[injected](https://evil.example)`)).toBeUndefined();
  });

  it('preserves valid traceUrl and drops unsafe traceUrl in normalizeReplyCardPresentation', () => {
    const valid = 'https://m-host.example.com/#/insights?tab=sessions&sess=sess-1&detail=trajectory';
    expect(normalizeReplyCardPresentation({ traceUrl: valid }).traceUrl).toBe(valid);
    expect(normalizeReplyCardPresentation({ traceUrl: 'https://m-host.example.com/?t=leak#/insights' }).traceUrl).toBeUndefined();
  });

  it('renders clickable trace link alongside console link in final reply footer and respects replyFooterConsole toggle', () => {
    const consoleUrl = 'https://m-host.example.com/';
    const traceUrl = 'https://m-host.example.com/#/insights?tab=sessions&sess=sess-42&detail=trajectory';

    const zh = buildReplyCardFooter({
      locale: 'zh',
      presentation: { footerPreferences: {}, consoleUrl, traceUrl },
    });
    expect(zh?.content).toContain(`[控制台](${consoleUrl})`);
    expect(zh?.content).toContain(`[执行轨迹](${traceUrl})`);

    const en = buildReplyCardFooter({
      locale: 'en',
      presentation: { footerPreferences: {}, consoleUrl, traceUrl },
    });
    expect(en?.content).toContain(`[Console](${consoleUrl})`);
    expect(en?.content).toContain(`[Trace](${traceUrl})`);

    // Turning off replyFooterConsole hides both console and trace links
    const hidden = buildReplyCardFooter({
      locale: 'zh',
      presentation: { footerPreferences: { replyFooterConsole: false }, consoleUrl, traceUrl },
    });
    expect(hidden?.content).not.toContain(consoleUrl);
    expect(hidden?.content).not.toContain(traceUrl);

    // Custom footer template can place {trace} explicitly
    const custom = buildReplyCardFooter({
      locale: 'zh',
      presentation: {
        footerPreferences: { replyFooterTemplate: '{brand} · {trace}' },
        consoleUrl,
        traceUrl,
      },
    });
    expect(custom?.content).toContain(`[执行轨迹](${traceUrl})`);
    expect(custom?.content).not.toContain(`[控制台](${consoleUrl})`);
  });
});
