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
  const code = ch.charCodeAt(0);
  if (code < 0x80) {
    return `%${code.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  // Non-ASCII matches (e.g. Unicode whitespace matched by `\s`) must be
  // percent-encoded as UTF-8 bytes: NBSP is `%C2%A0`, not the truncated
  // UTF-16 unit `%A0` (which makes decodeURIComponent throw).
  return Array.from(new TextEncoder().encode(ch), byte =>
    `%${byte.toString(16).toUpperCase().padStart(2, '0')}`).join('');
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
const OPENING_TO_CLOSING = new Map([
  ['(', ')'],
  ['[', ']'],
  ['{', '}'],
]);
const TAG_OR_AUTOLINK_RE = /<https?:\/\/[^<>\s]+>|<\/?[a-zA-Z][a-zA-Z0-9_-]*(?:\s+[^<>]*)?>/gi;
/** Reference-definition label header after block-container/indent prefixes. */
const REF_DEF_HEADER_RE = /^\[((?:\\.|[^\]\n])+)\]:/;

/** Whether a following source line is a continuation of the current reference
 *  definition (wrapped destination/title). A continuation is INDENTED content
 *  relative to the block content column; a new container block (the next
 *  blockquote line `> https://…` or list item `- https://…`) starts at the
 *  marker's content column with no extra indent and must NOT be swallowed. */
function refDefContinuesLine(line: string): boolean {
  const leadingIndent = /^[ \t]*/.exec(line)![0]!;
  let rest = line.slice(leadingIndent.length);
  for (;;) {
    const marker = /^(?:> ?|[-*+][ \t]+|\d{1,9}[.)][ \t]+)/.exec(rest);
    if (!marker) break;
    rest = rest.slice(marker[0].length);
    return /^[ \t]/.test(rest);
  }
  return leadingIndent.length > 0;
}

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

function lineRangeToOffsets(starts: readonly number[], map: [number, number], totalLength: number): Range {
  const start = starts[map[0]] ?? totalLength;
  const end = map[1] < starts.length ? starts[map[1]]! : totalLength;
  return { start, end };
}

/** Line-index lookup: index of the line containing offset `i` (line starts are
 *  sorted offsets from {@link lineStarts}). O(log n). */
function lineIndexOf(starts: readonly number[], index: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (starts[mid]! <= index) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Per-line tightest block bounds derived from markdown-it token line maps.
 *  For each source line we record the end offset of the innermost mapped block
 *  covering it (paragraph/heading/list-item), so code-span and link scanning
 *  can bound themselves in O(1) per candidate instead of linear scans over all
 *  block ranges (which was O(n^2) on documents with thousands of paragraphs). */
interface BlockIndex {
  endOffsetByLine: number[];
  startOffsetByLine: number[];
}

function buildBlockIndex(tokens: readonly Token[], starts: readonly number[], totalLength: number): BlockIndex {
  const lineCount = starts.length;
  const tightEndLine = new Array<number>(lineCount).fill(Number.MAX_SAFE_INTEGER);
  const tightStartLine = new Array<number>(lineCount).fill(-1);
  for (const token of tokens) {
    if (!token.map) continue;
    const [l0, l1] = token.map as [number, number];
    for (let line = l0; line < l1 && line < lineCount; line += 1) {
      if (l1 < tightEndLine[line]! || (l1 === tightEndLine[line] && l0 > tightStartLine[line]!)) {
        tightEndLine[line] = l1;
        tightStartLine[line] = l0;
      }
    }
  }
  const endOffsetByLine = tightEndLine.map((l1, line) =>
    l1 === Number.MAX_SAFE_INTEGER ? (starts[line + 1] ?? totalLength) : (starts[l1] ?? totalLength));
  const startOffsetByLine = tightStartLine.map((l0, line) =>
    l0 < 0 ? starts[line]! : starts[l0]!);
  return { endOffsetByLine, startOffsetByLine };
}

function blankLineEndAt(text: string, newlineIdx: number): number {
  let j = newlineIdx + 1;
  while (j < text.length && (text[j] === ' ' || text[j] === '\t' || text[j] === '\r')) j += 1;
  if (j < text.length && text[j] === '\n') return j;
  return -1;
}

/** CommonMark §6.1 backtick code-span scanner (linear O(n), supports multi-line
 *  spans within one block and backslash-escaped opening backticks). The closing
 *  run is never searched past the end of the block that owns the opening tick,
 *  so a backtick opened in a paragraph cannot swallow a later ATX heading/list
 *  line that the block parser split into another block. */
function collectInlineCodeRanges(
  text: string,
  codeBlocks: readonly Range[],
  blockIndex: BlockIndex,
  starts: readonly number[],
): Range[] {
  const ranges: Range[] = [];
  // The failed-tick-length cache is scoped to the owning block: an unmatched
  // backtick run in one paragraph must not suppress a legitimate code span in
  // a later block (e.g. an unclosed tick before an ATX heading).
  const failedLengths = new Set<number>();
  let failedBlockStart = -1;
  const len = text.length;
  let i = 0;

  while (i < len) {
    const block = findContainingRange(codeBlocks, i);
    if (block) {
      failedLengths.clear();
      failedBlockStart = -1;
      i = block.end;
      continue;
    }
    const ch = text[i]!;
    if (ch === '\n') {
      if (blankLineEndAt(text, i) >= 0) {
        failedLengths.clear();
        failedBlockStart = -1;
      }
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

    const line = lineIndexOf(starts, i);
    const blockStart = blockIndex.startOffsetByLine[line] ?? starts[line]!;
    const scanLimit = blockIndex.endOffsetByLine[line] ?? len;
    if (blockStart !== failedBlockStart) {
      failedLengths.clear();
      failedBlockStart = blockStart;
    }

    if (failedLengths.has(tickLen)) {
      i = runEnd;
      continue;
    }

    let closeEnd = -1;
    let j = runEnd;
    while (j < len && j < scanLimit) {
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

/** Strip CommonMark block-container prefixes (indent, blockquote `>`, list
 *  markers) from one source line, returning the remaining content and the
 *  offset where that content starts. */
function stripContainerPrefix(line: string, lineStart: number): { content: string; contentStart: number } {
  let rest = line;
  let stripped = 0;
  const stripIndent = (): void => {
    const m = /^ {0,3}/.exec(rest);
    if (m) { rest = rest.slice(m[0].length); stripped += m[0].length; }
  };
  stripIndent();
  for (;;) {
    const marker = /^(?:> ?|[-*+][ \t]+|\d{1,9}[.)][ \t]+)/.exec(rest);
    if (!marker) break;
    rest = rest.slice(marker[0].length);
    stripped += marker[0].length;
    stripIndent();
  }
  return { content: rest, contentStart: lineStart + stripped };
}

/** Reference-definition ranges, container-aware (blockquotes/lists) and
 *  including wrapped destination/title continuation lines. Only headers whose
 *  normalized label markdown-it actually registered in `references` are
 *  masked, so real reference uses are never touched. */
function collectLinkRefDefRanges(
  text: string,
  codeBlocks: readonly Range[],
  references: Record<string, { href: string; title: string }> | undefined,
  starts: readonly number[],
): Range[] {
  if (!references) return [];
  const ranges: Range[] = [];
  const lineCount = starts.length;
  for (let lineIdx = 0; lineIdx < lineCount; lineIdx += 1) {
    const lineStart = starts[lineIdx]!;
    const lineEnd = lineIdx + 1 < lineCount ? starts[lineIdx + 1]! : text.length;
    const line = text.slice(lineStart, lineEnd).replace(/\n$/, '').replace(/\r$/, '');
    if (findContainingRange(codeBlocks, lineStart)) continue;
    const { content } = stripContainerPrefix(line, lineStart);
    const header = REF_DEF_HEADER_RE.exec(content);
    if (!header) continue;
    const normalized = md.utils.normalizeReference(header[1]!);
    if (!Object.hasOwn(references, normalized)) continue;

    let endLineIdx = lineIdx;
    for (let k = lineIdx + 1; k < lineCount; k += 1) {
      const nextStart = starts[k]!;
      const nextEnd = k + 1 < lineCount ? starts[k + 1]! : text.length;
      const next = text.slice(nextStart, nextEnd).replace(/[\r\n]+$/, '');
      if (next.trim() === '') break;
      if (!refDefContinuesLine(next)) break;
      endLineIdx = k;
    }
    const end = endLineIdx + 1 < lineCount ? starts[endLineIdx + 1]! : text.length;
    ranges.push({ start: lineStart, end });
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

/** Whether a parsed `[label](dest)` at `index` is bracket/paren junk inside the
 *  query/fragment portion of an active bare HTTP(S) URL token (e.g. the
 *  `[y](z)` expression inside `https://host/metrics#...[y](z)` that the bare
 *  rewriter must protect as one whole URL).
 *
 *  The decision is based on POSITION, not on the inner link's destination
 *  scheme: a `[y](https://other/x)` inside a URL fragment stays bundled, while
 *  a relative/absolute link after a complete URL on the same line (no `?`/`#`
 *  before the bracket) is a real independent link and must be claimed. A scheme
 *  that already belongs to a claimed/excluded range (e.g. the destination of a
 *  preceding adjacent link) does not start an active bare token. O(log n). */
function isBareFragmentJunk(
  text: string,
  index: number,
  prevHardTerminator: readonly number[],
  schemeStarts: readonly number[],
  claimedRanges: readonly Range[],
  baseExcluded: readonly Range[],
): boolean {
  const termPos = prevHardTerminator[index] ?? -1;
  let lo = 0;
  let hi = schemeStarts.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (schemeStarts[mid]! < index) lo = mid + 1;
    else hi = mid;
  }
  const schemeStart = schemeStarts[lo - 1];
  if (schemeStart === undefined || schemeStart <= termPos) return false;
  if (findContainingRange(claimedRanges, schemeStart)
    || findContainingRange(baseExcluded, schemeStart)) {
    return false;
  }
  // Only the query/fragment component carries the URL-expression brackets.
  return /[?#]/.test(text.slice(schemeStart, index));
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
  // For http(s) (WHATWG special schemes) a backslash is also an authority/path
  // separator, so it terminates the authority just like `/`.
  const authorityMatch = /^https?:\/\/[^/?#\\]*/iu.exec(url);
  const authority = authorityMatch ? authorityMatch[0] : '';
  return { authority, rest: url.slice(authority.length) };
}

/** Normalize backslashes acting as path separators in an http(s) URL to `/`
 *  (matching `new URL()` for special schemes, e.g. `https://h\a_b` ->
 *  `/a_b`). Backslashes in the query/fragment stay for percent-encoding as
 *  literal characters. */
function normalizePathBackslashes(rest: string): string {
  const boundary = rest.search(/[?#]/);
  if (boundary < 0) return rest.replace(/\\/g, '/');
  return rest.slice(0, boundary).replace(/\\/g, '/') + rest.slice(boundary);
}

function encodeLinkDestination(url: string): string {
  const { authority, rest } = splitUrlAuthority(url);
  const encodedAuthority = authority.replace(AUTHORITY_ENCODE_RE, percentEncodeChar);
  const encodedRest = normalizePathBackslashes(rest).replace(DEST_ENCODE_RE, percentEncodeChar);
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
  blockIndex: BlockIndex,
  starts: readonly number[],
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

  for (let i = 0; i < text.length; i += 1) {
    const blocked = findContainingRange(baseExcluded, i)
      ?? findContainingRange(ranges, i);
    if (blocked) {
      i = blocked.end - 1;
      continue;
    }
    if (text[i] !== '[' || isEscaped(text, i)) continue;

    const labelEnd = md.helpers.parseLinkLabel(state, i, true);
    if (labelEnd < 0) continue;

    const isImage = i > 0 && text[i - 1] === '!' && !isEscaped(text, i - 1)
      && findContainingRange(baseExcluded, i - 1) === undefined
      && findContainingRange(ranges, i - 1) === undefined;
    const linkStart = isImage ? i - 1 : i;
    let end = -1;
    let inlineDest: { start: number; end: number; url: string } | undefined;
    let isRefLink = false;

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
          isRefLink = true;
        }
      }
    } else if (references) {
      const label = text.slice(i + 1, labelEnd);
      if (Object.hasOwn(references, md.utils.normalizeReference(label))) {
        end = labelEnd + 1;
        isRefLink = true;
      }
    }

    if (end <= linkStart) continue;

    // A span crossing the tightest block boundary (blank line, ATX heading /
    // list interruption) is not a real Markdown link; leave it to plain scan.
    const line = lineIndexOf(starts, i);
    const hostEnd = blockIndex.endOffsetByLine[line] ?? text.length;
    if (end > hostEnd) continue;

    // Suppress bracket/paren junk that sits in the query/fragment of an active
    // bare URL token (the bare rewriter protects the whole URL as one link).
    // Every other parsed link is claimed — including relative links after a
    // comma (`https://a.com/a,[y](/x)`) and adjacent links whose label is a
    // URL (`[x](https://a.com)[https://b.com](rel)`).
    if (!isImage && !isRefLink && inlineDest
      && isBareFragmentJunk(text, i, prevHardTerminator, schemeStarts, ranges, baseExcluded)) {
      continue;
    }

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
  return { ranges, edits };
}

function trimExternalSuffix(candidate: string): string {
  let url = candidate;
  // Maintain bracket counts incrementally: recounting the whole candidate for
  // every stripped char made this O(n^2) on long runs of trailing closers.
  const counts = new Map<string, number>();
  for (const ch of url) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  while (url.length > 0) {
    const last = url.at(-1)!;
    const closingOpening = CLOSING_TO_OPENING.get(last);
    const openingClosing = OPENING_TO_CLOSING.get(last);
    let stripped = false;
    if (closingOpening && (counts.get(last) ?? 0) > (counts.get(closingOpening) ?? 0)) {
      // Trailing unmatched closing bracket: external wrapper punctuation.
      url = url.slice(0, -1);
      counts.set(last, (counts.get(last) ?? 1) - 1);
      stripped = true;
    } else if (openingClosing && (counts.get(last) ?? 0) > (counts.get(openingClosing) ?? 0)) {
      // Trailing unmatched opening bracket: a junk run (e.g. `url[[[[`) that
      // is not part of the URL; otherwise it would be percent-encoded into
      // the generated href and bloat the link target.
      url = url.slice(0, -1);
      counts.set(last, (counts.get(last) ?? 1) - 1);
      stripped = true;
    } else if (TRAILING_PUNCT_RE.test(last)) {
      url = url.slice(0, -1);
      counts.set(last, (counts.get(last) ?? 1) - 1);
      stripped = true;
    }
    if (!stripped) break;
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
      codeBlocks.push(lineRangeToOffsets(starts, token.map as [number, number], input.length));
    } else if (token.type === 'table_open' && token.map) {
      tableRanges.push(lineRangeToOffsets(starts, token.map as [number, number], input.length));
    }
  }
  const blockIndex = buildBlockIndex(tokens, starts, input.length);

  const mergedCodeBlocks = mergeRanges(codeBlocks);
  const inlineCode = collectInlineCodeRanges(input, mergedCodeBlocks, blockIndex, starts);
  const codeRanges = mergeRanges([...mergedCodeBlocks, ...inlineCode]);
  const refDefs = collectLinkRefDefRanges(input, mergedCodeBlocks, env.references, starts);
  const tagsAndAutolinks = collectTagAndAutolinkRanges(input, codeRanges);
  const baseExcluded = mergeRanges([...codeRanges, ...refDefs, ...tagsAndAutolinks]);
  const prevHardTerminator = buildPrevHardTerminator(input);
  const schemeStarts = collectSchemeStarts(input);
  const { ranges: markdownLinks, edits } = collectMarkdownLinks(
    input, baseExcluded, blockIndex, starts, env, prevHardTerminator, schemeStarts,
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
    const linkMarkdown = `[${label}](${href})`;
    // Prefix-aware insertion: an unescaped `!` directly before the scheme would
    // make the generated `[label](href)` parse as an image; an odd run of
    // backslashes would make the generated opening bracket escaped (pseudo-link)
    // and can cause nested rewrites on the next pass. Extend the edit over the
    // prefix and re-emit it in a form that preserves the rendered prefix while
    // keeping the link a real, idempotent Markdown link.
    let editStart = start;
    let replacement = linkMarkdown;
    if (start > 0 && input[start - 1] === '!' && !isEscaped(input, start - 1)) {
      editStart = start - 1;
      replacement = `\\!${linkMarkdown}`;
    } else if (start > 0 && input[start - 1] === '\\') {
      let backslashes = 0;
      while (start - 1 - backslashes >= 0 && input[start - 1 - backslashes] === '\\') {
        backslashes += 1;
      }
      if (backslashes % 2 === 1) {
        editStart = start - backslashes;
        // An even run before `[` pairs into the same number of literal
        // backslashes the odd run rendered, while leaving `[` unescaped.
        replacement = `${'\\'.repeat(backslashes + 1)}${linkMarkdown}`;
      }
    }
    edits.push({ start: editStart, end, replacement });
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
