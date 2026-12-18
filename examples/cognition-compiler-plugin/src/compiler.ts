import { randomUUID } from 'node:crypto';
import {
  readdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { buildUnifiedDiff, computeBloatMetrics, type ScannedBusinessSkillContent } from './business-repos.js';
import {
  collectReferencedInputs,
  getInboxNoteRelPath,
  getTraceCursorKey,
  isBusinessProposalKind,
  isBusinessTarget,
  isHashFallbackBusinessTarget,
  isValidBusinessTargetPath,
  MAX_RAW_EVIDENCE_IDS,
  normalizeProposalTargetPath,
  validateUnifiedDiffTarget,
  type CompilerDriver,
} from './compiler-drivers.js';
import {
  acquireWikiLock,
  atomicWriteFile,
  CompileBusyError,
  countLines,
  ensureSafeSubdir,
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
  type ScrubOptions,
} from './security.js';
import type { PluginStorage, TraceCursorMap } from './storage.js';
import { isProtectedTraceRecord } from './traces.js';
import {
  WIKI_DIR_TO_PAGE_TYPE,
  WIKI_PAGE_DIRS,
  WIKI_PAGE_TYPES,
  type BusinessRepoConfig,
  type BusinessRepoSnapshot,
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
  commitPublishedWikiChanges,
  execGit,
  getCurrentGitHead,
  getGitSymbolicHeadRef,
  gitModeToFsMode,
  isGitRepo,
  parseSafeFrontmatter,
  publishWikiFiles,
  readGitIndexEntries,
  readWikiTree,
  rollbackPublishedWikiChanges,
  runBotmuxWikiLint,
  type GitIndexEntry,
  type PublishedDeleteEntry,
  type PublishedWriteEntry,
  type SupportedGitFileMode,
  type WikiLintRunner,
} from './wiki-ops.js';

export { CompileBusyError };

const INDEX_HARD_MAX_LINES = 200;
const INDEX_HARD_MAX_BYTES = 16 * 1024;
const MAX_STAGE_FILE_BYTES = 16 * 1024 * 1024;
const MAX_WIKI_PAGE_BYTES = 1024 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const PERSISTED_COMPILE_STATE_FILES = [
  'proposals.json',
  'open-loops.json',
  'state.json',
  'compiler-runs.json',
  'trace-cursor.json',
] as const;

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function copyTreeToStagingAndHash(
  srcDir: string,
  dstDir: string,
  canonicalSrcRoot: string,
  canonicalDstRoot: string,
  relPrefix: string,
  initialHashes: Map<string, string>,
): void {
  const relSegments = relPrefix ? relPrefix.split('/') : [];
  const safeDstDir = relSegments.length > 0
    ? ensureSafeSubdir(canonicalDstRoot, relSegments, 0o700)
    : dstDir;
  const entries = readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    if (entry.isSymbolicLink()) continue;
    const srcPath = join(srcDir, entry.name);
    const dstPath = join(safeDstDir, entry.name);
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      const real = realpathSync(srcPath);
      if (!isPathInsideRoot(real, canonicalSrcRoot)) continue;
      copyTreeToStagingAndHash(real, dstPath, canonicalSrcRoot, canonicalDstRoot, relPath, initialHashes);
    } else if (entry.isFile()) {
      const buf = readBoundedFileNoFollow(srcPath, MAX_STAGE_FILE_BYTES);
      initialHashes.set(relPath, sha256Hex(buf));
      atomicWriteFile(dstPath, buf, 0o600, canonicalDstRoot);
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
  atomicWriteFile(logPath, next.endsWith('\n') ? next : `${next}\n`, 0o644, rootDir);
}

function resolvePrivacyDomain(
  wiki: WikiConfig,
  evidenceIds: readonly string[],
  tracesById: ReadonlyMap<string, ExportedTraceRecord>,
): PrivacyDomain {
  for (const ref of evidenceIds) {
    const trimmed = ref.trim();
    const id = trimmed.startsWith('trace:') ? trimmed.slice('trace:'.length) : trimmed;
    const t = tracesById.get(id);
    if (t && (t.scope === 'p2p' || t.mode === 'unknown' || isProtectedTraceRecord(t))) {
      return 'restricted';
    }
  }
  if (wiki.template === 'personal') return 'personal';
  return 'team';
}

function sanitizeEvidenceRefs(
  raw: readonly unknown[],
  scrubOpts: ScrubOptions,
  maxItems = 16,
  maxLen = 256,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = sanitizeSingleLine(scrubText(item, { ...scrubOpts, redactImIds: true, stripHostPaths: true }), maxLen);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= maxItems) break;
  }
  return out;
}

function isProposalAllowedForWiki(
  draft: CompilerSkillProposalDraft,
  wiki: WikiConfig,
  allowedRepoSet: ReadonlySet<string>,
  allowedOncallTraceIds: ReadonlySet<string>,
  scannedRepoFiles: ReadonlyMap<string, ReadonlySet<string>>,
  tracesById: ReadonlyMap<string, ExportedTraceRecord>,
  businessRepoConfigByName: ReadonlyMap<string, Pick<BusinessRepoConfig, 'skillGlobs' | 'knowledgeGlobs'>>,
): boolean {
  if (!isBusinessTarget(draft)) {
    return true;
  }

  if (wiki.template !== 'team') return false;
  if (!isBusinessProposalKind(draft.kind)) return false;
  const repoName = typeof draft.repoName === 'string' ? draft.repoName.trim() : '';
  if (!repoName || !allowedRepoSet.has(repoName)) return false;
  if (!Array.isArray(draft.evidenceIds) || draft.evidenceIds.length === 0 || draft.evidenceIds.length > MAX_RAW_EVIDENCE_IDS) {
    return false;
  }

  const repoFiles = scannedRepoFiles.get(repoName);
  for (const rawRef of draft.evidenceIds) {
    if (typeof rawRef !== 'string') return false;
    const ref = rawRef.trim();
    if (!ref || ref.length > 256 || CONTROL_CHAR_RE.test(rawRef)) return false;
    if (ref.startsWith('repo:')) {
      const rest = ref.slice('repo:'.length);
      const colonIdx = rest.indexOf(':');
      if (colonIdx <= 0) return false;
      const refRepo = rest.slice(0, colonIdx);
      const refRelPath = rest.slice(colonIdx + 1);
      if (refRepo !== repoName || !allowedRepoSet.has(refRepo)) return false;
      if (!refRelPath || !repoFiles?.has(refRelPath)) return false;
      continue;
    }
    const id = ref.startsWith('trace:') ? ref.slice('trace:'.length) : ref;
    if (!allowedOncallTraceIds.has(id)) {
      return false;
    }
  }

  if (resolvePrivacyDomain(wiki, draft.evidenceIds, tracesById) !== 'team') {
    return false;
  }

  const repoConfig = businessRepoConfigByName.get(repoName);
  if (!isValidBusinessTargetPath(draft.kind, draft.targetPath, repoConfig)) {
    return false;
  }

  const normalizedTarget = normalizeProposalTargetPath(draft.targetPath);
  const targetExistsInScannedRepo = repoFiles?.has(normalizedTarget) === true;
  // Hash-fallback slug targets cannot be created as new business targets (skill or knowledge);
  // neither beforeContent nor repo: evidence bypasses this.
  if (!targetExistsInScannedRepo && isHashFallbackBusinessTarget(normalizedTarget)) {
    return false;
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
  businessRepoConfigs?: readonly Pick<BusinessRepoConfig, 'name' | 'skillGlobs' | 'knowledgeGlobs'>[];
  businessSkillContents?: readonly ScannedBusinessSkillContent[];
  dryRun?: boolean;
  now?: Date;
  onFileWritten?: (relPath: string) => void;
  onBeforeCommit?: () => void;
  syncFileMode?: (targetAbs: string, desiredMode: number) => void;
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
  const scrubOpts = { salt: storage.redactionSalt, redactImIds: wiki.strictPrivacy, stripHostPaths: true };
  const safeTraces = opts.newTraces.filter((t) => !isProtectedTraceRecord(t));
  const traceKeysById = resolveTraceKeysMap(safeTraces, opts.traceKeysById, opts.nextTraceCursor);
  const traceIdToKeyMap = new Map<string, string>(Object.entries(traceKeysById));
  const tracesById = new Map<string, ExportedTraceRecord>(safeTraces.map((t) => [t.traceId, t]));
  const oncallNonP2pTraces = safeTraces.filter((t) => t.mode === 'oncall' && t.scope !== 'p2p');
  const allowedOncallTraceIds = new Set(oncallNonP2pTraces.map((t) => t.traceId));

  const allowedRepoSet = new Set(
    wiki.template === 'team' ? (wiki.allowedBusinessRepos ?? []) : [],
  );
  const scopedBusinessRepoSummaries = opts.businessRepoSummaries.filter((r) => allowedRepoSet.has(r.name));
  const scopedBusinessSkillContents = (opts.businessSkillContents ?? []).filter((sc) => allowedRepoSet.has(sc.repoName));
  const businessRepoConfigByName = new Map<string, Pick<BusinessRepoConfig, 'skillGlobs' | 'knowledgeGlobs'>>();
  for (const rc of opts.businessRepoConfigs ?? []) {
    if (allowedRepoSet.has(rc.name)) {
      businessRepoConfigByName.set(rc.name, rc);
    }
  }
  const scannedRepoFiles = new Map<string, Set<string>>();
  for (const repo of scopedBusinessRepoSummaries) {
    const set = scannedRepoFiles.get(repo.name) ?? new Set<string>();
    for (const item of repo.items) set.add(item.path);
    scannedRepoFiles.set(repo.name, set);
  }
  for (const sc of scopedBusinessSkillContents) {
    const set = scannedRepoFiles.get(sc.repoName) ?? new Set<string>();
    set.add(sc.path);
    scannedRepoFiles.set(sc.repoName, set);
  }

  const appliedWrites: PublishedWriteEntry[] = [];
  const appliedDeletes: PublishedDeleteEntry[] = [];
  let stagingDir: string | undefined;
  let tmpIndexPath: string | undefined;
  let backupDir: string | undefined;
  let consumedRunDir: string | undefined;
  let publishedCommitSha: string | undefined;
  let headBefore: string | undefined;
  let headSymRefBefore: string | undefined;
  let preserveBackupDir = false;
  let touchedRealWiki = false;
  let stateRollbackErrors: string[] = [];
  const isRepo = isGitRepo(canonicalRoot);

  // Acquire wiki lock immediately before entering try/finally so no directory creation can leak the lock.
  const releaseLock = acquireWikiLock(canonicalRoot, wiki.id, { locksDir: storage.locksDir() });
  try {
    const stagingRoot = storage.stagingDir(wiki.id);
    stagingDir = ensureSafeSubdir(stagingRoot, [runId], 0o700);
    tmpIndexPath = join(stagingRoot, `${runId}.index`);
    const backupsRoot = storage.backupsDir(wiki.id);
    backupDir = join(backupsRoot, runId);
    const consumedRoot = storage.consumedInboxDir(wiki.id);
    consumedRunDir = join(consumedRoot, runId);

    if (isRepo) {
      headBefore = getCurrentGitHead(canonicalRoot);
      headSymRefBefore = getGitSymbolicHeadRef(canonicalRoot);
    }

    // Build an isolated staging copy and record initial SHA-256 hashes of every regular file.
    const initialHashes = new Map<string, string>();
    copyTreeToStagingAndHash(canonicalRoot, stagingDir, canonicalRoot, stagingDir, '', initialHashes);
    const stagingWiki: WikiConfig = { ...wiki, root: stagingDir };
    const stagingTree = readWikiTree(stagingWiki);

    const stagingInboxByPath = new Map(
      stagingTree.inbox.map((n) => [getInboxNoteRelPath(n), n]),
    );
    const knownTraceKeys = new Set(safeTraces.map((t) => getTraceCursorKey(t, traceKeysById)));
    const wikiInputTraceKeys = new Set(knownTraceKeys);
    const bizInputTraceKeys = new Set(oncallNonP2pTraces.map((t) => getTraceCursorKey(t, traceKeysById)));

    // Always isolate business-proposal generation into a dedicated `business` track pass whenever a
    // team wiki has scoped business repos to evaluate, so historical wiki index/page summaries and
    // inbox notes never enter the same request as business repo assets (even on oncall-only batches).
    const isTeamWithBizRepos = wiki.template === 'team' && allowedRepoSet.size > 0;
    const hasScopedBizRepos = isTeamWithBizRepos && scopedBusinessRepoSummaries.length > 0;
    const hasBloatedBizSkill = scopedBusinessRepoSummaries.some((r) => r.bloatItems > 0);
    const shouldRunBusinessTrack = hasScopedBizRepos
      && (oncallNonP2pTraces.length > 0 || (hasBloatedBizSkill && (stagingTree.inbox.length > 0 || safeTraces.length > 0)));

    const wikiPassOut = await driver.compile({
      wiki,
      inboxNotes: stagingTree.inbox,
      newTraces: safeTraces,
      traceKeysById,
      existingIndex: stagingTree.indexMd,
      relevantPages: stagingTree.pages,
      businessRepoSummaries: [],
      businessSkillContents: [],
      salt: storage.redactionSalt,
      compileTrack: 'wiki',
      allowBusinessProposals: false,
    });
    const wikiTruncatedOrFiltered = Boolean(wikiPassOut.truncatedOrFiltered);
    let wikiRejectedOutputCount = 0;

    const candidateProposals: Array<{ draft: CompilerSkillProposalDraft; sourceTrack: 'wiki' | 'business' }> = [];
    for (const draft of wikiPassOut.skillProposals) {
      if (isBusinessTarget(draft)) {
        wikiRejectedOutputCount += 1;
        continue;
      }
      candidateProposals.push({ draft, sourceTrack: 'wiki' });
    }

    let bizTrackRan = false;
    let bizTruncatedOrFiltered = false;
    let bizRejectedOutputCount = 0;
    let rawBizProcessedTraceKeys: string[] = [];
    if (shouldRunBusinessTrack) {
      bizTrackRan = true;
      const oncallKeysById: Record<string, string> = {};
      for (const t of oncallNonP2pTraces) {
        oncallKeysById[t.traceId] = getTraceCursorKey(t, traceKeysById);
      }
      const bizPassOut = await driver.compile({
        wiki,
        inboxNotes: [],
        newTraces: oncallNonP2pTraces,
        traceKeysById: oncallKeysById,
        existingIndex: '',
        relevantPages: [],
        businessRepoSummaries: scopedBusinessRepoSummaries,
        businessSkillContents: scopedBusinessSkillContents,
        salt: storage.redactionSalt,
        compileTrack: 'business',
        allowBusinessProposals: true,
      });
      if (bizPassOut.truncatedOrFiltered) bizTruncatedOrFiltered = true;
      if (bizPassOut.wikiUpdates.length > 0 || bizPassOut.openLoops.length > 0) {
        bizRejectedOutputCount += bizPassOut.wikiUpdates.length + bizPassOut.openLoops.length;
      }
      for (const draft of bizPassOut.skillProposals) {
        if (!isBusinessTarget(draft)) {
          bizRejectedOutputCount += 1;
          continue;
        }
        candidateProposals.push({ draft, sourceTrack: 'business' });
      }
      rawBizProcessedTraceKeys = bizPassOut.processedTraceKeys ?? [];
    }

    const rawWikiUpdates = wikiPassOut.wikiUpdates;
    const rawOpenLoops = wikiPassOut.openLoops;
    // Inbox notes are exclusively owned by the wiki track; the business track can never acknowledge inbox items.
    const rawConsumedInboxPaths = wikiPassOut.consumedInboxPaths ?? [];
    const driverSummary = wikiPassOut.summary;

    const resolveTraceKeySet = (rawKeys: readonly string[], allowedSet: ReadonlySet<string>): Set<string> => {
      const out = new Set<string>();
      for (const rawKey of rawKeys) {
        const resolvedKey = knownTraceKeys.has(rawKey) ? rawKey : traceKeysById[rawKey];
        if (resolvedKey && allowedSet.has(resolvedKey)) {
          out.add(resolvedKey);
        }
      }
      return out;
    };

    // Reconcile explicit consumedInboxPaths against the actual staged snapshot.
    let validConsumedInboxPaths: string[] = [];
    for (const rawPath of rawConsumedInboxPaths) {
      const norm = rawPath.replace(/\\/g, '/').startsWith('inbox/') ? rawPath.replace(/\\/g, '/') : `inbox/${rawPath}`;
      if (stagingInboxByPath.has(norm) && !validConsumedInboxPaths.includes(norm)) {
        validConsumedInboxPaths.push(norm);
      }
    }

    // Enforce privacy-domain, kind/repo/targetPath, real-scan binding, and diff boundaries across ALL drivers before persistence.
    const skillContentByKey = new Map<string, ScannedBusinessSkillContent>();
    for (const sc of scopedBusinessSkillContents) {
      skillContentByKey.set(`${sc.repoName}:${sc.path}`, sc);
    }

    const allowedProposals: Array<{
      draft: CompilerSkillProposalDraft;
      sourceTrack: 'wiki' | 'business';
      beforeBytes: number;
      afterBytes: number;
      scrubbedDiff: string;
      privacyDomain: PrivacyDomain;
    }> = [];
    for (const { draft, sourceTrack } of candidateProposals) {
      if (
        !isProposalAllowedForWiki(
          draft,
          wiki,
          allowedRepoSet,
          allowedOncallTraceIds,
          scannedRepoFiles,
          tracesById,
          businessRepoConfigByName,
        )
      ) {
        if (sourceTrack === 'business') bizRejectedOutputCount += 1;
        else wikiRejectedOutputCount += 1;
        continue;
      }
      const isBiz = isBusinessTarget(draft);
      const normalizedTarget = normalizeProposalTargetPath(draft.targetPath);
      const targetExistsInScannedRepo = Boolean(draft.repoName && scannedRepoFiles.get(draft.repoName)?.has(normalizedTarget));
      const matchedSkill = draft.repoName
        ? skillContentByKey.get(`${draft.repoName}:${normalizedTarget}`)
        : undefined;
      // For new business repo targets (not in real scan), never trust model-supplied beforeContent/beforeBytes.
      const effectiveBeforeContent = isBiz && !targetExistsInScannedRepo
        ? ''
        : (draft.beforeContent || matchedSkill?.content || '');
      const beforeBytes = isBiz && !targetExistsInScannedRepo
        ? 0
        : draft.beforeBytes !== undefined && Number.isFinite(draft.beforeBytes) && draft.beforeBytes >= 0
          ? Math.floor(draft.beforeBytes)
          : effectiveBeforeContent
            ? Buffer.byteLength(effectiveBeforeContent, 'utf8')
            : matchedSkill?.bytes ?? 0;
      const afterBytes = Buffer.byteLength(draft.afterContent, 'utf8');
      const rawDiff = draft.diff?.trim() && validateUnifiedDiffTarget(draft.diff, draft.targetPath) && !(isBiz && !targetExistsInScannedRepo && draft.beforeContent)
        ? draft.diff
        : buildUnifiedDiff(draft.targetPath, effectiveBeforeContent, draft.afterContent);
      if (!validateUnifiedDiffTarget(rawDiff, draft.targetPath)) {
        if (sourceTrack === 'business') bizRejectedOutputCount += 1;
        else wikiRejectedOutputCount += 1;
        continue;
      }
      allowedProposals.push({
        draft,
        sourceTrack,
        beforeBytes,
        afterBytes,
        scrubbedDiff: scrubText(rawDiff, scrubOpts),
        privacyDomain: resolvePrivacyDomain(wiki, draft.evidenceIds, tracesById),
      });
    }

    // Track-separated consumption reconciliation:
    // - Never union business-track processedTraceKeys into wiki-track acknowledgements.
    // - Any trace entering the wiki track MUST be confirmed by the wiki track; if it also entered
    //   the business track, it must be confirmed by BOTH tracks (additional intersection gate).
    // - Any truncation, capacity skip, invalid-output filtering, or rejection on a track narrows
    //   that track's acknowledgements strictly to inputs referenced by its retained outputs.
    const retainedWikiProposals = allowedProposals.filter((p) => p.sourceTrack === 'wiki').map((p) => p.draft);
    const retainedBizProposals = allowedProposals.filter((p) => p.sourceTrack === 'business').map((p) => p.draft);

    let wikiConfirmedTraceKeys = resolveTraceKeySet(wikiPassOut.processedTraceKeys ?? [], wikiInputTraceKeys);
    if (wikiTruncatedOrFiltered || wikiRejectedOutputCount > 0) {
      const wikiRetainedRefs = collectReferencedInputs(
        {
          wikiUpdates: rawWikiUpdates,
          skillProposals: retainedWikiProposals,
          openLoops: rawOpenLoops,
        },
        traceIdToKeyMap,
        wikiInputTraceKeys,
      );
      validConsumedInboxPaths = validConsumedInboxPaths.filter((p) => wikiRetainedRefs.inboxPaths.has(p));
      wikiConfirmedTraceKeys = new Set([...wikiConfirmedTraceKeys].filter((k) => wikiRetainedRefs.traceKeys.has(k)));
    }

    const bizRetainedTraceKeys = bizTrackRan
      ? collectReferencedInputs(
          { wikiUpdates: [], skillProposals: retainedBizProposals, openLoops: [] },
          traceIdToKeyMap,
          bizInputTraceKeys,
        ).traceKeys
      : new Set<string>();
    let bizConfirmedTraceKeys = bizTrackRan
      ? resolveTraceKeySet(rawBizProcessedTraceKeys, bizInputTraceKeys)
      : new Set<string>();
    if (bizTrackRan && (bizTruncatedOrFiltered || bizRejectedOutputCount > 0)) {
      bizConfirmedTraceKeys = new Set([...bizConfirmedTraceKeys].filter((k) => bizRetainedTraceKeys.has(k)));
    }

    const validProcessedTraceKeys: string[] = [];
    for (const key of knownTraceKeys) {
      const inWiki = wikiInputTraceKeys.has(key);
      const inBiz = bizTrackRan && bizInputTraceKeys.has(key);
      if (inWiki && inBiz) {
        if (wikiConfirmedTraceKeys.has(key) && bizConfirmedTraceKeys.has(key)) {
          validProcessedTraceKeys.push(key);
        }
      } else if (inWiki) {
        if (wikiConfirmedTraceKeys.has(key)) {
          validProcessedTraceKeys.push(key);
        }
      } else if (inBiz) {
        if (bizConfirmedTraceKeys.has(key) && bizRetainedTraceKeys.has(key)) {
          validProcessedTraceKeys.push(key);
        }
      }
    }

    if (
      rawWikiUpdates.length === 0
      && validConsumedInboxPaths.length === 0
      && allowedProposals.length === 0
      && rawOpenLoops.length === 0
    ) {
      const lint = runBotmuxWikiLint(stagingWiki, opts.botmuxBin, opts.botmuxArgs, opts.lintRunner);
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
      storage.withStateLock(() => {
        const snapshots = storage.captureStateFileSnapshots(['compiler-runs.json', 'trace-cursor.json']);
        const touched = new Set<string>();
        try {
          touched.add('compiler-runs.json');
          storage.appendCompilerRun(summary);
          if (!dryRun && lint.ok && opts.nextTraceCursor && validProcessedTraceKeys.length > 0) {
            touched.add('trace-cursor.json');
            storage.updateTraceCursor(wiki.id, (cur) => {
              for (const key of validProcessedTraceKeys) {
                const entry = opts.nextTraceCursor![key];
                if (entry) cur[key] = entry;
              }
            });
          }
        } catch (persistErr) {
          stateRollbackErrors.push(...storage.restoreStateFileSnapshots(snapshots, [...touched]));
          throw persistErr;
        }
      });
      return summary;
    }

    // Apply all wiki mutations strictly inside the isolated staging directory first.
    const stagedWrites = new Set<string>();
    const stagedDeletes = new Set<string>();
    let pagesCreated = 0;
    let pagesUpdated = 0;

    for (const update of rawWikiUpdates) {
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
      atomicWriteFile(join(stagingDir, 'index.md'), nextIndex, 0o644, stagingDir);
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
        status: pagesCreated > 0 || pagesUpdated > 0 || inboxConsumed > 0 || allowedProposals.length > 0 || rawOpenLoops.length > 0
          ? 'completed'
          : 'noop',
        tracesScanned: safeTraces.length,
        inboxConsumed,
        wikiPagesUpdated: pagesUpdated,
        wikiPagesCreated: pagesCreated,
        skillProposalsCreated: allowedProposals.length,
        openLoopsCreated: rawOpenLoops.length,
        lintOk: true,
        summary: `[dry-run] ${driverSummary}`,
      };
      storage.appendCompilerRun(summary);
      return summary;
    }

    // Compute the exact minimal file list to publish to the real wiki.
    const actualWrites: Array<{
      relPath: string;
      buf: Buffer;
      publishedSha256: string;
      gitMode?: SupportedGitFileMode;
      mode?: number;
      prevMode?: number;
    }> = [];
    for (const relPath of [...stagedWrites].sort(compareAscii)) {
      const stagedBuf = readBoundedFileNoFollow(resolveSafePath(stagingDir, relPath, { mustExist: true }).absPath, MAX_STAGE_FILE_BYTES);
      const stagedHash = sha256Hex(stagedBuf);
      if (initialHashes.get(relPath) !== stagedHash) {
        actualWrites.push({ relPath, buf: stagedBuf, publishedSha256: stagedHash });
      }
    }
    const actualDeletes = [...stagedDeletes]
      .filter((relPath) => !stagedWrites.has(relPath) && initialHashes.has(relPath))
      .sort(compareAscii);
    const changedPaths = [...actualWrites.map((w) => w.relPath), ...actualDeletes];

    // Pre-flight verification before touching the live wiki.
    let prePublishIndexEntries = new Map<string, GitIndexEntry>();
    const deleteRestoreModes = new Map<string, number>();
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
        if (stagedConflict.status !== 0) {
          throw new Error(`git diff --cached failed: ${stagedConflict.stderr.trim()}`);
        }
        if (stagedConflict.stdout.trim().length > 0) {
          throw new SecurityError(
            'concurrent_staged_conflict',
            `Wiki index already has staged changes overlapping compiler paths: ${stagedConflict.stdout.trim().split('\n').join(', ')}`,
            409,
          );
        }
      } else {
        const stagedConflict = execGit(canonicalRoot, ['ls-files', '--cached', '--', ...changedPaths]);
        if (stagedConflict.status !== 0) {
          throw new Error(`git ls-files --cached failed: ${stagedConflict.stderr.trim()}`);
        }
        if (stagedConflict.stdout.trim().length > 0) {
          throw new SecurityError(
            'concurrent_staged_conflict',
            `Wiki index already has staged changes overlapping compiler paths: ${stagedConflict.stdout.trim().split('\n').join(', ')}`,
            409,
          );
        }
      }
      prePublishIndexEntries = readGitIndexEntries(canonicalRoot, changedPaths);
      for (const w of actualWrites) {
        const prevEntry = prePublishIndexEntries.get(w.relPath);
        const gitMode: SupportedGitFileMode = prevEntry?.mode ?? '100644';
        w.gitMode = gitMode;
        w.mode = gitModeToFsMode(gitMode);
        if (prevEntry) {
          w.prevMode = gitModeToFsMode(prevEntry.mode);
        }
      }
      for (const d of actualDeletes) {
        const prevEntry = prePublishIndexEntries.get(d);
        if (prevEntry?.mode === '100755') {
          deleteRestoreModes.set(d, 0o755);
        }
      }
    }

    // Publish exact file edits and inbox removals with per-file backups (registering strictly after success).
    if (changedPaths.length > 0) {
      touchedRealWiki = true;
      publishWikiFiles({
        canonicalRoot,
        initialHashes,
        actualWrites,
        actualDeletes,
        backupDir,
        backupTrustedRoot: storage.stateDir,
        consumedRunDir,
        consumedTrustedRoot: storage.stateDir,
        appliedWrites,
        appliedDeletes,
        deleteRestoreMode: 0o600,
        deleteRestoreModes,
        maxFileBytes: MAX_STAGE_FILE_BYTES,
        onFileWritten: opts.onFileWritten,
        syncFileMode: opts.syncFileMode,
      });
    }

    // Commit exact in-memory published bytes via hash-object + isolated GIT_INDEX_FILE + atomic HEAD CAS.
    let commitSha: string | undefined;
    let gitChanged = changedPaths.length > 0;
    let indexSyncWarnings: string[] = [];
    if (isRepo && changedPaths.length > 0) {
      const commitMsg = sanitizeSingleLine(
        `chore(wiki): compile ${wiki.id} (+${pagesCreated}/~${pagesUpdated}, inbox=${inboxConsumed})`,
        180,
      );
      const committed = commitPublishedWikiChanges({
        canonicalRoot,
        tmpIndexPath,
        headBefore,
        prePublishIndexEntries,
        actualWrites,
        actualDeletes,
        appliedWrites,
        appliedDeletes,
        commitMessage: commitMsg,
        maxFileBytes: MAX_STAGE_FILE_BYTES,
        onBeforeCommit: opts.onBeforeCommit,
      });
      commitSha = committed.commitSha;
      publishedCommitSha = committed.commitSha;
      gitChanged = committed.gitChanged;
      indexSyncWarnings = committed.warnings;
    }

    const finishedAt = new Date().toISOString();

    // Snapshot all 5 state files and persist them (including trace-cursor.json) within a SINGLE
    // .state.lock hold. If any step fails, restore every touched file to its snapshot BEFORE
    // releasing .state.lock, then rethrow to trigger wiki/Git rollback.
    const summary = storage.withStateLock(() => {
      const stateSnapshots = storage.captureStateFileSnapshots(PERSISTED_COMPILE_STATE_FILES);
      const touchedStateFiles = new Set<string>();
      try {
        let proposalsCreated = 0;
        if (allowedProposals.length > 0) {
          touchedStateFiles.add('proposals.json');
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
                evidenceIds: sanitizeEvidenceRefs(draft.evidenceIds, scrubOpts),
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

        let loopsCreated = 0;
        if (rawOpenLoops.length > 0) {
          touchedStateFiles.add('open-loops.json');
          loopsCreated = storage.updateOpenLoops((existingLoops) => {
            const activeLoopKeys = new Set(
              existingLoops
                .filter((l) => l.status !== 'resolved' && l.status !== 'dismissed')
                .map((l) => `${l.wikiId ?? ''}:${l.kind}:${l.title.toLowerCase()}`),
            );
            let added = 0;
            for (const draft of rawOpenLoops) {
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
                evidenceRefs: sanitizeEvidenceRefs(draft.evidenceRefs, scrubOpts),
              };
              existingLoops.unshift(loop);
              added += 1;
            }
            return added;
          });
        }

        touchedStateFiles.add('state.json');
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

        const runStatus: CompilerRunSummary['status'] =
          gitChanged || proposalsCreated > 0 || loopsCreated > 0 ? 'completed' : 'noop';
        const wikiUpdatesApplied = pagesCreated + pagesUpdated;
        const postDedupSummary = runStatus === 'noop'
          ? `No new changes after deduplication (${inboxConsumed} inbox note(s), ${validProcessedTraceKeys.length} trace(s) processed).`
          : driver.name === 'heuristic' || proposalsCreated !== allowedProposals.length || loopsCreated !== rawOpenLoops.length
            ? `${driver.name === 'heuristic' ? 'Heuristic' : driver.name} compile produced ${wikiUpdatesApplied} wiki update(s) (+${pagesCreated}/~${pagesUpdated}), ${proposalsCreated} proposal(s), ${loopsCreated} open loop(s) from ${inboxConsumed} inbox note(s) and ${validProcessedTraceKeys.length} trace(s).`
            : driverSummary;
        const warnSuffix = indexSyncWarnings.length > 0
          ? ` [${indexSyncWarnings.length} index sync warning(s)]`
          : '';

        const runSummary: CompilerRunSummary = {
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
          summary: sanitizeSingleLine(scrubText(`${postDedupSummary}${warnSuffix}`, scrubOpts), 300),
          ...(indexSyncWarnings.length > 0 ? { warnings: indexSyncWarnings } : {}),
        };
        touchedStateFiles.add('compiler-runs.json');
        storage.appendCompilerRun(runSummary);
        if (!dryRun && opts.nextTraceCursor && validProcessedTraceKeys.length > 0) {
          touchedStateFiles.add('trace-cursor.json');
          storage.updateTraceCursor(wiki.id, (cur) => {
            for (const key of validProcessedTraceKeys) {
              const entry = opts.nextTraceCursor![key];
              if (entry) {
                cur[key] = entry;
              }
            }
          });
        }
        return runSummary;
      } catch (persistErr) {
        stateRollbackErrors.push(...storage.restoreStateFileSnapshots(stateSnapshots, [...touchedStateFiles]));
        throw persistErr;
      }
    });
    return summary;
  } catch (err) {
    if (err instanceof CompileBusyError) throw err;
    const rollbackErrors: string[] = [];
    if (touchedRealWiki && (appliedWrites.length > 0 || appliedDeletes.length > 0 || publishedCommitSha)) {
      rollbackErrors.push(
        ...rollbackPublishedWikiChanges({
          canonicalRoot,
          isRepo,
          headBefore,
          headSymRefBefore,
          publishedCommitSha,
          appliedWrites,
          appliedDeletes,
          maxFileBytes: MAX_STAGE_FILE_BYTES,
        }),
      );
      if (rollbackErrors.length > 0) {
        preserveBackupDir = true;
      } else if (consumedRunDir) {
        try { rmSync(consumedRunDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }

    if (stateRollbackErrors.length > 0) {
      rollbackErrors.push(...stateRollbackErrors);
      preserveBackupDir = true;
      stateRollbackErrors = [];
    }

    const baseErr = err instanceof SecurityError
      ? `${err.code}: ${err.message}`
      : err instanceof Error
        ? err.message
        : 'Unknown compile error';
    const backupNote = backupDir ? `backup preserved at ${backupDir}` : 'backup path unavailable';
    const fullErr = rollbackErrors.length > 0
      ? `${baseErr}; rollback incomplete (${backupNote}): ${rollbackErrors.join(' | ')}`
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
        ? `Compile failed; rollback incomplete — ${backupNote}.`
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
    if (stagingDir) {
      try { rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    if (tmpIndexPath) {
      try { rmSync(tmpIndexPath, { force: true }); } catch { /* ignore */ }
    }
    if (backupDir && !preserveBackupDir) {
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
    atomicWriteFile(resolved.absPath, rendered, 0o644, stagingRoot);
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
  atomicWriteFile(resolved.absPath, rendered, 0o644, stagingRoot);
  return existingStat ? 'updated' : 'created';
}
