import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { lintCompiledWiki, parseWikiFrontmatter } from './linter.js';
import { buildWikiTemplateBundle } from './templates.js';
import {
  countWikiLines,
  truncateUtf8Bytes,
  WIKI_DIR_TO_PAGE_TYPE,
  WIKI_INBOX_KINDS,
  WIKI_INBOX_MAX_LINES,
  WIKI_L1_DEFAULT_MAX_LINES,
  WIKI_L1_HARD_MAX_BYTES,
  WIKI_L1_HARD_MAX_LINES,
  WIKI_PAGE_DIRS,
  WIKI_PAGE_TYPES,
  WIKI_TEMPLATES,
  type WikiInboxKind,
  type WikiInboxNoteInput,
  type WikiInboxNoteResult,
  type WikiInitResult,
  type WikiPageType,
  type WikiTemplateId,
} from './types.js';

const RENDER_L1_DEFAULT_MAX_BYTES = 1600;
const MAX_SLUG_LENGTH = 32;
const MAX_INBOX_REFS = 16;
const MAX_COLLISION_ATTEMPTS = 32;
const SINGLE_LINE_CONTROL_RE = /[\x00-\x1f\x7f]/g;
const BODY_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})/;

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosix(pathStr: string): string {
  return pathStr.split(sep).join('/');
}

function isPathInsideRoot(candidateAbs: string, rootAbs: string): boolean {
  const rel = relative(rootAbs, candidateAbs);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../')) {
    return false;
  }
  return !isAbsolute(rel);
}

function validateWikiDirArg(wikiDir: string): string {
  if (typeof wikiDir !== 'string' || SINGLE_LINE_CONTROL_RE.test(wikiDir)) {
    throw new Error('Invalid wikiDir: must be a non-empty path without control characters');
  }
  const trimmed = wikiDir.trim();
  if (trimmed.length === 0) {
    throw new Error('Invalid wikiDir: path must not be empty');
  }
  return resolve(trimmed);
}

function tryLstat(targetPath: string): Stats | undefined {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return undefined;
    }
    throw err;
  }
}

/**
 * Validates that `wikiDir` itself is not a symlink (and if present, is a real
 * directory), optionally creates it, and returns its canonical path.
 */
function ensureSafeWikiRootDir(wikiDir: string, createIfMissing: boolean): string | undefined {
  const absRoot = validateWikiDirArg(wikiDir);
  const existing = tryLstat(absRoot);
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error(`Refusing to operate on symlinked wiki root: ${absRoot}`);
    }
    if (!existing.isDirectory()) {
      throw new Error(`Wiki root path exists and is not a directory: ${absRoot}`);
    }
    return realpathSync(absRoot);
  }

  if (!createIfMissing) {
    return undefined;
  }

  mkdirSync(absRoot, { recursive: true });
  const created = lstatSync(absRoot);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error(`Wiki root path is not a safe directory: ${absRoot}`);
  }
  return realpathSync(absRoot);
}

/**
 * Verifies every directory segment under `canonicalRoot` is a real directory
 * (never a symlink) whose realpath stays strictly inside `canonicalRoot`.
 * Optionally creates missing segments.
 */
function ensureSafeSubdir(
  canonicalRoot: string,
  relPosixDir: string,
  createIfMissing: boolean,
): string {
  const segments = relPosixDir.split('/').filter((seg) => seg.length > 0 && seg !== '.');
  let current = canonicalRoot;
  for (const segment of segments) {
    if (segment === '..') {
      throw new Error(`Refusing parent traversal inside wiki: ${relPosixDir}`);
    }
    current = join(current, segment);
    const st = tryLstat(current);
    if (st) {
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to traverse symlinked directory inside wiki: ${relPosixDir}`);
      }
      if (!st.isDirectory()) {
        throw new Error(`Expected directory inside wiki, found non-directory: ${relPosixDir}`);
      }
    } else if (createIfMissing) {
      mkdirSync(current);
    } else {
      continue;
    }
    const realCurrent = realpathSync(current);
    if (!isPathInsideRoot(realCurrent, canonicalRoot)) {
      throw new Error(`Wiki subdirectory resolves outside wiki root: ${relPosixDir}`);
    }
  }
  return current;
}

function assertSafeTargetFile(
  canonicalRoot: string,
  relPosixPath: string,
  allowExistingRegularFile: boolean,
): string {
  const parentRel = toPosix(dirname(relPosixPath));
  if (parentRel !== '.' && parentRel !== '') {
    ensureSafeSubdir(canonicalRoot, parentRel, false);
  }
  const targetPath = join(canonicalRoot, ...relPosixPath.split('/'));
  const parentAbs = dirname(targetPath);
  if (existsSync(parentAbs)) {
    const realParent = realpathSync(parentAbs);
    if (!isPathInsideRoot(realParent, canonicalRoot)) {
      throw new Error(`Parent directory resolves outside wiki root: ${relPosixPath}`);
    }
  }

  const st = tryLstat(targetPath);
  if (st) {
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to write through symlink inside wiki: ${relPosixPath}`);
    }
    if (!st.isFile()) {
      throw new Error(`Refusing to overwrite non-regular file inside wiki: ${relPosixPath}`);
    }
    if (!allowExistingRegularFile) {
      throw new Error(
        `Refusing to overwrite existing wiki file ${relPosixPath} in ${canonicalRoot}; pass overwrite: true to overwrite`,
      );
    }
  }
  return targetPath;
}

function writeFileAtomicallyNoFollow(
  canonicalRoot: string,
  relPosixPath: string,
  content: string,
  overwrite: boolean,
): void {
  const parentRel = toPosix(dirname(relPosixPath));
  const parentAbs =
    parentRel !== '.' && parentRel !== ''
      ? ensureSafeSubdir(canonicalRoot, parentRel, true)
      : canonicalRoot;
  const targetPath = assertSafeTargetFile(canonicalRoot, relPosixPath, overwrite);
  const noFollowFlag = constants.O_NOFOLLOW ?? 0;

  if (!overwrite) {
    const fd = openSync(
      targetPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollowFlag,
      0o644,
    );
    try {
      writeFileSync(fd, content, 'utf8');
    } catch (err) {
      try {
        unlinkSync(targetPath);
      } catch {
        // Best-effort cleanup of partially written file.
      }
      throw err;
    } finally {
      closeSync(fd);
    }
    return;
  }

  // Overwrite path: stage to exclusive temp file inside verified parent dir, then rename atomically.
  const tmpName = `.tmp-wiki-${process.pid}-${randomBytes(6).toString('hex')}`;
  const tmpPath = join(parentAbs, tmpName);
  const fd = openSync(
    tmpPath,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollowFlag,
    0o644,
  );
  try {
    writeFileSync(fd, content, 'utf8');
  } catch (err) {
    closeSync(fd);
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup.
    }
    throw err;
  }
  closeSync(fd);

  try {
    assertSafeTargetFile(canonicalRoot, relPosixPath, true);
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup.
    }
    throw err;
  }
}

function sanitizeSingleLine(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(SINGLE_LINE_CONTROL_RE, ' ').replace(/\s+/g, ' ').trim();
}

function sanitizeMultilineBody(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n?/g, '\n')
    .replace(BODY_CONTROL_RE, '')
    .replace(/\t/g, '  ')
    .trim();
}

function toSlug(raw: string): string {
  const ascii = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/g, '');
  if (ascii.length > 0) return ascii;
  const hash = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 8);
  return `u-${hash}`;
}

function resolveDatePrefix(createdAt?: string): string {
  if (createdAt === undefined) {
    const now = new Date();
    const y = now.getUTCFullYear();
    const m = String(now.getUTCMonth() + 1).padStart(2, '0');
    const d = String(now.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const cleaned = sanitizeSingleLine(createdAt);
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

/**
 * Initializes a new Compiled Wiki directory from pure TypeScript starter templates,
 * creates all canonical directories, rejects symlinked roots/subdirectories/targets
 * even when `overwrite: true`, refuses to overwrite existing files unless `overwrite: true`,
 * and verifies the result with `lintCompiledWiki`.
 */
export function initCompiledWiki(
  wikiDir: string,
  opts?: { template?: WikiTemplateId; overwrite?: boolean; now?: Date },
): WikiInitResult {
  const template: WikiTemplateId = opts?.template ?? 'personal';
  const overwrite = opts?.overwrite === true;

  if (!(WIKI_TEMPLATES as readonly string[]).includes(template)) {
    throw new Error(
      `Unsupported wiki template "${String(template)}"; expected one of: ${WIKI_TEMPLATES.join(', ')}`,
    );
  }

  const bundle = buildWikiTemplateBundle(template, opts?.now ?? new Date());
  const relPaths = Object.keys(bundle.files).sort(compareAscii);
  const requiredDirs = ['inbox', ...Object.values(WIKI_PAGE_DIRS)];

  // Pre-check existing wiki root, directories, and target files BEFORE mutating disk.
  const existingCanonicalRoot = ensureSafeWikiRootDir(wikiDir, false);
  if (existingCanonicalRoot) {
    for (const dirName of requiredDirs) {
      ensureSafeSubdir(existingCanonicalRoot, dirName, false);
    }
    if (!overwrite) {
      const indexSt = tryLstat(join(existingCanonicalRoot, 'index.md'));
      if (indexSt) {
        if (indexSt.isSymbolicLink()) {
          throw new Error('Refusing to write through symlink inside wiki: index.md');
        }
        throw new Error(
          `Compiled wiki already exists at ${existingCanonicalRoot} (index.md already exists); pass overwrite: true to overwrite`,
        );
      }
    }
    for (const relPath of relPaths) {
      assertSafeTargetFile(existingCanonicalRoot, relPath, overwrite);
    }
  }

  const canonicalRoot = ensureSafeWikiRootDir(wikiDir, true)!;
  for (const dirName of requiredDirs) {
    ensureSafeSubdir(canonicalRoot, dirName, true);
  }

  for (const relPath of relPaths) {
    writeFileAtomicallyNoFollow(
      canonicalRoot,
      relPath,
      bundle.files[relPath] ?? '',
      overwrite,
    );
  }

  const lint = lintCompiledWiki(canonicalRoot);
  return {
    root: canonicalRoot,
    template,
    createdFiles: relPaths,
    lint,
  };
}

/**
 * Atomically writes a zero-conflict inbox staging note via an exclusive temp file
 * (`O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW`, mode `0o600`) linked atomically to a
 * collision-free filename inside a symlink-verified `inbox/` directory, enforcing the
 * hard `<= 50`-line budget and sanitizing control characters.
 */
export function writeWikiInboxNote(
  wikiDir: string,
  input: WikiInboxNoteInput,
): WikiInboxNoteResult {
  const source = sanitizeSingleLine(input?.source);
  const entity = sanitizeSingleLine(input?.entity);
  const title = sanitizeSingleLine(input?.title);
  const body = sanitizeMultilineBody(input?.body);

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
    ? input.refs.map((entry) => sanitizeSingleLine(entry)).filter((entry) => entry.length > 0)
    : [];
  const refsTruncated = rawRefs.length > MAX_INBOX_REFS;
  const refs = refsTruncated ? rawRefs.slice(0, MAX_INBOX_REFS) : rawRefs;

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

  const canonicalRoot = ensureSafeWikiRootDir(wikiDir, true)!;
  const inboxDir = ensureSafeSubdir(canonicalRoot, 'inbox', true);

  const sourceSlug = toSlug(source);
  const entitySlug = toSlug(entity);
  const baseStem = `${datePrefix}-${sourceSlug}-${entitySlug}`;

  const noFollowFlag = constants.O_NOFOLLOW ?? 0;
  const openFlags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollowFlag;

  // Stage full note content to an exclusive 0o600 temp file inside verified inboxDir,
  // then publish atomically via hard link + unlink so readers never see partial writes
  // and concurrent writers never overwrite each other.
  const tmpPath = join(
    inboxDir,
    `.tmp-inbox-${process.pid}-${randomBytes(6).toString('hex')}.tmp`,
  );
  const tmpFd = openSync(tmpPath, openFlags, 0o600);
  try {
    writeFileSync(tmpFd, content, 'utf8');
  } catch (writeErr) {
    closeSync(tmpFd);
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw writeErr;
  }
  closeSync(tmpFd);

  let lastError: unknown;
  try {
    for (let attempt = 0; attempt < MAX_COLLISION_ATTEMPTS; attempt += 1) {
      const filename =
        attempt === 0
          ? `${baseStem}.md`
          : `${baseStem}-${randomBytes(3).toString('hex')}.md`;
      const candidatePath = join(inboxDir, filename);

      try {
        linkSync(tmpPath, candidatePath);
        return {
          path: candidatePath,
          filename,
          lineCount,
          truncated,
        };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EEXIST') {
          lastError = err;
          continue;
        }
        if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOSYS') {
          // Fallback for filesystems without hard-link support. The temp note is
          // already fully written and closed in the SAME directory, so publish it
          // with an atomic rename instead of O_EXCL-creating the final name and
          // writing it in place (which exposed a 0-byte window to concurrent
          // linter/readers). The collision suffix makes an overwrite negligible;
          // the outer finally best-effort-removes the now-renamed temp.
          try {
            renameSync(tmpPath, candidatePath);
          } catch (renameErr) {
            if ((renameErr as NodeJS.ErrnoException)?.code === 'EEXIST') {
              lastError = renameErr;
              continue;
            }
            throw renameErr;
          }
          return {
            path: candidatePath,
            filename,
            lineCount,
            truncated,
          };
        }
        throw err;
      }
    }
  } finally {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup of temp file.
    }
  }

  throw new Error(
    `Unable to allocate unique inbox note filename for "${baseStem}" after ${MAX_COLLISION_ATTEMPTS} attempts: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
  );
}

interface L1Candidate {
  readonly isFormal: boolean;
  readonly tag: string;
  readonly relPath: string;
  readonly summary: string;
  readonly stemLower: string;
  readonly entityLower: string;
  readonly titleLower: string;
  readonly pathLower: string;
  readonly summaryLower: string;
}

function collectSafeMarkdownUnder(
  dirAbs: string,
  canonicalRoot: string,
): Array<{ absPath: string; relPath: string }> {
  const dirStat = tryLstat(dirAbs);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return [];

  const results: Array<{ absPath: string; relPath: string }> = [];
  const visitedDirs = new Set<string>([canonicalRoot]);
  try {
    const realStart = realpathSync(dirAbs);
    if (!isPathInsideRoot(realStart, canonicalRoot)) return [];
    visitedDirs.add(realStart);
  } catch {
    return [];
  }

  const visit = (currentDir: string): void => {
    const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
      compareAscii(a.name, b.name),
    );
    for (const entry of entries) {
      // Skip ALL symlinks inside the wiki (consistent with lintCompiledWiki & pointer.ts).
      if (entry.isSymbolicLink()) continue;
      const absPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        try {
          const realChild = realpathSync(absPath);
          if (isPathInsideRoot(realChild, canonicalRoot) && !visitedDirs.has(realChild)) {
            visitedDirs.add(realChild);
            visit(absPath);
          }
        } catch {
          continue;
        }
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        results.push({ absPath, relPath: toPosix(relative(canonicalRoot, absPath)) });
      }
    }
  };

  visit(dirAbs);
  results.sort((a, b) => compareAscii(a.relPath, b.relPath));
  return results;
}

function extractFirstHeading(body: string): string {
  for (const line of body.split(/\r?\n/)) {
    const match = /^#\s+(.+)$/.exec(line.trim());
    if (match && match[1]) {
      return sanitizeSingleLine(match[1]);
    }
  }
  return '';
}

function tokenizeForMatch(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9\u4e00-\u9fff]+/u)
      .filter((token) => token.length > 0),
  );
}

function scoreCandidate(candidate: L1Candidate, entities: readonly string[]): number {
  if (entities.length === 0) return 0;
  const tokens = tokenizeForMatch(
    `${candidate.stemLower} ${candidate.titleLower} ${candidate.entityLower}`,
  );
  let score = 0;
  for (const entity of entities) {
    if (
      candidate.stemLower === entity ||
      (candidate.entityLower.length > 0 && candidate.entityLower === entity) ||
      candidate.titleLower === entity
    ) {
      score += 100;
    } else if (tokens.has(entity)) {
      score += 80;
    } else if (
      candidate.pathLower.includes(entity) ||
      candidate.titleLower.includes(entity) ||
      (candidate.entityLower.length > 0 && candidate.entityLower.includes(entity))
    ) {
      score += 50;
    } else if (candidate.summaryLower.includes(entity)) {
      score += 20;
    }
  }
  return score;
}

function resolveFiniteLimit(
  rawValue: number | undefined,
  defaultValue: number,
  hardMax: number,
): number {
  if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) {
    return defaultValue;
  }
  return Math.min(hardMax, Math.max(0, Math.floor(rawValue)));
}

/**
 * Renders compact L1 pointer lines (`[type] relative/path.md — summary`) from
 * formal pages' frontmatter and pending `inbox/*.md` titles, ranking entries
 * matching `relevantEntities` first while strictly respecting `maxLines` (default 200)
 * and UTF-8 `maxBytes` (default 1600).
 */
export function renderWikiL1Index(
  wikiDir: string,
  opts?: { maxLines?: number; maxBytes?: number; relevantEntities?: readonly string[] },
): string[] {
  const maxLines = resolveFiniteLimit(
    opts?.maxLines,
    WIKI_L1_DEFAULT_MAX_LINES,
    WIKI_L1_HARD_MAX_LINES,
  );
  const maxBytes = resolveFiniteLimit(
    opts?.maxBytes,
    RENDER_L1_DEFAULT_MAX_BYTES,
    WIKI_L1_HARD_MAX_BYTES,
  );
  if (maxLines === 0 || maxBytes === 0) {
    return [];
  }

  const root = validateWikiDirArg(wikiDir);
  if (!existsSync(root)) return [];

  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(root);
    if (!statSync(canonicalRoot).isDirectory()) return [];
  } catch {
    return [];
  }

  const candidates: L1Candidate[] = [];

  for (const dirName of Object.values(WIKI_PAGE_DIRS)) {
    const expectedType = WIKI_DIR_TO_PAGE_TYPE[dirName]!;
    const dirAbs = join(canonicalRoot, dirName);
    for (const file of collectSafeMarkdownUnder(dirAbs, canonicalRoot)) {
      const content = readFileSync(file.absPath, 'utf8');
      const parsed = parseWikiFrontmatter(content);
      const fm = parsed.ok ? parsed.data : undefined;
      const stem = basename(file.relPath, '.md');
      const rawType = fm?.type;
      const pageType: WikiPageType =
        typeof rawType === 'string' && (WIKI_PAGE_TYPES as readonly string[]).includes(rawType)
          ? (rawType as WikiPageType)
          : expectedType;
      const title =
        sanitizeSingleLine(fm?.title) || extractFirstHeading(parsed.body) || stem;
      const summary = sanitizeSingleLine(fm?.summary) || title;

      candidates.push({
        isFormal: true,
        tag: pageType,
        relPath: file.relPath,
        summary,
        stemLower: stem.toLowerCase(),
        entityLower: '',
        titleLower: title.toLowerCase(),
        pathLower: file.relPath.toLowerCase(),
        summaryLower: summary.toLowerCase(),
      });
    }
  }

  const inboxDir = join(canonicalRoot, 'inbox');
  for (const file of collectSafeMarkdownUnder(inboxDir, canonicalRoot)) {
    if (file.relPath.toLowerCase() === 'inbox/readme.md') continue;
    const content = readFileSync(file.absPath, 'utf8');
    const parsed = parseWikiFrontmatter(content);
    const fm = parsed.ok ? parsed.data : undefined;
    const stem = basename(file.relPath, '.md');
    const title =
      sanitizeSingleLine(fm?.title) || extractFirstHeading(parsed.body) || stem;
    const entity = sanitizeSingleLine(fm?.entity);

    candidates.push({
      isFormal: false,
      tag: 'inbox',
      relPath: file.relPath,
      summary: title,
      stemLower: stem.toLowerCase(),
      entityLower: entity.toLowerCase(),
      titleLower: title.toLowerCase(),
      pathLower: file.relPath.toLowerCase(),
      summaryLower: title.toLowerCase(),
    });
  }

  const normalizedEntities = (opts?.relevantEntities ?? [])
    .map((entry) => sanitizeSingleLine(entry).toLowerCase())
    .filter((entry) => entry.length > 0);

  const ranked = candidates
    .map((candidate) => ({
      candidate,
      score: scoreCandidate(candidate, normalizedEntities),
    }))
    .sort((a, b) => {
      const aMatched = a.score > 0;
      const bMatched = b.score > 0;
      if (aMatched !== bMatched) return aMatched ? -1 : 1;
      if (a.candidate.isFormal !== b.candidate.isFormal) {
        return a.candidate.isFormal ? -1 : 1;
      }
      if (b.score !== a.score) return b.score - a.score;
      return compareAscii(a.candidate.relPath, b.candidate.relPath);
    });

  const lines: string[] = [];
  let usedBytes = 0;

  for (const { candidate } of ranked) {
    if (lines.length >= maxLines) break;
    const separatorBytes = lines.length > 0 ? 1 : 0; // '\n'
    const remainingBytes = maxBytes - usedBytes - separatorBytes;
    if (remainingBytes <= 0) break;

    const prefix = `[${candidate.tag}] ${candidate.relPath} — `;
    const fullLine = `${prefix}${candidate.summary}`;
    const fullBytes = Buffer.byteLength(fullLine, 'utf8');

    if (fullBytes <= remainingBytes) {
      lines.push(fullLine);
      usedBytes += separatorBytes + fullBytes;
      continue;
    }

    const prefixBytes = Buffer.byteLength(prefix, 'utf8');
    const ellipsis = '…';
    const ellipsisBytes = Buffer.byteLength(ellipsis, 'utf8');
    if (prefixBytes + ellipsisBytes <= remainingBytes) {
      const budgetForSummary = remainingBytes - prefixBytes - ellipsisBytes;
      const { text: clippedSummary } = truncateUtf8Bytes(candidate.summary, budgetForSummary);
      const clippedLine = `${prefix}${clippedSummary}${ellipsis}`;
      const clippedBytes = Buffer.byteLength(clippedLine, 'utf8');
      if (clippedBytes <= remainingBytes) {
        lines.push(clippedLine);
        usedBytes += separatorBytes + clippedBytes;
      }
    }
    break;
  }

  return lines;
}
