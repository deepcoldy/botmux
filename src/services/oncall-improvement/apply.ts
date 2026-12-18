import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { ALL_CLI_IDS, createCliAdapterSync } from '../../adapters/cli/registry.js';
import type { CliId } from '../../adapters/cli/types.js';
import { invalidateTeamRoleCache, readTeamRoleStrict, teamRolePaths, withTeamRoleLock, type RoleInjectMode } from '../../core/role-resolver.js';
import { readSkillFrontmatter, skillFrontmatterHeader } from '../../core/skills/frontmatter.js';
import { validateCompiledWikiHostRoot, writeWikiInboxNote } from '../../core/wiki/index.js';
import { atomicWriteFileAtSync, atomicWriteFileSync } from '../../utils/atomic-write.js';
import { FileLockTimeoutError, withFileLockSync } from '../../utils/file-lock.js';
import { planSkillPublication, versionSkill, type SkillPublication, type SkillRegistry } from './skill-source.js';
import {
  sha256,
  type AppliedWikiInboxNote,
  type FileSnapshot,
  type ImprovementProposal,
  type ImprovementStore,
  type ImprovementWikiNote,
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

export type WikiInboxValidationResult =
  | { ok: true; canonicalRoot: string }
  | { ok: false; error: 'wiki_root_not_configured' | 'wiki_root_missing' | 'wiki_root_invalid' | 'wiki_root_denied' };

/**
 * Validate a bot's Compiled Wiki root before writing staging inbox notes:
 * checks syntax and worker-aligned deny boundaries via `validateCompiledWikiHostRoot`,
 * then verifies the root exists as a real non-symlink directory.
 */
export function validateWikiInboxTarget(target: WikiInboxApplyInput | undefined): WikiInboxValidationResult {
  if (!target || typeof target.root !== 'string' || !target.root.trim()) {
    return { ok: false, error: 'wiki_root_not_configured' };
  }
  if (target.denyRootsUnavailable) {
    return { ok: false, error: 'wiki_root_denied' };
  }
  const hostCheck = validateCompiledWikiHostRoot(target.root, {
    homeDir: target.homeDir,
    extraDenyRoots: target.extraDenyRoots,
  });
  if (!hostCheck.ok) {
    return { ok: false, error: hostCheck.reason };
  }
  // Strip trailing slashes before lstatSync because POSIX lstat follows a
  // symlink when given a trailing slash.
  const normalizedExpanded = resolve(hostCheck.expandedRoot);
  let expandedStat;
  try {
    expandedStat = lstatSync(normalizedExpanded);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return { ok: false, error: code === 'ENOENT' ? 'wiki_root_missing' : 'wiki_root_invalid' };
  }
  if (expandedStat.isSymbolicLink()) return { ok: false, error: 'wiki_root_denied' };
  if (!expandedStat.isDirectory()) return { ok: false, error: 'wiki_root_invalid' };
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(normalizedExpanded);
  } catch {
    return { ok: false, error: 'wiki_root_invalid' };
  }
  if (canonicalRoot !== hostCheck.canonicalRoot) return { ok: false, error: 'wiki_root_denied' };
  return { ok: true, canonicalRoot };
}

type ApplyOptions = {
  store: ImprovementStore; appId: string; dataDir: string;
  current: (proposal: Pick<ImprovementProposal, 'epoch' | 'owner'>) => boolean;
  allowedSkills: () => Set<string>;
  publishing?: () => { registries: Record<string, SkillRegistry>; paths: Set<string> } | undefined;
  wikiInbox?: () => WikiInboxApplyInput | undefined;
  afterWrite?: (index: number) => void;
  afterWikiNoteWrite?: (index: number, filename: string) => void;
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

const WIKI_INBOX_SOURCE = 'oncall-improvement';
const WIKI_INBOX_HEAD_READ_BYTES = 4096;

function wikiNoteDigest(proposalId: string, note: ImprovementWikiNote): string {
  return sha256(JSON.stringify([proposalId, note.kind, note.entity, note.title, note.body]));
}

function findExistingInboxNoteFilename(
  canonicalRoot: string,
  datePrefix: string,
  proposalId: string,
  digest: string,
): string | undefined {
  const inboxDir = join(canonicalRoot, 'inbox');
  let dirStat;
  try { dirStat = lstatSync(inboxDir); } catch { return undefined; }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return undefined;
  const prefix = `${datePrefix}-${WIKI_INBOX_SOURCE}-`;
  const proposalRef = `proposal:${proposalId}`;
  const noteRef = `note:${digest.slice(0, 16)}`;
  const noFollow = constants.O_NOFOLLOW ?? 0;
  const nonBlock = constants.O_NONBLOCK ?? 0;
  let entries;
  try { entries = readdirSync(inboxDir, { withFileTypes: true }); } catch { return undefined; }
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    if (!entry.name.startsWith(prefix) || !entry.name.endsWith('.md')) continue;
    let fd: number | undefined;
    try {
      fd = openSync(join(inboxDir, entry.name), constants.O_RDONLY | noFollow | nonBlock);
      const st = fstatSync(fd);
      // Accept nlink === 2 on this read-only O_NOFOLLOW scan because writeWikiInboxNote
      // publishes via linkSync + unlinkSync; a crash between the two leaves nlink === 2.
      if (!st.isFile() || (st.nlink !== 1 && st.nlink !== 2)) continue;
      const buf = Buffer.alloc(Math.min(st.size, WIKI_INBOX_HEAD_READ_BYTES));
      const bytesRead = buf.length > 0 ? readSync(fd, buf, 0, buf.length, 0) : 0;
      const head = buf.subarray(0, bytesRead).toString('utf8');
      const endFm = head.indexOf('\n---\n', 4);
      if (head.startsWith('---\n') && endFm > 0) {
        const refsLine = head.slice(4, endFm).split('\n').find(line => line.startsWith('refs: '));
        if (refsLine) {
          const parsedRefs = JSON.parse(refsLine.slice('refs: '.length));
          if (Array.isArray(parsedRefs) && parsedRefs.includes(proposalRef) && parsedRefs.includes(noteRef)) {
            return entry.name;
          }
        }
      }
    } catch { /* Ignore transient or unreadable entries. */ }
    finally { if (fd !== undefined) closeSync(fd); }
  }
  return undefined;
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
    const byDigest = new Map(written.map(item => [item.digest, item]));
    let pinnedRoot = latest.wikiInbox.root ?? latest.wikiRoot;
    const persist = (status: WikiInboxApplyResult['status'], error?: string): void => {
      options.store.transaction(state => {
        const proposal = state.proposals.find(p => p.id === id && p.state === expectedState && p.wikiInbox?.status === 'pending');
        if (!proposal) return { value: undefined, changed: false };
        proposal.wikiInbox = {
          status,
          notes: [...written],
          ...(pinnedRoot ? { root: pinnedRoot } : {}),
          ...(error ? { error } : {}),
        };
        if (status !== 'pending') {
          if (error) proposal.error = error;
          if (wikiOnly) proposal.state = written.length > 0 ? 'applied' : 'conflict';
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
    const createdDate = typeof latest.createdAt === 'number' && Number.isFinite(latest.createdAt)
      ? new Date(latest.createdAt)
      : undefined;
    if (!createdDate || Number.isNaN(createdDate.getTime())) {
      persist(written.length > 0 ? 'partial' : 'failed', 'invalid_proposal_timestamp');
      return;
    }
    const createdAt = createdDate.toISOString();
    const datePrefix = createdAt.slice(0, 10);
    for (const note of wikiNotes) {
      const currentRow = options.store.read().proposals.find(p => p.id === id);
      if (!currentRow || currentRow.state !== expectedState || currentRow.wikiInbox?.status !== 'pending') {
        return;
      }
      if (!options.current(latest)) {
        persist(written.length > 0 ? 'partial' : 'skipped', 'authority_changed');
        return;
      }
      const target = validateWikiInboxTarget(options.wikiInbox?.());
      if (!target.ok) {
        persist(written.length > 0 ? 'partial' : 'skipped', target.error);
        return;
      }
      if (pinnedRoot && target.canonicalRoot !== pinnedRoot) {
        persist(written.length > 0 ? 'partial' : 'skipped', 'wiki_root_changed');
        return;
      }
      if (!pinnedRoot) {
        pinnedRoot = target.canonicalRoot;
        persist('pending');
      }
      const digest = wikiNoteDigest(latest.id, note);
      if (byDigest.has(digest)) continue;
      const existing = findExistingInboxNoteFilename(target.canonicalRoot, datePrefix, latest.id, digest);
      if (existing) {
        const record: AppliedWikiInboxNote = { digest, filename: existing, entity: note.entity, title: note.title };
        written.push(record);
        byDigest.set(digest, record);
        persist('pending');
        continue;
      }
      let result;
      try {
        result = writeWikiInboxNote(target.canonicalRoot, {
          source: WIKI_INBOX_SOURCE,
          entity: note.entity,
          kind: note.kind,
          title: note.title,
          body: note.body,
          confidence: note.confidence,
          refs: [`proposal:${latest.id}`, `note:${digest.slice(0, 16)}`, ...note.evidenceIds],
          createdAt,
        });
      } catch {
        persist(written.length > 0 ? 'partial' : 'failed', 'wiki_inbox_write_failed');
        return;
      }
      const record: AppliedWikiInboxNote = {
        digest,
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
    persist('applied');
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
  if (found.state === 'applied') {
    if (found.wikiInbox?.status === 'pending') {
      applyProposalWikiNotesBestEffort(options, id, wikiNotes);
    }
    return;
  }
  if (found.state !== 'approved') return;
  const edits = found.edits.filter(edit => found.selected?.includes(edit.targetId) ?? true);
  if (!edits.length && wikiNotes.length) {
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
            batch.push(snapshot({ kind: 'role-meta' }, meta, edit.target.newMode === 'once'
              ? encoded(JSON.stringify({ inject: 'once' }), meta?.mode ?? 0o600) : null));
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
        if (wikiNotes.length) proposal.wikiInbox ??= { status: 'pending', notes: [] };
        return { value: wikiNotes.length > 0 };
      });
    });
  } catch {
    const state = options.store.read().proposals.find(p => p.id === id)?.state;
    if (state === 'applying') recoverImprovement(options, id);
    else finish(options, id, 'approved', 'conflict', 'target_changed_or_unavailable');
    return;
  }
  if (shouldApplyWikiNotes) {
    applyProposalWikiNotesBestEffort(options, id, wikiNotes);
  }
}

export function recoverImprovement(options: ApplyOptions, id: string): void {
  const found = options.store.readProposal(id);
  if (!found || (found.state !== 'applying' && found.state !== 'rolling_back')) return;
  if (!found.snapshots) {
    if (found.state === 'applying' && found.wikiInbox?.status === 'pending') {
      try { applyProposalWikiNotes(options, id, found.wikiNotes ?? []); }
      catch { /* A busy cooperating writer can clear its lock before the next runtime tick. */ }
      return;
    }
    if (found.state === 'applying') finish(options, id, 'applying', 'conflict', 'interrupted_apply_restored');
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
