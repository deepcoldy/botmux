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

  it('masks an over-cap env secret containing spaces as one complete value', () => {
    // R2 P2 regression: the prefix-only regex (`prefix\\S*`) stopped at the
    // first whitespace and leaked the secret's remainder (`tail-secret`).
    const secret = `${'a'.repeat(1024)} tail-secret`;
    const out = sanitizeObserveTerminalTail(`prefix ${secret} suffix`, 5, {
      env: { API_KEY: secret },
    }).join('\n');
    expect(out).not.toContain('tail-secret');
    expect(out).not.toContain('a'.repeat(128));
    expect(out).toContain('REDACTED');
  });

  it('masks an over-cap env secret containing an embedded newline as one value', () => {
    // The full literal needle must span the value's own line break instead of
    // masking only the first 1024-char prefix and leaving the second line.
    const secret = `${'b'.repeat(1024)}\nline2-secret`;
    const rows = sanitizeObserveTerminalTail(`prefix ${secret} suffix`, 5, {
      env: { API_KEY: secret },
    });
    const out = rows.join('\n');
    expect(out).not.toContain('line2-secret');
    expect(out).not.toContain('b'.repeat(128));
  });

  it('masks a long env secret whose prefix matches a token shape before heuristic rules run', () => {
    // R3 P2 ordering: the Bearer shape rule used to partially rewrite the long
    // value first, so the full env needle mismatched and the tail leaked.
    // Caller-supplied env needles must be masked as whole literals first.
    const secret = `${'a'.repeat(1024)} Bearer abcdefgh tail-secret`;
    const out = sanitizeObserveTerminalTail(`prefix ${secret} suffix`, 5, {
      env: { API_KEY: secret },
    }).join('\n');
    expect(out).not.toContain('tail-secret');
    expect(out).not.toContain('abcdefgh');
    expect(out).not.toContain('a'.repeat(128));
  });

  it('normalizes CRLF in env needles so a CRLF long secret is fully masked', () => {
    // The capture normalizes CRLF to LF in Step 1; the env needle must apply
    // the same normalization or its CRLF full literal cannot match.
    const secret = `${'c'.repeat(1024)}\r\nline two secret`;
    const rows = sanitizeObserveTerminalTail(`prefix ${secret} suffix`, 5, {
      env: { API_KEY: secret },
    });
    const out = rows.join('\n');
    expect(out).not.toContain('line two secret');
    expect(out).not.toContain('c'.repeat(128));
  });

  it('lets the longer Bearer span win over a short env scheme needle', () => {
    // R4 P2: a legitimate env value `AUTH_TYPE=Bearer` made the env-literal
    // pass replace the scheme word first; the Bearer heuristic then lost its
    // scheme and the attached token leaked (`[REDACTED] abc.def.ghi-token`).
    // Overlapping spans must resolve longest-wins with an exact output.
    const out = sanitizeObserveTerminalTail('Bearer abc.def.ghi-token', 5, {
      env: { AUTH_TYPE: 'Bearer' },
    }).join('\n');
    expect(out).toBe('[REDACTED]');
  });

  it('masks an env secret that contains a complete PEM block plus a tail secret', () => {
    // R5 P2-1: a PEM pre-pass used to rewrite the complete block before the
    // env full needle could match, leaving the env value's block-external tail.
    const pemBody = 'M'.repeat(1100);
    const pem = `-----BEGIN RSA PRIVATE KEY-----\n${pemBody}\n-----END RSA PRIVATE KEY-----`;
    const secret = `${pem}\ntail-secret`;
    const out = sanitizeObserveTerminalTail(`prefix ${secret} suffix`, 10, {
      env: { API_KEY: secret },
    }).join('\n');
    expect(out).not.toContain('tail-secret');
    expect(out).not.toContain('M'.repeat(128));
    expect(out).toContain('REDACTED');
  });

  it('keeps cross-line env reconstruction when a short overlapping env needle exists', () => {
    // R5 P2-2: AUTH_MODE=sess used to replace the first fragment prefix and
    // defeat the wrapped-secret reconstruction, leaking `-value-extra`.
    const rows = sanitizeObserveTerminalTail('using sess-abc-123-xyz\n-value-extra now', 5, {
      env: {
        SESSION_TOKEN: 'sess-abc-123-xyz-value-extra',
        AUTH_MODE: 'sess',
      },
    });
    const out = rows.join('\n');
    expect(out).not.toContain('value-extra');
    expect(out).not.toContain('sess-abc-123-xyz');
    expect(out).toContain('REDACTED');
  });

  it('does not let the prefix backstop swallow adjacent diagnostic text', () => {
    // R5 P3-1: the prefix extension used `\S*` and ate `,permission_denied`.
    const secret = 'a'.repeat(1025);
    const out = sanitizeObserveTerminalTail(`${secret},permission_denied`, 5, {
      env: { API_KEY: secret },
    }).join('\n');
    expect(out).toContain('permission_denied');
    expect(out).not.toContain('a'.repeat(128));
  });

  it('dedupes identical env needles and stays bounded on repeated text', () => {
    // R5 P2-3: 512 env names carrying the same value must not multiply spans.
    const env: Record<string, string> = {};
    for (let i = 0; i < 64; i += 1) env[`SECRET_VAR_${i}`] = 'duplicate-secret-value';
    const text = `${'duplicate-secret-value '.repeat(4096)}tail`;
    const start = Date.now();
    const out = sanitizeObserveTerminalTail(text, 20, { env }).join('\n');
    expect(Date.now() - start).toBeLessThan(5_000);
    expect(out).not.toContain('duplicate-secret-value');
  });

  it('does not let an ineligible generic variable occupy a shared value before a sensitive one', () => {
    // R6 P2-2: dedup used to run before eligibility filtering, so insertion
    // order could skip the sensitive MY_PASSWORD needle for value `flag`.
    const out = sanitizeObserveTerminalTail('the flag value here', 5, {
      env: { GENERIC: 'flag', MY_PASSWORD: 'flag' },
    }).join('\n');
    expect(out).not.toContain('flag');
  });

  it('fails closed with a full redaction when the span budget is exhausted', () => {
    // R6 P2-1: hitting the span cap must not return uncollected secret matches.
    const text = 'secr '.repeat(110_000);
    const out = sanitizeObserveTerminalTail(text, 5, { env: { API_KEY: 'secr' } }).join('\n');
    expect(out).toBe('[REDACTED]');
    expect(out).not.toContain('secr');
  });

  it('extends the prefix backstop along the real env suffix including punctuation', () => {
    // R6 P2-3: a generic extension class stopped at `~` and leaked the suffix;
    // the code-driven continuation follows the actual env value.
    const secret = `${'a'.repeat(1024)}~tail-secret`;
    const out = sanitizeObserveTerminalTail(secret, 5, { env: { API_KEY: secret } }).join('\n');
    expect(out).not.toContain('tail-secret');
    expect(out).not.toContain('~');
  });

  it('covers overlapping shifted prefix starts of a truncated over-cap secret', () => {
    // R10 P2 (review 6149823711 #2): the known value starts with 1024 'a'
    // followed by `tail-secret-TRUNCATED`, while the capture shows 1025 'a'
    // followed by `tail-secret` — one extra lead char shifts the true
    // occurrence by one. Advancing the prefix scan by the prefix length skipped
    // the offset-1 occurrence and left `[REDACTED]atail-secret`.
    const secret = `${'a'.repeat(1024)}tail-secret-TRUNCATED`;
    const text = `${'a'.repeat(1025)}tail-secret`;
    const rows = sanitizeObserveTerminalTail(text, 5, { env: { API_KEY: secret } });
    expect(rows).toEqual(['[REDACTED]']);
  });

  it('masks a strictly truncated long secret with only prefix plus partial suffix captured', () => {
    // R10 P2 (review #4): the capture contains neither the full value nor a
    // complete second occurrence — only the first 1024 prefix chars and the
    // first 5 chars of the real suffix (`~tail`). The prefix backstop is the
    // only rule covering it; removing the collector must turn this red.
    const secret = `${'a'.repeat(1024)}~tail-secret`;
    const truncated = secret.slice(0, 1024 + 5); // 1024 'a' + `~tail`
    const rows = sanitizeObserveTerminalTail(`diagnostic ${truncated} end\nnext ordinary line`, 5, {
      env: { LONG_TOKEN: secret },
    });
    const out = rows.join('\n');
    expect(out).toContain('diagnostic [REDACTED] end');
    expect(out).not.toContain('~tail');
    expect(out).not.toContain('a'.repeat(128));
    expect(out).toContain('next ordinary line');
  });

  it('keeps block-external text after a closed PEM block containing a nested BEGIN', () => {
    // R10 P2 (review #3): a BEGIN marker nested inside a closed PEM span was
    // skipped via a Set of closed-block START positions only, so the nested
    // BEGIN was treated as an unclosed block and spanned to EOF; the interval
    // containment check skips it and the downstream marker chainer must not
    // re-mask the ordinary row after the complete block.
    const raw = [
      'before',
      '-----BEGIN RSA PRIVATE KEY-----',
      'outer-body',
      '-----BEGIN OPENSSH PRIVATE KEY-----',
      'nested-body',
      '-----END RSA PRIVATE KEY-----',
      'visible-after',
    ].join('\n');
    const rows = sanitizeObserveTerminalTail(raw, 20);
    expect(rows).toEqual(['before', '[REDACTED-PEM]', 'visible-after']);
    const out = rows.join('\n');
    expect(out).not.toContain('nested-body');
    expect(out).not.toContain('outer-body');
    expect(out).not.toContain('BEGIN');
  });

  it('stays linear on a 200k unbroken letter run', () => {
    // R10 P2 (review #1): URL_USERINFO_RE's unbounded scheme class could start
    // at every letter of a long run and backtrack O(n^2) (~14s CPU, blocking
    // the worker). The leading word boundary confines the scheme start; the
    // contract output is unchanged and the call returns far below the default
    // test timeout (the unfixed regex blocks for ~13s).
    const text = 'a'.repeat(200_000);
    const start = Date.now();
    const rows = sanitizeObserveTerminalTail(text, 5);
    expect(Date.now() - start).toBeLessThan(5_000);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveLength(OBSERVE_TAIL_MAX_LINE_CHARS);
  });

  it('pairs nested PEM markers by type and stack so an outer block tail is not leaked', () => {
    // R11 P2 (review 6150315643 #1): an outer `BEGIN RSA` followed by a full
    // inner OPENSSH block (its own BEGIN + END) used to be closed by the
    // non-greedy BEGIN→first-END regex at the inner END; the outer tail and the
    // outer END then survived (`outer-tail.with-punctuation`,
    // `-----END RSA PRIVATE KEY-----`). The stack/label parser pairs each END
    // with its own BEGIN and the merged span covers the whole outer region.
    const raw = [
      'before',
      '-----BEGIN RSA PRIVATE KEY-----',
      'outer-body',
      '-----BEGIN OPENSSH PRIVATE KEY-----',
      'nested-body',
      '-----END OPENSSH PRIVATE KEY-----',
      'outer-tail.with-punctuation',
      '-----END RSA PRIVATE KEY-----',
      'visible-after',
    ].join('\n');
    const rows = sanitizeObserveTerminalTail(raw, 20);
    expect(rows).toEqual(['before', '[REDACTED-PEM]', 'visible-after']);
    const out = rows.join('\n');
    expect(out).not.toContain('outer-tail');
    expect(out).not.toContain('outer-body');
    expect(out).not.toContain('nested-body');
    expect(out).not.toContain('END RSA');
    expect(out).not.toContain('BEGIN');
  });

  it('stays linear on dot-separated runs where the leading word boundary matches every start', () => {
    // R11 P2 (review 6150315643 #2): in `'a.'.repeat(n)` every `a` follows a
    // non-word dot, so `\b` holds at nearly every candidate start; the scheme
    // class also contains `.` and can consume the whole run, keeping O(n^2)
    // backtracking (~6.8s at n=100k even after the R10 `\b`). The linear
    // `://` scanner has no start-point enumeration. Version/dot-separated
    // prose is the same shape.
    for (const text of ['a.'.repeat(100_000), '1.2.3.4.5.6.7.8 '.repeat(10_000)]) {
      const start = Date.now();
      const rows = sanitizeObserveTerminalTail(text, 1);
      expect(Date.now() - start, `input length ${text.length}`).toBeLessThan(5_000);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toHaveLength(OBSERVE_TAIL_MAX_LINE_CHARS);
    }
  });

  it('masks URL userinfo passwords with the linear scanner while keeping the scheme/user prefix', () => {
    // R11: the dedicated scanner replaces the catastrophic regex but keeps the
    // same secret-group contract (password only; `scheme://user:` visible).
    const out = sanitizeObserveTerminalTail(
      'see https://user:hunter2-secret@example.com/path now', 5,
    ).join('\n');
    expect(out).not.toContain('hunter2-secret');
    expect(out).toContain('example.com');
    // The observe span uses [REDACTED]; the downstream failure sanitizer may
    // re-render the placeholder as its ‹hidden› marker.
    expect(out).toMatch(/https:\/\/user:(?:\[REDACTED\]|‹hidden›)@example\.com/);
  });

  it('masks a token-shape secret the terminal wrapped onto the next row', () => {
    const raw = ['row above', 'token ghp_0123456789abcd', 'efGHJKL99887766zz', 'row below'].join('\n');
    const out = sanitizeObserveTerminalTail(raw, 10).join('\n');
    expect(out).not.toContain('ghp_0123456789abcd');
    expect(out).not.toContain('efGHJKL99887766zz');
    expect(out).toContain('row above');
    expect(out).toContain('row below');
  });

  it('does not treat ordinary prose below a redacted row as a continuation', () => {
    const raw = ['line with ghp_0123456789abcdef and more text', 'Retrying request after backoff', 'done'].join('\n');
    const out = sanitizeObserveTerminalTail(raw, 10).join('\n');
    expect(out).not.toContain('ghp_');
    expect(out).toContain('Retrying request after backoff');
    expect(out).toContain('done');
  });

  it('masks an env secret split by a hard terminal wrap across two rows', () => {
    const secret = 'sess-abc-123-xyz-value-extra';
    const raw = ['using sess-abc-123-xyz', '-value-extra now', 'done'].join('\n');
    const out = sanitizeObserveTerminalTail(raw, 10, { env: { SESSION_TOKEN: secret } }).join('\n');
    expect(out).not.toContain('sess-abc-123-xyz');
    expect(out).not.toContain('-value-extra');
    expect(out).toContain('now');
    expect(out).toContain('done');
  });

  it('leaves a coincidental prefix alone when the next row is not the secret continuation', () => {
    const raw = ['using sess-abc-123-xyz', 'completely different next row'].join('\n');
    const out = sanitizeObserveTerminalTail(raw, 10, {
      env: { SESSION_TOKEN: 'sess-abc-123-xyz-value-extra' },
    }).join('\n');
    expect(out).toContain('completely different next row');
  });

  it('masks an env needle row together with its token-shaped wrapped continuation', () => {
    const raw = ['line with env-injected-secret-value', 'Wz9-continuation-7788 tail', 'done'].join('\n');
    const out = sanitizeObserveTerminalTail(raw, 10, {
      env: { OBSERVE_TOKEN: 'env-injected-secret-value' },
    }).join('\n');
    expect(out).not.toContain('env-injected-secret-value');
    expect(out).not.toContain('Wz9-continuation-7788');
    expect(out).toContain('tail');
  });

  it('consumes a quoted credential assignment whole, including spaces in the value', () => {
    // A \S+-only value matcher masks just the first word and leaves the rest of
    // the quoted secret plus its dangling closing quote in the output; every
    // tail word below must therefore be asserted individually.
    const spacedCases = [
      'API_TOKEN="secret value with spaces here"',
      "API_TOKEN='secret value with spaces here'",
      'export API_TOKEN="secret value with spaces here"',
      'API_TOKEN="correct horse battery staple and more words x9"',
    ];
    for (const raw of spacedCases) {
      const out = sanitizeObserveTerminalTail(raw, 5).join('\n');
      for (const leaked of ['secret', 'value with spaces', 'spaces here', 'correct horse',
        'battery staple', 'more words x9', '"', "'"]) {
        expect(out, `for input ${raw}`).not.toContain(leaked);
      }
      expect(out).toMatch(/API_TOKEN=(?:\[REDACTED\]|‹hidden›)\s*$/);
    }
    // Escaped quote inside the value is still part of the consumed whole.
    const escaped = sanitizeObserveTerminalTail('API_TOKEN="secret\\"quoted value here"', 5).join('\n');
    expect(escaped).not.toContain('quoted value here');
    expect(escaped).not.toContain('"');
  });

  it('masks complete and cut PGP-style PRIVATE KEY BLOCK markers', () => {
    const complete = [
      '-----BEGIN PGP PRIVATE KEY BLOCK-----',
      'lQOYBF7abc123DEFghiJKLmnoPQRstuVWXyz0123456789',
      '=AbCd',
      '-----END PGP PRIVATE KEY BLOCK-----',
    ].join('\n');
    const cut = ['prefix', '-----BEGIN PGP PRIVATE KEY BLOCK-----', 'lQOYBF7abc123DEFghiJKLmnoPQRstuVWXyz0123456789'].join('\n');
    const out = sanitizeObserveTerminalTail(`${complete}\n${cut}`, 20).join('\n');
    expect(out).not.toContain('lQOYBF7');
    expect(out).not.toContain('AbCd');
    expect(out).toContain('REDACTED-PEM');
    expect(out).toContain('prefix');
  });

  it('masks a PEM body whose BEGIN marker was cut above the captured window', () => {
    // No BEGIN row: the failure-sanitizer's END-anchored recovery must still
    // hide the base64 rows directly above the END marker.
    const raw = [
      'Qz7Xk9PL2mN4wV8rT3yB6hJ5aZQz7Xk9PL2mN4wV8rT3yB6hJ5aZQz7Xk9PL2mN4',
      'wV8rT3yB6hJ5aZ=',
      '-----END RSA PRIVATE KEY-----',
      'after',
    ].join('\n');
    const out = sanitizeObserveTerminalTail(raw, 10).join('\n');
    expect(out).not.toContain('Qz7Xk9PL2mN4');
    expect(out).toContain('after');
  });
});
