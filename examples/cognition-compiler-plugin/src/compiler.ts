import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  copyFileSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { buildUnifiedDiff, computeBloatMetrics, type ScannedBusinessSkillContent } from './business-repos.js';
import type { CompilerDriver } from './compiler-drivers.js';
import {
  atomicWriteFile,
  countLines,
  isPathInsideRoot,
  isPlainRecord,
  readBoundedFileNoFollow,
  resolveSafePath,
  safeJsonParse,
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
import {
  WIKI_DIR_TO_PAGE_TYPE,
  WIKI_PAGE_DIRS,
  WIKI_PAGE_TYPES,
  type BusinessRepoSnapshot,
  type CompilerRunSummary,
  type CompilerWikiUpdate,
  type EvolutionProposal,
  type ExportedTraceRecord,
  type OpenLoopRecord,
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

const INDEX_HARD_MAX_LINES = 200;
const INDEX_HARD_MAX_BYTES = 16 * 1024;
const STALE_LOCK_MS = 10 * 60_000;

export class CompileBusyError extends SecurityError {
  constructor(wikiId: string) {
    super('compile_in_progress', `A compile run is already active for wiki "${wikiId}"`, 409);
    this.name = 'CompileBusyError';
  }
}

const activeWikiLocks = new Set<string>();

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== 'ESRCH';
  }
}

function acquireCompileLock(storage: PluginStorage, canonicalRoot: string, wikiId: string, runId: string): () => void {
  if (activeWikiLocks.has(canonicalRoot)) {
    throw new CompileBusyError(wikiId);
  }
  const lockPath = join(storage.locksDir(), `compile-${sha256Hex(canonicalRoot).slice(0, 16)}.lock`);
  const payload = JSON.stringify({ pid: process.pid, runId, acquiredAt: new Date().toISOString() });
  const flags =
    constants.O_CREAT
    | constants.O_EXCL
    | constants.O_WRONLY
    | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW);

  const tryCreate = (): boolean => {
    try {
      const fd = openSync(lockPath, flags, 0o600);
      try {
        writeSync(fd, payload, null, 'utf8');
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') return false;
      throw err;
    }
  };

  if (!tryCreate()) {
    // Check for stale lock from a dead process.
    try {
      const st = tryLstat(lockPath);
      if (st && st.isFile() && !st.isSymbolicLink() && Date.now() - st.mtimeMs > STALE_LOCK_MS) {
        const raw = safeJsonParse<unknown>(readBoundedFileNoFollow(lockPath, 4096).toString('utf8'));
        const pid = isPlainRecord(raw) && typeof raw.pid === 'number' ? raw.pid : -1;
        if (!isProcessAlive(pid)) {
          unlinkSync(lockPath);
        }
      }
    } catch {
      // Treat unreadable lock as active.
    }
    if (!tryCreate()) {
      throw new CompileBusyError(wikiId);
    }
  }

  activeWikiLocks.add(canonicalRoot);
  return () => {
    activeWikiLocks.delete(canonicalRoot);
    try { unlinkSync(lockPath); } catch { /* ignore */ }
  };
}

function copyTreeExcludingGit(srcDir: string, dstDir: string, canonicalSrcRoot: string): void {
  mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    if (entry.isSymbolicLink()) continue;
    const srcPath = join(srcDir, entry.name);
    const dstPath = join(dstDir, entry.name);
    if (entry.isDirectory()) {
      const real = realpathSync(srcPath);
      if (!isPathInsideRoot(real, canonicalSrcRoot)) continue;
      copyTreeExcludingGit(real, dstPath, canonicalSrcRoot);
    } else if (entry.isFile()) {
      copyFileSync(srcPath, dstPath);
    }
  }
}

function restoreTreeFromSnapshot(canonicalRoot: string, snapshotDir: string): void {
  for (const entry of readdirSync(canonicalRoot, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    rmSync(join(canonicalRoot, entry.name), { recursive: true, force: true });
  }
  const canonicalSnap = realpathSync(snapshotDir);
  copyTreeExcludingGit(canonicalSnap, canonicalRoot, canonicalSnap);
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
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

  let last = buildMinimal();
  for (const gen of candidates) {
    const text = gen();
    last = text;
    if (countLines(text) <= lineLimit && Buffer.byteLength(text, 'utf8') <= byteLimit) {
      return text;
    }
  }
  return last;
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

function appendLogEntry(canonicalRoot: string, dateStr: string, runId: string, entryLine: string): void {
  const logPath = join(canonicalRoot, 'log.md');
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

export interface RunCompileOptions {
  wiki: WikiConfig;
  storage: PluginStorage;
  driver: CompilerDriver;
  botmuxBin: string;
  botmuxArgs: readonly string[];
  lintRunner?: WikiLintRunner;
  newTraces: ExportedTraceRecord[];
  nextTraceCursor?: TraceCursorMap;
  businessRepoSummaries: BusinessRepoSnapshot[];
  businessSkillContents?: readonly ScannedBusinessSkillContent[];
  dryRun?: boolean;
  now?: Date;
}

export async function runSingleWriterCompile(opts: RunCompileOptions): Promise<CompilerRunSummary> {
  const { wiki, storage, driver, newTraces, businessRepoSummaries } = opts;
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
  const releaseLock = acquireCompileLock(storage, canonicalRoot, wiki.id, runId);

  const snapshotDir = join(storage.snapshotsDir(), runId);
  const consumedRunDir = join(storage.consumedInboxDir(wiki.id), runId);
  const scrubOpts = { salt: storage.redactionSalt, redactImIds: wiki.strictPrivacy, stripHostPaths: true };

  let snapshotTaken = false;
  let headBefore: string | undefined;

  try {
    if (isGitRepo(canonicalRoot)) {
      const headRes = execGit(canonicalRoot, ['rev-parse', '--verify', 'HEAD']);
      if (headRes.status === 0) headBefore = headRes.stdout.trim();
    }

    const tree = readWikiTree(wiki);
    const driverOutput = await driver.compile({
      wiki,
      inboxNotes: tree.inbox,
      newTraces,
      existingIndex: tree.indexMd,
      relevantPages: tree.pages,
      businessRepoSummaries,
      ...(opts.businessSkillContents ? { businessSkillContents: opts.businessSkillContents } : {}),
      salt: storage.redactionSalt,
    });

    if (
      driverOutput.wikiUpdates.length === 0
      && tree.inbox.length === 0
      && driverOutput.skillProposals.length === 0
      && driverOutput.openLoops.length === 0
    ) {
      const lint = runBotmuxWikiLint(wiki, opts.botmuxBin, opts.botmuxArgs, opts.lintRunner);
      const summary: CompilerRunSummary = {
        runId,
        wikiId: wiki.id,
        startedAt,
        finishedAt: new Date().toISOString(),
        dryRun,
        driver: driver.name,
        status: 'noop',
        tracesScanned: newTraces.length,
        inboxConsumed: 0,
        wikiPagesUpdated: 0,
        wikiPagesCreated: 0,
        skillProposalsCreated: 0,
        openLoopsCreated: 0,
        lintOk: lint.ok,
        summary: 'No changes detected.',
      };
      if (!dryRun && opts.nextTraceCursor) {
        storage.saveTraceCursor(opts.nextTraceCursor, wiki.id);
      }
      storage.appendCompilerRun(summary);
      return summary;
    }

    // Take full working tree snapshot (excluding .git) before mutating anything.
    copyTreeExcludingGit(canonicalRoot, snapshotDir, canonicalRoot);
    snapshotTaken = true;

    let pagesCreated = 0;
    let pagesUpdated = 0;

    for (const update of driverOutput.wikiUpdates) {
      const applied = applyWikiUpdate(canonicalRoot, update, dateStr, scrubOpts);
      if (applied === 'created') pagesCreated += 1;
      else if (applied === 'updated') pagesUpdated += 1;
    }

    // Move consumed inbox notes out of wiki/inbox/ into stateDir/consumed-inbox/<wikiId>/<runId>/.
    let inboxConsumed = 0;
    if (tree.inbox.length > 0 && (driverOutput.wikiUpdates.length > 0 || driver.name !== 'http-llm')) {
      mkdirSync(consumedRunDir, { recursive: true, mode: 0o700 });
      for (const note of tree.inbox) {
        const resolved = resolveSafePath(canonicalRoot, `inbox/${note.filename}`, { mustExist: true });
        copyFileSync(resolved.absPath, join(consumedRunDir, note.filename));
        unlinkSync(resolved.absPath);
        inboxConsumed += 1;
      }
    }

    // Rebuild index.md strictly matching all formal pages (bijection).
    if (pagesCreated > 0 || pagesUpdated > 0 || inboxConsumed > 0) {
      const updatedTree = readWikiTree(wiki);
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
      atomicWriteFile(join(canonicalRoot, 'index.md'), nextIndex, 0o644);
      appendLogEntry(
        canonicalRoot,
        dateStr,
        runId,
        scrubText(
          `Compiled (${driver.name}): +${pagesCreated} created, ~${pagesUpdated} updated, ${inboxConsumed} inbox consumed, ${newTraces.length} trace(s) scanned.`,
          scrubOpts,
        ),
      );
    }

    // Mandatory deterministic lint gate before commit.
    const lint = runBotmuxWikiLint(wiki, opts.botmuxBin, opts.botmuxArgs, opts.lintRunner);
    if (!lint.ok) {
      restoreTreeFromSnapshot(canonicalRoot, snapshotDir);
      rmSync(consumedRunDir, { recursive: true, force: true });
      const errMsg = lint.errors.slice(0, 5).map((e) => e.message).join('; ') || 'Wiki lint failed';
      const summary: CompilerRunSummary = {
        runId,
        wikiId: wiki.id,
        startedAt,
        finishedAt: new Date().toISOString(),
        dryRun,
        driver: driver.name,
        status: 'rolled_back',
        tracesScanned: newTraces.length,
        inboxConsumed: 0,
        wikiPagesUpdated: 0,
        wikiPagesCreated: 0,
        skillProposalsCreated: 0,
        openLoopsCreated: 0,
        lintOk: false,
        summary: `Lint failed; rolled back all edits to pre-compile snapshot.`,
        error: errMsg,
      };
      storage.appendCompilerRun(summary);
      return summary;
    }

    if (dryRun) {
      restoreTreeFromSnapshot(canonicalRoot, snapshotDir);
      rmSync(consumedRunDir, { recursive: true, force: true });
      const summary: CompilerRunSummary = {
        runId,
        wikiId: wiki.id,
        startedAt,
        finishedAt: new Date().toISOString(),
        dryRun: true,
        driver: driver.name,
        status: pagesCreated > 0 || pagesUpdated > 0 || inboxConsumed > 0 ? 'completed' : 'noop',
        tracesScanned: newTraces.length,
        inboxConsumed,
        wikiPagesUpdated: pagesUpdated,
        wikiPagesCreated: pagesCreated,
        skillProposalsCreated: driverOutput.skillProposals.length,
        openLoopsCreated: driverOutput.openLoops.length,
        lintOk: true,
        summary: `[dry-run] ${driverOutput.summary}`,
      };
      storage.appendCompilerRun(summary);
      return summary;
    }

    // Commit changes if wiki is a git repo.
    let commitSha: string | undefined;
    let gitChanged = pagesCreated > 0 || pagesUpdated > 0 || inboxConsumed > 0;
    if (isGitRepo(canonicalRoot)) {
      const statusRes = execGit(canonicalRoot, ['status', '--porcelain', '--']);
      if (statusRes.stdout.trim().length > 0) {
        const addRes = execGit(canonicalRoot, ['add', '-A']);
        if (addRes.status !== 0) {
          throw new Error(`git add failed: ${addRes.stderr.trim()}`);
        }
        const commitMsg = sanitizeSingleLine(
          `chore(wiki): compile ${wiki.id} (+${pagesCreated}/~${pagesUpdated}, inbox=${inboxConsumed})`,
          180,
        );
        const commitRes = execGit(canonicalRoot, [
          '-c', 'user.name=cognition-compiler',
          '-c', 'user.email=cognition-compiler@local',
          'commit',
          '--no-gpg-sign',
          '-m',
          commitMsg,
        ]);
        if (commitRes.status !== 0) {
          throw new Error(`git commit failed: ${commitRes.stderr.trim()}`);
        }
        const shaRes = execGit(canonicalRoot, ['rev-parse', '--verify', 'HEAD']);
        if (shaRes.status === 0) commitSha = shaRes.stdout.trim();
        gitChanged = true;
      } else {
        gitChanged = false;
      }
    }

    // Persist new skill proposals (deduplicated against existing pending proposals).
    const skillContentByKey = new Map<string, ScannedBusinessSkillContent>();
    for (const sc of opts.businessSkillContents ?? []) {
      skillContentByKey.set(`${sc.repoName}:${sc.path}`, sc);
    }
    const existingProposals = storage.loadProposals();
    const pendingKeys = new Set(
      existingProposals
        .filter((p) => p.status === 'pending')
        .map((p) => `${p.kind}:${p.repoName ?? ''}:${p.targetPath}`),
    );
    let proposalsCreated = 0;
    const finishedAt = new Date().toISOString();

    for (const draft of driverOutput.skillProposals) {
      const key = `${draft.kind}:${draft.repoName ?? ''}:${draft.targetPath}`;
      if (pendingKeys.has(key)) continue;
      pendingKeys.add(key);
      const proposalId = `prop-${dateStr.replace(/-/g, '')}-${randomUUID().slice(0, 8)}`;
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
      const diff = draft.diff?.trim()
        ? draft.diff
        : buildUnifiedDiff(draft.targetPath, effectiveBeforeContent, draft.afterContent);
      const metrics = computeBloatMetrics(beforeBytes, afterBytes);
      const patchPath = storage.writeProposalPatch(proposalId, diff);
      const proposal: EvolutionProposal = {
        proposalId,
        createdAt: finishedAt,
        status: 'pending',
        kind: draft.kind,
        ...(draft.repoName ? { repoName: draft.repoName } : {}),
        targetPath: draft.targetPath,
        title: sanitizeSingleLine(scrubText(draft.title, scrubOpts), 160),
        rationale: sanitizeMultiline(scrubText(draft.rationale, scrubOpts), 2000),
        evidenceIds: draft.evidenceIds,
        diff: scrubText(diff, scrubOpts),
        beforeBytes,
        afterBytes,
        ...metrics,
        evalGateStatus: 'not_run',
        patchPath,
      };
      existingProposals.unshift(proposal);
      proposalsCreated += 1;
    }
    if (proposalsCreated > 0) {
      storage.saveProposals(existingProposals);
    }

    // Persist new open loops (deduplicated against active loops with same kind+title).
    const existingLoops = storage.loadOpenLoops();
    const activeLoopKeys = new Set(
      existingLoops
        .filter((l) => l.status !== 'resolved' && l.status !== 'dismissed')
        .map((l) => `${l.kind}:${l.title.toLowerCase()}`),
    );
    let loopsCreated = 0;
    for (const draft of driverOutput.openLoops) {
      const cleanTitle = sanitizeSingleLine(scrubText(draft.title, scrubOpts), 180);
      const key = `${draft.kind}:${cleanTitle.toLowerCase()}`;
      if (activeLoopKeys.has(key)) continue;
      activeLoopKeys.add(key);
      const loop: OpenLoopRecord = {
        schemaVersion: 1,
        loopId: `loop-${toSlug(cleanTitle, 20)}-${randomUUID().slice(0, 6)}`,
        kind: draft.kind,
        title: cleanTitle,
        entities: draft.entities.map((e) => toSlug(e, 40)),
        status: 'watching',
        openedAt: finishedAt,
        updatedAt: finishedAt,
        ...(draft.dueAt ? { dueAt: draft.dueAt } : {}),
        lastEvidenceAt: finishedAt,
        ...(draft.hypothesis ? { hypothesis: sanitizeSingleLine(scrubText(draft.hypothesis, scrubOpts), 400) } : {}),
        evidenceRefs: draft.evidenceRefs,
      };
      existingLoops.unshift(loop);
      loopsCreated += 1;
    }
    if (loopsCreated > 0) {
      storage.saveOpenLoops(existingLoops);
    }

    // Update persisted wiki lint status & trace cursor.
    storage.updateState((st) => {
      st.wikiStatus[wiki.id] = {
        lastCompiledAt: finishedAt,
        lastLintAt: finishedAt,
        lintStatus: 'pass',
        lintErrorCount: 0,
        lintWarningCount: lint.warnings.length,
      };
      if (newTraces.length > 0) {
        st.traces.lastIngestedAt = finishedAt;
      }
    });
    if (opts.nextTraceCursor) {
      storage.saveTraceCursor(opts.nextTraceCursor, wiki.id);
    }

    const runStatus: CompilerRunSummary['status'] =
      gitChanged || proposalsCreated > 0 || loopsCreated > 0 ? 'completed' : 'noop';

    const wikiUpdatesApplied = pagesCreated + pagesUpdated;
    const postDedupSummary = runStatus === 'noop'
      ? `No new changes after deduplication (${inboxConsumed} inbox note(s), ${newTraces.length} trace(s) scanned).`
      : driver.name === 'heuristic' || proposalsCreated !== driverOutput.skillProposals.length || loopsCreated !== driverOutput.openLoops.length
        ? `${driver.name === 'heuristic' ? 'Heuristic' : driver.name} compile produced ${wikiUpdatesApplied} wiki update(s) (+${pagesCreated}/~${pagesUpdated}), ${proposalsCreated} proposal(s), ${loopsCreated} open loop(s) from ${inboxConsumed} inbox note(s) and ${newTraces.length} trace(s).`
        : driverOutput.summary;

    const summary: CompilerRunSummary = {
      runId,
      wikiId: wiki.id,
      startedAt,
      finishedAt,
      dryRun: false,
      driver: driver.name,
      status: runStatus,
      tracesScanned: newTraces.length,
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
    if (snapshotTaken) {
      try {
        if (isGitRepo(canonicalRoot) && headBefore) {
          execGit(canonicalRoot, ['reset', '--mixed', headBefore]);
        }
        restoreTreeFromSnapshot(canonicalRoot, snapshotDir);
      } catch {
        // Best-effort rollback on unexpected failure.
      }
      try { rmSync(consumedRunDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    const summary: CompilerRunSummary = {
      runId,
      wikiId: wiki.id,
      startedAt,
      finishedAt: new Date().toISOString(),
      dryRun,
      driver: driver.name,
      status: 'failed',
      tracesScanned: newTraces.length,
      inboxConsumed: 0,
      wikiPagesUpdated: 0,
      wikiPagesCreated: 0,
      skillProposalsCreated: 0,
      openLoopsCreated: 0,
      lintOk: false,
      summary: 'Compile failed; working tree restored.',
      error: err instanceof Error ? err.message : 'Unknown compile error',
    };
    storage.appendCompilerRun(summary);
    return summary;
  } finally {
    try { rmSync(snapshotDir, { recursive: true, force: true }); } catch { /* ignore */ }
    releaseLock();
  }
}

function applyWikiUpdate(
  canonicalRoot: string,
  update: CompilerWikiUpdate,
  dateStr: string,
  scrubOpts: { salt: string; redactImIds: boolean; stripHostPaths: boolean },
): 'created' | 'updated' {
  const expectedDir = WIKI_PAGE_DIRS[update.type];
  if (!update.path.startsWith(`${expectedDir}/`) || !update.path.endsWith('.md')) {
    throw new SecurityError('invalid_wiki_update_path', `Path ${update.path} does not match type ${update.type}`, 400);
  }
  const resolved = resolveSafePath(canonicalRoot, update.path, { mustExist: false });
  mkdirSync(dirname(resolved.absPath), { recursive: true, mode: 0o755 });

  const cleanTitle = sanitizeSingleLine(scrubText(update.title, scrubOpts), 160);
  const cleanSummary = sanitizeSingleLine(scrubText(update.summary, scrubOpts), 240) || cleanTitle;
  const cleanBody = sanitizeMultiline(scrubText(update.body, scrubOpts), 32768);
  const cleanSources = update.sources
    .map((s) => sanitizeSingleLine(scrubText(s, scrubOpts), 160))
    .filter(Boolean);

  const existingStat = tryLstat(resolved.absPath);
  if (existingStat && existingStat.isFile() && !existingStat.isSymbolicLink() && update.mode !== 'replace') {
    const existingRaw = readBoundedFileNoFollow(resolved.absPath, 1024 * 1024).toString('utf8');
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
