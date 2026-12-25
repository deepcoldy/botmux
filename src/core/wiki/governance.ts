import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { sanitizeWikiSingleLine } from './inbox-format.js';
import { lintCompiledWiki, parseWikiFrontmatter } from './linter.js';
import {
  WIKI_ONTOLOGY_DEFAULT_MAX_FILE_BYTES,
  inspectWikiOntologyLedger,
} from './ontology.js';
import { buildWikiL1IndexMarkdown } from './store.js';
import {
  countWikiLines,
  WIKI_DIR_TO_PAGE_TYPE,
  WIKI_L1_HARD_MAX_BYTES,
  WIKI_L1_HARD_MAX_LINES,
  WIKI_PAGE_DIRS,
  type WikiLintReport,
} from './types.js';

export const WIKI_AUDIT_DEFAULT_MAX_PAGE_LINES = 120;
export const WIKI_AUDIT_DEFAULT_STALE_DAYS = 90;

export type WikiAuditSeverity = 'error' | 'warn' | 'info';

export interface WikiAuditFinding {
  severity: WikiAuditSeverity;
  code: string;
  target: string;
  message: string;
}

export interface WikiAuditSummary {
  formalPages: number;
  bloatedPages: number;
  stalePages: number;
  unsourcedPages: number;
  supersededOrDeprecatedPages: number;
  indexLines: number;
  indexBytes: number;
  indexLineUtilization: number;
  indexByteUtilization: number;
  ledgerPresent: boolean;
  ledgerEntities: number;
  ledgerRelations: number;
  isolatedEntities: number;
  unsourcedEntities: number;
}

export interface WikiAuditReport {
  ok: boolean;
  root: string;
  healthScore: number;
  lint: WikiLintReport;
  summary: WikiAuditSummary;
  findings: WikiAuditFinding[];
}

export type WikiForgetPurgedStore =
  | 'ledger_entities'
  | 'ledger_relations'
  | 'inbox_notes'
  | 'formal_page'
  | 'l1_index'
  | 'blackboard';

export interface WikiTombstoneReceipt {
  targetId: string;
  root: string;
  forgottenAt: string;
  reason: string;
  dryRun: boolean;
  found: boolean;
  purgedStores: WikiForgetPurgedStore[];
  removedEntities: number;
  removedRelations: number;
  clearedSupersededByRefs: number;
  removedInboxFiles: string[];
  removedPage?: string;
  rebuiltIndex: boolean;
  lintOk: boolean;
  lintErrors: string[];
}

const ENTITY_ID_RE = /^([a-z][a-z0-9_-]{0,63}):([a-z0-9][a-z0-9._-]{0,127})$/;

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

function resolveSafeWikiRoot(wikiDir: string): string {
  const abs = resolve(wikiDir);
  let st;
  try {
    st = lstatSync(abs);
  } catch {
    throw new Error(`Wiki directory does not exist: ${abs}`);
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to operate on symlinked wiki root: ${abs}`);
  }
  if (!st.isDirectory()) {
    throw new Error(`Wiki root is not a directory: ${abs}`);
  }
  const canonical = realpathSync(abs);
  if (!statSync(canonical).isDirectory()) {
    throw new Error(`Wiki root is not a directory: ${abs}`);
  }
  return canonical;
}

function readRegularFileBoundedNoFollow(
  absPath: string,
  maxFileBytes: number,
): string | undefined {
  let fd: number;
  try {
    fd = openSync(
      absPath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return undefined;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxFileBytes) return undefined;
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(64 * 1024, maxFileBytes + 1);
    const scratch = Buffer.allocUnsafe(chunkSize);
    for (;;) {
      const remaining = maxFileBytes + 1 - total;
      const n = readSync(fd, scratch, 0, Math.min(chunkSize, remaining), null);
      if (n <= 0) break;
      total += n;
      if (total > maxFileBytes) return undefined;
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

function atomicReplaceRegularFileNoFollow(canonicalRoot: string, relPosixPath: string, content: string): void {
  const targetAbs = join(canonicalRoot, ...relPosixPath.split('/'));
  const st = lstatSync(targetAbs);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing to overwrite symlink or non-regular file: ${relPosixPath}`);
  }
  const realTarget = realpathSync(targetAbs);
  if (!isPathInsideRoot(realTarget, canonicalRoot)) {
    throw new Error(`Target file resolves outside wiki root: ${relPosixPath}`);
  }
  const parentAbs = dirname(realTarget);
  const tmpPath = join(parentAbs, `.tmp-forget-${process.pid}-${randomBytes(6).toString('hex')}`);
  const noFollowFlag = constants.O_NOFOLLOW ?? 0;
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
      // ignore cleanup error
    }
    throw err;
  }
  closeSync(fd);

  try {
    const checkSt = lstatSync(targetAbs);
    if (checkSt.isSymbolicLink() || !checkSt.isFile()) {
      throw new Error(`Target changed to symlink before rename: ${relPosixPath}`);
    }
    renameSync(tmpPath, targetAbs);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function collectSafeFormalMarkdownFiles(canonicalRoot: string): Array<{ relPath: string; absPath: string }> {
  const results: Array<{ relPath: string; absPath: string }> = [];
  for (const dirName of Object.values(WIKI_PAGE_DIRS)) {
    const dirAbs = join(canonicalRoot, dirName);
    let dirSt;
    try {
      dirSt = lstatSync(dirAbs);
    } catch {
      continue;
    }
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) continue;

    const visit = (currentDir: string): void => {
      let entries;
      try {
        entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
          compareAscii(a.name, b.name),
        );
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const absPath = join(currentDir, entry.name);
        if (entry.isDirectory()) {
          try {
            if (isPathInsideRoot(realpathSync(absPath), canonicalRoot)) visit(absPath);
          } catch {
            continue;
          }
        } else if (entry.isFile() && entry.name.endsWith('.md')) {
          results.push({ absPath, relPath: toPosix(relative(canonicalRoot, absPath)) });
        }
      }
    };
    visit(dirAbs);
  }
  results.sort((a, b) => compareAscii(a.relPath, b.relPath));
  return results;
}

/**
 * Deterministic read-only structural & anti-parametric hygiene audit for a
 * Compiled Wiki and its optional relational ontology (`ledger/`).
 * Completes Compiled Wiki v2 PR-5 (`botmux wiki audit`).
 */
export function auditCompiledWiki(
  wikiDir: string,
  opts?: {
    maxPageLines?: number;
    staleDays?: number;
    strictPrivacy?: boolean;
    maxFileBytes?: number;
    now?: Date;
  },
): WikiAuditReport {
  const canonicalRoot = resolveSafeWikiRoot(wikiDir);
  const maxPageLines = Math.max(
    20,
    Math.floor(opts?.maxPageLines ?? WIKI_AUDIT_DEFAULT_MAX_PAGE_LINES),
  );
  const staleDays = Math.max(1, Math.floor(opts?.staleDays ?? WIKI_AUDIT_DEFAULT_STALE_DAYS));
  const nowDate = opts?.now instanceof Date && !Number.isNaN(opts.now.getTime()) ? opts.now : new Date();
  const staleCutoffMs = nowDate.getTime() - staleDays * 86_400_000;

  const lint = lintCompiledWiki(canonicalRoot, {
    strictPrivacy: opts?.strictPrivacy,
    maxFileBytes: opts?.maxFileBytes,
    now: nowDate,
  });

  const findings: WikiAuditFinding[] = [];
  for (const err of lint.errors) {
    findings.push({ severity: 'error', code: 'lint_error', target: 'wiki', message: err });
  }
  for (const warn of lint.warnings) {
    findings.push({ severity: 'warn', code: 'lint_warning', target: 'wiki', message: warn });
  }

  let indexBytes = 0;
  try {
    const idxSt = lstatSync(join(canonicalRoot, 'index.md'));
    if (!idxSt.isSymbolicLink() && idxSt.isFile()) {
      indexBytes = idxSt.size;
    }
  } catch {
    indexBytes = 0;
  }

  const indexLineUtilization = Number((lint.stats.indexLines / WIKI_L1_HARD_MAX_LINES).toFixed(3));
  const indexByteUtilization = Number((indexBytes / WIKI_L1_HARD_MAX_BYTES).toFixed(3));
  if (indexLineUtilization >= 0.85) {
    findings.push({
      severity: 'warn',
      code: 'index_budget_pressure',
      target: 'index.md',
      message: `index.md uses ${lint.stats.indexLines}/${WIKI_L1_HARD_MAX_LINES} lines (${Math.round(indexLineUtilization * 100)}%); consider pruning or compressing`,
    });
  }

  const maxFileBytes =
    typeof opts?.maxFileBytes === 'number' && Number.isFinite(opts.maxFileBytes) && opts.maxFileBytes > 0
      ? Math.floor(opts.maxFileBytes)
      : WIKI_ONTOLOGY_DEFAULT_MAX_FILE_BYTES;
  const formalFiles = collectSafeFormalMarkdownFiles(canonicalRoot);
  let bloatedPages = 0;
  let stalePages = 0;
  let unsourcedPages = 0;
  let supersededOrDeprecatedPages = 0;

  for (const file of formalFiles) {
    const raw = readRegularFileBoundedNoFollow(file.absPath, maxFileBytes);
    if (raw === undefined) {
      continue;
    }
    const lineCount = countWikiLines(raw);
    const parsed = parseWikiFrontmatter(raw);
    const fm = parsed.ok ? parsed.data : undefined;
    const status = typeof fm?.status === 'string' ? fm.status : 'active';

    if (status === 'superseded' || status === 'deprecated') {
      supersededOrDeprecatedPages += 1;
      continue;
    }

    if (lineCount > maxPageLines) {
      bloatedPages += 1;
      findings.push({
        severity: 'warn',
        code: 'page_bloat',
        target: file.relPath,
        message: `${file.relPath} has ${lineCount} lines (soft cap ${maxPageLines}); prune narrative prose into concise tables/assertions`,
      });
    }

    if (typeof fm?.updated === 'string') {
      const updatedMs = Date.parse(`${fm.updated.trim()}T00:00:00Z`);
      if (Number.isFinite(updatedMs) && updatedMs < staleCutoffMs) {
        stalePages += 1;
        findings.push({
          severity: 'warn',
          code: 'page_stale',
          target: file.relPath,
          message: `${file.relPath} was last updated on ${fm.updated.trim()} (> ${staleDays} days old); verify whether still current`,
        });
      }
    }

    const hasSources = Array.isArray(fm?.sources) && fm.sources.length > 0;
    if (!hasSources) {
      unsourcedPages += 1;
      findings.push({
        severity: 'info',
        code: 'page_missing_sources',
        target: file.relPath,
        message: `${file.relPath} has no provenance "sources"; add links/IDs to support anti-cocoon trace`,
      });
    }
  }

  // Audit optional relational ontology ledger/
  const formalPageSet = new Set(formalFiles.map((f) => f.relPath));
  const ledger = inspectWikiOntologyLedger(canonicalRoot, {
    formalPageSet,
    maxFileBytes: opts?.maxFileBytes,
  });

  let isolatedEntities = 0;
  let unsourcedEntities = 0;
  if (ledger.present) {
    const degree = new Map<string, number>();
    for (const rel of ledger.relations) {
      degree.set(rel.s, (degree.get(rel.s) ?? 0) + 1);
      degree.set(rel.t, (degree.get(rel.t) ?? 0) + 1);
    }
    for (const entity of ledger.entities) {
      if (entity.status !== 'active') continue;
      if ((degree.get(entity.id) ?? 0) === 0 && ledger.entities.length > 1) {
        isolatedEntities += 1;
        findings.push({
          severity: 'info',
          code: 'ledger_isolated_entity',
          target: entity.id,
          message: `Active entity "${entity.id}" has 0 relations in ledger/; link it or prune if unused`,
        });
      }
      if (entity.sources.length === 0) {
        unsourcedEntities += 1;
        findings.push({
          severity: 'info',
          code: 'ledger_missing_sources',
          target: entity.id,
          message: `Active entity "${entity.id}" has no provenance "sources"`,
        });
      }
    }
  }

  // Deterministic health score (0..100): errors -20 each, warnings -5 each, infos -1 each
  let penalty = 0;
  for (const f of findings) {
    if (f.severity === 'error') penalty += 20;
    else if (f.severity === 'warn') penalty += 5;
    else penalty += 1;
  }
  const healthScore = Math.max(0, 100 - penalty);

  return {
    ok: lint.ok && findings.every((f) => f.severity !== 'error'),
    root: canonicalRoot,
    healthScore,
    lint,
    summary: {
      formalPages: formalFiles.length,
      bloatedPages,
      stalePages,
      unsourcedPages,
      supersededOrDeprecatedPages,
      indexLines: lint.stats.indexLines,
      indexBytes,
      indexLineUtilization,
      indexByteUtilization,
      ledgerPresent: ledger.present,
      ledgerEntities: ledger.entities.length,
      ledgerRelations: ledger.relations.length,
      isolatedEntities,
      unsourcedEntities,
    },
    findings,
  };
}

/**
 * Deterministic physical forget (`atomicForget`) with structured `WikiTombstoneReceipt`:
 * removes an entity from `ledger/` entity files, purges all incident relations
 * (0 dangling foreign keys), clears `superseded_by` references pointing to the
 * forgotten entity, removes matching pending `inbox/*.md` notes, optionally deletes
 * its linked formal `.md` page (`deleteLinkedPage: true`), rebuilds `index.md` to
 * preserve Gate 2 bijection, and verifies post-state with `lintCompiledWiki`.
 */
export function atomicForgetWikiEntity(
  wikiDir: string,
  targetId: string,
  opts: {
    reason: string;
    dryRun?: boolean;
    deleteLinkedPage?: boolean;
    maxFileBytes?: number;
    now?: Date;
  },
): WikiTombstoneReceipt {
  const canonicalRoot = resolveSafeWikiRoot(wikiDir);
  const cleanedId = sanitizeWikiSingleLine(targetId);
  if (!ENTITY_ID_RE.test(cleanedId)) {
    throw new Error(`Invalid entity id "${targetId}": expected "<type>:<slug>"`);
  }
  const reason = sanitizeWikiSingleLine(opts.reason);
  if (!reason) {
    throw new Error('atomicForget requires a non-empty single-line reason');
  }

  const dryRun = opts.dryRun === true;
  const maxFileBytes = opts.maxFileBytes ?? WIKI_ONTOLOGY_DEFAULT_MAX_FILE_BYTES;
  const forgottenAt = (opts.now ?? new Date()).toISOString();

  const inspected = inspectWikiOntologyLedger(canonicalRoot, { maxFileBytes });
  const purgedStores = new Set<WikiForgetPurgedStore>();
  let removedEntities = 0;
  let removedRelations = 0;
  let clearedSupersededByRefs = 0;
  let linkedPageRel: string | undefined;

  const targetEntity = inspected.entities.find((e) => e.id === cleanedId);
  if (targetEntity) {
    linkedPageRel = targetEntity.page;
  }

  // 1. Scan & rewrite entity YAML files atomically
  if (inspected.present && inspected.schema) {
    for (const filename of inspected.schema.entityFiles) {
      const relPath = `ledger/${filename}`;
      const absPath = join(canonicalRoot, 'ledger', filename);
      let rawText: string | undefined;
      try {
        const st = lstatSync(absPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new Error(`Refusing to modify symlink or non-regular file: ${relPath}`);
        }
        rawText = readRegularFileBoundedNoFollow(absPath, maxFileBytes);
        if (rawText === undefined) {
          throw new Error(`Unable to read bounded regular file: ${relPath}`);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
        throw err;
      }

      let parsed: Record<string, unknown> | undefined;
      try {
        parsed = parseYaml(rawText, { uniqueKeys: true, maxAliasCount: 32 }) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entities)) continue;

      let fileChanged = false;
      const keptEntities: unknown[] = [];
      for (const item of parsed.entities) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const rec = item as Record<string, unknown>;
          if (typeof rec.id === 'string' && rec.id.trim() === cleanedId) {
            removedEntities += 1;
            fileChanged = true;
            continue;
          }
          if (typeof rec.superseded_by === 'string' && rec.superseded_by.trim() === cleanedId) {
            const copy = { ...rec };
            delete copy.superseded_by;
            copy.status = 'deprecated';
            keptEntities.push(copy);
            clearedSupersededByRefs += 1;
            fileChanged = true;
            continue;
          }
        }
        keptEntities.push(item);
      }

      if (fileChanged) {
        purgedStores.add('ledger_entities');
        if (!dryRun) {
          const nextDoc = { ...parsed, entities: keptEntities };
          atomicReplaceRegularFileNoFollow(canonicalRoot, relPath, stringifyYaml(nextDoc));
        }
      }
    }

    // 2. Scan & rewrite relation YAML files atomically (0 dangling foreign keys)
    for (const filename of inspected.schema.relationFiles) {
      const relPath = `ledger/${filename}`;
      const absPath = join(canonicalRoot, 'ledger', filename);
      let rawText: string | undefined;
      try {
        const st = lstatSync(absPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new Error(`Refusing to modify symlink or non-regular file: ${relPath}`);
        }
        rawText = readRegularFileBoundedNoFollow(absPath, maxFileBytes);
        if (rawText === undefined) {
          throw new Error(`Unable to read bounded regular file: ${relPath}`);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
        throw err;
      }

      let parsed: Record<string, unknown> | undefined;
      try {
        parsed = parseYaml(rawText, { uniqueKeys: true, maxAliasCount: 32 }) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.relations)) continue;

      let fileChanged = false;
      const keptRelations: unknown[] = [];
      for (const item of parsed.relations) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const rec = item as Record<string, unknown>;
          const s = typeof rec.s === 'string' ? rec.s.trim() : '';
          const t = typeof rec.t === 'string' ? rec.t.trim() : '';
          if (s === cleanedId || t === cleanedId) {
            removedRelations += 1;
            fileChanged = true;
            continue;
          }
        }
        keptRelations.push(item);
      }

      if (fileChanged) {
        purgedStores.add('ledger_relations');
        if (!dryRun) {
          const nextDoc = { ...parsed, relations: keptRelations };
          atomicReplaceRegularFileNoFollow(canonicalRoot, relPath, stringifyYaml(nextDoc));
        }
      }
    }
  }

  // 3. Purge pending inbox/*.md notes whose frontmatter `entity` equals targetId
  const removedInboxFiles: string[] = [];
  const inboxAbs = join(canonicalRoot, 'inbox');
  try {
    const inboxSt = lstatSync(inboxAbs);
    if (!inboxSt.isSymbolicLink() && inboxSt.isDirectory()) {
      for (const entry of readdirSync(inboxAbs, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name))) {
        if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith('.md')) continue;
        if (entry.name.toLowerCase() === 'readme.md') continue;
        const absFile = join(inboxAbs, entry.name);
        const relFile = `inbox/${entry.name}`;
        const content = readRegularFileBoundedNoFollow(absFile, maxFileBytes);
        if (content === undefined) {
          continue;
        }
        const fm = parseWikiFrontmatter(content);
        const noteEntity = fm.ok && typeof fm.data?.entity === 'string' ? fm.data.entity.trim() : '';
        if (noteEntity === cleanedId) {
          removedInboxFiles.push(relFile);
          purgedStores.add('inbox_notes');
          if (!dryRun) {
            unlinkSync(absFile);
          }
        }
      }
    }
  } catch {
    // inbox missing is fine
  }

  // 4. Optional formal page deletion when explicitly authorized (`deleteLinkedPage: true`)
  // Only delete when no other remaining ledger entity still references the same formal page.
  let removedPage: string | undefined;
  const pageSharedByOtherEntity =
    linkedPageRel !== undefined &&
    inspected.entities.some((e) => e.id !== cleanedId && e.page === linkedPageRel);
  if (opts.deleteLinkedPage === true && linkedPageRel && !pageSharedByOtherEntity) {
    const topDir = linkedPageRel.split('/')[0] ?? '';
    if (Object.hasOwn(WIKI_DIR_TO_PAGE_TYPE, topDir)) {
      const pageAbs = join(canonicalRoot, ...linkedPageRel.split('/'));
      try {
        const pageSt = lstatSync(pageAbs);
        if (!pageSt.isSymbolicLink() && pageSt.isFile() && isPathInsideRoot(realpathSync(pageAbs), canonicalRoot)) {
          removedPage = linkedPageRel;
          purgedStores.add('formal_page');
          if (!dryRun) {
            unlinkSync(pageAbs);
          }
        }
      } catch {
        // page already absent
      }
    }
  }

  // 5. Rebuild index.md if linked page was removed or if index.md references targetId
  let rebuiltIndex = false;
  let indexMentionsTarget = false;
  try {
    const idxAbs = join(canonicalRoot, 'index.md');
    const idxContent = readRegularFileBoundedNoFollow(idxAbs, maxFileBytes);
    if (idxContent !== undefined) {
      indexMentionsTarget = idxContent.includes(cleanedId) || (removedPage !== undefined && idxContent.includes(removedPage));
    }
  } catch {
    indexMentionsTarget = false;
  }

  const found =
    removedEntities > 0 ||
    removedRelations > 0 ||
    removedInboxFiles.length > 0 ||
    removedPage !== undefined;

  if (found && (removedPage !== undefined || indexMentionsTarget)) {
    purgedStores.add('l1_index');
    if (!dryRun) {
      const rebuilt = buildWikiL1IndexMarkdown(canonicalRoot, { write: true, maxFileBytes });
      rebuiltIndex = rebuilt.written;
    }
  }

  // 6. Append non-sensitive tombstone audit line to log.md if present
  if (found && !dryRun) {
    const logAbs = join(canonicalRoot, 'log.md');
    try {
      const logSt = lstatSync(logAbs);
      if (!logSt.isSymbolicLink() && logSt.isFile() && isPathInsideRoot(realpathSync(logAbs), canonicalRoot)) {
        const existingLog = readRegularFileBoundedNoFollow(logAbs, maxFileBytes);
        if (existingLog !== undefined) {
          const datePart = forgottenAt.slice(0, 10);
          const entryLine = `- [${datePart}] forget | ${cleanedId} (entities=${removedEntities}, relations=${removedRelations}, inbox=${removedInboxFiles.length}, reason=${reason})\n`;
          const nextLog = existingLog.endsWith('\n') ? `${existingLog}${entryLine}` : `${existingLog}\n${entryLine}`;
          atomicReplaceRegularFileNoFollow(canonicalRoot, 'log.md', nextLog);
        }
      }
    } catch {
      // log.md is optional
    }
  }

  const postLint = lintCompiledWiki(canonicalRoot, { maxFileBytes });

  return {
    targetId: cleanedId,
    root: canonicalRoot,
    forgottenAt,
    reason,
    dryRun,
    found,
    purgedStores: [...purgedStores].sort(compareAscii) as WikiForgetPurgedStore[],
    removedEntities,
    removedRelations,
    clearedSupersededByRefs,
    removedInboxFiles,
    ...(removedPage ? { removedPage } : {}),
    rebuiltIndex,
    lintOk: postLint.ok,
    lintErrors: postLint.errors,
  };
}
