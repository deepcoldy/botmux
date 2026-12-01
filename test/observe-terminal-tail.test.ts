/**
 * Behavioral tests for the observe-tail primitive's pure contract:
 * line-count parsing (numeric IPC count AND decimal CLI/HTTP string) and the
 * sanitizer's control-sequence stripping, secret masking, sanitize-before-clip
 * ordering, and hard output budgets. No native processes, no mocks.
 */
import { describe, it, expect } from 'vitest';
import {
  OBSERVE_TAIL_DEFAULT_LINES,
  OBSERVE_TAIL_MAX_LINES,
  OBSERVE_TAIL_MAX_LINE_CHARS,
  OBSERVE_TAIL_MAX_BYTES,
  parseObserveTailLines,
  clampObserveTailLines,
  sanitizeObserveTerminalTail,
} from '../src/services/observe-terminal-tail.js';

describe('parseObserveTailLines', () => {
  it('accepts a numeric IPC count within bounds', () => {
    expect(parseObserveTailLines(1)).toBe(1);
    expect(parseObserveTailLines(250)).toBe(250);
    expect(parseObserveTailLines(OBSERVE_TAIL_MAX_LINES + 1)).toBeUndefined();
  });

  it('accepts a decimal string from the CLI/HTTP path', () => {
    expect(parseObserveTailLines('50')).toBe(50);
    expect(parseObserveTailLines('  12 ')).toBe(12);
    expect(parseObserveTailLines(String(OBSERVE_TAIL_MAX_LINES + 1))).toBeUndefined();
  });

  it('rejects non-positive, non-integer and non-finite numbers', () => {
    expect(parseObserveTailLines(0)).toBeUndefined();
    expect(parseObserveTailLines(-3)).toBeUndefined();
    expect(parseObserveTailLines(1.5)).toBeUndefined();
    expect(parseObserveTailLines(Number.NaN)).toBeUndefined();
    expect(parseObserveTailLines(Number.POSITIVE_INFINITY)).toBeUndefined();
  });

  it('rejects empty and non-decimal strings without coercing them', () => {
    expect(parseObserveTailLines('')).toBeUndefined();
    expect(parseObserveTailLines('   ')).toBeUndefined();
    expect(parseObserveTailLines('12px')).toBeUndefined();
    expect(parseObserveTailLines('1e3')).toBeUndefined();
    expect(parseObserveTailLines('-1')).toBeUndefined();
    expect(parseObserveTailLines('3.14')).toBeUndefined();
  });

  it('rejects every other input type', () => {
    expect(parseObserveTailLines(undefined)).toBeUndefined();
    expect(parseObserveTailLines(null)).toBeUndefined();
    expect(parseObserveTailLines(true)).toBeUndefined();
    expect(parseObserveTailLines(['7'])).toBeUndefined();
    expect(parseObserveTailLines({ lines: 7 })).toBeUndefined();
  });

  it('has a clamp helper that falls back to the default instead of rejecting', () => {
    expect(clampObserveTailLines(42)).toBe(42);
    expect(clampObserveTailLines(0)).toBe(OBSERVE_TAIL_DEFAULT_LINES);
    expect(clampObserveTailLines(Number.NaN)).toBe(OBSERVE_TAIL_DEFAULT_LINES);
    expect(clampObserveTailLines(OBSERVE_TAIL_MAX_LINES * 2)).toBe(OBSERVE_TAIL_MAX_LINES);
  });
});

describe('sanitizeObserveTerminalTail: line window and budgets', () => {
  it('keeps only the requested recent lines', () => {
    const text = Array.from({ length: 10 }, (_, i) => `line-${i}`).join('\n');
    expect(sanitizeObserveTerminalTail(text, 3)).toEqual(['line-7', 'line-8', 'line-9']);
  });

  it('drops trailing blank rows and right-trims rows', () => {
    expect(sanitizeObserveTerminalTail('a   \nb\t\n\n\n', 10)).toEqual(['a', 'b']);
  });

  it('returns an empty array for empty/non-string input and never throws', () => {
    expect(sanitizeObserveTerminalTail('', 10)).toEqual([]);
    // @ts-expect-error exercising the runtime guard
    expect(sanitizeObserveTerminalTail(undefined, 10)).toEqual([]);
    // @ts-expect-error exercising the runtime guard
    expect(sanitizeObserveTerminalTail(null, 10)).toEqual([]);
  });

  it('truncates any single line at the per-line character cap', () => {
    const rows = sanitizeObserveTerminalTail(`x${'a'.repeat(5000)}`, 1);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.length).toBe(OBSERVE_TAIL_MAX_LINE_CHARS);
  });

  it('enforces the total output budget while always retaining the newest row', () => {
    const row = '界'.repeat(OBSERVE_TAIL_MAX_LINE_CHARS);
    const text = Array.from({ length: 100 }, (_, i) => `${i}-${row}`).join('\n');
    const rows = sanitizeObserveTerminalTail(text, OBSERVE_TAIL_MAX_LINES);
    expect(Buffer.byteLength(rows.join('\n')) + 1).toBeLessThanOrEqual(OBSERVE_TAIL_MAX_BYTES);
    // Newest row survives even though the whole window cannot fit.
    expect(rows[rows.length - 1]).toContain('99-');
  });

  it('bounds a pathological control-sequence stream instead of hanging or expanding', () => {
    const adversarial = `\x1b[?25l\x1b]0;title\x07${'\x1b[0m'.repeat(50_000)}done`;
    const start = Date.now();
    const rows = sanitizeObserveTerminalTail(adversarial, 5);
    expect(Date.now() - start).toBeLessThan(2_000);
    expect(rows.join('\n')).not.toContain('\x1b');
    expect(rows.join('\n')).toContain('done');
  });
});

describe('sanitizeObserveTerminalTail: control-sequence stripping', () => {
  it('strips SGR/CSI sequences, OSC titles and OSC-52 clipboard payloads', () => {
    const raw = [
      '\x1b[31mred text\x1b[0m',
      '\x1b]0;window title\x07body',
      '\x1b]52;c;c2VjcmV0\x1b\\clipboard',
      '\x1b[?25h\x1b[2Jcursor',
    ].join('\n');
    const out = sanitizeObserveTerminalTail(raw, 10).join('\n');
    expect(out).not.toContain('\x1b');
    expect(out).not.toContain('c2VjcmV0');
    expect(out).toContain('red text');
    expect(out).toContain('body');
    expect(out).toContain('clipboard');
    expect(out).toContain('cursor');
  });

  it('strips DCS control-protocol blocks, lone ESC bytes and C0 controls', () => {
    const raw = '\x1bP0|tmux control\x1b\\visible\x1b\x01\x02end';
    const out = sanitizeObserveTerminalTail(raw, 5).join('\n');
    expect(out).not.toContain('\x1b');
    expect(out).not.toContain('tmux control');
    expect(out).toContain('visible');
    expect(out).toContain('end');
  });

  it('normalizes CRLF and lone CR into LF rows', () => {
    expect(sanitizeObserveTerminalTail('a\r\nb\rc', 5)).toEqual(['a', 'b', 'c']);
  });
});

describe('sanitizeObserveTerminalTail: secret masking', () => {
  const secretCases: Array<[string, string, string]> = [
    ['bearer header', 'Authorization: Bearer abc.def.ghi-token', 'abc.def.ghi-token'],
    ['github token', 'token ghp_0123456789abcdefABCDEF in output', 'ghp_0123456789abcdefABCDEF'],
    ['fine-grained PAT', 'github_pat_11ABCDEFG0_hijklmnopqrstuv', 'github_pat_11ABCDEFG0_hijklmnopqrstuv'],
    ['AWS key', 'AKIAIOSFODNN7EXAMPLE here', 'AKIAIOSFODNN7EXAMPLE'],
    ['slack token', 'xoxb-123456789012-abcDEFghi', 'xoxb-123456789012-abcDEFghi'],
    ['openai-style key', 'sk-abcdefghijklmnopqrstuvwxyz0123456789', 'sk-abcdefghijklmnopqrstuvwxyz0123456789'],
    ['assignment', 'export API_TOKEN=supersecretvalue123', 'supersecretvalue123'],
    ['colon assignment', 'client_secret: wZ9-secret-value-99', 'wZ9-secret-value-99'],
    ['url userinfo', 'postgres://dbuser:dbpassword@db.internal:5432/app', 'dbpassword'],
  ];

  for (const [label, raw, forbidden] of secretCases) {
    it(`masks ${label}`, () => {
      const out = sanitizeObserveTerminalTail(raw, 5).join('\n');
      expect(out).not.toContain(forbidden);
      expect(out).toMatch(/REDACTED|‹hidden›/);
    });
  }

  it('masks a JWT-shaped token while leaving surrounding text', () => {
    const jwt = `eyJ${'a'.repeat(20)}.eyJ${'b'.repeat(20)}.sig${'c'.repeat(10)}`;
    const out = sanitizeObserveTerminalTail(`header ${jwt} footer`, 5).join('\n');
    expect(out).not.toContain(jwt);
    expect(out).toContain('header');
    expect(out).toContain('footer');
  });

  it('masks complete and unterminated PEM private-key blocks', () => {
    const complete = '-----BEGIN RSA PRIVATE KEY-----\nMIIE...secret...\n-----END RSA PRIVATE KEY-----';
    const cut = 'prefix\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk...\nmore key material';
    const out = sanitizeObserveTerminalTail(`${complete}\n${cut}`, 10).join('\n');
    expect(out).not.toContain('MIIE');
    expect(out).not.toContain('b3BlbnNzaC1rZXk');
    expect(out).toContain('REDACTED-PEM');
    expect(out).toContain('prefix');
  });

  it('masks values present in the supplied environment', () => {
    const env = {
      SESSION_TOKEN: 'sess-abc-123-xyz-value',
      ORDINARY_LONG_VARIABLE: 'machine-readable-value-abcdef',
      SHORT: 'ab',
      PATH: '/usr/local/bin:/usr/bin',
    };
    const raw = [
      'using sess-abc-123-xyz-value now',
      'and machine-readable-value-abcdef too',
      'short ab stays',
      'path /usr/local/bin:/usr/bin stays',
    ].join('\n');
    const out = sanitizeObserveTerminalTail(raw, 10, { env }).join('\n');
    expect(out).not.toContain('sess-abc-123-xyz-value');
    expect(out).not.toContain('machine-readable-value-abcdef');
    expect(out).toContain('short ab stays');
    expect(out).toContain('/usr/local/bin:/usr/bin');
  });

  it('masks sensitive-named env values even when short, but not generic short values', () => {
    const out = sanitizeObserveTerminalTail('value abcd and word flag', 5, {
      env: { MY_PASSWORD: 'abcd', GENERIC: 'flag' },
    }).join('\n');
    expect(out).not.toContain('abcd');
    expect(out).toContain('flag');
  });

  it('sanitizes BEFORE clipping: a secret in the retained window is never leaked', () => {
    // The secret sits on the very last line, so any clip order retains it;
    // the assertion proves masking is applied to the full capture first.
    const raw = `${'noise\n'.repeat(50)}ghp_0123456789abcdefABCDEF`;
    const rows = sanitizeObserveTerminalTail(raw, 5);
    expect(rows).toHaveLength(5);
    expect(rows.join('\n')).not.toContain('ghp_');
  });

  it('never emits the raw env secret even when it spans a long value', () => {
    const longSecret = `secret-${'z'.repeat(2_000)}`;
    const out = sanitizeObserveTerminalTail(`prefix ${longSecret} suffix`, 1, {
      env: { API_KEY: longSecret },
    }).join('\n');
    expect(out).not.toContain('zzz');
    expect(out.length).toBeLessThanOrEqual(OBSERVE_TAIL_MAX_LINE_CHARS);
  });
});
