import MarkdownIt from 'markdown-it';
import type { RuleInline } from 'markdown-it/lib/parser_inline.mjs';
// @ts-expect-error markdown-it does not publish a declaration for this inline rule
import markdownLink from 'markdown-it/lib/rules_inline/link.mjs';
// @ts-expect-error markdown-it does not publish a declaration for this inline rule
import markdownImage from 'markdown-it/lib/rules_inline/image.mjs';
import type {
  LinkRefCandidate,
  LinkRefExtractionResult,
  LinkRefExtractionStats,
  LinkRefSourceInput,
  LinkRefSourceType,
} from './link-ref-types.js';

export interface HttpUrlSpan {
  start: number;
  end: number;
  originalUrl: string;
}

const URL_SCHEME_RE = /https?:\/\//giu;
const HARD_URL_TERMINATOR_RE = /[\s\u0000-\u001f\u007f<>"'`，。、；：！？【】《》〈〉「」『』“”‘’]/u;
const TRAILING_EXTERNAL_PUNCTUATION_RE = /[.,;!。，、；：！？）】》〉」』”’]/u;
const CLOSING_TO_OPENING = new Map([
  [')', '('],
  [']', '['],
  ['}', '{'],
]);

const BRACKET_CHARS = new Set(['(', ')', '[', ']', '{', '}']);

function trimExternalUrlSuffix(candidate: string): string {
  // Count the three bracket pairs once. The balance test is O(1) per removed
  // char and the result is sliced once at the end; recomputing the counts over
  // the whole shrinking string per trim was quadratic on a long run of
  // unmatched closing brackets (review #5027 P2).
  const counts: Record<string, number> = {};
  for (const char of candidate) {
    if (BRACKET_CHARS.has(char)) counts[char] = (counts[char] ?? 0) + 1;
  }
  let end = candidate.length;
  while (end > 0) {
    const last = candidate[end - 1]!;
    // Do not strip '*'/'_' here: whether a trailing run is Markdown emphasis is
    // only knowable from the parsed delimiters. A heuristic removed a legitimate
    // bare-URL suffix such as '.../a(b)_'. Wrapped links get an exact destination
    // end from the precise parser and never reach this trim.
    const opening = CLOSING_TO_OPENING.get(last);
    if (opening) {
      if ((counts[last] ?? 0) > (counts[opening] ?? 0)) {
        counts[last] = (counts[last] ?? 0) - 1;
        end -= 1;
        continue;
      }
      // A balanced ASCII closing bracket is not in TRAILING_EXTERNAL_PUNCTUATION_RE.
      break;
    }
    if (TRAILING_EXTERNAL_PUNCTUATION_RE.test(last)) {
      end -= 1;
      continue;
    }
    break;
  }
  return candidate.slice(0, end);
}

function isValidHttpUrl(originalUrl: string): boolean {
  const authority = /^https?:\/\/([^/?#]*)/iu.exec(originalUrl)?.[1];
  if (!authority) return false;
  try {
    const parsed = new URL(originalUrl);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && parsed.hostname.length > 0
      && parsed.username.length === 0
      && parsed.password.length === 0;
  } catch {
    return false;
  }
}

const MARKDOWN = new MarkdownIt();
interface MarkdownDestination {
  start: number;
  end: number;
  labelEnd: number;
}
interface DestinationEnv {
  sourceText?: string;
  destinations?: MarkdownDestination[];
}

function trackInlineDestinations(rule: RuleInline, bracketOffset: number): RuleInline {
  return (state, silent) => {
    const env = state.env as DestinationEnv;
    // Image alt text is tokenized again in a substring with the same env.
    // Only ranges in this block's root inline source have matching offsets.
    if (silent || state.src !== env.sourceText || !env.destinations
      || state.src[state.pos + bracketOffset] !== '[') return rule(state, silent);
    const labelEnd = state.md.helpers.parseLinkLabel(state, state.pos + bracketOffset, bracketOffset === 0);
    const handled = rule(state, silent);
    if (!handled || labelEnd < 0 || state.src[labelEnd + 1] !== '('
      || state.pos <= labelEnd + 2 || state.src[state.pos - 1] !== ')') return handled;

    let start = labelEnd + 2;
    while (/[ \t\n]/u.test(state.src[start] ?? '')) start += 1;
    const destination = state.md.helpers.parseLinkDestination(state.src, start, state.posMax);
    if (destination.ok) {
      const angle = state.src[start] === '<';
      env.destinations.push({
        start: start + (angle ? 1 : 0),
        end: destination.pos - (angle ? 1 : 0),
        labelEnd,
      });
    }
    return handled;
  };
}
MARKDOWN.inline.ruler.at('link', trackInlineDestinations(markdownLink, 0));
MARKDOWN.inline.ruler.at('image', trackInlineDestinations(markdownImage, 1));

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '\n' && text[index] !== '\r') continue;
    if (text[index] === '\r' && text[index + 1] === '\n') index += 1;
    starts.push(index + 1);
  }
  return starts;
}

// markdown-it 的 normalize 把 CR/CRLF 变为 LF、NUL 变为 U+FFFD。原始行内的
// 其它 UTF-16 偏移保持不变；行号映射因此可同时覆盖三种换行。
function normalizeRawLine(raw: string): string {
  return raw.replace(/\r\n|[\r\n]$/, '').replace(/\0/g, '�');
}

function lineAt(starts: readonly number[], offset: number): number {
  let low = 0;
  let high = starts.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (starts[middle]! <= offset) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

// parseLinkLabel 的高代价与每个 opener 到闭合位置（或 inline block 末尾）的
// 扫描距离成正比。只数最终未闭合数并不足够：大量平衡的普通括号同样会远距离
// 扫描。这里复用 markdown-it 的真实 block 边界，并用禁用 link/image 的独立
// inline lexer 跳过转义、代码、HTML 等原子 token；只有匹配闭合后紧跟 '(' 的
// 真实内联链接候选受到保护。其余 opener 按扫描距离计入整文档累计预算，超预算
// 时做等长中性化，随后仍走原精确解析与原文 offset 映射。
export const INLINE_LABEL_SCAN_WORK_BUDGET = 8_002_000; // 4000 个连续未闭合 opener 的总扫描距离
const NEUTRAL_OPEN_BRACKET = '［'; // U+FF3B，单个 UTF-16 码元，非 ASCII 链接括号

const BLOCK_ONLY = new MarkdownIt();
BLOCK_ONLY.core.ruler.enableOnly(['normalize', 'block']);
const INLINE_LEXER = new MarkdownIt();
// skipToken 在 link/image 中也会调用 parseLinkLabel。分析阶段禁用二者，
// 让 '[' 只推进一个字符；其余 token 仍由 markdown-it 自己的规则识别。
INLINE_LEXER.inline.ruler.disable(['link', 'image']);

interface MatchedBracketWork {
  offset: number;
  work: number;
}
interface InlineLabelWork {
  content: string;
  totalWork: number;
  matched: MatchedBracketWork[];
  unmatched: number[];
}

function analyzeInlineLabelWork(content: string): InlineLabelWork {
  const state = new INLINE_LEXER.inline.State(content, INLINE_LEXER, {}, []);
  const matched: MatchedBracketWork[] = [];
  const stack: number[] = [];
  let totalWork = 0;
  while (state.pos < content.length) {
    const position = state.pos;
    const char = content[position]!;
    if (char === '[') stack.push(position);
    else if (char === ']' && stack.length > 0) {
      const offset = stack.pop()!;
      // 真实内联链接/图片候选保留精确解析；普通闭合括号和未闭合 opener
      // 才计入可中性化的高代价工作。
      if (content[position + 1] !== '(') {
        const work = position - offset;
        matched.push({ offset, work });
        totalWork += work;
      }
    }
    INLINE_LEXER.inline.skipToken(state);
  }
  for (const offset of stack) totalWork += content.length - offset;
  return { content, totalWork, matched, unmatched: stack };
}

function analyzeBlockTokens(tokens: readonly { type: string; content: string }[]): {
  analyses: (InlineLabelWork | null)[];
  totalWork: number;
} {
  let totalWork = 0;
  const analyses = tokens.map((token) => {
    if (token.type !== 'inline') return null;
    const analysis = analyzeInlineLabelWork(token.content);
    totalWork += analysis.totalWork;
    return analysis;
  });
  return { analyses, totalWork };
}

// 超预算时优先去掉未闭合 opener（其位置递增，等价于扫描距离递减），再处理
// 已闭合但非链接的长距离括号。真实链接候选不进入这两个集合。
function neutralizeInlineContents(tokens: readonly { type: string; content: string }[]): (string | null)[] {
  const { analyses, totalWork } = analyzeBlockTokens(tokens);
  const neutralized: (string | null)[] = analyses.map(() => null);
  if (totalWork <= INLINE_LABEL_SCAN_WORK_BUDGET) return neutralized;

  let remaining = totalWork;
  for (let index = 0; index < analyses.length && remaining > INLINE_LABEL_SCAN_WORK_BUDGET; index += 1) {
    const analysis = analyses[index];
    if (!analysis || analysis.totalWork === 0) continue;
    let chars: string[] | undefined;
    const neutralize = (offset: number, work: number) => {
      chars ??= analysis.content.split('');
      chars[offset] = NEUTRAL_OPEN_BRACKET;
      remaining -= work;
    };
    for (const offset of analysis.unmatched) {
      if (remaining <= INLINE_LABEL_SCAN_WORK_BUDGET) break;
      neutralize(offset, analysis.content.length - offset);
    }
    if (remaining > INLINE_LABEL_SCAN_WORK_BUDGET) {
      analysis.matched.sort((left, right) => right.work - left.work);
      for (const { offset, work } of analysis.matched) {
        if (remaining <= INLINE_LABEL_SCAN_WORK_BUDGET) break;
        neutralize(offset, work);
      }
    }
    if (chars) neutralized[index] = chars.join('');
  }
  return neutralized;
}

export function hasExcessiveLinkLabelWork(text: string): boolean {
  const tokens = BLOCK_ONLY.parse(text, {});
  return analyzeBlockTokens(tokens).totalWork > INLINE_LABEL_SCAN_WORK_BUDGET;
}

function inlineLinkDestinations(text: string): { ends: Map<number, number>; boundaries: number[] } {
  const ends = new Map<number, number>();
  const boundaries = new Set<number>();
  if (!text.includes('](')) return { ends, boundaries: [] };
  const rawStarts = lineStarts(text);
  const env = {};
  const tokens = BLOCK_ONLY.parse(text, env);
  const neutralized = neutralizeInlineContents(tokens);
  let row: { text: string; offsets: number[]; cursor: number } | undefined;
  // Block-only parse 已做与正常 parse 相同的 normalize 和真实 block 分割；
  // 这里只执行原 core inline 阶段，不再让 block parser 重跑全文。
  for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex += 1) {
    const token = tokens[tokenIndex]!;
    if (token.type === 'tr_open' && token.map) {
      const start = rawStarts[token.map[0]]!;
      const raw = normalizeRawLine(text.slice(start, rawStarts[token.map[0] + 1] ?? text.length));
      row = { text: '', offsets: [], cursor: 0 };
      for (let index = 0; index < raw.length; index += 1) {
        // The table block rule removes the backslash from escaped pipes in cells.
        if (raw[index] === '\\' && raw[index + 1] === '|') continue;
        row.text += raw[index];
        row.offsets.push(start + index);
      }
    } else if (token.type === 'tr_close') row = undefined;
    if (token.type !== 'inline') continue;
    let cellStart: number | undefined;
    if (!token.map) {
      if (!row) continue;
      const match = row.text.indexOf(token.content, row.cursor);
      if (match < 0) continue;
      cellStart = match;
      row.cursor = match + token.content.length;
    }
    const destinations: MarkdownDestination[] = [];
    const parsedContent = neutralized[tokenIndex] ?? token.content;
    MARKDOWN.inline.parse(parsedContent, MARKDOWN, { ...env, sourceText: parsedContent, destinations }, []);
    if (destinations.length === 0) continue;
    const inlineStarts = lineStarts(token.content);
    const lineBases = new Map<number, number | undefined>();
    const mapOffset = (offset: number): number | undefined => {
      if (cellStart !== undefined) return row?.offsets[cellStart + offset];
      const line = lineAt(inlineStarts, offset);
      if (lineBases.has(line)) {
        const base = lineBases.get(line);
        return base === undefined ? undefined : base + offset;
      }
      const rawStart = rawStarts[token.map![0] + line];
      if (rawStart === undefined) return undefined;
      const rawLine = normalizeRawLine(text.slice(rawStart, rawStarts[token.map![0] + line + 1] ?? text.length));
      const inlineStart = inlineStarts[line]!;
      const inlineLine = token.content.slice(inlineStart, inlineStarts[line + 1] ?? token.content.length).replace(/\n$/, '');
      const trimmed = inlineLine.trimStart();
      const leading = inlineLine.length - trimmed.length;
      const match = rawLine.indexOf(trimmed);
      const base = match < 0 ? undefined : rawStart + match - inlineStart - leading;
      lineBases.set(line, base);
      return base === undefined ? undefined : base + offset;
    };
    for (const destination of destinations) {
      const start = mapOffset(destination.start);
      const end = mapOffset(destination.end);
      const labelEnd = mapOffset(destination.labelEnd);
      if (start === undefined || end === undefined || labelEnd === undefined) continue;
      const rawDestination = text.slice(start, end);
      const inlineDestination = cellStart === undefined
        ? rawDestination : rawDestination.replace(/\\\|/gu, '|');
      if (inlineDestination !== token.content.slice(destination.start, destination.end)
        || text[labelEnd] !== ']') continue;
      ends.set(start, end);
      boundaries.add(start);
      boundaries.add(labelEnd);
    }
  }
  return { ends, boundaries: [...boundaries].sort((left, right) => left - right) };
}

export function extractHttpUrlSpans(text: string): HttpUrlSpan[] {
  // A complete URL string is an opaque value, including any Markdown-looking
  // characters in its path/query. Do not reinterpret structured URL fields.
  if (/^https?:\/\//iu.test(text) && !HARD_URL_TERMINATOR_RE.test(text) && isValidHttpUrl(text)) {
    return [{ start: 0, end: text.length, originalUrl: text }];
  }
  const spans: HttpUrlSpan[] = [];
  const { ends: destinationEnds, boundaries } = inlineLinkDestinations(text);
  let boundaryIndex = 0;
  URL_SCHEME_RE.lastIndex = 0;
  for (let match = URL_SCHEME_RE.exec(text); match; match = URL_SCHEME_RE.exec(text)) {
    const start = match.index;
    const destinationEnd = destinationEnds.get(start);
    while (boundaryIndex < boundaries.length && boundaries[boundaryIndex]! <= start) boundaryIndex += 1;
    const limit = boundaries[boundaryIndex] ?? text.length;
    let scanEnd = destinationEnd ?? URL_SCHEME_RE.lastIndex;
    if (destinationEnd === undefined) {
      while (scanEnd < limit && !HARD_URL_TERMINATOR_RE.test(text[scanEnd]!)) scanEnd += 1;
    }
    // A closed inline link provides an exact boundary. Its closing parenthesis,
    // emphasis markers and following text are not part of the destination URL.
    const end = destinationEnd ?? scanEnd;
    const originalUrl = destinationEnd === undefined
      ? trimExternalUrlSuffix(text.slice(start, end))
      : text.slice(start, end);
    if (originalUrl && isValidHttpUrl(originalUrl)) {
      spans.push({ start, end: start + originalUrl.length, originalUrl });
    }
    URL_SCHEME_RE.lastIndex = Math.max(end, URL_SCHEME_RE.lastIndex);
  }
  return spans;
}

const CREDENTIAL_LEAF_FIELDS = new Set([
  'password',
  'passwd',
  'secret',
  'clientsecret',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'sessiontoken',
  'apikey',
  'privatekey',
]);

const HEADER_CREDENTIAL_FIELDS = new Set([
  'authorization',
  'proxyauthorization',
  'cookie',
  'setcookie',
]);

const HEADER_CONTAINER_FIELDS = new Set(['headers', 'requestheaders']);
const AUTH_HEADER_VALUE_RE = /^\s*(?:bearer|basic|digest|negotiate|ntlm|token|aws4-hmac-sha256)\s+\S/iu;

function normalizeField(field: string): string {
  return field.toLowerCase().replace(/[-_]/g, '');
}

function excludedByMetadata(value: Record<string, unknown>): boolean {
  const metadata = value._meta;
  return Boolean(
    metadata
    && typeof metadata === 'object'
    && !Array.isArray(metadata)
    && (metadata as Record<string, unknown>)['botmux/linkRefPolicy'] === 'exclude',
  );
}

function emptyStats(): LinkRefExtractionStats {
  return {
    scannedBytes: 0,
    found: 0,
    candidateCount: 0,
    filteredCredential: 0,
    filteredMetadata: 0,
    filteredInvalid: 0,
  };
}

function pushTextCandidates(input: {
  text: string;
  sourceType: LinkRefSourceType;
  sourceId?: string;
  candidates: LinkRefCandidate[];
  seen: Set<string>;
  stats: LinkRefExtractionStats;
}): void {
  input.stats.scannedBytes += Buffer.byteLength(input.text);
  const spans = extractHttpUrlSpans(input.text);
  input.stats.found += spans.length;
  for (const span of spans) {
    if (input.seen.has(span.originalUrl)) continue;
    input.seen.add(span.originalUrl);
    input.candidates.push({
      originalUrl: span.originalUrl,
      sourceType: input.sourceType,
      ...(input.sourceId === undefined ? {} : { sourceId: input.sourceId }),
    });
  }
}

function collectStructured(input: {
  value: unknown;
  sourceType: LinkRefSourceType;
  sourceId?: string;
  field?: string;
  parentField?: string;
  parentType?: string;
  candidates: LinkRefCandidate[];
  seen: Set<string>;
  stats: LinkRefExtractionStats;
}): void {
  const { value } = input;
  if (typeof value === 'string') {
    const field = input.field === undefined ? undefined : normalizeField(input.field);
    const parentField = input.parentField === undefined ? undefined : normalizeField(input.parentField);
    const underHeaders = parentField !== undefined && HEADER_CONTAINER_FIELDS.has(parentField);
    const binaryPayload = field === 'blob'
      || (field === 'data' && (input.parentType === 'image' || input.parentType === 'audio'));
    const credential = (field !== undefined && CREDENTIAL_LEAF_FIELDS.has(field))
      || (underHeaders && field !== undefined && HEADER_CREDENTIAL_FIELDS.has(field))
      || AUTH_HEADER_VALUE_RE.test(value);
    if (binaryPayload) return;
    if (credential) {
      input.stats.filteredCredential += 1;
      return;
    }
    pushTextCandidates({ ...input, text: value });
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectStructured({ ...input, value: item });
    return;
  }

  const record = value as Record<string, unknown>;
  if (excludedByMetadata(record)) {
    input.stats.filteredMetadata += 1;
    return;
  }
  const parentType = typeof record.type === 'string' ? record.type.toLowerCase() : undefined;
  for (const [field, child] of Object.entries(record)) {
    collectStructured({
      ...input,
      value: child,
      field,
      parentField: input.field,
      parentType,
    });
  }
}

export function collectLinkRefCandidates(
  sources: readonly LinkRefSourceInput[],
): LinkRefExtractionResult {
  const candidates: LinkRefCandidate[] = [];
  const seen = new Set<string>();
  const stats = emptyStats();

  for (const source of sources) {
    if (source.kind === 'attachment_text') continue;
    const shared = {
      sourceType: source.sourceType,
      sourceId: source.sourceId,
      candidates,
      seen,
      stats,
    };
    if (source.kind === 'text') {
      pushTextCandidates({ ...shared, text: source.text });
    } else {
      collectStructured({ ...shared, value: source.value });
    }
  }
  stats.candidateCount = candidates.length;
  return { candidates, stats };
}
