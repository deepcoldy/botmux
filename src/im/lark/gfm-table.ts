import MarkdownIt from 'markdown-it';

/** GFM recognition shared by card rendering and reply carrier selection.
 * Keep this module free of bot/lark runtime imports. */

export const PLACEHOLDER_OPEN = '\uE000';
export const PLACEHOLDER_CLOSE = '\uE001';

const ATX_HEADING_RE = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const TABLE_DELIMITER_CELL_RE = /^\s*:?-+:?\s*$/;
const GFM_PARSER = new MarkdownIt({ html: false, linkify: false });

function isEscapedAt(text: string, index: number, floor: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= floor && text[i] === '\\'; i -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

/** Split a candidate GFM table row into cells. Outer pipes are optional, but
 *  at least one unescaped pipe must be present so ordinary prose lines and
 *  Setext headings are never mistaken for table rows. */
function splitTableCells(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let hasUnescapedPipe = false;
  let start = 0;
  let end = trimmed.length;
  if (trimmed[0] === '|') {
    hasUnescapedPipe = true;
    start = 1;
  }
  if (end > start && trimmed[end - 1] === '|' && !isEscapedAt(trimmed, end - 1, start)) {
    hasUnescapedPipe = true;
    end -= 1;
  }
  const cells: string[] = [];
  let cellStart = start;
  for (let i = start; i < end; i++) {
    if (trimmed[i] === '|' && !isEscapedAt(trimmed, i, cellStart)) {
      hasUnescapedPipe = true;
      cells.push(trimmed.slice(cellStart, i));
      cellStart = i + 1;
    }
  }
  cells.push(trimmed.slice(cellStart, end));
  return hasUnescapedPipe ? cells : null;
}

/** Returns column count when `line` is a valid GFM table delimiter row, else 0. */
export function tableDelimiterColumnCount(line: string): number {
  if (!line.includes('|') || line.includes('\\')) return 0;
  const cells = splitTableCells(line);
  if (!cells || cells.length === 0) return 0;
  for (const cell of cells) {
    if (!TABLE_DELIMITER_CELL_RE.test(cell)) return 0;
  }
  return cells.length;
}

export function isTableHeaderLine(line: string, expectedCols: number): boolean {
  if (ATX_HEADING_RE.test(line)) return false;
  const cells = splitTableCells(line);
  return cells !== null && cells.length === expectedCols;
}

export function isTableBodyLine(line: string): boolean {
  if (ATX_HEADING_RE.test(line)) return false;
  return splitTableCells(line) !== null;
}

/** True when `source` has a CommonMark blank line starting at newline `idx`. */
function blankLineEndAt(source: string, newlineIdx: number): number {
  let j = newlineIdx + 1;
  while (j < source.length && (source[j] === ' ' || source[j] === '\t')) j += 1;
  if (j < source.length && source[j] === '\n') return j;
  return -1;
}

/** CommonMark §6.1 backtick code-span scanner:
 *  - Respects backslash escapes before an opening backtick run (`\`` is literal,
 *    `\\`` opens a real code span).
 *  - Inside a code span, backslashes are literal and do NOT escape closing
 *    backticks (so `` `foo\` `` closes cleanly).
 *  - Never crosses a blank line (paragraph boundary).
 *  - Linear O(n) worst-case time via per-paragraph failed-length tracking. */
export function maskInlineCodeSpans(source: string): {
  masked: string;
  codeSpans: string[];
  hasTrailingUnclosedInlineCode: boolean;
} {
  const len = source.length;
  const codeSpans: string[] = [];
  const failedLengths = new Set<number>();
  let out = '';
  let hasTrailingUnclosedInlineCode = false;
  let i = 0;

  while (i < len) {
    const ch = source[i]!;
    if (ch === '\n') {
      const blankEnd = blankLineEndAt(source, i);
      if (blankEnd >= 0) {
        failedLengths.clear();
        hasTrailingUnclosedInlineCode = false;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < len && (source[i + 1] === '\\' || source[i + 1] === '`')) {
      out += source.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch !== '`') {
      out += ch;
      i += 1;
      continue;
    }

    let runEnd = i + 1;
    while (runEnd < len && source[runEnd] === '`') runEnd += 1;
    const tickLen = runEnd - i;

    if (failedLengths.has(tickLen)) {
      out += source.slice(i, runEnd);
      hasTrailingUnclosedInlineCode = true;
      i = runEnd;
      continue;
    }

    let closeStart = -1;
    let closeEnd = -1;
    let j = runEnd;
    while (j < len) {
      if (source[j] === '\n' && blankLineEndAt(source, j) >= 0) break;
      if (source[j] === '`') {
        let end = j + 1;
        while (end < len && source[end] === '`') end += 1;
        if (end - j === tickLen) {
          closeStart = j;
          closeEnd = end;
          break;
        }
        j = end;
        continue;
      }
      j += 1;
    }

    if (closeStart >= 0) {
      codeSpans.push(source.slice(i, closeEnd));
      out += `${PLACEHOLDER_OPEN}${codeSpans.length - 1}${PLACEHOLDER_CLOSE}`;
      i = closeEnd;
    } else {
      failedLengths.add(tickLen);
      out += source.slice(i, runEnd);
      hasTrailingUnclosedInlineCode = true;
      i = runEnd;
    }
  }

  return { masked: out, codeSpans, hasTrailingUnclosedInlineCode };
}

/** Mask inline code before the same CommonMark parser used for block states.
 * This keeps pipes inside code spans out of column counts while fenced and
 * indented examples remain code rather than becoming native-card tables. */
export function containsGfmTable(text: string): boolean {
  const { masked } = maskInlineCodeSpans(text);
  return GFM_PARSER.parse(masked, {}).some(token => token.type === 'table_open');
}
