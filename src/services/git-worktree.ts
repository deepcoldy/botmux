/**
 * Git worktree creation for repo selection — "pick a repo, open it as a
 * fresh worktree". Creates a linked worktree next to the repo (or under the
 * global `worktreeRoot` setting, see {@link worktreeTargetPath}), branched off
 * the remote default branch (origin/master / origin/main), so each session
 * can get an isolated checkout without touching the main one.
 *
 * Async (execFile) on purpose: a `git fetch` can take many seconds and this
 * runs inside the daemon's event loop.
 */
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { accessSync, closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { logger } from '../utils/logger.js';
import { withFileLock } from '../utils/file-lock.js';
import { expandHomePath } from '../utils/working-dir.js';
import { readGlobalConfig } from '../global-config.js';
import { resolveWorktreeCreateTimeoutMs } from '../config.js';

const execFileP = promisify(execFile);

export interface WorktreeCreation {
  /** Absolute path of the new worktree. */
  path: string;
  /** Local branch checked out in the worktree. */
  branch: string;
  /** Ref the branch was created from (e.g. `origin/master`); equals `branch`
   *  when an existing local branch was checked out instead. */
  baseRef: string;
  /** Set when `reuseExisting` handed back a worktree that was already on disk
   *  instead of creating one — botmux did not create that directory. */
  reused?: true;
}

export interface CreateRepoWorktreeOptions {
  /** Explicit branch to check out/create. Takes precedence over `slug`. */
  branch?: string;
  /** Semantic auto-name seed; creates `wt/<slug>` and dir `<repo>-wt-<slug>`. */
  slug?: string;
  /** Explicit target directory. Used by multi-repo worktree groups. */
  worktreePath?: string;
  /** Reuse an existing linked worktree at `worktreePath` instead of failing. */
  reuseExisting?: boolean;
  /** Keep an explicit deterministic branch local even if a same-named remote
   * ref exists. Used for host-owned isolation identities, not user branches. */
  ignoreRemoteBranch?: boolean;
  /** Explicit commit-ish used as the base for a NEW branch (for example
   * `origin/release` or a commit SHA). Existing branches still check out as-is.
   * When omitted, the remote default branch / HEAD fallback is used. */
  baseRef?: string;
  /** Surface a failed `git fetch` instead of the historical degrade-to-local-ref
   * behavior. Only the per-bot fail-closed policy sets this. */
  strictFetch?: boolean;
}

/**
 * A worktree failure whose message names one or more concrete host paths (a
 * root plus a target, etc.). The paths are attached structurally so a
 * chat-bound scrubber can redact the WHOLE values — including spaces — instead
 * of truncating the prose tokenizer at whitespace. Callers read them via
 * `attachedWorktreePaths` in worktree-notice-privacy.ts (a module the narrow
 * git-worktree test mocks do not replace).
 */
export class WorktreePathError extends Error {
  readonly worktreePaths: string[];
  constructor(message: string, worktreePath: string | readonly string[]) {
    super(message);
    this.name = 'WorktreePathError';
    this.worktreePaths = [...new Set((Array.isArray(worktreePath) ? worktreePath : [worktreePath]).filter(Boolean))];
  }
  get worktreePath(): string | undefined {
    return this.worktreePaths[0];
  }
}

/** A git failure with its argv and raw stderr attached. Auto-worktree uses the
 * argv to report which phase failed without parsing localized git prose. */
export class GitWorktreeCommandError extends Error {
  readonly args: readonly string[];
  readonly stderr: string;
  constructor(message: string, args: readonly string[], stderr: string) {
    super(message);
    this.name = 'GitWorktreeCommandError';
    this.args = [...args];
    this.stderr = stderr;
  }
}

function gitCommandError(e: any, args: string[]): GitWorktreeCommandError {
  const stderr = typeof e?.stderr === 'string' ? e.stderr.trim() : '';
  const message = stderr || e?.message || String(e);
  return new GitWorktreeCommandError(message, args, stderr);
}

function mergeGitEnv(extraEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
  if (!extraEnv) return undefined;
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

// POSIX locale categories other than LC_MESSAGES (which we force to C below).
// LC_ALL overrides every one of these; when we remove LC_ALL so LC_MESSAGES=C
// can win, each effective category must be materialized explicitly or checkout
// hooks would silently fall back to LANG for sorting/number/time formatting.
const LC_NON_MESSAGE_CATEGORIES = [
  'CTYPE', 'COLLATE', 'NUMERIC', 'TIME', 'MONETARY',
  'PAPER', 'NAME', 'ADDRESS', 'TELEPHONE', 'MEASUREMENT', 'IDENTIFICATION',
] as const;

function cMessagesEnv(): NodeJS.ProcessEnv {
  // Force English git diagnostics for transient error classifiers. LC_ALL takes
  // precedence over LC_MESSAGES, so it must be removed for the C override to
  // take effect; materialize its value into every non-message category first
  // so user post-checkout hooks keep their original effective locale. When
  // LC_ALL is unset the inherited per-category/LANG resolution is untouched.
  const env: NodeJS.ProcessEnv = {
    // Remove the LC_ALL override so LC_MESSAGES=C wins.
    LC_ALL: undefined,
    LC_MESSAGES: 'C',
    LANGUAGE: 'C',
  };
  const lcAll = process.env.LC_ALL;
  if (lcAll) {
    // LC_ALL overrode every category; materialize its value into each one so
    // dropping it does not revert checkout hooks to LANG.
    for (const category of LC_NON_MESSAGE_CATEGORIES) {
      env[`LC_${category}`] = lcAll;
    }
  }
  return env;
}

async function git(args: string[], cwd: string, timeoutMs = 10_000, extraEnv?: NodeJS.ProcessEnv): Promise<string> {
  try {
    const env = mergeGitEnv(extraEnv);
    const { stdout } = await execFileP('git', args, {
      cwd, timeout: timeoutMs, encoding: 'utf-8',
      ...(env ? { env } : {}),
    });
    return stdout.trim();
  } catch (e: any) {
    throw gitCommandError(e, args);
  }
}

async function tryGit(args: string[], cwd: string, timeoutMs = 10_000): Promise<string | null> {
  try {
    return await git(args, cwd, timeoutMs);
  } catch {
    return null;
  }
}

async function gitRaw(args: string[], cwd: string, timeoutMs = 10_000): Promise<string> {
  try {
    const { stdout } = await execFileP('git', args, { cwd, timeout: timeoutMs, encoding: 'utf-8' });
    return stdout.replace(/\r?\n$/, '');
  } catch (e: any) {
    throw gitCommandError(e, args);
  }
}

async function localBranchExists(repo: string, branch: string): Promise<boolean> {
  return (await tryGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repo)) !== null;
}

async function remoteBranchExists(repo: string, branch: string): Promise<boolean> {
  return (await tryGit(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`], repo)) !== null;
}

/** The remote default branch (`origin/master` / `origin/main`), or `HEAD`
 *  for repos without a usable remote. `origin/HEAD` is only set on clone, so
 *  fall through to probing the usual names when it's missing. */
async function resolveBaseRef(repo: string): Promise<string> {
  const originHead = await tryGit(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], repo);
  if (originHead) return originHead;
  for (const cand of ['origin/master', 'origin/main']) {
    if ((await tryGit(['rev-parse', '--verify', '--quiet', cand], repo)) !== null) return cand;
  }
  return 'HEAD';
}

/** Cheap, network-free check that `dir` is inside a git work tree. Used to
 *  decide BEFORE posting a "creating worktree…" notice whether creation can even
 *  be attempted — a non-git default dir fails instantly and silently rather than
 *  spamming a creating→failed message pair on every new session. */
export async function isGitWorkTree(dir: string): Promise<boolean> {
  return (await tryGit(['rev-parse', '--is-inside-work-tree'], resolve(dir), 5_000)) === 'true';
}

/** Like isGitWorkTree but retains the git error for fail-closed diagnostics. */
export async function probeGitWorkTree(dir: string): Promise<{ isWorkTree: boolean; error?: unknown }> {
  try {
    const output = await git(['rev-parse', '--is-inside-work-tree'], resolve(dir), 5_000);
    return output === 'true' ? { isWorkTree: true } : { isWorkTree: false };
  } catch (error) {
    return { isWorkTree: false, error };
  }
}

/** Branch names may contain `/` etc. — flatten to a filesystem-safe suffix. */
export function dirSuffixForBranch(branch: string): string {
  return branch.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'branch';
}

/**
 * Build a git/filesystem-safe semantic slug from a session title or the first
 * prompt. Keep it ASCII so branch and directory names are portable. When the
 * source text has no latin/digit tokens (for example, all-CJK text), return
 * `undefined` so the caller falls back to the sequential `wt/N` naming rather
 * than an opaque hash.
 */
export function slugFromWorktreeText(text: string | undefined | null): string | undefined {
  const raw = text?.trim();
  if (!raw) return undefined;
  const slug = raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return slug || undefined;
}

/**
 * Where a new worktree directory `dirName` for `repo` goes: next to `repo`,
 * or, with the global `worktreeRoot` setting pointing at an existing writable
 * directory (e.g. to keep worktrees off a small system disk), at that same
 * spot mirrored under the root — `/src/app` gets `<root>/src/<dirName>` — so
 * clones sharing a name never collide and {@link resolveDeletedWorktreeOrigin}
 * can map the path back. A directory already sitting next to `repo` under
 * that name still wins, so free-name probing keeps skipping it and "target
 * already exists" checks still see it.
 */
export function worktreeTargetPath(repo: string, dirName: string): string {
  const sibling = join(dirname(repo), dirName);
  const root = usableWorktreeRoot();
  if (!root || existsSync(sibling)) return sibling;
  const parent = resolve(dirname(repo));
  return join(root, relative(parse(parent).root, parent), dirName);
}

let warnedUnusableRoot: string | undefined;

function writableWorktreeRoot(configured: string): string | undefined {
  try {
    const root = realpathSync(expandHomePath(configured));
    if (!statSync(root).isDirectory()) return undefined;
    accessSync(root, fsConstants.W_OK);
    return root;
  } catch {
    return undefined;
  }
}

/**
 * The configured `worktreeRoot` with symlinks resolved, so lock files and
 * recorded paths match the realpath cleanup computes; `undefined` when unset
 * or not an existing writable directory — `mkdir -p` would otherwise quietly
 * re-create the path of an unmounted disk on the system disk, and a disk
 * remounted read-only would fail every new worktree.
 */
function usableWorktreeRoot(): string | undefined {
  const configured = readGlobalConfig().worktreeRoot;
  if (!configured) return undefined;
  const root = writableWorktreeRoot(configured);
  if (root) {
    warnedUnusableRoot = undefined;
    return root;
  }
  if (warnedUnusableRoot !== configured) {
    warnedUnusableRoot = configured;
    logger.warn(`[git-worktree] worktreeRoot ${configured} is not an existing writable directory; creating worktrees next to their repo`);
  }
  return undefined;
}

// Placement records the real path, even when the setting names a symlink.
// Resolve the surviving ancestors/links without creating the missing target.
function pathWithMissingRoot(path: string, visited = new Set<string>()): string {
  try { return realpathSync(path); } catch { /* missing or dangling */ }
  const parent = dirname(path);
  if (parent === path || visited.has(path)) return path;
  visited.add(path);
  let link: string | undefined;
  try { link = readlinkSync(path); } catch { /* regular or missing path */ }
  return link
    ? pathWithMissingRoot(resolve(parent, link), visited)
    : join(pathWithMissingRoot(parent, visited), basename(path));
}

function recordedWorktreeRootError(target: string): Error | undefined {
  const configured = readGlobalConfig().worktreeRoot;
  if (!configured || writableWorktreeRoot(configured)) return;
  const root = resolve(expandHomePath(configured));
  for (const candidate of [root, pathWithMissingRoot(root)]) {
    const suffix = relative(candidate, target);
    if (!isAbsolute(suffix) && suffix.split(sep)[0] !== '..') {
      return new WorktreePathError(
        `worktreeRoot is unavailable: ${configured}. Restore the directory before retrying ${target}`,
        [configured, target],
      );
    }
  }
}

/** A linked worktree resolves to its repo's MAIN checkout (entry 0 of
 *  `git worktree list`), so placement and `<repo>-…` naming follow the main
 *  repo no matter which checkout the caller picked. */
async function resolveMainWorktree(dir: string): Promise<string> {
  // Retry before falling back: a linked checkout must not become the naming
  // root just because a sibling finished registering during this first scan.
  const out = await readWorktreeList(dir).catch(() => null);
  const first = out?.split('\n').find(l => l.startsWith('worktree '));
  return first ? first.slice('worktree '.length) : dir;
}

/** Read the branch currently checked out in a linked worktree. Detached HEAD and
 * local Git probe failures return undefined; callers must not guess a branch
 * from an aggregate display label. Used to recover legacy multi-worktree
 * pending records that predate exact per-repository branch persistence. */
export async function readWorktreeCurrentBranch(worktreePath: string): Promise<string | undefined> {
  const branch = await tryGit(['branch', '--show-current'], resolve(worktreePath), 5_000);
  return branch?.trim() || undefined;
}

async function reuseCompatibleWorktree(
  repo: string,
  worktreePath: string,
  branch: string,
): Promise<WorktreeCreation | null> {
  if (!existsSync(worktreePath)) return null;
  const sameRepo = await isGitWorkTree(worktreePath)
    && resolve(await resolveMainWorktree(worktreePath)) === resolve(repo);
  const actualBranch = sameRepo
    ? await tryGit(['branch', '--show-current'], worktreePath, 5_000)
    : null;
  if (!sameRepo || actualBranch !== branch) {
    throw new WorktreePathError(
      `worktree target exists but is not ${branch} in the expected repository: ${worktreePath}`,
      worktreePath,
    );
  }
  logger.info(`[git-worktree] reusing existing worktree ${worktreePath} on branch ${branch}`);
  return { path: worktreePath, branch, baseRef: branch, reused: true };
}

/**
 * `reuseExisting` lookup: the worktree at `worktreePath`, else the one this
 * repo already has checked out on `branch` wherever it lives. A deterministic
 * target (principal lane, forced topic worktree) is recomputed from the
 * current `worktreeRoot`, so after that setting changes, its earlier
 * worktree sits under the old root; git allows one worktree per branch, so
 * the branch finds it.
 */
async function reuseWorktreeForBranch(
  repo: string,
  worktreePath: string,
  branch: string,
): Promise<WorktreeCreation | null> {
  const atTarget = await reuseCompatibleWorktree(repo, worktreePath, branch);
  if (atTarget) return atTarget;
  const listing = await readWorktreeList(repo).catch(() => null);
  const registered = listing ? parseWorktreeList(listing).find(wt => wt.branch === branch) : undefined;
  if (!registered || resolve(registered.path) === resolve(repo)) return null;
  return reuseCompatibleWorktree(repo, registered.path, branch);
}

/** Lock wait on top of one holder's worst case: two fetches plus naming,
 * bounded null-HEAD fetch recovery, or a bounded failed-add cleanup. Checkout
 * never runs under the repository lock. */
const REPO_CREATION_LOCK_BASE_WAIT_MS = 180_000;
const FETCH_TIMEOUT_MS = 30_000;
const INITIALIZING_HEAD_RECOVERY_WAIT_MS = 5_000;
const INITIALIZING_HEAD_RECOVERY_POLL_MS = 10;
const TRANSIENT_WORKTREE_ADD_MAX_ATTEMPTS = 8;

/** Concurrent `git worktree add` processes run outside the repository lock so
 *  checkouts and hooks stay parallel. During a sibling add's brief metadata
 *  registration prologue (between `mkdir .git/worktrees/<name>` and finishing
 *  the `commondir` / `gitdir` / `HEAD` writes), another `worktree add` or
 *  `worktree list` scan can observe an empty or half-written metadata file and
 *  abort (`fatal: failed to read .git/worktrees/<name>/commondir: Success`). */
function isTransientWorktreeMetadataReadError(error: unknown): boolean {
  if (!(error instanceof GitWorktreeCommandError)) return false;
  // A sibling can finish registration and remove its temporary 'locked' file
  // between Git's existence check and read. Other lock errors must still fail.
  const failure = /^fatal: failed to read [^\r\n]*worktrees[\\/][^\r\n\\/]+[\\/](commondir|gitdir|HEAD|locked)'?:([^\r\n]*)/m.exec(error.stderr);
  return failure !== null && (failure[1] !== 'locked' || failure[2].trim() === 'No such file or directory');
}

interface RepoCreationLock {
  /** The repository's git common dir, shared by all of its worktrees. */
  commonDir: string;
  /** When this creation asked for the lock (before waiting for it). */
  requestedAt: number;
}

/**
 * Serialize the naming half of worktree creation per repository (keyed by its
 * git common dir, so linked-worktree inputs and symlinked paths share one lock
 * across every daemon process). Without it, concurrent automatic sessions with
 * the same seed probe the same free `wt/<slug>` and race on `git worktree add`
 * (the loser fails and silently falls back to the shared checkout), and
 * concurrent `git fetch`es collide on the remote-tracking ref lock — a
 * spurious failure under `strictFetch`.
 *
 * The lock covers fetch, naming and the reservation of the chosen name (see
 * {@link WorktreeReservation}); the checkout itself, which runs hooks and can
 * take minutes, happens after the lock is released, so a burst of sessions
 * checks out in parallel instead of queueing behind one another.
 */
async function withRepoCreationLock<T>(repo: string, fn: (lock: RepoCreationLock) => Promise<T>): Promise<T> {
  const requestedAt = Date.now();
  const commonDir = resolve(repo, await git(['rev-parse', '--git-common-dir'], repo));
  return withFileLock(join(commonDir, 'botmux-worktree-create'), () => fn({ commonDir, requestedAt }), {
    maxWaitMs: REPO_CREATION_LOCK_BASE_WAIT_MS + resolveWorktreeCreateTimeoutMs(),
  });
}

function fetchStampPath(commonDir: string, remoteBranch: string): string {
  const key = createHash('sha256').update(remoteBranch).digest('hex').slice(0, 16);
  return join(commonDir, `botmux-worktree-fetch-${key}`);
}

/**
 * Git 2.39's `worktree add` publishes the per-worktree HEAD as the null OID
 * before its internal symbolic-ref/update-ref child replaces it. A fetch in
 * that window runs `rev-list --all --alternate-refs` and rejects that pseudo-ref
 * as `fatal: bad object worktrees/<id>/HEAD`. Match that one ref, not generic
 * fetch failures or other bad objects.
 */
function badInitializingWorktreeHead(error: unknown): string | undefined {
  if (!(error instanceof GitWorktreeCommandError)) return undefined;
  const match = /^fatal: bad object (worktrees\/([^\/\r\n]+)\/HEAD)\r?$/m.exec(error.stderr);
  if (!match || match[2] === '.' || match[2] === '..') return undefined;
  return match[1];
}

/**
 * Wait only while the named HEAD still has Git's exact null-OID initialization
 * contents. Retry once it resolves to a real commit, or when a failed add has
 * removed the incomplete registration. Do not require the `locked` marker: a
 * failed add unlinks it before its exit cleanup removes the null HEAD. No
 * target or branch lock is acquired here: an add that fails must remain able to
 * reach its repository-lock cleanup after this bounded wait ends.
 */
async function waitForInitializingWorktreeHead(
  repo: string,
  commonDir: string,
  ref: string,
  deadline: number,
): Promise<boolean> {
  const headPath = join(commonDir, ref);
  for (;;) {
    let contents: string;
    try {
      contents = readFileSync(headPath, 'utf8');
    } catch (error) {
      // Git removes the incomplete admin directory before a failed add returns.
      return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
    if (!/^(?:0{40}|0{64})\r?\n$/.test(contents)) {
      // A non-null placeholder is not sufficient: prove that the replacement
      // HEAD and its object actually resolve before repeating the fetch.
      return (await tryGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], repo)) !== null;
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) return false;
    await new Promise(resolvePromise => setTimeout(
      resolvePromise,
      Math.min(INITIALIZING_HEAD_RECOVERY_POLL_MS, remaining),
    ));
  }
}

async function fetchWithInitializingHeadRecovery(
  repo: string,
  commonDir: string,
  remoteBranch: string,
): Promise<void> {
  const args = ['fetch', 'origin', remoteBranch];
  // The classifier matches English Git diagnostics. Pin both variables so a
  // translated caller locale cannot hide the transient null-HEAD signature.
  const cLocaleEnv = { LC_ALL: 'C', LANGUAGE: 'C' };
  let recoveryDeadline = 0;
  for (;;) {
    try {
      await git(args, repo, FETCH_TIMEOUT_MS, cLocaleEnv);
      return;
    } catch (error) {
      const ref = badInitializingWorktreeHead(error);
      if (!ref) throw error;
      // Any number of healthy adds can be enumerated in one burst. Bound the
      // recovery by one monotonic deadline, never by how many distinct HEADs
      // were observed. Check both before waiting and immediately before retry.
      if (!recoveryDeadline) recoveryDeadline = performance.now() + INITIALIZING_HEAD_RECOVERY_WAIT_MS;
      if (performance.now() >= recoveryDeadline) throw error;
      if (!await waitForInitializingWorktreeHead(repo, commonDir, ref, recoveryDeadline)) throw error;
      if (performance.now() >= recoveryDeadline) throw error;
    }
  }
}

/**
 * `git fetch origin <branch>`, skipped when a fetch of the same branch that
 * STARTED after this creation asked for the lock has already succeeded: that
 * fetch saw everything the remote had when this request was made, so a burst
 * of queued creations costs one or two fetches instead of one each. Only
 * called under the repository creation lock, which also orders the stamp.
 */
async function fetchOriginBranch(
  repo: string,
  lock: RepoCreationLock,
  remoteBranch: string,
  forceFetch = false,
): Promise<void> {
  const stamp = fetchStampPath(lock.commonDir, remoteBranch);
  let lastStartedAt = 0;
  try { lastStartedAt = Number(readFileSync(stamp, 'utf-8')) || 0; } catch { /* never fetched */ }
  // A strict caller requires its own fetch. Besides enforcing the strict
  // contract, this avoids treating wall-clock timestamps as a causal order
  // across a system-clock correction. The non-strict burst optimization keeps
  // its historical timestamp semantics.
  if (!forceFetch && lastStartedAt > lock.requestedAt) return;
  const startedAt = Date.now();
  await fetchWithInitializingHeadRecovery(repo, lock.commonDir, remoteBranch);
  try {
    writeFileSync(stamp, String(startedAt));
  } catch (e) {
    logger.warn(`[git-worktree] could not record fetch of ${remoteBranch}: ${e instanceof Error ? e.message : e}`);
  }
}

/** Compare paths the way git records them: symlinks resolved, even when the
 *  final component (a removed worktree) no longer exists. */
function canonicalPath(path: string): string {
  return pathWithMissingRoot(resolve(path));
}

interface RegisteredWorktreesOptions {
  /** Wall-clock deadline (Date.now() ms) bounding the listing and its transient
   *  retries. The add-retry safety probe passes the creation deadline so a slow
   *  registry scan cannot outrun the creation budget. */
  deadline?: number;
}

async function registeredWorktrees(
  repo: string,
  options: RegisteredWorktreesOptions = {},
): Promise<Array<{ path: string; branch?: string }>> {
  // This listing also authorizes destructive cleanup. Never turn a transient
  // read failure into an apparently empty registry and then delete unknown work.
  const listing = await readWorktreeList(repo, options);
  return parseWorktreeList(listing).map(wt => ({ ...wt, path: canonicalPath(wt.path) }));
}

async function readWorktreeList(repo: string, options: RegisteredWorktreesOptions = {}): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    const remaining = options.deadline === undefined ? undefined : options.deadline - Date.now();
    if (remaining !== undefined && remaining <= 0) {
      throw new Error('worktree registry listing exceeded its deadline');
    }
    try {
      const listTimeoutMs = remaining === undefined ? 10_000 : Math.max(1, Math.min(10_000, remaining));
      return await git(['worktree', 'list', '--porcelain'], repo, listTimeoutMs, cMessagesEnv());
    } catch (error) {
      if (attempt >= TRANSIENT_WORKTREE_ADD_MAX_ATTEMPTS || !isTransientWorktreeMetadataReadError(error)) {
        throw error;
      }
      const delayMs = Math.min(25 * 2 ** (attempt - 1), 400);
      if (options.deadline !== undefined && options.deadline - Date.now() <= delayMs) throw error;
      await new Promise(resolveDelay => setTimeout(resolveDelay, delayMs));
    }
  }
}

async function registeredWorktreePaths(
  repo: string,
  options?: RegisteredWorktreesOptions,
): Promise<Set<string>> {
  return new Set((await registeredWorktrees(repo, options)).map(wt => wt.path));
}

/**
 * What one creation claimed under the lock before releasing it: the target
 * directory (created empty, so name probing elsewhere sees it taken) and, when
 * the branch is new, the branch itself. Failure cleanup uses these ownership
 * markers conservatively: registered targets stay untouched, and pre-existing
 * or moved branches are never deleted.
 */
interface WorktreeReservation {
  wtPath: string;
  branch: string;
  /** The target was already a registered worktree (e.g. missing but locked). */
  registeredBefore: boolean;
  /** This creation made the (empty) target directory. */
  dirCreated: boolean;
  /** Set when this creation made the branch: the commit it pointed at. */
  createdBranchOid?: string;
}

interface PlannedWorktreeAdd {
  reservation: WorktreeReservation;
  /** Returned once `git worktree add` succeeds. */
  creation: WorktreeCreation;
  /** Describes the checkout for the success log line. */
  description: string;
}

/**
 * Best-effort rollback of an unregistered reservation. Git has no conditional
 * worktree removal keyed by registration identity: even a unique lock token is
 * separated from a later path-based remove by a replacement TOCTOU. Therefore a
 * registered target is ALWAYS retained. Only a directory with no registration
 * (or the empty directory we created under a pre-existing registration) can be
 * removed, and a new branch is deleted only while no worktree uses it and its
 * OID still matches this creation.
 */
async function releaseWorktreeReservation(
  repo: string,
  reservation: WorktreeReservation,
): Promise<void> {
  const { wtPath, branch } = reservation;
  const target = canonicalPath(wtPath);
  const emptyReservedDir = () => reservation.dirCreated && existsSync(wtPath) && readdirSync(wtPath).length === 0;
  try {
    const currentRegistration = (await registeredWorktrees(repo)).find(wt => wt.path === target);
    if ((!currentRegistration || reservation.registeredBefore) && emptyReservedDir()) rmdirSync(wtPath);
    if (reservation.createdBranchOid && !(await registeredWorktrees(repo)).some(wt => wt.branch === branch)) {
      const deleted = await tryGit(['update-ref', '-d', `refs/heads/${branch}`, reservation.createdBranchOid], repo);
      if (deleted === null && await localBranchExists(repo, branch)) {
        logger.warn(`[git-worktree] branch ${branch} moved after a failed worktree add; left in place`);
      } else if (deleted !== null) {
        // `update-ref -d` does not remove branch.<name>.remote/merge written by
        // `git branch --track`; do not leak them into a later same-named branch.
        await tryGit(['config', '--remove-section', `branch.${branch}`], repo);
      }
    }
    if (reservation.dirCreated && existsSync(wtPath)) {
      logger.warn(`[git-worktree] failed worktree target left in place: ${wtPath}`);
    }
  } catch (e) {
    logger.warn(`[git-worktree] cleanup after failed worktree add errored for ${wtPath}: ${e instanceof Error ? e.message : e}`);
  }
}

/**
 * Create a linked worktree for `repoPath`, placed by {@link worktreeTargetPath}
 * relative to the repo's MAIN checkout (a linked-worktree input is resolved
 * back to the main one first).
 *
 * - No `branch` given, `slug` yields a latin slug → auto-pick `wt/<slug>`
 *   (or `-2` etc.), dir `<repo>-wt-<slug>`.
 * - No `branch`/`slug` (or a `slug` with no latin/digit tokens, e.g. all-CJK)
 *   → auto-pick `wt/N` (first free N), dir `<repo>-wt-N`.
 * - `branch` given and exists locally → check it out into the worktree.
 * - `branch` given and exists remotely → create a local tracking branch from it.
 * - `branch` given and new → create it from the remote default branch.
 *
 * The base ref is fetched first so the worktree starts from the remote's
 * latest state; fetch failure degrades to the local (possibly stale) ref.
 * Fetch, name probing and the reservation run under the per-repository
 * creation lock ({@link withRepoCreationLock}); the checkout runs after it.
 */
async function createRepoWorktreeUnlocked(
  repoPath: string,
  opts: CreateRepoWorktreeOptions = {},
  lockedTarget?: string,
): Promise<WorktreeCreation> {
  const startDir = resolve(repoPath);
  await git(['rev-parse', '--git-dir'], startDir); // not a repo → throw early
  const repo = await resolveMainWorktree(startDir);
  // Deterministic callers hold their target lock before planning; an automatic
  // unnamed target takes it after planning and before add. Branch locks nest
  // inside target locks in both forms.
  const planned = await withRepoCreationLock(repo, lock => planWorktreeUnderLock(repo, opts, lock, lockedTarget));
  if (!('reservation' in planned)) return planned;
  const add = () => addReservedWorktree(repo, planned, !!opts.reuseExisting, !!opts.branch?.trim());
  return opts.worktreePath || opts.branch?.trim()
    ? add()
    : withWorktreeTargetLock(planned.reservation.wtPath, add);
}

async function planWorktreeUnderLock(
  repo: string,
  opts: CreateRepoWorktreeOptions,
  lock: RepoCreationLock,
  lockedTarget?: string,
): Promise<WorktreeCreation | PlannedWorktreeAdd> {
  const baseRef = opts.baseRef?.trim() || await resolveBaseRef(repo);
  if (baseRef.startsWith('origin/')) {
    const remoteBranch = baseRef.slice('origin/'.length);
    try {
      await fetchOriginBranch(repo, lock, remoteBranch, opts.strictFetch === true);
    } catch (e) {
      if (opts.strictFetch) throw e;
      logger.warn(`[git-worktree] fetch origin ${remoteBranch} failed, using local ref: ${e instanceof Error ? e.message : e}`);
    }
  }

  const repoBase = basename(repo);
  const registered = await registeredWorktreePaths(repo);
  // A registered worktree whose directory is gone (unmounted, or missing but
  // locked) still owns its path: `worktree add` there would fail.
  const occupied = (path: string) => existsSync(path) || registered.has(canonicalPath(path));

  let branch = opts.branch?.trim() ?? '';
  let wtPath: string;
  const explicitPath = opts.worktreePath ? resolve(opts.worktreePath) : undefined;
  // Sanitize the auto-name seed up front: a slug with no latin/digit tokens
  // (e.g. all-CJK) collapses to nothing → fall through to the `wt/N` path
  // rather than throwing or emitting an opaque hash.
  const slug = branch ? undefined : slugFromWorktreeText(opts.slug);
  if (branch) {
    wtPath = explicitPath ?? lockedTarget ?? worktreeTargetPath(repo, `${repoBase}-${dirSuffixForBranch(branch)}`);
    if (existsSync(wtPath) && !opts.reuseExisting) throw new WorktreePathError(`worktree target already exists: ${wtPath}`, wtPath);
  } else if (slug) {
    if (explicitPath) {
      for (let n = 1;; n++) {
        if (n > 1000) throw new Error(`no free wt/${slug} slot under 1000`);
        const candidateSlug = n === 1 ? slug : `${slug}-${n}`;
        const candidateBranch = `wt/${candidateSlug}`;
        if ((await localBranchExists(repo, candidateBranch)) ||
          (await remoteBranchExists(repo, candidateBranch))) continue;
        branch = candidateBranch;
        wtPath = explicitPath;
        break;
      }
      if (existsSync(wtPath) && !opts.reuseExisting) throw new WorktreePathError(`worktree target already exists: ${wtPath}`, wtPath);
    } else {
      for (let n = 1;; n++) {
        if (n > 1000) throw new Error(`no free wt/${slug} slot under 1000`);
        const candidateSlug = n === 1 ? slug : `${slug}-${n}`;
        const candidateBranch = `wt/${candidateSlug}`;
        const candPath = worktreeTargetPath(repo, `${repoBase}-${dirSuffixForBranch(candidateBranch)}`);
        if (occupied(candPath) ||
          (await localBranchExists(repo, candidateBranch)) ||
          (await remoteBranchExists(repo, candidateBranch))) continue;
        branch = candidateBranch;
        wtPath = candPath;
        break;
      }
    }
  } else {
    if (explicitPath) {
      let n = 1;
      for (;; n++) {
        if (n > 1000) throw new Error('no free wt/N slot under 1000');
        if (await localBranchExists(repo, `wt/${n}`)) continue;
        branch = `wt/${n}`;
        wtPath = explicitPath;
        break;
      }
      if (existsSync(wtPath) && !opts.reuseExisting) throw new WorktreePathError(`worktree target already exists: ${wtPath}`, wtPath);
    } else {
      let n = 1;
      for (;; n++) {
        if (n > 1000) throw new Error('no free wt/N slot under 1000');
        const candPath = worktreeTargetPath(repo, `${repoBase}-wt-${n}`);
        if (occupied(candPath) || (await localBranchExists(repo, `wt/${n}`))) continue;
        branch = `wt/${n}`;
        wtPath = candPath;
        break;
      }
    }
  }

  if (opts.reuseExisting) {
    const reused = await reuseWorktreeForBranch(repo, wtPath, branch);
    if (reused) return reused;
  }

  const rootError = explicitPath && recordedWorktreeRootError(wtPath);
  if (rootError) throw rootError;
  mkdirSync(dirname(wtPath), { recursive: true });

  // Reserve the target directory: from here on every other creation's name
  // probe sees it taken, and `worktree add` accepts an existing empty dir.
  try {
    mkdirSync(wtPath);
  } catch (e: any) {
    if (e?.code === 'EEXIST') throw new WorktreePathError(`worktree target already exists: ${wtPath}`, wtPath);
    throw e;
  }
  const reservation: WorktreeReservation = {
    wtPath,
    branch,
    registeredBefore: registered.has(canonicalPath(wtPath)),
    dirCreated: true,
  };
  try {
    const planned = await reserveBranch(repo, opts, lock, branch, baseRef);
    if (planned.createdBranchOid) reservation.createdBranchOid = planned.createdBranchOid;
    return {
      reservation,
      creation: { path: wtPath, branch, baseRef: planned.baseRef },
      description: planned.description,
    };
  } catch (error) {
    // No add was attempted; rollback still leaves any registration untouched.
    await releaseWorktreeReservation(repo, reservation);
    throw error;
  }
}

async function createBranch(repo: string, branch: string, startRef: string, track: boolean): Promise<string> {
  // The same `git branch` `worktree add -b` runs, so upstream defaults match.
  // `--` keeps a requested name such as `-d` from being read as an option.
  const branchArgs = ['branch', ...(track ? ['--track'] : []), '--', branch, startRef];
  let startOid: string;
  try {
    // Resolve BEFORE creating the ref. Reading the new ref afterwards could
    // capture somebody else's intervening update and authorize its deletion.
    startOid = await git(['rev-parse', '--verify', '--end-of-options', `${startRef}^{commit}`], repo);
  } catch (error) {
    // This read is part of branch creation; keep the existing user-facing
    // failure stage instead of reclassifying it as a generic precheck.
    if (error instanceof GitWorktreeCommandError) {
      throw new GitWorktreeCommandError(error.message, branchArgs, error.stderr);
    }
    throw error;
  }
  await git(branchArgs, repo);
  return startOid;
}

/** Pick (and, when new, create) the branch the reserved worktree checks out. */
async function reserveBranch(
  repo: string,
  opts: CreateRepoWorktreeOptions,
  lock: RepoCreationLock,
  branch: string,
  baseRef: string,
): Promise<{ baseRef: string; createdBranchOid?: string; description: string }> {
  // Existing branch: check it out as-is (git rejects it if the branch is
  // already checked out in another worktree — surface that error verbatim).
  const existing = { baseRef: branch, description: `on existing branch ${branch}` };
  if (await localBranchExists(repo, branch)) return existing;

  if (opts.branch?.trim() && !opts.ignoreRemoteBranch) {
    try {
      await fetchOriginBranch(repo, lock, branch, opts.strictFetch === true);
    } catch (e) {
      if (opts.strictFetch) throw e;
      logger.warn(`[git-worktree] fetch origin ${branch} failed, checking local remote ref: ${e instanceof Error ? e.message : e}`);
    }
    // The fetch can take seconds: a branch someone made meanwhile is theirs to
    // check out, never one this creation may delete on failure.
    if (await localBranchExists(repo, branch)) return existing;

    const remoteRef = `origin/${branch}`;
    if (await remoteBranchExists(repo, branch)) {
      return {
        baseRef: remoteRef,
        createdBranchOid: await createBranch(repo, branch, remoteRef, true),
        description: `tracking ${remoteRef}`,
      };
    }
  }

  return {
    baseRef,
    createdBranchOid: await createBranch(repo, branch, baseRef, false),
    description: `(branch ${branch} from ${baseRef})`,
  };
}

async function addWorktreeWithTransientMetadataRetry(
  repo: string,
  wtPath: string,
  branch: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const target = canonicalPath(wtPath);
  let lastError: unknown;
  for (let attempt = 1; ; attempt++) {
    const remaining = deadline - Date.now();
    // Once the creation budget is spent, never launch another add (which would
    // otherwise run with a ~1ms timeout); surface the original metadata error.
    if (remaining <= 0 && lastError !== undefined) throw lastError;
    try {
      await git(['worktree', 'add', wtPath, branch], repo, Math.max(1, remaining), cMessagesEnv());
      return;
    } catch (error) {
      lastError = error;
      if (attempt >= TRANSIENT_WORKTREE_ADD_MAX_ATTEMPTS || !isTransientWorktreeMetadataReadError(error)) {
        throw error;
      }
      // Only retry when git aborted in its pre-checkout metadata scan before
      // writing anything to our reserved directory or registering our worktree.
      if (existsSync(wtPath) && readdirSync(wtPath).length > 0) throw error;
      const delayMs = Math.min(25 * 2 ** (attempt - 1), 400);
      if (deadline - Date.now() <= delayMs) throw error;
      await new Promise(resolveDelay => setTimeout(resolveDelay, delayMs));
      if (existsSync(wtPath) && readdirSync(wtPath).length > 0) throw error;
      if (deadline - Date.now() <= 0) throw error;
      let alreadyRegistered = false;
      try {
        // Bound the probe (and its own retries) by the same creation deadline.
        alreadyRegistered = (await registeredWorktreePaths(repo, { deadline })).has(target);
      } catch {
        throw error;
      }
      if (alreadyRegistered) throw error;
      if (deadline - Date.now() <= 0) throw error;
    }
  }
}

async function addReservedWorktree(
  repo: string,
  planned: PlannedWorktreeAdd,
  reuseExisting: boolean,
  branchLockHeld: boolean,
): Promise<WorktreeCreation> {
  const { reservation } = planned;
  const { wtPath, branch } = reservation;
  const run = async (): Promise<WorktreeCreation> => {
    try {
      await addWorktreeWithTransientMetadataRetry(repo, wtPath, branch, resolveWorktreeCreateTimeoutMs());
    } catch (error) {
      const handleFailure = async (): Promise<WorktreeCreation> => {
        if (reuseExisting && existsSync(wtPath) && readdirSync(wtPath).length > 0) {
          // A failed `worktree add` can still leave a complete, usable checkout
          // (e.g. a post-checkout hook exited non-zero after the files were
          // written). Preserve the historical reuseExisting salvage. Only a
          // conclusively empty reservation may bypass this probe for cleanup:
          // any repo/branch verification error on a non-empty target must keep
          // the site intact rather than becoming destructive on unknown state.
          const salvaged = await reuseWorktreeForBranch(repo, wtPath, branch);
          if (salvaged) return salvaged;
        }
        // Repository cleanup is serialized with every later plan. The branch
        // lock surrounding this whole add also prevents an earlier or later
        // same-branch creator from having an unobserved outstanding add.
        await withRepoCreationLock(repo, () => releaseWorktreeReservation(repo, reservation));
        if (reuseExisting) {
          const reused = await reuseWorktreeForBranch(repo, wtPath, branch);
          if (reused) return reused;
        }
        throw error;
      };
      return handleFailure();
    }
    logger.info(`[git-worktree] created ${wtPath} ${planned.description}`);
    return planned.creation;
  };
  return branchLockHeld ? run() : withWorktreeBranchLock(repo, branch, run);
}


/**
 * Serialize one branch through its add and any failure cleanup. Explicit
 * branches acquire this before planning; auto-named branches acquire it after
 * planning and before add. The lock key lives in the common git dir, so linked
 * checkouts and daemon processes share it. Lock order is target → branch →
 * repository everywhere; no branch holder waits for a target while holding it.
 */
async function withWorktreeBranchLock<T>(
  repoPath: string,
  branch: string,
  fn: () => Promise<T>,
): Promise<T> {
  const repo = resolve(repoPath);
  const commonDir = resolve(repo, await git(['rev-parse', '--git-common-dir'], repo));
  const key = createHash('sha256').update(branch).digest('hex');
  return withFileLock(join(commonDir, `botmux-worktree-branch-${key}`), () => fn(), {
    maxWaitMs: REPO_CREATION_LOCK_BASE_WAIT_MS + resolveWorktreeCreateTimeoutMs(),
  });
}

export function withWorktreeTargetLock<T>(
  worktreePath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const target = resolve(worktreePath);
  mkdirSync(dirname(target), { recursive: true });
  return lockExistingParent(target, fn);
}

function lockExistingParent<T>(target: string, fn: () => Promise<T>): Promise<T> {
  // Invoke fn with no arguments: withFileLock may inject a lock lease as its
  // first callback argument, and forwarding it positionally would be read by
  // createRepoWorktreeAndCommit's `run(lockedWorktree?)` as a reused creation.
  return withFileLock(target, () => fn(), { maxWaitMs: 180_000 });
}

async function withWorktreeCreationLock<T>(
  repoPath: string, target: string, branch: string | undefined, reuseExisting: boolean,
  run: (reused?: WorktreeCreation) => Promise<T>,
): Promise<T> {
  // The lock creates its parent directory before running the callback.
  const rootError = recordedWorktreeRootError(target);
  if (!rootError) return withWorktreeTargetLock(target, run);
  // Normalize exactly like createRepoWorktreeUnlocked does (opts.branch is
  // trimmed there before any branch comparison); a whitespace-padded branch
  // must match the registered branch instead of failing the reuse check.
  const wantedBranch = branch?.trim() || undefined;
  // The same branch may already live on a healthy volume. Only reuse that
  // verified checkout, under its own lock. Never create the offline target.
  const repo = await resolveMainWorktree(resolve(repoPath));
  const found = reuseExisting && wantedBranch && await reuseWorktreeForBranch(repo, resolve(target), wantedBranch);
  if (!found) throw rootError;
  return lockExistingParent(found.path, async () => {
    const existing = await reuseCompatibleWorktree(repo, found.path, found.branch);
    if (!existing) throw rootError;
    return run(existing);
  });
}

async function createRepoWorktreeWithBranchLock(
  repoPath: string,
  opts: CreateRepoWorktreeOptions,
): Promise<WorktreeCreation> {
  const branch = opts.branch?.trim();
  if (branch && !opts.worktreePath) {
    // Freeze the computed target before acquiring locks so two branch spellings
    // that flatten to one path still share it. Passing it through also prevents
    // a concurrent worktreeRoot change from moving planning outside the lock.
    const repo = await resolveMainWorktree(resolve(repoPath));
    const target = worktreeTargetPath(repo, `${basename(repo)}-${dirSuffixForBranch(branch)}`);
    return withWorktreeTargetLock(target, () => withWorktreeBranchLock(
      repo,
      branch,
      () => createRepoWorktreeUnlocked(repoPath, opts, target),
    ));
  }
  return branch
    ? withWorktreeBranchLock(repoPath, branch, () => createRepoWorktreeUnlocked(repoPath, opts))
    : createRepoWorktreeUnlocked(repoPath, opts);
}

export async function createRepoWorktreeAndCommit<T>(
  repoPath: string,
  opts: CreateRepoWorktreeOptions,
  commit: (creation: WorktreeCreation) => Promise<T>,
): Promise<{ creation: WorktreeCreation; result: T }> {
  const run = async (lockedWorktree?: WorktreeCreation) => {
    const creation = lockedWorktree ?? await createRepoWorktreeWithBranchLock(repoPath, opts);
    const finish = async () => {
      if (opts.ignoreRemoteBranch) {
        await tryGit(['branch', '--unset-upstream'], creation.path, 5_000);
      }
      return { creation, result: await commit(creation) };
    };
    const targetAlreadyLocked = lockedWorktree
      || (!!opts.worktreePath && resolve(creation.path) === resolve(opts.worktreePath));
    if (targetAlreadyLocked || (!opts.worktreePath && !opts.reuseExisting)) return finish();
    // Reused by branch from an earlier root: cleanup locks that real path. This
    // also covers an implicit requested target frozen under the new root.
    return withWorktreeTargetLock(creation.path, async () => {
      if (!existsSync(creation.path)) throw new WorktreePathError(`reused worktree was removed: ${creation.path}`, creation.path);
      return finish();
    });
  };
  return opts.worktreePath
    ? withWorktreeCreationLock(repoPath, opts.worktreePath, opts.branch, opts.reuseExisting === true, run)
    : run();
}

export async function createRepoWorktree(
  repoPath: string,
  opts: CreateRepoWorktreeOptions = {},
): Promise<WorktreeCreation> {
  const run = async (lockedWorktree?: WorktreeCreation) => {
    const creation = lockedWorktree ?? await createRepoWorktreeWithBranchLock(repoPath, opts);
    if (opts.ignoreRemoteBranch) {
      await tryGit(['branch', '--unset-upstream'], creation.path, 5_000);
    }
    return creation;
  };
  return opts.worktreePath
    ? withWorktreeCreationLock(repoPath, opts.worktreePath, opts.branch, opts.reuseExisting === true, run)
    : run();
}


/**
 * Push a freshly created worktree branch to origin (`push -u`). Used by the
 * riff flow: the remote sandbox clones from origin, so a local-only worktree
 * branch is invisible to it — pushing the branch pointer (no new objects,
 * seconds) lets the riff task pin the new branch. Throws on failure; callers
 * degrade to the default-branch fallback with a warning.
 */
export async function pushWorktreeBranch(worktreePath: string, branch: string): Promise<void> {
  await git(['push', '-u', 'origin', branch], resolve(worktreePath), 60_000);
  logger.info(`[git-worktree] pushed branch ${branch} to origin (${worktreePath})`);
}



export interface WorktreeSafetyStatus {
  /** True when either ordinary Git changes or ignored local content exists. */
  dirty: boolean;
  /** Aggregate count/list retained for deletion gates and existing callers. */
  dirtyCount: number;
  dirtyFiles: string[];
  uncommittedCount: number;
  uncommittedFiles: string[];
  ignoredCount: number;
  ignoredFiles: string[];
  ahead: number;
  /** False when no upstream/base ref or a failed Git probe leaves publication
   *  status unknown. Optional for older callers; destructive paths require true. */
  aheadKnown?: boolean;
  unpushedCommits: string[];
  /** Stable snapshot used to reject stale destructive confirmation cards. */
  fingerprint: string;
}

interface SafetyStatusEntry {
  status: string;
  /** Path shown to the caller, relative to the top-level worktree. */
  path: string;
  /** Repository whose porcelain output produced this entry. */
  repoDir: string;
  /** Path relative to repoDir, used for content hashing. */
  localPath: string;
}

/** Stream porcelain v1's NUL form so a large ignored directory cannot exceed
 * execFile's 1 MiB stdout buffer. Paths are never C-quoted in this form. */
function gitPorcelainZ(
  args: string[],
  repoDir: string,
  prefix = '',
  timeoutMs = 10_000,
): Promise<SafetyStatusEntry[]> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('git', args, { cwd: repoDir, stdio: ['ignore', 'pipe', 'pipe'] });
    const entries: SafetyStatusEntry[] = [];
    let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let stderr = '';
    let skipRenameSource = false;
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (error) rejectPromise(error);
      else resolvePromise(entries);
    };
    const consume = (record: string) => {
      if (skipRenameSource) {
        skipRenameSource = false;
        return;
      }
      if (record.length < 4) return;
      const status = record.slice(0, 2);
      const localPath = record.slice(3);
      entries.push({ status, localPath, repoDir, path: prefix ? `${prefix}/${localPath}` : localPath });
      // Rename/copy destinations are followed by the source path as a second
      // NUL record. Only the destination above exists in the worktree.
      skipRenameSource = /[RC]/.test(status);
    };

    child.stdout.on('data', (chunk: Buffer) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let nul = pending.indexOf(0);
      while (nul >= 0) {
        consume(pending.subarray(0, nul).toString('utf8'));
        pending = pending.subarray(nul + 1);
        nul = pending.indexOf(0);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 65_536) stderr += chunk.toString('utf8');
    });
    child.on('error', error => finish(error));
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (settled) return;
      if (pending.length) consume(pending.toString('utf8'));
      if (timedOut) {
        finish(new Error(`git status timed out after ${timeoutMs}ms`));
      } else if (code !== 0) {
        finish(new Error(stderr.trim() || `git status exited with code ${code ?? signal ?? 'unknown'}`));
      } else {
        finish();
      }
    });
    timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
  });
}

async function safetyStatusEntries(dir: string): Promise<SafetyStatusEntry[]> {
  const entries = await gitPorcelainZ([
    'status', '--porcelain=v1', '-z', '--ignored=matching', '--untracked-files=normal',
  ], dir, '', 10_000);
  const submodules = await gitRaw([
    'submodule', 'foreach', '--quiet', '--recursive', 'printf "%s\\0" "$displaypath"',
  ], dir, 10_000);
  for (const path of submodules.split('\0').filter(Boolean)) {
    const submoduleDir = join(dir, path);
    entries.push(...await gitPorcelainZ([
      'status', '--porcelain=v1', '-z', '--ignored=matching', '--untracked-files=normal',
    ], submoduleDir, path, 10_000));
  }
  return entries;
}

interface SafetyContentEntry {
  path: string;
  repoDir: string;
  localPath: string;
}

const SAFETY_HASH_BATCH_PATHS = 500;
const SAFETY_HASH_BATCH_BYTES = 64 * 1024;

function safetyHashBatches<T extends { localPath: string }>(entries: T[]): T[][] {
  const batches: T[][] = [];
  let batch: T[] = [];
  let bytes = 0;
  for (const entry of entries) {
    const entryBytes = Buffer.byteLength(entry.localPath) + 1;
    if (batch.length && (batch.length >= SAFETY_HASH_BATCH_PATHS || bytes + entryBytes > SAFETY_HASH_BATCH_BYTES)) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(entry);
    bytes += entryBytes;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

async function safetyContentRows(entries: SafetyContentEntry[]): Promise<string[]> {
  const rows = new Array<string>(entries.length);
  const regularByRepo = new Map<string, Array<SafetyContentEntry & { index: number }>>();
  for (const [index, entry] of entries.entries()) {
    const absolute = join(entry.repoDir, entry.localPath.replace(/\/$/, ''));
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(absolute);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        rows[index] = `${entry.path}\0<missing>`;
        continue;
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      // Hash the link itself. Never let an ignored dependency link pull an
      // external/shared directory into this worktree's confirmation snapshot.
      const digest = createHash('sha256')
        .update('symlink\0')
        .update(readlinkSync(absolute))
        .digest('hex');
      rows[index] = `${entry.path}\0${digest}`;
      continue;
    }
    if (stat.isDirectory()) {
      // Expanded porcelain records carry descendant content separately; the
      // path/status row already fingerprints the directory marker itself.
      const digest = createHash('sha256').update('directory\0').digest('hex');
      rows[index] = `${entry.path}\0${digest}`;
      continue;
    }
    if (!stat.isFile()) {
      const digest = createHash('sha256')
        .update(`special\0${stat.mode}\0${stat.size}\0${stat.mtimeMs}`)
        .digest('hex');
      rows[index] = `${entry.path}\0${digest}`;
      continue;
    }
    const group = regularByRepo.get(entry.repoDir) ?? [];
    group.push({ ...entry, index });
    regularByRepo.set(entry.repoDir, group);
  }

  // Batch ordinary files to avoid one git process per ignored dependency.
  // argv preserves every filename (including newlines) and `--` protects paths
  // beginning with a dash; output order matches input order.
  for (const [repoDir, regularEntries] of regularByRepo) {
    for (const batch of safetyHashBatches(regularEntries)) {
      const output = await gitRaw([
        'hash-object', '--no-filters', '--', ...batch.map(entry => entry.localPath),
      ], repoDir, 30_000);
      const hashes = output ? output.split('\n') : [];
      if (hashes.length !== batch.length) {
        throw new Error(`git hash-object returned ${hashes.length} hashes for ${batch.length} paths`);
      }
      for (let i = 0; i < batch.length; i++) {
        rows[batch[i].index] = `${batch[i].path}\0${hashes[i]}`;
      }
    }
  }
  return rows;
}

export async function worktreeSafetyStatus(worktreePath: string): Promise<WorktreeSafetyStatus> {
  const dir = resolve(worktreePath);
  const statusEntries = await safetyStatusEntries(dir);
  const status = statusEntries.map(entry => `${entry.status} ${entry.path}`).join('\n');
  const allDirtyFiles = statusEntries.map(entry => entry.path);
  const dirtyFiles = allDirtyFiles.slice(0, 20);
  const uncommittedEntries = statusEntries.filter(entry => entry.status !== '!!');
  const ignoredEntries = statusEntries.filter(entry => entry.status === '!!');
  const uncommittedFiles = uncommittedEntries.map(entry => entry.path).slice(0, 20);
  const ignoredFiles = ignoredEntries.map(entry => entry.path).slice(0, 20);
  let ahead = 0;
  let aheadKnown = false;
  let unpushedCommits: string[] = [];
  const head = await tryGit(['rev-parse', '--verify', 'HEAD'], dir, 5_000) ?? '';
  const upstream = await tryGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], dir, 5_000);
  const readAhead = async (range: string): Promise<number | undefined> => {
    const count = await tryGit(['rev-list', '--count', range], dir, 10_000);
    if (count === null || !/^\d+$/.test(count)) return undefined;
    return Number.parseInt(count, 10);
  };
  if (upstream) {
    const count = await readAhead(`${upstream}..HEAD`);
    if (count !== undefined) {
      ahead = count;
      aheadKnown = true;
    }
    if (ahead > 0) {
      const commits = await tryGit(['log', '--oneline', '--max-count=10', `${upstream}..HEAD`], dir, 10_000);
      unpushedCommits = commits?.split('\n').map(line => line.trim()).filter(Boolean) ?? [];
    }
  } else {
    const base = await tryGit(['merge-base', 'HEAD', 'origin/HEAD'], dir, 5_000)
      ?? await tryGit(['merge-base', 'HEAD', 'origin/main'], dir, 5_000)
      ?? await tryGit(['merge-base', 'HEAD', 'origin/master'], dir, 5_000);
    if (head && base) {
      if (head === base) {
        aheadKnown = true;
      } else {
        const count = await readAhead(`${base}..HEAD`);
        if (count !== undefined) {
          ahead = count;
          aheadKnown = true;
        }
        if (ahead > 0) {
          const commits = await tryGit(['log', '--oneline', '--max-count=10', `${base}..HEAD`], dir, 10_000);
          unpushedCommits = commits?.split('\n').map(line => line.trim()).filter(Boolean) ?? [];
        }
      }
    }
  }
  // `git status` records paths and states, not bytes. Hash the current worktree
  // content for every dirty entry so an already-dirty file changing between the
  // confirmation card and deletion invalidates the confirmation. Regular files
  // use `git hash-object`; symlinks hash their link text without dereferencing;
  // a directory marker is expanded with the traditional ignored view so ignored
  // directory contents participate without changing the compact display list.
  const contentEntries: SafetyContentEntry[] = [];
  const expandedByRepo = new Map<string, Promise<SafetyStatusEntry[]>>();
  for (const entry of statusEntries) {
    const path = entry.path;
    const localPath = entry.localPath;
    if (localPath.endsWith('/')) {
      let expanded = expandedByRepo.get(entry.repoDir);
      if (!expanded) {
        expanded = gitPorcelainZ([
          'status', '--porcelain=v1', '-z', '--ignored=traditional', '--untracked-files=all',
        ], entry.repoDir, '', 10_000);
        expandedByRepo.set(entry.repoDir, expanded);
      }
      for (const nestedEntry of await expanded) {
        if (!nestedEntry.localPath.startsWith(localPath)) continue;
        const displayPath = path.slice(0, path.length - localPath.length) + nestedEntry.localPath;
        contentEntries.push({
          path: displayPath,
          repoDir: entry.repoDir,
          localPath: nestedEntry.localPath,
        });
      }
      continue;
    }
    contentEntries.push({ path, repoDir: entry.repoDir, localPath });
  }
  const contentRows = await safetyContentRows(contentEntries);
  // `write-tree` rejects unresolved conflicts. `ls-files --stage` serializes
  // every index entry (including stages 1/2/3), so it remains content-sensitive
  // for both ordinary staged changes and conflicted indexes.
  const indexTree = await gitRaw(['ls-files', '--stage', '-z'], dir, 10_000);
  const submodulePaths = (await gitRaw([
    'submodule', 'foreach', '--quiet', '--recursive', 'printf "%s\\0" "$displaypath"',
  ], dir, 10_000)).split('\0').filter(Boolean);
  const submoduleIndexes: { path: string; head: string; index: string }[] = [];
  for (const path of submodulePaths) {
    const submoduleDir = join(dir, path);
    submoduleIndexes.push({
      path,
      head: await gitRaw(['rev-parse', '--verify', 'HEAD'], submoduleDir, 5_000),
      index: await gitRaw(['ls-files', '--stage', '-z'], submoduleDir, 10_000),
    });
  }
  const fingerprint = createHash('sha256')
    .update(JSON.stringify({ head, upstream: upstream ?? '', indexTree, submoduleIndexes, status, contentRows, ahead, unpushedCommits }))
    .digest('hex');
  return {
    dirty: statusEntries.length > 0,
    dirtyCount: allDirtyFiles.length,
    dirtyFiles,
    uncommittedCount: uncommittedEntries.length,
    uncommittedFiles,
    ignoredCount: ignoredEntries.length,
    ignoredFiles,
    ahead,
    aheadKnown,
    unpushedCommits,
    fingerprint,
  };
}

export async function mainWorktreeFor(dir: string): Promise<string> {
  return resolveMainWorktree(resolve(dir));
}

/** Root of the specific worktree containing `dir`, not the main checkout. */
export async function worktreeRootFor(dir: string): Promise<string | null> {
  const root = await tryGit(['rev-parse', '--show-toplevel'], resolve(dir), 5_000);
  return root ? resolve(root) : null;
}

export async function isLinkedWorktree(dir: string): Promise<boolean> {
  const resolved = resolve(dir);
  try {
    return resolve(await resolveMainWorktree(resolved)) !== resolved;
  } catch {
    return false;
  }
}

/** Remove a worktree created by {@link createRepoWorktree}. Used to roll back the
 *  worktrees already built when a later repo in a multi-repo batch fails — leaves
 *  the branch in place (it may be a pre-existing branch we only checked out, and a
 *  dangling auto-named branch is harmless) and only detaches/deletes the worktree
 *  dir so a retry doesn't trip over "worktree target already exists". */
export async function removeRepoWorktree(repo: string, worktreePath: string): Promise<void> {
  await git(['worktree', 'remove', '--force', worktreePath], repo, 30_000);
  logger.info(`[git-worktree] removed worktree ${worktreePath}`);
}

/** `git worktree remove` WITHOUT `--force`: git itself still refuses a worktree
 *  with modified or untracked files, a locked one, or one holding submodules.
 *  Ignored content goes with the directory; the branch is always kept. */
export async function removeCleanWorktree(repo: string, worktreePath: string): Promise<void> {
  await git(['worktree', 'remove', worktreePath], repo, 30_000);
  logger.info(`[git-worktree] removed clean worktree ${worktreePath}`);
}

export interface AtomicCleanWorktreeRemovalExpectation {
  identity: { dev: number; ino: number; ctimeMs: number };
  branch: string;
}

export interface AtomicCleanWorktreeRollbackState extends AtomicCleanWorktreeRemovalExpectation {
  claim: string;
  repo: string;
  phase: 'prepared' | 'claimed' | 'deleting' | 'entries-removed' | 'admin-removed' | 'removed';
  updatedAt: number;
}

/** Durable journal adapter backed by the ownership store in production. */
export interface AtomicCleanWorktreeRollbackJournal {
  load(): AtomicCleanWorktreeRollbackState | undefined;
  save(state: AtomicCleanWorktreeRollbackState): void;
  clear(): void;
}

interface DirectoryStat {
  dev: number;
  ino: number;
  ctimeMs: number;
  isDirectory(): boolean;
}

function directoryIdentity(stat: DirectoryStat, path: string) {
  if (!stat.isDirectory()) throw new WorktreePathError(`not a directory: ${path}`, path);
  return { dev: stat.dev, ino: stat.ino, ctimeMs: stat.ctimeMs };
}

function sameInode(a: { dev: number; ino: number }, b: { dev: number; ino: number }): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function saveRollbackPhase(
  journal: AtomicCleanWorktreeRollbackJournal | undefined,
  state: AtomicCleanWorktreeRollbackState,
  phase: AtomicCleanWorktreeRollbackState['phase'],
): void {
  state.phase = phase;
  state.updatedAt = Date.now();
  journal?.save({ ...state, identity: { ...state.identity } });
}

/** Locate exactly the admin entry whose gitdir names this checkout. Metadata
 * deletion never traverses/removes the checkout path itself. */
async function worktreeAdminDir(repo: string, worktreePath: string): Promise<string | null> {
  const commonOut = await git(['rev-parse', '--git-common-dir'], repo);
  const common = resolve(repo, commonOut);
  const root = join(common, 'worktrees');
  if (!existsSync(root)) return null;
  const expectedGitdir = resolve(worktreePath, '.git');
  const matches: string[] = [];
  for (const id of readdirSync(root)) {
    const admin = join(root, id);
    const stat = lstatSync(admin);
    if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
    try {
      const raw = readFileSync(join(admin, 'gitdir'), 'utf8').trim();
      if (raw && resolve(raw) === expectedGitdir) matches.push(admin);
    } catch { /* incomplete/foreign admin entries are not ownership proof */ }
  }
  if (matches.length > 1) throw new WorktreePathError(`multiple Git registrations name ${worktreePath}`, worktreePath);
  return matches[0] ?? null;
}

function removeWorktreeAdmin(admin: string): void {
  const stat = lstatSync(admin);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`unsafe worktree admin path: ${admin}`);
  rmSync(admin, { recursive: true, force: false });
}

function directoryFdRoot(fd: number): string {
  if (process.platform === 'linux') return `/proc/self/fd/${fd}`;
  if (process.platform === 'darwin') return `/dev/fd/${fd}`;
  throw new Error(`FD-bound worktree deletion is unsupported on ${process.platform}`);
}

interface WorktreeSnapshotEntry {
  segments: string[];
  dev: bigint;
  ino: bigint;
  size: bigint;
  mode: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  directory: boolean;
  symlink: boolean;
}

type WorktreeSnapshot = { root: WorktreeSnapshotEntry; entries: WorktreeSnapshotEntry[] };

function snapshotEntry(path: string, segments: string[]): WorktreeSnapshotEntry {
  const stat = lstatSync(path, { bigint: true });
  return {
    segments, dev: stat.dev, ino: stat.ino, size: stat.size, mode: stat.mode,
    mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs,
    directory: stat.isDirectory(), symlink: stat.isSymbolicLink(),
  };
}

function sameSnapshotEntry(a: WorktreeSnapshotEntry, b: WorktreeSnapshotEntry): boolean {
  return a.segments.join('/') === b.segments.join('/') && a.dev === b.dev && a.ino === b.ino
    && a.size === b.size && a.mode === b.mode && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
    && a.directory === b.directory && a.symlink === b.symlink;
}

function readWorktreeSnapshot(rootPath: string): WorktreeSnapshot {
  const root = snapshotEntry(rootPath, []);
  const entries: WorktreeSnapshotEntry[] = [];
  const walk = (path: string, segments: string[]): void => {
    for (const raw of readdirSync(path, { withFileTypes: true })) {
      const childSegments = [...segments, raw.name];
      const childPath = join(path, raw.name);
      const entry = snapshotEntry(childPath, childSegments);
      if (entry.dev !== root.dev) throw new Error(`refusing to cross mount point in claimed worktree: ${childPath}`);
      entries.push(entry);
      if (entry.directory && !entry.symlink) walk(childPath, childSegments);
    }
  };
  walk(rootPath, []);
  entries.sort((a, b) => a.segments.join('/').localeCompare(b.segments.join('/')));
  return { root, entries };
}

function assertSnapshotUnchanged(before: WorktreeSnapshot, after: WorktreeSnapshot): void {
  if (!sameSnapshotEntry(before.root, after.root) || before.entries.length !== after.entries.length
    || before.entries.some((entry, index) => !sameSnapshotEntry(entry, after.entries[index]!))) {
    throw new Error('claimed worktree content changed after the clean check');
  }
}

/** Delete only the authorized snapshot, deepest entries first. Any file created
 * after that snapshot is left alone and makes a parent/root rmdir fail. */
function deleteWorktreeSnapshotViaFd(
  fdRoot: string,
  snapshot: WorktreeSnapshot,
  assertClaimPinned: () => void,
): void {
  const ordered = [...snapshot.entries].sort((a, b) => b.segments.length - a.segments.length);
  for (const entry of ordered) {
    assertClaimPinned();
    const path = join(fdRoot, ...entry.segments);
    if (!sameSnapshotEntry(entry, snapshotEntry(path, entry.segments))) {
      throw new Error(`claimed worktree entry changed during delete: ${entry.segments.join('/')}`);
    }
    if (entry.directory && !entry.symlink) rmdirSync(path);
    else unlinkSync(path);
  }
  assertClaimPinned();
}

async function resumeAtomicWorktreeClaim(
  target: string,
  state: AtomicCleanWorktreeRollbackState,
  journal: AtomicCleanWorktreeRollbackJournal | undefined,
): Promise<void> {
  const { claim, repo } = state;
  if (existsSync(target)) throw new WorktreePathError(`both original and claimed paths exist: ${target} / ${claim}`, [target, claim]);
  if (!existsSync(claim)) {
    if (state.phase === 'deleting') {
      // A missing root after rmdir and a plain filesystem `mv` have identical
      // durable evidence. Keep both admin and ownership journal for a human;
      // never guess that deletion committed and break a moved checkout's .git.
      const admin = await worktreeAdminDir(repo, claim);
      throw new WorktreePathError(
        `rollback outcome uncertain: claim is absent in deleting: ${claim}；未清理账本或 registration；请人工确认是 root 已删除还是目录被移动（repo: ${repo}${admin ? `；stale admin: ${admin}` : ''}）`,
        [target, claim],
      );
    }
    if (state.phase === 'entries-removed') {
      const admin = await worktreeAdminDir(repo, claim);
      if (admin) removeWorktreeAdmin(admin);
      saveRollbackPhase(journal, state, 'admin-removed');
    } else if (state.phase !== 'admin-removed' && state.phase !== 'removed') {
      // A missing path is not proof of deletion: a human may have moved the
      // still-complete checkout elsewhere before this recovery.
      throw new WorktreePathError(`rollback outcome uncertain: claim is absent in ${state.phase}: ${claim}`, [target, claim]);
    }
    saveRollbackPhase(journal, state, 'removed');
    return;
  }
  if (state.phase === 'entries-removed' || state.phase === 'admin-removed' || state.phase === 'removed') {
    throw new WorktreePathError(`claim reappeared after ${state.phase}: ${claim}`, [target, claim]);
  }

  const flags = fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(claim, flags);
  let deleteStarted = state.phase === 'deleting';
  try {
    const pinned = directoryIdentity(fstatSync(fd), claim);
    if (!sameInode(pinned, state.identity)) {
      throw new WorktreePathError(`claimed worktree identity differs from journal: ${claim}`, [target, claim]);
    }
    if (!sameInode(directoryIdentity(lstatSync(claim), claim), pinned)) {
      throw new WorktreePathError(`claimed path no longer names the pinned directory: ${claim}`, [target, claim]);
    }
    const admin = await worktreeAdminDir(repo, claim);
    if (admin && existsSync(join(admin, 'locked'))) {
      throw new WorktreePathError(`claimed worktree is locked: ${claim}`, [target, claim]);
    }
    if (deleteStarted) {
      // The immutable pre-delete snapshot lived only in the crashed process.
      // Resume only an already-empty root; never invent authorization for a
      // non-empty tree whose contents may include later human writes.
      if (readdirSync(claim).length > 0) {
        throw new WorktreePathError(`interrupted deleting phase requires manual review: ${claim}`, [target, claim]);
      }
      rmdirSync(claim);
      saveRollbackPhase(journal, state, 'entries-removed');
    } else {
      const branch = await readWorktreeCurrentBranch(claim);
      if (branch !== state.branch) {
        throw new WorktreePathError(`worktree branch changed before rollback (expected ${state.branch}): ${target}`, [target, claim]);
      }
      // Snapshot before both Git waits, then prove the entire tree is unchanged
      // afterwards. Only this exact immutable snapshot is eligible for delete.
      const snapshot = readWorktreeSnapshot(claim);
      const dirty = await git(['status', '--porcelain', '--untracked-files=all'], claim, 30_000);
      if (dirty) throw new WorktreePathError(`claimed worktree is dirty or has untracked files: ${claim}`, [target, claim]);
      const submodules = await git(['submodule', 'status'], claim, 30_000);
      if (submodules) throw new WorktreePathError(`claimed worktree contains submodules: ${claim}`, [target, claim]);
      const afterWaits = readWorktreeSnapshot(claim);
      assertSnapshotUnchanged(snapshot, afterWaits);
      if (afterWaits.root.dev !== BigInt(pinned.dev) || afterWaits.root.ino !== BigInt(pinned.ino)) {
        throw new WorktreePathError(`claimed path was replaced before FD delete: ${claim}`, [target, claim]);
      }
      const fdRoot = directoryFdRoot(fd);
      if (!existsSync(fdRoot)) throw new Error(`directory FD path is unavailable: ${fdRoot}`);
      const assertClaimPinned = (): void => {
        if (!sameInode(directoryIdentity(lstatSync(claim), claim), pinned)) {
          throw new WorktreePathError(`claimed path changed during FD delete; replacement retained: ${claim}`, [target, claim]);
        }
      };
      assertClaimPinned();
      saveRollbackPhase(journal, state, 'deleting');
      deleteStarted = true;
      deleteWorktreeSnapshotViaFd(fdRoot, snapshot, assertClaimPinned);
      rmdirSync(claim);
      saveRollbackPhase(journal, state, 'entries-removed');
    }
    const remainingAdmin = await worktreeAdminDir(repo, claim);
    if (remainingAdmin) removeWorktreeAdmin(remainingAdmin);
    saveRollbackPhase(journal, state, 'admin-removed');
    saveRollbackPhase(journal, state, 'removed');
  } catch (error) {
    if (!deleteStarted && existsSync(claim) && !existsSync(target)) {
      try {
        const pinned = fstatSync(fd);
        if (sameInode(pinned, directoryIdentity(lstatSync(claim), claim))) {
          await git(['worktree', 'move', '--force', claim, target], repo, 30_000);
          journal?.clear();
        }
      } catch (restoreError) {
        throw new WorktreePathError(
          `${error instanceof Error ? error.message : String(error)}；保留 target/claim 供恢复: ${target} / ${claim}；${restoreError instanceof Error ? restoreError.message : String(restoreError)}`,
          [target, claim],
        );
      }
    }
    throw error;
  } finally {
    try { closeSync(fd); } catch { /* close does not change the persisted verdict */ }
  }
}

/** Resume a persisted claim. False means no active claim (or a fully restored
 * prepared row) and the caller may start a fresh rollback. */
export async function recoverCleanWorktreeRollback(
  repo: string,
  worktreePath: string,
  expected: AtomicCleanWorktreeRemovalExpectation,
  journal: AtomicCleanWorktreeRollbackJournal,
): Promise<boolean> {
  const target = resolve(worktreePath);
  const state = journal.load();
  if (!state) return false;
  if (state.branch !== expected.branch || !sameInode(state.identity, expected.identity)
    || state.identity.ctimeMs !== expected.identity.ctimeMs
    || dirname(resolve(state.claim)) !== dirname(target)
    || !basename(state.claim).includes('.botmux-rollback-')) {
    throw new WorktreePathError(`rollback journal does not match ${target}`, [target, state.claim]);
  }
  if (existsSync(target) && !existsSync(state.claim) && (state.phase === 'prepared' || state.phase === 'claimed')) {
    journal.clear();
    return false;
  }
  await resumeAtomicWorktreeClaim(target, { ...state, repo: state.repo || repo }, journal);
  return true;
}

/** Persist then execute an atomic, crash-resumable clean-worktree rollback. */
export async function removeCleanWorktreeAtomically(
  repo: string,
  worktreePath: string,
  expected: AtomicCleanWorktreeRemovalExpectation,
  options: { journal?: AtomicCleanWorktreeRollbackJournal } = {},
): Promise<void> {
  const target = resolve(worktreePath);
  const journal = options.journal;
  if (journal && await recoverCleanWorktreeRollback(repo, target, expected, journal)) return;
  const claim = join(dirname(target), `.${basename(target)}.botmux-rollback-${randomUUID()}`);
  const flags = fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(target, flags);
  const state: AtomicCleanWorktreeRollbackState = {
    claim, repo, branch: expected.branch, identity: { ...expected.identity }, phase: 'prepared', updatedAt: Date.now(),
  };
  try {
    const pinned = directoryIdentity(fstatSync(fd), target);
    if (!sameInode(pinned, expected.identity) || pinned.ctimeMs !== expected.identity.ctimeMs) {
      throw new WorktreePathError(`worktree identity changed before atomic claim: ${target}`, target);
    }
    saveRollbackPhase(journal, state, 'prepared');
    try {
      await git(['worktree', 'move', target, claim], repo, 30_000);
    } catch (error) {
      if (existsSync(claim) && !existsSync(target)) {
        saveRollbackPhase(journal, state, 'claimed');
        await resumeAtomicWorktreeClaim(target, state, journal);
        return;
      }
      if (!existsSync(claim)) journal?.clear();
      throw error;
    }
    saveRollbackPhase(journal, state, 'claimed');
    await resumeAtomicWorktreeClaim(target, state, journal);
    logger.info(`[git-worktree] atomically claimed and removed clean worktree ${target}`);
  } finally {
    try { closeSync(fd); } catch { /* close does not change the persisted verdict */ }
  }
}

/**
 * `git check-ref-format --branch` — the ONLY branch-name validity check in the
 * repo. `createRepoWorktree` itself never validates: an illegal name only fails
 * later inside `git worktree add -b` (the configured creation budget window,
 * default 60s, after the topic exists). The
 * topic header's `/repo wt <目标> [分支]` runs this BEFORE opening the topic so a
 * typo fails closed with zero side effects. Needs no repository (any cwd works);
 * a leading `-` is rejected up front because git would parse it as an option.
 */
export async function isValidBranchName(name: string): Promise<boolean> {
  const trimmed = name.trim();
  if (!trimmed || trimmed.startsWith('-')) return false;
  // cwd 用 tmpdir：check-ref-format 不需要仓库，而 daemon 的 cwd 可能已被删除（ENOENT）。
  return (await tryGit(['check-ref-format', '--branch', trimmed], tmpdir())) !== null;
}

/** Where a linked worktree that is gone from disk came from. */
export interface DeletedWorktreeOrigin {
  /** Main checkout the worktree belonged to. */
  repo: string;
  /** Branch it had checked out (local, or `origin/<branch>` only). */
  branch: string;
}

/** `git worktree list --porcelain` entries as `{ path, branch }` (branch without `refs/heads/`). */
function parseWorktreeList(listing: string): Array<{ path: string; branch?: string }> {
  const entries: Array<{ path: string; branch?: string }> = [];
  for (const line of listing.split('\n')) {
    if (line.startsWith('worktree ')) entries.push({ path: line.slice('worktree '.length) });
    else if (line.startsWith('branch refs/heads/') && entries.length > 0) {
      entries[entries.length - 1]!.branch = line.slice('branch refs/heads/'.length);
    }
  }
  return entries;
}

/**
 * Recover the repo and branch of a deleted linked worktree from git alone —
 * sessions store only the path. {@link createRepoWorktree} names a worktree
 * `<repo>-<dirSuffixForBranch(branch)>` next to its main checkout, or at that
 * spot mirrored under `worktreeRoot` ({@link worktreeTargetPath}), so leading
 * directories are stripped until the path sits next to a main checkout whose
 * name plus `-` prefixes it (longest prefix first). No setting is consulted,
 * so a worktree under a since-changed root still resolves. The branch is read
 * from the worktree's registration when a plain `rm -rf` left it behind, else
 * matched by suffix among local and `origin/*` branches; `null` when the repo
 * is unknown or the match is not unique.
 */
export async function resolveDeletedWorktreeOrigin(worktreePath: string): Promise<DeletedWorktreeOrigin | null> {
  const target = resolve(worktreePath);
  const fsRoot = parse(target).root;
  const parts = relative(fsRoot, target).split(sep);
  for (let k = 0; k < parts.length; k++) {
    const origin = await originNextToMainCheckout(join(fsRoot, ...parts.slice(k)), target);
    if (origin !== undefined) return origin;
  }
  return null;
}

/**
 * One placement tried by {@link resolveDeletedWorktreeOrigin}: `placed` is
 * where the deleted worktree `target` would sit next to its main checkout.
 * `undefined` when no main checkout sits there.
 */
async function originNextToMainCheckout(
  placed: string,
  target: string,
): Promise<DeletedWorktreeOrigin | null | undefined> {
  const parent = dirname(placed);
  const base = basename(placed);
  for (let i = base.lastIndexOf('-'); i > 0; i = base.lastIndexOf('-', i - 1)) {
    const candidate = join(parent, base.slice(0, i));
    if (!existsSync(candidate)) continue;
    const listing = await tryGit(['worktree', 'list', '--porcelain'], candidate, 5_000);
    if (!listing) continue;
    const entries = parseWorktreeList(listing);
    // Only a main checkout owns the naming; a shorter-named linked worktree
    // of some other branch must not claim the path.
    if (!entries[0] || resolve(entries[0].path) !== candidate) continue;
    const registered = entries.find(entry => resolve(entry.path) === target);
    if (registered?.branch) return { repo: candidate, branch: registered.branch };
    const suffix = base.slice(i + 1);
    const refs = await tryGit(
      ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes/origin'],
      candidate,
      5_000,
    );
    const branches = new Set<string>();
    for (const ref of refs?.split('\n') ?? []) {
      const name = ref.startsWith('refs/heads/')
        ? ref.slice('refs/heads/'.length)
        : ref.startsWith('refs/remotes/origin/') ? ref.slice('refs/remotes/origin/'.length) : '';
      if (name && name !== 'HEAD' && dirSuffixForBranch(name) === suffix) branches.add(name);
    }
    return branches.size === 1 ? { repo: candidate, branch: [...branches][0]! } : null;
  }
  return undefined;
}

/**
 * Re-create a deleted linked worktree at its original path on its original
 * branch. Committed work comes back; whatever was uncommitted is gone with the
 * directory. A plain `rm -rf` leaves the worktree registered and `worktree add`
 * refuses a registered path, so that one registration is removed first
 * (`prune` would sweep every stale worktree of the repo).
 */
export async function restoreDeletedWorktree(
  origin: DeletedWorktreeOrigin,
  worktreePath: string,
): Promise<WorktreeCreation> {
  const target = resolve(worktreePath);
  if (existsSync(target)) throw new WorktreePathError(`worktree target already exists: ${target}`, target);
  // The registration may still point at a checkout on the disconnected disk.
  const rootError = recordedWorktreeRootError(target);
  if (rootError) throw rootError;
  const listing = await git(['worktree', 'list', '--porcelain'], origin.repo);
  if (parseWorktreeList(listing).some(entry => resolve(entry.path) === target)) {
    if (existsSync(target)) throw new WorktreePathError(`worktree target already exists: ${target}`, target);
    const offline = recordedWorktreeRootError(target);
    if (offline) throw offline;
    // Plain remove (no --force), via the shared helper whose dirty/untracked
    // refusal is behavior-tested: a missing checkout still clears the
    // registration, while a checkout that returned with uncommitted files
    // makes Git reject the deletion.
    await removeCleanWorktree(origin.repo, target);
  }
  return createRepoWorktree(origin.repo, { branch: origin.branch, worktreePath: target });
}

/**
 * The directory {@link createRepoWorktree} WILL use for an explicit `branch` —
 * `<repo>-<dirSuffixForBranch(branch)>` placed by {@link worktreeTargetPath}
 * (no `wt-` prefix; that is reserved for auto-named worktrees). Exposed so a
 * caller can fail closed on "target already exists" before doing anything else;
 * keep it in lockstep with the explicit-branch arm of `createRepoWorktree`.
 * Throws when `repoPath` is not inside a git work tree.
 */
export async function resolveWorktreePathForBranch(repoPath: string, branch: string): Promise<string> {
  const startDir = resolve(repoPath);
  await git(['rev-parse', '--git-dir'], startDir);
  const repo = await resolveMainWorktree(startDir);
  return worktreeTargetPath(repo, `${basename(repo)}-${dirSuffixForBranch(branch)}`);
}
