export const WIKI_SCHEMA_VERSION = 1 as const;

export const WIKI_PAGE_TYPES = [
  'entity',
  'topic',
  'decision',
  'preference',
  'pattern',
] as const;

export type WikiPageType = (typeof WIKI_PAGE_TYPES)[number];

export const WIKI_PAGE_DIRS: Record<WikiPageType, string> = {
  entity: 'entities',
  topic: 'topics',
  decision: 'decisions',
  preference: 'preferences',
  pattern: 'patterns',
};

export const WIKI_DIR_TO_PAGE_TYPE: Readonly<Record<string, WikiPageType>> = {
  entities: 'entity',
  topics: 'topic',
  decisions: 'decision',
  preferences: 'preference',
  patterns: 'pattern',
};

export const WIKI_PAGE_STATUSES = [
  'active',
  'superseded',
  'deprecated',
] as const;

export type WikiPageStatus = (typeof WIKI_PAGE_STATUSES)[number];

export const WIKI_INBOX_KINDS = [
  'entity',
  'topic',
  'decision',
  'preference',
  'pattern',
  'human_feedback',
  'corrected',
] as const;

export type WikiInboxKind = (typeof WIKI_INBOX_KINDS)[number];

export const WIKI_TEMPLATES = ['personal', 'team', 'research'] as const;

export type WikiTemplateId = (typeof WIKI_TEMPLATES)[number];

export const WIKI_L1_DEFAULT_MAX_LINES = 200;
export const WIKI_L1_HARD_MAX_LINES = 200;
export const WIKI_L1_DEFAULT_MAX_BYTES = 16 * 1024;
export const WIKI_L1_HARD_MAX_BYTES = 16 * 1024;
export const WIKI_INBOX_MAX_LINES = 50;
export const WIKI_MAX_OVERLAY_ROOTS = 4;

const WIKI_CONFIG_MIN_LINES = 1;
const WIKI_CONFIG_MIN_BYTES = 1024;
const ALLOWED_WIKI_CONFIG_KEYS = new Set(['root', 'overlays', 'maxIndexLines', 'maxIndexBytes']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_DRIVE_ROOT_RE = /^[A-Za-z]:[\\/]/;

export interface CompiledWikiConfig {
  root: string;
  /** Optional read-only base wiki roots layered beneath `root` (lowest -> highest priority, max 4). */
  overlays?: string[];
  maxIndexLines?: number;
  maxIndexBytes?: number;
}

export interface WikiFrontmatterV2Fields {
  aliases?: string[];
  status?: WikiPageStatus;
  superseded_by?: string;
  assumptions?: string[];
  review_after?: string;
  owners?: string[];
  scope?: string;
}

export interface WikiFrontmatter extends WikiFrontmatterV2Fields {
  title: string;
  type: WikiPageType;
  updated: string;
  summary: string;
  sources?: string[];
}

export function formatWikiStatusPrefix(
  status: WikiPageStatus | undefined,
  supersededBy?: string,
): string {
  if (status === 'superseded') {
    const target = typeof supersededBy === 'string' ? supersededBy.trim() : '';
    return target.length > 0 ? `[superseded -> ${target}] ` : '[superseded] ';
  }
  if (status === 'deprecated') {
    return '[deprecated] ';
  }
  return '';
}

export interface WikiInboxNoteInput {
  source: string;
  entity: string;
  kind?: WikiInboxKind;
  title: string;
  body: string;
  refs?: string[];
  confidence?: 'low' | 'medium' | 'high';
  createdAt?: string;
}

export interface WikiInboxNoteResult {
  path: string;
  filename: string;
  lineCount: number;
  truncated: boolean;
  /** Full SHA-256 hex digest of the exact rendered UTF-8 Markdown file written to disk. */
  contentSha256?: string;
}

export interface RenderedWikiInboxNote {
  content: string;
  markdown: string;
  sha256: string;
  lineCount: number;
  headerLineCount: number;
  maxLines: number;
  truncated: boolean;
  datePrefix: string;
  baseStem: string;
}

export interface WriteWikiInboxNoteOptions {
  publishLink?: (tmpPath: string, candidatePath: string) => void;
  /**
   * When `false`, fail closed instead of recreating a missing wiki root directory.
   * Defaults to `true` for standalone CLI/store compatibility.
   */
  createRoot?: boolean;
  /**
   * Expected identity of the canonical wiki root directory. If the opened root
   * does not match or changes before staging, publication, or cleanup, fail
   * closed without mutating the mismatched directory.
   */
  expectedRoot?: { canonicalPath: string; dev: number; ino: number };
  /** Additional host policy guard evaluated against the canonical root after pinning. */
  validateRoot?: (canonicalRoot: string) => boolean;
  /** Optional hook invoked after staging the temp file and before publish identity re-verification. */
  beforePublish?: (ctx: { inboxDir: string; tmpPath: string }) => void;
}

export interface WikiInitResult {
  root: string;
  template: WikiTemplateId;
  createdFiles: string[];
  lint: WikiLintReport;
}

export interface WikiLintStats {
  formalPages: number;
  indexedLinks: number;
  inboxNotes: number;
  indexLines: number;
  ledgerEntities?: number;
  ledgerRelations?: number;
}

export interface WikiBuildIndexResult {
  root: string;
  indexPath: string;
  markdown: string;
  lines: number;
  bytes: number;
  formalPages: number;
  aliasEntries: number;
  commitmentEntries: number;
  ledgerEntities: number;
  truncated: boolean;
  written: boolean;
  errors?: string[];
  lint?: WikiLintReport;
}

export interface WikiLintReport {
  ok: boolean;
  errors: string[];
  warnings: string[];
  stats: WikiLintStats;
}

export interface PreparedWikiPointer {
  canonicalRoot: string;
  canonicalIndexPath: string;
  promptBlock: string;
  fingerprint: string;
  readonlyRoot: string;
  lines: number;
  bytes: number;
  truncated: boolean;
  diagnostics: string[];
}

export interface PrepareWikiPointerResult {
  pointer: PreparedWikiPointer | null;
  diagnostics: string[];
}

/**
 * Validates raw wiki root syntax before any filesystem access:
 * - non-empty, free of NUL / ASCII control characters
 * - starts with `/`, `~/`, or a Windows drive root (`C:\` / `C:/`)
 * - contains no `..` traversal segment
 */
export function validateWikiRootSyntax(rawRoot: unknown): string | undefined {
  if (typeof rawRoot !== 'string') return undefined;
  if (CONTROL_CHAR_RE.test(rawRoot)) return undefined;
  const trimmed = rawRoot.trim();
  if (trimmed.length === 0) return undefined;
  const hasValidPrefix =
    trimmed.startsWith('/') ||
    trimmed.startsWith('~/') ||
    WINDOWS_DRIVE_ROOT_RE.test(trimmed);
  if (!hasValidPrefix) return undefined;
  const segments = trimmed.split(/[\\/]/);
  if (segments.some((segment) => segment === '..')) return undefined;
  return trimmed;
}

/**
 * Counts logical lines matching POSIX `wc -l` semantics (a single trailing
 * newline terminates the final line rather than creating an extra blank line).
 */
export function countWikiLines(text: string): number {
  if (text.length === 0) return 0;
  const normalized = text.endsWith('\n') ? text.slice(0, -1) : text;
  if (normalized.length === 0) return 1;
  return normalized.split(/\r?\n/).length;
}

/**
 * Truncates a string to at most `maxBytes` UTF-8 bytes without splitting any
 * multi-byte UTF-8 sequence or UTF-16 surrogate pair.
 */
export function truncateUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) {
    return { text: '', truncated: text.length > 0 };
  }
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false };
  }
  let end = maxBytes;
  // Walk back over trailing UTF-8 continuation bytes (10xxxxxx).
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  // If `end` lands on a multi-byte lead byte whose sequence extends past `maxBytes`,
  // drop that lead byte too; otherwise `buf[end]` starts the first dropped character.
  // Because `buf[maxBytes]` was inspected above:
  // - If `buf[maxBytes]` was a continuation byte, `end` now points to the incomplete lead byte -> slice(0, end) drops it cleanly.
  // - If `buf[maxBytes]` was a lead byte or ASCII byte, `end === maxBytes` -> slice(0, end) ends right on a codepoint boundary.
  return {
    text: buf.subarray(0, end).toString('utf8'),
    truncated: true,
  };
}

/**
 * Normalizes and validates raw `CompiledWikiConfig` input from user/bot config.
 * Fails closed (`undefined`) on non-objects, unknown keys, empty/relative roots,
 * `..` traversal, control chars, or non-integer/negative/non-finite numeric limits.
 * Clamps valid non-negative integer `maxIndexLines` (`1..200`) and `maxIndexBytes` (`1024..16384`).
 */
export function normalizeCompiledWikiConfig(
  raw: unknown,
  opts?: { strictBounds?: boolean },
): CompiledWikiConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_WIKI_CONFIG_KEYS.has(key)) {
      return undefined;
    }
  }

  const root = validateWikiRootSyntax(record.root);
  if (!root) {
    return undefined;
  }

  const strictBounds = opts?.strictBounds === true;
  const normalized: CompiledWikiConfig = { root };

  if (record.overlays !== undefined) {
    if (!Array.isArray(record.overlays) || record.overlays.length > WIKI_MAX_OVERLAY_ROOTS) {
      return undefined;
    }
    const validOverlays: string[] = [];
    const seen = new Set<string>([root]);
    for (const rawOverlay of record.overlays) {
      const overlayRoot = validateWikiRootSyntax(rawOverlay);
      if (!overlayRoot) {
        return undefined;
      }
      if (seen.has(overlayRoot)) {
        return undefined;
      }
      seen.add(overlayRoot);
      validOverlays.push(overlayRoot);
    }
    if (validOverlays.length > 0) {
      normalized.overlays = validOverlays;
    }
  }

  if (record.maxIndexLines !== undefined) {
    if (
      typeof record.maxIndexLines !== 'number' ||
      !Number.isFinite(record.maxIndexLines) ||
      !Number.isInteger(record.maxIndexLines) ||
      record.maxIndexLines < 0
    ) {
      return undefined;
    }
    if (
      strictBounds &&
      (record.maxIndexLines < WIKI_CONFIG_MIN_LINES ||
        record.maxIndexLines > WIKI_L1_HARD_MAX_LINES)
    ) {
      return undefined;
    }
    normalized.maxIndexLines = Math.min(
      WIKI_L1_HARD_MAX_LINES,
      Math.max(WIKI_CONFIG_MIN_LINES, record.maxIndexLines),
    );
  }

  if (record.maxIndexBytes !== undefined) {
    if (
      typeof record.maxIndexBytes !== 'number' ||
      !Number.isFinite(record.maxIndexBytes) ||
      !Number.isInteger(record.maxIndexBytes) ||
      record.maxIndexBytes < 0
    ) {
      return undefined;
    }
    if (
      strictBounds &&
      (record.maxIndexBytes < WIKI_CONFIG_MIN_BYTES ||
        record.maxIndexBytes > WIKI_L1_HARD_MAX_BYTES)
    ) {
      return undefined;
    }
    normalized.maxIndexBytes = Math.min(
      WIKI_L1_HARD_MAX_BYTES,
      Math.max(WIKI_CONFIG_MIN_BYTES, record.maxIndexBytes),
    );
  }

  return normalized;
}
