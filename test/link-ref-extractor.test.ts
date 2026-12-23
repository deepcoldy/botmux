import { describe, expect, it } from 'vitest';
import { extractHttpUrlSpans, hasExcessiveLinkLabelWork } from '../src/services/link-ref-extractor.js';
import { measureWork } from './helpers/bounded-work.js';

// CPU-time ceilings for the ~1 MB ReDoS shapes. Wall-clock thresholds were
// repeatedly crossed by scheduler preemption inside 50-file Bun batches
// (observed 1663 ms wall for a ~0.3-0.5 s CPU scan), so the bound below is on
// on-CPU time, which preemption does not inflate. The deterministic
// budget-gate assertion above each timing check is what fails immediately when
// the budget guard itself is switched off; the CPU ceiling keeps the
// end-to-end linear/bounded regression protection (with neutralization bypassed
// the shapes cost ~1.4 s / ~3.8 s / ~0.38 s CPU respectively, so the bounds
// sit in the measured gap with several-fold margin over the guarded path).
const ESCAPED_PSEUDO_CLOSE_MAX_CPU_MS = 1_600;
const CONSECUTIVE_BRACKET_MAX_CPU_MS = 2_500;
const SPACED_UNCLOSED_MAX_CPU_MS = 350;

describe('extractHttpUrlSpans', () => {
  it.each([
    ['参见（https://A.test/p(a)#Frag），然后继续。', ['https://A.test/p(a)#Frag']],
    ['[授权](https://auth.test/login#步骤)', ['https://auth.test/login#步骤']],
    ['<http://example.test/a%2Fb>', ['http://example.test/a%2Fb']],
    ['English https://example.test/a next https://example.test/b.', ['https://example.test/a', 'https://example.test/b']],
    ['嵌套 https://example.test/a(b(c))', ['https://example.test/a(b(c))']],
    ['case HTTPS://Example.TEST/Path#Frag', ['HTTPS://Example.TEST/Path#Frag']],
    ['**[问题](https://example.test/p?x=1&x=&encoded=%2F#Frag)**', ['https://example.test/p?x=1&x=&encoded=%2F#Frag']],
    ['_[问题](https://example.test/p)_', ['https://example.test/p']],
    ['[一](https://example.test/a)[二](https://example.test/b)', ['https://example.test/a', 'https://example.test/b']],
    ['**[嵌套](https://example.test/p(a(b))?wild=**#Frag)**', ['https://example.test/p(a(b))?wild=**#Frag']],
    ['[空白](  https://example.test/p)**后续正文', ['https://example.test/p']],
    [String.raw`**[转义](https://example.test/p\))**`, [String.raw`https://example.test/p\)`]],
    ['**[标点](https://example.test/p.)**', ['https://example.test/p.']],
    ['裸链接 https://example.test/p?wild=**', ['https://example.test/p?wild=**']],
    ['](https://example.test/p?x=1)&y=2', ['https://example.test/p?x=1)&y=2']],
    [String.raw`\[问题](https://example.test/p?x=1)&y=2`, ['https://example.test/p?x=1)&y=2']],
    ['`[问题](https://example.test/p?x=1)&y=2`', ['https://example.test/p?x=1)&y=2']],
    ['```text\n[问题](https://example.test/p?x=1)&y=2\n```', ['https://example.test/p?x=1)&y=2']],
    ['    [问题](https://example.test/p?x=1)&y=2', ['https://example.test/p?x=1)&y=2']],
    ['**[标点](https://example.test/p. "标题")**', ['https://example.test/p.']],
    ['**[尖括号](<https://example.test/p)>)**', ['https://example.test/p)']],
    ['**![图片](https://example.test/image)**', ['https://example.test/image']],
    ['[https://other.test/p](https://example.test/p)https://next.test/p', ['https://other.test/p', 'https://example.test/p', 'https://next.test/p']],
    ['> **[问题](https://example.test/p)**\r\n\r\n- [二](https://example.test/q)', ['https://example.test/p', 'https://example.test/q']],
    ['https://example.test/p?x=[title](https://other.test/a(b))&literal=**', ['https://example.test/p?x=[title](https://other.test/a(b))&literal=**']],
    ['| **[问题](https://example.test/p)** |\n| --- |', ['https://example.test/p']],
    ['| a\\|b **[问题](https://example.test/p)** | **[问题](https://example.test/p)** |\n| --- | --- |', ['https://example.test/p', 'https://example.test/p']],
  ])('returns exact source spans for %s', (source, expected) => {
    const spans = extractHttpUrlSpans(source);
    expect(spans.map((span) => span.originalUrl)).toEqual(expected);
    for (const span of spans) {
      expect(source.slice(span.start, span.end)).toBe(span.originalUrl);
    }
  });

  it.each([
    'ftp://example.test/file',
    '/preview_platform/problem?x=1',
    'https:///missing-host',
    'https://user:password@example.test/p',
    'https://[invalid-host',
  ])('rejects non-HTTP, relative, malformed, or credential-bearing input: %s', (source) => {
    expect(extractHttpUrlSpans(source)).toEqual([]);
  });

  it('does not normalize duplicate parameters, empty values, encoding, or fragments', () => {
    const source = 'https://example.test/p' + '?b=2&a=1&a=&encoded=%2F&unicode=%E4%B8%AD#A%20B';
    expect(extractHttpUrlSpans(source)).toEqual([{ start: 0, end: source.length, originalUrl: source }]);
  });

  describe('pathological unmatched-bracket guard (#3249)', () => {
    it('uses the unmatched-open boundary', () => {
      expect(hasExcessiveLinkLabelWork('['.repeat(4_000))).toBe(false);
      expect(hasExcessiveLinkLabelWork('['.repeat(4_001))).toBe(true);
    });

    it('distinguishes high-work balanced plain brackets from real links', () => {
      // Balanced but non-link brackets can still make every opener scan far.
      expect(hasExcessiveLinkLabelWork('['.repeat(4_001) + ']'.repeat(4_001))).toBe(true);
      const longLabels = Array.from({ length: 4_000 }, () => '[x]').join('x'.repeat(240));
      expect(hasExcessiveLinkLabelWork(longLabels)).toBe(false);
      // Adjacent well-formed links stay balanced even past the raw-open cap.
      const adjacent = Array.from({ length: 4_001 }, (_, i) => `[l${i}](https://example.test/p${i})`).join('');
      expect(hasExcessiveLinkLabelWork(adjacent)).toBe(false);
    });

    it('trips when escaped or code-region ] cancel the close count', () => {
      // A net '[' - ']' counter is fooled by '\]' (markdown-it consumes it as an
      // escaped char, not a close) and by ']' inside code spans/fences.
      const escaped = '['.repeat(349_000) + '\\]'.repeat(349_000) + '](https://example.test/path)';
      expect(escaped.length).toBeLessThan(1024 * 1024);
      expect(hasExcessiveLinkLabelWork(escaped)).toBe(true);
      const codeSpan = '['.repeat(349_000) + '`' + ']'.repeat(349_000) + '`' + '](https://example.test/path)';
      expect(hasExcessiveLinkLabelWork(codeSpan)).toBe(true);
      const codeFence = '['.repeat(349_000) + '```\n' + ']'.repeat(349_000) + '\n```\n](https://example.test/path)';
      expect(hasExcessiveLinkLabelWork(codeFence)).toBe(true);
    });

    it('detects unclosed brackets spread below the old density ratio', () => {
      // One '[' every 16 chars stays under the old 1/16 ratio but still leaves
      // tens of thousands of parseLinkLabel attempts.
      const source = ('[' + 'x'.repeat(15)).repeat(62_500) + '](https://example.test/path)';
      expect(source.length).toBeGreaterThan(1_000_000);
      expect(hasExcessiveLinkLabelWork(source)).toBe(true);
    });

    it('keeps precise parsing for large realistic Markdown link lists', () => {
      const prefix = Array.from({ length: 700 }, (_, index) => `[item ${index}](https://example.test/p${index})`).join(' ');
      expect(prefix.length).toBeGreaterThan(16_000);
      expect(hasExcessiveLinkLabelWork(prefix)).toBe(false);
      const source = `${prefix} and **[docs](https://example.test/zzz)**`;
      expect(extractHttpUrlSpans(source).at(-1)?.originalUrl).toBe('https://example.test/zzz');
    });

    it('extracts every URL from a very large balanced link list via precise parsing', () => {
      const source = Array.from({ length: 6_000 }, (_, index) => `[l${index}](https://example.test/p${index})`).join(' ');
      expect(hasExcessiveLinkLabelWork(source)).toBe(false);
      const urls = extractHttpUrlSpans(source).map((span) => span.originalUrl);
      expect(urls).toHaveLength(6_000);
      expect(urls[0]).toBe('https://example.test/p0');
      expect(urls[5999]).toBe('https://example.test/p5999');
    });

    it('keeps adjacent links as separate spans past the raw-open cap (integrity boundary)', () => {
      // Regression: a raw '[' count guard fired at 4001 adjacent links and the
      // empty-boundary fallback merged them into one span, bypassing final-link
      // integrity. Balanced adjacent links must stay on the precise path.
      for (const n of [4_000, 4_001, 4_002]) {
        const source = Array.from({ length: n }, (_, i) => `[l${i}](https://example.test/p${i})`).join('');
        const spans = extractHttpUrlSpans(source);
        expect(spans).toHaveLength(n);
        expect(spans[n - 1]!.originalUrl).toBe(`https://example.test/p${n - 1}`);
      }
    });

    it('separates adjacent links even when the pathological block is neutralized', () => {
      // Mixed pathological input: many unclosed brackets trigger neutralization,
      // but adjacent inline links after them must stay exact and separate.
      const links = Array.from({ length: 5 }, (_, i) => `[l${i}](https://example.test/q${i})`).join('');
      const source = '['.repeat(4_001) + 'x ' + links;
      expect(hasExcessiveLinkLabelWork(source)).toBe(true);
      const urls = extractHttpUrlSpans(source).map((span) => span.originalUrl);
      expect(urls).toEqual(['https://example.test/q0', 'https://example.test/q1', 'https://example.test/q2', 'https://example.test/q3', 'https://example.test/q4']);
    });

    it('does not cancel unmatched opens across a blank-line block boundary', () => {
      // Markdown parses blocks independently; a later block of ']' must not
      // close the earlier block's run of '['.
      const source = '['.repeat(4_001) + '\n\n' + ']'.repeat(4_001) + '](https://example.test/path)';
      expect(hasExcessiveLinkLabelWork(source)).toBe(true);
      expect(extractHttpUrlSpans(source).map((span) => span.originalUrl)).toEqual(['https://example.test/path']);
    });

    it('treats brackets in indented code and container fences as literal', () => {
      const intro = '](https://example.test/path)';
      const indented = '['.repeat(4_001) + '\n\n    ' + ']'.repeat(4_001) + intro;
      expect(hasExcessiveLinkLabelWork(indented)).toBe(true);
      const blockquoteFence = '['.repeat(4_001) + '\n\n> ~~~\n' + ']'.repeat(4_001) + '\n> ~~~\n' + intro;
      expect(hasExcessiveLinkLabelWork(blockquoteFence)).toBe(true);
      // A normal fenced code block is likewise masked.
      const fence = '['.repeat(4_001) + '\n\n```\n' + ']'.repeat(4_001) + '\n```\n' + intro;
      expect(hasExcessiveLinkLabelWork(fence)).toBe(true);
    });

    it.each([
      ['heading without a blank line', '['.repeat(4_001) + '\n# ' + ']'.repeat(4_001) + '\n'],
      ['list without a blank line', '['.repeat(4_001) + '\n- ' + ']'.repeat(4_001) + '\n'],
      ['blockquote without a blank line', '['.repeat(4_001) + '\n> ' + ']'.repeat(4_001) + '\n'],
      ['unmatched inline backtick', '`' + '['.repeat(4_001)],
      ['indented paragraph continuation', 'paragraph\n    ' + '['.repeat(4_001)],
      ['backtick in a backtick-fence info string', '``` `\n' + '['.repeat(4_001)],
      ['CR-only block boundaries', '['.repeat(4_001) + '\r\r' + ']'.repeat(4_001) + '\r\r'],
      ['brackets in an inline HTML attribute', '['.repeat(4_001) + '<span data-x="' + ']'.repeat(4_001) + '">'],
      ['a fence whose blockquote has ended', '> ```\n\n' + '['.repeat(4_001)],
      ['a container-prefixed line inside a root fence', '```\n> ```\n```\n' + '['.repeat(4_001)],
    ])('uses real parser boundaries for %s', (_name, prefix) => {
      const source = prefix + '[good](https://example.test/path)';
      expect(hasExcessiveLinkLabelWork(source)).toBe(true);
      const spans = extractHttpUrlSpans(source);
      expect(spans.map((span) => span.originalUrl)).toEqual(['https://example.test/path']);
      for (const span of spans) expect(source.slice(span.start, span.end)).toBe(span.originalUrl);
    });

    it('bounds cumulative scan work across individually sub-threshold blocks', () => {
      const source = Array.from({ length: 130 }, () => '['.repeat(4_000)).join('\n\n')
        + '\n\n[good](https://example.test/path)';
      expect(hasExcessiveLinkLabelWork(source)).toBe(true);
      const spans = extractHttpUrlSpans(source);
      expect(spans.map((span) => span.originalUrl)).toEqual(['https://example.test/path']);
      for (const span of spans) expect(source.slice(span.start, span.end)).toBe(span.originalUrl);
    });

    it('does not truncate a literal ")[" URL at the threshold', () => {
      // The removed ")[ " boundary hack used to cut at every raw ")[" even when
      // no real adjacent link follows. The literal URL must survive identically
      // below and above the threshold.
      const literal = 'https://example.test/p?x=1)[literal]';
      for (const n of [4_000, 4_001]) {
        const source = '['.repeat(n) + ' see ' + literal + ' [d](https://example.test/end)';
        const urls = extractHttpUrlSpans(source).map((span) => span.originalUrl);
        expect(urls[0]).toBe(literal);
        expect(urls).toContain('https://example.test/end');
      }
    });

    it('bounds the escaped-pseudo-close bypass at 1MB', () => {
      const source = '['.repeat(349_000) + String.raw`\]`.repeat(349_000) + '](https://example.test/path)';
      // Deterministic gate: this input must cross the shared work budget.
      // Asserting it independently of timing keeps the guard-off mutation red
      // even on a fast, uncontended host.
      expect(hasExcessiveLinkLabelWork(source)).toBe(true);
      const measured = measureWork(() => extractHttpUrlSpans(source));
      expect(measured.cpuMs).toBeLessThan(ESCAPED_PSEUDO_CLOSE_MAX_CPU_MS);
      expect(measured.value.map((span) => span.originalUrl)).toEqual(['https://example.test/path']);
    });

    it('falls back to generic scanning for a 1MB consecutive bracket run', () => {
      // 1MB is the upstream per-input cap; without the guard this shape takes
      // seconds of synchronous markdown-it parsing (measured >4s wall / >2.7s CPU).
      const source = '['.repeat(1024 * 1024) + '](https://example.test/path?x=1)';
      expect(hasExcessiveLinkLabelWork(source)).toBe(true);
      const measured = measureWork(() => extractHttpUrlSpans(source));
      expect(measured.cpuMs).toBeLessThan(CONSECUTIVE_BRACKET_MAX_CPU_MS);
      expect(measured.value.map((span) => span.originalUrl)).toEqual(['https://example.test/path?x=1']);
    });

    it('bounds the spaced unclosed-bracket bypass at 1MB', () => {
      const source = ('[' + 'x'.repeat(15)).repeat(62_500) + '](https://example.test/path)';
      expect(hasExcessiveLinkLabelWork(source)).toBe(true);
      const measured = measureWork(() => extractHttpUrlSpans(source));
      // Without the unmatched-count guard this takes ~1.2-1.6s wall / ~0.5s CPU.
      expect(measured.cpuMs).toBeLessThan(SPACED_UNCLOSED_MAX_CPU_MS);
      expect(measured.value.map((span) => span.originalUrl)).toEqual(['https://example.test/path']);
    });

    it('keeps bold-link boundaries exact even when the guard engages', () => {
      const source = '['.repeat(20_000) + ' and **[docs](https://example.test/zzz)**';
      const spans = extractHttpUrlSpans(source);
      expect(spans.map((span) => span.originalUrl)).toEqual(['https://example.test/zzz']);
    });

    it('trims a long unmatched paren run in linear time', () => {
      // The O(n) balance trim must stay fast over a long run of unmatched ')'.
      const source = 'see https://example.test/' + ')'.repeat(40_000);
      const started = Date.now();
      const spans = extractHttpUrlSpans(source);
      expect(Date.now() - started).toBeLessThan(1000);
      expect(spans.map((span) => span.originalUrl)).toEqual(['https://example.test/']);
    });

    it('keeps a legitimate trailing underscore on a bare URL (no emphasis guess)', () => {
      // Regression (round-7 P2-3): a heuristic '_' strip removed the final '_'
      // from 'https://example.test/a(b)_' even though no emphasis opener exists.
      expect(extractHttpUrlSpans('see https://example.test/a(b)_ tail').map((s) => s.originalUrl))
        .toEqual(['https://example.test/a(b)_']);
      expect(extractHttpUrlSpans('https://example.test/a(b)_').map((s) => s.originalUrl))
        .toEqual(['https://example.test/a(b)_']);
    });

    it('does not heuristically strip an ambiguous trailing emphasis run', () => {
      // '*'/'_' suffixes are ambiguous URL bytes vs Markdown emphasis; the
      // precise parser owns real emphasis boundaries. A bare URL ending in '_'
      // is preserved (covered above); a trailing '**' is likewise left intact
      // rather than guessed away.
      expect(extractHttpUrlSpans('https://example.test/p?x=**').map((s) => s.originalUrl))
        .toEqual(['https://example.test/p?x=**']);
    });

    it('still extracts bare URLs around a bracket run in generic mode', () => {
      const source = 'see https://example.test/plain then ' + '['.repeat(20_000);
      expect(extractHttpUrlSpans(source).map((span) => span.originalUrl)).toEqual(['https://example.test/plain']);
    });
  });
});
