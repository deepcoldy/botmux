import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { buildUnifiedDiff, computeBloatMetrics, type ScannedBusinessSkillContent } from './business-repos.js';
import {
  getInboxNoteRelPath,
  getTraceCursorKey,
  isHashFallbackSlug,
  validateUnifiedDiffTarget,
  type CompilerDriver,
} from './compiler-drivers.js';
import {
  acquireWikiLock,
  atomicWriteFile,
  CompileBusyError,
  countLines,
  isPathInsideRoot,
  readBoundedFileNoFollow,
  resolveSafePath,
  sanitizeMultiline,
  sanitizeSingleLine,
  scrubText,
  SecurityError,
  sha256Hex,
  toSlug,
  truncateUtf8Bytes,
  tryLstat,
} from './security.js';
import type { PluginStorage, TraceCursorMap } from './storage.js';
import { isProtectedTraceRecord } from './traces.js';
import {
  WIKI_DIR_TO_PAGE_TYPE,
  WIKI_PAGE_DIRS,
  WIKI_PAGE_TYPES,
  type BusinessRepoSnapshot,
  type CompilerOpenLoopDraft,
  type CompilerRunSummary,
  type CompilerSkillProposalDraft,
  type CompilerWikiUpdate,
  type EvolutionProposal,
  type ExportedTraceRecord,
  type OpenLoopRecord,
  type PrivacyDomain,
  type WikiConfig,
  type WikiPageType,
} from './types.js';
import {
  execGit,
  isGitRepo,
  parseSafeFrontmatter,
  readWikiTree,
  runBotmuxWikiLint,
  type WikiLintRunner,
} from './wiki-ops.js';

export { CompileBusyError };

const INDEX_HARD_MAX_LINES = 200;
const INDEX_HARD_MAX_BYTES = 16 * 1024;
const MAX_STAGE_FILE_BYTES = 16 * 1024 * 1024;
const MAX_WIKI_PAGE_BYTES = 1024 * 1024;
const ZERO_GIT_OID = '0000000000000000000000000000000000000000';

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function copyTreeToStagingAndHash(
  srcDir: string,
  dstDir: string,
  canonicalSrcRoot: string,
  relPrefix: string,
  initialHashes: Map<string, string>,
): void {
  mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  const entries = readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    if (entry.isSymbolicLink()) continue;
    const srcPath = join(srcDir, entry.name);
    const dstPath = join(dstDir, entry.name);
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      const real = realpathSync(srcPath);
      if (!isPathInsideRoot(real, canonicalSrcRoot)) continue;
      copyTreeToStagingAndHash(real, dstPath, canonicalSrcRoot, relPath, initialHashes);
    } else if (entry.isFile()) {
      const buf = readBoundedFileNoFollow(srcPath, MAX_STAGE_FILE_BYTES);
      initialHashes.set(relPath, sha256Hex(buf));
      atomicWriteFile(dstPath, buf, 0o600);
    }
  }
}

export function renderBijectiveIndex(
  template: string,
  pages: ReadonlyArray<{ path: string; type: WikiPageType; title: string; summary: string }>,
  maxLines = INDEX_HARD_MAX_LINES,
  maxBytes = INDEX_HARD_MAX_BYTES,
): string {
  const lineLimit = Math.min(INDEX_HARD_MAX_LINES, Math.max(10, maxLines));
  const byteLimit = Math.min(INDEX_HARD_MAX_BYTES, Math.max(1024, maxBytes));
  const sectionTitles: Record<WikiPageType, string> = {
    entity: 'Entities',
    topic: 'Topics',
    decision: 'Decisions',
    preference: 'Preferences',
    pattern: 'Patterns',
  };

  const sorted = [...pages].sort((a, b) => compareAscii(a.path, b.path));
  const grouped = new Map<WikiPageType, typeof sorted>();
  for (const page of sorted) {
    const list = grouped.get(page.type) ?? [];
    list.push(page);
    grouped.set(page.type, list);
  }

  const escapeLabel = (s: string): string =>
    sanitizeSingleLine(s, 80).replace(/[\[\]()]/g, '').trim() || 'Untitled';

  const buildRich = (summaryChars: number): string => {
    const lines: string[] = [
      `# Compiled Wiki Index (${template})`,
      '',
      'Read-only L1 map of curated formal pages. See `SCHEMA.md` for conventions and `inbox/` for pending notes.',
      '',
    ];
    for (const type of WIKI_PAGE_TYPES) {
      const list = grouped.get(type);
      if (!list || list.length === 0) continue;
      lines.push(`## ${sectionTitles[type]}`, '');
      for (const p of list) {
        const label = escapeLabel(p.title);
        if (summaryChars <= 0) {
          lines.push(`- [${label}](${p.path})`);
        } else {
          const sum = truncateUtf8Bytes(sanitizeSingleLine(p.summary, summaryChars), summaryChars).text;
          lines.push(`- [${label}](${p.path}) — ${sum}`);
        }
      }
      lines.push('');
    }
    return lines.join('\n');
  };

  const buildCompact = (summaryChars: number): string => {
    const lines: string[] = [`# Compiled Wiki Index (${template})`];
    for (const p of sorted) {
      const label = escapeLabel(p.title);
      if (summaryChars <= 0) {
        lines.push(`- [${label}](${p.path})`);
      } else {
        const sum = truncateUtf8Bytes(sanitizeSingleLine(p.summary, summaryChars), summaryChars).text;
        lines.push(`- [${label}](${p.path}) — ${sum}`);
      }
    }
    return `${lines.join('\n')}\n`;
  };

  const buildMinimal = (): string =>
    `${sorted.map((p) => `- [${escapeLabel(p.title).slice(0, 40)}](${p.path})`).join('\n')}\n`;

  const candidates = [
    () => buildRich(160),
    () => buildRich(80),
    () => buildRich(40),
    () => buildRich(0),
    () => buildCompact(100),
    () => buildCompact(40),
    () => buildCompact(0),
    () => buildMinimal(),
  ];

  for (const gen of candidates) {
    const text = gen();
    if (countLines(text) <= lineLimit && Buffer.byteLength(text, 'utf8') <= byteLimit) {
      return text;
    }
  }
  throw new SecurityError(
    'index_capacity_exceeded',
    `Bijective index for ${sorted.length} page(s) exceeds capacity (${lineLimit} lines / ${byteLimit} bytes)`,
    422,
  );
}

function renderFormalPage(input: {
  title: string;
  type: WikiPageType;
  updated: string;
  summary: string;
  sources: string[];
  body: string;
}): string {
  const lines = [
    '---',
    `title: ${JSON.stringify(input.title)}`,
    `type: ${input.type}`,
    `updated: ${input.updated}`,
    `summary: ${JSON.stringify(input.summary)}`,
  ];
  if (input.sources.length > 0) {
    lines.push('sources:');
    for (const src of input.sources.slice(0, 50)) {
      lines.push(`  - ${JSON.stringify(src)}`);
    }
  }
  lines.push('---', '', `# ${input.title}`, '', input.body.trim(), '');
  return lines.join('\n');
}

function mergePageBody(existingBody: string, incomingBody: string, dateStr: string): string {
  const cleanedExisting = existingBody
    .replace(/\r\n?/g, '\n')
    .replace(/^\s*#\s+.*\n+/, '')
    .trim();
  const cleanedIncoming = incomingBody.replace(/\r\n?/g, '\n').trim();
  if (!cleanedExisting) return cleanedIncoming;
  if (cleanedExisting.includes(cleanedIncoming)) return cleanedExisting;
  return `${cleanedExisting}\n\n### Update (${dateStr})\n\n${cleanedIncoming}`;
}

function appendLogEntry(rootDir: string, dateStr: string, runId: string, entryLine: string): void {
  const logPath = join(rootDir, 'log.md');
  const existing = tryLstat(logPath)?.isFile()
    ? readBoundedFileNoFollow(logPath, 2 * 1024 * 1024).toString('utf8')
    : '# Wiki Change Log\n';
  const heading = `## ${dateStr}`;
  const bullet = `- [${runId}] ${entryLine}`;
  let next: string;
  if (existing.includes(heading)) {
    next = existing.replace(heading, `${heading}\n\n${bullet}`);
  } else {
    next = `${existing.trimEnd()}\n\n${heading}\n\n${bullet}\n`;
  }
  atomicWriteFile(logPath, next.endsWith('\n') ? next : `${next}\n`, 0o644);
}

function resolvePrivacyDomain(
  wiki: WikiConfig,
  evidenceIds: readonly string[],
  tracesById: ReadonlyMap<string, ExportedTraceRecord>,
): PrivacyDomain {
  for (const ref of evidenceIds) {
    const id = ref.startsWith('trace:') ? ref.slice('trace:'.length) : ref;
    const t = tracesById.get(id);
    if (t && (t.scope === 'p2p' || t.mode === 'unknown' || isProtectedTraceRecord(t))) {
      return 'restricted';
    }
  }
  if (wiki.template === 'personal') return 'personal';
  return 'team';
}

function isHashFallbackSkillTarget(targetPath: string): boolean {
  const match = /(?:^|\/)skills\/([^/]+)\/SKILL\.md$/i.exec(targetPath.replace(/\\/g, '/'));
  if (!match?.[1]) return false;
  return isHashFallbackSlug(match[1]);
}

function isProposalAllowedForWiki(
  draft: CompilerSkillProposalDraft,
  wiki: WikiConfig,
  allowedRepoSet: ReadonlySet<string>,
  tracesById: ReadonlyMap<string, ExportedTraceRecord>,
  hasNonOncallTrace: boolean,
): boolean {
  const targetsBusiness =
    draft.kind === 'business_skill'
    || draft.kind === 'business_knowledge'
    || Boolean(draft.repoName);

  if (!targetsBusiness) {
    return true;
  }

  if (wiki.template !== 'team') return false;
  if (!draft.repoName || !allowedRepoSet.has(draft.repoName)) return false;

  let hasRepoBloatEvidence = false;
  for (const ref of draft.evidenceIds) {
    if (ref.startsWith(`repo:${draft.repoName}:`)) {
      hasRepoBloatEvidence = true;
      continue;
    }
    if (ref.startsWith('repo:')) {
      return false;
    }
    const id = ref.startsWith('trace:') ? ref.slice('trace:'.length) : ref;
    const trace = tracesById.get(id);
    if (trace) {
      if (trace.mode !== 'oncall' || trace.scope === 'p2p' || isProtectedTraceRecord(trace)) {
        return false;
      }
    }
  }

  if (!hasRepoBloatEvidence) {
    if (draft.evidenceIds.length === 0 && hasNonOncallTrace) {
      return false;
    }
    if (draft.kind === 'business_skill' && !draft.beforeContent && isHashFallbackSkillTarget(draft.targetPath)) {
      return false;
    }
  }

  return true;
}

function resolveTraceKeysMap(
  newTraces: readonly ExportedTraceRecord[],
  explicit?: Readonly<Record<string, string>>,
  nextTraceCursor?: TraceCursorMap,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (explicit) {
    Object.assign(out, explicit);
  }
  if (nextTraceCursor) {
    for (const [key, entry] of Object.entries(nextTraceCursor)) {
      if (entry?.traceId && !out[entry.traceId]) {
        out[entry.traceId] = key;
      }
    }
  }
  for (const t of newTraces) {
    if (!out[t.traceId]) out[t.traceId] = t.traceId;
  }
  return out;
}

export interface RunCompileOptions {
  wiki: WikiConfig;
  storage: PluginStorage;
  driver: CompilerDriver;
  botmuxBin: string;
  botmuxArgs: readonly string[];
  lintRunner?: WikiLintRunner;
  newTraces: ExportedTraceRecord[];
  traceKeysById?: Record<string, string>;
  nextTraceCursor?: TraceCursorMap;
  businessRepoSummaries: BusinessRepoSnapshot[];
  businessSkillContents?: readonly ScannedBusinessSkillContent[];
  dryRun?: boolean;
  now?: Date;
}

function getCurrentGitHead(canonicalRoot: string): string | undefined {
  const res = execGit(canonicalRoot, ['rev-parse', '--verify', 'HEAD']);
  return res.status === 0 ? res.stdout.trim() : undefined;
}

export async function runSingleWriterCompile(opts: RunCompileOptions): Promise<CompilerRunSummary> {
  const { wiki, storage, driver } = opts;
  const dryRun = opts.dryRun === true;
  const now = opts.now ?? new Date();
  const startedAt = now.toISOString();
  const dateStr = startedAt.slice(0, 10);
  const runId = `run-${dateStr.replace(/-/g, '')}-${randomUUID().slice(0, 8)}`;

  const absRoot = resolve(wiki.root);
  const rootStat = tryLstat(absRoot);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new SecurityError('wiki_root_invalid', `Wiki root does not exist or is unsafe: ${wiki.id}`, 404);
  }
  const canonicalRoot = realpathSync(absRoot);
  const releaseLock = acquireWikiLock(canonicalRoot, wiki.id, { locksDir: storage.locksDir() });

  const stagingRoot = storage.stagingDir(wiki.id);
  const stagingDir = join(stagingRoot, runId);
  const tmpIndexPath = join(stagingRoot, `${runId}.index`);
  const backupDir = join(storage.backupsDir(wiki.id), runId);
  const consumedRunDir = join(storage.consumedInboxDir(wiki.id), runId);
  const scrubOpts = { salt: storage.redactionSalt, redactImIds: wiki.strictPrivacy, stripHostPaths: true };

  // Filter protected traces and scope business repos strictly to wiki.allowedBusinessRepos (team only).
  const safeTraces = opts.newTraces.filter((t) => !isProtectedTraceRecord(t));
  const traceKeysById = resolveTraceKeysMap(safeTraces, opts.traceKeysById, opts.nextTraceCursor);
  const tracesById = new Map<string, ExportedTraceRecord>(safeTraces.map((t) => [t.traceId, t]));
  const hasNonOncallTrace = safeTraces.some((t) => t.mode !== 'oncall' || t.scope === 'p2p');

  const allowedRepoSet = new Set(
    wiki.template === 'team' ? (wiki.allowedBusinessRepos ?? []) : [],
  );
  const scopedBusinessRepoSummaries = opts.businessRepoSummaries.filter((r) => allowedRepoSet.has(r.name));
  const scopedBusinessSkillContents = (opts.businessSkillContents ?? []).filter((sc) => allowedRepoSet.has(sc.repoName));

  const appliedWrites: Array<{ relPath: string; existed: boolean; backupAbs?: string }> = [];
  const appliedDeletes: Array<{ relPath: string; backupAbs: string }> = [];
  let publishedCommitSha: string | undefined;
  let headBefore: string | undefined;
  let preserveBackupDir = false;
  let touchedRealWiki = false;

  const isRepo = isGitRepo(canonicalRoot);

  const advanceCursorKeys = (keys: readonly string[]) => {
    if (dryRun || !opts.nextTraceCursor || keys.length === 0) return;
    storage.updateTraceCursor(wiki.id, (cur) => {
      for (const key of keys) {
        const entry = opts.nextTraceCursor![key];
        if (entry) {
          cur[key] = entry;
        }
      }
    });
  };

  try {
    if (isRepo) {
      headBefore = getCurrentGitHead(canonicalRoot);
    }

    // Build an isolated staging copy and record initial SHA-256 hashes of every regular file.
    const initialHashes = new Map<string, string>();
    copyTreeToStagingAndHash(canonicalRoot, stagingDir, canonicalRoot, '', initialHashes);
    const stagingWiki: WikiConfig = { ...wiki, root: stagingDir };
    const stagingTree = readWikiTree(stagingWiki);

    const stagingInboxByPath = new Map(
      stagingTree.inbox.map((n) => [getInboxNoteRelPath(n), n]),
    );
    const knownTraceKeys = new Set(safeTraces.map((t) => getTraceCursorKey(t, traceKeysById)));

    const driverOutput = await driver.compile({
      wiki,
      inboxNotes: stagingTree.inbox,
      newTraces: safeTraces,
      traceKeysById,
      existingIndex: stagingTree.indexMd,
      relevantPages: stagingTree.pages,
      businessRepoSummaries: scopedBusinessRepoSummaries,
      businessSkillContents: scopedBusinessSkillContents,
      salt: storage.redactionSalt,
    });

    // Reconcile explicit consumedInboxPaths and processedTraceKeys against the actual staged snapshot.
    const validConsumedInboxPaths: string[] = [];
    for (const rawPath of driverOutput.consumedInboxPaths ?? []) {
      const norm = rawPath.replace(/\\/g, '/').startsWith('inbox/') ? rawPath.replace(/\\/g, '/') : `inbox/${rawPath}`;
      if (stagingInboxByPath.has(norm) && !validConsumedInboxPaths.includes(norm)) {
        validConsumedInboxPaths.push(norm);
      }
    }

    const validProcessedTraceKeys: string[] = [];
    for (const rawKey of driverOutput.processedTraceKeys ?? []) {
      const resolvedKey = knownTraceKeys.has(rawKey) ? rawKey : traceKeysById[rawKey];
      if (resolvedKey && knownTraceKeys.has(resolvedKey) && !validProcessedTraceKeys.includes(resolvedKey)) {
        validProcessedTraceKeys.push(resolvedKey);
      }
    }

    // Enforce privacy-domain and target-path diff boundaries across ALL drivers before any persistence.
    const skillContentByKey = new Map<string, ScannedBusinessSkillContent>();
    for (const sc of scopedBusinessSkillContents) {
      skillContentByKey.set(`${sc.repoName}:${sc.path}`, sc);
    }

    const allowedProposals: Array<{
      draft: CompilerSkillProposalDraft;
      beforeBytes: number;
      afterBytes: number;
      scrubbedDiff: string;
      privacyDomain: PrivacyDomain;
    }> = [];
    for (const draft of driverOutput.skillProposals) {
      if (!isProposalAllowedForWiki(draft, wiki, allowedRepoSet, tracesById, hasNonOncallTrace)) {
        continue;
      }
      const matchedSkill = draft.repoName
        ? skillContentByKey.get(`${draft.repoName}:${draft.targetPath}`)
        : undefined;
      const effectiveBeforeContent = draft.beforeContent || matchedSkill?.content || '';
      const beforeBytes = draft.beforeBytes !== undefined && Number.isFinite(draft.beforeBytes) && draft.beforeBytes >= 0
        ? Math.floor(draft.beforeBytes)
        : effectiveBeforeContent
          ? Buffer.byteLength(effectiveBeforeContent, 'utf8')
          : matchedSkill?.bytes ?? 0;
      const afterBytes = Buffer.byteLength(draft.afterContent, 'utf8');
      const rawDiff = draft.diff?.trim() && validateUnifiedDiffTarget(draft.diff, draft.targetPath)
        ? draft.diff
        : buildUnifiedDiff(draft.targetPath, effectiveBeforeContent, draft.afterContent);
      if (!validateUnifiedDiffTarget(rawDiff, draft.targetPath)) {
        continue;
      }
      allowedProposals.push({
        draft,
        beforeBytes,
        afterBytes,
        scrubbedDiff: scrubText(rawDiff, scrubOpts),
        privacyDomain: resolvePrivacyDomain(wiki, draft.evidenceIds, tracesById),
      });
    }

    if (
      driverOutput.wikiUpdates.length === 0
      && validConsumedInboxPaths.length === 0
      && allowedProposals.length === 0
      && driverOutput.openLoops.length === 0
    ) {
      const lint = runBotmuxWikiLint(stagingWiki, opts.botmuxBin, opts.botmuxArgs, opts.lintRunner);
      advanceCursorKeys(validProcessedTraceKeys);
      const summary: CompilerRunSummary = {
        runId,
        wikiId: wiki.id,
        startedAt,
        finishedAt: new Date().toISOString(),
        dryRun,
        driver: driver.name,
        status: 'noop',
        tracesScanned: safeTraces.length,
        inboxConsumed: 0,
        wikiPagesUpdated: 0,
        wikiPagesCreated: 0,
        skillProposalsCreated: 0,
        openLoopsCreated: 0,
        lintOk: lint.ok,
        summary: 'No changes detected.',
      };
      storage.appendCompilerRun(summary);
      return summary;
    }

    // Apply all wiki mutations strictly inside the isolated staging directory first.
    const stagedWrites = new Set<string>();
    const stagedDeletes = new Set<string>();
    let pagesCreated = 0;
    let pagesUpdated = 0;

    for (const update of driverOutput.wikiUpdates) {
      const applied = applyWikiUpdate(stagingDir, update, dateStr, scrubOpts);
      stagedWrites.add(update.path);
      if (applied === 'created') pagesCreated += 1;
      else if (applied === 'updated') pagesUpdated += 1;
    }

    for (const inboxRel of validConsumedInboxPaths) {
      const resolved = resolveSafePath(stagingDir, inboxRel, { mustExist: true });
      unlinkSync(resolved.absPath);
      stagedDeletes.add(inboxRel);
    }
    const inboxConsumed = stagedDeletes.size;

    if (pagesCreated > 0 || pagesUpdated > 0 || inboxConsumed > 0) {
      const updatedTree = readWikiTree(stagingWiki);
      const formalForIndex = updatedTree.pages
        .map((p) => {
          const dirType = WIKI_DIR_TO_PAGE_TYPE[p.path.split('/')[0] ?? ''];
          const resolvedType = (WIKI_PAGE_TYPES as readonly string[]).includes(p.type)
            ? (p.type as WikiPageType)
            : dirType;
          return resolvedType
            ? { path: p.path, type: resolvedType, title: p.title, summary: p.summary }
            : null;
        })
        .filter((p): p is { path: string; type: WikiPageType; title: string; summary: string } => p !== null);
      const nextIndex = renderBijectiveIndex(
        wiki.template,
        formalForIndex,
        wiki.indexMaxLines ?? INDEX_HARD_MAX_LINES,
        INDEX_HARD_MAX_BYTES,
      );
      atomicWriteFile(join(stagingDir, 'index.md'), nextIndex, 0o644);
      stagedWrites.add('index.md');
      appendLogEntry(
        stagingDir,
        dateStr,
        runId,
        scrubText(
          `Compiled (${driver.name}): +${pagesCreated} created, ~${pagesUpdated} updated, ${inboxConsumed} inbox consumed, ${validProcessedTraceKeys.length} trace(s) processed.`,
          scrubOpts,
        ),
      );
      stagedWrites.add('log.md');
    }

    // Mandatory deterministic lint gate on the isolated staging directory.
    const lint = runBotmuxWikiLint(stagingWiki, opts.botmuxBin, opts.botmuxArgs, opts.lintRunner);
    if (!lint.ok) {
      const errMsg = lint.errors.slice(0, 5).map((e) => e.message).join('; ') || 'Wiki lint failed';
      const summary: CompilerRunSummary = {
        runId,
        wikiId: wiki.id,
        startedAt,
        finishedAt: new Date().toISOString(),
        dryRun,
        driver: driver.name,
        status: 'rolled_back',
        tracesScanned: safeTraces.length,
        inboxConsumed: 0,
        wikiPagesUpdated: 0,
        wikiPagesCreated: 0,
        skillProposalsCreated: 0,
        openLoopsCreated: 0,
        lintOk: false,
        summary: 'Lint failed in isolated staging; live wiki was not modified.',
        error: errMsg,
      };
      storage.appendCompilerRun(summary);
      return summary;
    }

    if (dryRun) {
      const summary: CompilerRunSummary = {
        runId,
        wikiId: wiki.id,
        startedAt,
        finishedAt: new Date().toISOString(),
        dryRun: true,
        driver: driver.name,
        status: pagesCreated > 0 || pagesUpdated > 0 || inboxConsumed > 0 || allowedProposals.length > 0 || driverOutput.openLoops.length > 0
          ? 'completed'
          : 'noop',
        tracesScanned: safeTraces.length,
        inboxConsumed,
        wikiPagesUpdated: pagesUpdated,
        wikiPagesCreated: pagesCreated,
        skillProposalsCreated: allowedProposals.length,
        openLoopsCreated: driverOutput.openLoops.length,
        lintOk: true,
        summary: `[dry-run] ${driverOutput.summary}`,
      };
      storage.appendCompilerRun(summary);
      return summary;
    }

    // Compute the exact minimal file list to publish to the real wiki.
    const actualWrites: Array<{ relPath: string; buf: Buffer }> = [];
    for (const relPath of [...stagedWrites].sort(compareAscii)) {
      const stagedBuf = readBoundedFileNoFollow(resolveSafePath(stagingDir, relPath, { mustExist: true }).absPath, MAX_STAGE_FILE_BYTES);
      const stagedHash = sha256Hex(stagedBuf);
      if (initialHashes.get(relPath) !== stagedHash) {
        actualWrites.push({ relPath, buf: stagedBuf });
      }
    }
    const actualDeletes = [...stagedDeletes]
      .filter((relPath) => !stagedWrites.has(relPath) && initialHashes.has(relPath))
      .sort(compareAscii);
    const changedPaths = [...actualWrites.map((w) => w.relPath), ...actualDeletes];

    // Pre-flight verification before touching the live wiki.
    if (isRepo && changedPaths.length > 0) {
      const currentHead = getCurrentGitHead(canonicalRoot);
      if (currentHead !== headBefore) {
        throw new SecurityError(
          'concurrent_git_head_changed',
          'Wiki repository HEAD changed concurrently during compile; aborting without modifying files',
          409,
        );
      }
      if (headBefore) {
        const stagedConflict = execGit(canonicalRoot, ['diff', '--cached', '--name-only', headBefore, '--', ...changedPaths]);
        if (stagedConflict.status === 0 && stagedConflict.stdout.trim().length > 0) {
          throw new SecurityError(
            'concurrent_staged_conflict',
            `Wiki index already has staged changes overlapping compiler paths: ${stagedConflict.stdout.trim().split('\n').join(', ')}`,
            409,
          );
        }
      }
    }

    const verifyLiveFileMatchesInitial = (relPath: string): { targetAbs: string; currentBuf?: Buffer } => {
      const resolved = resolveSafePath(canonicalRoot, relPath, { mustExist: false });
      const st = tryLstat(resolved.absPath);
      const initialHash = initialHashes.get(relPath);
      if (st && (st.isSymbolicLink() || !st.isFile())) {
        throw new SecurityError('symlink_rejected', `Live wiki path became unsafe: ${relPath}`, 409);
      }
      if (initialHash === undefined) {
        if (st) {
          throw new SecurityError('concurrent_modification', `File was created concurrently: ${relPath}`, 409);
        }
        return { targetAbs: resolved.absPath };
      }
      if (!st) {
        throw new SecurityError('concurrent_modification', `File was removed concurrently: ${relPath}`, 409);
      }
      const currentBuf = readBoundedFileNoFollow(resolved.absPath, MAX_STAGE_FILE_BYTES);
      if (sha256Hex(currentBuf) !== initialHash) {
        throw new SecurityError('concurrent_modification', `File was modified concurrently: ${relPath}`, 409);
      }
      return { targetAbs: resolved.absPath, currentBuf };
    };

    for (const w of actualWrites) verifyLiveFileMatchesInitial(w.relPath);
    for (const d of actualDeletes) verifyLiveFileMatchesInitial(d);

    // Publish exact file edits and inbox removals with per-file backups.
    if (changedPaths.length > 0) {
      touchedRealWiki = true;
      for (const w of actualWrites) {
        const { targetAbs, currentBuf } = verifyLiveFileMatchesInitial(w.relPath);
        if (currentBuf !== undefined) {
          const backupAbs = join(backupDir, ...w.relPath.split('/'));
          atomicWriteFile(backupAbs, currentBuf, 0o600);
          appliedWrites.push({ relPath: w.relPath, existed: true, backupAbs });
        } else {
          appliedWrites.push({ relPath: w.relPath, existed: false });
        }
        atomicWriteFile(targetAbs, w.buf, 0o644);
      }

      for (const relPath of actualDeletes) {
        const { targetAbs, currentBuf } = verifyLiveFileMatchesInitial(relPath);
        if (currentBuf === undefined) {
          throw new SecurityError('concurrent_modification', `Inbox note disappeared concurrently: ${relPath}`, 409);
        }
        const backupAbs = join(backupDir, ...relPath.split('/'));
        atomicWriteFile(backupAbs, currentBuf, 0o600);
        const subRel = relPath.startsWith('inbox/') ? relPath.slice('inbox/'.length) : relPath;
        atomicWriteFile(join(consumedRunDir, ...subRel.split('/')), currentBuf, 0o600);
        unlinkSync(targetAbs);
        appliedDeletes.push({ relPath, backupAbs });
      }
    }

    // Commit ONLY the exact compiler-owned paths using an isolated GIT_INDEX_FILE and atomic HEAD CAS.
    let commitSha: string | undefined;
    let gitChanged = changedPaths.length > 0;
    if (isRepo && changedPaths.length > 0) {
      const idxEnv = { GIT_INDEX_FILE: tmpIndexPath };
      if (headBefore) {
        const rt = execGit(canonicalRoot, ['read-tree', headBefore], { env: idxEnv });
        if (rt.status !== 0) {
          throw new Error(`git read-tree failed: ${rt.stderr.trim()}`);
        }
      }
      if (actualWrites.length > 0) {
        const addRes = execGit(canonicalRoot, ['add', '--', ...actualWrites.map((w) => w.relPath)], { env: idxEnv });
        if (addRes.status !== 0) {
          throw new Error(`git add failed: ${addRes.stderr.trim()}`);
        }
      }
      if (actualDeletes.length > 0) {
        const rmRes = execGit(
          canonicalRoot,
          ['rm', '--cached', '--ignore-unmatch', '--', ...actualDeletes],
          { env: idxEnv },
        );
        if (rmRes.status !== 0) {
          throw new Error(`git rm --cached failed: ${rmRes.stderr.trim()}`);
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
        gitChanged = false;
      } else {
        const preCommitHead = getCurrentGitHead(canonicalRoot);
        if (preCommitHead !== headBefore) {
          throw new SecurityError(
            'concurrent_git_head_changed',
            'Wiki repository HEAD changed concurrently before commit',
            409,
          );
        }
        const commitMsg = sanitizeSingleLine(
          `chore(wiki): compile ${wiki.id} (+${pagesCreated}/~${pagesUpdated}, inbox=${inboxConsumed})`,
          180,
        );
        const commitTreeArgs = [
          '-c', 'commit.gpgsign=false',
          'commit-tree',
          newTreeSha,
          ...(headBefore ? ['-p', headBefore] : []),
          '-m',
          commitMsg,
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
        const casRes = execGit(canonicalRoot, [
          'update-ref',
          '-m',
          commitMsg,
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
        commitSha = newCommitSha;
        publishedCommitSha = newCommitSha;
        gitChanged = true;

        // Sync ONLY the compiler-owned paths in the repository's real index so unrelated staged files remain intact.
        execGit(canonicalRoot, ['reset', '--quiet', newCommitSha, '--', ...changedPaths]);
      }
    }

    const finishedAt = new Date().toISOString();

    // Persist new skill proposals under shared state lock; do NOT write .patch files until approved (P1-09).
    let proposalsCreated = 0;
    if (allowedProposals.length > 0) {
      proposalsCreated = storage.updateProposals((existingProposals) => {
        const pendingKeys = new Set(
          existingProposals
            .filter((p) => p.status === 'pending')
            .map((p) => `${p.wikiId ?? ''}:${p.kind}:${p.repoName ?? ''}:${p.targetPath}`),
        );
        let added = 0;
        for (const item of allowedProposals) {
          const { draft, beforeBytes, afterBytes, scrubbedDiff, privacyDomain } = item;
          const key = `${wiki.id}:${draft.kind}:${draft.repoName ?? ''}:${draft.targetPath}`;
          if (pendingKeys.has(key)) continue;
          pendingKeys.add(key);
          const proposalId = `prop-${dateStr.replace(/-/g, '')}-${randomUUID().slice(0, 8)}`;
          const metrics = computeBloatMetrics(beforeBytes, afterBytes);
          const proposal: EvolutionProposal = {
            proposalId,
            createdAt: finishedAt,
            status: 'pending',
            wikiId: wiki.id,
            privacyDomain,
            kind: draft.kind,
            ...(draft.repoName ? { repoName: draft.repoName } : {}),
            targetPath: draft.targetPath,
            title: sanitizeSingleLine(scrubText(draft.title, scrubOpts), 160),
            rationale: sanitizeMultiline(scrubText(draft.rationale, scrubOpts), 2000),
            evidenceIds: draft.evidenceIds,
            diff: scrubbedDiff,
            beforeBytes,
            afterBytes,
            ...metrics,
            evalGateStatus: 'not_run',
          };
          existingProposals.unshift(proposal);
          added += 1;
        }
        return added;
      });
    }

    // Persist new open loops under shared state lock, carrying wikiId and privacyDomain.
    let loopsCreated = 0;
    if (driverOutput.openLoops.length > 0) {
      loopsCreated = storage.updateOpenLoops((existingLoops) => {
        const activeLoopKeys = new Set(
          existingLoops
            .filter((l) => l.status !== 'resolved' && l.status !== 'dismissed')
            .map((l) => `${l.wikiId ?? ''}:${l.kind}:${l.title.toLowerCase()}`),
        );
        let added = 0;
        for (const draft of driverOutput.openLoops as CompilerOpenLoopDraft[]) {
          const cleanTitle = sanitizeSingleLine(scrubText(draft.title, scrubOpts), 180);
          const key = `${wiki.id}:${draft.kind}:${cleanTitle.toLowerCase()}`;
          if (activeLoopKeys.has(key)) continue;
          activeLoopKeys.add(key);
          const privacyDomain = resolvePrivacyDomain(wiki, draft.evidenceRefs, tracesById);
          const loop: OpenLoopRecord = {
            schemaVersion: 1,
            loopId: `loop-${toSlug(cleanTitle, 20, 'item-')}-${randomUUID().slice(0, 6)}`,
            wikiId: wiki.id,
            privacyDomain,
            kind: draft.kind,
            title: cleanTitle,
            entities: draft.entities.map((e) => toSlug(e, 40, 'item-')),
            status: 'watching',
            openedAt: finishedAt,
            updatedAt: finishedAt,
            ...(draft.dueAt ? { dueAt: draft.dueAt } : {}),
            lastEvidenceAt: finishedAt,
            ...(draft.hypothesis ? { hypothesis: sanitizeSingleLine(scrubText(draft.hypothesis, scrubOpts), 400) } : {}),
            evidenceRefs: draft.evidenceRefs,
          };
          existingLoops.unshift(loop);
          added += 1;
        }
        return added;
      });
    }

    // Update persisted wiki lint status & ONLY the processed trace cursor keys.
    storage.updateState((st) => {
      st.wikiStatus[wiki.id] = {
        lastCompiledAt: finishedAt,
        lastLintAt: finishedAt,
        lintStatus: 'pass',
        lintErrorCount: 0,
        lintWarningCount: lint.warnings.length,
      };
      if (validProcessedTraceKeys.length > 0) {
        st.traces.lastIngestedAt = finishedAt;
      }
    });
    advanceCursorKeys(validProcessedTraceKeys);

    const runStatus: CompilerRunSummary['status'] =
      gitChanged || proposalsCreated > 0 || loopsCreated > 0 ? 'completed' : 'noop';

    const wikiUpdatesApplied = pagesCreated + pagesUpdated;
    const postDedupSummary = runStatus === 'noop'
      ? `No new changes after deduplication (${inboxConsumed} inbox note(s), ${validProcessedTraceKeys.length} trace(s) processed).`
      : driver.name === 'heuristic' || proposalsCreated !== allowedProposals.length || loopsCreated !== driverOutput.openLoops.length
        ? `${driver.name === 'heuristic' ? 'Heuristic' : driver.name} compile produced ${wikiUpdatesApplied} wiki update(s) (+${pagesCreated}/~${pagesUpdated}), ${proposalsCreated} proposal(s), ${loopsCreated} open loop(s) from ${inboxConsumed} inbox note(s) and ${validProcessedTraceKeys.length} trace(s).`
        : driverOutput.summary;

    const summary: CompilerRunSummary = {
      runId,
      wikiId: wiki.id,
      startedAt,
      finishedAt,
      dryRun: false,
      driver: driver.name,
      status: runStatus,
      tracesScanned: safeTraces.length,
      inboxConsumed,
      wikiPagesUpdated: pagesUpdated,
      wikiPagesCreated: pagesCreated,
      skillProposalsCreated: proposalsCreated,
      openLoopsCreated: loopsCreated,
      lintOk: true,
      ...(commitSha ? { commitSha } : {}),
      summary: sanitizeSingleLine(scrubText(postDedupSummary, scrubOpts), 300),
    };
    storage.appendCompilerRun(summary);
    return summary;
  } catch (err) {
    if (err instanceof CompileBusyError) throw err;
    const rollbackErrors: string[] = [];
    if (touchedRealWiki && (appliedWrites.length > 0 || appliedDeletes.length > 0 || publishedCommitSha)) {
      if (isRepo && publishedCommitSha) {
        try {
          const curHead = getCurrentGitHead(canonicalRoot);
          if (curHead === publishedCommitSha && headBefore) {
            const cas = execGit(canonicalRoot, ['update-ref', '-m', 'cognition-compiler rollback', 'HEAD', headBefore, publishedCommitSha]);
            if (cas.status !== 0) {
              rollbackErrors.push(`HEAD rollback rejected: ${cas.stderr.trim()}`);
            } else {
              const allPaths = [...appliedWrites.map((w) => w.relPath), ...appliedDeletes.map((d) => d.relPath)];
              if (allPaths.length > 0) {
                execGit(canonicalRoot, ['reset', '--quiet', headBefore, '--', ...allPaths]);
              }
            }
          } else if (curHead !== publishedCommitSha) {
            rollbackErrors.push(`HEAD moved concurrently (${curHead ?? 'none'} !== ${publishedCommitSha}); left HEAD untouched`);
          }
        } catch (rbErr) {
          rollbackErrors.push(`git rollback failed: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
        }
      }

      for (let i = appliedWrites.length - 1; i >= 0; i -= 1) {
        const entry = appliedWrites[i]!;
        try {
          const targetAbs = resolveSafePath(canonicalRoot, entry.relPath, { mustExist: false }).absPath;
          if (entry.existed && entry.backupAbs) {
            const buf = readBoundedFileNoFollow(entry.backupAbs, MAX_STAGE_FILE_BYTES);
            atomicWriteFile(targetAbs, buf, 0o644);
          } else {
            const st = tryLstat(targetAbs);
            if (st && st.isFile() && !st.isSymbolicLink()) {
              unlinkSync(targetAbs);
            }
          }
        } catch (rbErr) {
          rollbackErrors.push(`restore write ${entry.relPath}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
        }
      }

      for (let i = appliedDeletes.length - 1; i >= 0; i -= 1) {
        const entry = appliedDeletes[i]!;
        try {
          const targetAbs = resolveSafePath(canonicalRoot, entry.relPath, { mustExist: false }).absPath;
          const buf = readBoundedFileNoFollow(entry.backupAbs, MAX_STAGE_FILE_BYTES);
          atomicWriteFile(targetAbs, buf, 0o600);
        } catch (rbErr) {
          rollbackErrors.push(`restore delete ${entry.relPath}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
        }
      }

      if (rollbackErrors.length > 0) {
        preserveBackupDir = true;
      } else {
        try { rmSync(consumedRunDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }

    const baseErr = err instanceof SecurityError
      ? `${err.code}: ${err.message}`
      : err instanceof Error
        ? err.message
        : 'Unknown compile error';
    const fullErr = rollbackErrors.length > 0
      ? `${baseErr}; rollback incomplete (backup preserved at ${backupDir}): ${rollbackErrors.join(' | ')}`
      : baseErr;

    const summary: CompilerRunSummary = {
      runId,
      wikiId: wiki.id,
      startedAt,
      finishedAt: new Date().toISOString(),
      dryRun,
      driver: driver.name,
      status: 'failed',
      tracesScanned: safeTraces.length,
      inboxConsumed: 0,
      wikiPagesUpdated: 0,
      wikiPagesCreated: 0,
      skillProposalsCreated: 0,
      openLoopsCreated: 0,
      lintOk: false,
      summary: rollbackErrors.length > 0
        ? `Compile failed; rollback incomplete — backup preserved at ${backupDir}.`
        : touchedRealWiki
          ? 'Compile failed; published files restored from per-file backup.'
          : 'Compile failed in staging; live wiki was not modified.',
      error: fullErr,
    };
    try {
      storage.appendCompilerRun(summary);
    } catch {
      // Avoid overwriting a corrupted compiler-runs.json or masking the primary compile failure.
    }
    return summary;
  } finally {
    try { rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
    try { rmSync(tmpIndexPath, { force: true }); } catch { /* ignore */ }
    if (!preserveBackupDir) {
      try { rmSync(backupDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    releaseLock();
  }
}

function applyWikiUpdate(
  stagingRoot: string,
  update: CompilerWikiUpdate,
  dateStr: string,
  scrubOpts: { salt: string; redactImIds: boolean; stripHostPaths: boolean },
): 'created' | 'updated' {
  const expectedDir = WIKI_PAGE_DIRS[update.type];
  if (!update.path.startsWith(`${expectedDir}/`) || !update.path.endsWith('.md')) {
    throw new SecurityError('invalid_wiki_update_path', `Path ${update.path} does not match type ${update.type}`, 400);
  }
  const resolved = resolveSafePath(stagingRoot, update.path, { mustExist: false });
  mkdirSync(dirname(resolved.absPath), { recursive: true, mode: 0o755 });

  const cleanTitle = sanitizeSingleLine(scrubText(update.title, scrubOpts), 160);
  const cleanSummary = sanitizeSingleLine(scrubText(update.summary, scrubOpts), 240) || cleanTitle;
  const cleanBody = sanitizeMultiline(scrubText(update.body, scrubOpts), 32768);
  const cleanSources = update.sources
    .map((s) => sanitizeSingleLine(scrubText(s, scrubOpts), 160))
    .filter(Boolean);

  const existingStat = tryLstat(resolved.absPath);
  if (existingStat && existingStat.isFile() && !existingStat.isSymbolicLink() && update.mode !== 'replace') {
    const existingRaw = readBoundedFileNoFollow(resolved.absPath, MAX_WIKI_PAGE_BYTES).toString('utf8');
    const parsed = parseSafeFrontmatter(existingRaw);
    const existingSources = Array.isArray(parsed.data.sources)
      ? parsed.data.sources.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      : [];
    const mergedSources = [...new Set([...existingSources, ...cleanSources])];
    const mergedBody = mergePageBody(parsed.body, cleanBody, dateStr);
    const rendered = renderFormalPage({
      title: typeof parsed.data.title === 'string' && parsed.data.title.trim() ? parsed.data.title.trim() : cleanTitle,
      type: update.type,
      updated: dateStr,
      summary: cleanSummary,
      sources: mergedSources,
      body: mergedBody,
    });
    atomicWriteFile(resolved.absPath, rendered, 0o644);
    return 'updated';
  }

  const rendered = renderFormalPage({
    title: cleanTitle,
    type: update.type,
    updated: dateStr,
    summary: cleanSummary,
    sources: [...new Set(cleanSources)],
    body: cleanBody,
  });
  atomicWriteFile(resolved.absPath, rendered, 0o644);
  return existingStat ? 'updated' : 'created';
}
