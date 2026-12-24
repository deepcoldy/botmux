/**
 * Install diagnostics for the manual-update preflight (Settings "version &
 * update" card): the running Node version, and whether more than one botmux
 * install is reachable on PATH.
 *
 * The multi-install check matters because an update only changes the copy
 * owned by the running install's package manager. If the active `botmux` is a
 * different install — the `~/.botmux/bin/botmux` source-checkout shim, or a
 * sibling Node version's global — the update silently doesn't take effect. We
 * surface every distinct install so the user can react before updating.
 *
 * The analysis core (analyzeInstalls / checkNode / parsing) is pure over
 * injected deps and unit tested; only the `which -a botmux` listing is wiring.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync, readdirSync, type Dirent } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isLocalDevInstallAt, botmuxVersionAt, botmuxInstallRoot } from './install-info.js';
import { detectGlobalInstallManager } from './global-install.js';
import { mainPackageRootForSubpackageBinary } from '../core/binary-install-shape.js';
import { parseVersion } from '../core/update-check.js';
import { readPersistentRuntimeManifest } from '../core/persistent-runtime-manifest.js';

/** Minimum Node major (mirrors package.json `engines.node`). */
export const MIN_NODE_MAJOR = 22;

export interface NodeCheck {
  /** e.g. "v22.21.1" */
  version: string;
  major: number;
  required: number;
  ok: boolean;
}

/** Classify the running Node against the minimum major. Pure. */
export function checkNode(version: string = process.version, required = MIN_NODE_MAJOR): NodeCheck {
  const m = version.match(/v?(\d+)\./);
  const major = m ? Number(m[1]) : 0;
  return { version, major, required, ok: major >= required };
}

/**
 * The version to show in the update card, for the install rooted at `rootDir`.
 * For an npm install this is the real published version from package.json. A
 * source checkout ships the unbuilt `0.0.0` (CI injects the real version only
 * at publish), so we derive a real baseline from the latest git tag
 * (`git describe --tags --abbrev=0` → the clean tag, e.g. "v2.86.0", stripped
 * of the leading v). That makes the version display, "behind" comparison, and
 * changelog range correct in dev mode too. Falls back to the raw package.json
 * version if git is unavailable.
 *
 * Takes an explicit dir so the local-dev update path can report the version of
 * the checkout it actually updated (the wrapper's checkout), which may differ
 * from the running process's install root.
 *
 * The git derivation is synchronously spawned and costs ~200ms on checkouts
 * with large ref namespaces (measured), so the result is cached per root.
 * Correctness after a local-dev update / new tag / checkout is guarded by a
 * cheap fingerprint of the exact ref metadata `git describe` reads (HEAD, the
 * checked-out branch ref, packed-refs identity, loose tags), NOT by TTL alone:
 * the TTL is only a backstop for ref layouts the fingerprint does not model
 * (e.g. reftable) or a pathological metadata collision. Keys are realpath(rootDir),
 * so distinct checkouts and test temp dirs never share an entry; callers that
 * mutate a checkout's refs in-process (the local-dev update flow) invalidate
 * explicitly via {@link invalidateResolveCurrentVersionCache}.
 */
export function resolveCurrentVersionAt(rootDir: string): string {
  const persistent = readPersistentRuntimeManifest(rootDir);
  if (persistent) {
    // Keep following the source's Git refs while it exists, including tag/HEAD
    // changes after staging. Once it is gone, the immutable staging snapshot is
    // the only truthful version left; never run git in the release itself.
    const source = resolveCheckoutVersionAt(persistent.sourceRoot);
    return source !== '0.0.0' ? source : persistent.effectiveVersion;
  }
  return resolveCheckoutVersionAt(rootDir);
}

function resolveCheckoutVersionAt(rootDir: string): string {
  const raw = botmuxVersionAt(rootDir);
  if (raw !== '0.0.0') return raw;

  const key = versionCacheKey(rootDir);
  const now = Date.now();
  const signature = gitDescribeSignature(rootDir) ?? '';
  const cached = versionAtCache.get(key);
  if (
    cached
    && cached.signature === signature
    && now - cached.cachedAt < VERSION_AT_CACHE_TTL_MS
  ) {
    return cached.value;
  }

  let value: string;
  try {
    const tag = execFileSync('git', ['describe', '--tags', '--abbrev=0'], {
      cwd: rootDir,
      encoding: 'utf-8',
      timeout: 3_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const ver = tag.replace(/^v/i, '');
    value = parseVersion(ver) ? ver : raw;
  } catch {
    value = raw; // no git / no tags / not a checkout
  }

  versionAtCache.set(key, { value, signature, cachedAt: now });
  // Bounded: evict the oldest insertion when the map grows past the cap.
  if (versionAtCache.size > VERSION_AT_CACHE_MAX_ENTRIES) {
    const oldestKey = versionAtCache.keys().next().value;
    if (oldestKey !== undefined) versionAtCache.delete(oldestKey);
  }
  return value;
}

/** Drop one root's cached derivation, or every entry when `rootDir` is omitted. */
export function invalidateResolveCurrentVersionCache(rootDir?: string): void {
  if (rootDir === undefined) {
    versionAtCache.clear();
    return;
  }
  versionAtCache.delete(versionCacheKey(rootDir));
}

interface VersionAtCacheEntry {
  value: string;
  /** Fingerprint of the ref metadata that feeds `git describe`; '' when not a git checkout. */
  signature: string;
  cachedAt: number;
}

const VERSION_AT_CACHE_TTL_MS = 10_000;
const VERSION_AT_CACHE_MAX_ENTRIES = 64;
const versionAtCache = new Map<string, VersionAtCacheEntry>();

function versionCacheKey(rootDir: string): string {
  try {
    return realpathSync(rootDir);
  } catch {
    return resolve(rootDir);
  }
}

function readTextSafe(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, 'utf-8');
  } catch {
    return undefined;
  }
}

/**
 * File identity fingerprint. ctime cannot be rolled back with `utime` (unlike
 * mtime) and `ino` changes when git atomically replaces a ref via temp file +
 * rename, so a same-size, mtime-preserving rewrite still changes the signature.
 */
function statFingerprint(filePath: string): string {
  try {
    const st = statSync(filePath);
    return `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
  } catch {
    return 'missing';
  }
}

/**
 * Locate the git dir and the common ref dir for `rootDir`, following a
 * linked-worktree `.git` file (`gitdir: ...`) and its `commondir` pointer.
 * Returns undefined for a directory that is not a git checkout.
 */
function resolveGitDirs(rootDir: string): { gitDir: string; commonDir: string } | undefined {
  const dotGit = join(rootDir, '.git');
  let gitDir: string;
  try {
    const st = statSync(dotGit);
    if (st.isDirectory()) {
      gitDir = dotGit;
    } else {
      const text = readTextSafe(dotGit);
      const match = text ? /^gitdir:\s*(.+?)\s*$/m.exec(text) : null;
      if (!match) return undefined;
      gitDir = resolve(rootDir, match[1]);
    }
  } catch {
    return undefined;
  }
  let commonDir = gitDir;
  const commondir = readTextSafe(join(gitDir, 'commondir'))?.trim();
  if (commondir) commonDir = resolve(gitDir, commondir);
  return { gitDir, commonDir };
}

/**
 * Fingerprint every loose tag ref under `root` as `rel=<ref-target>`. Tag ref
 * files hold a single SHA and are tiny, so reading their content is cheaper and
 * stronger than stat metadata: a same-size, same-tick tag rewrite (or a tag
 * moved onto another commit) changes the signature even when mtime resolution
 * is coarse. Add/delete is captured by the relative-path set.
 */
function looseTagsFingerprint(root: string, prefix: string, out: string[]): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      looseTagsFingerprint(full, rel, out);
    } else if (entry.isFile()) {
      out.push(`${rel}=${readTextSafe(full)?.trim() ?? '<unreadable>'}`);
    }
  }
}

/**
 * Cheap fingerprint of the `git describe --tags` inputs for `rootDir`.
 * Deliberately scoped to HEAD + the checked-out branch ref + packed-refs +
 * loose tags: the full ref namespace on a review checkout can hold tens of
 * thousands of remote/branch refs (and a multi-MiB packed-refs), which must not
 * be walked on every cache check. Returns undefined when `rootDir` has no
 * `.git` metadata.
 */
function gitDescribeSignature(rootDir: string): string | undefined {
  const dirs = resolveGitDirs(rootDir);
  if (!dirs) return undefined;
  const { gitDir, commonDir } = dirs;
  const parts: string[] = [];

  const head = readTextSafe(join(gitDir, 'HEAD'))?.trim();
  parts.push(`HEAD=${head ?? 'missing'}`);
  const symbolic = head ? /^ref:\s*(.+)$/.exec(head) : null;
  if (symbolic) {
    // The branch file itself changes on pull/commit even though HEAD's text
    // stays `ref: refs/heads/<branch>`; capture its loose value. Packed branch
    // updates are covered by the packed-refs fingerprint.
    const targetRef = symbolic[1].trim();
    parts.push(`head-ref=${targetRef}:${readTextSafe(join(commonDir, targetRef))?.trim() ?? 'packed-or-missing'}`);
  }

  // stat-only fingerprint: packed-refs is multi-MiB on large checkouts.
  parts.push(`packed-refs=${statFingerprint(join(commonDir, 'packed-refs'))}`);

  const tags: string[] = [];
  looseTagsFingerprint(join(commonDir, 'refs', 'tags'), 'refs/tags', tags);
  tags.sort();
  parts.push(`loose-tags=${tags.join(',')}`);

  return parts.join('|');
}

/** The version to show for the running install (its own package root). */
export function resolveCurrentVersion(): string {
  return resolveCurrentVersionAt(botmuxInstallRoot());
}

export type InstallKind =
  | 'npm-global'
  | 'pnpm-global'
  | 'yarn-global'
  | 'bun-global'
  | 'source-checkout'
  | 'unknown';

export interface InstallEntry {
  /** The PATH entry that resolved to this install. */
  binPath: string;
  /** The install root we attribute it to (the dedup key). */
  root: string;
  kind: InstallKind;
}

export interface InstallDiagnostics {
  entries: InstallEntry[];
  /** true when more than one distinct install root is reachable on PATH. */
  multiple: boolean;
}

/** Filesystem deps, injectable for tests. */
export interface InstallProbeDeps {
  /** Read a bin file's text, or null (missing / binary / unreadable). */
  readFile: (path: string) => string | null;
  /** Resolve symlinks to a real path, or null on failure. */
  realpath: (path: string) => string | null;
  /** Does `root` look like a source checkout (has .git or src)? */
  isSourceCheckout: (root: string) => boolean;
}

/** A shim under 4 KiB is a tiny `exec node "<cli.js>"` wrapper; the real cli.js
 *  is hundreds of KiB, so a small file is the only one worth string-scanning. */
const MAX_SHIM_BYTES = 4096;

/**
 * Resolve a `botmux` bin on PATH to the install root that runs it.
 *
 * TWO ERAS OF LAUNCHER, and every one of them must land on the SAME root when
 * they belong to the same install — otherwise the caller counts one install as
 * several and warns the user about a conflict that does not exist.
 *
 *  · Node era   — `exec node "<pkg>/dist/cli.js"`, or a symlink straight to it.
 *  · Binary era — the package is a compiled platform binary in a subpackage:
 *      - `bin` links `<pkg>/scripts/botmux-launcher.sh` (npm/pnpm/bun do this
 *        themselves), and
 *      - postinstall writes `~/.botmux/bin/botmux` containing
 *        `exec "<pkg>/node_modules/botmux-<plat>/botmux"`.
 *    ⚠️ NEITHER of these contains the string `cli.js` anywhere, so the scan
 *    below can never match them. That is not a size problem: MEASURED by
 *    removing the size limit entirely, both still resolved to null and the
 *    caller reported `multiple: true` for one ordinary `npm i -g botmux`.
 *    Raising MAX_SHIM_BYTES or trimming the launcher's comments fixes nothing.
 *
 * Both binary-era forms are therefore mapped through the platform binary they
 * ultimately exec, which `mainPackageRootForSubpackageBinary` turns back into
 * the main package root for BOTH layouts npm and pnpm/bun produce.
 */
function resolveBin(binPath: string, deps: InstallProbeDeps): { cliJs: string; root: string } | null {
  const content = deps.readFile(binPath);
  const real = deps.realpath(binPath);

  // ── Binary era ────────────────────────────────────────────────────────────
  // The postinstall shim: `exec "<...>/botmux-<plat>-<arch>[-musl]/botmux" "$@"`.
  // Match the quoted target and ask the shared classifier what package owns it,
  // so this stays in agreement with the updater instead of re-deriving layouts.
  if (content && content.length < MAX_SHIM_BYTES) {
    const execTarget = content.match(/"([^"]*\/botmux-(?:linux|darwin)-(?:x64|arm64)(?:-musl)?\/botmux)"/);
    const owned = execTarget ? mainPackageRootForSubpackageBinary(execTarget[1]) : null;
    if (owned) return { cliJs: execTarget![1], root: owned };
  }
  // The `bin` entry the package manager links: <pkg>/scripts/botmux-launcher.sh.
  // Its realpath is inside the main package, so the package root is two levels
  // up (`<pkg>/scripts/<file>`), which is the same root the shim above yields.
  if (real && /[/\\]scripts[/\\]botmux-launcher\.sh$/i.test(real)) {
    return { cliJs: real, root: dirname(dirname(real)) };
  }

  // ── Node era ──────────────────────────────────────────────────────────────
  let cliJs: string | null = null;
  if (content && content.length < MAX_SHIM_BYTES) {
    // Require a path separator before cli.js so a bare "cli.js" literal inside
    // compiled code (if a binary slips through the size guard) can't match.
    const m = content.match(/"([^"]*[/\\]cli\.js)"/);
    if (m) cliJs = m[1];
  }
  if (!cliJs) {
    if (real && /cli\.js$/i.test(real)) cliJs = real;
  }
  if (!cliJs) return null;

  // <root>/dist/cli.js → <root>; otherwise the parent's parent.
  const root = /[/\\]dist[/\\]cli\.js$/i.test(cliJs)
    ? cliJs.replace(/[/\\]dist[/\\]cli\.js$/i, '')
    : dirname(dirname(cliJs));
  return { cliJs, root };
}

function classify(root: string, deps: InstallProbeDeps): InstallKind {
  if (deps.isSourceCheckout(root)) return 'source-checkout';
  const manager = detectGlobalInstallManager(root);
  if (manager !== 'unknown') return `${manager}-global`;
  return 'unknown';
}

/**
 * Pure: dedup the raw `which -a botmux` paths, resolve each to an install root,
 * and report whether more than one distinct install is present. Exported for
 * tests.
 */
export function analyzeInstalls(binPaths: string[], deps: InstallProbeDeps): InstallDiagnostics {
  const seenBin = new Set<string>();
  const seenRoot = new Set<string>();
  const entries: InstallEntry[] = [];
  for (const raw of binPaths) {
    const binPath = raw.trim();
    if (!binPath || seenBin.has(binPath)) continue;
    seenBin.add(binPath);
    const resolved = resolveBin(binPath, deps);
    const root = resolved?.root ?? binPath; // unresolvable → key by the bin path itself
    if (seenRoot.has(root)) continue;       // same install reached twice on PATH → one entry
    seenRoot.add(root);
    entries.push({ binPath, root, kind: resolved ? classify(root, deps) : 'unknown' });
  }
  return { entries, multiple: seenRoot.size > 1 };
}

const PROD_PROBE_DEPS: InstallProbeDeps = {
  readFile: (p) => {
    try {
      // Don't slurp a multi-hundred-KB cli.js just to scan for a shim path.
      if (statSync(p).size >= MAX_SHIM_BYTES) return null;
      return readFileSync(p, 'utf-8');
    } catch {
      return null;
    }
  },
  realpath: (p) => {
    try { return realpathSync(p); } catch { return null; }
  },
  isSourceCheckout: (root) => isLocalDevInstallAt(root),
};

/** List every `botmux` on PATH (best-effort; [] when the lookup tool fails). */
function listBotmuxBins(): string[] {
  try {
    const win = process.platform === 'win32';
    const out = execFileSync(win ? 'where' : 'which', win ? ['botmux'] : ['-a', 'botmux'], {
      encoding: 'utf-8',
      timeout: 5_000,
    });
    return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } catch {
    return []; // `which` exits non-zero when nothing is found → no installs visible
  }
}

/** Production wiring: probe PATH for botmux installs. */
export function detectBotmuxInstalls(): InstallDiagnostics {
  return analyzeInstalls(listBotmuxBins(), PROD_PROBE_DEPS);
}
