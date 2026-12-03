import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, sep } from 'node:path';
import { homedir } from 'node:os';
import { invalidateTeamRoleCache, readTeamRoleStrict, teamRolePaths, withTeamRoleLock, type RoleInjectMode } from '../../core/role-resolver.js';
import { discoverProjectSkills } from '../../core/skills/discovery.js';
import { atomicWriteFileAtSync, atomicWriteFileSync } from '../../utils/atomic-write.js';
import { withFileLockSync } from '../../utils/file-lock.js';
import { sha256, type FileSnapshot, type ImprovementProposal, type ImprovementStore } from './store.js';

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

export function improvementSkillCandidates(workingDir?: string): Array<{ name: string; path: string }> {
  if (!workingDir) return [];
  const selected = workingDir.startsWith('~/') ? join(homedir(), workingDir.slice(2)) : workingDir;
  if (!isAbsolute(selected)) return [];
  let canonical: string;
  try { canonical = realpathSync(selected); } catch { return []; }
  const roots = [join(canonical, '.agents', 'skills'), join(canonical, '.botmux', 'skills')];
  return discoverProjectSkills(canonical).flatMap(skill => {
    const path = join(skill.rootDir, 'SKILL.md');
    try {
      // Discover uses realpath. Require the same candidate to be addressable by
      // its canonical project entry, even when the scanner followed a link.
      const root = dirname(dirname(path));
      if (skill.source.type !== 'project' || skill.source.root !== skill.rootDir || !roots.includes(root)) return [];
      assertSkillPath(path);
      if (lstatSync(path).size > maximumFileBytes) return [];
      return [{ name: skill.name, path }];
    } catch { return []; }
  });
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

type ApplyOptions = {
  store: ImprovementStore; appId: string; dataDir: string;
  current: (proposal: Pick<ImprovementProposal, 'epoch' | 'owner'>) => boolean;
  allowedSkills: () => Set<string>;
  afterWrite?: (index: number) => void;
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
function restore(options: ApplyOptions, snapshots: FileSnapshot[]): boolean {
  let conflict = false;
  for (const item of snapshots) {
    try {
      const path = targetPath(item.file, options.appId, options.dataDir);
      const restoreFile = (leaf: string, fd?: number) => {
        const actual = readFileValue(leaf);
        if (same(actual, item.before)) return;
        if (!same(actual, item.after)) { conflict = true; return; }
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

export function applyImprovement(options: ApplyOptions, id: string): void {
  const found = options.store.readProposal(id);
  if (found?.state !== 'approved') return;
  const edits = found.edits.filter(edit => found.selected?.includes(edit.targetId) ?? true);
  const hasRole = edits.some(edit => edit.target.kind === 'role');
  const skills = edits.flatMap(edit => edit.target.kind === 'skill' ? [edit.target.path] : []);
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
      finish(options, id, 'applying', 'applied');
    });
  } catch {
    const state = options.store.read().proposals.find(p => p.id === id)?.state;
    if (state === 'applying') recoverImprovement(options, id);
    else finish(options, id, 'approved', 'conflict', 'target_changed_or_unavailable');
  }
}

export function recoverImprovement(options: ApplyOptions, id: string): void {
  const found = options.store.readProposal(id);
  if (!found?.snapshots || (found.state !== 'applying' && found.state !== 'rolling_back')) return;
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
      const restored = restore(options, snapshots.filter(s => s.file.kind !== 'skill' || validPaths.includes(s.file.path)));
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
    if (p.state !== 'applied' || !options.store.loadProposal(p)?.snapshots?.length) return { value: false, changed: false };
    p.state = 'rolling_back';
    return { value: true };
  });
  if (claimed) recoverImprovement(options, id);
  return claimed;
}
