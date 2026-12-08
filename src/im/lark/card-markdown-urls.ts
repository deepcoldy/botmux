import MarkdownIt from 'markdown-it';
import type Token from 'markdown-it/lib/token.mjs';

/**
 * Protect HTTP(S) URLs in Feishu Card 2.0 Markdown so Feishu's parser does not
 * truncate URLs or render parts of them as emphasis (e.g. `_env=,dc=}{_svc=`
 * turning into italics):
 *
 *   1. Explicit Markdown links `[title](url)` whose HTTP(S) destination
 *      contains Markdown-special or link-breaking characters (`_`, `*`, `~`,
 *      `[`, `]`, `(`, `)`, `{`, `}`, `\`, `|`, `^`, `<`, `>`, `"`, `` ` ``,
 *      whitespace): percent-encode only the non-authority part of `url` and
 *      leave `title` verbatim (never inserting backslashes).
 *   2. Bare HTTP(S) URLs containing Markdown-special or autolink-breaking
 *      characters: rewrite into `[shortLabel](encodedUrl)` where `shortLabel`
 *      is a readable, syntax-safe title derived from host + last path segment
 *      (e.g. `example.com/…/metrics`) with zero backslashes, and `encodedUrl`
 *      percent-encodes the non-authority part so opening the link reaches the
 *      exact original URL.
 *   3. Fenced/indented code blocks, inline code spans (including multi-line),
 *      Markdown images, reference links/definitions, angle-bracket autolinks,
 *      HTML/Lark tags, and plain URLs without special characters stay
 *      byte-for-byte untouched.
 */

const md = new MarkdownIt({ html: false, linkify: false });

/** Characters in a bare URL that can trigger Markdown parsing or prematurely
 *  terminate Feishu's autolinker. */
const BARE_URL_SPECIAL_RE = /[_*~[\](){}|\\^]/;

/** Characters percent-encoded in the path/query/fragment of a Markdown link
 *  destination (never applied to `scheme://authority`, so IPv6 hosts stay
 *  intact and existing `%XX` sequences are never double-encoded). */
const DEST_ENCODE_RE = /[_*~()[\]{}\\|^\s<>"`]/g;

/** Markdown-link-breaking characters encoded inside the authority component.
 *  The square brackets that delimit an IPv6 literal host (`http://[::1]:8080`)
 *  are deliberately excluded: they must stay raw. Encoding the rest matters
 *  because a bare-URL candidate can absorb an unmatched `(`/`{` sitting in the
 *  authority region (e.g. a clipped token `https://host(`); leaving it raw
 *  makes the generated `[label](href)` swallow the link's own closing paren on
 *  the next parse and breaks idempotency. */
const AUTHORITY_ENCODE_RE = /[\s_*~(){}|\\^<>"`]/g;

function percentEncodeChar(ch: string): string {
  return `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`;
}

/** For every offset `i`, the nearest hard-terminator offset strictly before
 *  `i` (or -1). Built in one linear pass so the bare-URL prefix check does not
 *  walk backwards per `[` (which was quadratic on long bracket runs). */
function buildPrevHardTerminator(text: string): number[] {
  const prev = new Array<number>(text.length);
  let last = -1;
  for (let i = 0; i < text.length; i += 1) {
    prev[i] = last;
    if (HARD_TERMINATOR_RE.test(text[i]!)) last = i;
  }
  return prev;
}

/** All case-insensitive `http://`/`https://` scheme start offsets in one
 *  linear scan (used by the bare-URL prefix check). */
function collectSchemeStarts(text: string): number[] {
  const starts: number[] = [];
  URL_SCHEME_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_SCHEME_RE.exec(text)) !== null) starts.push(match.index);
  return starts;
}

/** Characters disallowed inside an auto-generated short link label so the
 *  label never needs backslash escapes and never triggers emphasis or breaks
 *  Markdown link syntax. */
const LABEL_UNSAFE_RE = /[\s\u0000-\u001f\u007f\\`*_~[\](){}<>|]/;
const MAX_SEGMENT_LABEL_LEN = 32;

const HARD_TERMINATOR_RE = /[\s\u0000-\u001f\u007f<>"'`，。、；：！？（）【】《》〈〉「」『』“”‘’]/u;
const URL_SCHEME_RE = /https?:\/\//giu;
const TRAILING_PUNCT_RE = /[.,;!。，、；：！？）】》〉」』”’]/u;
const CLOSING_TO_OPENING = new Map([
  [')', '('],
  [']', '['],
  ['}', '{'],
]);
const TAG_OR_AUTOLINK_RE = /<https?:\/\/[^<>\s]+>|<\/?[a-zA-Z][a-zA-Z0-9_-]*(?:\s+[^<>]*)?>/gi;
const LINK_REF_DEF_RE = /^ {0,3}\[((?:\\.|[^\]\n])+)\]:[ \t]*(?:\S[^\n]*|\r?\n[ \t]*\S[^\n]*)/gm;

interface Range {
  start: number;
  end: number;
}

interface TextEdit {
  start: number;
  end: number;
  replacement: string;
}

interface MarkdownEnv {
  references?: Record<string, { href: string; title: string }>;
}

function mergeRanges(ranges: Range[]): Range[] {
  if (ranges.length <= 1) return ranges;
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Range[] = [sorted[0]!];
  for (let i = 1; i < sorted.length; i += 1) {
    const next = sorted[i]!;
    const prev = merged.at(-1)!;
    if (next.start <= prev.end) {
      if (next.end > prev.end) prev.end = next.end;
    } else {
      merged.push({ ...next });
    }
  }
  return merged;
}

function findContainingRange(ranges: readonly Range[], index: number): Range | undefined {
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const range = ranges[mid]!;
    if (index < range.start) high = mid - 1;
    else if (index >= range.end) low = mid + 1;
    else return range;
  }
  return undefined;
}

function isEscaped(text: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) slashes += 1;
  return slashes % 2 === 1;
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

function lineRangeToOffsets(text: string, starts: readonly number[], map: [number, number]): Range {
  const start = starts[map[0]] ?? text.length;
  const end = map[1] < starts.length ? starts[map[1]]! : text.length;
  return { start, end };
}

function blankLineEndAt(text: string, newlineIdx: number): number {
  let j = newlineIdx + 1;
  while (j < text.length && (text[j] === ' ' || text[j] === '\t' || text[j] === '\r')) j += 1;
  if (j < text.length && text[j] === '\n') return j;
  return -1;
}

/** CommonMark §6.1 backtick code-span scanner (linear O(n), supports multi-line
 *  spans within a paragraph and backslash-escaped opening backticks). */
function collectInlineCodeRanges(text: string, codeBlocks: readonly Range[]): Range[] {
  const ranges: Range[] = [];
  const failedLengths = new Set<number>();
  const len = text.length;
  let i = 0;

  while (i < len) {
    const block = findContainingRange(codeBlocks, i);
    if (block) {
      failedLengths.clear();
      i = block.end;
      continue;
    }
    const ch = text[i]!;
    if (ch === '\n') {
      if (blankLineEndAt(text, i) >= 0) failedLengths.clear();
      i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < len && (text[i + 1] === '\\' || text[i + 1] === '`')) {
      i += 2;
      continue;
    }
    if (ch !== '`') {
      i += 1;
      continue;
    }

    let runEnd = i + 1;
    while (runEnd < len && text[runEnd] === '`') runEnd += 1;
    const tickLen = runEnd - i;

    if (failedLengths.has(tickLen)) {
      i = runEnd;
      continue;
    }

    let closeEnd = -1;
    let j = runEnd;
    while (j < len) {
      if (findContainingRange(codeBlocks, j)) break;
      if (text[j] === '\n' && blankLineEndAt(text, j) >= 0) break;
      if (text[j] === '`') {
        let end = j + 1;
        while (end < len && text[end] === '`') end += 1;
        if (end - j === tickLen) {
          closeEnd = end;
          break;
        }
        j = end;
        continue;
      }
      j += 1;
    }

    if (closeEnd >= 0) {
      ranges.push({ start: i, end: closeEnd });
      i = closeEnd;
    } else {
      failedLengths.add(tickLen);
      i = runEnd;
    }
  }
  return ranges;
}

function collectLinkRefDefRanges(
  text: string,
  codeBlocks: readonly Range[],
  references: Record<string, { href: string; title: string }> | undefined,
): Range[] {
  if (!references) return [];
  const ranges: Range[] = [];
  LINK_REF_DEF_RE.lastIndex = 0;
  for (const match of text.matchAll(LINK_REF_DEF_RE)) {
    const start = match.index;
    if (findContainingRange(codeBlocks, start)) continue;
    const normalized = md.utils.normalizeReference(match[1]!);
    if (!Object.hasOwn(references, normalized)) continue;
    ranges.push({ start, end: start + match[0].length });
  }
  return ranges;
}

function collectTagAndAutolinkRanges(text: string, codeRanges: readonly Range[]): Range[] {
  const ranges: Range[] = [];
  TAG_OR_AUTOLINK_RE.lastIndex = 0;
  for (const match of text.matchAll(TAG_OR_AUTOLINK_RE)) {
    const start = match.index;
    if (findContainingRange(codeRanges, start)) continue;
    ranges.push({ start, end: start + match[0].length });
  }
  return ranges;
}

/** True when `[` at `index` sits inside an active bare HTTP(S) URL token
 *  (e.g. `https://example.com/plot#a[y](z)`), so `[y](z)` must not be treated
 *  as a separate Markdown link.
 *
 *  Fast path: the token starts right after the nearest hard terminator and a
 *  scheme start in that interval proves the URL. The precomputed arrays make
 *  this O(log n) per `[` instead of walking back across a long terminator-free
 *  run (the old walk was O(n^2) on inputs like 200k consecutive `[`).
 *  When an exclusion span (code/tag/earlier link) lies inside the interval,
 *  fall back to the original character walk to preserve its heuristic. */
function insideBareUrlPrefix(
  text: string,
  index: number,
  excludedLists: readonly (readonly Range[])[],
  prevHardTerminator: readonly number[],
  schemeStarts: readonly number[],
): boolean {
  const termPos = prevHardTerminator[index] ?? -1;

  // Each exclusion list is sorted and non-overlapping. The only range in a
  // list that can intersect (termPos, index) is its last range starting
  // before `index`.
  const segmentHasRange = (list: readonly Range[]): boolean => {
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (list[mid]!.start < index) lo = mid + 1;
      else hi = mid;
    }
    const candidateRange = list[lo - 1];
    return !!candidateRange && candidateRange.end > termPos;
  };

  if (excludedLists.some(segmentHasRange)) {
    // Preserve the original character walk when an exclusion span (code/tag/
    // earlier link) sits inside the current token.
    let cursor = index - 1;
    while (cursor >= 0) {
      if (HARD_TERMINATOR_RE.test(text[cursor]!)) break;
      if (excludedLists.some(list => findContainingRange(list, cursor) !== undefined)) break;
      cursor -= 1;
    }
    const prefix = text.slice(cursor + 1, index);
    return /https?:\/\//i.test(prefix);
  }

  let sLo = 0;
  let sHi = schemeStarts.length;
  while (sLo < sHi) {
    const mid = (sLo + sHi) >>> 1;
    if (schemeStarts[mid]! < index) sLo = mid + 1;
    else sHi = mid;
  }
  const schemeStart = schemeStarts[sLo - 1];
  return schemeStart !== undefined && schemeStart > termPos;
}

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

function splitUrlAuthority(url: string): { authority: string; rest: string } {
  const authorityMatch = /^https?:\/\/[^/?#]*/iu.exec(url);
  const authority = authorityMatch ? authorityMatch[0] : '';
  return { authority, rest: url.slice(authority.length) };
}

function encodeLinkDestination(url: string): string {
  const { authority, rest } = splitUrlAuthority(url);
  const encodedAuthority = authority.replace(AUTHORITY_ENCODE_RE, percentEncodeChar);
  const encodedRest = rest.replace(DEST_ENCODE_RE, percentEncodeChar);
  return encodedAuthority + encodedRest;
}

function destinationNeedsEncoding(url: string): boolean {
  const { authority, rest } = splitUrlAuthority(url);
  DEST_ENCODE_RE.lastIndex = 0;
  if (DEST_ENCODE_RE.test(rest)) return true;
  AUTHORITY_ENCODE_RE.lastIndex = 0;
  return AUTHORITY_ENCODE_RE.test(authority);
}

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Derive a compact, readable, Markdown-safe link label from an HTTP(S) URL
 * (e.g. `https://example.com/web/plot/metrics#...` -> `example.com/…/metrics`).
 * Never emits backslashes or Markdown emphasis/link syntax characters.
 */
export function formatShortUrlLabel(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'link';
  }
  const displayHost = parsed.host.replace(/[[\]]/g, '');
  if (!displayHost || LABEL_UNSAFE_RE.test(displayHost)) {
    return 'link';
  }
  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length === 0) {
    return displayHost;
  }
  const lastDecoded = safeDecodeSegment(segments.at(-1)!);
  const lastClean = lastDecoded.length > 0
    && lastDecoded.length <= MAX_SEGMENT_LABEL_LEN
    && !LABEL_UNSAFE_RE.test(lastDecoded);
  if (!lastClean) {
    return `${displayHost}/…`;
  }
  return segments.length === 1
    ? `${displayHost}/${lastDecoded}`
    : `${displayHost}/…/${lastDecoded}`;
}

function collectMarkdownLinks(
  text: string,
  baseExcluded: readonly Range[],
  env: MarkdownEnv,
  prevHardTerminator: readonly number[],
  schemeStarts: readonly number[],
): { ranges: Range[]; edits: TextEdit[] } {
  if (!text.includes('[')) return { ranges: [], edits: [] };
  const state = new md.inline.State(text, md, env, []);
  const references = env.references;
  // Link ranges are appended in scan order (non-overlapping); keeping them in
  // a separate sorted list avoids rebuilding/merging the whole exclusion set
  // per discovered link (which was O(n^2 log n) on documents with thousands
  // of links).
  const ranges: Range[] = [];
  const edits: TextEdit[] = [];
  const excludedLists: readonly (readonly Range[])[] = [baseExcluded, ranges];

  for (let i = 0; i < text.length; i += 1) {
    const blocked = findContainingRange(baseExcluded, i)
      ?? findContainingRange(ranges, i);
    if (blocked) {
      i = blocked.end - 1;
      continue;
    }
    if (text[i] !== '[' || isEscaped(text, i)) continue;
    if (insideBareUrlPrefix(text, i, excludedLists, prevHardTerminator, schemeStarts)) continue;

    const labelEnd = md.helpers.parseLinkLabel(state, i, true);
    if (labelEnd < 0) continue;

    const isImage = i > 0 && text[i - 1] === '!' && !isEscaped(text, i - 1)
      && findContainingRange(baseExcluded, i - 1) === undefined
      && findContainingRange(ranges, i - 1) === undefined;
    const linkStart = isImage ? i - 1 : i;
    let end = -1;
    let inlineDest: { start: number; end: number; url: string } | undefined;

    if (text[labelEnd + 1] === '(') {
      let pos = labelEnd + 2;
      while (pos < text.length && /\s/.test(text[pos]!)) pos += 1;
      if (text[pos] === ')') {
        end = pos + 1;
      } else {
        const destStart = pos;
        const dest = md.helpers.parseLinkDestination(text, pos, text.length);
        if (dest.ok) {
          const destEnd = dest.pos;
          pos = destEnd;
          while (pos < text.length && /\s/.test(text[pos]!)) pos += 1;
          if (pos < text.length && text[pos] !== ')') {
            const title = md.helpers.parseLinkTitle(text, pos, text.length);
            if (title.ok) {
              pos = title.pos;
              while (pos < text.length && /\s/.test(text[pos]!)) pos += 1;
            }
          }
          if (text[pos] === ')') {
            end = pos + 1;
            if (!isImage) {
              inlineDest = { start: destStart, end: destEnd, url: dest.str };
            }
          }
        }
      }
    } else if (references && text[labelEnd + 1] === '[') {
      const refEnd = md.helpers.parseLinkLabel(state, labelEnd + 1, false);
      if (refEnd >= 0) {
        const refLabel = text.slice(labelEnd + 2, refEnd) || text.slice(i + 1, labelEnd);
        if (Object.hasOwn(references, md.utils.normalizeReference(refLabel))) {
          end = refEnd + 1;
        }
      }
    } else if (references) {
      const label = text.slice(i + 1, labelEnd);
      if (Object.hasOwn(references, md.utils.normalizeReference(label))) {
        end = labelEnd + 1;
      }
    }

    if (end > linkStart) {
      ranges.push({ start: linkStart, end });
      if (inlineDest && isValidHttpUrl(inlineDest.url) && destinationNeedsEncoding(inlineDest.url)) {
        const encoded = encodeLinkDestination(inlineDest.url);
        const rawSlice = text.slice(inlineDest.start, inlineDest.end);
        if (encoded !== rawSlice) {
          edits.push({ start: inlineDest.start, end: inlineDest.end, replacement: encoded });
        }
      }
      i = end - 1;
    }
  }
  return { ranges, edits };
}

function occurrences(value: string, needle: string): number {
  let count = 0;
  for (const ch of value) {
    if (ch === needle) count += 1;
  }
  return count;
}

function trimExternalSuffix(candidate: string): string {
  let url = candidate;
  while (url.length > 0) {
    const last = url.at(-1)!;
    const opening = CLOSING_TO_OPENING.get(last);
    if (opening && occurrences(url, last) > occurrences(url, opening)) {
      url = url.slice(0, -1);
      continue;
    }
    if (TRAILING_PUNCT_RE.test(last)) {
      url = url.slice(0, -1);
      continue;
    }
    break;
  }
  return url;
}

function trimTrailingWrapperAndPunctuation(text: string, start: number, rawUrl: string): string {
  let url = trimExternalSuffix(rawUrl);
  const wrappers = ['**', '~~', '__', '*', '_'] as const;
  let changed = true;
  while (changed && url.length > 0) {
    changed = false;
    for (const delim of wrappers) {
      if (
        start >= delim.length
        && text.slice(start - delim.length, start) === delim
        && url.endsWith(delim)
        && url.length > delim.length
      ) {
        // Avoid matching single `*`/`_` against the inner half of `**`/`__`.
        if (delim.length === 1 && start >= 2 && text[start - 2] === delim) continue;
        url = url.slice(0, -delim.length);
        changed = true;
        break;
      }
    }
    if (!changed) break;
    url = trimExternalSuffix(url);
  }
  return url;
}

/**
 * Protect HTTP(S) URLs in Feishu Card 2.0 Markdown:
 * - Percent-encodes Markdown-special characters in explicit `[title](url)`
 *   destinations while preserving `title` untouched.
 * - Rewrites bare URLs containing Markdown-special characters into
 *   `[shortLabel](encodedUrl)` with a clean, backslash-free display title.
 * - Leaves code blocks, inline code, images, tags, reference links/defs, and
 *   plain URLs byte-for-byte untouched.
 */
export function protectCardMarkdownUrls(input: string): string {
  if (!input || !/https?:\/\//i.test(input)) return input;

  const env: MarkdownEnv = {};
  const tokens: Token[] = md.parse(input, env);
  const starts = lineStarts(input);

  const codeBlocks: Range[] = [];
  const tableRanges: Range[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if ((token.type === 'fence' || token.type === 'code_block') && token.map) {
      codeBlocks.push(lineRangeToOffsets(input, starts, token.map as [number, number]));
    } else if (token.type === 'table_open' && token.map) {
      tableRanges.push(lineRangeToOffsets(input, starts, token.map as [number, number]));
    }
  }

  const mergedCodeBlocks = mergeRanges(codeBlocks);
  const inlineCode = collectInlineCodeRanges(input, mergedCodeBlocks);
  const codeRanges = mergeRanges([...mergedCodeBlocks, ...inlineCode]);
  const refDefs = collectLinkRefDefRanges(input, mergedCodeBlocks, env.references);
  const tagsAndAutolinks = collectTagAndAutolinkRanges(input, codeRanges);
  const baseExcluded = mergeRanges([...codeRanges, ...refDefs, ...tagsAndAutolinks]);
  const prevHardTerminator = buildPrevHardTerminator(input);
  const schemeStarts = collectSchemeStarts(input);
  const { ranges: markdownLinks, edits } = collectMarkdownLinks(
    input, baseExcluded, env, prevHardTerminator, schemeStarts,
  );
  const excluded = mergeRanges([...baseExcluded, ...markdownLinks]);

  const chars = input.split('');
  for (const range of excluded) {
    chars.fill(' ', range.start, range.end);
  }
  const mergedTables = mergeRanges(tableRanges);
  for (const table of mergedTables) {
    for (let i = table.start; i < table.end; i += 1) {
      if (chars[i] === '|' && !isEscaped(input, i)) {
        chars[i] = ' ';
      }
    }
  }

  // Scan bare HTTP(S) URLs on the masked buffer so real Markdown links, code,
  // tags, and table pipes are skipped while bracket-paren substrings inside a
  // bare URL (like `[y](z)`) remain intact.
  const masked = chars.join('');
  URL_SCHEME_RE.lastIndex = 0;
  for (let match = URL_SCHEME_RE.exec(masked); match; match = URL_SCHEME_RE.exec(masked)) {
    const start = match.index;
    let scanEnd = URL_SCHEME_RE.lastIndex;
    while (scanEnd < masked.length && !HARD_TERMINATOR_RE.test(masked[scanEnd]!)) {
      scanEnd += 1;
    }
    URL_SCHEME_RE.lastIndex = scanEnd;
    const rawSlice = trimTrailingWrapperAndPunctuation(input, start, masked.slice(start, scanEnd));
    if (!rawSlice) continue;
    const inTable = !!findContainingRange(mergedTables, start);
    const canonicalUrl = inTable ? rawSlice.replace(/\\\|/g, '|') : rawSlice;
    if (!BARE_URL_SPECIAL_RE.test(canonicalUrl)) continue;
    if (!isValidHttpUrl(canonicalUrl)) continue;

    const end = start + rawSlice.length;
    const label = formatShortUrlLabel(canonicalUrl);
    const href = encodeLinkDestination(canonicalUrl);
    edits.push({ start, end, replacement: `[${label}](${href})` });
  }

  if (edits.length === 0) return input;

  edits.sort((a, b) => a.start - b.start);
  let output = '';
  let cursor = 0;
  for (const edit of edits) {
    output += input.slice(cursor, edit.start) + edit.replacement;
    cursor = edit.end;
  }
  return output + input.slice(cursor);
}
