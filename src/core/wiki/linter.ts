import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import MarkdownIt from 'markdown-it';
import type { RuleBlock } from 'markdown-it/lib/parser_block.mjs';
import { parse as parseYaml } from 'yaml';
import { sanitizeWikiSingleLine } from './inbox-format.js';
import { inspectWikiOntologyLedger } from './ontology.js';
import {
  countWikiLines,
  WIKI_DIR_TO_PAGE_TYPE,
  WIKI_INBOX_MAX_LINES,
  WIKI_L1_HARD_MAX_LINES,
  WIKI_PAGE_STATUSES,
  type WikiFrontmatterV2Fields,
  type WikiLintReport,
  type WikiPageStatus,
  type WikiPageType,
} from './types.js';

export interface WikiLintIssueDetail {
  file?: string;
  code?: string;
  message: string;
}

export interface DetailedWikiLintReport extends WikiLintReport {
  issueDetails?: WikiLintIssueDetail[];
}

export interface ParsedFrontmatterResult {
  readonly ok: boolean;
  readonly data?: Record<string, unknown>;
  readonly body: string;
  readonly error?: string;
}

export interface ExtractedMarkdownLink {
  readonly rawTarget: string;
  readonly line: number;
  readonly isImage: boolean;
}

export interface ReferenceLinkDefinition {
  readonly label: string;
  readonly rawTarget: string;
  readonly line: number;
}

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const EXTERNAL_URL_RE = /^(?:https?|mailto|tel|data):/i;
const URI_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_MARKDOWN_LINK_NESTING = 64;
const PRIVATE_IM_ID_RE = /(?<![A-Za-z0-9_])(oc|ou|om|omt|on|cli)_[A-Za-z0-9]{12,}\b/g;
// Only run block parsing; the bounded scanner handles inline links. Retain the
// source of consumed definitions for raw-target checks, including duplicates.
const markdownBlocks = new MarkdownIt({ html: false });
// Lint destinations without rendering them; unsafe schemes must remain visible
// to the linter's own target classification rather than disappearing as prose.
markdownBlocks.validateLink = () => true;
const referenceRule = (markdownBlocks.block.ruler as unknown as {
  __rules__: Array<{ name: string; alt: string[]; fn: RuleBlock }>;
}).__rules__.find(rule => rule.name === 'reference');
if (!referenceRule) throw new Error('markdown-it reference rule is unavailable');
const parseReferenceBlock = referenceRule.fn;
markdownBlocks.block.ruler.at('reference', (state, startLine, endLine, silent) => {
  const consumed = parseReferenceBlock(state, startLine, endLine, silent);
  if (consumed && !silent) {
    const token = state.push('wiki_reference', '', 0);
    token.map = [startLine, state.line];
    token.content = state.getLines(startLine, state.line, state.blkIndent, false);
  }
  return consumed;
}, { alt: referenceRule.alt });

interface SecretRule {
  readonly id: string;
  readonly pattern: RegExp;
}

const SECRET_RULES: readonly SecretRule[] = [
  {
    id: 'pem-private-key',
    pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
  },
  {
    id: 'sk-api-key',
    pattern: /(?<![A-Za-z0-9_-])sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/,
  },
  {
    id: 'github-token',
    pattern: /(?<![A-Za-z0-9_])(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/,
  },
  {
    id: 'aws-access-key',
    pattern: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/,
  },
  {
    id: 'volc-access-key',
    pattern: /(?<![A-Za-z0-9])AKLT[A-Za-z0-9_-]{16,}\b/,
  },
  {
    id: 'slack-token',
    pattern: /(?<![A-Za-z0-9-])xox[baprs]-[A-Za-z0-9-]{10,}\b/,
  },
  {
    id: 'bearer-token',
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/i,
  },
  {
    id: 'db-uri-password',
    pattern: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|mssql|sqlserver):\/\/[^\s:@/]*:[^\s@/]+@[^\s/]+/i,
  },
  {
    id: 'secret-assignment',
    pattern: /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|app[_-]?secret|private[_-]?key|token|secret)\s*[:=]\s*(['"`])(?![\s*]*\1)[^'"`\r\n]{6,}\1/i,
  },
  {
    id: 'signed-url',
    pattern: /https?:\/\/[^\s"'<>)]+[?&](?:X-Amz-Signature|X-Tos-Signature|X-Goog-Signature|Signature|token)=[^&\s"'<>)]+/i,
  },
  {
    id: 'cookie-header',
    pattern: /\b(?:set-cookie|cookie)\s*:\s*[^\s;][^\r\n]{6,}/i,
  },
  {
    // Unquoted assignments such as `api_key=abcd…` / `token: abcd…`. The
    // quoted rule above only covers quoted values; this catches bare high-signal
    // tokens while excluding obvious placeholders (`<…>`, `***`, `your-…`).
    id: 'secret-assignment-unquoted',
    pattern: /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|app[_-]?secret|private[_-]?key|secret|token)\s*[:=]\s*(?!\s|[*]{2,}|<|\[|\{|your[_-]|example|placeholder|changeme|REDACTED)[A-Za-z0-9_./+=-]{12,}\b/i,
  },
];

function toPosix(pathStr: string): string {
  return pathStr.split(sep).join('/');
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPathInsideRoot(candidateAbs: string, rootAbs: string): boolean {
  const rel = relative(rootAbs, candidateAbs);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../')) {
    return false;
  }
  return !isAbsolute(rel);
}

function isValidCalendarIsoDate(value: string): boolean {
  const match = ISO_DATE_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

/**
 * Parses leading YAML frontmatter (`---\n...\n---`) from Markdown text.
 */
export function parseWikiFrontmatter(rawContent: string): ParsedFrontmatterResult {
  const content = rawContent.startsWith('\uFEFF') ? rawContent.slice(1) : rawContent;
  const lines = content.split(/\r?\n/);
  if (lines.length === 0 || !/^---[ \t]*$/.test(lines[0] ?? '')) {
    return { ok: false, body: content, error: 'missing opening YAML frontmatter delimiter (---)' };
  }

  let closingIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (/^---[ \t]*$/.test(lines[i] ?? '')) {
      closingIdx = i;
      break;
    }
  }
  if (closingIdx === -1) {
    return { ok: false, body: content, error: 'missing closing YAML frontmatter delimiter (---)' };
  }

  const yamlSource = lines.slice(1, closingIdx).join('\n');
  const body = lines.slice(closingIdx + 1).join('\n');

  let parsed: unknown;
  try {
    parsed = parseYaml(yamlSource);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, body, error: `invalid YAML frontmatter: ${detail}` };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, body, error: 'YAML frontmatter must be a mapping object' };
  }

  return {
    ok: true,
    data: parsed as Record<string, unknown>,
    body,
  };
}

function normalizeMarkdownLinkLabel(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase().toUpperCase();
}

/**
 * Trim only CommonMark inline whitespace (space U+0020 / tab U+0009).
 * markdown-it's reference/destination/title boundary skip uses `isSpace`, which
 * matches just those two code points; JS `trim()`/`\s` also strip U+00A0 (NBSP)
 * and other Unicode whitespace, so using them here would accept definitions
 * markdown-it rejects (e.g. `<>` followed by NBSP, or `""` followed by NBSP).
 * Line endings are already normalized to `\n` and handled by line splitting.
 */
function trimInlineSpaceTab(value: string): string {
  return value.replace(/^[ \t]+|[ \t]+$/g, '');
}

function isUnescapedBangBefore(text: string, bracketIdx: number): boolean {
  if (bracketIdx <= 0 || text[bracketIdx - 1] !== '!') return false;
  let backslashes = 0;
  for (let k = bracketIdx - 2; k >= 0 && text[k] === '\\'; k -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 0;
}

/** A blank line may contain horizontal whitespace before its second newline. */
function isMarkdownBlankLineBreak(text: string, newlineIdx: number): boolean {
  let next = newlineIdx + 1;
  while (next < text.length && (text[next] === ' ' || text[next] === '\t')) next += 1;
  return next < text.length && text[next] === '\n';
}

interface CodeSpanRead {
  readonly next: number;
  readonly newlines: number;
  readonly closed: boolean;
}

interface CodeSpanIndex {
  readonly read: (start: number) => CodeSpanRead;
}

/**
 * Pre-index backtick runs once. Finding an equal-length closing run is a binary
 * search, not another suffix scan; paragraph and newline behavior stays shared.
 */
function buildCodeSpanIndex(text: string): CodeSpanIndex {
  const runLengthAt = new Map<number, number>();
  const positionsByLength = new Map<number, number[]>();
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '`') {
      i += 1;
      continue;
    }
    let end = i + 1;
    while (end < text.length && text[end] === '`') end += 1;
    const run = end - i;
    // An escaped first backtick consumes only that character. Every remaining
    // suffix must retain its own remaining-run length for a subsequent opener;
    // closing candidates below still use the original full runs.
    for (let offset = 0; offset < run; offset += 1) {
      runLengthAt.set(i + offset, run - offset);
    }
    const positions = positionsByLength.get(run) ?? [];
    positions.push(i);
    positionsByLength.set(run, positions);
    i = end;
  }

  const blankBefore = new Uint32Array(text.length + 1);
  const newlineBefore = new Uint32Array(text.length + 1);
  for (let pos = 0; pos < text.length; pos += 1) {
    blankBefore[pos + 1] = blankBefore[pos] + (
      text[pos] === '\n' && isMarkdownBlankLineBreak(text, pos) ? 1 : 0
    );
    newlineBefore[pos + 1] = newlineBefore[pos] + (text[pos] === '\n' ? 1 : 0);
  }

  const read = (start: number): CodeSpanRead => {
    const run = runLengthAt.get(start) ?? 0;
    if (run === 0) return { next: start + 1, newlines: 0, closed: false };
    const positions = positionsByLength.get(run);
    if (!positions) return { next: start + run, newlines: 0, closed: false };
    let lo = 0;
    let hi = positions.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (positions[mid]! <= start) lo = mid + 1;
      else hi = mid;
    }
    if (lo >= positions.length) return { next: start + run, newlines: 0, closed: false };
    const closeStart = positions[lo]!;
    if (blankBefore[closeStart] !== blankBefore[start]) {
      return { next: start + run, newlines: 0, closed: false };
    }
    const next = closeStart + run;
    return { next, newlines: newlineBefore[next] - newlineBefore[start], closed: true };
  };
  return { read };
}

/** Start+1 of each closed inline code span at its occupied positions (0 = not code). */
function inlineCodeStartByPosition(text: string): Int32Array {
  const starts = new Int32Array(text.length);
  const codeSpans = buildCodeSpanIndex(text);
  let i = 0;
  while (i < text.length) {
    if (text[i] === '\\' && i + 1 < text.length && text[i + 1] !== '\n') {
      i += 2;
      continue;
    }
    if (text[i] !== '`') {
      i += 1;
      continue;
    }
    const span = codeSpans.read(i);
    if (span.closed) {
      for (let pos = i; pos < span.next; pos += 1) starts[pos] = i + 1;
    }
    i = span.next;
  }
  return starts;
}

/**
 * Matches a CommonMark link title (`"..."`, `'...'`, or `(...)`) starting with
 * `firstLineTrimmed` on `startLineIdx`, allowing non-blank continuation lines
 * and requiring only optional horizontal whitespace after the closing delimiter.
 *
 * Result kinds:
 * - `closed`: a title closed cleanly; `endLineIdx` is its 0-based closing line.
 * - `empty-title-garbage`: the closing delimiter is the first char after the
 *   opener (empty title) but non-whitespace follows on the same line, e.g. `""x`
 *   or `()x`. markdown-it parses an empty title as falsy and does not roll back,
 *   so trailing garbage invalidates the whole reference definition.
 * - `none`: unclosed, nested paren, blank continuation, or a non-empty title
 *   followed by garbage (markdown-it rolls that back to a title-less definition).
 */
type MultiLineTitleMatch =
  | { readonly kind: 'closed'; readonly endLineIdx: number }
  | { readonly kind: 'empty-title-garbage' }
  | { readonly kind: 'none' };

function matchMultiLineTitle(
  lines: readonly string[],
  startLineIdx: number,
  firstLineTrimmed: string,
): MultiLineTitleMatch {
  if (firstLineTrimmed.length === 0) return { kind: 'none' };
  const open = firstLineTrimmed[0];
  if (open !== '"' && open !== "'" && open !== '(') return { kind: 'none' };
  const close = open === '(' ? ')' : open;

  for (let lineIdx = startLineIdx; lineIdx < lines.length; lineIdx += 1) {
    const segment = lineIdx === startLineIdx ? firstLineTrimmed.slice(1) : (lines[lineIdx] ?? '');
    // CommonMark link titles cannot contain blank lines. A line holding only
    // Unicode whitespace such as NBSP is NOT blank to markdown-it (its isEmpty
    // only skips spaces/tabs via tShift), so use the ASCII inline trim here.
    if (lineIdx > startLineIdx && trimInlineSpaceTab(segment).length === 0) {
      return { kind: 'none' };
    }
    let pos = 0;
    while (pos < segment.length) {
      const ch = segment[pos];
      if (ch === '\\' && pos + 1 < segment.length) {
        pos += 2;
        continue;
      }
      if (open === '(' && ch === '(') {
        return { kind: 'none' };
      }
      if (ch === close) {
        const remainder = segment.slice(pos + 1);
        // Only space/tab count as harmless trailing whitespace; NBSP and other
        // Unicode whitespace are garbage to markdown-it here.
        if (trimInlineSpaceTab(remainder).length === 0) {
          return { kind: 'closed', endLineIdx: lineIdx };
        }
        if (lineIdx === startLineIdx && pos === 0) {
          return { kind: 'empty-title-garbage' };
        }
        return { kind: 'none' };
      }
      pos += 1;
    }
  }
  return { kind: 'none' };
}

function parseReferenceDefinitionHeader(
  text: string,
): { normalizedLabel: string; restStart: number } | null {
  let pos = 0;
  while (pos < text.length && pos < 3 && text[pos] === ' ') {
    pos += 1;
  }
  if (text[pos] !== '[') return null;
  const labelStart = pos + 1;
  let cursor = labelStart;
  while (cursor < text.length) {
    const ch = text[cursor];
    if (ch === '\\' && cursor + 1 < text.length) {
      cursor += 2;
      continue;
    }
    if (ch === '[') return null;
    if (ch === ']') break;
    cursor += 1;
  }
  if (text[cursor] !== ']' || text[cursor + 1] !== ':') return null;
  const rawLabel = text.slice(labelStart, cursor);
  if (rawLabel.length > 999) return null;
  const normalizedLabel = normalizeMarkdownLinkLabel(rawLabel);
  if (normalizedLabel.length === 0) return null;
  return { normalizedLabel, restStart: cursor + 2 };
}

type ParsedReferenceDestination =
  | { readonly kind: 'empty' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'target'; readonly rawTarget: string; readonly trailingAfterTarget: string };

function parseReferenceDestination(rawText: string): ParsedReferenceDestination {
  const trimmed = rawText.replace(/^[ \t]+/, '');
  if (trimmed.length === 0) {
    return { kind: 'empty' };
  }

  let target = '';
  let after = '';

  if (trimmed[0] === '<') {
    let pos = 1;
    while (pos < trimmed.length && trimmed[pos] !== '>') {
      const ch = trimmed[pos];
      if (ch === '\\' && pos + 1 < trimmed.length) {
        pos += 2;
        continue;
      }
      if (ch === '<') {
        return { kind: 'invalid' };
      }
      pos += 1;
    }
    if (pos >= trimmed.length || trimmed[pos] !== '>') {
      return { kind: 'invalid' };
    }
    target = trimmed.slice(1, pos).trim();
    after = trimmed.slice(pos + 1);
    if (target.length === 0) {
      return { kind: 'target', rawTarget: '', trailingAfterTarget: after };
    }
  } else {
    let pos = 0;
    let parenDepth = 0;
    while (pos < trimmed.length) {
      const ch = trimmed[pos]!;
      if (ch === ' ' || ch === '\t') break;
      const code = ch.charCodeAt(0);
      if (code < 0x20 || code === 0x7f) {
        return { kind: 'invalid' };
      }
      if (ch === '\\' && pos + 1 < trimmed.length) {
        // markdown-it parseLinkDestination: a backslash before a literal space ends the target.
        if (trimmed[pos + 1] === ' ') break;
        pos += 2;
        continue;
      }
      if (ch === '(') {
        parenDepth += 1;
        if (parenDepth > 32) return { kind: 'invalid' };
        pos += 1;
        continue;
      }
      if (ch === ')') {
        if (parenDepth === 0) return { kind: 'invalid' };
        parenDepth -= 1;
        pos += 1;
        continue;
      }
      pos += 1;
    }
    if (parenDepth !== 0 || pos === 0) {
      return { kind: 'invalid' };
    }
    target = trimmed.slice(0, pos).trim();
    after = trimmed.slice(pos);
  }

  return { kind: 'target', rawTarget: target, trailingAfterTarget: after };
}

interface ParsedReferenceDefinitions {
  readonly definitions: readonly ReferenceLinkDefinition[];
  readonly byLabel: ReadonlyMap<string, ReferenceLinkDefinition>;
  readonly definitionLineIndices: ReadonlySet<number>;
}

function parseReferenceDefinitionParagraph(
  strippedMarkdown: string,
  isReferenceBlock: boolean,
): ParsedReferenceDefinitions {
  const lines = strippedMarkdown.split('\n');
  // In a confirmed definition, backticks in the label and title are literal.
  // Only the fallback paragraph scan can start inside an inline code span.
  const codeStarts = isReferenceBlock ? null : inlineCodeStartByPosition(strippedMarkdown);
  const lineOffsets: number[] = [];
  let nextLineOffset = 0;
  for (const line of lines) {
    lineOffsets.push(nextLineOffset);
    nextLineOffset += line.length + 1;
  }
  const isContinuingCode = (lineIdx: number, charIdx: number): boolean => {
    const lineOffset = lineOffsets[lineIdx] ?? 0;
    const start = codeStarts?.[lineOffset + charIdx] ?? 0;
    return start > 0 && start - 1 < lineOffset;
  };
  const definitions: ReferenceLinkDefinition[] = [];
  const byLabel = new Map<string, ReferenceLinkDefinition>();
  const definitionLineIndices = new Set<number>();

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx] ?? '';
    let leadingSpaces = 0;
    while (leadingSpaces < line.length && leadingSpaces < 3 && line[leadingSpaces] === ' ') {
      leadingSpaces += 1;
    }
    if (line[leadingSpaces] === '[' && isContinuingCode(idx, leadingSpaces)) continue;
    // Only markdown-it can establish that a label spans lines. Extending the
    // legacy paragraph scan would turn ordinary continuation text into links.
    const header = parseReferenceDefinitionHeader(isReferenceBlock && idx === 0 ? strippedMarkdown : line);
    if (!header) continue;

    // The destination starts after ]: or on the following line. Keep idx at
    // the opening bracket for diagnostics and masking the whole definition.
    const restOffset = lineOffsets[idx]! + header.restStart;
    let destIdx = idx;
    while (destIdx + 1 < lines.length && lineOffsets[destIdx + 1]! <= restOffset) destIdx += 1;
    const restStart = restOffset - lineOffsets[destIdx]!;
    const rest = lines[destIdx]!.slice(restStart);
    const destLeading = rest.search(/\S/);
    if (destLeading >= 0 && isContinuingCode(destIdx, restStart + destLeading)) continue;
    let dest = parseReferenceDestination(rest);

    if (dest.kind === 'empty') {
      const nextIdx = destIdx + 1;
      if (nextIdx >= lines.length) continue;
      const nextLine = lines[nextIdx] ?? '';
      const nextDestination = nextLine.search(/\S/);
      if (nextDestination >= 0 && isContinuingCode(nextIdx, nextDestination)) continue;
      // CommonMark multi-line definition: destination must be on the
      // immediately following non-blank line and must not itself be another
      // `[other]: ...` definition. A line holding only Unicode whitespace such
      // as NBSP is non-blank to markdown-it (its empty-line test is space/tab
      // based), so use the ASCII inline trim here too.
      if (trimInlineSpaceTab(nextLine).length === 0 || parseReferenceDefinitionHeader(nextLine) !== null) {
        continue;
      }
      dest = parseReferenceDestination(nextLine);
      if (dest.kind !== 'target') continue;
      destIdx = nextIdx;
    } else if (dest.kind !== 'target') {
      continue;
    }

    let consumedTo = destIdx;
    const trailingTrimmed = trimInlineSpaceTab(dest.trailingAfterTarget);
    if (trailingTrimmed.length > 0) {
      // Title started on the same line as the destination (single-line or multi-line).
      // CommonMark requires separating whitespace before a same-line title, but
      // markdown-it@14.3.0 accepts a spaceless opening delimiter right after an
      // angle-bracket destination when the closing delimiter lands on a later
      // line (`endLineIdx > destIdx`). Single-line spaceless titles (e.g.
      // `<foo>"a"`, `<foo>""`, `<>""x`) and titles with trailing junk remain rejected.
      const hasSpaceBeforeTitle =
        dest.trailingAfterTarget[0] === ' ' || dest.trailingAfterTarget[0] === '\t';
      const titleMatch = matchMultiLineTitle(lines, destIdx, trailingTrimmed);
      if (
        titleMatch.kind !== 'closed'
        || (!hasSpaceBeforeTitle && titleMatch.endLineIdx === destIdx)
      ) {
        continue;
      }
      consumedTo = titleMatch.endLineIdx;
    } else if (destIdx + 1 < lines.length) {
      // Optional standalone title (single-line or multi-line) starting on the next line.
      const maybeTitleLine = trimInlineSpaceTab(lines[destIdx + 1] ?? '');
      if (maybeTitleLine.length > 0) {
        const titleMatch = matchMultiLineTitle(lines, destIdx + 1, maybeTitleLine);
        if (titleMatch.kind === 'closed') {
          consumedTo = titleMatch.endLineIdx;
        } else if (titleMatch.kind === 'empty-title-garbage') {
          // Empty title with trailing garbage (`""x`, `()x`) invalidates the
          // definition under markdown-it; drop it instead of accepting a
          // title-less target. Non-empty-title garbage (`"a"x`) is `none` and
          // falls through to a title-less definition with the line left as prose.
          continue;
        }
      }
    }

    const def: ReferenceLinkDefinition = {
      label: header.normalizedLabel,
      rawTarget: dest.rawTarget,
      line: idx + 1,
    };
    definitions.push(def);
    // CommonMark: first definition wins when duplicate labels exist.
    if (!byLabel.has(header.normalizedLabel)) {
      byLabel.set(header.normalizedLabel, def);
    }
    for (let lineIdx = idx; lineIdx <= consumedTo; lineIdx += 1) {
      definitionLineIndices.add(lineIdx);
    }
    idx = consumedTo;
  }

  return { definitions, byLabel, definitionLineIndices };
}

/** Strip code and discover definitions with CommonMark container boundaries. */
function prepareMarkdownLinkScan(markdown: string): {
  stripped: string;
  parsedDefs: ParsedReferenceDefinitions;
} {
  const source = markdown.replace(/\r\n?/g, '\n');
  const tokens: ReturnType<MarkdownIt['parse']> = [];
  markdownBlocks.block.parse(source, markdownBlocks, {}, tokens);
  const lines = source.split('\n');
  const definitions: ReferenceLinkDefinition[] = [];
  const byLabel = new Map<string, ReferenceLinkDefinition>();
  const definitionLineIndices = new Set<number>();

  // Flat token stream with block open/close markers; track whether the current
  // token sits inside a blockquote or list item. Container paragraphs are only
  // trusted via the strict `wiki_reference` signal below: a `[label]: target`
  // line that continues an existing container paragraph is prose under
  // CommonMark (a reference definition cannot interrupt a paragraph), and the
  // lenient legacy paragraph scan must not manufacture a definition there.
  // At top level the same lenient scan is retained for historical fixtures.
  let containerDepth = 0;

  for (let idx = 0; idx < tokens.length; idx += 1) {
    const token = tokens[idx]!;
    if (token.type === 'blockquote_open' || token.type === 'list_item_open') {
      containerDepth += 1;
    } else if (token.type === 'blockquote_close' || token.type === 'list_item_close') {
      containerDepth -= 1;
    }
    if (!token.map) continue;
    const [start, end] = token.map;
    if (token.type === 'fence' || token.type === 'code_block') {
      for (let line = start; line < end; line += 1) lines[line] = '';
    } else if (token.type === 'wiki_reference'
      || (token.type === 'inline'
        && containerDepth === 0
        && tokens[idx - 1]?.type === 'paragraph_open')) {
      // Paragraph content has quote/list prefixes removed. Parse each paragraph
      // separately so a destination/title cannot leak into a sibling list item.
      // A tab right after a blockquote marker is accounted for via tShift by
      // markdown-it's reference rule but left in getLines() output, so the
      // captured first line can still begin with a tab. Remove that leading
      // horizontal whitespace; this never changes the number of lines and thus
      // keeps the source-line offset below valid.
      const content = token.content.replace(/^[ \t]+/, '');
      const parsed = parseReferenceDefinitionParagraph(content, token.type === 'wiki_reference');
      for (const definition of parsed.definitions) {
        const located = { ...definition, line: definition.line + start };
        definitions.push(located);
        if (!byLabel.has(located.label)) byLabel.set(located.label, located);
      }
      for (const line of parsed.definitionLineIndices) definitionLineIndices.add(line + start);
    }
  }

  return { stripped: lines.join('\n'), parsedDefs: { definitions, byLabel, definitionLineIndices } };
}

function maskDefinitionLinesPreserveLines(
  strippedMarkdown: string,
  definitionLineIndices: ReadonlySet<number>,
): string {
  if (definitionLineIndices.size === 0) return strippedMarkdown;
  return strippedMarkdown
    .split('\n')
    .map((lineText, idx) => (definitionLineIndices.has(idx) ? '' : lineText))
    .join('\n');
}

function scanMarkdownLinks(
  text: string,
  refDefs?: ReadonlyMap<string, ReferenceLinkDefinition>,
  stopOnFirstNonImageLink = false,
): ExtractedMarkdownLink[] {
  const links: ExtractedMarkdownLink[] = [];
  const len = text.length;
  const codeSpans = buildCodeSpanIndex(text);
  let i = 0;
  let line = 1;

  const advance = (count: number): void => {
    for (let k = 0; k < count && i < len; k += 1) {
      if (text[i] === '\n') line += 1;
      i += 1;
    }
  };

  const skipCodeSpan = (start: number): { next: number; newlines: number } => codeSpans.read(start);

  while (i < len) {
    const ch = text[i];

    if (ch === '\\' && i + 1 < len && text[i + 1] !== '\n') {
      advance(2);
      continue;
    }

    if (ch === '`') {
      const skipped = skipCodeSpan(i);
      line += skipped.newlines;
      i = skipped.next;
      continue;
    }

    if (ch === '[') {
      const isImage = isUnescapedBangBefore(text, i);
      const startLine = line;
      let cursor = i + 1;
      let depth = 1;
      let maxDepth = 1;
      let labelNewlines = 0;
      let aborted = false;

      while (cursor < len && depth > 0) {
        const c = text[cursor];
        if (c === '\\' && cursor + 1 < len && text[cursor + 1] !== '\n') {
          cursor += 2;
          continue;
        }
        if (c === '`') {
          const skipped = skipCodeSpan(cursor);
          labelNewlines += skipped.newlines;
          cursor = skipped.next;
          continue;
        }
        if (c === '\n') {
          if (isMarkdownBlankLineBreak(text, cursor)) {
            aborted = true;
            break;
          }
          labelNewlines += 1;
          cursor += 1;
          continue;
        }
        if (c === '[') {
          depth += 1;
          if (depth > maxDepth) maxDepth = depth;
        } else if (c === ']') {
          depth -= 1;
        }
        cursor += 1;
      }

      if (!aborted && depth === 0) {
        if (maxDepth > MAX_MARKDOWN_LINK_NESTING) {
          // Fail closed instead of exhausting the JS call stack. Both Gate 2 and
          // Gate 3 treat this marker as an invalid target and return a report.
          return [{ rawTarget: '', line: startLine, isImage: false }];
        }
        const inspectNestedLabel = (): {
          hasNonImageLink: boolean;
          nestedEntries: ExtractedMarkdownLink[];
        } => {
          if (maxDepth <= 1) return { hasNonImageLink: false, nestedEntries: [] };
          const labelInner = text.slice(i + 1, cursor - 1);
          const nested = scanMarkdownLinks(labelInner, refDefs, false);
          return {
            hasNonImageLink: !isImage && nested.some((entry) => !entry.isImage),
            nestedEntries: nested.map((entry) => ({
              rawTarget: entry.rawTarget,
              line: startLine + entry.line - 1,
              isImage: isImage ? true : entry.isImage,
            })),
          };
        };

        if (cursor < len && text[cursor] === '(') {
          let destCursor = cursor + 1;
          while (
            destCursor < len &&
            (text[destCursor] === ' ' || text[destCursor] === '\t')
          ) {
            destCursor += 1;
          }

          let rawTarget = '';
          let closed = false;

          if (destCursor < len && text[destCursor] === '<') {
            destCursor += 1;
            const targetStart = destCursor;
            while (destCursor < len && text[destCursor] !== '>' && text[destCursor] !== '\n') {
              if (text[destCursor] === '\\' && destCursor + 1 < len) {
                destCursor += 2;
                continue;
              }
              destCursor += 1;
            }
            if (destCursor < len && text[destCursor] === '>') {
              rawTarget = text.slice(targetStart, destCursor);
              destCursor += 1;
              while (destCursor < len && text[destCursor] !== ')' && text[destCursor] !== '\n') {
                destCursor += 1;
              }
              if (destCursor < len && text[destCursor] === ')') {
                closed = true;
                destCursor += 1;
              }
            }
          } else {
            const targetStart = destCursor;
            let parenDepth = 0;
            while (destCursor < len) {
              const dc = text[destCursor];
              if (dc === '\\' && destCursor + 1 < len && text[destCursor + 1] !== '\n') {
                destCursor += 2;
                continue;
              }
              if (dc === '\n') {
                break;
              }
              if (dc === '(') {
                parenDepth += 1;
                destCursor += 1;
                continue;
              }
              if (dc === ')') {
                if (parenDepth === 0) {
                  rawTarget = text.slice(targetStart, destCursor);
                  closed = true;
                  destCursor += 1;
                  break;
                }
                parenDepth -= 1;
                destCursor += 1;
                continue;
              }
              if (dc === ' ' || dc === '\t') {
                rawTarget = text.slice(targetStart, destCursor);
                // Skip optional title up to closing ')' on the same line.
                while (destCursor < len && text[destCursor] !== ')' && text[destCursor] !== '\n') {
                  if (text[destCursor] === '\\' && destCursor + 1 < len) {
                    destCursor += 2;
                    continue;
                  }
                  destCursor += 1;
                }
                if (destCursor < len && text[destCursor] === ')') {
                  closed = true;
                  destCursor += 1;
                }
                break;
              }
              destCursor += 1;
            }
          }

          if (closed) {
            const nested = inspectNestedLabel();
            if (!nested.hasNonImageLink) {
              const emitted: ExtractedMarkdownLink = {
                rawTarget: rawTarget.trim(),
                line: startLine,
                isImage,
              };
              links.push(emitted);
              if (!stopOnFirstNonImageLink && nested.nestedEntries.length > 0) {
                links.push(...nested.nestedEntries);
              }
              if (stopOnFirstNonImageLink && !isImage) {
                return links;
              }
              line += labelNewlines;
              i = destCursor;
              continue;
            }
            // The outer inline link is invalid when its label contains a real
            // non-image link. Consume the nested results already computed and
            // resume at the outer closing bracket instead of rescanning every
            // nested prefix from the main loop (which was exponential).
            links.push(...nested.nestedEntries);
            if (stopOnFirstNonImageLink && nested.nestedEntries.some(entry => !entry.isImage)) {
              return links;
            }
            line += labelNewlines;
            i = cursor;
            continue;
          }
        } else if (refDefs && refDefs.size > 0) {
          if (cursor < len && text[cursor] === '[') {
            // Full `[text][id]` or collapsed `[id][]` reference link.
            let refCursor = cursor + 1;
            let refNewlines = 0;
            let refValid = false;
            while (refCursor < len) {
              const rc = text[refCursor];
              if (rc === '\\' && refCursor + 1 < len && text[refCursor + 1] !== '\n') {
                refCursor += 2;
                continue;
              }
              if (rc === '[') break;
              if (rc === '\n') {
                if (isMarkdownBlankLineBreak(text, refCursor)) break;
                refNewlines += 1;
                refCursor += 1;
                continue;
              }
              if (rc === ']') {
                refValid = true;
                break;
              }
              refCursor += 1;
            }
            if (refValid) {
              const rawRef = text.slice(cursor + 1, refCursor);
              if (rawRef.length === 0) {
                if (maxDepth === 1) {
                  const norm = normalizeMarkdownLinkLabel(text.slice(i + 1, cursor - 1));
                  const def = norm ? refDefs.get(norm) : undefined;
                  if (def) {
                    links.push({
                      rawTarget: def.rawTarget,
                      line: startLine,
                      isImage,
                    });
                    if (stopOnFirstNonImageLink && !isImage) {
                      return links;
                    }
                    line += labelNewlines;
                    i = refCursor + 1;
                    continue;
                  }
                }
              } else {
                const norm = normalizeMarkdownLinkLabel(rawRef);
                const def = norm ? refDefs.get(norm) : undefined;
                // Per CommonMark, links cannot contain links (inner link wins).
                // The nested branch below consumes those already-computed inner
                // results without recursively rescanning the same suffix.
                if (def) {
                  const nested = inspectNestedLabel();
                  if (!nested.hasNonImageLink) {
                    links.push({
                      rawTarget: def.rawTarget,
                      line: startLine,
                      isImage,
                    });
                    if (!stopOnFirstNonImageLink && nested.nestedEntries.length > 0) {
                      links.push(...nested.nestedEntries);
                    }
                    if (stopOnFirstNonImageLink && !isImage) {
                      return links;
                    }
                    line += labelNewlines + refNewlines;
                    i = refCursor + 1;
                    continue;
                  }
                  // Keep the inner-link-wins result, but leave the second label
                  // for normal scanning: after the invalid outer construct it
                  // may itself be a shortcut reference.
                  links.push(...nested.nestedEntries);
                  if (stopOnFirstNonImageLink && nested.nestedEntries.some(entry => !entry.isImage)) {
                    return links;
                  }
                  line += labelNewlines;
                  i = cursor;
                  continue;
                }
              }
            }
          } else if (
            maxDepth === 1 &&
            (cursor >= len || (text[cursor] !== '(' && text[cursor] !== '['))
          ) {
            // Shortcut reference link `[id]` not followed by `(` or `[`.
            // Reference definition lines are masked out beforehand via
            // `definitionLineIndices`, so prose like `- [Link Format]: summary`
            // resolves cleanly per CommonMark.
            const norm = normalizeMarkdownLinkLabel(text.slice(i + 1, cursor - 1));
            const def = norm ? refDefs.get(norm) : undefined;
            if (def) {
              links.push({
                rawTarget: def.rawTarget,
                line: startLine,
                isImage,
              });
              if (stopOnFirstNonImageLink && !isImage) {
                return links;
              }
              line += labelNewlines;
              i = cursor;
              continue;
            }
          }
        }
      }
    }

    advance(1);
  }

  return links;
}

/**
 * Linear-time inline Markdown link extractor that ignores fenced code blocks,
 * reference definition lines (including their titles), inline code spans, and
 * escaped brackets.
 */
export function extractMarkdownLinks(markdown: string): ExtractedMarkdownLink[] {
  const { stripped, parsedDefs } = prepareMarkdownLinkScan(markdown);
  const maskedText = maskDefinitionLinesPreserveLines(stripped, parsedDefs.definitionLineIndices);
  return scanMarkdownLinks(maskedText);
}

/**
 * Extracts inline links and resolved reference-style link uses (full `[text][id]`,
 * collapsed `[id][]`, and shortcut `[id]`) against fence-aware reference
 * definitions in the same document, preserving exact 1-based line numbers.
 */
export function extractResolvedMarkdownLinks(markdown: string): ExtractedMarkdownLink[] {
  const { stripped, parsedDefs } = prepareMarkdownLinkScan(markdown);
  const maskedText = maskDefinitionLinesPreserveLines(stripped, parsedDefs.definitionLineIndices);
  return scanMarkdownLinks(
    maskedText,
    parsedDefs.byLabel.size > 0 ? parsedDefs.byLabel : undefined,
  );
}

interface DiscoveredFile {
  readonly absPath: string;
  readonly relPath: string;
}

/**
 * Extracts reference-style link DEFINITIONS (`[label]: target ["title"]`,
 * single-line and CommonMark multi-line) outside fenced code blocks so Gate 3
 * validates all definition targets with exact 1-based line numbers.
 */
export function extractReferenceDefinitionLinks(markdown: string): ExtractedMarkdownLink[] {
  const { parsedDefs: { definitions } } = prepareMarkdownLinkScan(markdown);
  return definitions.map((def) => ({
    rawTarget: def.rawTarget,
    line: def.line,
    isImage: false,
  }));
}

interface WalkOutcome {
  readonly files: DiscoveredFile[];
  readonly symlinkErrors: string[];
  readonly symlinkIssueDetails: WikiLintIssueDetail[];
}

function walkMarkdownFiles(rootDir: string, canonicalRoot: string): WalkOutcome {
  const files: DiscoveredFile[] = [];
  const symlinkErrors: string[] = [];
  const symlinkIssueDetails: WikiLintIssueDetail[] = [];
  const visitedDirs = new Set<string>([canonicalRoot]);

  const pushWalkIssue = (message: string, code: string, file?: string): void => {
    symlinkErrors.push(message);
    symlinkIssueDetails.push({ ...(file ? { file } : {}), code, message });
  };

  const visit = (currentDir: string): void => {
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
        compareAscii(a.name, b.name),
      );
    } catch (err) {
      const relDir = toPosix(relative(canonicalRoot, currentDir)) || '.';
      const detail = err instanceof Error ? err.message : String(err);
      pushWalkIssue(
        `Gate 1: unable to read wiki directory (${relDir}): ${detail}`,
        'gate_1',
        relDir === '.' ? undefined : relDir,
      );
      return;
    }
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const absPath = join(currentDir, entry.name);
      const relPath = toPosix(relative(canonicalRoot, absPath));
      if (entry.isSymbolicLink()) {
        pushWalkIssue(`Gate 3: symlink is not allowed inside wiki: ${relPath}`, 'gate_3', relPath);
        continue;
      }
      if (entry.isDirectory()) {
        let realChild: string;
        try {
          realChild = realpathSync(absPath);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          pushWalkIssue(`Gate 3: unable to resolve wiki directory (${relPath}): ${detail}`, 'gate_3', relPath);
          continue;
        }
        if (!isPathInsideRoot(realChild, canonicalRoot)) {
          pushWalkIssue(`Gate 3: directory resolves outside wiki root: ${relPath}`, 'gate_3', relPath);
          continue;
        }
        if (!visitedDirs.has(realChild)) {
          visitedDirs.add(realChild);
          visit(absPath);
        }
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        files.push({ absPath, relPath });
      }
    }
  };

  visit(rootDir);
  files.sort((a, b) => compareAscii(a.relPath, b.relPath));
  return { files, symlinkErrors, symlinkIssueDetails };
}

function getFormalPageExpectedType(relPath: string): WikiPageType | undefined {
  const slashIdx = relPath.indexOf('/');
  if (slashIdx <= 0) return undefined;
  const topDir = relPath.slice(0, slashIdx);
  return WIKI_DIR_TO_PAGE_TYPE[topDir];
}

function classifyLinkTarget(
  rawTarget: string,
): { kind: 'ignore' } | { kind: 'relative'; path: string } {
  const trimmed = rawTarget.trim();
  if (trimmed.length === 0) {
    return { kind: 'relative', path: '' };
  }
  if (trimmed.startsWith('#')) {
    return { kind: 'ignore' };
  }
  if (EXTERNAL_URL_RE.test(trimmed)) {
    return { kind: 'ignore' };
  }
  const withoutFragment = trimmed.split('#')[0] ?? '';
  const withoutQuery = withoutFragment.split('?')[0] ?? '';
  if (withoutQuery.length === 0) {
    return { kind: 'ignore' };
  }
  let decoded = withoutQuery;
  try {
    decoded = decodeURIComponent(withoutQuery);
  } catch {
    decoded = withoutQuery;
  }
  return { kind: 'relative', path: decoded };
}

/**
 * Deterministic 5-gate zero-tolerance Compiled Wiki linter:
 * - Gate 1: Frontmatter schema on formal pages + `index.md` <= 200 lines + `inbox/*.md` (except README.md) <= 50 lines
 * - Gate 2: Exact bijection between formal `.md` pages and relative Markdown links in `index.md`
 * - Gate 3: Zero broken/escaping relative Markdown links in EVERY markdown file (index/SCHEMA/formal/log/inbox) and zero symlinks inside wiki
 * - Gate 4: Zero secret leaks across ALL `.md` files (including `inbox/`)
 * - Gate 5: Zero raw private IM identifiers across ALL `.md` files (when `strictPrivacy !== false`)
 */
function isNonEmptySingleLineString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !CONTROL_CHAR_RE.test(value);
}

function isSameWikiRelPath(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (a === b) return true;
  if (platform === 'darwin' || platform === 'win32') {
    return a.toLowerCase() === b.toLowerCase();
  }
  return false;
}

/**
 * Extracts valid optional v2 frontmatter metadata from a parsed YAML mapping so
 * writers (e.g. `bot-memory` manual updates, auto-compilers, and proposal approval)
 * can round-trip v2 fields losslessly without altering v1 pages.
 */
export function extractWikiFrontmatterV2Fields(
  fm: Record<string, unknown> | undefined,
): WikiFrontmatterV2Fields {
  if (!fm) return {};
  const out: WikiFrontmatterV2Fields = {};

  if (Array.isArray(fm.aliases)) {
    const seen = new Set<string>();
    const aliases: string[] = [];
    for (const entry of fm.aliases) {
      if (!isNonEmptySingleLineString(entry)) continue;
      const trimmed = entry.trim();
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      aliases.push(trimmed);
    }
    if (aliases.length > 0) out.aliases = aliases;
  }

  if (
    typeof fm.status === 'string' &&
    (WIKI_PAGE_STATUSES as readonly string[]).includes(fm.status)
  ) {
    out.status = fm.status as WikiPageStatus;
  }

  if (out.status === 'superseded' && isNonEmptySingleLineString(fm.superseded_by)) {
    out.superseded_by = fm.superseded_by.trim();
  }

  if (Array.isArray(fm.assumptions)) {
    const assumptions = fm.assumptions
      .filter(isNonEmptySingleLineString)
      .map((entry) => entry.trim());
    if (assumptions.length > 0) out.assumptions = assumptions;
  }

  if (typeof fm.review_after === 'string' && isValidCalendarIsoDate(fm.review_after.trim())) {
    out.review_after = fm.review_after.trim();
  }

  if (Array.isArray(fm.owners)) {
    const owners = fm.owners
      .filter(isNonEmptySingleLineString)
      .map((entry) => entry.trim());
    if (owners.length > 0) out.owners = owners;
  }

  if (isNonEmptySingleLineString(fm.scope)) {
    out.scope = fm.scope.trim();
  }

  return out;
}

function formatUtcIsoDate(date: Date): string {
  const year = String(date.getUTCFullYear()).padStart(4, '0');
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

interface ParsedV2PageMeta {
  readonly relPath: string;
  readonly status?: WikiPageStatus;
  readonly supersededByRel?: string;
  readonly aliases: ReadonlyArray<{ readonly raw: string; readonly key: string }>;
  readonly reviewAfter?: string;
}

function validateOptionalV2Frontmatter(
  fm: Record<string, unknown>,
  pageRelPath: string,
  canonicalRoot: string,
  platform: NodeJS.Platform,
  pushError: (message: string, code: string, file?: string) => void,
): ParsedV2PageMeta {
  const aliases: Array<{ raw: string; key: string }> = [];
  if (fm.aliases !== undefined) {
    if (!Array.isArray(fm.aliases) || !fm.aliases.every(isNonEmptySingleLineString)) {
      pushError(
        `Gate 1: ${pageRelPath}: optional frontmatter "aliases" must be an array of non-empty single-line strings`,
        'gate_1',
        pageRelPath,
      );
    } else {
      const seen = new Set<string>();
      for (const alias of fm.aliases) {
        const trimmed = alias.trim();
        const key = sanitizeWikiSingleLine(trimmed).toLowerCase();
        if (seen.has(key)) {
          pushError(
            `Gate 1: ${pageRelPath}: duplicate frontmatter alias "${trimmed}"`,
            'gate_1',
            pageRelPath,
          );
          break;
        }
        seen.add(key);
        aliases.push({ raw: trimmed, key });
      }
    }
  }

  let status: WikiPageStatus | undefined = 'active';
  if (fm.status !== undefined) {
    if (
      typeof fm.status !== 'string' ||
      !(WIKI_PAGE_STATUSES as readonly string[]).includes(fm.status)
    ) {
      status = undefined;
      pushError(
        `Gate 1: ${pageRelPath}: optional frontmatter "status" must be one of ${WIKI_PAGE_STATUSES.join(', ')} (got ${JSON.stringify(fm.status)})`,
        'gate_1',
        pageRelPath,
      );
    } else {
      status = fm.status as WikiPageStatus;
    }
  }

  let supersededByRel: string | undefined;
  if (fm.superseded_by !== undefined) {
    if (fm.status !== 'superseded') {
      pushError(
        `Gate 1: ${pageRelPath}: frontmatter "superseded_by" is only valid when "status" is "superseded"`,
        'gate_1',
        pageRelPath,
      );
    }
    if (!isNonEmptySingleLineString(fm.superseded_by)) {
      pushError(
        `Gate 1: ${pageRelPath}: optional frontmatter "superseded_by" must be a non-empty relative markdown path`,
        'gate_1',
        pageRelPath,
      );
    } else {
      const rawTarget = fm.superseded_by.trim();
      const hasInvalidSyntax =
        rawTarget.startsWith('/') ||
        rawTarget.includes('\\') ||
        WINDOWS_DRIVE_RE.test(rawTarget) ||
        URI_SCHEME_RE.test(rawTarget) ||
        rawTarget.includes('#') ||
        rawTarget.includes('?') ||
        rawTarget.split('/').some((segment) => segment === '..') ||
        !rawTarget.toLowerCase().endsWith('.md');
      if (hasInvalidSyntax) {
        pushError(
          `Gate 1: ${pageRelPath}: frontmatter "superseded_by" must be a safe wiki-root-relative .md path (got ${JSON.stringify(fm.superseded_by)})`,
          'gate_1',
          pageRelPath,
        );
      } else {
        const resolvedTarget = resolve(canonicalRoot, rawTarget);
        if (!isPathInsideRoot(resolvedTarget, canonicalRoot)) {
          pushError(
            `Gate 1: ${pageRelPath}: frontmatter "superseded_by" escapes wiki root (${JSON.stringify(fm.superseded_by)})`,
            'gate_1',
            pageRelPath,
          );
        } else {
          const normalizedRel = toPosix(relative(canonicalRoot, resolvedTarget));
          if (isSameWikiRelPath(normalizedRel, pageRelPath, platform)) {
            pushError(
              `Gate 1: ${pageRelPath}: frontmatter "superseded_by" cannot reference itself`,
              'gate_1',
              pageRelPath,
            );
          } else if (fm.status === 'superseded') {
            supersededByRel = normalizedRel;
          }
        }
      }
    }
  } else if (fm.status === 'superseded') {
    pushError(
      `Gate 1: ${pageRelPath}: frontmatter "status: superseded" requires "superseded_by"`,
      'gate_1',
      pageRelPath,
    );
  }

  if (fm.assumptions !== undefined) {
    if (!Array.isArray(fm.assumptions) || !fm.assumptions.every(isNonEmptySingleLineString)) {
      pushError(
        `Gate 1: ${pageRelPath}: optional frontmatter "assumptions" must be an array of non-empty single-line strings`,
        'gate_1',
        pageRelPath,
      );
    }
  }

  let reviewAfter: string | undefined;
  if (fm.review_after !== undefined) {
    if (typeof fm.review_after !== 'string' || !isValidCalendarIsoDate(fm.review_after.trim())) {
      pushError(
        `Gate 1: ${pageRelPath}: optional frontmatter "review_after" must be a valid YYYY-MM-DD date`,
        'gate_1',
        pageRelPath,
      );
    } else {
      reviewAfter = fm.review_after.trim();
    }
  }

  if (fm.owners !== undefined) {
    if (!Array.isArray(fm.owners) || !fm.owners.every(isNonEmptySingleLineString)) {
      pushError(
        `Gate 1: ${pageRelPath}: optional frontmatter "owners" must be an array of non-empty single-line strings`,
        'gate_1',
        pageRelPath,
      );
    }
  }

  if (fm.scope !== undefined) {
    if (!isNonEmptySingleLineString(fm.scope)) {
      pushError(
        `Gate 1: ${pageRelPath}: optional frontmatter "scope" must be a non-empty single-line string`,
        'gate_1',
        pageRelPath,
      );
    }
  }

  return {
    relPath: pageRelPath,
    status,
    ...(supersededByRel !== undefined ? { supersededByRel } : {}),
    aliases,
    ...(reviewAfter !== undefined ? { reviewAfter } : {}),
  };
}

function validateCrossPageV2Lifecycle(
  metas: readonly ParsedV2PageMeta[],
  formalPageSet: ReadonlySet<string>,
  todayIso: string,
  pushError: (message: string, code: string, file?: string) => void,
  warnings: string[],
): void {
  const metaByRel = new Map<string, ParsedV2PageMeta>();
  for (const meta of metas) {
    metaByRel.set(meta.relPath, meta);
  }

  const activeAliasOwner = new Map<string, { relPath: string; raw: string }>();
  for (const meta of metas) {
    if (meta.supersededByRel !== undefined) {
      if (!formalPageSet.has(meta.supersededByRel)) {
        pushError(
          `Gate 1: ${meta.relPath}: frontmatter "superseded_by" target is not an existing formal page: ${meta.supersededByRel}`,
          'gate_1',
          meta.relPath,
        );
      } else {
        const targetMeta = metaByRel.get(meta.supersededByRel);
        if (targetMeta?.status === 'deprecated') {
          warnings.push(
            `Gate 1: ${meta.relPath}: frontmatter "superseded_by" points to deprecated page ${meta.supersededByRel}`,
          );
        }

        // Walk the supersession chain from this page to detect cycles deterministically.
        const path: string[] = [meta.relPath];
        const indexByNode = new Map<string, number>([[meta.relPath, 0]]);
        let cursor: string | undefined = meta.supersededByRel;
        while (cursor !== undefined) {
          const cycleStart = indexByNode.get(cursor);
          if (cycleStart !== undefined) {
            const chain = [...path.slice(cycleStart), cursor].join(' -> ');
            pushError(
              `Gate 1: ${meta.relPath}: frontmatter "superseded_by" forms a cycle: ${chain}`,
              'gate_1',
              meta.relPath,
            );
            break;
          }
          indexByNode.set(cursor, path.length);
          path.push(cursor);
          cursor = metaByRel.get(cursor)?.supersededByRel;
        }
      }
    }

    if (meta.status === 'active') {
      for (const alias of meta.aliases) {
        const existing = activeAliasOwner.get(alias.key);
        if (existing) {
          pushError(
            `Gate 1: ${meta.relPath}: active frontmatter alias "${alias.raw}" conflicts with ${existing.relPath}`,
            'gate_1',
            meta.relPath,
          );
        } else {
          activeAliasOwner.set(alias.key, { relPath: meta.relPath, raw: alias.raw });
        }
      }

      if (meta.reviewAfter !== undefined && meta.reviewAfter < todayIso) {
        warnings.push(
          `Gate 1: ${meta.relPath}: active page passed review_after date (${meta.reviewAfter} < ${todayIso}); verify assumptions`,
        );
      }
    }
  }
}

function readWikiFileWithLimit(
  absPath: string,
  maxFileBytes: number,
): { ok: true; content: string } | { ok: false; reason: 'too_large' | 'unreadable' } {
  let fd: number;
  try {
    fd = openSync(
      absPath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'unreadable' };
    if (st.size > maxFileBytes) return { ok: false, reason: 'too_large' };
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(64 * 1024, maxFileBytes + 1);
    const scratch = Buffer.allocUnsafe(chunkSize);
    for (;;) {
      const remaining = maxFileBytes + 1 - total;
      const n = readSync(fd, scratch, 0, Math.min(chunkSize, remaining), null);
      if (n <= 0) break;
      total += n;
      if (total > maxFileBytes) return { ok: false, reason: 'too_large' };
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    return { ok: true, content: Buffer.concat(chunks, total).toString('utf8') };
  } catch {
    return { ok: false, reason: 'unreadable' };
  } finally {
    closeSync(fd);
  }
}

export function lintCompiledWiki(
  wikiDir: string,
  opts?: {
    strictPrivacy?: boolean;
    maxFileBytes?: number;
    platform?: NodeJS.Platform;
    now?: Date;
    /** Run whole-graph v2 cross-page checks (superseded_by existence/cycles,
     *  active alias conflicts, overdue review_after). Defaults to true; partial
     *  staging directories (e.g. proposal pre-checks containing only planned
     *  writes) pass false and rely on canonical-root lint on apply. */
    crossPage?: boolean;
    /** Validate this in-memory index candidate instead of the on-disk index.md.
     * Used by build-index preflight so a rejected candidate is never published. */
    indexContentOverride?: string;
  },
): DetailedWikiLintReport {
  const strictPrivacy = opts?.strictPrivacy !== false;
  const platform = opts?.platform ?? process.platform;
  const maxFileBytes =
    typeof opts?.maxFileBytes === 'number' && Number.isFinite(opts.maxFileBytes) && opts.maxFileBytes > 0
      ? Math.floor(opts.maxFileBytes)
      : undefined;
  const nowDate =
    opts?.now instanceof Date && !Number.isNaN(opts.now.getTime())
      ? opts.now
      : new Date();
  const todayIso = formatUtcIsoDate(nowDate);
  const errors: string[] = [];
  const issueDetails: WikiLintIssueDetail[] = [];
  const warnings: string[] = [];

  const pushError = (message: string, code: string, file?: string): void => {
    errors.push(message);
    issueDetails.push({ ...(file ? { file } : {}), code, message });
  };

  const resolvedInput = resolve(wikiDir);
  if (!existsSync(resolvedInput)) {
    const msg = `Gate 1: wiki directory does not exist: ${resolvedInput}`;
    return {
      ok: false,
      errors: [msg],
      issueDetails: [{ code: 'gate_1', message: msg }],
      warnings: [],
      stats: { formalPages: 0, indexedLinks: 0, inboxNotes: 0, indexLines: 0 },
    };
  }

  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(resolvedInput);
    if (!statSync(canonicalRoot).isDirectory()) {
      const msg = `Gate 1: wiki root is not a directory: ${resolvedInput}`;
      return {
        ok: false,
        errors: [msg],
        issueDetails: [{ code: 'gate_1', message: msg }],
        warnings: [],
        stats: { formalPages: 0, indexedLinks: 0, inboxNotes: 0, indexLines: 0 },
      };
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const msg = `Gate 1: unable to inspect wiki directory: ${detail}`;
    return {
      ok: false,
      errors: [msg],
      issueDetails: [{ code: 'gate_1', message: msg }],
      warnings: [],
      stats: { formalPages: 0, indexedLinks: 0, inboxNotes: 0, indexLines: 0 },
    };
  }

  const { files: allMdFiles, symlinkErrors, symlinkIssueDetails } = walkMarkdownFiles(canonicalRoot, canonicalRoot);
  errors.push(...symlinkErrors);
  issueDetails.push(...symlinkIssueDetails);

  const contentByRel = new Map<string, string>();
  const absByRel = new Map<string, string>();
  const unreadableRels = new Set<string>();
  if (opts?.indexContentOverride !== undefined && !allMdFiles.some((file) => file.relPath === 'index.md')) {
    allMdFiles.push({ relPath: 'index.md', absPath: join(canonicalRoot, 'index.md') });
    allMdFiles.sort((a, b) => compareAscii(a.relPath, b.relPath));
  }
  for (const file of allMdFiles) {
    absByRel.set(file.relPath, file.absPath);
    if (file.relPath === 'index.md' && opts?.indexContentOverride !== undefined) {
      contentByRel.set(file.relPath, opts.indexContentOverride);
      continue;
    }
    if (maxFileBytes !== undefined) {
      const bounded = readWikiFileWithLimit(file.absPath, maxFileBytes);
      if (!bounded.ok) {
        unreadableRels.add(file.relPath);
        if (bounded.reason === 'too_large') {
          pushError(`Gate 1: ${file.relPath} exceeds ${maxFileBytes}-byte file size limit`, 'gate_1', file.relPath);
        } else {
          pushError(`Gate 1: ${file.relPath}: unable to read regular file`, 'gate_1', file.relPath);
        }
        continue;
      }
      contentByRel.set(file.relPath, bounded.content);
    } else {
      contentByRel.set(file.relPath, readFileSync(file.absPath, 'utf8'));
    }
  }

  const formalPages: DiscoveredFile[] = [];
  const inboxNotes: DiscoveredFile[] = [];

  for (const file of allMdFiles) {
    if (getFormalPageExpectedType(file.relPath) !== undefined) {
      formalPages.push(file);
    } else if (file.relPath.startsWith('inbox/')) {
      if (file.relPath.toLowerCase() !== 'inbox/readme.md') {
        inboxNotes.push(file);
      }
    }
  }

  // ---- Gate 1: Frontmatter schema, index.md existence/budget, inbox note budget ----
  const indexContent = contentByRel.get('index.md');
  let indexLines = 0;
  if (indexContent === undefined) {
    if (!unreadableRels.has('index.md')) {
      pushError('Gate 1: missing required index.md', 'gate_1', 'index.md');
    }
  } else {
    indexLines = countWikiLines(indexContent);
    if (indexLines > WIKI_L1_HARD_MAX_LINES) {
      pushError(
        `Gate 1: index.md exceeds ${WIKI_L1_HARD_MAX_LINES}-line budget (${indexLines} lines)`,
        'gate_1',
        'index.md',
      );
    }
  }

  const formalPageSet = new Set(formalPages.map((page) => page.relPath));
  const parsedV2Metas: ParsedV2PageMeta[] = [];

  for (const page of formalPages) {
    if (unreadableRels.has(page.relPath)) continue;
    const expectedType = getFormalPageExpectedType(page.relPath)!;
    const content = contentByRel.get(page.relPath) ?? '';
    const parsed = parseWikiFrontmatter(content);
    if (!parsed.ok || !parsed.data) {
      pushError(`Gate 1: ${page.relPath}: ${parsed.error ?? 'invalid frontmatter'}`, 'gate_1', page.relPath);
      continue;
    }

    const fm = parsed.data;
    if (typeof fm.title !== 'string' || fm.title.trim().length === 0) {
      pushError(`Gate 1: ${page.relPath}: frontmatter "title" must be a non-empty string`, 'gate_1', page.relPath);
    }
    if (fm.type !== expectedType) {
      pushError(
        `Gate 1: ${page.relPath}: frontmatter "type" must be "${expectedType}" (got ${JSON.stringify(fm.type)})`,
        'gate_1',
        page.relPath,
      );
    }
    if (typeof fm.updated !== 'string' || !isValidCalendarIsoDate(fm.updated.trim())) {
      pushError(
        `Gate 1: ${page.relPath}: frontmatter "updated" must be a valid YYYY-MM-DD date`,
        'gate_1',
        page.relPath,
      );
    }
    if (typeof fm.summary !== 'string' || fm.summary.trim().length === 0) {
      pushError(`Gate 1: ${page.relPath}: frontmatter "summary" must be a non-empty string`, 'gate_1', page.relPath);
    }
    if (fm.sources !== undefined) {
      const validSources =
        Array.isArray(fm.sources) &&
        fm.sources.every((entry) => typeof entry === 'string' && entry.trim().length > 0);
      if (!validSources) {
        pushError(
          `Gate 1: ${page.relPath}: optional frontmatter "sources" must be an array of non-empty strings`,
          'gate_1',
          page.relPath,
        );
      }
    }
    parsedV2Metas.push(validateOptionalV2Frontmatter(fm, page.relPath, canonicalRoot, platform, pushError));
  }

  if (opts?.crossPage !== false) {
    validateCrossPageV2Lifecycle(parsedV2Metas, formalPageSet, todayIso, pushError, warnings);
  }

  for (const note of inboxNotes) {
    if (unreadableRels.has(note.relPath)) continue;
    const content = contentByRel.get(note.relPath) ?? '';
    const lineCount = countWikiLines(content);
    if (lineCount > WIKI_INBOX_MAX_LINES) {
      pushError(
        `Gate 1: ${note.relPath} exceeds ${WIKI_INBOX_MAX_LINES}-line inbox budget (${lineCount} lines)`,
        'gate_1',
        note.relPath,
      );
    }
  }

  // ---- Gate 2: Exact bijection between formal pages and relative Markdown links in index.md ----
  const indexedTargets = new Set<string>();

  if (indexContent !== undefined) {
    const indexLinks = extractResolvedMarkdownLinks(indexContent);
    for (const link of indexLinks) {
      if (link.isImage) continue;
      const classified = classifyLinkTarget(link.rawTarget);
      if (classified.kind === 'ignore') continue;

      if (
        classified.path.length === 0 ||
        classified.path.startsWith('/') ||
        WINDOWS_DRIVE_RE.test(classified.path) ||
        CONTROL_CHAR_RE.test(classified.path)
      ) {
        pushError(
          `Gate 2: index.md:${link.line}: invalid or escaping index link "${link.rawTarget}"`,
          'gate_2',
          'index.md',
        );
        continue;
      }

      const resolvedTarget = resolve(canonicalRoot, classified.path);
      if (!isPathInsideRoot(resolvedTarget, canonicalRoot)) {
        pushError(
          `Gate 2: index.md:${link.line}: index link escapes wiki root "${link.rawTarget}"`,
          'gate_2',
          'index.md',
        );
        continue;
      }

      const relTarget = toPosix(relative(canonicalRoot, resolvedTarget));
      if (indexedTargets.has(relTarget)) {
        pushError(`Gate 2: index.md:${link.line}: duplicate index link to ${relTarget}`, 'gate_2', 'index.md');
      } else {
        indexedTargets.add(relTarget);
      }
    }

    for (const page of formalPages) {
      if (!indexedTargets.has(page.relPath)) {
        pushError(`Gate 2: orphan formal page not linked in index.md: ${page.relPath}`, 'gate_2', page.relPath);
      }
    }

    const sortedIndexedTargets = [...indexedTargets].sort(compareAscii);
    for (const target of sortedIndexedTargets) {
      if (!formalPageSet.has(target)) {
        pushError(`Gate 2: stale or non-formal index link in index.md: ${target}`, 'gate_2', 'index.md');
      }
    }
  }

  // ---- Gate 3: Zero broken or escaping relative Markdown links ----
  // The contract covers EVERY in-library Markdown file — index/SCHEMA, formal
  // pages, log.md and transient inbox notes alike.
  const linkCheckFiles: string[] = allMdFiles.map((file) => file.relPath);

  for (const relPath of linkCheckFiles) {
    if (unreadableRels.has(relPath)) continue;
    const content = contentByRel.get(relPath) ?? '';
    const absPath = absByRel.get(relPath)!;
    const baseDir = dirname(absPath);
    let links: ExtractedMarkdownLink[];
    try {
      links = [
        ...extractMarkdownLinks(content),
        ...extractReferenceDefinitionLinks(content),
      ];
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      pushError(`Gate 3: ${relPath}: failed to extract markdown links (${detail})`, 'gate_3', relPath);
      continue;
    }

    for (const link of links) {
      const classified = classifyLinkTarget(link.rawTarget);
      if (classified.kind === 'ignore') continue;

      if (
        classified.path.length === 0 ||
        classified.path.startsWith('/') ||
        WINDOWS_DRIVE_RE.test(classified.path) ||
        CONTROL_CHAR_RE.test(classified.path)
      ) {
        pushError(
          `Gate 3: ${relPath}:${link.line}: invalid or absolute link target "${link.rawTarget}"`,
          'gate_3',
          relPath,
        );
        continue;
      }

      const resolvedTarget = resolve(baseDir, classified.path);
      if (!isPathInsideRoot(resolvedTarget, canonicalRoot)) {
        pushError(
          `Gate 3: ${relPath}:${link.line}: relative link escapes wiki root "${link.rawTarget}"`,
          'gate_3',
          relPath,
        );
        continue;
      }

      let targetLstat: ReturnType<typeof lstatSync> | undefined;
      try {
        targetLstat = lstatSync(resolvedTarget);
      } catch {
        targetLstat = undefined;
      }
      if (!targetLstat) {
        pushError(
          `Gate 3: ${relPath}:${link.line}: broken relative link "${link.rawTarget}"`,
          'gate_3',
          relPath,
        );
        continue;
      }
      if (targetLstat.isSymbolicLink()) {
        pushError(
          `Gate 3: ${relPath}:${link.line}: relative link points to symlink "${link.rawTarget}"`,
          'gate_3',
          relPath,
        );
        continue;
      }

      try {
        const realTarget = realpathSync(resolvedTarget);
        if (!isPathInsideRoot(realTarget, canonicalRoot)) {
          pushError(
            `Gate 3: ${relPath}:${link.line}: relative link resolves outside wiki root "${link.rawTarget}"`,
            'gate_3',
            relPath,
          );
        } else if (realTarget !== resolvedTarget) {
          pushError(
            `Gate 3: ${relPath}:${link.line}: relative link traverses symlink or non-canonical path "${link.rawTarget}"`,
            'gate_3',
            relPath,
          );
        }
      } catch {
        pushError(
          `Gate 3: ${relPath}:${link.line}: relative link points to dangling symlink "${link.rawTarget}"`,
          'gate_3',
          relPath,
        );
      }
    }
  }

  // ---- Gate 6 (opt-in): Relational Ontology Ledger (<wikiDir>/ledger/) ----
  const ledgerInspection = inspectWikiOntologyLedger(canonicalRoot, {
    formalPageSet,
    ...(maxFileBytes !== undefined ? { maxFileBytes } : {}),
    ...(opts?.crossPage !== undefined ? { crossPage: opts.crossPage } : {}),
  });
  for (const issue of ledgerInspection.errors) {
    pushError(issue.message, issue.code, issue.file);
  }
  if (ledgerInspection.present) {
    warnings.push(...ledgerInspection.warnings);
  }

  // ---- Gate 4: Zero secret leaks across ALL .md files AND ledger/*.yaml files ----
  const secretScanFiles: Array<{ relPath: string; content: string }> = [
    ...allMdFiles.map((file) => ({ relPath: file.relPath, content: contentByRel.get(file.relPath) ?? '' })),
    ...ledgerInspection.yamlFiles.map((file) => ({ relPath: file.relPath, content: file.content })),
  ];
  for (const file of secretScanFiles) {
    const lines = file.content.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx += 1) {
      const lineText = lines[idx] ?? '';
      for (const rule of SECRET_RULES) {
        if (rule.pattern.test(lineText)) {
          pushError(
            `Gate 4: secret leak detected (${rule.id}) in ${file.relPath}:${idx + 1}`,
            'gate_4',
            file.relPath,
          );
        }
      }
    }
  }

  // ---- Gate 5: Zero raw private IM identifiers across ALL .md AND ledger/*.yaml files ----
  if (strictPrivacy) {
    for (const file of secretScanFiles) {
      const lines = file.content.split(/\r?\n/);
      for (let idx = 0; idx < lines.length; idx += 1) {
        const lineText = lines[idx] ?? '';
        PRIVATE_IM_ID_RE.lastIndex = 0;
        const matchedPrefixes = new Set<string>();
        let match: RegExpExecArray | null;
        while ((match = PRIVATE_IM_ID_RE.exec(lineText)) !== null) {
          const prefix = match[1] ?? 'im';
          matchedPrefixes.add(prefix);
        }
        for (const prefix of [...matchedPrefixes].sort(compareAscii)) {
          pushError(
            `Gate 5: raw private IM identifier (${prefix}_*) detected in ${file.relPath}:${idx + 1}`,
            'gate_5',
            file.relPath,
          );
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    issueDetails,
    warnings,
    stats: {
      formalPages: formalPages.length,
      indexedLinks: indexedTargets.size,
      inboxNotes: inboxNotes.length,
      indexLines,
      ...(ledgerInspection.present
        ? {
            ledgerEntities: ledgerInspection.entities.length,
            ledgerRelations: ledgerInspection.relations.length,
          }
        : {}),
    },
  };
}
