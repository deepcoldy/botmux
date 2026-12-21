import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fsyncSync,
  linkSync,
  mkdtempSync,
  openSync,
  readdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import {
  acquireWikiLock,
  atomicWriteFile,
  buildCleanGitEnv,
  countLines,
  ensureSafeSubdir,
  FORBIDDEN_OBJECT_KEYS,
  isPathInsideRoot,
  isPlainRecord,
  readBoundedFileNoFollow,
  resolveGitCommonDir,
  resolveSafePath,
  safeJsonParse,
  sanitizeMultiline,
  sanitizeSingleLine,
  scrubText,
  SecurityError,
  sha256Hex,
  toSlug,
  tryLstat,
  validateGitSha,
  validateSafeFilenameId,
  writeFileExclusiveAtomic,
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
  let inboxDir: string;
  try {
    inboxDir = ensureSafeSubdir(canonicalRoot, ['inbox'], 0o755);
  } catch (err) {
    if (err instanceof SecurityError) {
      throw new SecurityError('unsafe_inbox_dir', `Wiki inbox directory is unsafe: ${err.message}`, err.statusCode);
    }
    throw err;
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

export const ZERO_GIT_OID = '0000000000000000000000000000000000000000';
const GIT_OID_RE = /^[0-9a-f]{40,64}$/;
const DEFAULT_MAX_PUBLISH_FILE_BYTES = 16 * 1024 * 1024;

export interface ExecGitOptions {
  maxBuffer?: number;
  env?: Record<string, string>;
  input?: string | Buffer;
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
  const cleanEnv = buildCleanGitEnv(opts.env);

  const res = spawnSync('git', ['-C', cwd, '-c', `core.hooksPath=${nullDev}`, ...args], {
    shell: false,
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    maxBuffer,
    env: cleanEnv,
    ...(opts.input !== undefined ? { input: opts.input } : {}),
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

export function execGitBuffer(
  cwd: string,
  args: readonly string[],
  opts: ExecGitOptions = {},
): {
  status: number;
  stdout: Buffer;
  stderr: string;
} {
  const maxBuffer = opts.maxBuffer ?? DEFAULT_MAX_PUBLISH_FILE_BYTES;
  const nullDev = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const cleanEnv = buildCleanGitEnv(opts.env);
  const res = spawnSync('git', ['-C', cwd, '-c', `core.hooksPath=${nullDev}`, ...args], {
    shell: false,
    encoding: 'buffer',
    timeout: GIT_TIMEOUT_MS,
    maxBuffer,
    env: cleanEnv,
    ...(opts.input !== undefined ? { input: opts.input } : {}),
  });
  if (res.error) {
    throw new SecurityError('git_exec_failed', `git command failed: ${res.error.message}`, 500);
  }
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? Buffer.alloc(0),
    stderr: (res.stderr ?? Buffer.alloc(0)).toString('utf8'),
  };
}

export function getCurrentGitHead(canonicalRoot: string): string | undefined {
  const res = execGit(canonicalRoot, ['rev-parse', '--verify', 'HEAD']);
  return res.status === 0 ? res.stdout.trim() : undefined;
}

export function getGitSymbolicHeadRef(canonicalRoot: string): string | undefined {
  const res = execGit(canonicalRoot, ['symbolic-ref', '-q', 'HEAD']);
  if (res.status !== 0) return undefined;
  const ref = res.stdout.trim();
  return ref.startsWith('refs/') ? ref : undefined;
}

export type SupportedGitFileMode = '100644' | '100755';

export interface GitIndexEntry {
  oid: string;
  mode: SupportedGitFileMode;
  stage: string;
}

export function parseSupportedGitFileMode(rawMode: string, relPath: string): SupportedGitFileMode {
  if (rawMode === '100644' || rawMode === '100755') return rawMode;
  throw new SecurityError(
    'unsupported_git_mode',
    `Unsupported git file mode ${rawMode || '(empty)'} for ${relPath} (only 100644 and 100755 are supported)`,
    403,
  );
}

export function gitModeToFsMode(gitMode: SupportedGitFileMode): number {
  return gitMode === '100755' ? 0o755 : 0o644;
}

function gitIndexEntryEqual(a: GitIndexEntry | undefined, b: GitIndexEntry | undefined): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return a.oid === b.oid && a.mode === b.mode && a.stage === b.stage;
}

function syncFileExecBitIfNeeded(targetAbs: string, desiredMode: number): void {
  if (process.platform === 'win32') return;
  const st = tryLstat(targetAbs);
  if (!st || st.isSymbolicLink() || !st.isFile()) return;
  const cur = st.mode & 0o777;
  const wantExec = (desiredMode & 0o100) !== 0;
  if (wantExec && (cur & 0o100) === 0) {
    chmodSync(targetAbs, cur | 0o100);
  } else if (!wantExec && (cur & 0o111) !== 0) {
    chmodSync(targetAbs, cur & 0o666);
  }
}

export function readGitIndexEntries(canonicalRoot: string, relPaths: readonly string[]): Map<string, GitIndexEntry> {
  const out = new Map<string, GitIndexEntry>();
  if (relPaths.length === 0) return out;
  const res = execGit(canonicalRoot, ['ls-files', '--stage', '-z', '--', ...relPaths]);
  if (res.status !== 0) {
    throw new SecurityError('git_index_read_failed', `git ls-files --stage failed: ${res.stderr.trim()}`, 500);
  }
  for (const record of res.stdout.split('\0')) {
    if (!record) continue;
    const tabIdx = record.indexOf('\t');
    if (tabIdx <= 0) continue;
    const meta = record.slice(0, tabIdx).split(' ');
    const relPath = record.slice(tabIdx + 1);
    const rawMode = meta[0] ?? '';
    const oid = meta[1];
    const stage = meta[2] ?? '0';
    if (!oid || !relPath) continue;
    const mode = parseSupportedGitFileMode(rawMode, relPath);
    if (stage !== '0') {
      throw new SecurityError(
        'concurrent_staged_conflict',
        `Wiki index has unmerged stage ${stage} entry for ${relPath}`,
        409,
      );
    }
    out.set(relPath, { oid, mode, stage });
  }
  return out;
}

export interface PublishedWriteEntry {
  relPath: string;
  existed: boolean;
  backupAbs?: string;
  publishedSha256: string;
  blobOid?: string;
  gitMode?: SupportedGitFileMode;
  prevIndexEntry?: GitIndexEntry;
  restoreMode?: number;
}

export interface PublishedDeleteEntry {
  relPath: string;
  backupAbs: string;
  restoreMode?: number;
  prevIndexEntry?: GitIndexEntry;
}

export function publishWikiFiles(params: {
  canonicalRoot: string;
  initialHashes: ReadonlyMap<string, string>;
  actualWrites: ReadonlyArray<{
    relPath: string;
    buf: Buffer;
    mode?: number;
    prevMode?: number;
    gitMode?: SupportedGitFileMode;
    publishedSha256?: string;
  }>;
  actualDeletes: readonly string[];
  backupDir: string;
  backupTrustedRoot: string;
  consumedRunDir?: string;
  consumedTrustedRoot?: string;
  appliedWrites: PublishedWriteEntry[];
  appliedDeletes: PublishedDeleteEntry[];
  deleteRestoreMode?: number;
  deleteRestoreModes?: ReadonlyMap<string, number>;
  maxFileBytes?: number;
  onFileWritten?: (relPath: string) => void;
  syncFileMode?: (targetAbs: string, desiredMode: number) => void;
}): void {
  const {
    canonicalRoot,
    initialHashes,
    actualWrites,
    actualDeletes,
    backupDir,
    backupTrustedRoot,
    consumedRunDir,
    consumedTrustedRoot,
    appliedWrites,
    appliedDeletes,
    deleteRestoreMode = 0o600,
    deleteRestoreModes,
    maxFileBytes = DEFAULT_MAX_PUBLISH_FILE_BYTES,
    onFileWritten,
    syncFileMode,
  } = params;

  const verifyLiveFileMatchesInitial = (relPath: string): { targetAbs: string; currentBuf?: Buffer; currentMode?: number } => {
    const resolved = resolveSafePath(canonicalRoot, relPath, { mustExist: false });
    const st = tryLstat(resolved.absPath);
    const initialHash = initialHashes.get(relPath);
    if (st && (st.isSymbolicLink() || !st.isFile())) {
      throw new SecurityError('symlink_rejected', `Live wiki path became unsafe: ${relPath}`, 409);
    }
    if (initialHash === undefined) {
      if (st) {
        throw new SecurityError(
          'concurrent_modification',
          `File already exists (refusing to overwrite untracked, ignored, or concurrent file): ${relPath}`,
          409,
        );
      }
      return { targetAbs: resolved.absPath };
    }
    if (!st) {
      throw new SecurityError('concurrent_modification', `File was removed concurrently: ${relPath}`, 409);
    }
    const currentBuf = readBoundedFileNoFollow(resolved.absPath, maxFileBytes);
    if (sha256Hex(currentBuf) !== initialHash) {
      throw new SecurityError('concurrent_modification', `File was modified concurrently: ${relPath}`, 409);
    }
    return { targetAbs: resolved.absPath, currentBuf, currentMode: st.mode & 0o777 };
  };

  for (const w of actualWrites) verifyLiveFileMatchesInitial(w.relPath);
  for (const d of actualDeletes) verifyLiveFileMatchesInitial(d);

  for (const w of actualWrites) {
    const { targetAbs, currentBuf, currentMode } = verifyLiveFileMatchesInitial(w.relPath);
    let backupAbs: string | undefined;
    if (currentBuf !== undefined) {
      backupAbs = join(backupDir, ...w.relPath.split('/'));
      atomicWriteFile(backupAbs, currentBuf, 0o600, backupTrustedRoot);
    }
    const publishedSha256 = w.publishedSha256 ?? sha256Hex(w.buf);
    let targetMode: number;
    if (currentBuf === undefined || currentMode === undefined) {
      // Strictly exclusive atomic creation for new/restored paths so ignored or concurrently created files are never overwritten.
      targetMode = w.gitMode !== undefined ? gitModeToFsMode(w.gitMode) : (w.mode ?? 0o644);
      const modePolicy = w.gitMode !== undefined ? 'ensure-owner-exec' : false;
      const created = writeFileExclusiveAtomic(targetAbs, w.buf, targetMode, canonicalRoot, modePolicy);
      if (!created) {
        throw new SecurityError(
          'concurrent_modification',
          `File already exists (refusing to overwrite untracked, ignored, or concurrent file): ${w.relPath}`,
          409,
        );
      }
    } else {
      if (w.gitMode !== undefined) {
        targetMode = w.gitMode === '100755' ? (currentMode | 0o100) : (currentMode & ~0o111);
      } else {
        targetMode = w.mode ?? currentMode;
      }
      atomicWriteFile(targetAbs, w.buf, targetMode, canonicalRoot, true);
    }
    // Register strictly AFTER write succeeds and BEFORE any post-publish mode sync or callback,
    // so a failure in mode sync or callback always triggers rollback of this published file.
    appliedWrites.push({
      relPath: w.relPath,
      existed: currentBuf !== undefined,
      ...(backupAbs ? { backupAbs } : {}),
      publishedSha256,
      ...(w.gitMode ? { gitMode: w.gitMode } : {}),
      restoreMode: currentMode ?? w.prevMode ?? targetMode,
    });
    if (w.gitMode !== undefined || w.mode !== undefined) {
      (syncFileMode ?? syncFileExecBitIfNeeded)(targetAbs, targetMode);
    }
    onFileWritten?.(w.relPath);
  }

  for (const relPath of actualDeletes) {
    const { targetAbs, currentBuf, currentMode } = verifyLiveFileMatchesInitial(relPath);
    if (currentBuf === undefined) {
      throw new SecurityError('concurrent_modification', `File disappeared concurrently: ${relPath}`, 409);
    }
    const backupAbs = join(backupDir, ...relPath.split('/'));
    atomicWriteFile(backupAbs, currentBuf, 0o600, backupTrustedRoot);
    if (consumedRunDir && consumedTrustedRoot) {
      const subRel = relPath.startsWith('inbox/') ? relPath.slice('inbox/'.length) : relPath;
      atomicWriteFile(join(consumedRunDir, ...subRel.split('/')), currentBuf, 0o600, consumedTrustedRoot);
    }
    unlinkSync(targetAbs);
    // Register strictly AFTER unlinkSync succeeds.
    appliedDeletes.push({
      relPath,
      backupAbs,
      restoreMode: currentMode ?? deleteRestoreModes?.get(relPath) ?? deleteRestoreMode,
    });
  }
}

export function commitPublishedWikiChanges(params: {
  canonicalRoot: string;
  tmpIndexPath: string;
  headBefore: string | undefined;
  prePublishIndexEntries: ReadonlyMap<string, GitIndexEntry>;
  actualWrites: ReadonlyArray<{
    relPath: string;
    buf: Buffer;
    publishedSha256: string;
    gitMode?: SupportedGitFileMode;
  }>;
  actualDeletes: readonly string[];
  appliedWrites: PublishedWriteEntry[];
  appliedDeletes: PublishedDeleteEntry[];
  commitMessage: string;
  maxFileBytes?: number;
  onBeforeCommit?: () => void;
}): { commitSha?: string; gitChanged: boolean; warnings: string[] } {
  const {
    canonicalRoot,
    tmpIndexPath,
    headBefore,
    prePublishIndexEntries,
    actualWrites,
    actualDeletes,
    appliedWrites,
    appliedDeletes,
    commitMessage,
    maxFileBytes = DEFAULT_MAX_PUBLISH_FILE_BYTES,
    onBeforeCommit,
  } = params;
  const warnings: string[] = [];
  const changedPaths = [...actualWrites.map((w) => w.relPath), ...actualDeletes];
  if (changedPaths.length === 0) {
    return { gitChanged: false, warnings };
  }

  const idxEnv = { GIT_INDEX_FILE: tmpIndexPath };
  if (headBefore) {
    const rt = execGit(canonicalRoot, ['read-tree', headBefore], { env: idxEnv });
    if (rt.status !== 0) {
      throw new Error(`git read-tree failed: ${rt.stderr.trim()}`);
    }
  }

  const appliedWriteByPath = new Map(appliedWrites.map((e) => [e.relPath, e]));
  const appliedDeleteByPath = new Map(appliedDeletes.map((e) => [e.relPath, e]));
  const blobOids = new Map<string, string>();
  const resolvedGitModes = new Map<string, SupportedGitFileMode>();
  const indexInfoParts: string[] = [];

  // Hash exact in-memory published bytes directly into the Git object store instead of re-reading the live working tree.
  for (const w of actualWrites) {
    if (w.relPath.includes('\0') || w.relPath.includes('\n') || w.relPath.includes('\r')) {
      throw new SecurityError('invalid_path', `Unsafe path for git index: ${w.relPath}`, 400);
    }
    const prevEntry = prePublishIndexEntries.get(w.relPath);
    if (prevEntry && prevEntry.stage !== '0') {
      throw new SecurityError('concurrent_staged_conflict', `Unmerged index entry for ${w.relPath}`, 409);
    }
    const gitMode: SupportedGitFileMode = w.gitMode
      ? parseSupportedGitFileMode(w.gitMode, w.relPath)
      : (prevEntry ? parseSupportedGitFileMode(prevEntry.mode, w.relPath) : '100644');
    const hashRes = execGit(canonicalRoot, ['hash-object', '-w', '--stdin'], { input: w.buf });
    if (hashRes.status !== 0) {
      throw new Error(`git hash-object failed for ${w.relPath}: ${hashRes.stderr.trim()}`);
    }
    const oid = hashRes.stdout.trim();
    if (!GIT_OID_RE.test(oid)) {
      throw new Error(`git hash-object returned invalid OID for ${w.relPath}`);
    }
    blobOids.set(w.relPath, oid);
    resolvedGitModes.set(w.relPath, gitMode);
    const entry = appliedWriteByPath.get(w.relPath);
    if (entry) {
      entry.blobOid = oid;
      entry.gitMode = gitMode;
      entry.prevIndexEntry = prevEntry;
    }
    indexInfoParts.push(`${gitMode} ${oid}\t${w.relPath}\0`);
  }

  for (const d of actualDeletes) {
    const prevEntry = prePublishIndexEntries.get(d);
    if (prevEntry && prevEntry.stage !== '0') {
      throw new SecurityError('concurrent_staged_conflict', `Unmerged index entry for ${d}`, 409);
    }
    const entry = appliedDeleteByPath.get(d);
    if (entry) {
      entry.prevIndexEntry = prevEntry;
    }
  }

  if (indexInfoParts.length > 0) {
    const uiRes = execGit(canonicalRoot, ['update-index', '-z', '--index-info'], {
      env: idxEnv,
      input: Buffer.from(indexInfoParts.join(''), 'utf8'),
    });
    if (uiRes.status !== 0) {
      throw new Error(`git update-index --index-info failed: ${uiRes.stderr.trim()}`);
    }
  }

  if (actualDeletes.length > 0) {
    const rmRes = execGit(canonicalRoot, ['update-index', '--force-remove', '-z', '--stdin'], {
      env: idxEnv,
      input: Buffer.from(actualDeletes.map((p) => `${p}\0`).join(''), 'utf8'),
    });
    if (rmRes.status !== 0) {
      throw new Error(`git update-index --force-remove failed: ${rmRes.stderr.trim()}`);
    }
  }

  const treeRes = execGit(canonicalRoot, ['write-tree'], { env: idxEnv });
  if (treeRes.status !== 0) {
    throw new Error(`git write-tree failed: ${treeRes.stderr.trim()}`);
  }
  const newTreeSha = treeRes.stdout.trim();

  let headTreeSha: string | undefined;
  if (headBefore) {
    const ht = execGit(canonicalRoot, ['rev-parse', '--verify', `${headBefore}^{tree}`]);
    if (ht.status === 0) headTreeSha = ht.stdout.trim();
  }

  if (headTreeSha && newTreeSha === headTreeSha) {
    return { gitChanged: false, warnings };
  }

  onBeforeCommit?.();
  const preCommitHead = getCurrentGitHead(canonicalRoot);
  if (preCommitHead !== headBefore) {
    throw new SecurityError(
      'concurrent_git_head_changed',
      'Wiki repository HEAD changed concurrently before commit',
      409,
    );
  }

  const commitTreeArgs = [
    '-c', 'commit.gpgsign=false',
    'commit-tree',
    newTreeSha,
    ...(headBefore ? ['-p', headBefore] : []),
    '-m',
    commitMessage,
  ];
  const ctRes = execGit(canonicalRoot, commitTreeArgs, {
    env: {
      GIT_AUTHOR_NAME: 'cognition-compiler',
      GIT_AUTHOR_EMAIL: 'cognition-compiler@local',
      GIT_COMMITTER_NAME: 'cognition-compiler',
      GIT_COMMITTER_EMAIL: 'cognition-compiler@local',
    },
  });
  if (ctRes.status !== 0) {
    throw new Error(`git commit-tree failed: ${ctRes.stderr.trim()}`);
  }
  const newCommitSha = ctRes.stdout.trim();
  const reflogMsg = sanitizeSingleLine(commitMessage.split('\n')[0] ?? 'cognition-compiler update', 180);
  const casRes = execGit(canonicalRoot, [
    'update-ref',
    '-m',
    reflogMsg,
    'HEAD',
    newCommitSha,
    headBefore ?? ZERO_GIT_OID,
  ]);
  if (casRes.status !== 0) {
    throw new SecurityError(
      'concurrent_git_head_changed',
      `Failed to advance HEAD atomically (concurrent update): ${casRes.stderr.trim()}`,
      409,
    );
  }

  // Synchronize the real index ONLY for paths whose index entry and live working tree still match our published bytes and mode.
  try {
    const postCasIndexEntries = readGitIndexEntries(canonicalRoot, changedPaths);
    const realIndexUpdates: string[] = [];
    const realIndexRemoves: string[] = [];
    for (const w of actualWrites) {
      if (!gitIndexEntryEqual(postCasIndexEntries.get(w.relPath), prePublishIndexEntries.get(w.relPath))) {
        warnings.push(`Skipped real index sync for ${w.relPath}: index modified concurrently`);
        continue;
      }
      try {
        const targetAbs = resolveSafePath(canonicalRoot, w.relPath, { mustExist: true }).absPath;
        const st = tryLstat(targetAbs);
        if (!st || st.isSymbolicLink() || !st.isFile()) {
          warnings.push(`Skipped real index sync for ${w.relPath}: working tree entry is no longer a regular file`);
          continue;
        }
        const liveBuf = readBoundedFileNoFollow(targetAbs, maxFileBytes);
        if (sha256Hex(liveBuf) !== w.publishedSha256) {
          warnings.push(`Skipped real index sync for ${w.relPath}: working tree modified concurrently`);
          continue;
        }
        const gitMode = resolvedGitModes.get(w.relPath) ?? '100644';
        if (process.platform !== 'win32') {
          const curExec = (st.mode & 0o100) !== 0;
          const wantExec = gitMode === '100755';
          if (curExec !== wantExec) {
            warnings.push(`Skipped real index sync for ${w.relPath}: executable mode modified concurrently`);
            continue;
          }
        }
        realIndexUpdates.push(`${gitMode} ${blobOids.get(w.relPath)!}\t${w.relPath}\0`);
      } catch (err) {
        warnings.push(`Skipped real index sync for ${w.relPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    for (const d of actualDeletes) {
      if (!gitIndexEntryEqual(postCasIndexEntries.get(d), prePublishIndexEntries.get(d))) {
        warnings.push(`Skipped real index removal for ${d}: index modified concurrently`);
        continue;
      }
      try {
        const targetAbs = resolveSafePath(canonicalRoot, d, { mustExist: false }).absPath;
        if (tryLstat(targetAbs) !== undefined) {
          warnings.push(`Skipped real index removal for ${d}: file recreated concurrently`);
          continue;
        }
        realIndexRemoves.push(`${d}\0`);
      } catch (err) {
        warnings.push(`Skipped real index removal for ${d}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (realIndexUpdates.length > 0) {
      const syncRes = execGit(canonicalRoot, ['update-index', '-z', '--index-info'], {
        input: Buffer.from(realIndexUpdates.join(''), 'utf8'),
      });
      if (syncRes.status !== 0) {
        warnings.push(`git update-index sync exited with ${syncRes.status}: ${syncRes.stderr.trim()}`);
      }
    }
    if (realIndexRemoves.length > 0) {
      const rmSyncRes = execGit(canonicalRoot, ['update-index', '--force-remove', '-z', '--stdin'], {
        input: Buffer.from(realIndexRemoves.join(''), 'utf8'),
      });
      if (rmSyncRes.status !== 0) {
        warnings.push(`git update-index --force-remove sync exited with ${rmSyncRes.status}: ${rmSyncRes.stderr.trim()}`);
      }
    }
  } catch (err) {
    warnings.push(`Failed to sync real git index: ${err instanceof Error ? err.message : String(err)}`);
  }

  return { commitSha: newCommitSha, gitChanged: true, warnings };
}

export function rollbackPublishedWikiChanges(params: {
  canonicalRoot: string;
  isRepo: boolean;
  headBefore: string | undefined;
  headSymRefBefore: string | undefined;
  publishedCommitSha: string | undefined;
  appliedWrites: readonly PublishedWriteEntry[];
  appliedDeletes: readonly PublishedDeleteEntry[];
  maxFileBytes?: number;
}): string[] {
  const {
    canonicalRoot,
    isRepo,
    headBefore,
    headSymRefBefore,
    publishedCommitSha,
    appliedWrites,
    appliedDeletes,
    maxFileBytes = DEFAULT_MAX_PUBLISH_FILE_BYTES,
  } = params;
  const rollbackErrors: string[] = [];
  let headRolledBack = false;

  if (isRepo && publishedCommitSha) {
    try {
      if (headBefore) {
        const curHead = getCurrentGitHead(canonicalRoot);
        if (curHead === publishedCommitSha) {
          const cas = execGit(canonicalRoot, [
            'update-ref',
            '-m',
            'cognition-compiler rollback',
            'HEAD',
            headBefore,
            publishedCommitSha,
          ]);
          if (cas.status !== 0) {
            rollbackErrors.push(`HEAD rollback rejected: ${cas.stderr.trim()}`);
          } else {
            headRolledBack = true;
          }
        } else {
          rollbackErrors.push(`HEAD moved concurrently (${curHead ?? 'none'} !== ${publishedCommitSha}); left HEAD untouched`);
        }
      } else if (headSymRefBefore && headSymRefBefore.startsWith('refs/')) {
        // Initial commit rollback: delete the branch ref ONLY if it still points to publishedCommitSha.
        const curRefRes = execGit(canonicalRoot, ['rev-parse', '--verify', headSymRefBefore]);
        const curRef = curRefRes.status === 0 ? curRefRes.stdout.trim() : undefined;
        if (curRef === publishedCommitSha) {
          const delRes = execGit(canonicalRoot, [
            'update-ref',
            '-d',
            headSymRefBefore,
            publishedCommitSha,
          ]);
          if (delRes.status !== 0) {
            rollbackErrors.push(`Initial commit ref delete rejected (${headSymRefBefore}): ${delRes.stderr.trim()}`);
          } else {
            headRolledBack = true;
          }
        } else {
          rollbackErrors.push(`Initial commit ref ${headSymRefBefore} moved concurrently (${curRef ?? 'none'} !== ${publishedCommitSha}); left untouched`);
        }
      } else {
        rollbackErrors.push('Initial commit created on detached HEAD could not be safely deleted automatically');
      }
    } catch (rbErr) {
      rollbackErrors.push(`git rollback failed: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
    }
  }

  const restoredPaths = new Set<string>();
  for (let i = appliedWrites.length - 1; i >= 0; i -= 1) {
    const entry = appliedWrites[i]!;
    try {
      const targetAbs = resolveSafePath(canonicalRoot, entry.relPath, { mustExist: false }).absPath;
      const st = tryLstat(targetAbs);
      if (!st) {
        if (entry.existed) {
          rollbackErrors.push(`rollback conflict: ${entry.relPath} was removed concurrently after publish; preserving absence`);
        } else {
          restoredPaths.add(entry.relPath);
        }
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile()) {
        rollbackErrors.push(`rollback conflict: ${entry.relPath} is no longer a regular file; preserving live entry`);
        continue;
      }
      const curBuf = readBoundedFileNoFollow(targetAbs, maxFileBytes);
      if (sha256Hex(curBuf) !== entry.publishedSha256) {
        rollbackErrors.push(`rollback conflict: ${entry.relPath} was modified concurrently after publish; preserving live file`);
        continue;
      }
      if (entry.existed && entry.backupAbs) {
        const backupBuf = readBoundedFileNoFollow(entry.backupAbs, maxFileBytes);
        const restoreMode = entry.restoreMode ?? 0o644;
        atomicWriteFile(targetAbs, backupBuf, restoreMode, canonicalRoot, true);
        restoredPaths.add(entry.relPath);
      } else if (!entry.existed) {
        unlinkSync(targetAbs);
        restoredPaths.add(entry.relPath);
      }
    } catch (rbErr) {
      rollbackErrors.push(`restore write ${entry.relPath}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
    }
  }

  for (let i = appliedDeletes.length - 1; i >= 0; i -= 1) {
    const entry = appliedDeletes[i]!;
    try {
      const targetAbs = resolveSafePath(canonicalRoot, entry.relPath, { mustExist: false }).absPath;
      const st = tryLstat(targetAbs);
      if (st !== undefined) {
        rollbackErrors.push(`rollback conflict: ${entry.relPath} was recreated concurrently; preserving live entry`);
        continue;
      }
      const backupBuf = readBoundedFileNoFollow(entry.backupAbs, maxFileBytes);
      const restoreMode = entry.restoreMode ?? 0o600;
      const created = writeFileExclusiveAtomic(targetAbs, backupBuf, restoreMode, canonicalRoot, true);
      if (!created) {
        rollbackErrors.push(`rollback conflict: ${entry.relPath} was recreated concurrently; preserving live entry`);
        continue;
      }
      restoredPaths.add(entry.relPath);
    } catch (rbErr) {
      rollbackErrors.push(`restore delete ${entry.relPath}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
    }
  }

  if (isRepo && headRolledBack && restoredPaths.size > 0) {
    try {
      const curIndexEntries = readGitIndexEntries(canonicalRoot, [...restoredPaths]);
      const restoreUpdates: string[] = [];
      const restoreRemoves: string[] = [];
      for (const entry of appliedWrites) {
        if (!restoredPaths.has(entry.relPath)) continue;
        const cur = curIndexEntries.get(entry.relPath);
        const matchesPublished = Boolean(
          cur
          && entry.blobOid
          && cur.oid === entry.blobOid
          && cur.mode === (entry.gitMode ?? '100644')
          && cur.stage === '0',
        );
        const matchesPrev = gitIndexEntryEqual(cur, entry.prevIndexEntry);
        if (!matchesPublished && !matchesPrev) {
          rollbackErrors.push(`rollback index conflict: ${entry.relPath} index entry changed concurrently`);
          continue;
        }
        if (entry.prevIndexEntry && entry.prevIndexEntry.stage === '0' && GIT_OID_RE.test(entry.prevIndexEntry.oid)) {
          restoreUpdates.push(`${entry.prevIndexEntry.mode} ${entry.prevIndexEntry.oid}\t${entry.relPath}\0`);
        } else if (!entry.prevIndexEntry && cur !== undefined) {
          restoreRemoves.push(`${entry.relPath}\0`);
        }
      }
      for (const entry of appliedDeletes) {
        if (!restoredPaths.has(entry.relPath)) continue;
        const cur = curIndexEntries.get(entry.relPath);
        if (cur !== undefined && !gitIndexEntryEqual(cur, entry.prevIndexEntry)) {
          rollbackErrors.push(`rollback index conflict: ${entry.relPath} index entry changed concurrently`);
          continue;
        }
        if (entry.prevIndexEntry && entry.prevIndexEntry.stage === '0' && GIT_OID_RE.test(entry.prevIndexEntry.oid)) {
          restoreUpdates.push(`${entry.prevIndexEntry.mode} ${entry.prevIndexEntry.oid}\t${entry.relPath}\0`);
        }
      }
      if (restoreUpdates.length > 0) {
        const res = execGit(canonicalRoot, ['update-index', '-z', '--index-info'], {
          input: Buffer.from(restoreUpdates.join(''), 'utf8'),
        });
        if (res.status !== 0) {
          rollbackErrors.push(`git update-index rollback failed (${res.status}): ${res.stderr.trim()}`);
        }
      }
      if (restoreRemoves.length > 0) {
        const res = execGit(canonicalRoot, ['update-index', '--force-remove', '-z', '--stdin'], {
          input: Buffer.from(restoreRemoves.join(''), 'utf8'),
        });
        if (res.status !== 0) {
          rollbackErrors.push(`git update-index --force-remove rollback failed (${res.status}): ${res.stderr.trim()}`);
        }
      }
    } catch (rbErr) {
      rollbackErrors.push(`git index rollback failed: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
    }
  }

  return rollbackErrors;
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
    super('revert_lint_failed', 'Reverting commit broke wiki lint gates; live repository was not modified', 422);
    this.name = 'RevertLintFailedError';
    this.lint = lint;
  }
}

export interface RevertWikiOptions {
  locksDir?: string;
  stateDir?: string;
  stagingDir?: string;
  backupsDir?: string;
  onBeforePublish?: () => void;
  onFileWritten?: (relPath: string) => void;
  syncFileMode?: (targetAbs: string, desiredMode: number) => void;
}

function parseRawDiffTreeZ(stdout: string): Array<{
  oldMode: string;
  newMode: string;
  oldOid: string;
  newOid: string;
  status: string;
  relPath: string;
}> {
  const parts = stdout.split('\0');
  const entries: Array<{
    oldMode: string;
    newMode: string;
    oldOid: string;
    newOid: string;
    status: string;
    relPath: string;
  }> = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const header = parts[i]!;
    const relPath = parts[i + 1]!;
    if (!header || !relPath) continue;
    const cleanHeader = header.startsWith(':') ? header.slice(1) : header;
    const fields = cleanHeader.split(' ');
    if (fields.length < 5) continue;
    entries.push({
      oldMode: fields[0]!,
      newMode: fields[1]!,
      oldOid: fields[2]!,
      newOid: fields[3]!,
      status: fields[4]!,
      relPath,
    });
  }
  return entries;
}

export function revertWikiCommit(
  wiki: WikiConfig,
  rawSha: unknown,
  runLint: WikiLintRunner,
  opts: RevertWikiOptions = {},
): { newSha: string; lint: NormalizedLintReport; warnings?: string[] } {
  const canonicalRoot = getCanonicalWikiRoot(wiki);
  const sha = assertCommitExistsInRepo(canonicalRoot, rawSha);
  const fullShaRes = execGit(canonicalRoot, ['rev-parse', '--verify', `${sha}^{commit}`]);
  const fullSha = fullShaRes.status === 0 ? fullShaRes.stdout.trim() : sha;
  const releaseLock = acquireWikiLock(canonicalRoot, wiki.id, { locksDir: opts.locksDir });

  let stagingRunDir: string | undefined;
  let backupDir: string | undefined;
  let ephemeralRoot: string | undefined;
  let preserveBackupDir = false;

  try {
    const statusRes = execGit(canonicalRoot, ['status', '--porcelain', '--']);
    if (statusRes.status !== 0 || statusRes.stdout.trim().length > 0) {
      throw new SecurityError('dirty_working_tree', 'Wiki working tree has uncommitted changes; aborting revert', 409);
    }

    const prevHead = getCurrentGitHead(canonicalRoot);
    if (!prevHead) {
      throw new SecurityError('no_head_commit', 'Repository has no HEAD commit', 400);
    }
    const headSymRefBefore = getGitSymbolicHeadRef(canonicalRoot);
    const gitCommonDir = resolveGitCommonDir(canonicalRoot);
    if (!gitCommonDir) {
      throw new SecurityError('not_a_git_repo', 'Wiki directory is not a valid git repository', 400);
    }

    const safeWikiId = validateSafeFilenameId(wiki.id || 'wiki', 'wiki_id');
    const runId = `revert-${randomUUID().slice(0, 12)}`;
    let backupTrustedRoot: string;
    if (opts.stateDir) {
      const stagingBase = ensureSafeSubdir(opts.stateDir, ['staging', safeWikiId], 0o700);
      stagingRunDir = ensureSafeSubdir(stagingBase, [runId], 0o700);
      const backupsBase = ensureSafeSubdir(opts.stateDir, ['backups', safeWikiId], 0o700);
      backupDir = join(backupsBase, runId);
      backupTrustedRoot = opts.stateDir;
    } else if (opts.stagingDir && opts.backupsDir) {
      const stagingBase = ensureSafeSubdir(opts.stagingDir, [], 0o700);
      stagingRunDir = ensureSafeSubdir(stagingBase, [runId], 0o700);
      const backupsBase = ensureSafeSubdir(opts.backupsDir, [], 0o700);
      backupDir = join(backupsBase, runId);
      backupTrustedRoot = opts.backupsDir;
    } else {
      ephemeralRoot = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-wiki-revert-')));
      stagingRunDir = ensureSafeSubdir(ephemeralRoot, ['staging'], 0o700);
      backupDir = join(ephemeralRoot, 'backup');
      backupTrustedRoot = ephemeralRoot;
    }

    // Compute the revert strictly inside an isolated scratch repository using read-only alternates.
    const scratchRepo = ensureSafeSubdir(stagingRunDir, ['repo'], 0o700);
    const tmpIndexPath = join(stagingRunDir, 'revert.index');
    const initRes = execGit(scratchRepo, ['init', '-q', '-b', 'main']);
    if (initRes.status !== 0) {
      throw new Error(`git init scratch repo failed: ${initRes.stderr.trim()}`);
    }
    const symCfg = execGit(scratchRepo, ['config', 'core.symlinks', 'false']);
    if (symCfg.status !== 0) {
      throw new Error(`git config core.symlinks failed: ${symCfg.stderr.trim()}`);
    }
    atomicWriteFile(
      join(scratchRepo, '.git', 'objects', 'info', 'alternates'),
      `${join(gitCommonDir, 'objects')}\n`,
      0o600,
      scratchRepo,
    );
    const coRes = execGit(scratchRepo, ['checkout', '--detach', '--quiet', prevHead]);
    if (coRes.status !== 0) {
      throw new Error(`git checkout in scratch repo failed: ${coRes.stderr.trim()}`);
    }
    const revertRes = execGit(scratchRepo, ['revert', '--no-edit', '--no-gpg-sign', fullSha], {
      env: {
        GIT_AUTHOR_NAME: 'cognition-compiler',
        GIT_AUTHOR_EMAIL: 'cognition-compiler@local',
        GIT_COMMITTER_NAME: 'cognition-compiler',
        GIT_COMMITTER_EMAIL: 'cognition-compiler@local',
      },
    });
    if (revertRes.status !== 0) {
      throw new SecurityError('git_revert_failed', 'git revert failed due to conflict or invalid commit', 409);
    }
    const revertedHead = getCurrentGitHead(scratchRepo);
    if (!revertedHead) {
      throw new Error('Failed to resolve reverted commit in scratch repo');
    }
    const msgRes = execGit(scratchRepo, ['log', '-1', '--format=%B', revertedHead]);
    const revertMsg = (msgRes.status === 0 && msgRes.stdout.trim())
      ? msgRes.stdout.trim()
      : `Revert ${fullSha.slice(0, 8)}`;

    const diffRes = execGit(scratchRepo, [
      'diff-tree',
      '-r',
      '--root',
      '--no-commit-id',
      '--raw',
      '--no-renames',
      '-z',
      prevHead,
      revertedHead,
    ]);
    if (diffRes.status !== 0) {
      throw new Error(`git diff-tree failed in scratch repo: ${diffRes.stderr.trim()}`);
    }

    const actualWrites: Array<{
      relPath: string;
      buf: Buffer;
      publishedSha256: string;
      gitMode: SupportedGitFileMode;
    }> = [];
    const actualDeletes: string[] = [];
    // Bind pre-publish verification strictly to prevHead OIDs/modes (never to live working-tree bytes),
    // so gitignored files at `A` paths and post-lint concurrent edits at `M`/`D` paths are never overwritten.
    const expectedInitialHashes = new Map<string, string>();
    const expectedPrevIndex = new Map<string, GitIndexEntry | null>();
    const deleteRestoreModes = new Map<string, number>();

    const readPrevHeadBlobSha256 = (oldOid: string, relPath: string): string => {
      if (!GIT_OID_RE.test(oldOid)) {
        throw new SecurityError('unsafe_revert_entry', `Invalid prevHead blob OID for ${relPath}`, 400);
      }
      const oldBlobRes = execGitBuffer(canonicalRoot, ['cat-file', 'blob', oldOid], {
        maxBuffer: DEFAULT_MAX_PUBLISH_FILE_BYTES,
      });
      if (oldBlobRes.status !== 0) {
        throw new Error(`git cat-file blob failed for prevHead ${relPath}: ${oldBlobRes.stderr.trim()}`);
      }
      return sha256Hex(oldBlobRes.stdout);
    };

    for (const item of parseRawDiffTreeZ(diffRes.stdout)) {
      if (
        item.oldMode === '120000'
        || item.newMode === '120000'
        || item.oldMode === '160000'
        || item.newMode === '160000'
      ) {
        throw new SecurityError('unsafe_revert_entry', `Refusing to revert symlink or submodule path: ${item.relPath}`, 403);
      }
      resolveSafePath(canonicalRoot, item.relPath, { mustExist: false });
      const kind = item.status[0];
      if (kind === 'A') {
        if (item.oldMode !== '000000') {
          throw new SecurityError('unsafe_revert_entry', `Unexpected old mode ${item.oldMode} for added revert path: ${item.relPath}`, 403);
        }
        const newGitMode = parseSupportedGitFileMode(item.newMode, item.relPath);
        if (!GIT_OID_RE.test(item.newOid)) {
          throw new SecurityError('unsafe_revert_entry', `Invalid reverted blob OID for ${item.relPath}`, 400);
        }
        const blobRes = execGitBuffer(scratchRepo, ['cat-file', 'blob', item.newOid], {
          maxBuffer: DEFAULT_MAX_PUBLISH_FILE_BYTES,
        });
        if (blobRes.status !== 0) {
          throw new Error(`git cat-file blob failed for ${item.relPath}: ${blobRes.stderr.trim()}`);
        }
        // Leave item.relPath absent from expectedInitialHashes so publishWikiFiles enforces ENOENT + exclusive creation.
        expectedPrevIndex.set(item.relPath, null);
        actualWrites.push({
          relPath: item.relPath,
          buf: blobRes.stdout,
          publishedSha256: sha256Hex(blobRes.stdout),
          gitMode: newGitMode,
        });
      } else if (kind === 'M') {
        const oldGitMode = parseSupportedGitFileMode(item.oldMode, item.relPath);
        const newGitMode = parseSupportedGitFileMode(item.newMode, item.relPath);
        if (!GIT_OID_RE.test(item.newOid)) {
          throw new SecurityError('unsafe_revert_entry', `Invalid reverted blob OID for ${item.relPath}`, 400);
        }
        expectedInitialHashes.set(item.relPath, readPrevHeadBlobSha256(item.oldOid, item.relPath));
        expectedPrevIndex.set(item.relPath, { oid: item.oldOid, mode: oldGitMode, stage: '0' });
        const blobRes = execGitBuffer(scratchRepo, ['cat-file', 'blob', item.newOid], {
          maxBuffer: DEFAULT_MAX_PUBLISH_FILE_BYTES,
        });
        if (blobRes.status !== 0) {
          throw new Error(`git cat-file blob failed for ${item.relPath}: ${blobRes.stderr.trim()}`);
        }
        actualWrites.push({
          relPath: item.relPath,
          buf: blobRes.stdout,
          publishedSha256: sha256Hex(blobRes.stdout),
          gitMode: newGitMode,
        });
      } else if (kind === 'D') {
        if (item.newMode !== '000000') {
          throw new SecurityError('unsafe_revert_entry', `Unexpected new mode ${item.newMode} for deleted revert path: ${item.relPath}`, 403);
        }
        const oldGitMode = parseSupportedGitFileMode(item.oldMode, item.relPath);
        expectedInitialHashes.set(item.relPath, readPrevHeadBlobSha256(item.oldOid, item.relPath));
        expectedPrevIndex.set(item.relPath, { oid: item.oldOid, mode: oldGitMode, stage: '0' });
        deleteRestoreModes.set(item.relPath, gitModeToFsMode(oldGitMode));
        actualDeletes.push(item.relPath);
      } else {
        throw new SecurityError('unsafe_revert_entry', `Unsupported revert diff status "${item.status}" for ${item.relPath}`, 403);
      }
    }
    actualWrites.sort((a, b) => compareAscii(a.relPath, b.relPath));
    actualDeletes.sort(compareAscii);

    // Run lint strictly on the isolated scratch checkout BEFORE touching the live wiki.
    const lint = runLint({ ...wiki, root: scratchRepo });
    if (!lint.ok) {
      throw new RevertLintFailedError(lint);
    }

    if (actualWrites.length === 0 && actualDeletes.length === 0) {
      return { newSha: prevHead, lint };
    }

    // Re-verify live HEAD and clean working tree right before publishing.
    const currentHead = getCurrentGitHead(canonicalRoot);
    if (currentHead !== prevHead) {
      throw new SecurityError(
        'concurrent_head_moved',
        'Repository HEAD moved concurrently during revert; leaving repository untouched',
        409,
      );
    }
    const postLintStatus = execGit(canonicalRoot, ['status', '--porcelain', '--']);
    if (postLintStatus.status !== 0 || postLintStatus.stdout.trim().length > 0) {
      throw new SecurityError(
        'dirty_working_tree',
        'Wiki working tree changed concurrently during revert; aborting without modifying files',
        409,
      );
    }

    opts.onBeforePublish?.();

    const changedPaths = [...actualWrites.map((w) => w.relPath), ...actualDeletes];
    const prePublishIndexEntries = readGitIndexEntries(canonicalRoot, changedPaths);
    for (const relPath of changedPaths) {
      const expectedEntry = expectedPrevIndex.get(relPath);
      const actualEntry = prePublishIndexEntries.get(relPath);
      if (expectedEntry === null) {
        if (actualEntry !== undefined) {
          throw new SecurityError(
            'concurrent_staged_conflict',
            `Index entry appeared concurrently for added revert path: ${relPath}`,
            409,
          );
        }
      } else if (!gitIndexEntryEqual(actualEntry, expectedEntry)) {
        throw new SecurityError(
          'concurrent_staged_conflict',
          `Index entry no longer matches prevHead for revert path: ${relPath}`,
          409,
        );
      }
    }

    const appliedWrites: PublishedWriteEntry[] = [];
    const appliedDeletes: PublishedDeleteEntry[] = [];
    let publishedCommitSha: string | undefined;

    try {
      publishWikiFiles({
        canonicalRoot,
        initialHashes: expectedInitialHashes,
        actualWrites,
        actualDeletes,
        backupDir,
        backupTrustedRoot,
        appliedWrites,
        appliedDeletes,
        deleteRestoreMode: 0o644,
        deleteRestoreModes,
        onFileWritten: opts.onFileWritten,
        syncFileMode: opts.syncFileMode,
      });

      const committed = commitPublishedWikiChanges({
        canonicalRoot,
        tmpIndexPath,
        headBefore: prevHead,
        prePublishIndexEntries,
        actualWrites,
        actualDeletes,
        appliedWrites,
        appliedDeletes,
        commitMessage: revertMsg,
      });
      publishedCommitSha = committed.commitSha;
      return {
        newSha: committed.commitSha ?? prevHead,
        lint,
        ...(committed.warnings.length > 0 ? { warnings: committed.warnings } : {}),
      };
    } catch (pubErr) {
      const rollbackErrors = rollbackPublishedWikiChanges({
        canonicalRoot,
        isRepo: true,
        headBefore: prevHead,
        headSymRefBefore,
        publishedCommitSha,
        appliedWrites,
        appliedDeletes,
      });
      if (rollbackErrors.length > 0) {
        preserveBackupDir = true;
        const base = pubErr instanceof Error ? pubErr.message : String(pubErr);
        const code = pubErr instanceof SecurityError ? pubErr.code : 'revert_publish_failed';
        const statusCode = pubErr instanceof SecurityError ? pubErr.statusCode : 500;
        throw new SecurityError(
          code,
          `${base}; rollback incomplete (backup preserved at ${backupDir}): ${rollbackErrors.join(' | ')}`,
          statusCode,
        );
      }
      throw pubErr;
    }
  } finally {
    if (stagingRunDir) {
      try { rmSync(stagingRunDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    if (backupDir && !preserveBackupDir) {
      try { rmSync(backupDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    if (ephemeralRoot && !preserveBackupDir) {
      try { rmSync(ephemeralRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    }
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
