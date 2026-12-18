import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import {
  acquireWikiLock,
  countLines,
  FORBIDDEN_OBJECT_KEYS,
  isPathInsideRoot,
  isPlainRecord,
  readBoundedFileNoFollow,
  resolveSafePath,
  safeJsonParse,
  sanitizeMultiline,
  sanitizeSingleLine,
  scrubText,
  SecurityError,
  toSlug,
  tryLstat,
  validateGitSha,
  validateSafeFilenameId,
} from './security.js';
import {
  WIKI_DIR_TO_PAGE_TYPE,
  WIKI_INBOX_KINDS,
  type NormalizedLintReport,
  type PersistedState,
  type WikiCommitItem,
  type WikiConfig,
  type WikiInboxKind,
  type WikiInboxNoteItem,
  type WikiLintError,
  type WikiLintWarning,
  type WikiPageMeta,
  type WikiSummaryItem,
} from './types.js';

const MAX_WIKI_FILE_BYTES = 1024 * 1024;
const MAX_FRONTMATTER_BYTES = 16 * 1024;
const MAX_INBOX_LINES = 50;
const MAX_DIFF_BYTES = 2 * 1024 * 1024;
const EXTERNAL_URL_RE = /^(?:https?|mailto|tel|data):/i;
const GIT_TIMEOUT_MS = 30_000;
const LINT_TIMEOUT_MS = 30_000;

export type WikiLintRunner = (wiki: WikiConfig) => NormalizedLintReport;

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosix(p: string): string {
  return p.split(sep).join('/');
}

function parseYamlScalar(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null' || trimmed === '~') return null;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return safeJsonParse<string>(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    try {
      const parsed = safeJsonParse<unknown>(trimmed);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      const inner = trimmed.slice(1, -1).trim();
      if (!inner) return [];
      return inner.split(',').map((part) => parseYamlScalar(part));
    }
  }
  return trimmed;
}

/**
 * Safe bounded YAML frontmatter parser. Rejects YAML anchors/aliases to avoid
 * billion-laughs expansion and rejects prototype-pollution keys.
 */
export function parseSafeFrontmatter(rawContent: string): {
  ok: boolean;
  data: Record<string, unknown>;
  body: string;
} {
  const content = rawContent.startsWith('\uFEFF') ? rawContent.slice(1) : rawContent;
  const lines = content.split(/\r?\n/);
  if (lines.length === 0 || !/^---[ \t]*$/.test(lines[0] ?? '')) {
    return { ok: false, data: {}, body: content };
  }
  let closingIdx = -1;
  let byteCount = 0;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (/^---[ \t]*$/.test(line)) {
      closingIdx = i;
      break;
    }
    byteCount += Buffer.byteLength(line, 'utf8') + 1;
    if (byteCount > MAX_FRONTMATTER_BYTES) {
      return { ok: false, data: {}, body: content };
    }
  }
  if (closingIdx === -1) {
    return { ok: false, data: {}, body: content };
  }

  const data: Record<string, unknown> = {};
  let currentListKey: string | null = null;

  for (let i = 1; i < closingIdx; i += 1) {
    const line = lines[i] ?? '';
    if (!line.trim() || /^\s*#/.test(line)) continue;
    // Reject YAML anchors/aliases to prevent YAML bomb attacks.
    if (/^[ \t]*(?:[A-Za-z0-9_-]+:\s*|-\s*)[&*]/.test(line)) {
      return { ok: false, data: {}, body: lines.slice(closingIdx + 1).join('\n') };
    }
    const listMatch = /^[ \t]+-\s*(.*)$/.exec(line);
    if (listMatch && currentListKey) {
      const existing = data[currentListKey];
      if (Array.isArray(existing) && existing.length < 256) {
        existing.push(parseYamlScalar(listMatch[1] ?? ''));
      }
      continue;
    }
    const kvMatch = /^([A-Za-z_][A-Za-z0-9_-]*):[ \t]*(.*)$/.exec(line);
    if (!kvMatch) {
      currentListKey = null;
      continue;
    }
    const key = kvMatch[1]!;
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      currentListKey = null;
      continue;
    }
    const rest = kvMatch[2] ?? '';
    if (rest.trim() === '') {
      data[key] = [];
      currentListKey = key;
    } else {
      data[key] = parseYamlScalar(rest);
      currentListKey = null;
    }
  }

  return {
    ok: true,
    data,
    body: lines.slice(closingIdx + 1).join('\n'),
  };
}

export function extractRelativeLinks(markdown: string, sourceRelPath: string, canonicalRoot: string): string[] {
  const links: string[] = [];
  const seen = new Set<string>();
  const baseDir = dirname(resolve(canonicalRoot, sourceRelPath));
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  let inFence = false;

  for (const line of lines) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    // Strip inline code spans simply so code examples are not counted as links.
    const cleaned = line.replace(/`[^`]*`/g, '');
    const re = /(?<!!)\[[^\]]*\]\(([^)\r\n]+)\)/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(cleaned)) !== null) {
      let target = (match[1] ?? '').trim();
      if (!target) continue;
      if (target.startsWith('<') && target.includes('>')) {
        target = target.slice(1, target.indexOf('>')).trim();
      } else {
        const spaceIdx = target.search(/\s/);
        if (spaceIdx > 0) target = target.slice(0, spaceIdx);
      }
      if (!target || target.startsWith('#') || EXTERNAL_URL_RE.test(target) || target.startsWith('/')) {
        continue;
      }
      const noHash = target.split('#')[0] ?? '';
      const noQuery = noHash.split('?')[0] ?? '';
      if (!noQuery) continue;
      let decoded = noQuery;
      try { decoded = decodeURIComponent(noQuery); } catch { decoded = noQuery; }
      const resolved = resolve(baseDir, decoded);
      if (!isPathInsideRoot(resolved, canonicalRoot)) continue;
      const rel = toPosix(relative(canonicalRoot, resolved));
      if (!seen.has(rel)) {
        seen.add(rel);
        links.push(rel);
      }
    }
  }
  return links.sort(compareAscii);
}

export function walkWikiMarkdown(canonicalRoot: string): string[] {
  const results: string[] = [];
  const visited = new Set<string>([canonicalRoot]);

  const visit = (dirAbs: string): void => {
    let entries;
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      if (entry.isSymbolicLink()) continue;
      const abs = join(dirAbs, entry.name);
      if (entry.isDirectory()) {
        try {
          const real = realpathSync(abs);
          if (isPathInsideRoot(real, canonicalRoot) && !visited.has(real)) {
            visited.add(real);
            visit(real);
          }
        } catch {
          continue;
        }
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        results.push(toPosix(relative(canonicalRoot, abs)));
      }
    }
  };

  visit(canonicalRoot);
  return results.sort(compareAscii);
}

function getCanonicalWikiRoot(wiki: WikiConfig): string {
  const abs = resolve(wiki.root);
  const st = tryLstat(abs);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    throw new SecurityError('wiki_root_invalid', `Wiki root is missing or unsafe for "${wiki.id}"`, 404);
  }
  return realpathSync(abs);
}

function readOptionalWikiText(canonicalRoot: string, relPath: string): string {
  const abs = join(canonicalRoot, ...relPath.split('/'));
  const st = tryLstat(abs);
  if (!st || st.isSymbolicLink() || !st.isFile()) return '';
  try {
    return readBoundedFileNoFollow(abs, MAX_WIKI_FILE_BYTES).toString('utf8');
  } catch {
    return '';
  }
}

export function readWikiTree(
  wiki: WikiConfig,
  lintReport?: NormalizedLintReport,
): {
  wikiId: string;
  indexMd: string;
  schemaMd: string;
  logMd: string;
  pages: WikiPageMeta[];
  inbox: WikiInboxNoteItem[];
  lint: { ok: boolean; errors: WikiLintError[]; warnings: WikiLintWarning[] };
} {
  const canonicalRoot = getCanonicalWikiRoot(wiki);
  const indexMd = readOptionalWikiText(canonicalRoot, 'index.md');
  const schemaMd = readOptionalWikiText(canonicalRoot, 'SCHEMA.md');
  const logMd = readOptionalWikiText(canonicalRoot, 'log.md');
  const allFiles = walkWikiMarkdown(canonicalRoot);

  const pages: WikiPageMeta[] = [];
  const inbox: WikiInboxNoteItem[] = [];

  for (const relPath of allFiles) {
    const topDir = relPath.split('/')[0] ?? '';
    const expectedType = WIKI_DIR_TO_PAGE_TYPE[topDir];
    if (expectedType) {
      const content = readOptionalWikiText(canonicalRoot, relPath);
      const parsed = parseSafeFrontmatter(content);
      const fm = parsed.data;
      const stem = basename(relPath, '.md');
      const title = typeof fm.title === 'string' && fm.title.trim() ? fm.title.trim() : stem;
      const type = typeof fm.type === 'string' && fm.type.trim() ? fm.type.trim() : expectedType;
      const updated = typeof fm.updated === 'string' ? fm.updated.trim() : '';
      const summary = typeof fm.summary === 'string' && fm.summary.trim() ? fm.summary.trim() : title;
      const sources = Array.isArray(fm.sources)
        ? fm.sources.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        : [];
      pages.push({
        path: relPath,
        type,
        title,
        updated,
        summary,
        sources,
        links: extractRelativeLinks(parsed.body, relPath, canonicalRoot),
        bytes: Buffer.byteLength(content, 'utf8'),
        lines: countLines(content),
      });
    } else if (relPath.startsWith('inbox/') && relPath.toLowerCase() !== 'inbox/readme.md') {
      const content = readOptionalWikiText(canonicalRoot, relPath);
      const parsed = parseSafeFrontmatter(content);
      const fm = parsed.data;
      inbox.push({
        filename: basename(relPath),
        relPath,
        ...(typeof fm.source === 'string' ? { source: fm.source } : {}),
        ...(typeof fm.entity === 'string' ? { entity: fm.entity } : {}),
        ...(typeof fm.kind === 'string' ? { kind: fm.kind } : {}),
        ...(typeof fm.title === 'string' ? { title: fm.title } : {}),
        ...(typeof fm.confidence === 'string' ? { confidence: fm.confidence } : {}),
        ...(typeof fm.created === 'string' ? { createdAt: fm.created } : {}),
        content,
      });
    }
  }

  return {
    wikiId: wiki.id,
    indexMd,
    schemaMd,
    logMd,
    pages,
    inbox,
    lint: lintReport
      ? { ok: lintReport.ok, errors: lintReport.errors, warnings: lintReport.warnings }
      : { ok: true, errors: [], warnings: [] },
  };
}

export function readWikiPage(wiki: WikiConfig, rawRelPath: string): {
  path: string;
  content: string;
  frontmatter: Record<string, unknown>;
  backlinks: string[];
} {
  const canonicalRoot = getCanonicalWikiRoot(wiki);
  const resolved = resolveSafePath(canonicalRoot, rawRelPath, { mustExist: true });
  if (!resolved.relPath.endsWith('.md')) {
    throw new SecurityError('invalid_wiki_page', 'Wiki page path must end with .md', 400);
  }
  const content = readBoundedFileNoFollow(resolved.absPath, MAX_WIKI_FILE_BYTES).toString('utf8');
  const parsed = parseSafeFrontmatter(content);

  const backlinks: string[] = [];
  for (const otherRel of walkWikiMarkdown(canonicalRoot)) {
    if (otherRel === resolved.relPath) continue;
    const otherContent = readOptionalWikiText(canonicalRoot, otherRel);
    const links = extractRelativeLinks(otherContent, otherRel, canonicalRoot);
    if (links.includes(resolved.relPath)) {
      backlinks.push(otherRel);
    }
  }

  return {
    path: resolved.relPath,
    content,
    frontmatter: parsed.data,
    backlinks: backlinks.sort(compareAscii),
  };
}

export function writeWikiInboxNoteSafe(
  wiki: WikiConfig,
  input: {
    source: string;
    entity: string;
    title: string;
    body: string;
    kind?: string;
    confidence?: string;
    ref?: string;
    refs?: string[];
    deterministicFilename?: string;
  },
  salt: string,
): { filename: string; lineCount: number; alreadyExisted?: boolean } {
  const canonicalRoot = getCanonicalWikiRoot(wiki);
  const scrubOpts = { salt, redactImIds: wiki.strictPrivacy, stripHostPaths: true };
  const source = sanitizeSingleLine(scrubText(input.source, scrubOpts), 128);
  const entity = sanitizeSingleLine(scrubText(input.entity, scrubOpts), 128);
  const title = sanitizeSingleLine(scrubText(input.title, scrubOpts), 256);
  const body = sanitizeMultiline(scrubText(input.body, scrubOpts), 16384);

  if (!source) throw new SecurityError('invalid_inbox_note', 'source is required', 400);
  if (!entity) throw new SecurityError('invalid_inbox_note', 'entity is required', 400);
  if (!title) throw new SecurityError('invalid_inbox_note', 'title is required', 400);
  if (!body) throw new SecurityError('invalid_inbox_note', 'body is required', 400);

  const kindRaw = input.kind ?? 'topic';
  if (!(WIKI_INBOX_KINDS as readonly string[]).includes(kindRaw)) {
    throw new SecurityError('invalid_inbox_kind', `Invalid inbox kind: ${kindRaw}`, 400);
  }
  const kind = kindRaw as WikiInboxKind;

  let confidence: 'low' | 'medium' | 'high' | undefined;
  if (input.confidence !== undefined) {
    if (input.confidence !== 'low' && input.confidence !== 'medium' && input.confidence !== 'high') {
      throw new SecurityError('invalid_inbox_confidence', 'confidence must be low, medium, or high', 400);
    }
    confidence = input.confidence;
  }

  const refs: string[] = [];
  if (typeof input.ref === 'string' && input.ref.trim()) {
    refs.push(sanitizeSingleLine(scrubText(input.ref, scrubOpts), 256));
  }
  if (Array.isArray(input.refs)) {
    for (const r of input.refs.slice(0, 16)) {
      if (typeof r === 'string' && r.trim()) {
        refs.push(sanitizeSingleLine(scrubText(r, scrubOpts), 256));
      }
    }
  }

  const datePrefix = new Date().toISOString().slice(0, 10);
  const buildHeader = (truncated: boolean): string[] => {
    const h = [
      '---',
      `title: ${JSON.stringify(title)}`,
      `source: ${JSON.stringify(source)}`,
      `entity: ${JSON.stringify(entity)}`,
      `kind: ${kind}`,
      `created: ${datePrefix}`,
    ];
    if (confidence) h.push(`confidence: ${confidence}`);
    if (refs.length > 0) h.push(`refs: ${JSON.stringify(refs)}`);
    if (truncated) h.push('truncated: true');
    h.push('---', '', `# ${title}`, '');
    return h;
  };

  let bodyLines = body.split('\n');
  let headerLines = buildHeader(false);
  if (headerLines.length + bodyLines.length > MAX_INBOX_LINES) {
    headerLines = buildHeader(true);
    const avail = Math.max(0, MAX_INBOX_LINES - headerLines.length);
    if (avail === 0) bodyLines = [];
    else if (avail === 1) bodyLines = ['... (truncated)'];
    else bodyLines = [...bodyLines.slice(0, avail - 1), '... (truncated)'];
  }

  const finalContent = `${[...headerLines, ...bodyLines].slice(0, MAX_INBOX_LINES).join('\n')}\n`;
  const inboxDir = join(canonicalRoot, 'inbox');
  const inboxStat = tryLstat(inboxDir);
  if (inboxStat) {
    if (inboxStat.isSymbolicLink() || !inboxStat.isDirectory()) {
      throw new SecurityError('unsafe_inbox_dir', 'Wiki inbox directory is unsafe', 400);
    }
    if (!isPathInsideRoot(realpathSync(inboxDir), canonicalRoot)) {
      throw new SecurityError('unsafe_inbox_dir', 'Wiki inbox escapes root', 403);
    }
  } else {
    mkdirSync(inboxDir, { recursive: true, mode: 0o755 });
  }

  const baseStem = `${datePrefix}-${toSlug(source, 32, 'src-')}-${toSlug(entity, 32, 'item-')}`;
  let fixedFilename: string | undefined;
  if (input.deterministicFilename !== undefined) {
    const safeName = validateSafeFilenameId(input.deterministicFilename, 'inbox_filename');
    if (!safeName.endsWith('.md')) {
      throw new SecurityError('invalid_inbox_filename', 'deterministicFilename must end with .md', 400);
    }
    fixedFilename = safeName;
    const existing = tryLstat(join(inboxDir, fixedFilename));
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new SecurityError('unsafe_inbox_file', 'Existing inbox filename is unsafe', 400);
      }
      return { filename: fixedFilename, lineCount: countLines(finalContent), alreadyExisted: true };
    }
  }
  const tmpPath = join(inboxDir, `.tmp-inbox-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  const flags =
    constants.O_CREAT
    | constants.O_EXCL
    | constants.O_WRONLY
    | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW);
  const buf = Buffer.from(finalContent, 'utf8');
  const fd = openSync(tmpPath, flags, 0o600);
  try {
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
    fsyncSync(fd);
  } catch (err) {
    try { closeSync(fd); } catch { /* ignore */ }
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
  closeSync(fd);

  try {
    if (fixedFilename) {
      try {
        linkSync(tmpPath, join(inboxDir, fixedFilename));
        return { filename: fixedFilename, lineCount: countLines(finalContent) };
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
          return { filename: fixedFilename, lineCount: countLines(finalContent), alreadyExisted: true };
        }
        throw err;
      }
    }
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const filename = attempt === 0
        ? `${baseStem}.md`
        : `${baseStem}-${randomBytes(3).toString('hex')}.md`;
      const candidate = join(inboxDir, filename);
      try {
        linkSync(tmpPath, candidate);
        return { filename, lineCount: countLines(finalContent) };
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') continue;
        throw err;
      }
    }
    throw new SecurityError('inbox_collision', 'Unable to allocate unique inbox filename', 500);
  } finally {
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
  }
}

export function parseRawLintIssue(raw: string): WikiLintError {
  const gateMatch = /^(Gate\s+\d+)\s*:\s*(.*)$/i.exec(raw.trim());
  const gate = gateMatch ? gateMatch[1]! : 'Gate 0';
  const rest = gateMatch ? gateMatch[2]! : raw.trim();
  const fileMatch = /([A-Za-z0-9._/-]+\.md)(?::(\d+))?/.exec(rest);
  const file = fileMatch ? fileMatch[1] : undefined;
  const line = fileMatch?.[2] ? Number(fileMatch[2]) : undefined;
  return {
    gate,
    ...(file ? { file } : {}),
    ...(line !== undefined && Number.isInteger(line) ? { line } : {}),
    message: raw.trim(),
  };
}

export function normalizeLintReport(raw: {
  ok: boolean;
  errors: Array<string | WikiLintError>;
  warnings?: Array<string | WikiLintWarning>;
  stats?: { formalPages?: number; indexedLinks?: number; inboxNotes?: number; indexLines?: number };
}): NormalizedLintReport {
  const errors: WikiLintError[] = raw.errors.map((e) =>
    typeof e === 'string' ? parseRawLintIssue(e) : e,
  );
  const warnings: WikiLintWarning[] = (raw.warnings ?? []).map((w) => {
    if (typeof w === 'string') {
      const parsed = parseRawLintIssue(w);
      return { gate: parsed.gate, ...(parsed.file ? { file: parsed.file } : {}), message: parsed.message };
    }
    return w;
  });
  return {
    ok: raw.ok === true && errors.length === 0,
    errors,
    warnings,
    stats: {
      formalPages: Number(raw.stats?.formalPages) || 0,
      indexedLinks: Number(raw.stats?.indexedLinks) || 0,
      inboxNotes: Number(raw.stats?.inboxNotes) || 0,
      indexLines: Number(raw.stats?.indexLines) || 0,
    },
  };
}

export function runBotmuxWikiLint(
  wiki: WikiConfig,
  botmuxBin: string,
  botmuxArgs: readonly string[] = [],
  customRunner?: WikiLintRunner,
): NormalizedLintReport {
  if (customRunner) {
    return customRunner(wiki);
  }
  let canonicalRoot: string;
  try {
    canonicalRoot = getCanonicalWikiRoot(wiki);
  } catch (err) {
    return {
      ok: false,
      errors: [{ gate: 'Gate 1', message: err instanceof Error ? err.message : 'Wiki root invalid' }],
      warnings: [],
      stats: { formalPages: 0, indexedLinks: 0, inboxNotes: 0, indexLines: 0 },
    };
  }

  const args = [
    ...botmuxArgs,
    'wiki',
    'lint',
    '--json',
    ...(wiki.strictPrivacy ? [] : ['--no-strict-privacy']),
    '--',
    canonicalRoot,
  ];

  const result = spawnSync(botmuxBin, args, {
    shell: false,
    encoding: 'utf8',
    timeout: LINT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
  });

  if (result.error) {
    return {
      ok: false,
      errors: [{ gate: 'Runtime', message: `Failed to execute wiki linter: ${result.error.message}` }],
      warnings: [],
      stats: { formalPages: 0, indexedLinks: 0, inboxNotes: 0, indexLines: 0 },
    };
  }

  const stdout = (result.stdout ?? '').trim();
  if (!stdout) {
    return {
      ok: false,
      errors: [{ gate: 'Runtime', message: `Wiki linter exited with code ${result.status ?? -1} without JSON output` }],
      warnings: [],
      stats: { formalPages: 0, indexedLinks: 0, inboxNotes: 0, indexLines: 0 },
    };
  }

  try {
    const parsed = safeJsonParse<unknown>(stdout);
    if (!isPlainRecord(parsed) || typeof parsed.ok !== 'boolean') {
      throw new Error('unexpected_lint_shape');
    }
    const rawErrors = Array.isArray(parsed.errors)
      ? parsed.errors.filter((e): e is string => typeof e === 'string')
      : typeof parsed.error === 'string'
        ? [parsed.error]
        : [];
    const rawWarnings = Array.isArray(parsed.warnings)
      ? parsed.warnings.filter((w): w is string => typeof w === 'string')
      : [];
    const stats = isPlainRecord(parsed.stats) ? parsed.stats : {};
    return normalizeLintReport({
      ok: parsed.ok && result.status === 0,
      errors: rawErrors.length > 0 || parsed.ok ? rawErrors : [`Linter failed with status ${result.status}`],
      warnings: rawWarnings,
      stats: {
        formalPages: Number(stats.formalPages) || 0,
        indexedLinks: Number(stats.indexedLinks) || 0,
        inboxNotes: Number(stats.inboxNotes) || 0,
        indexLines: Number(stats.indexLines) || 0,
      },
    });
  } catch {
    return {
      ok: false,
      errors: [{ gate: 'Runtime', message: 'Wiki linter returned invalid JSON' }],
      warnings: [],
      stats: { formalPages: 0, indexedLinks: 0, inboxNotes: 0, indexLines: 0 },
    };
  }
}

const STRIPPED_GIT_ENV_KEYS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_OBJECT_DIRECTORY',
  'GIT_SSH_COMMAND',
  'GIT_SSH',
  'GIT_EXEC_PATH',
  'GIT_TEMPLATE_DIR',
  'GIT_NAMESPACE',
  'GIT_SUPER_PREFIX',
  'GIT_ASKPASS',
  'GIT_EDITOR',
]);

export interface ExecGitOptions {
  maxBuffer?: number;
  env?: Record<string, string>;
}

export function execGit(
  cwd: string,
  args: readonly string[],
  maxBufferOrOpts: number | ExecGitOptions = 4 * 1024 * 1024,
): {
  status: number;
  stdout: string;
  stderr: string;
} {
  const opts: ExecGitOptions = typeof maxBufferOrOpts === 'number'
    ? { maxBuffer: maxBufferOrOpts }
    : maxBufferOrOpts;
  const maxBuffer = opts.maxBuffer ?? 4 * 1024 * 1024;
  const nullDev = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const cleanEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (STRIPPED_GIT_ENV_KEYS.has(k) || k.startsWith('GIT_CONFIG')) continue;
    cleanEnv[k] = v;
  }
  cleanEnv.GIT_TERMINAL_PROMPT = '0';
  cleanEnv.GIT_CONFIG_NOSYSTEM = '1';
  cleanEnv.GIT_CONFIG_GLOBAL = nullDev;
  if (opts.env) {
    Object.assign(cleanEnv, opts.env);
  }

  const res = spawnSync('git', ['-C', cwd, '-c', `core.hooksPath=${nullDev}`, ...args], {
    shell: false,
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    maxBuffer,
    env: cleanEnv,
  });
  if (res.error) {
    throw new SecurityError('git_exec_failed', `git command failed: ${res.error.message}`, 500);
  }
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

export function isGitRepo(canonicalRoot: string): boolean {
  const gitEntry = tryLstat(join(canonicalRoot, '.git'));
  return Boolean(gitEntry && (gitEntry.isDirectory() || gitEntry.isFile()));
}

export function getWikiHeadShortSha(wiki: WikiConfig): string | undefined {
  let canonicalRoot: string;
  try {
    canonicalRoot = getCanonicalWikiRoot(wiki);
  } catch {
    return undefined;
  }
  if (!isGitRepo(canonicalRoot)) return undefined;
  const res = execGit(canonicalRoot, ['rev-parse', '--short', 'HEAD']);
  if (res.status !== 0) return undefined;
  const sha = res.stdout.trim();
  return STRICT_SHORT_SHA_RE.test(sha) ? sha : undefined;
}

const STRICT_SHORT_SHA_RE = /^[0-9a-f]{4,40}$/;

export function getWikiHistory(wiki: WikiConfig, limit = 20): WikiCommitItem[] {
  const canonicalRoot = getCanonicalWikiRoot(wiki);
  if (!isGitRepo(canonicalRoot)) return [];
  const bounded = Math.max(1, Math.min(100, Math.floor(limit)));
  const res = execGit(canonicalRoot, [
    'log',
    `--max-count=${bounded}`,
    '--date=iso-strict',
    '--numstat',
    '--format=%x1e%H%x1f%h%x1f%aI%x1f%s',
    '--',
  ]);
  if (res.status !== 0) return [];
  const commits: WikiCommitItem[] = [];
  for (const chunk of res.stdout.split('\x1e')) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    const lines = trimmed.split('\n');
    const header = (lines[0] ?? '').split('\x1f');
    if (header.length < 4) continue;
    let filesChanged = 0;
    let insertions = 0;
    let deletions = 0;
    for (let i = 1; i < lines.length; i += 1) {
      const parts = (lines[i] ?? '').split('\t');
      if (parts.length < 3) continue;
      filesChanged += 1;
      const ins = Number(parts[0]);
      const del = Number(parts[1]);
      if (Number.isFinite(ins)) insertions += ins;
      if (Number.isFinite(del)) deletions += del;
    }
    commits.push({
      sha: header[0]!,
      shortSha: header[1]!,
      date: header[2]!,
      message: sanitizeSingleLine(header[3], 256),
      filesChanged,
      insertions,
      deletions,
    });
  }
  return commits;
}

export function assertCommitExistsInRepo(canonicalRoot: string, rawSha: unknown): string {
  const sha = validateGitSha(rawSha);
  if (!isGitRepo(canonicalRoot)) {
    throw new SecurityError('not_a_git_repo', 'Wiki directory is not a git repository', 400);
  }
  const verify = execGit(canonicalRoot, ['cat-file', '-e', `${sha}^{commit}`]);
  if (verify.status !== 0) {
    throw new SecurityError('commit_not_found', 'Commit SHA does not exist in wiki repository', 404);
  }
  return sha;
}

export function getWikiDiff(wiki: WikiConfig, rawSha: unknown, salt: string): {
  sha: string;
  message: string;
  diff: string;
} {
  const canonicalRoot = getCanonicalWikiRoot(wiki);
  const sha = assertCommitExistsInRepo(canonicalRoot, rawSha);
  const res = execGit(
    canonicalRoot,
    ['show', '--format=%B%x00', '--patch', sha, '--'],
    MAX_DIFF_BYTES,
  );
  if (res.status !== 0) {
    throw new SecurityError('git_show_failed', 'Unable to inspect commit diff', 500);
  }
  const nulIdx = res.stdout.indexOf('\0');
  const rawMessage = nulIdx >= 0 ? res.stdout.slice(0, nulIdx).trim() : '';
  const rawDiff = nulIdx >= 0 ? res.stdout.slice(nulIdx + 1).trimStart() : res.stdout;
  return {
    sha,
    message: sanitizeSingleLine(scrubText(rawMessage, { salt, redactImIds: wiki.strictPrivacy }), 512),
    diff: scrubText(rawDiff.slice(0, MAX_DIFF_BYTES), { salt, redactImIds: wiki.strictPrivacy }),
  };
}

export class RevertLintFailedError extends SecurityError {
  readonly lint: NormalizedLintReport;
  constructor(lint: NormalizedLintReport) {
    super('revert_lint_failed', 'Reverting commit broke wiki lint gates; repository restored to previous HEAD', 422);
    this.name = 'RevertLintFailedError';
    this.lint = lint;
  }
}

export function revertWikiCommit(
  wiki: WikiConfig,
  rawSha: unknown,
  runLint: WikiLintRunner,
  opts: { locksDir?: string } = {},
): { newSha: string; lint: NormalizedLintReport } {
  const canonicalRoot = getCanonicalWikiRoot(wiki);
  const sha = assertCommitExistsInRepo(canonicalRoot, rawSha);
  const releaseLock = acquireWikiLock(canonicalRoot, wiki.id, { locksDir: opts.locksDir });

  try {
    const statusRes = execGit(canonicalRoot, ['status', '--porcelain', '--']);
    if (statusRes.status !== 0 || statusRes.stdout.trim().length > 0) {
      throw new SecurityError('dirty_working_tree', 'Wiki working tree has uncommitted changes; aborting revert', 409);
    }

    const headRes = execGit(canonicalRoot, ['rev-parse', '--verify', 'HEAD']);
    if (headRes.status !== 0) {
      throw new SecurityError('no_head_commit', 'Repository has no HEAD commit', 400);
    }
    const prevHead = headRes.stdout.trim();

    const revertRes = execGit(canonicalRoot, [
      '-c', 'user.name=cognition-compiler',
      '-c', 'user.email=cognition-compiler@local',
      'revert',
      '--no-edit',
      '--no-gpg-sign',
      sha,
    ]);
    if (revertRes.status !== 0) {
      execGit(canonicalRoot, ['revert', '--abort']);
      throw new SecurityError('git_revert_failed', 'git revert failed due to conflict or invalid commit', 409);
    }

    const revertHeadRes = execGit(canonicalRoot, ['rev-parse', '--verify', 'HEAD']);
    const revertHead = revertHeadRes.status === 0 ? revertHeadRes.stdout.trim() : '';

    const lint = runLint(wiki);
    if (!lint.ok) {
      const currentHeadRes = execGit(canonicalRoot, ['rev-parse', '--verify', 'HEAD']);
      const currentHead = currentHeadRes.status === 0 ? currentHeadRes.stdout.trim() : '';
      if (!revertHead || currentHead !== revertHead) {
        throw new SecurityError(
          'concurrent_head_moved',
          'Revert failed lint and HEAD moved concurrently; leaving repository untouched for manual inspection',
          409,
        );
      }
      execGit(canonicalRoot, ['reset', '--hard', prevHead]);
      throw new RevertLintFailedError(lint);
    }

    return { newSha: revertHead || prevHead, lint };
  } finally {
    releaseLock();
  }
}

export function buildWikiSummary(wiki: WikiConfig, state: PersistedState): WikiSummaryItem {
  const persisted = state.wikiStatus[wiki.id];
  const byType: Record<string, number> = {
    entity: 0,
    topic: 0,
    decision: 0,
    preference: 0,
    pattern: 0,
  };

  let indexLines = 0;
  let indexBytes = 0;
  let pageCount = 0;
  let pendingInboxNotes = 0;
  let revision: string | undefined;

  try {
    const canonicalRoot = getCanonicalWikiRoot(wiki);
    const indexMd = readOptionalWikiText(canonicalRoot, 'index.md');
    indexLines = countLines(indexMd);
    indexBytes = Buffer.byteLength(indexMd, 'utf8');
    const allFiles = walkWikiMarkdown(canonicalRoot);
    for (const relPath of allFiles) {
      const topDir = relPath.split('/')[0] ?? '';
      const t = WIKI_DIR_TO_PAGE_TYPE[topDir];
      if (t) {
        pageCount += 1;
        byType[t] = (byType[t] ?? 0) + 1;
      } else if (relPath.startsWith('inbox/') && relPath.toLowerCase() !== 'inbox/readme.md') {
        pendingInboxNotes += 1;
      }
    }
    revision = getWikiHeadShortSha(wiki);
  } catch {
    // Missing/unreadable wiki stays visible with unknown status.
  }

  return {
    id: wiki.id,
    label: wiki.label,
    template: wiki.template,
    lintStatus: persisted?.lintStatus ?? 'unknown',
    lintErrorCount: persisted?.lintErrorCount ?? 0,
    lintWarningCount: persisted?.lintWarningCount ?? 0,
    indexLines,
    indexMaxLines: wiki.indexMaxLines ?? 200,
    indexBytes,
    pageCount,
    byType,
    pendingInboxNotes,
    ...(persisted?.lastCompiledAt ? { lastCompiledAt: persisted.lastCompiledAt } : {}),
    ...(revision ? { revision } : {}),
  };
}
