import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, join, normalize, sep } from 'node:path';
import { scrubTraceArtifactText } from './oncall-trace-scrub.js';

/** Which code a turn ran against: the working directory's git checkout and its submodules. */
export interface TraceRepoVersion {
  root: string;
  head?: string;
  branch?: string;
  remote?: string;
  dirty: boolean;
  changedFiles: number;
  submodules?: TraceSubmoduleVersion[];
  /** Some version information or working tree content is unavailable. */
  incomplete?: true;
  /** In-memory only until the version manifest passes the Trace protection fence. */
  changes?: TraceRepoChanges;
}

export interface TraceRepoChanges {
  diff?: string;
  untracked: Array<{ path: string; content: string; executable?: true }>;
  incomplete?: true;
}

const maxChangesBytes = 512 * 1024;
const maxUntrackedFileBytes = 64 * 1024;
const maxUntrackedPaths = 128;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const statusArgs = ['status', '--porcelain=v1', '--untracked-files=normal', '--ignore-submodules=none'];

export interface TraceSubmoduleVersion {
  path: string;
  commit: string;
  /** clean: at the recorded commit; moved: checked out elsewhere; uninitialized; conflict. */
  state: 'clean' | 'moved' | 'uninitialized' | 'conflict';
  dirty?: true;
}

type Git = (cwd: string, args: string[]) => Promise<string | undefined>;

const gitTimeoutMs = 5_000;
const maxConcurrentGitCalls = 4;
const gitWaiters: Array<() => void> = [];
let activeGitCalls = 0;

const runGit: Git = (cwd, args) => new Promise(resolve => {
  execFile('git', ['-C', cwd, ...args], {
    timeout: gitTimeoutMs, maxBuffer: 1024 * 1024,
    // Never take index.lock: the session's CLI may be committing right now.
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  }, (error, stdout) => resolve(error ? undefined : stdout));
});

async function gitWithLimit(git: Git, cwd: string, args: string[]): Promise<string | undefined> {
  if (activeGitCalls >= maxConcurrentGitCalls) await new Promise<void>(resolve => gitWaiters.push(resolve));
  else activeGitCalls++;
  try {
    return await git(cwd, args);
  } finally {
    // Hand off the occupied slot directly to the next waiting command.
    const next = gitWaiters.shift();
    if (next) next();
    else activeGitCalls--;
  }
}

/** Keep only the transport, host and path. Unrecognized addresses stay out of the trace. */
export function stripUrlCredentials(url: string): string | undefined {
  if (!url || /[\u0000-\u001f\u007f]/.test(url)) return undefined;
  if (url.includes('://')) {
    try {
      const remote = new URL(url);
      if (!remote.hostname || !['http:', 'https:', 'ssh:', 'git:', 'git+ssh:', 'ftp:', 'ftps:'].includes(remote.protocol)) return undefined;
      return `${remote.protocol}//${remote.host}${remote.pathname}`;
    } catch { return undefined; }
  }
  // Git accepts scp-like SSH remotes as well as URLs. Their username is optional.
  if (/^[a-z]:[/\\]/i.test(url)) return undefined;
  const ssh = /^(?:[^@\s/:]+@)?(\[[a-f0-9:]+\]|[a-z0-9.-]+):([^?#\s]+)(?:[?#].*)?$/i.exec(url);
  return ssh ? `${ssh[1]}:${ssh[2]}` : undefined;
}

const submoduleState: Record<string, TraceSubmoduleVersion['state']> = {
  ' ': 'clean', '+': 'moved', '-': 'uninitialized', U: 'conflict',
};

async function repoRoot(dir: string, git: Git): Promise<string | undefined> {
  return (await gitWithLimit(git, dir, ['rev-parse', '--show-toplevel']))?.replace(/\n$/, '') || undefined;
}

async function readUntrackedText(root: string, path: string) {
  // A leaf O_NOFOLLOW cannot verify the parent chain on platforms where
  // there is no descriptor path for the opened file.
  if (process.platform !== 'linux' || !path || isAbsolute(path)
    || normalize(path) !== path || path === '..' || path.startsWith('..' + sep)
    || path.split(sep).includes('.git') || scrubTraceArtifactText(path) !== path || path.includes('�')) return;
  const fullPath = join(root, path);
  try {
    if (await realpath(fullPath) !== fullPath) return;
    const fd = await open(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await fd.stat();
      if (!before.isFile() || before.nlink !== 1 || before.size > maxUntrackedFileBytes) return;
      if (await realpath(`/proc/self/fd/${fd.fd}`) !== fullPath) return;
      const buffer = Buffer.allocUnsafe(before.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await fd.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const after = await fd.stat();
      if (offset !== before.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs
        || await realpath(fullPath) !== fullPath) return;
      const content = utf8.decode(buffer.subarray(0, offset));
      if (content.includes('\0')) return;
      return { path, content, ...(before.mode & 0o111 ? { executable: true as const } : {}) };
    } finally { await fd.close(); }
  } catch { return undefined; }
}

async function captureChanges(root: string, git: Git, head: string | undefined, status: string): Promise<TraceRepoChanges> {
  const readDiff = () => head
    ? gitWithLimit(git, root, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-relative',
      '--src-prefix=a/', '--dst-prefix=b/', '--output-indicator-new=+', '--output-indicator-old=-',
      '--output-indicator-context= ', '--submodule=short', '--ignore-submodules=none', head, '--'])
    : undefined;
  const readPaths = () => gitWithLimit(git, root, ['ls-files', '--others', '--exclude-standard', '-z']);
  const [diff, paths] = await Promise.all([readDiff(), readPaths()]);
  const changes: TraceRepoChanges = { untracked: [] };
  const digest = (text: string) => createHash('sha256').update(text).digest('hex');
  const untrackedDigests = new Map<string, string>();
  let available = maxChangesBytes - 128;
  function fits(value: unknown): boolean {
    const bytes = Buffer.byteLength(JSON.stringify(value)) + 1;
    if (bytes > available) return false;
    available -= bytes;
    return true;
  }
  if (diff === undefined || diff.includes('�') || diff.includes('\0')) {
    changes.incomplete = true;
  } else {
    const clean = scrubTraceArtifactText(diff);
    // Diff markers can interrupt multiline credential detection. Check the
    // old and new views independently before retaining the scrubbed patch.
    const oldView = clean.split('\n').filter(line => !line.startsWith('+')).map(line => line.replace(/^[- ]/, '')).join('\n');
    const newView = clean.split('\n').filter(line => !line.startsWith('-')).map(line => line.replace(/^[+ ]/, '')).join('\n');
    if (scrubTraceArtifactText(oldView) !== oldView || scrubTraceArtifactText(newView) !== newView || !fits(clean)) {
      changes.incomplete = true;
    } else {
      changes.diff = clean;
      if (clean !== diff || /^Binary files |^\+Subproject commit .*?-dirty$/m.test(diff)) changes.incomplete = true;
    }
  }
  const untracked = paths?.split('\0').filter(Boolean) ?? [];
  if (paths === undefined || untracked.length > maxUntrackedPaths) changes.incomplete = true;
  for (const path of untracked.slice(0, maxUntrackedPaths)) {
    const file = await readUntrackedText(root, path);
    if (!file) { changes.incomplete = true; continue; }
    const content = scrubTraceArtifactText(file.content);
    if (content !== file.content) changes.incomplete = true;
    const clean = { ...file, content };
    if (fits(clean)) {
      changes.untracked.push(clean);
      untrackedDigests.set(path, digest(file.content));
    } else changes.incomplete = true;
  }
  // Porcelain status alone stays identical when a dirty file is edited again.
  // Verify the sampled bytes and the complete path list before calling it a
  // consistent snapshot.
  const [current, currentStatus, currentDiff, currentPaths] = await Promise.all([
    gitWithLimit(git, root, ['rev-parse', 'HEAD']),
    gitWithLimit(git, root, statusArgs),
    readDiff(), readPaths(),
  ]);
  if (current?.trim() !== head || currentStatus !== status || currentDiff !== diff || currentPaths !== paths) {
    return { untracked: [], incomplete: true };
  }
  for (const file of changes.untracked) {
    const currentFile = await readUntrackedText(root, file.path);
    if (!currentFile || currentFile.executable !== file.executable || digest(currentFile.content) !== untrackedDigests.get(file.path)) {
      return { untracked: [], incomplete: true };
    }
  }
  return changes;
}

async function captureRepoVersion(root: string, git: Git): Promise<TraceRepoVersion> {
  const [head, branch, remote, status, submodules] = await Promise.all([
    gitWithLimit(git, root, ['rev-parse', 'HEAD']),
    gitWithLimit(git, root, ['symbolic-ref', '-q', '--short', 'HEAD']),
    gitWithLimit(git, root, ['config', '--get', 'remote.origin.url']),
    gitWithLimit(git, root, statusArgs),
    gitWithLimit(git, root, ['submodule', 'status', '--recursive']),
  ]);
  const changed = status?.split('\n').filter(Boolean) ?? [];
  const changedPaths = new Set(changed.map(line => line.slice(3)));
  const subs: TraceSubmoduleVersion[] = [];
  for (const line of submodules?.split('\n') ?? []) {
    const match = /^([ +\-U])([0-9a-f]{40,64}) (\S+)/.exec(line);
    if (!match) continue;
    subs.push({ path: match[3]!, commit: match[2]!, state: submoduleState[match[1]!]!,
      ...(changedPaths.has(match[3]!) ? { dirty: true as const } : {}) });
  }
  const safeRemote = remote ? stripUrlCredentials(remote.trim()) : undefined;
  const revision = head?.trim();
  const changes = status !== undefined && changed.length ? await captureChanges(root, git, revision, status).catch((): TraceRepoChanges => ({
    untracked: [], incomplete: true,
  })) : undefined;
  return {
    root,
    ...(head?.trim() ? { head: head.trim() } : {}),
    ...(branch?.trim() ? { branch: branch.trim() } : {}),
    ...(safeRemote ? { remote: safeRemote } : {}),
    dirty: changed.length > 0,
    changedFiles: changed.length,
    ...(changes ? { changes } : {}),
    ...(subs.length ? { submodules: subs } : {}),
    // A missing branch only means a detached HEAD; the others mean git failed.
    ...(!head || status === undefined || submodules === undefined || changes?.incomplete ? { incomplete: true as const } : {}),
  };
}

export async function traceRepoVersion(dir: string | undefined, git: Git = runGit): Promise<TraceRepoVersion | undefined> {
  const root = dir && await repoRoot(dir, git);
  return root ? captureRepoVersion(root, git) : undefined;
}

/**
 * Version every git checkout behind the given directories (the session's
 * working directory, Skill folders, ...), once per repository root.
 */
export async function traceRepoVersions(dirs: Array<string | undefined>, git: Git = runGit): Promise<TraceRepoVersion[]> {
  const unique = [...new Set(dirs.filter((dir): dir is string => !!dir))].slice(0, 16);
  const roots = await Promise.all(unique.map(dir => repoRoot(dir, git).catch(() => undefined)));
  const distinctRoots = new Set(roots.filter((root): root is string => !!root));
  const found = await Promise.all([...distinctRoots].map(root => captureRepoVersion(root, git).catch(() => undefined)));
  return found.filter((repo): repo is TraceRepoVersion => !!repo);
}
