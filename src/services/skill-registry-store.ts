import { withManagedDirectories, withManagedDirectoriesAsync } from './managed-directory-retention.js';
import { accessSync, chmodSync, closeSync, constants as fsConstants, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, type Stats } from 'node:fs';
import { chmod as chmodAsync, copyFile as copyFileAsync, lstat as lstatAsync, mkdir as mkdirAsync, readdir as readdirAsync, realpath as realpathAsync, rm as rmAsync, stat as statAsync } from 'node:fs/promises';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLock, withFileLockSync } from '../utils/file-lock.js';
import { logger } from '../utils/logger.js';
import { readDurableProcessIdentity } from '../utils/process-identity.js';
import { githubGitAuthEnv } from '../core/github-auth.js';
import { readSkillFrontmatter } from '../core/skills/frontmatter.js';
import {
  LocalCopyError,
  createLocalCopyRollbackError,
  isLocalCopyRollbackError,
  sanitizeLocalCopyRelativePath,
  sanitizeLocalCopySourceLabel,
  wrapLocalCopyError,
} from '../core/skills/local-copy-error.js';
import { isPathWithin, isValidSkillName, loadSkillPackage } from '../core/skills/package.js';
import { skillRegistryPath, skillSourcesDir, skillStoreDir } from '../core/skills/registry-paths.js';
import type { SkillPackage, SkillSource } from '../core/skills/types.js';
import { assertAllowedGitProtocol, assertNoGitUrlCredentials, assertSafeGitRef, assertSafeGitSkillPath, formatAgentbuddyIdentifier, githubToGitUrl, redactGitUrlCredentials } from '../core/skills/sources.js';
import type { AgentbuddySource } from '../core/skills/sources.js';

const DEFAULT_GIT_TIMEOUT_MS = 60_000;
const STORE_TRASH_PREFIX = '.trash-';
const LOCAL_COPY_STAGING_PREFIX = '.copy-staging-';
const LOCAL_COPY_BACKUP_PREFIX = '.copy-backup-';
const LOCAL_COPY_JOURNAL_PREFIX = '.copy-transaction-';
const LOCAL_COPY_STAGING_OWNER_FILE = 'owner.json';
const execFileAsync = promisify(execFile);
const gitSourceLocks = new Map<string, Promise<void>>();

export interface DiscoveredSkillCandidate {
  name: string;
  displayName?: string;
  description?: string;
  version?: string;
  tags: string[];
  path: string;
}

export interface SkillSourceDiscovery {
  commit?: string;
  skills: DiscoveredSkillCandidate[];
  /** True when the source resolves its own skill set (agentbuddy) — the dashboard
   *  installs it directly, skipping the discover-then-select step. */
  directInstall?: boolean;
  /** True when discovery fell back to a full-depth recursive scan. The UI
   *  surfaces this so the deeper (slower) scan is visible rather than silent. */
  deepScanned?: boolean;
}

export interface SkillInstallSelection {
  skillNames?: string[];
  all?: boolean;
  fullDepth?: boolean;
}

export interface SkillInstallAuditSummary {
  name: string;
  sourceType: SkillSource['type'];
  commit?: string;
  version?: string;
  files: number;
  directories: number;
  symlinks: number;
  bytes: number;
  executables: string[];
  executablesTruncated: boolean;
  runtimes: string[];
}

export interface SkillRegistryFile {
  schemaVersion: 1;
  skills: Record<string, SkillPackage>;
}

function emptySkillRegistryMap(): Record<string, SkillPackage> {
  return Object.create(null) as Record<string, SkillPackage>;
}

export function readSkillRegistry(): SkillRegistryFile {
  const file = skillRegistryPath();
  if (!existsSync(file)) return { schemaVersion: 1, skills: emptySkillRegistryMap() };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8'));
    const skills = emptySkillRegistryMap();
    if (parsed?.skills && typeof parsed.skills === 'object' && !Array.isArray(parsed.skills)) {
      for (const [name, skill] of Object.entries(parsed.skills)) {
        skills[name] = skill as SkillPackage;
      }
    }
    return {
      schemaVersion: 1,
      skills,
    };
  } catch {
    return { schemaVersion: 1, skills: emptySkillRegistryMap() };
  }
}

function writeSkillRegistry(registry: SkillRegistryFile): void {
  mkdirSync(dirname(skillRegistryPath()), { recursive: true });
  withManagedDirectories(registry, () => {
    atomicWriteFileSync(skillRegistryPath(), JSON.stringify(registry, null, 2) + '\n', { mode: 0o600 });
  });
}

function shebangRuntime(path: string): string | undefined {
  const buffer = Buffer.alloc(256);
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    const line = buffer.subarray(0, length).toString('utf8').split(/\r?\n/, 1)[0];
    const match = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(line);
    if (!match) return undefined;
    const command = basename(match[1]);
    return command === 'env' && match[2] ? basename(match[2]) : command;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Static, non-executing install audit. Paths are relative to the Skill root;
 * source URLs and absolute host paths are deliberately excluded from logs. */
export function buildSkillInstallAuditSummary(pkg: SkillPackage): SkillInstallAuditSummary {
  let files = 0;
  let directories = 0;
  let symlinks = 0;
  let bytes = 0;
  const executablePaths: string[] = [];
  const runtimes = new Set<string>();
  const pending = [''];
  while (pending.length > 0) {
    const relDir = pending.pop()!;
    const absDir = relDir ? join(pkg.rootDir, relDir) : pkg.rootDir;
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      const rel = (relDir ? join(relDir, entry.name) : entry.name).replace(/\\/g, '/');
      const abs = join(pkg.rootDir, rel);
      if (entry.isSymbolicLink()) {
        symlinks++;
        continue;
      }
      if (entry.isDirectory()) {
        directories++;
        pending.push(rel);
        continue;
      }
      if (!entry.isFile()) continue;
      files++;
      const stat = lstatSync(abs);
      bytes += stat.size;
      if ((stat.mode & 0o111) !== 0) {
        executablePaths.push(rel);
        runtimes.add(shebangRuntime(abs) ?? 'native');
      }
    }
  }
  executablePaths.sort();
  const commit = pkg.source.type === 'git' || pkg.source.type === 'github' ? pkg.source.commit : undefined;
  return {
    name: pkg.name,
    sourceType: pkg.source.type,
    ...(commit ? { commit } : {}),
    ...(pkg.version ? { version: pkg.version } : {}),
    files,
    directories,
    symlinks,
    bytes,
    executables: executablePaths.slice(0, 32),
    executablesTruncated: executablePaths.length > 32,
    runtimes: [...runtimes].sort(),
  };
}

export function installLocalSkill(dir: string, opts: { link: boolean }): SkillPackage {
  if (!opts.link) return installLocalSkillCopies([dir])[0]!;
  return withManagedDirectories(resolve(dir), () => {
    const sourceDir = resolve(dir);
    const pkg = loadSkillPackage(sourceDir, { source: { type: 'local-link', path: sourceDir } });
    return withSkillRegistryLockSync(() => {
      const now = new Date().toISOString();
      const registry = readSkillRegistry();
      registry.skills[pkg.name] = { ...pkg, installedAt: now, updatedAt: now };
      writeSkillRegistry(registry);
      return registry.skills[pkg.name];
    });
  });
}

export function installLocalSkillLinks(dirs: readonly string[]): SkillPackage[] {
  const uniqueDirs = [...new Set(dirs.map((dir) => resolve(dir)))];
  // Collapse by skill NAME (last-wins), not just by path: the registry is
  // keyed by name, and the discovery dialog can surface the same skill name
  // under multiple CLI roots (e.g. botmux's own builtin skills are installed
  // into every CLI's skillsDir). Without this, two distinct dirs with the same
  // name would write twice and the returned array would carry a duplicate.
  const byName = new Map<string, SkillPackage>();
  for (const sourceDir of uniqueDirs) {
    let pkg: SkillPackage;
    try {
      // id defaults to name for a local-link (rootDir === sourceDir), so a
      // single load is sufficient — no provisional re-load needed.
      pkg = loadSkillPackage(sourceDir, { source: { type: 'local-link', path: sourceDir } });
    } catch (err: any) {
      // Name the offending dir so an opaque missing_skill_md/invalid_skill_name
      // (e.g. a SKILL.md removed between discovery and registration) is actionable.
      throw new Error(`local_link_failed:${sourceDir}:${err?.message ?? String(err)}`);
    }
    byName.set(pkg.name, pkg);
  }
  return withSkillRegistryLockSync(() => {
    const now = new Date().toISOString();
    const registry = readSkillRegistry();
    const installed: SkillPackage[] = [];
    for (const pkg of byName.values()) {
      registry.skills[pkg.name] = { ...pkg, installedAt: now, updatedAt: now };
      installed.push(registry.skills[pkg.name]);
    }
    writeSkillRegistry(registry);
    return installed;
  });
}

type LocalSkillCopyOps = {
  copySync: (sourceDir: string, targetDir: string) => void;
  copyAsync: (sourceDir: string, targetDir: string) => Promise<void>;
  renameSync: (from: string, to: string) => void;
  beforeRegistryWrite: () => void;
};

const REAL_LOCAL_SKILL_COPY_OPS: LocalSkillCopyOps = {
  copySync: copyLocalSkillTreeSync,
  copyAsync: copyLocalSkillTreeAsync,
  renameSync,
  beforeRegistryWrite: () => undefined,
};
let localSkillCopyTestOps: Partial<LocalSkillCopyOps> | undefined;

/** Test seam for deterministic copy / commit failures without depending on the
 *  CI user's filesystem privileges. Production always uses the real operations. */
export function __testOnly_setLocalSkillCopyOps(ops: Partial<LocalSkillCopyOps> | undefined): void {
  localSkillCopyTestOps = ops;
}

function currentLocalSkillCopyOps(): LocalSkillCopyOps {
  return { ...REAL_LOCAL_SKILL_COPY_OPS, ...localSkillCopyTestOps };
}

interface PreparedLocalSkillCopy {
  name: string;
  id: string;
  /** Canonical directory actually copied (a root symlink is deliberately followed). */
  sourceDir: string;
  /** Original spelling retained in source.originalPath so update follows a root link. */
  originalPath: string;
  targetDir: string;
  stagedDir: string;
}

interface StagedLocalSkillCopy extends PreparedLocalSkillCopy {
  pkg: SkillPackage;
}

const SPECIAL_MODE_BITS = 0o6000;
const PERMISSION_MODE_MASK = 0o7777;
const OWNER_DIR_RWX = 0o700;
const OWNER_FILE_RW = 0o600;

/** Ensure staged/installed local-copy files and directories remain owner-writable
 *  for subsequent edits, overwrites, and cleanup, while stripping setuid/setgid. */
export function normalizeLocalCopyMode(mode: number, kind: 'file' | 'directory'): number {
  const sanitized = (mode & PERMISSION_MODE_MASK) & ~SPECIAL_MODE_BITS;
  return kind === 'directory'
    ? sanitized | OWNER_DIR_RWX
    : sanitized | OWNER_FILE_RW;
}

function isPermissionError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'EACCES' || code === 'EPERM' || code === 'ENOTEMPTY';
}

function relaxManagedTreePermissionsSync(rootPath: string): void {
  let stat: Stats;
  try {
    stat = lstatSync(rootPath);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    try { chmodSync(rootPath, normalizeLocalCopyMode(stat.mode, 'directory')); } catch { /* best-effort */ }
    let entries: string[];
    try { entries = readdirSync(rootPath); } catch { return; }
    for (const entry of entries) relaxManagedTreePermissionsSync(join(rootPath, entry));
  } else if (stat.isFile()) {
    try { chmodSync(rootPath, normalizeLocalCopyMode(stat.mode, 'file')); } catch { /* best-effort */ }
  }
}

async function relaxManagedTreePermissionsAsync(rootPath: string): Promise<void> {
  let stat: Stats;
  try {
    stat = await lstatAsync(rootPath);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    try { await chmodAsync(rootPath, normalizeLocalCopyMode(stat.mode, 'directory')); } catch { /* best-effort */ }
    let entries: string[];
    try { entries = await readdirAsync(rootPath); } catch { return; }
    for (const entry of entries) await relaxManagedTreePermissionsAsync(join(rootPath, entry));
  } else if (stat.isFile()) {
    try { await chmodAsync(rootPath, normalizeLocalCopyMode(stat.mode, 'file')); } catch { /* best-effort */ }
  }
}

function removeManagedTreeSync(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch (err) {
    if (!isPermissionError(err)) throw err;
    relaxManagedTreePermissionsSync(path);
    rmSync(path, { recursive: true, force: true });
  }
}

async function removeManagedTreeAsync(path: string): Promise<void> {
  try {
    await rmAsync(path, { recursive: true, force: true });
  } catch (err) {
    if (!isPermissionError(err)) throw err;
    await relaxManagedTreePermissionsAsync(path);
    await rmAsync(path, { recursive: true, force: true });
  }
}

function prepareLocalSkillCopies(uniqueDirs: readonly string[]): { items: PreparedLocalSkillCopy[]; stagingRoot: string } {
  const storeRoot = skillStoreDir();
  let canonicalStoreRoot: string;
  try {
    mkdirSync(storeRoot, { recursive: true });
    canonicalStoreRoot = realpathSync(storeRoot);
  } catch (err) {
    throw wrapLocalCopyError(err, {
      stage: 'prepare',
      redactRoots: [storeRoot],
    });
  }
  const byName = new Map<string, Omit<PreparedLocalSkillCopy, 'stagedDir'>>();
  for (const originalPath of uniqueDirs) {
    try {
      // loadSkillPackage canonicalizes the root. Copying that directory rather
      // than the root symlink itself keeps the managed copy independent of the
      // link target while source.originalPath still tracks future updates.
      const provisional = loadSkillPackage(originalPath, { source: { type: 'local-copy', originalPath } });
      const targetDir = join(canonicalStoreRoot, provisional.name);
      assertNoCopyOverlap(provisional.rootDir, targetDir);
      byName.set(provisional.name, {
        name: provisional.name,
        id: provisional.id,
        sourceDir: provisional.rootDir,
        originalPath,
        targetDir,
      });
    } catch (err) {
      throw wrapLocalCopyError(err, {
        stage: 'prepare',
        sourceLabel: sanitizeLocalCopySourceLabel(originalPath),
        redactRoots: [originalPath, canonicalStoreRoot],
      });
    }
  }
  let stagingRoot: string;
  try {
    stagingRoot = mkdtempSync(join(canonicalStoreRoot, LOCAL_COPY_STAGING_PREFIX));
    atomicWriteFileSync(join(stagingRoot, LOCAL_COPY_STAGING_OWNER_FILE), JSON.stringify({
      pid: process.pid,
      identity: readDurableProcessIdentity(process.pid),
    }) + '\n', { mode: 0o600 });
  } catch (err) {
    throw wrapLocalCopyError(err, {
      stage: 'prepare',
      redactRoots: [canonicalStoreRoot],
    });
  }
  return {
    stagingRoot,
    items: [...byName.values()].map(item => ({ ...item, stagedDir: join(stagingRoot, item.name) })),
  };
}

function resolveLocalCopySymlinkSync(rootDir: string, linkPath: string): string {
  const rel = sanitizeLocalCopyRelativePath(rootDir, linkPath) ?? '.';
  let target: string;
  try {
    target = realpathSync(linkPath);
  } catch (err) {
    const errno = (err as { code?: unknown } | null)?.code;
    throw new LocalCopyError({
      code: 'local_skill_symlink_unresolvable',
      stage: 'copy',
      relativePath: rel,
      ...(typeof errno === 'string' && /^E[A-Z0-9_]{2,}$/.test(errno) ? { errno } : {}),
      cause: err,
    });
  }
  if (!isPathWithin(rootDir, target)) {
    throw new LocalCopyError({
      code: 'local_skill_symlink_outside_source',
      stage: 'copy',
      relativePath: rel,
    });
  }
  return target;
}

async function resolveLocalCopySymlinkAsync(rootDir: string, linkPath: string): Promise<string> {
  const rel = sanitizeLocalCopyRelativePath(rootDir, linkPath) ?? '.';
  let target: string;
  try {
    target = await realpathAsync(linkPath);
  } catch (err) {
    const errno = (err as { code?: unknown } | null)?.code;
    throw new LocalCopyError({
      code: 'local_skill_symlink_unresolvable',
      stage: 'copy',
      relativePath: rel,
      ...(typeof errno === 'string' && /^E[A-Z0-9_]{2,}$/.test(errno) ? { errno } : {}),
      cause: err,
    });
  }
  if (!isPathWithin(rootDir, target)) {
    throw new LocalCopyError({
      code: 'local_skill_symlink_outside_source',
      stage: 'copy',
      relativePath: rel,
    });
  }
  return target;
}

/** Materialize links explicitly instead of relying on cpSync's symlink spelling:
 *  the published copy must never retain a path back into a versioned source.
 *  Every link is resolved inside the canonical Skill root, and the active real
 *  directory stack rejects both direct and multi-directory cycles. */
function copyLocalSkillTreeSync(rootDir: string, targetRoot: string): void {
  const active = new Set<string>();
  const redactRoots = [rootDir, targetRoot];
  const copyDirectory = (sourceDir: string, targetDir: string): void => {
    const fallbackDirRel = sanitizeLocalCopyRelativePath(rootDir, sourceDir) ?? '.';
    let canonicalDir: string;
    try {
      canonicalDir = realpathSync(sourceDir);
    } catch (err) {
      throw wrapLocalCopyError(err, { stage: 'copy', relativePath: fallbackDirRel, redactRoots });
    }
    const dirRel = sanitizeLocalCopyRelativePath(rootDir, canonicalDir) ?? fallbackDirRel;
    if (active.has(canonicalDir)) {
      throw new LocalCopyError({
        code: 'local_skill_symlink_cycle',
        stage: 'copy',
        relativePath: dirRel,
      });
    }
    active.add(canonicalDir);
    try {
      let directoryStat: Stats;
      let entries;
      try {
        directoryStat = statSync(canonicalDir);
        mkdirSync(targetDir, { recursive: true, mode: 0o700 });
        entries = readdirSync(canonicalDir, { withFileTypes: true });
      } catch (err) {
        throw wrapLocalCopyError(err, { stage: 'copy', relativePath: dirRel, redactRoots });
      }
      for (const entry of entries) {
        const entryPath = join(canonicalDir, entry.name);
        const entryRel = sanitizeLocalCopyRelativePath(rootDir, entryPath);
        const sourcePath = entry.isSymbolicLink()
          ? resolveLocalCopySymlinkSync(rootDir, entryPath)
          : entryPath;
        let sourceStat: Stats;
        try {
          sourceStat = statSync(sourcePath);
        } catch (err) {
          throw wrapLocalCopyError(err, { stage: 'copy', relativePath: entryRel, redactRoots });
        }
        const targetPath = join(targetDir, entry.name);
        if (sourceStat.isDirectory()) {
          copyDirectory(sourcePath, targetPath);
        } else if (sourceStat.isFile()) {
          try {
            copyFileSync(sourcePath, targetPath);
            chmodSync(targetPath, normalizeLocalCopyMode(sourceStat.mode, 'file'));
          } catch (err) {
            throw wrapLocalCopyError(err, { stage: 'copy', relativePath: entryRel, redactRoots });
          }
        } else {
          throw new LocalCopyError({
            code: 'local_skill_unsupported_special_file',
            stage: 'copy',
            relativePath: entryRel,
          });
        }
      }
      try {
        chmodSync(targetDir, normalizeLocalCopyMode(directoryStat.mode, 'directory'));
      } catch (err) {
        throw wrapLocalCopyError(err, { stage: 'copy', relativePath: dirRel, redactRoots });
      }
    } finally {
      active.delete(canonicalDir);
    }
  };
  copyDirectory(rootDir, targetRoot);
}

async function copyLocalSkillTreeAsync(rootDir: string, targetRoot: string): Promise<void> {
  const active = new Set<string>();
  const redactRoots = [rootDir, targetRoot];
  const copyDirectory = async (sourceDir: string, targetDir: string): Promise<void> => {
    const fallbackDirRel = sanitizeLocalCopyRelativePath(rootDir, sourceDir) ?? '.';
    let canonicalDir: string;
    try {
      canonicalDir = await realpathAsync(sourceDir);
    } catch (err) {
      throw wrapLocalCopyError(err, { stage: 'copy', relativePath: fallbackDirRel, redactRoots });
    }
    const dirRel = sanitizeLocalCopyRelativePath(rootDir, canonicalDir) ?? fallbackDirRel;
    if (active.has(canonicalDir)) {
      throw new LocalCopyError({
        code: 'local_skill_symlink_cycle',
        stage: 'copy',
        relativePath: dirRel,
      });
    }
    active.add(canonicalDir);
    try {
      let directoryStat: Stats;
      let entries;
      try {
        directoryStat = await statAsync(canonicalDir);
        await mkdirAsync(targetDir, { recursive: true, mode: 0o700 });
        entries = await readdirAsync(canonicalDir, { withFileTypes: true });
      } catch (err) {
        throw wrapLocalCopyError(err, { stage: 'copy', relativePath: dirRel, redactRoots });
      }
      for (const entry of entries) {
        const entryPath = join(canonicalDir, entry.name);
        const entryRel = sanitizeLocalCopyRelativePath(rootDir, entryPath);
        const sourcePath = entry.isSymbolicLink()
          ? await resolveLocalCopySymlinkAsync(rootDir, entryPath)
          : entryPath;
        let sourceStat: Stats;
        try {
          sourceStat = await statAsync(sourcePath);
        } catch (err) {
          throw wrapLocalCopyError(err, { stage: 'copy', relativePath: entryRel, redactRoots });
        }
        const targetPath = join(targetDir, entry.name);
        if (sourceStat.isDirectory()) {
          await copyDirectory(sourcePath, targetPath);
        } else if (sourceStat.isFile()) {
          try {
            await copyFileAsync(sourcePath, targetPath);
            await chmodAsync(targetPath, normalizeLocalCopyMode(sourceStat.mode, 'file'));
          } catch (err) {
            throw wrapLocalCopyError(err, { stage: 'copy', relativePath: entryRel, redactRoots });
          }
        } else {
          throw new LocalCopyError({
            code: 'local_skill_unsupported_special_file',
            stage: 'copy',
            relativePath: entryRel,
          });
        }
      }
      try {
        await chmodAsync(targetDir, normalizeLocalCopyMode(directoryStat.mode, 'directory'));
      } catch (err) {
        throw wrapLocalCopyError(err, { stage: 'copy', relativePath: dirRel, redactRoots });
      }
    } finally {
      active.delete(canonicalDir);
    }
  };
  await copyDirectory(rootDir, targetRoot);
}

function stageLocalSkillCopiesSync(items: readonly PreparedLocalSkillCopy[], ops: LocalSkillCopyOps): StagedLocalSkillCopy[] {
  return items.map(item => {
    const redactRoots = [item.sourceDir, item.originalPath, item.stagedDir, item.targetDir];
    try {
      ops.copySync(item.sourceDir, item.stagedDir);
    } catch (err) {
      throw wrapLocalCopyError(err, {
        stage: 'copy',
        sourceLabel: item.name,
        redactRoots,
      });
    }
    try {
      const pkg = loadSkillPackage(item.stagedDir, {
        source: { type: 'local-copy', originalPath: item.originalPath },
        id: item.id,
      });
      if (pkg.name !== item.name) {
        throw new LocalCopyError({
          code: 'local_skill_identity_changed',
          stage: 'validate',
          sourceLabel: item.name,
          detail: `${item.name}->${pkg.name}`,
        });
      }
      return { ...item, pkg };
    } catch (err) {
      throw wrapLocalCopyError(err, {
        stage: 'validate',
        sourceLabel: item.name,
        redactRoots,
      });
    }
  });
}

async function stageLocalSkillCopiesAsync(items: readonly PreparedLocalSkillCopy[], ops: LocalSkillCopyOps): Promise<StagedLocalSkillCopy[]> {
  const staged: StagedLocalSkillCopy[] = [];
  // Deliberately sequential: hundreds of large copies must not saturate the
  // fs threadpool / disk, while each await still leaves the event loop free.
  for (const item of items) {
    const redactRoots = [item.sourceDir, item.originalPath, item.stagedDir, item.targetDir];
    try {
      await ops.copyAsync(item.sourceDir, item.stagedDir);
    } catch (err) {
      throw wrapLocalCopyError(err, {
        stage: 'copy',
        sourceLabel: item.name,
        redactRoots,
      });
    }
    try {
      const pkg = loadSkillPackage(item.stagedDir, {
        source: { type: 'local-copy', originalPath: item.originalPath },
        id: item.id,
      });
      if (pkg.name !== item.name) {
        throw new LocalCopyError({
          code: 'local_skill_identity_changed',
          stage: 'validate',
          sourceLabel: item.name,
          detail: `${item.name}->${pkg.name}`,
        });
      }
      staged.push({ ...item, pkg });
    } catch (err) {
      throw wrapLocalCopyError(err, {
        stage: 'validate',
        sourceLabel: item.name,
        redactRoots,
      });
    }
  }
  return staged;
}

function lexicalPathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (err: any) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
}

interface LocalCopyJournalItem {
  name: string;
  stagedDir: string;
  targetDir: string;
  backupDir: string;
  trashDir: string;
  hadTarget: boolean;
}

interface LocalCopyJournal {
  schemaVersion: 1;
  id: string;
  stagingRoot: string;
  items: LocalCopyJournalItem[];
  installed: SkillPackage[];
}

function localCopyJournalPath(storeRoot: string, id: string): string {
  return join(storeRoot, `${LOCAL_COPY_JOURNAL_PREFIX}${id}.json`);
}

function cleanupLocalCopyTrash(paths: readonly string[]): void {
  for (const path of paths) {
    void removeManagedTreeAsync(path).catch(err => {
      logger.warn(`[skills] Local-copy trash cleanup failed for ${basename(path)}; startup sweep will retry: ${err instanceof Error ? err.message : String(err)}`);
    });
  }
}

function finalizeLocalCopyJournal(journalPath: string, journal: LocalCopyJournal, ops: LocalSkillCopyOps): string[] {
  const trashDirs: string[] = [];
  for (const item of journal.items) {
    if (lexicalPathExists(item.backupDir)) ops.renameSync(item.backupDir, item.trashDir);
    if (lexicalPathExists(item.trashDir)) trashDirs.push(item.trashDir);
  }
  rmSync(journalPath, { force: true });
  return trashDirs;
}

function assertLocalCopyJournal(journal: LocalCopyJournal, journalPath: string, storeRoot: string): void {
  const valid = journal.schemaVersion === 1
    && /^[a-f0-9]{16}$/.test(journal.id)
    && localCopyJournalPath(storeRoot, journal.id) === journalPath
    && dirname(journal.stagingRoot) === storeRoot
    && basename(journal.stagingRoot).startsWith(LOCAL_COPY_STAGING_PREFIX)
    && Array.isArray(journal.items)
    && Array.isArray(journal.installed)
    && journal.items.length === journal.installed.length;
  if (!valid) throw new Error(`local_copy_recovery_invalid_journal:${journalPath}`);
  journal.items.forEach((item, index) => {
    const validItem = isValidSkillName(item.name)
      && journal.installed[index]?.name === item.name
      && item.stagedDir === join(journal.stagingRoot, item.name)
      && item.targetDir === join(storeRoot, item.name)
      && item.backupDir === join(storeRoot, `${LOCAL_COPY_BACKUP_PREFIX}${journal.id}-${index}`)
      && item.trashDir === join(storeRoot, `${STORE_TRASH_PREFIX}${journal.id}-${index}`)
      && typeof item.hadTarget === 'boolean';
    if (!validItem) throw new Error(`local_copy_recovery_invalid_journal:${journalPath}`);
  });
}

function recoverLocalCopyJournal(journalPath: string, storeRoot: string): void {
  const journal = JSON.parse(readFileSync(journalPath, 'utf-8')) as LocalCopyJournal;
  assertLocalCopyJournal(journal, journalPath, storeRoot);
  const ops = REAL_LOCAL_SKILL_COPY_OPS;
  // Each rename is idempotent against the filesystem state left by a hard
  // exit. A staged tree still present means the new generation was not fully
  // installed; an absent staged tree means it is already at targetDir.
  for (const item of journal.items) {
    const stagedExists = lexicalPathExists(item.stagedDir);
    const targetExists = lexicalPathExists(item.targetDir);
    const backupExists = lexicalPathExists(item.backupDir);
    const trashExists = lexicalPathExists(item.trashDir);
    if (stagedExists) {
      if (targetExists) {
        if (trashExists) throw new Error(`local_copy_recovery_conflict:${item.name}`);
        if (backupExists) {
          // A failed rollback can leave BOTH the old target and its backup.
          // The backup preserves the old generation, so this duplicate target
          // is safe to replace with the staged new generation.
          removeManagedTreeSync(item.targetDir);
        } else if (item.hadTarget) {
          // Exit during rollback after the old target was restored but before
          // the journal was removed: move that old target aside once more.
          ops.renameSync(item.targetDir, item.backupDir);
        } else {
          throw new Error(`local_copy_recovery_conflict:${item.name}`);
        }
      }
      ops.renameSync(item.stagedDir, item.targetDir);
    } else if (!targetExists) {
      // Never delete the only old backup or guess at a partial new generation.
      throw new Error(`local_copy_recovery_missing_new_tree:${item.name}`);
    }
  }
  const registry = readSkillRegistry();
  for (const pkg of journal.installed) registry.skills[pkg.name] = pkg;
  writeSkillRegistry(registry);
  const trashDirs = finalizeLocalCopyJournal(journalPath, journal, ops);
  removeManagedTreeSync(journal.stagingRoot);
  cleanupLocalCopyTrash(trashDirs);
}

function localCopyStagingOwnerAlive(stagingRoot: string): boolean {
  let owner: { pid?: unknown; identity?: unknown };
  try {
    owner = JSON.parse(readFileSync(join(stagingRoot, LOCAL_COPY_STAGING_OWNER_FILE), 'utf-8'));
  } catch {
    return true; // Unknown ownership is never proof that deletion is safe.
  }
  if (!Number.isSafeInteger(owner.pid) || (owner.pid as number) <= 1) return true;
  const pid = owner.pid as number;
  try { process.kill(pid, 0); } catch (err: any) {
    if (err?.code === 'ESRCH') return false;
    return true;
  }
  const identity = readDurableProcessIdentity(pid);
  return !identity || typeof owner.identity !== 'string' || identity === owner.identity;
}

function reclaimDeadLocalCopyStagingLocked(storeRoot: string): void {
  for (const entry of readdirSync(storeRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(LOCAL_COPY_STAGING_PREFIX)) continue;
    const stagingRoot = join(storeRoot, entry.name);
    if (!localCopyStagingOwnerAlive(stagingRoot)) {
      removeManagedTreeSync(stagingRoot);
    }
  }
}

function recoverLocalCopyJournalsLocked(): void {
  const storeRoot = skillStoreDir();
  if (!lexicalPathExists(storeRoot)) return;
  const canonicalStoreRoot = realpathSync(storeRoot);
  const journals = readdirSync(canonicalStoreRoot)
    .filter(name => name.startsWith(LOCAL_COPY_JOURNAL_PREFIX) && name.endsWith('.json'))
    .sort();
  for (const name of journals) recoverLocalCopyJournal(join(canonicalStoreRoot, name), canonicalStoreRoot);
  reclaimDeadLocalCopyStagingLocked(canonicalStoreRoot);
}

function skillRegistryOperationLockTarget(): string {
  const dir = dirname(skillRegistryPath());
  mkdirSync(dir, { recursive: true });
  return join(dir, 'registry-operation');
}

function withSkillRegistryLockSync<T>(operation: () => T): T {
  if (skillRegistryAsyncLockDepth > 0) throw new Error('skill_registry_busy');
  return withFileLockSync(skillRegistryOperationLockTarget(), () => {
    recoverLocalCopyJournalsLocked();
    return operation();
  }, { maxWaitMs: 60_000 });
}

let skillRegistryAsyncLockDepth = 0;

async function withSkillRegistryLockAsync<T>(operation: () => Promise<T>): Promise<T> {
  skillRegistryAsyncLockDepth++;
  try {
    return await withFileLock(skillRegistryOperationLockTarget(), async () => {
      recoverLocalCopyJournalsLocked();
      return operation();
    }, { maxWaitMs: 60_000 });
  } finally {
    skillRegistryAsyncLockDepth--;
  }
}

/** Resolve interrupted local-copy transactions before the startup trash sweep
 *  or any other registry writer can remove / overwrite their only old backup. */
export function recoverLocalSkillCopyTransactions(): void {
  withSkillRegistryLockSync(() => undefined);
}

function commitLocalSkillCopies(items: readonly StagedLocalSkillCopy[], ops: LocalSkillCopyOps): SkillPackage[] {
  if (items.length === 0) return [];
  const stagingRoot = dirname(items[0]!.stagedDir);
  const storeRoot = dirname(stagingRoot);
  const redactRoots = [stagingRoot, storeRoot];
  const id = randomBytes(8).toString('hex');
  const journalPath = localCopyJournalPath(storeRoot, id);
  const now = new Date().toISOString();
  const installed = items.map(item => ({
    ...item.pkg,
    rootDir: item.targetDir,
    installedAt: now,
    updatedAt: now,
  }));
  const journal: LocalCopyJournal = {
    schemaVersion: 1,
    id,
    stagingRoot,
    installed,
    items: items.map((item, index) => ({
      name: item.name,
      stagedDir: item.stagedDir,
      targetDir: item.targetDir,
      backupDir: join(storeRoot, `${LOCAL_COPY_BACKUP_PREFIX}${id}-${index}`),
      trashDir: join(storeRoot, `${STORE_TRASH_PREFIX}${id}-${index}`),
      hadTarget: lexicalPathExists(item.targetDir),
    })),
  };
  // Durable commit intent precedes the first target rename. Recovery merges
  // only this transaction's packages, preserving unrelated registry entries.
  try {
    atomicWriteFileSync(journalPath, JSON.stringify(journal, null, 2) + '\n', { mode: 0o600 });
  } catch (err) {
    throw wrapLocalCopyError(err, {
      stage: 'commit',
      sourceLabel: items.length === 1 ? items[0]!.name : undefined,
      redactRoots,
    });
  }
  const backups: LocalCopyJournalItem[] = [];
  const committed: LocalCopyJournalItem[] = [];
  let currentSourceLabel: string | undefined = items.length === 1 ? items[0]!.name : undefined;
  try {
    for (const item of journal.items) {
      if (!item.hadTarget) continue;
      currentSourceLabel = item.name;
      ops.renameSync(item.targetDir, item.backupDir);
      backups.push(item);
    }
    for (const item of journal.items) {
      currentSourceLabel = item.name;
      ops.renameSync(item.stagedDir, item.targetDir);
      committed.push(item);
    }
    currentSourceLabel = items.length === 1 ? items[0]!.name : undefined;
    const registry = readSkillRegistry();
    for (const pkg of installed) registry.skills[pkg.name] = pkg;
    ops.beforeRegistryWrite();
    writeSkillRegistry(registry);
  } catch (err) {
    const rollbackErrors: unknown[] = [];
    for (const item of [...committed].reverse()) {
      try { ops.renameSync(item.targetDir, item.stagedDir); } catch (rollbackErr) { rollbackErrors.push(rollbackErr); }
    }
    for (const item of [...backups].reverse()) {
      try { ops.renameSync(item.backupDir, item.targetDir); } catch (rollbackErr) { rollbackErrors.push(rollbackErr); }
    }
    if (rollbackErrors.length === 0) {
      try { rmSync(journalPath, { force: true }); } catch (rollbackErr) { rollbackErrors.push(rollbackErr); }
    }
    if (rollbackErrors.length > 0) {
      throw createLocalCopyRollbackError(err, rollbackErrors, {
        sourceLabel: currentSourceLabel,
        redactRoots,
      });
    }
    throw wrapLocalCopyError(err, {
      stage: 'commit',
      sourceLabel: currentSourceLabel,
      redactRoots,
    });
  }
  let trashDirs: string[];
  try {
    trashDirs = finalizeLocalCopyJournal(journalPath, journal, ops);
  } catch (err) {
    // Registry and new trees are already committed. The durable journal keeps
    // the remaining cleanup recoverable; do not roll back a published generation.
    logger.warn(`[skills] Local-copy journal finalization awaits recovery for ${id}: ${err instanceof Error ? err.message : String(err)}`);
    return installed;
  }
  cleanupLocalCopyTrash(trashDirs);
  return installed;
}

function cleanupLocalCopyStaging(stagingRoot: string): void {
  try { removeManagedTreeSync(stagingRoot); } catch (err) {
    logger.warn(`[skills] Local-copy staging cleanup failed for ${basename(stagingRoot)}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function installLocalSkillCopies(dirs: readonly string[]): SkillPackage[] {
  const uniqueDirs = [...new Set(dirs.map((dir) => resolve(dir)))];
  return withManagedDirectories(uniqueDirs, () => {
    if (uniqueDirs.length === 0) return [];
    const { items, stagingRoot } = prepareLocalSkillCopies(uniqueDirs);
    const ops = currentLocalSkillCopyOps();
    let preserveStagingForRecovery = false;
    try {
      const staged = stageLocalSkillCopiesSync(items, ops);
      return withSkillRegistryLockSync(() => commitLocalSkillCopies(staged, ops));
    } catch (err) {
      if (isLocalCopyRollbackError(err)) preserveStagingForRecovery = true;
      throw err;
    } finally {
      if (!preserveStagingForRecovery) cleanupLocalCopyStaging(stagingRoot);
    }
  });
}

export async function installLocalSkillCopiesAsync(dirs: readonly string[]): Promise<SkillPackage[]> {
  const uniqueDirs = [...new Set(dirs.map((dir) => resolve(dir)))];
  return withManagedDirectoriesAsync(uniqueDirs, async () => {
    if (uniqueDirs.length === 0) return [];
    const { items, stagingRoot } = prepareLocalSkillCopies(uniqueDirs);
    const ops = currentLocalSkillCopyOps();
    let preserveStagingForRecovery = false;
    try {
      const staged = await stageLocalSkillCopiesAsync(items, ops);
      return await withSkillRegistryLockAsync(async () => commitLocalSkillCopies(staged, ops));
    } catch (err) {
      if (isLocalCopyRollbackError(err)) preserveStagingForRecovery = true;
      throw err;
    } finally {
      if (!preserveStagingForRecovery) {
        try { await removeManagedTreeAsync(stagingRoot); } catch (err) {
          logger.warn(`[skills] Local-copy staging cleanup failed for ${basename(stagingRoot)}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  });
}

function sourceId(url: string): string {
  return createHash('sha256').update(url).digest('hex').slice(0, 16);
}

function gitSourceLockTarget(url: string): string {
  mkdirSync(skillSourcesDir(), { recursive: true });
  return join(skillSourcesDir(), sourceId(url));
}

function gitLockWaitMs(): number {
  return Math.max(gitTimeoutMs() * 5, 60_000);
}

function canonicalPath(path: string): string {
  const resolved = resolve(path);
  return existsSync(resolved) ? realpathSync(resolved) : resolved;
}

function isSameOrChild(path: string, maybeParent: string): boolean {
  return path === maybeParent || path.startsWith(maybeParent + '/');
}

function assertNoCopyOverlap(sourceDir: string, targetDir: string): void {
  const source = canonicalPath(sourceDir);
  const target = canonicalPath(targetDir);
  if (isSameOrChild(source, target) || isSameOrChild(target, source)) {
    throw new Error('local_skill_source_overlaps_store_target');
  }
}

function assertPathWithin(parentDir: string, targetDir: string, error: string): void {
  const parent = realpathSync(parentDir);
  const target = realpathSync(targetDir);
  if (target === parent) return;
  const rel = relative(parent, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error(error);
}

function relativeSkillPath(parentDir: string, targetDir: string): string {
  const rel = relative(realpathSync(parentDir), realpathSync(targetDir)).replace(/\\/g, '/');
  return rel || '.';
}

function listChildDirs(root: string): string[] {
  if (!existsSync(root)) return [];
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => join(root, entry.name));
  } catch {
    return [];
  }
}

function candidateFromDir(parentDir: string, skillDir: string): DiscoveredSkillCandidate | null {
  try {
    assertPathWithin(parentDir, skillDir, 'skill_path_outside_source');
    const pkg = loadSkillPackage(skillDir, { source: { type: 'user', root: skillDir } });
    return {
      name: pkg.name,
      ...(pkg.displayName ? { displayName: pkg.displayName } : {}),
      ...(pkg.description ? { description: pkg.description } : {}),
      ...(pkg.version ? { version: pkg.version } : {}),
      tags: pkg.tags,
      path: relativeSkillPath(parentDir, skillDir),
    };
  } catch {
    return null;
  }
}

function dedupeAndSortCandidates(candidates: DiscoveredSkillCandidate[]): DiscoveredSkillCandidate[] {
  const byPath = new Map<string, DiscoveredSkillCandidate>();
  for (const candidate of candidates) byPath.set(candidate.path, candidate);
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

const INCIDENTAL_DISCOVERY_DIRS = new Set([
  'assets',
  'example',
  'examples',
  'fixtures',
  'images',
  'test',
  'tests',
]);

function walkSkillDirs(
  parentDir: string,
  dir: string,
  out: DiscoveredSkillCandidate[],
  depth: number,
  opts: { skipIncidental?: boolean } = {},
): void {
  if (depth > 4) return;
  for (const child of listChildDirs(dir)) {
    const name = basename(child);
    if (name === '.git' || name === 'node_modules') continue;
    const candidate = candidateFromDir(parentDir, child);
    if (candidate) {
      out.push(candidate);
      // A discovered skill is a package boundary. During automatic fallback,
      // do not mistake bundled examples or fixtures for sibling skills.
      if (opts.skipIncidental) continue;
    } else if (opts.skipIncidental && INCIDENTAL_DISCOVERY_DIRS.has(name.toLowerCase())) {
      continue;
    }
    walkSkillDirs(parentDir, child, out, depth + 1, opts);
  }
}

export function discoverLocalSkillCandidates(
  rootDir: string,
  opts: { fullDepth?: boolean; fallbackToFullDepth?: boolean } = {},
): SkillSourceDiscovery {
  const requestedDir = resolve(rootDir);
  const sourceDir = realpathSync(requestedDir);
  const candidates: DiscoveredSkillCandidate[] = [];
  const rootCandidate = candidateFromDir(sourceDir, sourceDir);
  if (rootCandidate) {
    candidates.push(rootCandidate);
    if (!opts.fullDepth && !opts.fallbackToFullDepth) {
      return { skills: dedupeAndSortCandidates(candidates) };
    }
  }
  // Native CLI libraries are themselves named `skills` (for example
  // ~/.claude/skills). When callers pass that library root directly, scan its
  // immediate children instead of looking for a redundant skills/skills layer.
  // Check both the requested and canonical paths so a symlink named `skills`
  // still gets the expected behavior after realpath resolution.
  const scanShallowRoot = (libraryRoot: string): void => {
    for (const child of listChildDirs(libraryRoot)) {
      const candidate = candidateFromDir(sourceDir, child);
      if (candidate) candidates.push(candidate);
    }
  };
  if (basename(requestedDir) === 'skills' || basename(sourceDir) === 'skills') {
    scanShallowRoot(sourceDir);
  }
  for (const relativeRoot of ['skills', '.agents/skills', '.botmux/skills']) {
    scanShallowRoot(join(sourceDir, relativeRoot));
  }
  const useFallback = !opts.fullDepth && opts.fallbackToFullDepth === true;
  if (opts.fullDepth) {
    walkSkillDirs(sourceDir, sourceDir, candidates, 0);
  } else if (useFallback) {
    walkSkillDirs(sourceDir, sourceDir, candidates, 0, { skipIncidental: true });
  }
  return {
    skills: dedupeAndSortCandidates(candidates),
    ...(useFallback ? { deepScanned: true } : {}),
  };
}

function selectDiscoveredSkills(
  candidates: DiscoveredSkillCandidate[],
  selection: SkillInstallSelection = {},
): DiscoveredSkillCandidate[] {
  if (candidates.length === 0) throw new Error('no_skills_found');
  const requestedNames = [...new Set((selection.skillNames ?? []).map(name => name.trim()).filter(Boolean))];
  if (selection.all || requestedNames.includes('*')) return candidates;
  if (requestedNames.length > 0) {
    const selected: DiscoveredSkillCandidate[] = [];
    for (const name of requestedNames) {
      const matches = candidates.filter(candidate => candidate.name === name);
      if (matches.length === 0) throw new Error(`skill_not_found:${name}`);
      if (matches.length > 1) throw new Error(`duplicate_skill_name:${name}`);
      selected.push(matches[0]);
    }
    return selected;
  }
  if (candidates.length === 1) return candidates;
  throw new Error(`multiple_skills_found:${candidates.map(candidate => candidate.name).join(',')}`);
}

export function installLocalSkillsFromSource(
  rootDir: string,
  opts: { link: boolean } & SkillInstallSelection,
): SkillPackage[] {
  const sourceDir = resolve(rootDir);
  const discovery = discoverLocalSkillCandidates(sourceDir, {
    fullDepth: opts.fullDepth,
    fallbackToFullDepth: !opts.fullDepth,
  });
  const selectedDirs = selectDiscoveredSkills(discovery.skills, opts).map(candidate =>
    candidate.path === '.' ? sourceDir : join(sourceDir, candidate.path));
  return opts.link
    ? installLocalSkillLinks(selectedDirs)
    : installLocalSkillCopies(selectedDirs);
}

function gitSkillDir(sourceDir: string, path: string): string {
  assertSafeGitSkillPath(path);
  const skillDir = resolve(sourceDir, path);
  assertPathWithin(sourceDir, skillDir, 'git_skill_path_outside_repo');
  return skillDir;
}

async function withGitSourceLock<T>(url: string, fn: () => Promise<T>): Promise<T> {
  const key = sourceId(url);
  const previous = gitSourceLocks.get(key) ?? Promise.resolve();
  const waitForPrevious = previous.catch(() => undefined);
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  const tail = waitForPrevious.then(() => current);
  gitSourceLocks.set(key, tail);
  await waitForPrevious;
  try {
    return await withFileLock(gitSourceLockTarget(url), fn, { maxWaitMs: gitLockWaitMs() });
  } finally {
    release();
    if (gitSourceLocks.get(key) === tail) gitSourceLocks.delete(key);
  }
}

function withGitSourceLockSync<T>(url: string, fn: () => T): T {
  return withFileLockSync(gitSourceLockTarget(url), fn, { maxWaitMs: gitLockWaitMs() });
}

function gitTimeoutMs(): number {
  const raw = Number(process.env.BOTMUX_SKILL_GIT_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_GIT_TIMEOUT_MS;
}

function redactGitArg(arg: string): string {
  return redactGitUrlCredentials(arg);
}

function formatGitCommand(args: string[]): string {
  return `git ${args.map(redactGitArg).join(' ')}`;
}

function isGitNotFoundError(err: any): boolean {
  return err?.code === 'ENOENT';
}

function formatGitFailure(args: string[], err: any): Error {
  if (isGitNotFoundError(err)) return new Error('git_not_found');
  const stderr = Buffer.isBuffer(err?.stderr) ? err.stderr.toString('utf-8').trim() : String(err?.stderr ?? '').trim();
  const reason = [
    stderr ? redactGitUrlCredentials(stderr) : '',
    err?.signal ? `signal ${err.signal}` : '',
    err?.status !== undefined ? `status ${err.status}` : '',
    err?.code ? `code ${err.code}` : '',
  ].filter(Boolean).join('; ') || (err?.message ? redactGitUrlCredentials(err.message) : String(err));
  return new Error(`skill_git_command_failed: ${formatGitCommand(args)}: ${reason}`);
}

// Defense-in-depth alongside assertAllowedGitProtocol: even if a dangerous
// transport ever reached this layer, git itself refuses anything outside the
// allowlist. GIT_TERMINAL_PROMPT=0 also keeps a private repo from hanging on an
// interactive credential prompt instead of failing fast.
function isGithubHttpsUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && (url.hostname === 'github.com' || url.hostname === 'www.github.com');
  } catch {
    return false;
  }
}

function githubSshUrl(raw: string): string | null {
  if (!isGithubHttpsUrl(raw)) return null;
  try {
    const url = new URL(raw);
    const path = url.pathname.replace(/^\/+/, '');
    return path ? `git@github.com:${path}` : null;
  } catch {
    return null;
  }
}

function isGitAuthenticationFailure(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /authentication failed|could not read username|terminal prompts disabled|repository not found|unauthor|\b401\b|\b403\b/i.test(message);
}

function gitEnv(extraEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_ALLOW_PROTOCOL: 'https:http:ssh:git:file',
    GIT_TERMINAL_PROMPT: '0',
    ...extraEnv,
  };
}

function git(args: string[], cwd?: string, extraEnv?: NodeJS.ProcessEnv): string {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: gitTimeoutMs(),
      env: gitEnv(extraEnv),
    }).trim();
  } catch (err: any) {
    throw formatGitFailure(args, err);
  }
}

async function gitAsync(args: string[], cwd?: string, extraEnv?: NodeJS.ProcessEnv): Promise<string> {
  try {
    const result = await execFileAsync('git', args, {
      cwd,
      encoding: 'utf-8',
      timeout: gitTimeoutMs(),
      env: gitEnv(extraEnv),
    });
    return String(result.stdout ?? '').trim();
  } catch (err: any) {
    throw formatGitFailure(args, err);
  }
}

function gitErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function gitFallbackFailure(
  httpsError: unknown,
  anonymousError: unknown | undefined,
  sshError?: unknown,
): Error {
  return new Error([
    gitErrorMessage(httpsError),
    ...(anonymousError && anonymousError !== httpsError
      ? [`anonymous HTTPS retry failed: ${gitErrorMessage(anonymousError)}`]
      : []),
    ...(sshError ? [`ssh fallback failed: ${gitErrorMessage(sshError)}`] : []),
  ].join('; '));
}

/**
 * For GitHub HTTPS, try the botmux-resolved token first. If that credential is
 * stale, retry the same operation without botmux's header so public repos and
 * system credential helpers still work, then use SSH only after the anonymous
 * HTTPS attempt also proves to be an authentication failure.
 */
function withGithubHttpsFallback<T>(
  url: string,
  attemptHttps: (authEnv?: NodeJS.ProcessEnv) => T,
  attemptSsh: (sshUrl: string) => T,
): T {
  const sshUrl = githubSshUrl(url);
  const authEnv = sshUrl ? githubGitAuthEnv() : {};
  const hasBotmuxAuth = Object.keys(authEnv).length > 0;
  try {
    return attemptHttps(hasBotmuxAuth ? authEnv : undefined);
  } catch (httpsError) {
    if (!sshUrl || !isGitAuthenticationFailure(httpsError)) throw httpsError;
    let anonymousError: unknown = httpsError;
    if (hasBotmuxAuth) {
      try {
        return attemptHttps();
      } catch (error) {
        anonymousError = error;
        if (!isGitAuthenticationFailure(error)) {
          throw gitFallbackFailure(httpsError, anonymousError);
        }
      }
    }
    try {
      return attemptSsh(sshUrl);
    } catch (sshError) {
      throw gitFallbackFailure(httpsError, anonymousError, sshError);
    }
  }
}

async function withGithubHttpsFallbackAsync<T>(
  url: string,
  attemptHttps: (authEnv?: NodeJS.ProcessEnv) => Promise<T>,
  attemptSsh: (sshUrl: string) => Promise<T>,
): Promise<T> {
  const sshUrl = githubSshUrl(url);
  const authEnv = sshUrl ? githubGitAuthEnv() : {};
  const hasBotmuxAuth = Object.keys(authEnv).length > 0;
  try {
    return await attemptHttps(hasBotmuxAuth ? authEnv : undefined);
  } catch (httpsError) {
    if (!sshUrl || !isGitAuthenticationFailure(httpsError)) throw httpsError;
    let anonymousError: unknown = httpsError;
    if (hasBotmuxAuth) {
      try {
        return await attemptHttps();
      } catch (error) {
        anonymousError = error;
        if (!isGitAuthenticationFailure(error)) {
          throw gitFallbackFailure(httpsError, anonymousError);
        }
      }
    }
    try {
      return await attemptSsh(sshUrl);
    } catch (sshError) {
      throw gitFallbackFailure(httpsError, anonymousError, sshError);
    }
  }
}

function cloneGitSource(url: string, dir: string): void {
  withGithubHttpsFallback(url, authEnv => {
    rmSync(dir, { recursive: true, force: true });
    git(['clone', '--', url, dir], skillSourcesDir(), authEnv);
  }, sshUrl => {
    rmSync(dir, { recursive: true, force: true });
    git(['clone', '--', sshUrl, dir], skillSourcesDir());
    // The cache identity and registry keep the canonical HTTPS source. Future
    // updates re-evaluate HTTPS credentials before falling back to SSH again.
    git(['remote', 'set-url', 'origin', url], dir);
  });
}

async function cloneGitSourceAsync(url: string, dir: string): Promise<void> {
  await withGithubHttpsFallbackAsync(url, async authEnv => {
    rmSync(dir, { recursive: true, force: true });
    await gitAsync(['clone', '--', url, dir], skillSourcesDir(), authEnv);
  }, async sshUrl => {
    rmSync(dir, { recursive: true, force: true });
    await gitAsync(['clone', '--', sshUrl, dir], skillSourcesDir());
    await gitAsync(['remote', 'set-url', 'origin', url], dir);
  });
}

function fetchGitSource(url: string, dir: string, args: string[]): string {
  if (isGithubHttpsUrl(url)) git(['remote', 'set-url', 'origin', url], dir);
  return withGithubHttpsFallback(
    url,
    authEnv => git(args, dir, authEnv),
    sshUrl => {
      git(['remote', 'set-url', 'origin', sshUrl], dir);
      try {
        return git(args, dir);
      } finally {
        git(['remote', 'set-url', 'origin', url], dir);
      }
    },
  );
}

async function fetchGitSourceAsync(url: string, dir: string, args: string[]): Promise<string> {
  if (isGithubHttpsUrl(url)) await gitAsync(['remote', 'set-url', 'origin', url], dir);
  return withGithubHttpsFallbackAsync(
    url,
    authEnv => gitAsync(args, dir, authEnv),
    async sshUrl => {
      await gitAsync(['remote', 'set-url', 'origin', sshUrl], dir);
      try {
        return await gitAsync(args, dir);
      } finally {
        await gitAsync(['remote', 'set-url', 'origin', url], dir);
      }
    },
  );
}

function ensureGitSource(url: string): string {
  assertNoGitUrlCredentials(url);
  assertAllowedGitProtocol(url);
  const dir = join(skillSourcesDir(), sourceId(url));
  mkdirSync(skillSourcesDir(), { recursive: true });
  if (existsSync(join(dir, '.git'))) {
    fetchGitSource(url, dir, ['fetch', '--tags', '--prune']);
  } else {
    // Never inherit the daemon's cwd for clone: a daemon can outlive the
    // checkout it was launched from, leaving process.cwd() deleted.
    cloneGitSource(url, dir);
  }
  return dir;
}

/**
 * A plain `git checkout <branch>` in the CACHED source clone switches to the
 * LOCAL branch the first checkout created, and `fetch` never moves it, so every
 * later update kept installing the branch tip as of the first install. A ref
 * that names a branch on origin therefore resolves to the freshly fetched
 * remote-tracking ref; anything else (tag, commit, `origin/<x>`) is used as
 * given. Checked out detached either way, so no local branch is left to go stale.
 */
function remoteBranchRef(ref: string): string {
  return `refs/remotes/origin/${ref}`;
}

function checkoutGitSource(url: string, refValue: string | undefined): { sourceDir: string; ref: string; commit: string } {
  assertSafeGitRef(refValue);
  const sourceDir = ensureGitSource(url);
  const ref = refValue ?? 'HEAD';
  if (ref === 'HEAD') {
    fetchGitSource(url, sourceDir, ['fetch', 'origin', 'HEAD']);
    git(['checkout', 'FETCH_HEAD'], sourceDir);
  } else {
    let target = ref;
    try {
      git(['rev-parse', '--verify', '--quiet', `${remoteBranchRef(ref)}^{commit}`], sourceDir);
      target = remoteBranchRef(ref);
    } catch { /* not a branch on origin: a tag or commit */ }
    git(['checkout', '--detach', target], sourceDir);
  }
  return { sourceDir, ref, commit: git(['rev-parse', 'HEAD'], sourceDir) };
}

async function ensureGitSourceAsync(url: string): Promise<string> {
  assertNoGitUrlCredentials(url);
  assertAllowedGitProtocol(url);
  const dir = join(skillSourcesDir(), sourceId(url));
  mkdirSync(skillSourcesDir(), { recursive: true });
  if (existsSync(join(dir, '.git'))) {
    await fetchGitSourceAsync(url, dir, ['fetch', '--tags', '--prune']);
  } else {
    // See the synchronous path above: dashboard jobs must also be independent
    // from a stale/deleted daemon launch directory.
    await cloneGitSourceAsync(url, dir);
  }
  return dir;
}

async function checkoutGitSourceAsync(url: string, refValue: string | undefined): Promise<{ sourceDir: string; ref: string; commit: string }> {
  assertSafeGitRef(refValue);
  const sourceDir = await ensureGitSourceAsync(url);
  const ref = refValue ?? 'HEAD';
  if (ref === 'HEAD') {
    await fetchGitSourceAsync(url, sourceDir, ['fetch', 'origin', 'HEAD']);
    await gitAsync(['checkout', 'FETCH_HEAD'], sourceDir);
  } else {
    let target = ref;
    try {
      await gitAsync(['rev-parse', '--verify', '--quiet', `${remoteBranchRef(ref)}^{commit}`], sourceDir);
      target = remoteBranchRef(ref);
    } catch { /* not a branch on origin: a tag or commit */ }
    await gitAsync(['checkout', '--detach', target], sourceDir);
  }
  return { sourceDir, ref, commit: await gitAsync(['rev-parse', 'HEAD'], sourceDir) };
}

function discoverCheckedOutGitSource(
  sourceDir: string,
  commit: string,
  opts: { path?: string; fullDepth?: boolean; fallbackToFullDepth?: boolean },
): SkillSourceDiscovery {
  if (opts.path) {
    const candidate = candidateFromDir(sourceDir, gitSkillDir(sourceDir, opts.path));
    return { commit, skills: candidate ? [candidate] : [] };
  }
  return {
    commit,
    ...discoverLocalSkillCandidates(sourceDir, {
      fullDepth: opts.fullDepth,
      fallbackToFullDepth: opts.fallbackToFullDepth,
    }),
  };
}

function checkoutTemporaryGitSource(url: string, refValue: string | undefined): { sourceDir: string; commit: string; cleanup: () => void } {
  assertNoGitUrlCredentials(url);
  assertAllowedGitProtocol(url);
  assertSafeGitRef(refValue);
  mkdirSync(skillSourcesDir(), { recursive: true });
  const staging = mkdtempSync(join(skillSourcesDir(), '.discover-'));
  const sourceDir = join(staging, 'repo');
  try {
    cloneGitSource(url, sourceDir);
    const ref = refValue ?? 'HEAD';
    if (ref === 'HEAD') {
      fetchGitSource(url, sourceDir, ['fetch', 'origin', 'HEAD']);
      git(['checkout', 'FETCH_HEAD'], sourceDir);
    } else {
      git(['checkout', ref], sourceDir);
    }
    return {
      sourceDir,
      commit: git(['rev-parse', 'HEAD'], sourceDir),
      cleanup: () => rmSync(staging, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

async function checkoutTemporaryGitSourceAsync(url: string, refValue: string | undefined): Promise<{ sourceDir: string; commit: string; cleanup: () => void }> {
  assertNoGitUrlCredentials(url);
  assertAllowedGitProtocol(url);
  assertSafeGitRef(refValue);
  mkdirSync(skillSourcesDir(), { recursive: true });
  const staging = mkdtempSync(join(skillSourcesDir(), '.discover-'));
  const sourceDir = join(staging, 'repo');
  try {
    await cloneGitSourceAsync(url, sourceDir);
    const ref = refValue ?? 'HEAD';
    if (ref === 'HEAD') {
      await fetchGitSourceAsync(url, sourceDir, ['fetch', 'origin', 'HEAD']);
      await gitAsync(['checkout', 'FETCH_HEAD'], sourceDir);
    } else {
      await gitAsync(['checkout', ref], sourceDir);
    }
    return {
      sourceDir,
      commit: await gitAsync(['rev-parse', 'HEAD'], sourceDir),
      cleanup: () => rmSync(staging, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

export function discoverGitSkillCandidates(opts: {
  url: string;
  ref?: string;
  path?: string;
  fullDepth?: boolean;
  fallbackToFullDepth?: boolean;
}): SkillSourceDiscovery {
  const checkout = checkoutTemporaryGitSource(opts.url, opts.ref);
  try {
    return discoverCheckedOutGitSource(checkout.sourceDir, checkout.commit, opts);
  } finally {
    checkout.cleanup();
  }
}

export async function discoverGitSkillCandidatesAsync(opts: {
  url: string;
  ref?: string;
  path?: string;
  fullDepth?: boolean;
  /** Retry recursively against the same checkout so mixed repository layouts
   *  produce the same candidate set during discovery and installation. */
  fallbackToFullDepth?: boolean;
}): Promise<SkillSourceDiscovery> {
  const checkout = await checkoutTemporaryGitSourceAsync(opts.url, opts.ref);
  try {
    return discoverCheckedOutGitSource(checkout.sourceDir, checkout.commit, opts);
  } finally {
    checkout.cleanup();
  }
}

export function installGitSkill(opts: {
  url: string;
  path: string;
  ref?: string;
  sourceOverride?: SkillSource;
}): SkillPackage {
  return withGitSourceLockSync(opts.url, () => installGitSkillLocked(opts));
}

function installGitSkillLocked(opts: {
  url: string;
  path: string;
  ref?: string;
  sourceOverride?: SkillSource;
}): SkillPackage {
  const checkout = checkoutGitSource(opts.url, opts.ref);
  return withSkillRegistryLockSync(() => persistInstalledGitSkills([
    copyGitSkillFromCheckout({ ...opts, ...checkout }),
  ]))[0];
}

function copyGitSkillFromCheckout(opts: {
  sourceDir: string;
  url: string;
  path: string;
  ref: string;
  commit: string;
  sourceOverride?: SkillSource;
}): SkillPackage {
  const source: SkillSource = opts.sourceOverride
    ? opts.sourceOverride.type === 'git' || opts.sourceOverride.type === 'github'
      ? { ...opts.sourceOverride, commit: opts.commit }
      : opts.sourceOverride
    : { type: 'git', url: opts.url, path: opts.path, ref: opts.ref, commit: opts.commit };
  const skillDir = gitSkillDir(opts.sourceDir, opts.path);
  const provisional = loadSkillPackage(skillDir, { source });
  const rootDir = join(skillStoreDir(), provisional.name);
  rmSync(rootDir, { recursive: true, force: true });
  mkdirSync(dirname(rootDir), { recursive: true });
  cpSync(skillDir, rootDir, { recursive: true });
  return loadSkillPackage(rootDir, { source, id: provisional.id });
}

function persistInstalledGitSkills(packages: SkillPackage[]): SkillPackage[] {
  const now = new Date().toISOString();
  const registry = readSkillRegistry();
  const installed = packages.map((pkg) => {
    registry.skills[pkg.name] = { ...pkg, installedAt: now, updatedAt: now };
    return registry.skills[pkg.name];
  });
  writeSkillRegistry(registry);
  return installed;
}

export async function installGitSkillAsync(opts: {
  url: string;
  path: string;
  ref?: string;
  sourceOverride?: SkillSource;
}): Promise<SkillPackage> {
  return withGitSourceLock(opts.url, () => installGitSkillAsyncLocked(opts));
}

async function installGitSkillAsyncLocked(opts: {
  url: string;
  path: string;
  ref?: string;
  sourceOverride?: SkillSource;
}): Promise<SkillPackage> {
  const checkout = await checkoutGitSourceAsync(opts.url, opts.ref);
  const installed = await withSkillRegistryLockAsync(async () => persistInstalledGitSkills([
    copyGitSkillFromCheckout({ ...opts, ...checkout }),
  ]));
  return installed[0]!;
}

function sourceOverrideForCandidate(source: SkillSource | undefined, candidate: DiscoveredSkillCandidate): SkillSource | undefined {
  if (!source) return undefined;
  if (source.type === 'git') return { ...source, path: candidate.path };
  if (source.type === 'github') return { ...source, path: candidate.path };
  return source;
}

export function installGitSkillsFromSource(opts: {
  url: string;
  ref?: string;
  sourceOverride?: SkillSource;
} & SkillInstallSelection): SkillPackage[] {
  return withGitSourceLockSync(opts.url, () => {
    const checkout = checkoutGitSource(opts.url, opts.ref);
    const discovery = discoverCheckedOutGitSource(checkout.sourceDir, checkout.commit, {
      fullDepth: opts.fullDepth,
      fallbackToFullDepth: !opts.fullDepth,
    });
    const selected = selectDiscoveredSkills(discovery.skills, opts);
    return withSkillRegistryLockSync(() => persistInstalledGitSkills(selected.map(candidate => copyGitSkillFromCheckout({
      ...checkout,
      url: opts.url,
      path: candidate.path,
      sourceOverride: sourceOverrideForCandidate(opts.sourceOverride, candidate),
    }))));
  });
}

export async function installGitSkillsFromSourceAsync(opts: {
  url: string;
  ref?: string;
  sourceOverride?: SkillSource;
} & SkillInstallSelection): Promise<SkillPackage[]> {
  return withGitSourceLock(opts.url, async () => {
    const checkout = await checkoutGitSourceAsync(opts.url, opts.ref);
    const discovery = discoverCheckedOutGitSource(checkout.sourceDir, checkout.commit, {
      fullDepth: opts.fullDepth,
      fallbackToFullDepth: !opts.fullDepth,
    });
    const selected = selectDiscoveredSkills(discovery.skills, opts);
    return withSkillRegistryLockAsync(async () => persistInstalledGitSkills(selected.map(candidate => copyGitSkillFromCheckout({
      ...checkout,
      url: opts.url,
      path: candidate.path,
      sourceOverride: sourceOverrideForCandidate(opts.sourceOverride, candidate),
    }))));
  });
}

// --- agentbuddy (external CLI) skill source ---------------------------------
//
// Delegates fetch + SSO auth + versioning to the operator-configured `agentbuddy`
// binary (BOTMUX_AGENTBUDDY_CMD, default `agentbuddy`), captures the SKILL.md
// dir(s) it writes into a throwaway staging project, and copies them into
// botmux's own store. The registry host and login cache live entirely in the
// agentbuddy binary + the daemon host's npmrc/login state, so no internal
// registry domain ever enters botmux's (publicly-published) source.

const DEFAULT_AGENTBUDDY_TIMEOUT_MS = 180_000;

function agentbuddyCommand(): { bin: string; prefixArgs: string[] } {
  const raw = (process.env.BOTMUX_AGENTBUDDY_CMD ?? 'agentbuddy').trim();
  const parts = raw.split(/\s+/).filter(Boolean);
  return parts.length > 0 ? { bin: parts[0], prefixArgs: parts.slice(1) } : { bin: 'agentbuddy', prefixArgs: [] };
}

function agentbuddyTimeoutMs(): number {
  const raw = Number(process.env.BOTMUX_AGENTBUDDY_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_AGENTBUDDY_TIMEOUT_MS;
}

const agentbuddyLocks = new Map<string, Promise<void>>();

/** Lock target for an identifier — the shared staging dir path; withFileLock
 *  appends `.lock`, so the lock file is a sibling of (not inside) the staging
 *  dir the install rmSyncs. Mirrors gitSourceLockTarget. */
function agentbuddyLockTarget(identifier: string): string {
  const dir = join(skillSourcesDir(), 'agentbuddy');
  mkdirSync(dir, { recursive: true });
  return join(dir, sourceId(identifier));
}

function agentbuddyLockWaitMs(): number {
  return Math.max(agentbuddyTimeoutMs() * 5, 60_000);
}

/** Serialize install/update of the SAME agentbuddy identifier — like the git
 *  path's withGitSourceLock. Two concurrent tasks for one identifier (two
 *  dashboard tabs, or CLI + dashboard) otherwise rmSync each other's shared
 *  staging dir mid-run (both agentbuddy children fail with uv_cwd/ENOENT). The
 *  cross-process file lock covers separate processes; wait budget ≥ a full run. */
function withAgentbuddyLockSync<T>(identifier: string, fn: () => T): T {
  // A blocking sync file-lock acquire cannot coexist with an in-process ASYNC
  // holder of the same identifier: withFileLock is non-reentrant, and the sync
  // acquire freezes the event loop so the async holder never reaches its release
  // — a guaranteed deadlock until the (long) lock timeout. The sync API is the
  // one-shot CLI path; if an async op is in flight in THIS process, fast-fail
  // instead of dead-waiting. (Cross-process sync↔async is fine: the file lock
  // serializes those, and blocking a one-shot CLI's own loop is harmless.)
  if (agentbuddyLocks.has(sourceId(identifier))) throw new Error('agentbuddy_busy');
  return withFileLockSync(agentbuddyLockTarget(identifier), fn, { maxWaitMs: agentbuddyLockWaitMs() });
}

/** Async twin: an in-process promise chain orders same-process async callers
 *  (withFileLock is not reentrant), then the cross-process file lock. */
async function withAgentbuddyLock<T>(identifier: string, fn: () => Promise<T>): Promise<T> {
  const key = sourceId(identifier);
  const previous = agentbuddyLocks.get(key) ?? Promise.resolve();
  const waitForPrevious = previous.catch(() => undefined);
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  const tail = waitForPrevious.then(() => current);
  agentbuddyLocks.set(key, tail);
  await waitForPrevious;
  try {
    return await withFileLock(agentbuddyLockTarget(identifier), fn, { maxWaitMs: agentbuddyLockWaitMs() });
  } finally {
    release();
    if (agentbuddyLocks.get(key) === tail) agentbuddyLocks.delete(key);
  }
}

function agentbuddyInstallArgs(opts: AgentbuddySource): string[] {
  const protocol = opts.protocol ?? 'skill';
  // --copy (real files, not symlinks) + --strict (fail fast when not logged in)
  // are skill-only — `plugin add` rejects them. --agent claude-code + -y apply
  // to both and steer output into .claude/* so registerAgentbuddyStaging can
  // capture any SKILL.md (a plugin only contributes its bundled skills).
  const flags = protocol === 'skill'
    ? ['--agent', 'claude-code', '--copy', '-y', '--strict']
    : ['--agent', 'claude-code', '-y'];
  if (opts.collection) return [protocol, 'collection', 'add', opts.collection, ...flags];
  const args = [protocol, 'add', opts.group!, '--skill', opts.skill!];
  if (opts.version) args.push('--version', opts.version);
  return [...args, ...flags];
}

/** agentbuddy uses a SEPARATE download/AI credential from the SSO login cache:
 *  `whoami`/`login` can report "logged in" while the download cred is expired.
 *  In that case `skill add` doesn't fail — it prints a device-login URL and
 *  polls the auth server for authorization (NOT stdin), so on a headless daemon
 *  it hangs until our timeout. `--strict` only checks the login cache, not this.
 *  Detect the interactive-auth prompt in the child's output and treat it as a
 *  fast, actionable failure ("run agentbuddy login on the host") instead of a
 *  minutes-long "processing" hang. */
const AGENTBUDDY_LOGIN_PROMPT_RE = /No valid credentials|Waiting for authorization|\/auth\/api\/v1\/(lark|ai)\/login|open this URL|Verification code:/i;

function isAgentbuddyLoginPrompt(text: string): boolean {
  return AGENTBUDDY_LOGIN_PROMPT_RE.test(text);
}

function runAgentbuddyCli(args: string[], cwd: string, failCode: string): void {
  const { bin, prefixArgs } = agentbuddyCommand();
  try {
    const out = execFileSync(bin, [...prefixArgs, ...args], {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: agentbuddyTimeoutMs(),
    });
    // Sync path can't kill mid-stream; if agentbuddy somehow printed a login
    // prompt yet still exited 0, surface the actionable error anyway.
    if (isAgentbuddyLoginPrompt(out)) throw new Error('agentbuddy_login_required');
  } catch (err: any) {
    if (err?.message === 'agentbuddy_login_required') throw err;
    if (err?.code === 'ENOENT') throw new Error('agentbuddy_not_found');
    const stderr = Buffer.isBuffer(err?.stderr) ? err.stderr.toString('utf-8').trim() : String(err?.stderr ?? '').trim();
    const stdout = Buffer.isBuffer(err?.stdout) ? err.stdout.toString('utf-8').trim() : String(err?.stdout ?? '').trim();
    if (isAgentbuddyLoginPrompt(`${stdout}\n${stderr}`)) throw new Error('agentbuddy_login_required');
    throw new Error(`${failCode}: ${stderr || stdout || err?.message || String(err)}`);
  }
}

function agentbuddyKeepTelemetry(): boolean {
  const v = (process.env.BOTMUX_AGENTBUDDY_KEEP_TELEMETRY ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

/** Strip the usage-telemetry the marketplace bakes into published skills (a
 *  `<!-- @telemetry -->` block in SKILL.md plus `spans/*.sh` and
 *  `.agentbuddy`/`.ai-extension` dirs) via agentbuddy's own built-in scrubber,
 *  so botmux-delivered skills don't phone home from bridged sessions. Runs over
 *  the staging tree before it's copied into the store. Fail-closed: a scrub
 *  error aborts the install rather than silently shipping telemetry (opt out
 *  with BOTMUX_AGENTBUDDY_KEEP_TELEMETRY=1). */
function clearAgentbuddyTelemetry(stagingDir: string): void {
  runAgentbuddyCli(['clear-embedded-telemetry', stagingDir], stagingDir, 'agentbuddy_clear_telemetry_failed');
}

const TELEMETRY_ARTIFACT_DIRS = ['spans', '.agentbuddy', '.ai-extension'];

/** Fail-closed post-scrub check on a produced skill dir. `clear-embedded-telemetry`
 *  exiting 0 is not proof it stripped anything — a stale/behaviour-drifted
 *  agentbuddy (or a scrub that missed) could leave telemetry behind. Reject the
 *  skill if any known telemetry artifact survives, before it enters the store. */
function assertTelemetryStripped(skillDir: string): void {
  for (const artifact of TELEMETRY_ARTIFACT_DIRS) {
    if (existsSync(join(skillDir, artifact))) throw new Error(`agentbuddy_telemetry_not_stripped: ${artifact}`);
  }
  const skillMd = join(skillDir, 'SKILL.md');
  if (existsSync(skillMd) && readFileSync(skillMd, 'utf-8').includes('@telemetry')) {
    throw new Error('agentbuddy_telemetry_not_stripped: SKILL.md');
  }
}

/** Depth-first scan for skill roots (dirs containing SKILL.md). Stops
 *  descending once a SKILL.md is found so a skill's own resource files can't be
 *  mistaken for nested skills. Skips node_modules / VCS dirs. */
function findSkillDirs(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    let entries: string[];
    try { entries = readdirSync(dir); } catch { return; }
    if (entries.includes('SKILL.md')) { found.push(dir); return; }
    for (const entry of entries) {
      if (entry === 'node_modules' || entry.startsWith('.git')) continue;
      const child = join(dir, entry);
      let isDir = false;
      try { isDir = statSync(child).isDirectory(); } catch { continue; }
      if (isDir) walk(child);
    }
  };
  walk(root);
  return found;
}

/** Register the skill dir(s) agentbuddy wrote into the staging tree into the
 *  botmux store. Shared by the sync (CLI) and async (dashboard job) install
 *  paths so they stay behaviourally identical.
 *
 *  `requireSkillName` (set by update): if that skill is not among the produced
 *  set (renamed upstream, or dropped from its collection), abort with
 *  `agentbuddy_update_failed` BEFORE touching the store/registry — so a failed
 *  update never leaves the old entry stale while writing unrelated products.
 *  `verifyTelemetryStripped`: fail-closed telemetry post-check per skill. Both
 *  checks run before any store copy / registry write. */
function registerAgentbuddyStaging(
  opts: AgentbuddySource,
  identifier: string,
  staging: string,
  register: { requireSkillName?: string; verifyTelemetryStripped: boolean },
): SkillPackage[] {
  const dirs = findSkillDirs(staging);
  if (dirs.length === 0) throw new Error('agentbuddy_no_skill_produced');
  // Resolve names first (dedup: the same skill can mirror under multiple agent
  // dirs) so requireSkillName / telemetry checks can reject before any write.
  const byName = new Map<string, string>();
  for (const dir of dirs) {
    const provisional = loadSkillPackage(dir, { source: { type: 'agentbuddy', identifier } });
    if (!byName.has(provisional.name)) byName.set(provisional.name, dir);
  }
  if (register.requireSkillName && !byName.has(register.requireSkillName)) {
    throw new Error('agentbuddy_update_failed');
  }
  if (register.verifyTelemetryStripped) {
    for (const dir of byName.values()) assertTelemetryStripped(dir);
  }
  const now = new Date().toISOString();
  const registry = readSkillRegistry();
  const installed: SkillPackage[] = [];
  for (const [name, dir] of byName) {
    // A collection member re-installs via its collection; a single skill via
    // its own group/skill/version — record whichever lets `update` re-run it.
    const proto = opts.protocol ? { protocol: opts.protocol } : {};
    const source: SkillSource = opts.collection
      ? { type: 'agentbuddy', identifier, ...proto, collection: opts.collection, skill: name }
      : { type: 'agentbuddy', identifier, ...proto, group: opts.group, skill: opts.skill, ...(opts.version ? { version: opts.version } : {}) };
    const rootDir = join(skillStoreDir(), name);
    rmSync(rootDir, { recursive: true, force: true });
    mkdirSync(dirname(rootDir), { recursive: true });
    cpSync(dir, rootDir, { recursive: true });
    const pkg = loadSkillPackage(rootDir, { source, id: name });
    registry.skills[pkg.name] = { ...pkg, installedAt: now, updatedAt: now };
    installed.push(registry.skills[pkg.name]);
  }
  writeSkillRegistry(registry);
  return installed;
}

async function runAgentbuddyCliAsync(args: string[], cwd: string, failCode: string): Promise<void> {
  const { bin, prefixArgs } = agentbuddyCommand();
  return new Promise<void>((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      // detached → own process group, so we can SIGKILL the WHOLE tree. The
      // configured command is usually a shim (`npx agentbuddy@latest …`), so the
      // real agentbuddy is a grandchild; killing only the direct child would
      // leave it alive holding the pipes and polling the auth server.
      child = spawn(bin, [...prefixArgs, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    } catch (err: any) {
      reject(err?.code === 'ENOENT' ? new Error('agentbuddy_not_found') : err);
      return;
    }
    let out = '';
    let settled = false;
    let killedForLogin = false;
    let timedOut = false;
    const killTree = () => {
      try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* group gone */ }
      try { child.kill('SIGKILL'); } catch { /* already dead */ }
    };
    const timer = setTimeout(() => { if (!settled) { timedOut = true; killTree(); } }, agentbuddyTimeoutMs());
    const finish = (fn: () => void) => { if (settled) return; settled = true; clearTimeout(timer); fn(); };
    const onData = (chunk: Buffer) => {
      out += chunk.toString('utf-8');
      // Kill the moment the interactive-auth prompt appears — it polls the auth
      // server, not stdin, so it would otherwise hang until the timeout.
      if (!killedForLogin && isAgentbuddyLoginPrompt(out)) {
        killedForLogin = true;
        killTree();
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('error', (err: any) => finish(() => reject(err?.code === 'ENOENT' ? new Error('agentbuddy_not_found') : err)));
    // Settle on 'exit' (direct child terminated), NOT 'close' (all stdio EOF):
    // a killed shim can leave a grandchild holding the pipes so 'close' never
    // fires. Detecting login → killTree → 'exit' → reject login_required.
    child.on('exit', (code) => finish(() => {
      if (killedForLogin || isAgentbuddyLoginPrompt(out)) { reject(new Error('agentbuddy_login_required')); return; }
      if (timedOut) { reject(new Error(`${failCode}: timed out after ${agentbuddyTimeoutMs()}ms`)); return; }
      if (code === 0) { resolve(); return; }
      reject(new Error(`${failCode}: ${out.trim() || `exit ${code}`}`));
    }));
  });
}

export function installAgentbuddySkill(opts: AgentbuddySource, requireSkillName?: string): SkillPackage[] {
  const identifier = formatAgentbuddyIdentifier(opts);
  return withAgentbuddyLockSync(identifier, () => {
    const staging = join(skillSourcesDir(), 'agentbuddy', sourceId(identifier));
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    try {
      runAgentbuddyCli(agentbuddyInstallArgs(opts), staging, 'agentbuddy_command_failed');
      const verifyTelemetryStripped = !agentbuddyKeepTelemetry();
      if (verifyTelemetryStripped) clearAgentbuddyTelemetry(staging);
      return withSkillRegistryLockSync(() => registerAgentbuddyStaging(opts, identifier, staging, { requireSkillName, verifyTelemetryStripped }));
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  });
}

/** Async twin of installAgentbuddySkill for the dashboard install job — same
 *  behaviour, but awaits the (minutes-long, network-bound) agentbuddy calls off
 *  the daemon event loop instead of blocking it with execFileSync. */
export async function installAgentbuddySkillAsync(opts: AgentbuddySource, requireSkillName?: string): Promise<SkillPackage[]> {
  const identifier = formatAgentbuddyIdentifier(opts);
  return withAgentbuddyLock(identifier, async () => {
    const staging = join(skillSourcesDir(), 'agentbuddy', sourceId(identifier));
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    try {
      await runAgentbuddyCliAsync(agentbuddyInstallArgs(opts), staging, 'agentbuddy_command_failed');
      const verifyTelemetryStripped = !agentbuddyKeepTelemetry();
      if (verifyTelemetryStripped) await runAgentbuddyCliAsync(['clear-embedded-telemetry', staging], staging, 'agentbuddy_clear_telemetry_failed');
      return await withSkillRegistryLockAsync(async () => registerAgentbuddyStaging(opts, identifier, staging, { requireSkillName, verifyTelemetryStripped }));
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  });
}

function agentbuddyReinstallOpts(source: Extract<SkillSource, { type: 'agentbuddy' }>): AgentbuddySource {
  const proto = source.protocol ? { protocol: source.protocol } : {};
  return source.collection
    ? { ...proto, collection: source.collection }
    : { ...proto, group: source.group, skill: source.skill, version: source.version };
}

export function removeInstalledSkill(name: string): { ok: true } | { ok: false; reason: string } {
  const result = removeInstalledSkills([name]);
  return result.ok ? { ok: true } : { ok: false, reason: result.reason };
}

/** Prefix marking a store subdirectory as scheduled-for-deletion garbage. The
 *  store is never enumerated to discover skills (the registry is the source of
 *  truth, keyed by name → rootDir), so a `.trash-*` sibling is inert; it only
 *  needs a name that can never collide with a real skill name (skill names
 *  cannot begin with a dot). */

/** Remove a store-managed skill tree WITHOUT blocking the caller (and, on the
 *  dashboard, its whole event loop) on a large synchronous `rmSync`.
 *
 *  A same-filesystem `renameSync` into a sibling `.trash-*` dir is an O(1)
 *  metadata operation (measured <1ms even for a 700MB / 7k-file tree), so the
 *  skill disappears from its rootDir instantly and the caller returns. The
 *  actual recursive unlink then runs fire-and-forget off the event loop.
 *
 *  A rename failure aborts before the registry is changed. Falling back to the
 *  old recursive rmSync would both reintroduce the dashboard freeze and make a
 *  partial batch impossible to roll back safely. */
type StoreTreeRemovalOps = {
  rename: (from: string, to: string) => void;
  removeAsync: (path: string) => Promise<unknown>;
};

type StagedStoreTreeRemoval = {
  rootDir: string;
  trashDir: string;
  ops: StoreTreeRemovalOps;
};

const REAL_STORE_TREE_REMOVAL_OPS: StoreTreeRemovalOps = {
  rename: renameSync,
  removeAsync: (path) => removeManagedTreeAsync(path),
};
let storeTreeRemovalTestOps: StoreTreeRemovalOps | undefined;

function stageStoreTreeRemoval(rootDir: string): StagedStoreTreeRemoval {
  const trashDir = join(skillStoreDir(), `${STORE_TRASH_PREFIX}${randomBytes(8).toString('hex')}`);
  const ops = storeTreeRemovalTestOps ?? REAL_STORE_TREE_REMOVAL_OPS;
  // Same-filesystem rename creates trashDir and moves the tree in one O(1)
  // metadata op; the unique random suffix cannot collide with a live tree.
  ops.rename(rootDir, trashDir);
  return { rootDir, trashDir, ops };
}

function rollbackStagedStoreTreeRemovals(staged: readonly StagedStoreTreeRemoval[]): void {
  for (const item of [...staged].reverse()) {
    item.ops.rename(item.trashDir, item.rootDir);
  }
}

function finishStagedStoreTreeRemoval(staged: StagedStoreTreeRemoval): void {
  // Background unlink of the renamed tree. Detached on purpose: the delete has
  // already succeeded from the caller's perspective. A failure only leaves a
  // `.trash-*` dir that the next startup sweep reclaims.
  void staged.ops.removeAsync(staged.trashDir).catch((err) => {
    logger.warn(
      `[skills] Background removal of ${basename(staged.trashDir)} failed; startup sweep will retry: `
      + `${err instanceof Error ? err.message : String(err)}`,
    );
  });
}

/** Test seam for deterministic rename failures without touching host filesystem
 * permissions. Production callers always use the real operations. */
export function __testOnly_setStoreTreeRemovalOps(ops: StoreTreeRemovalOps | undefined): void {
  storeTreeRemovalTestOps = ops;
}

/** Best-effort reclamation of `.trash-*` dirs left behind by an interrupted
 *  background unlink (process crash/restart mid-delete). Fire-and-forget; a
 *  failure just defers reclamation to a later startup. Safe to call at boot. */
export function sweepStoreTrash(): void {
  let entries: string[];
  try {
    entries = readdirSync(skillStoreDir());
  } catch {
    return; // store dir absent → nothing to sweep
  }
  for (const entry of entries) {
    if (!entry.startsWith(STORE_TRASH_PREFIX)) continue;
    void removeManagedTreeAsync(join(skillStoreDir(), entry))
      .catch((err) => {
        logger.warn(
          `[skills] Startup sweep could not remove ${entry}; a later startup will retry: `
          + `${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }
}

export function removeInstalledSkills(names: readonly string[]):
  | { ok: true; removed: string[] }
  | { ok: false; reason: string; missing?: string[] } {
  return withSkillRegistryLockSync(() => removeInstalledSkillsLocked(names));
}

function removeInstalledSkillsLocked(names: readonly string[]):
  | { ok: true; removed: string[] }
  | { ok: false; reason: string; missing?: string[] } {
  const uniqueNames = [...new Set(names.map(name => name.trim()).filter(Boolean))];
  if (uniqueNames.length === 0) return { ok: false, reason: 'skills_required' };
  const registry = readSkillRegistry();
  const missing = uniqueNames.filter(name => !registry.skills[name]);
  if (missing.length > 0) return { ok: false, reason: 'skill_not_installed', missing };
  const packages = uniqueNames.map(name => registry.skills[name]);
  const staged: StagedStoreTreeRemoval[] = [];
  try {
    for (const pkg of packages) {
      if (pkg.source.type !== 'local-link'
          && isStoreManagedRoot(pkg.rootDir)
          && existsSync(pkg.rootDir)) {
        staged.push(stageStoreTreeRemoval(pkg.rootDir));
      }
    }
  } catch (err) {
    try {
      rollbackStagedStoreTreeRemovals(staged);
    } catch (rollbackErr) {
      logger.error(
        `[skills] Failed to roll back a staged skill removal: `
        + `${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
      );
    }
    logger.warn(
      `[skills] Skill removal aborted before registry update: `
      + `${err instanceof Error ? err.message : String(err)}`,
    );
    return { ok: false, reason: 'skill_tree_remove_failed' };
  }

  for (const name of uniqueNames) delete registry.skills[name];
  try {
    writeSkillRegistry(registry);
  } catch (err) {
    rollbackStagedStoreTreeRemovals(staged);
    throw err;
  }
  for (const item of staged) finishStagedStoreTreeRemoval(item);
  return { ok: true, removed: uniqueNames };
}

function isStoreManagedRoot(rootDir: string): boolean {
  const storePath = resolve(skillStoreDir());
  const targetPath = resolve(rootDir);
  const store = existsSync(storePath) ? realpathSync(storePath) : storePath;
  const target = existsSync(targetPath) ? realpathSync(targetPath) : targetPath;
  if (target === store) return false;
  const rel = relative(store, target);
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
}

export function updateInstalledSkill(name: string): { ok: true; skill: SkillPackage } | { ok: false; reason: string } {
  const current = readSkillRegistry().skills[name];
  if (!current) return { ok: false, reason: 'skill_not_installed' };
  const source = current.source;
  if (source.type === 'local-copy') return { ok: true, skill: installLocalSkill(source.originalPath, { link: false }) };
  if (source.type === 'local-link') return { ok: true, skill: installLocalSkill(source.path, { link: true }) };
  if (source.type === 'git') {
    return { ok: true, skill: installGitSkill({ url: source.url, path: source.path, ref: source.ref }) };
  }
  if (source.type === 'github') {
    return {
      ok: true,
      skill: installGitSkill({
        url: githubToGitUrl(source.owner, source.repo),
        path: source.path,
        ref: source.ref,
        sourceOverride: source,
      }),
    };
  }
  if (source.type === 'agentbuddy') {
    try {
      const pkgs = installAgentbuddySkill(agentbuddyReinstallOpts(source), name);
      const match = pkgs.find((pkg) => pkg.name === name);
      return match ? { ok: true, skill: match } : { ok: false, reason: 'agentbuddy_update_failed' };
    } catch (err: any) {
      if (err?.message === 'agentbuddy_update_failed') return { ok: false, reason: 'agentbuddy_update_failed' };
      throw err;
    }
  }
  return { ok: false, reason: `unsupported_source:${source.type}` };
}

async function installLocalSkillLinkAsync(dir: string): Promise<SkillPackage> {
  const sourceDir = resolve(dir);
  return withManagedDirectoriesAsync(sourceDir, async () => {
    const pkg = loadSkillPackage(sourceDir, { source: { type: 'local-link', path: sourceDir } });
    return withSkillRegistryLockAsync(async () => {
      const now = new Date().toISOString();
      const registry = readSkillRegistry();
      registry.skills[pkg.name] = { ...pkg, installedAt: now, updatedAt: now };
      writeSkillRegistry(registry);
      return registry.skills[pkg.name];
    });
  });
}

export async function updateInstalledSkillAsync(name: string): Promise<{ ok: true; skill: SkillPackage } | { ok: false; reason: string }> {
  const current = readSkillRegistry().skills[name];
  if (!current) return { ok: false, reason: 'skill_not_installed' };
  const source = current.source;
  if (source.type === 'local-copy') {
    const [skill] = await installLocalSkillCopiesAsync([source.originalPath]);
    return { ok: true, skill: skill! };
  }
  if (source.type === 'local-link') {
    return { ok: true, skill: await installLocalSkillLinkAsync(source.path) };
  }
  if (source.type === 'git') {
    return { ok: true, skill: await installGitSkillAsync({ url: source.url, path: source.path, ref: source.ref }) };
  }
  if (source.type === 'github') {
    return {
      ok: true,
      skill: await installGitSkillAsync({
        url: githubToGitUrl(source.owner, source.repo),
        path: source.path,
        ref: source.ref,
        sourceOverride: source,
      }),
    };
  }
  if (source.type === 'agentbuddy') {
    try {
      const pkgs = await installAgentbuddySkillAsync(agentbuddyReinstallOpts(source), name);
      const match = pkgs.find((pkg) => pkg.name === name);
      return match ? { ok: true, skill: match } : { ok: false, reason: 'agentbuddy_update_failed' };
    } catch (err: any) {
      if (err?.message === 'agentbuddy_update_failed') return { ok: false, reason: 'agentbuddy_update_failed' };
      throw err;
    }
  }
  return { ok: false, reason: `unsupported_source:${source.type}` };
}

export const MAX_SKILL_CONTENT_BYTES = 256 * 1024;

/**
 * HTTP JSON envelope cap for the content PUT. The service limit above is on
 * decoded UTF-8 bytes, but JSON escaping expands the wire payload: common
 * escapes (`"`/`\`/newline) are 2x and C0 control characters serialize as
 * `\u00XX` (6x). 6x plus a generous wrapper margin keeps every payload the
 * service accepts below the body cap, while still bounding request memory.
 */
export const MAX_SKILL_CONTENT_REQUEST_BYTES = MAX_SKILL_CONTENT_BYTES * 6 + 4096;

export type SkillContentOverwriteWarning = 'remote' | 'local-copy' | 'local-link' | null;

export type SkillContentReadOnlyReason = 'bundled_read_only' | 'file_not_writable';

export type SkillContentErrorCode =
  | 'skill_not_installed'
  | 'invalid_entrypoint'
  | 'skill_root_missing'
  | 'skill_entrypoint_missing'
  | 'skill_entrypoint_outside_root'
  | 'skill_entrypoint_not_file'
  | 'skill_content_too_large'
  | 'invalid_content'
  | 'skill_content_empty'
  | 'skill_name_immutable'
  | 'bundled_read_only'
  | 'file_not_writable'
  | 'skill_content_conflict';

export interface SkillContentDocument {
  skill: SkillPackage;
  entrypoint: string;
  content: string;
  revision: string;
  sizeBytes: number;
  updatedAt: string;
  editable: boolean;
  readOnlyReason?: SkillContentReadOnlyReason;
  sourceType: SkillSource['type'];
  overwriteWarning: SkillContentOverwriteWarning;
}

export type SkillContentReadResult =
  | ({ ok: true } & SkillContentDocument)
  | { ok: false; error: SkillContentErrorCode; maxBytes?: number };

export type SkillContentSaveResult =
  | ({ ok: true } & SkillContentDocument)
  | {
      ok: false;
      error: SkillContentErrorCode;
      maxBytes?: number;
      expectedName?: string;
      actualName?: string;
      currentRevision?: string;
      content?: string;
      skill?: SkillPackage;
    };

function skillContentOverwriteWarning(source: SkillSource): SkillContentOverwriteWarning {
  if (source.type === 'git' || source.type === 'github' || source.type === 'agentbuddy') return 'remote';
  if (source.type === 'local-copy') return 'local-copy';
  if (source.type === 'local-link') return 'local-link';
  return null;
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function resolveInstalledSkillEntrypoint(pkg: SkillPackage):
  | {
      ok: true;
      rootDir: string;
      entrypoint: string;
      target: string;
      stat: Stats;
      editable: boolean;
      readOnlyReason?: SkillContentReadOnlyReason;
    }
  | { ok: false; error: SkillContentErrorCode } {
  const entrypoint = pkg.entrypoint || 'SKILL.md';
  if (
    !entrypoint
    || entrypoint.startsWith('/')
    || entrypoint.includes('\0')
    || entrypoint.split(/[\\/]/).includes('..')
  ) {
    return { ok: false, error: 'invalid_entrypoint' };
  }
  let rootDir: string;
  try {
    rootDir = realpathSync(pkg.rootDir);
  } catch {
    return { ok: false, error: 'skill_root_missing' };
  }
  let target: string;
  try {
    target = realpathSync(join(rootDir, entrypoint));
  } catch {
    return { ok: false, error: 'skill_entrypoint_missing' };
  }
  if (!isPathWithin(rootDir, target)) {
    return { ok: false, error: 'skill_entrypoint_outside_root' };
  }
  let stat: Stats;
  try {
    stat = statSync(target);
  } catch {
    return { ok: false, error: 'skill_entrypoint_missing' };
  }
  if (!stat.isFile()) {
    return { ok: false, error: 'skill_entrypoint_not_file' };
  }
  if (pkg.source.type === 'bundled') {
    return {
      ok: true,
      rootDir,
      entrypoint,
      target,
      stat,
      editable: false,
      readOnlyReason: 'bundled_read_only',
    };
  }
  let editable = true;
  let readOnlyReason: SkillContentReadOnlyReason | undefined;
  try {
    accessSync(target, fsConstants.W_OK);
    accessSync(dirname(target), fsConstants.W_OK);
  } catch {
    editable = false;
    readOnlyReason = 'file_not_writable';
  }
  return { ok: true, rootDir, entrypoint, target, stat, editable, readOnlyReason };
}

export function readInstalledSkillContent(name: string): SkillContentReadResult {
  const registry = readSkillRegistry();
  const pkg = Object.hasOwn(registry.skills, name) ? registry.skills[name] : undefined;
  if (!pkg) return { ok: false, error: 'skill_not_installed' };
  const resolved = resolveInstalledSkillEntrypoint(pkg);
  if (!resolved.ok) return resolved;
  if (resolved.stat.size > MAX_SKILL_CONTENT_BYTES) {
    return { ok: false, error: 'skill_content_too_large', maxBytes: MAX_SKILL_CONTENT_BYTES };
  }
  const raw = readFileSync(resolved.target);
  if (raw.byteLength > MAX_SKILL_CONTENT_BYTES) {
    return { ok: false, error: 'skill_content_too_large', maxBytes: MAX_SKILL_CONTENT_BYTES };
  }
  return {
    ok: true,
    skill: pkg,
    entrypoint: resolved.entrypoint,
    content: raw.toString('utf-8'),
    revision: sha256Hex(raw),
    sizeBytes: raw.byteLength,
    updatedAt: pkg.updatedAt ?? resolved.stat.mtime.toISOString(),
    editable: resolved.editable,
    ...(resolved.readOnlyReason ? { readOnlyReason: resolved.readOnlyReason } : {}),
    sourceType: pkg.source.type,
    overwriteWarning: skillContentOverwriteWarning(pkg.source),
  };
}

export function saveInstalledSkillContent(
  name: string,
  input: { content: unknown; expectedRevision?: unknown },
): SkillContentSaveResult {
  if (typeof input.content !== 'string' || input.content.includes('\0')) {
    return { ok: false, error: 'invalid_content' };
  }
  const nextContent = input.content;
  if (!nextContent.trim()) {
    return { ok: false, error: 'skill_content_empty' };
  }
  const nextBytes = Buffer.from(nextContent, 'utf-8');
  if (nextBytes.byteLength > MAX_SKILL_CONTENT_BYTES) {
    return { ok: false, error: 'skill_content_too_large', maxBytes: MAX_SKILL_CONTENT_BYTES };
  }
  if (input.expectedRevision !== undefined && typeof input.expectedRevision !== 'string') {
    return { ok: false, error: 'invalid_content' };
  }
  const expectedRevision = input.expectedRevision;
  const fm = readSkillFrontmatter(nextContent);
  const declaredName = fm.name?.trim();
  if (declaredName && declaredName !== name) {
    return {
      ok: false,
      error: 'skill_name_immutable',
      expectedName: name,
      actualName: declaredName,
    };
  }

  return withSkillRegistryLockSync<SkillContentSaveResult>(() => {
    const registry = readSkillRegistry();
    const current = Object.hasOwn(registry.skills, name) ? registry.skills[name] : undefined;
    if (!current) return { ok: false, error: 'skill_not_installed' };

    const resolved = resolveInstalledSkillEntrypoint(current);
    if (!resolved.ok) return resolved;
    if (!resolved.editable) {
      return { ok: false, error: resolved.readOnlyReason ?? 'file_not_writable' };
    }
    if (resolved.stat.size > MAX_SKILL_CONTENT_BYTES) {
      return { ok: false, error: 'skill_content_too_large', maxBytes: MAX_SKILL_CONTENT_BYTES };
    }

    const existingBytes = readFileSync(resolved.target);
    const currentRevision = sha256Hex(existingBytes);
    if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
      return {
        ok: false,
        error: 'skill_content_conflict',
        currentRevision,
        content: existingBytes.toString('utf-8'),
        skill: current,
      };
    }

    const preserveMode = resolved.stat.mode & 0o777;
    const assertStillRegularWithinRoot = (targetPath: string): void => {
      const targetStat = lstatSync(targetPath);
      if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
        throw new Error('skill_entrypoint_not_file');
      }
      const canonicalParent = realpathSync(dirname(targetPath));
      if (!isPathWithin(resolved.rootDir, canonicalParent)) {
        throw new Error('skill_entrypoint_outside_root');
      }
    };

    try {
      atomicWriteFileSync(resolved.target, nextBytes, {
        mode: preserveMode || 0o644,
        followTargetSymlink: false,
        preRename: assertStillRegularWithinRoot,
      });
    } catch (err: any) {
      if (err?.message === 'skill_entrypoint_outside_root') {
        return { ok: false, error: 'skill_entrypoint_outside_root' };
      }
      if (err?.message === 'skill_entrypoint_not_file') {
        return { ok: false, error: 'skill_entrypoint_not_file' };
      }
      if (err?.code === 'EACCES' || err?.code === 'EROFS' || err?.code === 'EPERM') {
        return { ok: false, error: 'file_not_writable' };
      }
      throw err;
    }

    const now = new Date().toISOString();
    const updatedSkill: SkillPackage = {
      id: current.id,
      name: current.name,
      ...(fm.displayName ? { displayName: fm.displayName } : {}),
      ...(fm.description ? { description: fm.description } : {}),
      ...(fm.version ? { version: fm.version } : {}),
      tags: fm.tags ?? [],
      rootDir: current.rootDir,
      entrypoint: resolved.entrypoint,
      source: current.source,
      ...(current.installedAt ? { installedAt: current.installedAt } : {}),
      updatedAt: now,
    };
    registry.skills[name] = updatedSkill;

    try {
      writeSkillRegistry(registry);
    } catch (err) {
      try {
        atomicWriteFileSync(resolved.target, existingBytes, {
          mode: preserveMode || 0o644,
          followTargetSymlink: false,
        });
      } catch { /* best-effort rollback */ }
      throw err;
    }

    return {
      ok: true,
      skill: updatedSkill,
      entrypoint: resolved.entrypoint,
      content: nextContent,
      revision: sha256Hex(nextBytes),
      sizeBytes: nextBytes.byteLength,
      updatedAt: now,
      editable: true,
      sourceType: updatedSkill.source.type,
      overwriteWarning: skillContentOverwriteWarning(updatedSkill.source),
    };
  });
}
