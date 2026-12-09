import { execFile } from 'node:child_process';

/** Which code a turn ran against: the working directory's git checkout and its submodules. */
export interface TraceRepoVersion {
  root: string;
  head?: string;
  branch?: string;
  remote?: string;
  dirty: boolean;
  changedFiles: number;
  submodules?: TraceSubmoduleVersion[];
  /** A git command failed or timed out, so some fields are missing. */
  incomplete?: true;
}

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
const capturing = new WeakMap<Git, Map<string, Promise<TraceRepoVersion>>>();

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
  return (await gitWithLimit(git, dir, ['rev-parse', '--show-toplevel']))?.trim() || undefined;
}

async function captureRepoVersion(root: string, git: Git): Promise<TraceRepoVersion> {
  const [head, branch, remote, status, submodules] = await Promise.all([
    gitWithLimit(git, root, ['rev-parse', 'HEAD']),
    gitWithLimit(git, root, ['symbolic-ref', '-q', '--short', 'HEAD']),
    gitWithLimit(git, root, ['config', '--get', 'remote.origin.url']),
    gitWithLimit(git, root, ['status', '--porcelain=v1', '--untracked-files=normal']),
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
  return {
    root,
    ...(head?.trim() ? { head: head.trim() } : {}),
    ...(branch?.trim() ? { branch: branch.trim() } : {}),
    ...(safeRemote ? { remote: safeRemote } : {}),
    dirty: changed.length > 0,
    changedFiles: changed.length,
    ...(subs.length ? { submodules: subs } : {}),
    // A missing branch only means a detached HEAD; the others mean git failed.
    ...(!head || status === undefined || submodules === undefined ? { incomplete: true as const } : {}),
  };
}

function captureOnce(root: string, git: Git): Promise<TraceRepoVersion> {
  let roots = capturing.get(git);
  if (!roots) capturing.set(git, roots = new Map());
  const ongoing = roots.get(root);
  if (ongoing) return ongoing;
  const capture = captureRepoVersion(root, git).finally(() => roots.delete(root));
  roots.set(root, capture);
  return capture;
}

export async function traceRepoVersion(dir: string | undefined, git: Git = runGit): Promise<TraceRepoVersion | undefined> {
  const root = dir && await repoRoot(dir, git);
  return root ? captureOnce(root, git) : undefined;
}

/**
 * Version every git checkout behind the given directories (the session's
 * working directory, Skill folders, ...), once per repository root.
 */
export async function traceRepoVersions(dirs: Array<string | undefined>, git: Git = runGit): Promise<TraceRepoVersion[]> {
  const unique = [...new Set(dirs.filter((dir): dir is string => !!dir))].slice(0, 16);
  const roots = await Promise.all(unique.map(dir => repoRoot(dir, git).catch(() => undefined)));
  const distinctRoots = new Set(roots.filter((root): root is string => !!root));
  const found = await Promise.all([...distinctRoots].map(root => captureOnce(root, git).catch(() => undefined)));
  return found.filter((repo): repo is TraceRepoVersion => !!repo);
}
