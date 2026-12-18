import {
  countWikiLines,
  WIKI_INBOX_KINDS,
  WIKI_INBOX_MAX_LINES,
  type WikiInboxKind,
  type WikiInboxNoteInput,
} from './types.js';

export const WIKI_INBOX_MAX_REFS = 16;

const SINGLE_LINE_CONTROL_RE = /[\x00-\x1f\x7f]/g;
const BODY_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})/;

export function sanitizeWikiSingleLine(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(SINGLE_LINE_CONTROL_RE, ' ').replace(/\s+/g, ' ').trim();
}

export function sanitizeWikiMultilineBody(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n?/g, '\n')
    .replace(BODY_CONTROL_RE, '')
    .replace(/\t/g, '  ')
    .trim();
}

function resolveDatePrefix(createdAt?: string): string {
  if (createdAt === undefined) {
    const now = new Date();
    const y = now.getUTCFullYear();
    const m = String(now.getUTCMonth() + 1).padStart(2, '0');
    const d = String(now.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const cleaned = sanitizeWikiSingleLine(createdAt);
  const match = ISO_DATE_PREFIX_RE.exec(cleaned);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const probe = new Date(Date.UTC(year, month - 1, day));
    if (
      probe.getUTCFullYear() === year &&
      probe.getUTCMonth() === month - 1 &&
      probe.getUTCDate() === day
    ) {
      return `${match[1]}-${match[2]}-${match[3]}`;
    }
    throw new Error(`Invalid createdAt date: ${cleaned}`);
  }
  const parsedMs = Date.parse(cleaned);
  if (Number.isNaN(parsedMs)) {
    throw new Error(`Invalid createdAt date: ${cleaned}`);
  }
  const parsed = new Date(parsedMs);
  const y = parsed.getUTCFullYear();
  const m = String(parsed.getUTCMonth() + 1).padStart(2, '0');
  const d = String(parsed.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function compactExcessBlankLines(lines: readonly string[]): string[] {
  const compacted: string[] = [];
  let prevBlank = true;
  for (const line of lines) {
    const isBlank = line.trim().length === 0;
    if (isBlank) {
      if (!prevBlank) {
        compacted.push('');
        prevBlank = true;
      }
    } else {
      compacted.push(line);
      prevBlank = false;
    }
  }
  while (compacted.length > 0 && compacted[compacted.length - 1] === '') {
    compacted.pop();
  }
  return compacted;
}

export interface FormattedWikiInboxMarkdown {
  source: string;
  entity: string;
  title: string;
  kind: WikiInboxKind;
  datePrefix: string;
  content: string;
  markdown: string;
  lineCount: number;
  headerLineCount: number;
  maxLines: number;
  truncated: boolean;
}

/**
 * Pure, browser-safe deterministic formatter for Compiled Wiki `inbox/` notes.
 * Enforces the hard `WIKI_INBOX_MAX_LINES` (50) total file line budget including
 * YAML frontmatter and title heading so approval previews, crash-recovery hashes,
 * and on-disk files share one exact implementation.
 */
export function formatWikiInboxMarkdown(input: WikiInboxNoteInput): FormattedWikiInboxMarkdown {
  const source = sanitizeWikiSingleLine(input?.source);
  const entity = sanitizeWikiSingleLine(input?.entity);
  const title = sanitizeWikiSingleLine(input?.title);
  const body = sanitizeWikiMultilineBody(input?.body);

  if (!source) {
    throw new Error('Wiki inbox note requires a non-empty "source"');
  }
  if (!entity) {
    throw new Error('Wiki inbox note requires a non-empty "entity"');
  }
  if (!title) {
    throw new Error('Wiki inbox note requires a non-empty "title"');
  }
  if (!body) {
    throw new Error('Wiki inbox note requires a non-empty "body"');
  }

  const kind: WikiInboxKind = input.kind ?? 'topic';
  if (!(WIKI_INBOX_KINDS as readonly string[]).includes(kind)) {
    throw new Error(
      `Invalid wiki inbox kind "${String(kind)}"; expected one of: ${WIKI_INBOX_KINDS.join(', ')}`,
    );
  }

  let confidence: 'low' | 'medium' | 'high' | undefined;
  if (input.confidence !== undefined) {
    if (
      input.confidence !== 'low' &&
      input.confidence !== 'medium' &&
      input.confidence !== 'high'
    ) {
      throw new Error(
        `Invalid wiki inbox confidence "${String(input.confidence)}"; expected low, medium, or high`,
      );
    }
    confidence = input.confidence;
  }

  const rawRefs = Array.isArray(input.refs)
    ? input.refs.map((entry) => sanitizeWikiSingleLine(entry)).filter((entry) => entry.length > 0)
    : [];
  const refsTruncated = rawRefs.length > WIKI_INBOX_MAX_REFS;
  const refs = refsTruncated ? rawRefs.slice(0, WIKI_INBOX_MAX_REFS) : rawRefs;

  const datePrefix = resolveDatePrefix(input.createdAt);

  const buildHeaderLines = (truncatedFlag: boolean): string[] => {
    const header: string[] = [
      '---',
      `title: ${JSON.stringify(title)}`,
      `source: ${JSON.stringify(source)}`,
      `entity: ${JSON.stringify(entity)}`,
      `kind: ${kind}`,
      `created: ${datePrefix}`,
    ];
    if (confidence !== undefined) {
      header.push(`confidence: ${confidence}`);
    }
    if (refs.length > 0) {
      header.push(`refs: ${JSON.stringify(refs)}`);
    }
    if (truncatedFlag) {
      header.push('truncated: true');
    }
    header.push('---', '', `# ${title}`, '');
    return header;
  };

  const initialBodyLines = body.split('\n');
  let truncated = refsTruncated;
  let headerLines = buildHeaderLines(truncated);
  let selectedBodyLines = initialBodyLines;

  if (headerLines.length + selectedBodyLines.length > WIKI_INBOX_MAX_LINES) {
    selectedBodyLines = compactExcessBlankLines(initialBodyLines);
  }

  if (headerLines.length + selectedBodyLines.length > WIKI_INBOX_MAX_LINES) {
    truncated = true;
    headerLines = buildHeaderLines(true);
    const availableBodyLines = Math.max(0, WIKI_INBOX_MAX_LINES - headerLines.length);
    if (availableBodyLines === 0) {
      selectedBodyLines = [];
    } else if (availableBodyLines === 1) {
      selectedBodyLines = ['... (truncated)'];
    } else {
      const kept = selectedBodyLines.slice(0, availableBodyLines - 1);
      while (kept.length > 0 && kept[kept.length - 1]?.trim() === '') {
        kept.pop();
      }
      selectedBodyLines = [...kept, '... (truncated)'];
    }
  }

  const finalLines = [...headerLines, ...selectedBodyLines].slice(0, WIKI_INBOX_MAX_LINES);
  const content = `${finalLines.join('\n')}\n`;
  const lineCount = countWikiLines(content);

  return {
    source,
    entity,
    title,
    kind,
    datePrefix,
    content,
    markdown: content,
    lineCount,
    headerLineCount: headerLines.length,
    maxLines: WIKI_INBOX_MAX_LINES,
    truncated,
  };
}
