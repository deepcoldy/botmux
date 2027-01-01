/**
 * Shared <available_bots> inline↔collapse rendering, independent of any one
 * CLI's downstream prompt normalizer.
 *
 * session-manager emits the full <bot/> roster for ≤ AVAILABLE_BOTS_INLINE_MAX
 * peers and a names-only collapsed body line above it. The collapsed separator
 * must follow the explicit locale or, when omitted, the process default.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { buildNewTopicPrompt } from '../src/core/session-manager.js';
import { getDefaultLocale, setDefaultLocale, type Locale } from '../src/i18n/index.js';

const mk = (n: number) => Array.from({ length: n }, (_, i) => ({
  name: `Bot${i + 1}`, displayName: `Bot${i + 1}`, openId: `ou_${'z'.repeat(30)}${i}`,
}));

// locale === null → omit the arg entirely so it falls back to the process default.
const envelope = (peers: number, locale: Locale | null = 'zh') =>
  buildNewTopicPrompt(
    'do the thing', 'sess', 'claude-code', undefined, undefined, undefined,
    mk(peers), undefined, { name: 'Me', openId: 'ou_me' },
    locale ?? undefined, undefined, {},
  );

const block = (p: string) => (p.match(/<available_bots[\s\S]*?<\/available_bots>/) || [''])[0];

describe('buildNewTopicPrompt <available_bots> rendering', () => {
  afterEach(() => setDefaultLocale('zh'));

  it('≤3 peers: inline roster with open_ids, no count attr', () => {
    const b = block(envelope(3));
    expect(b).toContain('<bot ');
    expect(b).toContain('ou_zzzzzzzzzzzzzzzzzzzzzzzzzzzzzz0');
    expect(b).not.toContain('count=');
  });

  it('>3 peers: collapse to a names-only pointer with count, open_ids deferred', () => {
    const b = block(envelope(4));
    expect(b).toContain('count="4"');
    expect(b).not.toContain('<bot ');
    expect(b).not.toContain('ou_');
    for (const n of ['Bot1', 'Bot2', 'Bot3', 'Bot4']) expect(b).toContain(n);
  });

  it('collapsed separator follows the process default locale when the arg is omitted', () => {
    setDefaultLocale('en');
    expect(getDefaultLocale()).toBe('en');
    const b = block(envelope(4, null));
    expect(b).toContain('count="4"');
    expect(b).toContain('Bot1, Bot2');
    expect(b).not.toContain('、');
  });

  it('0 peers: no block', () => {
    expect(block(envelope(0))).toBe('');
  });
});
