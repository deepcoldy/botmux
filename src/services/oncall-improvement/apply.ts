import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { ALL_CLI_IDS, createCliAdapterSync } from '../../adapters/cli/registry.js';
import type { CliId } from '../../adapters/cli/types.js';
import { invalidateTeamRoleCache, readTeamRoleStrict, teamRolePaths, withTeamRoleLock, type RoleInjectMode } from '../../core/role-resolver.js';
import { encodeTeamRoleMode } from '../../core/role-inject-mode.js';
import { readSkillFrontmatter, skillFrontmatterHeader } from '../../core/skills/frontmatter.js';
import { renderWikiInboxNote, validateCompiledWikiHostRoot, writeWikiInboxNote } from '../../core/wiki/index.js';
import { canonicalWikiRealpath, sameCanonicalWikiPath } from '../../core/wiki/store.js';
import { atomicWriteFileAtSync, atomicWriteFileSync } from '../../utils/atomic-write.js';
import { FileLockTimeoutError, withFileLockSync } from '../../utils/file-lock.js';
import { planSkillPublication, versionSkill, type SkillPublication, type SkillRegistry } from './skill-source.js';
import {
  sha256,
  wikiNoteFactDigest,
  type AppliedWikiInboxNote,
  type FileSnapshot,
  type ImprovementProposal,
  type ImprovementStore,
  type ImprovementWikiNote,
  type SkippedDuplicateWikiInboxNote,
  type WikiInboxApplyResult,
} from './store.js';

export interface ImprovementSkillCandidate {
  name: string;
  path: string;
  scope?: 'project' | 'user';
  sourceLabel?: string;
}

export interface ImprovementSkillCandidateOptions {
  cliId?: CliId;
  includeUserSkills?: boolean;
  /** Trace snapshots record oversized entries without making them editable. */
  includeOversizedEntrypoints?: boolean;
  /** Revalidate saved selections across later CLI changes; not needed for the current-CLI picker. */
  includeAllCliSkills?: boolean;
}

export interface ImprovementTarget {
  id: string;
  content: string;
  kind: 'role' | 'skill';
  path?: string;
  mode?: RoleInjectMode;
  sha256?: string;
}

type FileValue = NonNullable<FileSnapshot['before']>;
const maximumFileBytes = 64 * 1024;

function assertSkillPath(path: string): void {
  if (!isAbsolute(path) || normalize(path) !== path || basename(path) !== 'SKILL.md'
    || path.split(sep).includes('.git') || realpathSync(path) !== path
    || !lstatSync(path).isFile() || lstatSync(path).nlink !== 1) throw new Error('invalid_skill_path');
}

function expandHomePath(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  return path;
}

function compactHomeLabel(path: string): string {
  const home = homedir();
  if (path === home) return '~';
  if (path.startsWith(`${home}${sep}`)) return `~/${path.slice(home.length + 1)}`;
  return path;
}

function scanCanonicalSkillRoot(
  rootPath: string,
  scope: 'project' | 'user',
  sourceLabel: string,
  seenRoots: Set<string>,
  seenPaths: Set<string>,
  includeOversizedEntrypoints = false,
): ImprovementSkillCandidate[] {
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(rootPath);
  } catch {
    return [];
  }
  // Project roots were historically required to be real directories beneath the
  // canonical workspace; do not let a linked root re-label outside files as project skills.
  if (scope === 'project' && canonicalRoot !== rootPath) return [];
  if (seenRoots.has(canonicalRoot)) return [];
  seenRoots.add(canonicalRoot);
  let entries;
  try {
    entries = readdirSync(canonicalRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: ImprovementSkillCandidate[] = [];
  for (const entry of entries) {
    // Reject symlinks inside a skill root to preserve the no-symlink TOCTOU boundary.
    if (!entry.isDirectory()) continue;
    const path = join(canonicalRoot, entry.name, 'SKILL.md');
    if (seenPaths.has(path)) continue;
    try {
      if (dirname(dirname(path)) !== canonicalRoot) continue;
      assertSkillPath(path);
      const oversized = lstatSync(path).size > maximumFileBytes;
      if (oversized && !includeOversizedEntrypoints) continue;
      let name = entry.name;
      try {
        const parsed = oversized ? undefined : readSkillFrontmatter(readFileSync(path, 'utf8')).name?.trim();
        if (parsed) name = parsed;
      } catch { /* Fall back to directory name. */ }
      seenPaths.add(path);
      out.push({ name, path, scope, sourceLabel });
    } catch { /* Skip invalid, symlinked, hardlinked, or oversized entries. */ }
  }
  return out;
}

export function improvementSkillCandidates(
  workingDir?: string,
  options?: ImprovementSkillCandidateOptions,
): ImprovementSkillCandidate[] {
  const seenRoots = new Set<string>();
  const seenPaths = new Set<string>();
  const projectCandidates: ImprovementSkillCandidate[] = [];
  if (workingDir) {
    const selected = expandHomePath(workingDir);
    if (isAbsolute(selected)) {
      let canonical: string | undefined;
      try { canonical = realpathSync(selected); } catch { canonical = undefined; }
      if (canonical) {
        const projectRoots: Array<{ dir: string; label: string }> = [
          { dir: join(canonical, '.agents', 'skills'), label: '.agents/skills' },
          { dir: join(canonical, '.botmux', 'skills'), label: '.botmux/skills' },
          { dir: join(canonical, '.claude', 'skills'), label: '.claude/skills' },
          { dir: join(canonical, '.codex', 'skills'), label: '.codex/skills' },
        ];
        for (const root of projectRoots) {
          projectCandidates.push(...scanCanonicalSkillRoot(root.dir, 'project', root.label, seenRoots, seenPaths, options?.includeOversizedEntrypoints));
        }
      }
    }
  }
  const userCandidates: ImprovementSkillCandidate[] = [];
  if (options?.includeUserSkills) {
    const home = homedir();
    const userRootPaths: string[] = [
      join(home, '.botmux', 'skills'),
      join(home, '.agents', 'skills'),
    ];
    const cliIds = options.includeAllCliSkills ? ALL_CLI_IDS : options.cliId ? [options.cliId] : [];
    for (const cliId of cliIds) {
      try {
        const adapter = createCliAdapterSync(cliId);
        if (adapter.claudeDataDir) userRootPaths.push(join(expandHomePath(adapter.claudeDataDir), 'skills'));
        if (adapter.skillsDir) userRootPaths.push(expandHomePath(adapter.skillsDir));
      } catch { /* Unknown or unavailable CLI adapter should not block other skill roots. */ }
    }
    userRootPaths.push(join(home, '.codex', 'skills'), join(home, '.claude', 'skills'));
    for (const rootPath of userRootPaths) {
      userCandidates.push(...scanCanonicalSkillRoot(rootPath, 'user', compactHomeLabel(rootPath), seenRoots, seenPaths, options.includeOversizedEntrypoints));
    }
  }
  const byName = (a: ImprovementSkillCandidate, b: ImprovementSkillCandidate) =>
    a.name.localeCompare(b.name) || a.path.localeCompare(b.path);
  return [...projectCandidates.sort(byName), ...userCandidates.sort(byName)];
}

function readFileValue(path: string): FileValue | null {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1 || st.size > maximumFileBytes) throw new Error('invalid_target_file');
      const bytes = readFileSync(fd);
      if (bytes.length > maximumFileBytes) throw new Error('invalid_target_file');
      return { bytes: bytes.toString('base64'), mode: st.mode & 0o777 };
    } finally { closeSync(fd); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function hash(file: FileValue | null): string | null {
  return file ? sha256(Buffer.from(file.bytes, 'base64')) : null;
}

function text(file: FileValue | null): string {
  return file ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.from(file.bytes, 'base64')) : '';
}

function same(a: FileValue | null, b: FileValue | null): boolean {
  return a?.bytes === b?.bytes && a?.mode === b?.mode;
}

function encoded(content: string, mode: number): FileValue {
  return { bytes: Buffer.from(content).toString('base64'), mode };
}

function writeFileValue(path: string, data: FileValue | null, directory?: number): void {
  if (data) {
    const bytes = Buffer.from(data.bytes, 'base64');
    const opts = { mode: data.mode, durable: true, followTargetSymlink: false };
    if (directory !== undefined) atomicWriteFileAtSync(directory, basename(path), bytes, opts);
    else atomicWriteFileSync(path, bytes, opts);
    return;
  }
  try { unlinkSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const fd = directory ?? openSync(dirname(path), constants.O_RDONLY);
  try { fsyncSync(fd); } finally { if (directory === undefined) closeSync(fd); }
}

function withSkillFile<T>(path: string, operation: (anchored: string, directory?: number) => T): T {
  assertSkillPath(path);
  if (process.platform !== 'linux') return operation(path);
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  let fd = openSync(sep, flags);
  try {
    for (const part of dirname(path).split(sep).filter(Boolean)) {
      const next = openSync(join('/proc/self/fd', String(fd), part), flags);
      closeSync(fd);
      fd = next;
    }
    const leaf = join('/proc/self/fd', String(fd), basename(path));
    const stat = lstatSync(leaf);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('invalid_skill_path');
    return operation(leaf, fd);
  } finally { closeSync(fd); }
}

export function readImprovementTargets(appId: string, dataDir: string, teamRole: boolean, skillPaths: string[]): ImprovementTarget[] {
  const targets: ImprovementTarget[] = [];
  if (teamRole) {
    const value = withTeamRoleLock(appId, () => {
      const paths = teamRolePaths(appId, dataDir);
      readFileValue(paths.role);
      readFileValue(paths.meta);
      return readTeamRoleStrict(appId, dataDir);
    }, dataDir);
    targets.push({ id: 'team-role', kind: 'role', content: value.role, mode: value.injectMode });
  }
  for (const path of skillPaths) {
    assertSkillPath(path);
    const file = withSkillFile(path, leaf => readFileValue(leaf));
    if (!file) throw new Error('skill_missing');
    targets.push({ id: `skill-${sha256(path).slice(0, 20)}`, kind: 'skill', content: text(file), path, sha256: hash(file)! });
  }
  return targets;
}

function targetPath(file: FileSnapshot['file'], appId: string, dataDir: string): string {
  if (file.kind === 'skill') return file.path;
  return teamRolePaths(appId, dataDir)[file.kind === 'role' ? 'role' : 'meta'];
}

function snapshot(file: FileSnapshot['file'], before: FileSnapshot['before'], after: FileSnapshot['after']): FileSnapshot {
  return { file, before, after, expectedNewSha256: hash(after) };
}

export interface WikiInboxApplyInput {
  root: string | undefined;
  homeDir?: string;
  extraDenyRoots?: readonly string[];
  /** Fail closed when host deny roots cannot be resolved conclusively. */
  denyRootsUnavailable?: boolean;
}

export interface WikiInboxNotePreview {
  markdown: string;
  lineCount: number;
  maxLines: number;
  truncated: boolean;
  sha256: string;
  factDigest: string;
}

export type WikiInboxValidationResult =
  | { ok: true; canonicalRoot: string; dev: number; ino: number }
  | { ok: false; error: 'wiki_root_not_configured' | 'wiki_root_missing' | 'wiki_root_invalid' | 'wiki_root_denied' };

function normalizeDenyRootsForHost(extraDenyRoots: readonly string[] | undefined): string[] | undefined {
  if (!extraDenyRoots?.length) return undefined;
  const out = new Set<string>();
  for (const raw of extraDenyRoots) {
    out.add(raw);
    try { out.add(canonicalWikiRealpath(raw)); } catch { /* may not exist yet */ }
  }
  return [...out];
}

/**
 * Validate a bot's Compiled Wiki root before writing staging inbox notes:
 * checks syntax and daemon-side deny boundaries via `validateCompiledWikiHostRoot`,
 * then pins the existing root with `O_NOFOLLOW | O_DIRECTORY` + `fstatSync` and
 * re-validates `realpathSync.native` (so macOS case-insensitive aliases resolve
 * to true on-disk casing).
 *
 * Note on deny-root parity: `runtime.ts` passes daemon-side deny roots from
 * `resolveDashboardCompiledWikiHostDenyRoots` plus bot CLI credential roots and
 * plugin paths. A live worker's effective sandbox snapshot can also incorporate
 * session-level overrides and runtime credential sources, so the two sets are
 * aligned on baseline host denies rather than guaranteed strictly identical.
 */
export function validateWikiInboxTarget(target: WikiInboxApplyInput | undefined): WikiInboxValidationResult {
  if (!target || typeof target.root !== 'string' || !target.root.trim()) {
    return { ok: false, error: 'wiki_root_not_configured' };
  }
  if (target.denyRootsUnavailable) {
    return { ok: false, error: 'wiki_root_denied' };
  }
  const extraDenyRoots = normalizeDenyRootsForHost(target.extraDenyRoots);
  const hostCheck = validateCompiledWikiHostRoot(target.root, {
    homeDir: target.homeDir,
    extraDenyRoots,
  });
  if (!hostCheck.ok) {
    return { ok: false, error: hostCheck.reason };
  }
  // Strip trailing slashes before lstatSync/openSync because POSIX lstat follows
  // a symlink when given a trailing slash.
  const normalizedExpanded = resolve(hostCheck.expandedRoot);
  const noFollow = constants.O_NOFOLLOW ?? 0;
  const dirFlag = constants.O_DIRECTORY ?? 0;
  let expandedStat;
  try {
    expandedStat = lstatSync(normalizedExpanded);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return { ok: false, error: code === 'ENOENT' ? 'wiki_root_missing' : 'wiki_root_invalid' };
  }
  if (expandedStat.isSymbolicLink()) return { ok: false, error: 'wiki_root_denied' };
  if (!expandedStat.isDirectory()) return { ok: false, error: 'wiki_root_invalid' };

  let fd: number;
  try {
    fd = openSync(normalizedExpanded, constants.O_RDONLY | dirFlag | noFollow);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { ok: false, error: 'wiki_root_missing' };
    if (code === 'ELOOP') return { ok: false, error: 'wiki_root_denied' };
    return { ok: false, error: 'wiki_root_invalid' };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isDirectory()) return { ok: false, error: 'wiki_root_invalid' };
    if (st.dev !== expandedStat.dev || st.ino !== expandedStat.ino) {
      return { ok: false, error: 'wiki_root_denied' };
    }
    let canonicalRoot: string;
    try {
      canonicalRoot = canonicalWikiRealpath(normalizedExpanded);
    } catch {
      return { ok: false, error: 'wiki_root_invalid' };
    }
    if (!sameCanonicalWikiPath(canonicalRoot, hostCheck.canonicalRoot)) {
      return { ok: false, error: 'wiki_root_denied' };
    }
    // Re-check against the native canonical path (closes Darwin case-alias gaps).
    const nativeCheck = validateCompiledWikiHostRoot(canonicalRoot, {
      homeDir: target.homeDir,
      extraDenyRoots,
    });
    if (!nativeCheck.ok) {
      return { ok: false, error: nativeCheck.reason };
    }
    return { ok: true, canonicalRoot, dev: st.dev, ino: st.ino };
  } finally {
    closeSync(fd);
  }
}

type ApplyOptions = {
  store: ImprovementStore; appId: string; dataDir: string;
  current: (proposal: Pick<ImprovementProposal, 'epoch' | 'owner'>) => boolean;
  allowedSkills: () => Set<string>;
  publishing?: () => { registries: Record<string, SkillRegistry>; paths: Set<string> } | undefined;
  wikiInbox?: () => WikiInboxApplyInput | undefined;
  afterWrite?: (index: number) => void;
  afterWikiNoteWrite?: (index: number, filename: string) => void;
  beforeWikiNotePublish?: (ctx: { inboxDir: string; tmpPath: string }) => void;
};

function withTargets<T>(options: ApplyOptions, role: boolean, skillPaths: string[], operation: () => T): T {
  const paths = [...new Set(skillPaths)].sort();
  const lockAt = (index: number): T => {
    const path = paths[index];
    if (!path) return operation();
    assertSkillPath(path);
    return withFileLockSync(path, () => lockAt(index + 1));
  };
  return role ? withTeamRoleLock(options.appId, () => lockAt(0), options.dataDir) : lockAt(0);
}

// A crashed application is compensated. A crashed rollback resumes in the
// same direction. Every write is safe to retry if its result was already durable.
function restore(options: ApplyOptions, snapshots: FileSnapshot[], proposal: ImprovementProposal): boolean {
  let conflict = false;
  for (const item of snapshots) {
    try {
      const path = targetPath(item.file, options.appId, options.dataDir);
      const restoreFile = (leaf: string, fd?: number) => {
        const actual = readFileValue(leaf);
        if (same(actual, item.before)) return;
        if (!same(actual, item.after)) {
          const edit = item.file.kind === 'skill' && proposal.edits.find(e => e.target.kind === 'skill' && e.target.path === path);
          const published = edit && proposal.publications?.find(p => p.targetId === edit.targetId && ['published', 'local_changed'].includes(p.status));
          if (!published || !item.after || !same(actual, versioned(item.after, published))) {
            conflict = true;
            return;
          }
        }
        writeFileValue(leaf, item.before, fd);
      };
      if (item.file.kind === 'skill') withSkillFile(path, restoreFile);
      else restoreFile(path);
    } catch (error) {
      if (!isChangedTarget(error)) throw error;
      conflict = true;
    }
  }
  return !conflict;
}

function isChangedTarget(error: unknown): boolean {
  const failure = error as NodeJS.ErrnoException | undefined;
  return ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(failure?.code ?? '')
    || ['invalid_skill_path', 'invalid_target_file'].includes(failure?.message ?? '');
}

function finish(options: ApplyOptions, id: string, from: ImprovementProposal['state'], to: ImprovementProposal['state'], error?: string): void {
  options.store.transaction(state => {
    const proposal = state.proposals.find(p => p.id === id);
    if (!proposal || proposal.state !== from) return { value: undefined, changed: false };
    proposal.state = to;
    if (error) proposal.error = error;
    return { value: undefined };
  });
}

export const WIKI_INBOX_SOURCE = 'oncall-improvement';
const WIKI_INBOX_MAX_READ_BYTES = 256 * 1024;
// Case-insensitive so an out-of-band rename / cloud-sync / macOS case-insensitive
// volume cannot hide an otherwise-identical note from proposal/fact deduplication.
const WIKI_INBOX_SOURCE_FILENAME_RE = new RegExp(`^\\d{4}-\\d{2}-\\d{2}-${WIKI_INBOX_SOURCE}-.+\\.md$`, 'i');
function hasSameSourceDatePrefix(filename: string, proposalDatePrefix: string): boolean {
  return filename.toLowerCase().startsWith(proposalDatePrefix.toLowerCase());
}

export function wikiNoteDigest(proposalId: string, note: ImprovementWikiNote): string {
  return sha256(JSON.stringify([proposalId, note.kind, note.entity, note.title, note.body]));
}

export function buildWikiInboxNoteInput(proposalId: string, createdAtIso: string, note: ImprovementWikiNote) {
  const digest = wikiNoteDigest(proposalId, note);
  const factDigest = wikiNoteFactDigest(note);
  return {
    digest,
    factDigest,
    input: {
      source: WIKI_INBOX_SOURCE,
      entity: note.entity,
      kind: note.kind,
      title: note.title,
      body: note.body,
      confidence: note.confidence,
      refs: [
        `proposal:${proposalId}`,
        `note:${digest.slice(0, 16)}`,
        `fact:${factDigest.slice(0, 16)}`,
        ...note.evidenceIds,
      ],
      createdAt: createdAtIso,
    },
  };
}

/**
 * Pre-render the exact final on-disk Markdown (including frontmatter, heading,
 * and 50-line budget truncation) for proposal review previews and recovery checks.
 */
export function formatWikiInboxNotePreview(
  proposalId: string,
  createdAt: number | string,
  note: ImprovementWikiNote,
): WikiInboxNotePreview {
  const date = typeof createdAt === 'string' ? new Date(createdAt) : new Date(createdAt);
  const createdAtIso = Number.isNaN(date.getTime()) ? '1970-01-01T00:00:00.000Z' : date.toISOString();
  const { factDigest, input } = buildWikiInboxNoteInput(proposalId, createdAtIso, note);
  const rendered = renderWikiInboxNote(input);
  return {
    markdown: rendered.markdown,
    lineCount: rendered.lineCount,
    maxLines: rendered.maxLines,
    truncated: rendered.truncated,
    sha256: rendered.sha256,
    factDigest,
  };
}

function readAllBounded(fd: number, maxBytes: number): { bytes: Buffer; tooLarge: boolean } {
  const chunks: Buffer[] = [];
  let total = 0;
  const buf = Buffer.allocUnsafe(8192);
  while (true) {
    const n = readSync(fd, buf, 0, buf.length, total);
    if (n <= 0) break;
    const remaining = maxBytes + 1 - total;
    const slice = n > remaining ? buf.subarray(0, remaining) : buf.subarray(0, n);
    chunks.push(Buffer.from(slice));
    total += slice.length;
    if (total > maxBytes) {
      return { bytes: Buffer.concat(chunks, total), tooLarge: true };
    }
  }
  return { bytes: Buffer.concat(chunks, total), tooLarge: false };
}

interface ParsedInboxNote {
  entity?: string;
  kind?: string;
  title?: string;
  truncated: boolean;
  refs?: unknown[];
  body: string;
}

function parseInboxNoteMarkdown(text: string): ParsedInboxNote | undefined {
  if (!text.startsWith('---\n')) return undefined;
  const endFm = text.indexOf('\n---\n', 4);
  if (endFm < 0) return undefined;
  let entity: string | undefined;
  let kind: string | undefined;
  let title: string | undefined;
  let truncated = false;
  let refs: unknown[] | undefined;
  for (const line of text.slice(4, endFm).split('\n')) {
    try {
      if (line.startsWith('entity: ')) {
        const parsed = JSON.parse(line.slice('entity: '.length));
        if (typeof parsed === 'string') entity = parsed;
      } else if (line.startsWith('title: ')) {
        const parsed = JSON.parse(line.slice('title: '.length));
        if (typeof parsed === 'string') title = parsed;
      } else if (line.startsWith('kind: ')) {
        kind = line.slice('kind: '.length).trim();
      } else if (line === 'truncated: true') {
        truncated = true;
      } else if (line.startsWith('refs: ')) {
        const parsed = JSON.parse(line.slice('refs: '.length));
        if (Array.isArray(parsed)) refs = parsed;
      }
    } catch {
      return undefined;
    }
  }
  const afterFm = text.slice(endFm + '\n---\n'.length);
  const headingMarker = title !== undefined ? `\n# ${title}\n\n` : undefined;
  let body = '';
  if (headingMarker && afterFm.startsWith(headingMarker)) {
    body = afterFm.slice(headingMarker.length);
  } else {
    const sepIdx = afterFm.indexOf('\n\n');
    body = sepIdx >= 0 ? afterFm.slice(sepIdx + 2) : '';
  }
  if (body.endsWith('\n')) body = body.slice(0, -1);
  return { entity, kind, title, truncated, refs, body };
}

const FRONTMATTER_MARKER_SCAN_LIMIT = 8192;

function extractFrontmatterHeader(text: string): string | undefined {
  let start: number;
  if (text.startsWith('---\n')) {
    start = 4;
  } else if (text.startsWith('---\r\n')) {
    start = 5;
  } else {
    return undefined;
  }
  const normalized = text.slice(start, start + FRONTMATTER_MARKER_SCAN_LIMIT).replace(/\r\n/g, '\n');
  const endIdx = normalized.indexOf('\n---\n');
  if (endIdx >= 0) return normalized.slice(0, endIdx);
  if (normalized.endsWith('\n---')) return normalized.slice(0, -4);
  return normalized;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasExactRefTokenInBlock(block: string, ref: string): boolean {
  const escapedJson = escapeRegExp(JSON.stringify(ref));
  const jsonRe = new RegExp(`(?:^|[\\s\\[,:])${escapedJson}(?=$|[\\s\\],])`, 'm');
  if (jsonRe.test(block)) return true;

  const escapedSingle = escapeRegExp(`'${ref.replace(/'/g, "''")}'`);
  const singleRe = new RegExp(`(?:^|[\\s\\[,:])${escapedSingle}(?=$|[\\s\\],])`, 'm');
  if (singleRe.test(block)) return true;

  const escapedBare = escapeRegExp(ref);
  const bareRe = new RegExp(`(?:^|[\\s\\[,:])${escapedBare}(?=$|[\\s\\],#])`, 'm');
  return bareRe.test(block);
}

function frontmatterHasProposalMarkers(text: string, proposalRef: string, noteRef: string): boolean {
  const fm = extractFrontmatterHeader(text);
  if (!fm) return false;
  let inRefs = false;
  const refLines: string[] = [];
  for (const line of fm.split('\n')) {
    if (/^refs\s*:/.test(line)) {
      const rest = line.slice(line.indexOf(':') + 1).trim();
      if (rest.length > 0) {
        try {
          const parsed = JSON.parse(rest);
          if (Array.isArray(parsed)) {
            return parsed.includes(proposalRef) && parsed.includes(noteRef);
          }
        } catch {
          // Fall through to exact token inspection on malformed refs line.
        }
        refLines.push(rest);
      }
      inRefs = true;
      continue;
    }
    if (inRefs) {
      if (/^\S/.test(line) && !/^-(?:\s|$)/.test(line)) {
        inRefs = false;
      } else {
        refLines.push(line);
      }
    }
  }
  if (refLines.length === 0) return false;
  const refsBlock = refLines.join('\n');
  return hasExactRefTokenInBlock(refsBlock, proposalRef) && hasExactRefTokenInBlock(refsBlock, noteRef);
}

type InboxScanResult =
  | { kind: 'not_found' }
  | { kind: 'matched'; filename: string; contentSha256: string }
  | { kind: 'duplicate_fact'; filename: string }
  | { kind: 'conflict'; filename: string }
  | { kind: 'read_error'; error: 'wiki_inbox_read_failed' | 'wiki_root_changed' | 'wiki_inbox_write_failed'; filename?: string };

export interface PinnedInboxScanFs {
  openSync: typeof openSync;
  fstatSync: typeof fstatSync;
  lstatSync: typeof lstatSync;
  closeSync: typeof closeSync;
  canonicalWikiRealpath: typeof canonicalWikiRealpath;
}

const DEFAULT_PINNED_INBOX_SCAN_FS: PinnedInboxScanFs = {
  openSync,
  fstatSync,
  lstatSync,
  closeSync,
  canonicalWikiRealpath,
};

export function openPinnedInboxForScan(
  canonicalRoot: string,
  expectedRoot: { dev: number; ino: number },
  fsOps: PinnedInboxScanFs = DEFAULT_PINNED_INBOX_SCAN_FS,
):
  | { ok: true; rootFd: number; inboxFd: number; inboxAnchor: string; inboxPath: string }
  | { ok: false; missing: boolean; error: 'wiki_inbox_read_failed' | 'wiki_root_changed' | 'wiki_inbox_write_failed' } {
  const dirFlags = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0);
  let rootFd: number | undefined;
  let inboxFd: number | undefined;
  let transferred = false;
  try {
    try {
      rootFd = fsOps.openSync(canonicalRoot, dirFlags);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      return { ok: false, missing: false, error: code === 'ENOENT' || code === 'ELOOP' ? 'wiki_root_changed' : 'wiki_inbox_read_failed' };
    }
    const rootStat = fsOps.fstatSync(rootFd);
    if (!rootStat.isDirectory() || rootStat.dev !== expectedRoot.dev || rootStat.ino !== expectedRoot.ino) {
      return { ok: false, missing: false, error: 'wiki_root_changed' };
    }
    const rootAnchor = process.platform === 'linux' ? `/proc/self/fd/${rootFd}` : canonicalRoot;
    const inboxPath = join(canonicalRoot, 'inbox');
    const inboxInput = join(rootAnchor, 'inbox');
    try {
      inboxFd = fsOps.openSync(inboxInput, dirFlags);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') return { ok: false, missing: true, error: 'wiki_inbox_read_failed' };
      if (code === 'ELOOP' || code === 'ENOTDIR') return { ok: false, missing: false, error: 'wiki_inbox_write_failed' };
      return { ok: false, missing: false, error: 'wiki_inbox_read_failed' };
    }
    const inboxStat = fsOps.fstatSync(inboxFd);
    const inboxLstat = fsOps.lstatSync(inboxPath);
    if (
      !inboxStat.isDirectory() ||
      inboxLstat.isSymbolicLink() ||
      !inboxLstat.isDirectory() ||
      inboxLstat.dev !== inboxStat.dev ||
      inboxLstat.ino !== inboxStat.ino ||
      !sameCanonicalWikiPath(fsOps.canonicalWikiRealpath(inboxPath), inboxPath)
    ) {
      return { ok: false, missing: false, error: 'wiki_root_changed' };
    }
    // Residual Darwin TOCTOU boundary: Node/Bun lacks native openat/linkat (avoiding fragile FFI);
    // Linux anchors via /proc/self/fd/<fd>, while Darwin relies on O_NOFOLLOW plus pre/post fstat dev+ino checks.
    // Cross-process recovery intentionally avoids persisting dev/ino because they change across remounts/reboots.
    const inboxAnchor = process.platform === 'linux' ? `/proc/self/fd/${inboxFd}` : inboxPath;
    transferred = true;
    return { ok: true, rootFd, inboxFd, inboxAnchor, inboxPath };
  } catch {
    return { ok: false, missing: false, error: 'wiki_inbox_read_failed' };
  } finally {
    if (!transferred) {
      if (inboxFd !== undefined) {
        try { fsOps.closeSync(inboxFd); } catch { /* ignore */ }
      }
      if (rootFd !== undefined) {
        try { fsOps.closeSync(rootFd); } catch { /* ignore */ }
      }
    }
  }
}

function scanInboxForNote(
  canonicalRoot: string,
  expectedRoot: { dev: number; ino: number },
  datePrefix: string,
  proposalId: string,
  digest: string,
  factDigest: string,
  expectedContentSha256: string,
  expectedTruncated: { kind: string; entity: string; title: string; body: string } | undefined,
): InboxScanResult {
  const opened = openPinnedInboxForScan(canonicalRoot, expectedRoot);
  if (!opened.ok) {
    return opened.missing ? { kind: 'not_found' } : { kind: 'read_error', error: opened.error };
  }
  try {
    const proposalDatePrefix = `${datePrefix}-${WIKI_INBOX_SOURCE}-`;
    const proposalRef = `proposal:${proposalId}`;
    const noteRef = `note:${digest.slice(0, 16)}`;
    const factRef = `fact:${factDigest.slice(0, 16)}`;
    const noFollow = constants.O_NOFOLLOW ?? 0;
    const nonBlock = constants.O_NONBLOCK ?? 0;
    let entries;
    try {
      entries = readdirSync(opened.inboxAnchor, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      return code === 'ENOENT' ? { kind: 'not_found' } : { kind: 'read_error', error: 'wiki_inbox_read_failed' };
    }
    let duplicateFilename: string | undefined;
    let firstReadError: string | undefined;
    for (const entry of entries) {
      if (!WIKI_INBOX_SOURCE_FILENAME_RE.test(entry.name)) continue;
      const sameDate = hasSameSourceDatePrefix(entry.name, proposalDatePrefix);
      if (entry.isSymbolicLink() || !entry.isFile()) {
        if (sameDate && !firstReadError) firstReadError = entry.name;
        continue;
      }
      let fd: number | undefined;
      try {
        fd = openSync(join(opened.inboxAnchor, entry.name), constants.O_RDONLY | noFollow | nonBlock);
        const st = fstatSync(fd);
        // Accept nlink === 2 on this read-only O_NOFOLLOW scan because writeWikiInboxNote
        // publishes via linkSync + unlinkSync; a crash between the two leaves nlink === 2.
        if (!st.isFile() || (st.nlink !== 1 && st.nlink !== 2)) {
          if (sameDate && !firstReadError) firstReadError = entry.name;
          continue;
        }
        const { bytes, tooLarge } = readAllBounded(fd, WIKI_INBOX_MAX_READ_BYTES);
        const text = bytes.toString('utf8');
        const parsed = parseInboxNoteMarkdown(text);
        const refs = parsed?.refs;
        const isProposalMatch = sameDate && Array.isArray(refs) && refs.includes(proposalRef) && refs.includes(noteRef);
        if (isProposalMatch) {
          if (tooLarge) return { kind: 'conflict', filename: entry.name };
          const actualSha256 = createHash('sha256').update(bytes).digest('hex');
          if (actualSha256 === expectedContentSha256) {
            return { kind: 'matched', filename: entry.name, contentSha256: actualSha256 };
          }
          // File carries our proposal/note markers, but its bytes diverge from the
          // approved deterministic serialization: preserve it and report conflict.
          return { kind: 'conflict', filename: entry.name };
        }
        if (sameDate && (!parsed || !Array.isArray(refs) || tooLarge) && frontmatterHasProposalMarkers(text, proposalRef, noteRef)) {
          // Frontmatter could not be parsed cleanly (or file exceeded read budget),
          // yet still carries exact proposal/note markers: preserve it as conflict
          // rather than mistaking it for not_found and writing a duplicate.
          return { kind: 'conflict', filename: entry.name };
        }
        if (!tooLarge && !duplicateFilename && parsed && parsed.kind && parsed.entity && parsed.title) {
          if (!parsed.truncated) {
            const candidateFact = wikiNoteFactDigest({
              kind: parsed.kind as ImprovementWikiNote['kind'],
              entity: parsed.entity,
              title: parsed.title,
              body: parsed.body,
            });
            if (candidateFact === factDigest) {
              duplicateFilename = entry.name;
            }
          } else if (
            expectedTruncated !== undefined &&
            Array.isArray(refs) &&
            refs.includes(factRef) &&
            parsed.kind === expectedTruncated.kind &&
            parsed.entity === expectedTruncated.entity &&
            parsed.title === expectedTruncated.title &&
            parsed.body === expectedTruncated.body
          ) {
            duplicateFilename = entry.name;
          }
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT') continue;
        if (sameDate && !firstReadError) firstReadError = entry.name;
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    }
    if (firstReadError) {
      return { kind: 'read_error', error: 'wiki_inbox_read_failed', filename: firstReadError };
    }
    if (duplicateFilename) {
      return { kind: 'duplicate_fact', filename: duplicateFilename };
    }
    return { kind: 'not_found' };
  } finally {
    closeSync(opened.inboxFd);
    closeSync(opened.rootFd);
  }
}

/**
 * Collect normalized fact digests already applied (in recent store history) or
 * currently staged (unconsumed in `inbox/`) for a given canonical wiki root.
 * Used during analysis to suppress cross-review duplicate facts.
 */
export function collectKnownWikiFactDigests(
  store: ImprovementStore,
  target: { canonicalRoot: string; dev: number; ino: number },
): Set<string> {
  const digests = new Set<string>();
  try {
    for (const proposal of store.read().proposals) {
      const root = proposal.wikiInbox?.root;
      if (!root || !sameCanonicalWikiPath(root, target.canonicalRoot)) continue;
      for (const note of proposal.wikiInbox?.notes ?? []) {
        if (note.factDigest) digests.add(note.factDigest);
      }
    }
  } catch { /* Fail open on history lookup; apply-time dedup re-checks. */ }

  const opened = openPinnedInboxForScan(target.canonicalRoot, { dev: target.dev, ino: target.ino });
  if (!opened.ok) return digests;
  const noFollow = constants.O_NOFOLLOW ?? 0;
  const nonBlock = constants.O_NONBLOCK ?? 0;
  try {
    for (const entry of readdirSync(opened.inboxAnchor, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink() || !WIKI_INBOX_SOURCE_FILENAME_RE.test(entry.name)) continue;
      let fd: number | undefined;
      try {
        fd = openSync(join(opened.inboxAnchor, entry.name), constants.O_RDONLY | noFollow | nonBlock);
        const st = fstatSync(fd);
        if (!st.isFile() || (st.nlink !== 1 && st.nlink !== 2)) continue;
        const { bytes, tooLarge } = readAllBounded(fd, WIKI_INBOX_MAX_READ_BYTES);
        if (tooLarge) continue;
        const parsed = parseInboxNoteMarkdown(bytes.toString('utf8'));
        if (parsed && !parsed.truncated && parsed.kind && parsed.entity && parsed.title) {
          digests.add(wikiNoteFactDigest({
            kind: parsed.kind as ImprovementWikiNote['kind'],
            entity: parsed.entity,
            title: parsed.title,
            body: parsed.body,
          }));
        }
      } catch { /* Ignore unreadable entries during best-effort pre-filter. */ }
      finally { if (fd !== undefined) closeSync(fd); }
    }
  } catch { /* Ignore unreadable inbox during best-effort pre-filter. */ }
  finally {
    closeSync(opened.inboxFd);
    closeSync(opened.rootFd);
  }
  return digests;
}

function findAppliedFactInStore(
  store: ImprovementStore,
  excludeProposalId: string,
  canonicalRoot: string,
  factDigest: string,
): string | undefined {
  for (const proposal of store.read().proposals) {
    if (proposal.id === excludeProposalId) continue;
    const root = proposal.wikiInbox?.root;
    if (!root || !sameCanonicalWikiPath(root, canonicalRoot)) continue;
    const match = proposal.wikiInbox?.notes.find(item => item.factDigest === factDigest);
    if (match) return match.filename;
  }
  return undefined;
}

/**
 * Settle a proposal's pending `wikiInbox` when evidence authority is confirmed
 * revoked (without waiting for `configEpoch` to bump). Preserves already-written
 * notes as `partial` and marks zero-write proposals as `skipped`.
 */
export function abortPendingWikiInbox(options: ApplyOptions, id: string, reason: string): void {
  try {
    withFileLockSync(`${options.store.path}.wiki-inbox`, () => {
      options.store.transaction(state => {
        const proposal = state.proposals.find(
          p => p.id === id && (p.state === 'applying' || p.state === 'applied') && p.wikiInbox?.status === 'pending',
        );
        if (!proposal || !proposal.wikiInbox) return { value: undefined, changed: false };
        const hasWritten = proposal.wikiInbox.notes.length > 0;
        proposal.wikiInbox = {
          ...proposal.wikiInbox,
          status: hasWritten ? 'partial' : 'skipped',
          error: reason,
        };
        proposal.error = reason;
        if (proposal.state === 'applying' && !proposal.hasSnapshot) {
          proposal.state = hasWritten ? 'applied' : 'conflict';
        }
        return { value: undefined };
      });
    }, { maxWaitMs: 0 });
  } catch (error) {
    if (!(error instanceof FileLockTimeoutError)) throw error;
  }
}

function classifyWikiWriteError(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'wiki_root_missing' || code === 'wiki_root_changed' || code === 'wiki_root_denied' || code === 'wiki_root_invalid') {
    return code;
  }
  return 'wiki_inbox_write_failed';
}

function applyProposalWikiNotes(options: ApplyOptions, id: string, wikiNotes: ImprovementWikiNote[]): void {
  withFileLockSync(`${options.store.path}.wiki-inbox`, () => {
    const latest = options.store.readProposal(id);
    if (!latest || (latest.state !== 'applying' && latest.state !== 'applied') || latest.wikiInbox?.status !== 'pending') {
      return;
    }
    const wikiOnly = latest.state === 'applying';
    const expectedState = latest.state;
    const written: AppliedWikiInboxNote[] = [...latest.wikiInbox.notes];
    const duplicates: SkippedDuplicateWikiInboxNote[] = [...(latest.wikiInbox.duplicates ?? [])];
    const byDigest = new Map(written.map(item => [item.digest, item]));
    const dupByDigest = new Map(duplicates.map(item => [item.digest, item]));
    let pinnedRoot = latest.wikiInbox.root ?? latest.wikiRoot;
    let pinnedIdentity: { dev: number; ino: number } | undefined;
    const persist = (status: WikiInboxApplyResult['status'], error?: string): void => {
      options.store.transaction(state => {
        const proposal = state.proposals.find(p => p.id === id && p.state === expectedState && p.wikiInbox?.status === 'pending');
        if (!proposal) return { value: undefined, changed: false };
        proposal.wikiInbox = {
          status,
          notes: [...written],
          ...(duplicates.length ? { duplicates: [...duplicates] } : {}),
          ...(pinnedRoot ? { root: pinnedRoot } : {}),
          ...(error ? { error } : {}),
        };
        if (status !== 'pending') {
          if (error) proposal.error = error;
          if (wikiOnly) {
            const allDeduplicated = written.length === 0 && duplicates.length > 0 && status === 'skipped' && error === 'duplicate_fact';
            proposal.state = written.length > 0 || allDeduplicated ? 'applied' : 'conflict';
          }
        }
        return { value: undefined };
      });
    };
    if (!wikiNotes.length) {
      persist(written.length > 0 ? 'applied' : 'skipped', written.length > 0 ? undefined : 'no_wiki_notes');
      return;
    }
    if (!options.current(latest)) {
      persist(written.length > 0 ? 'partial' : 'skipped', 'authority_changed');
      return;
    }
    if (latest.includeWikiNotes !== true) {
      persist(written.length > 0 ? 'partial' : 'skipped', 'wiki_notes_confirmation_required');
      return;
    }
    const createdDate = typeof latest.createdAt === 'number' && Number.isFinite(latest.createdAt)
      ? new Date(latest.createdAt)
      : undefined;
    if (!createdDate || Number.isNaN(createdDate.getTime())) {
      persist(written.length > 0 ? 'partial' : 'failed', 'invalid_proposal_timestamp');
      return;
    }
    const createdAt = createdDate.toISOString();
    const datePrefix = createdAt.slice(0, 10);
    const initialTarget = validateWikiInboxTarget(options.wikiInbox?.());
    if (!initialTarget.ok) {
      persist(written.length > 0 ? 'partial' : 'skipped', initialTarget.error);
      return;
    }
    if (pinnedRoot && !sameCanonicalWikiPath(initialTarget.canonicalRoot, pinnedRoot)) {
      persist(written.length > 0 ? 'partial' : 'skipped', 'wiki_root_changed');
      return;
    }
    if (!pinnedRoot) {
      pinnedRoot = initialTarget.canonicalRoot;
      persist('pending');
    }
    pinnedIdentity ??= { dev: initialTarget.dev, ino: initialTarget.ino };
    // The per-store lock cannot serialize different bots that share one Wiki.
    // Use one canonical-root lock below the shared dataDir, always acquired after
    // the store lock, so their scan + publish sequences cannot interleave.
    const sharedRootLock = join(options.dataDir, 'oncall-wiki-inbox-locks', sha256(initialTarget.canonicalRoot));
    mkdirSync(dirname(sharedRootLock), { recursive: true, mode: 0o700 });
    withFileLockSync(sharedRootLock, () => {
    const scanNote = (note: ImprovementWikiNote, target: { canonicalRoot: string; dev: number; ino: number }) => {
      const { digest, factDigest, input: noteInput } = buildWikiInboxNoteInput(latest.id, createdAt, note);
      const rendered = renderWikiInboxNote(noteInput);
      const parsedExpected = rendered.truncated ? parseInboxNoteMarkdown(rendered.content) : undefined;
      const scan = scanInboxForNote(
        target.canonicalRoot,
        { dev: target.dev, ino: target.ino },
        datePrefix,
        latest.id,
        digest,
        factDigest,
        rendered.sha256,
        parsedExpected && parsedExpected.kind && parsedExpected.entity && parsedExpected.title
          ? { kind: parsedExpected.kind, entity: parsedExpected.entity, title: parsedExpected.title, body: parsedExpected.body }
          : undefined,
      );
      return { digest, factDigest, noteInput, rendered, scan };
    };
    for (const note of wikiNotes) {
      const currentRow = options.store.read().proposals.find(p => p.id === id);
      if (!currentRow || currentRow.state !== expectedState || currentRow.wikiInbox?.status !== 'pending') {
        return;
      }
      if (!options.current(latest)) {
        persist(written.length > 0 ? 'partial' : 'skipped', 'authority_changed');
        return;
      }
      const rawTargetInput = options.wikiInbox?.();
      const target = validateWikiInboxTarget(rawTargetInput);
      if (!target.ok) {
        persist(written.length > 0 ? 'partial' : 'skipped', target.error);
        return;
      }
      if (pinnedRoot && !sameCanonicalWikiPath(target.canonicalRoot, pinnedRoot)) {
        persist(written.length > 0 ? 'partial' : 'skipped', 'wiki_root_changed');
        return;
      }
      if (pinnedIdentity && (target.dev !== pinnedIdentity.dev || target.ino !== pinnedIdentity.ino)) {
        persist(written.length > 0 ? 'partial' : 'skipped', 'wiki_root_changed');
        return;
      }
      if (!pinnedRoot) {
        pinnedRoot = target.canonicalRoot;
        persist('pending');
      }
      pinnedIdentity ??= { dev: target.dev, ino: target.ino };

      let scanned;
      try {
        scanned = scanNote(note, target);
      } catch {
        persist(written.length > 0 ? 'partial' : 'failed', 'wiki_inbox_write_failed');
        return;
      }
      const { digest, factDigest, noteInput, rendered, scan } = scanned;
      const previousWritten = byDigest.get(digest);
      const previousDuplicate = dupByDigest.get(digest);
      if (previousWritten) {
        if (scan.kind === 'matched'
          && (!previousWritten.contentSha256 || previousWritten.contentSha256 === scan.contentSha256)) {
          const record = {
            ...previousWritten,
            contentSha256: scan.contentSha256,
            filename: scan.filename,
          };
          const index = written.findIndex(item => item.digest === digest);
          written[index] = record;
          byDigest.set(digest, record);
          persist('pending');
          continue;
        }
        // A previously persisted write is an execution fact, not permission to
        // assume the file still exists unchanged. Never rewrite or settle over
        // a missing/tampered note without surfacing the conflict.
        persist('partial', scan.kind === 'read_error' ? scan.error : 'wiki_inbox_content_conflict');
        return;
      }
      if (previousDuplicate) {
        if (scan.kind === 'duplicate_fact') {
          previousDuplicate.existingFilename = scan.filename;
          persist('pending');
          continue;
        }
        persist(written.length > 0 ? 'partial' : 'failed',
          scan.kind === 'read_error' ? scan.error : 'wiki_inbox_content_conflict');
        return;
      }
      if (scan.kind === 'matched') {
        const record: AppliedWikiInboxNote = {
          digest,
          factDigest,
          contentSha256: scan.contentSha256,
          filename: scan.filename,
          entity: note.entity,
          title: note.title,
          ...(rendered.truncated ? { truncated: true } : {}),
        };
        written.push(record);
        byDigest.set(digest, record);
        persist('pending');
        continue;
      }
      if (scan.kind === 'conflict') {
        persist(written.length > 0 ? 'partial' : 'failed', 'wiki_inbox_content_conflict');
        return;
      }
      if (scan.kind === 'read_error') {
        persist(written.length > 0 ? 'partial' : 'failed', scan.error);
        return;
      }
      const duplicateFilename = scan.kind === 'duplicate_fact'
        ? scan.filename
        : findAppliedFactInStore(options.store, latest.id, target.canonicalRoot, factDigest);
      if (duplicateFilename !== undefined) {
        duplicates.push({
          digest,
          factDigest,
          entity: note.entity,
          title: note.title,
          reason: 'duplicate_fact',
          existingFilename: duplicateFilename,
          evidenceIds: note.evidenceIds,
        });
        dupByDigest.set(digest, duplicates.at(-1)!);
        persist('pending');
        continue;
      }
      let result;
      try {
        const extraDenyRoots = normalizeDenyRootsForHost(rawTargetInput?.extraDenyRoots);
        result = writeWikiInboxNote(target.canonicalRoot, noteInput, {
          createRoot: false,
          expectedRoot: { canonicalPath: target.canonicalRoot, dev: target.dev, ino: target.ino },
          validateRoot: root => validateCompiledWikiHostRoot(root, {
            homeDir: rawTargetInput?.homeDir,
            extraDenyRoots,
          }).ok,
          beforePublish: options.beforeWikiNotePublish,
        });
      } catch (error) {
        const errCode = classifyWikiWriteError(error);
        persist(written.length > 0 ? 'partial' : 'failed', errCode);
        return;
      }
      const record: AppliedWikiInboxNote = {
        digest,
        factDigest,
        contentSha256: result.contentSha256 ?? rendered.sha256,
        filename: result.filename,
        entity: note.entity,
        title: note.title,
        ...(result.truncated ? { truncated: true } : {}),
      };
      written.push(record);
      byDigest.set(digest, record);
      persist('pending');
      options.afterWikiNoteWrite?.(written.length - 1, result.filename);
    }
    const finalIntegrityError = (): string | undefined => {
      const finalTarget = validateWikiInboxTarget(options.wikiInbox?.());
      if (!finalTarget.ok) return finalTarget.error;
      if (!pinnedRoot || !sameCanonicalWikiPath(finalTarget.canonicalRoot, pinnedRoot)
        || !pinnedIdentity || finalTarget.dev !== pinnedIdentity.dev || finalTarget.ino !== pinnedIdentity.ino) {
        return 'wiki_root_changed';
      }
      const notesByDigest = new Map(wikiNotes.map(note => [wikiNoteDigest(latest.id, note), note] as const));
      for (const record of written) {
        const note = notesByDigest.get(record.digest);
        if (!note) return 'wiki_inbox_content_conflict';
        try {
          const checked = scanNote(note, finalTarget);
          if (checked.scan.kind === 'read_error') return checked.scan.error;
          if (checked.scan.kind !== 'matched'
            || (record.contentSha256 && record.contentSha256 !== checked.scan.contentSha256)) {
            return 'wiki_inbox_content_conflict';
          }
          record.filename = checked.scan.filename;
          record.contentSha256 = checked.scan.contentSha256;
        } catch { return 'wiki_inbox_write_failed'; }
      }
      for (const duplicate of duplicates) {
        const note = notesByDigest.get(duplicate.digest);
        if (!note) return 'wiki_inbox_content_conflict';
        try {
          const checked = scanNote(note, finalTarget);
          if (checked.scan.kind === 'read_error') return checked.scan.error;
          if (checked.scan.kind !== 'duplicate_fact' || duplicate.factDigest !== checked.factDigest) {
            return 'wiki_inbox_content_conflict';
          }
          duplicate.existingFilename = checked.scan.filename;
        } catch { return 'wiki_inbox_write_failed'; }
      }
      return undefined;
    };
    const finalError = finalIntegrityError();
    if (finalError) {
      persist(written.length > 0 ? 'partial' : 'failed', finalError);
      return;
    }
    if (written.length === 0 && duplicates.length > 0) {
      persist('skipped', 'duplicate_fact');
      return;
    }
    persist('applied');
    }, { maxWaitMs: 0 });
  }, { maxWaitMs: 0 });
}

function applyProposalWikiNotesBestEffort(options: ApplyOptions, id: string, wikiNotes: ImprovementWikiNote[]): void {
  try {
    applyProposalWikiNotes(options, id, wikiNotes);
  } catch (error) {
    if (!(error instanceof FileLockTimeoutError)) throw error;
    // A busy cooperating writer holds the wiki-inbox lock; the next tick will retry.
  }
}

export function applyImprovement(options: ApplyOptions, id: string): void {
  const found = options.store.readProposal(id);
  if (!found) return;
  const wikiNotes = found.wikiNotes ?? [];
  const wikiNotesConfirmed = found.includeWikiNotes === true;
  if (found.state === 'applied') {
    if (found.wikiInbox?.status === 'pending') {
      applyProposalWikiNotesBestEffort(options, id, wikiNotes);
    }
    return;
  }
  if (found.state !== 'approved') return;
  const edits = found.edits.filter(edit => found.selected?.includes(edit.targetId) ?? true);
  if (!edits.length && wikiNotes.length) {
    if (!wikiNotesConfirmed) {
      options.store.transaction(state => {
        const fresh = state.proposals.find(p => p.id === id);
        if (!fresh || fresh.state !== 'approved') return { value: undefined, changed: false };
        fresh.state = 'conflict';
        fresh.error = 'wiki_notes_confirmation_required';
        fresh.wikiInbox = { status: 'skipped', notes: [], error: 'wiki_notes_confirmation_required' };
        return { value: undefined };
      });
      return;
    }
    const claimed = options.store.transaction(state => {
      const fresh = state.proposals.find(p => p.id === id);
      if (!fresh || fresh.state !== 'approved') return { value: false, changed: false };
      if (state.configEpoch !== fresh.epoch || !options.current(fresh)) {
        fresh.state = 'superseded';
        return { value: false };
      }
      fresh.state = 'applying';
      fresh.wikiInbox ??= { status: 'pending', notes: [] };
      return { value: true };
    });
    if (claimed) applyProposalWikiNotesBestEffort(options, id, wikiNotes);
    return;
  }
  const hasRole = edits.some(edit => edit.target.kind === 'role');
  const skills = edits.flatMap(edit => edit.target.kind === 'skill' ? [edit.target.path] : []);
  let shouldApplyWikiNotes = false;
  try {
    withTargets(options, hasRole, skills, () => {
      const snapshots = options.store.transaction(state => {
        const fresh = state.proposals.find(p => p.id === id);
        if (!fresh || fresh.state !== 'approved') return { value: undefined, changed: false };
        if (state.configEpoch !== fresh.epoch || !options.current(fresh)) {
          fresh.state = 'superseded';
          return { value: undefined };
        }
        const allowed = options.allowedSkills();
        const batch: FileSnapshot[] = [];
        for (const edit of edits) {
          if (edit.target.kind === 'skill') {
            const path = edit.target.path;
            if (!allowed.has(path)) throw new Error('skill_not_allowed');
            assertSkillPath(path);
            const before = withSkillFile(path, leaf => readFileValue(leaf));
            if (!before || hash(before) !== edit.target.oldSha256) throw new Error('skill_changed');
            batch.push(snapshot({ kind: 'skill', path }, before, encoded(edit.content, before.mode)));
          } else {
            const role = readTeamRoleStrict(options.appId, options.dataDir);
            if (role.role !== edit.target.oldRole || role.injectMode !== edit.target.oldMode) throw new Error('role_changed');
            const paths = teamRolePaths(options.appId, options.dataDir);
            const before = readFileValue(paths.role);
            const meta = readFileValue(paths.meta);
            batch.push(snapshot({ kind: 'role' }, before, edit.content ? encoded(edit.content, before?.mode ?? 0o600) : null));
            const mode = encodeTeamRoleMode(edit.target.newMode);
            batch.push(snapshot({ kind: 'role-meta' }, meta, mode === null ? null : encoded(mode, meta?.mode ?? 0o600)));
          }
        }
        options.store.saveSnapshots(fresh, batch);
        fresh.state = 'applying';
        return { value: batch };
      });
      if (!snapshots) return;
      for (const [index, item] of snapshots.entries()) {
        if (!options.current(found)) throw new Error('authority_changed');
        const path = targetPath(item.file, options.appId, options.dataDir);
        const applyFile = (leaf: string, fd?: number) => {
          if (!same(readFileValue(leaf), item.before)) throw new Error('target_changed');
          if (!same(item.before, item.after)) writeFileValue(leaf, item.after, fd);
        };
        if (item.file.kind === 'skill') withSkillFile(path, applyFile);
        else applyFile(path);
        options.afterWrite?.(index);
      }
      if (!options.current(found)) throw new Error('authority_changed');
      invalidateTeamRoleCache(options.appId);
      const publishing = options.publishing?.();
      const publications = publishing && edits.flatMap(edit => {
        if (edit.target.kind !== 'skill' || !publishing.paths.has(edit.target.path)) return [];
        const { path } = edit.target;
        const item = snapshots.find(s => s.file.kind === 'skill' && s.file.path === path);
        if (!item?.before || same(item.before, item.after)
          || skillFrontmatterHeader(text(item.before)) !== skillFrontmatterHeader(edit.content)) return [];
        const plan = planSkillPublication(text(item.before), publishing.registries, edit.targetId);
        return plan ? [plan] : [];
      });
      shouldApplyWikiNotes = options.store.transaction(state => {
        const proposal = state.proposals.find(p => p.id === id && p.state === 'applying');
        if (!proposal) return { value: false, changed: false };
        proposal.state = 'applied';
        if (publications?.length) proposal.publications = publications;
        if (wikiNotes.length) {
          if (wikiNotesConfirmed) {
            proposal.wikiInbox ??= { status: 'pending', notes: [] };
            return { value: true };
          }
          proposal.wikiInbox = { status: 'skipped', notes: [], error: 'wiki_notes_not_included' };
        }
        return { value: false };
      });
    });
  } catch (error) {
    let state: ImprovementProposal['state'] | undefined;
    try {
      state = options.store.read().proposals.find(p => p.id === id)?.state;
    } catch (readError) {
      if (readError instanceof FileLockTimeoutError) return;
      throw readError;
    }
    if (state === 'applying') {
      recoverImprovement(options, id);
      return;
    }
    if (error instanceof FileLockTimeoutError) {
      // Transient target or store lock contention before any file was written:
      // leave the proposal in 'approved' so the next runtime tick retries it.
      return;
    }
    try {
      finish(options, id, 'approved', 'conflict', 'target_changed_or_unavailable');
    } catch (finishError) {
      if (finishError instanceof FileLockTimeoutError) return;
      throw finishError;
    }
    return;
  }
  if (shouldApplyWikiNotes) {
    applyProposalWikiNotesBestEffort(options, id, wikiNotes);
  }
}

export function recoverImprovement(options: ApplyOptions, id: string): void {
  let index;
  try {
    index = options.store.read().proposals.find(p => p.id === id);
  } catch (error) {
    if (error instanceof FileLockTimeoutError) return;
    throw error;
  }
  if (!index || (index.state !== 'applying' && index.state !== 'rolling_back')) return;
  const found = options.store.loadProposal(index);
  if (!found || !found.snapshots?.length) {
    if (found && found.state === 'applying' && found.wikiInbox?.status === 'pending') {
      try { applyProposalWikiNotes(options, id, found.wikiNotes ?? []); }
      catch { /* A busy cooperating writer can clear its lock before the next runtime tick. */ }
      return;
    }
    const reason = index.state === 'applying' ? 'interrupted_apply_conflict' : 'rollback_conflict';
    try {
      options.store.transaction(state => {
        const proposal = state.proposals.find(p => p.id === id);
        if (!proposal || proposal.state !== index.state) return { value: undefined, changed: false };
        const latest = options.store.loadProposal(proposal);
        if (latest?.snapshots?.length) return { value: undefined, changed: false };
        if (latest && proposal.state === 'applying' && proposal.wikiInbox?.status === 'pending') {
          return { value: undefined, changed: false };
        }
        proposal.state = 'conflict';
        proposal.error = reason;
        if (proposal.wikiInbox?.status === 'pending') {
          proposal.wikiInbox = {
            ...proposal.wikiInbox,
            status: proposal.wikiInbox.notes.length > 0 ? 'partial' : 'failed',
            error: reason,
          };
        }
        return { value: undefined };
      });
    } catch (error) {
      if (!(error instanceof FileLockTimeoutError)) throw error;
    }
    return;
  }
  const snapshots = found.snapshots;
  const skillPaths = snapshots.flatMap(s => s.file.kind === 'skill' ? [s.file.path] : []);
  try {
    // Invalid paths must not prevent compensation of the remaining valid files.
    let invalid = false;
    const validPaths = skillPaths.filter(path => {
      try { assertSkillPath(path); return true; }
      catch (error) {
        if (!isChangedTarget(error)) throw error;
        invalid = true;
        return false;
      }
    });
    withTargets(options, snapshots.some(s => s.file.kind !== 'skill'), validPaths, () => {
      const fresh = options.store.read().proposals.find(p => p.id === id);
      if (fresh?.state !== found.state) return;
      const restored = restore(options, snapshots.filter(s => s.file.kind !== 'skill' || validPaths.includes(s.file.path)), found);
      invalidateTeamRoleCache(options.appId);
      const success = restored && !invalid;
      finish(options, id, found.state, success ? 'rolled_back' : 'conflict',
        found.state === 'applying' ? (success ? 'interrupted_apply_restored' : 'interrupted_apply_conflict')
          : success ? undefined : 'rollback_conflict');
    });
  } catch {
    // A busy cooperating writer can clear its lock before the next runtime tick.
  }
}

export function rollbackImprovement(options: ApplyOptions, id: string, owner: string, version: string): boolean {
  const claimed = options.store.transaction(state => {
    const p = state.proposals.find(proposal => proposal.id === id);
    if (!p || p.owner !== owner || p.version !== version || !p.hasSnapshot) return { value: false, changed: false };
    if (p.state === 'rolled_back' || p.state === 'rolling_back') return { value: true, changed: false };
    if (p.state !== 'applied' || p.wikiInbox?.status === 'pending' || p.publications?.some(job => job.status === 'publishing' || job.status === 'syncing') || !options.store.loadProposal(p)?.snapshots?.length) return { value: false, changed: false };
    p.state = 'rolling_back';
    return { value: true };
  });
  if (claimed) recoverImprovement(options, id);
  return claimed;
}

function versioned(file: FileValue, publication: SkillPublication): FileValue {
  const result = encoded(versionSkill(text(file), publication), file.mode);
  if (Buffer.byteLength(result.bytes, 'base64') > maximumFileBytes) throw new Error('invalid_target_file');
  return result;
}

export function publicationSnapshot(proposal: ImprovementProposal, job: SkillPublication) {
  const edit = proposal.edits.find(item => item.targetId === job.targetId);
  if (edit?.target.kind !== 'skill') throw new Error('missing_skill_snapshot');
  const { path } = edit.target;
  const item = proposal.snapshots?.find(s => s.file.kind === 'skill' && s.file.path === path);
  if (!item?.after) throw new Error('missing_skill_snapshot');
  const after = item.after;
  const release = versioned(after, job);
  return {
    path, after: Buffer.from(after.bytes, 'base64'), release: Buffer.from(release.bytes, 'base64'),
    isCurrent: () => withSkillFile(path, leaf => same(readFileValue(leaf), after)),
    commit: (companionsMatch: () => boolean) => {
      try {
        return withFileLockSync(path, () => withSkillFile(path, (leaf, fd) => {
          const actual = readFileValue(leaf);
          const alreadyVersioned = same(actual, release);
          if ((!alreadyVersioned && !same(actual, after)) || !companionsMatch()) return false;
          if (alreadyVersioned) {
            const directory = fd ?? openSync(dirname(leaf), constants.O_RDONLY);
            try { fsyncSync(directory); } finally { if (fd === undefined) closeSync(directory); }
            return true;
          }
          writeFileValue(leaf, release, fd);
          return true;
        }), { maxWaitMs: 0 });
      } catch (error) {
        if (isChangedTarget(error)) return false;
        throw error;
      }
    },
  };
}
