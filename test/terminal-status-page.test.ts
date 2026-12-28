import { afterEach, describe, expect, it } from 'vitest';

import { setDefaultLocale } from '../src/i18n/index.js';
import { messages as enMessages } from '../src/i18n/en.js';
import { messages as zhMessages } from '../src/i18n/zh.js';
import {
  terminalStatusHtml,
  type TerminalRecoveryStatus,
  type TerminalStatusKind,
} from '../src/core/terminal-status-page.js';

const STATUS_KINDS: TerminalStatusKind[] = [
  'starting',
  'closed',
  'not-found',
  'forbidden',
  'unavailable',
  'suspended',
];

function message(locale: 'en' | 'zh', key: string, params: Record<string, number> = {}): string {
  let value = (locale === 'en' ? enMessages : zhMessages)[key]!;
  for (const [name, replacement] of Object.entries(params)) value = value.replaceAll(`{${name}}`, String(replacement));
  return value;
}

afterEach(() => {
  setDefaultLocale('zh');
});

describe('terminalStatusHtml', () => {
  it.each(['zh', 'en'] as const)('renders a localized suspended explanation with or without wake access in %s', locale => {
    for (const canWake of [false, true]) {
      const html = terminalStatusHtml('suspended', locale, canWake);
      expect(html).toContain(`<h1>${message(locale, 'terminal.status.suspended.title')}</h1>`);
      expect(html).toContain('data-suspend-reason="unknown"');
      expect(html).toContain(message(locale, 'terminal.status.suspended.context_preserved'));
      expect(html.match(/<li>/g)).toHaveLength(3);
    }
  });

  it('offers a same-document POST only on a recoverable suspended page with wake permission', () => {
    for (const locale of ['en', 'zh'] as const) {
      const wakePage = terminalStatusHtml('suspended', locale, true);
      expect(wakePage).toMatch(/<form\b[^>]*method="post"[^>]*>/i);
      expect(wakePage).toContain('<button type="submit"');
      expect(wakePage).toContain(message(locale, 'terminal.status.suspended.wake'));
      for (const kind of STATUS_KINDS) {
        expect(terminalStatusHtml(kind, locale)).not.toContain('<form');
        if (kind !== 'suspended') expect(terminalStatusHtml(kind, locale, true)).not.toContain('<form');
      }
    }
  });

  it.each<TerminalRecoveryStatus>(['missing-working-dir', 'unsupported', 'unavailable'])(
    'never offers a wake form when recovery is %s', recovery => {
      const html = terminalStatusHtml('suspended', 'zh', true, undefined, { recovery });
      expect(html).not.toContain('<form');
      expect(html).toContain(`data-recovery="${recovery}"`);
      const suffix = recovery === 'missing-working-dir' ? 'missing_working_dir'
        : recovery === 'unsupported' ? 'unsupported' : 'check_unavailable';
      expect(html).toContain(message('zh', `terminal.status.suspended.recovery.${suffix}.detail`));
    },
  );

  it('explains a known live-worker-cap suspension with its limit', () => {
    const html = terminalStatusHtml('suspended', 'en', true, undefined, {
      reason: 'live_worker_cap', maxLiveWorkers: 7, recovery: 'recoverable',
    });
    expect(html).toContain('data-suspend-reason="known"');
    expect(html).toContain(message('en', 'terminal.status.suspended.reason.live_worker_cap_limit', { count: 7 }));
    expect(html).toContain('<form');
    expect(html).not.toContain('<ol>');
  });

  it.each([
    'idle_timeout', 'idle_ttl', 'idle_spin', 'host_pressure', 'admission_reclaim',
    'working_dir_changed', 'context_rewind', 'cli_install_changed', 'codex_app_active_writer',
  ])('uses known-reason copy rather than the unknown-reason list for %s', reason => {
    const html = terminalStatusHtml('suspended', 'zh', false, undefined, { reason });
    expect(html).toContain('data-suspend-reason="known"');
    expect(html).not.toContain('<ol>');
    expect(html).not.toContain(reason);
  });

  it('uses a gentle fallback without echoing an unrecognized internal reason', () => {
    const html = terminalStatusHtml('suspended', 'en', false, undefined, { reason: '<private-policy-key>' });
    expect(html).toContain('data-suspend-reason="generic"');
    expect(html).toContain(message('en', 'terminal.status.suspended.reason.unknown'));
    expect(html).not.toContain('private-policy-key');
    expect(html).not.toContain('<ol>');
  });

  it('guides a read-only visitor without presenting a wake control', () => {
    const html = terminalStatusHtml('suspended', 'zh', false, undefined, { readOnly: true });
    expect(html).toContain('data-access="read-only"');
    expect(html).toContain(message('zh', 'terminal.status.suspended.readonly.detail'));
    expect(html).not.toContain('<form');
    expect(terminalStatusHtml('suspended', 'zh', true, undefined, { readOnly: true })).not.toContain('data-access="read-only"');
  });

  it('keeps every shipped terminal status translation available in English', () => {
    for (const key of Object.keys(zhMessages).filter(key => key.startsWith('terminal.status.'))) {
      expect(Object.prototype.hasOwnProperty.call(enMessages, key), `missing en key: ${key}`).toBe(true);
      expect(enMessages[key]).not.toMatch(/[㐀-鿿]/);
    }
  });

  it.each(STATUS_KINDS)('preserves the workbench status marker and self-contained page for %s', kind => {
    const html = terminalStatusHtml(kind, 'en');
    expect(html).toContain(`<body data-botmux-terminal-status="${kind}">`);
    expect(html).toContain('<html lang="en">');
    expect(html).not.toMatch(/<(?:script|link)\b[^>]*(?:src|href)=["']https?:/i);
  });

  it('leaves retry control to the user without polling the daemon', () => {
    setDefaultLocale('zh');
    const html = terminalStatusHtml('starting');
    expect(html).toContain(message('zh', 'terminal.status.starting.detail'));
    expect(html).not.toContain('<script');
    expect(html).not.toContain('location.reload');
    expect(html).not.toContain('setTimeout');
  });
});
