/**
 * Paths under the botmux install root that the file sandbox must hide.
 *
 * The install root is granted read-only (fs-policy `botmuxInstallRoot`) so the
 * sandboxed `botmux` CLI and the claude hooks can load `dist/` + `node_modules/`.
 * For a git checkout that grant also covered everything a developer keeps
 * next to the code: `.env`, a bots config, browser login state, local data
 * dirs, `.git` (remote URLs may carry tokens). Those are never part of the
 * code, so they are exactly the entries git does not track.
 *
 * Rule: inside a git checkout, every untracked or ignored path git reports
 * (directories collapsed) is masked, except build outputs the runtime loads
 * (any path with a `dist`, `dist-bin` or `node_modules` segment). `.git` is
 * masked too. Tracked files stay readable. A non-git install root (npm
 * package dir) holds only published files → nothing to mask. A standalone
 * installRoot is the exact executable file, so it has no checkout to scan.
 *
 * An untracked directory git reports as a whole is masked as a whole — build
 * outputs the runtime loads live in tracked trees (`dist/`,
 * `packages/<pkg>/dist/`), which git reports on their own.
 *
 * Symlinks are never masked: a masked symlink would make bwrap mount the mask
 * over its TARGET (e.g. an untracked `tools -> /usr/local/bin` would hide the
 * toolchain), and the link itself exposes only its target's name — the
 * target is reachable only if the policy grants it elsewhere.
 *
 * If git cannot list the checkout, fall back to a fixed set of well-known
 * credential names so a missing git binary never fails open on the obvious
 * files.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isStandaloneBinary } from '../../core/self-spawn.js';
import { isBunVirtualFsPath } from './fs-policy.js';

const BUILD_OUTPUT_SEGMENTS = new Set(['dist', 'dist-bin', 'node_modules']);

/** Top-level names masked when git is unavailable (gitignore'd secrets this
 *  repo is known to keep in a checkout). */
const FALLBACK_TOP_LEVEL = /^(?:\.git|\.env(?:\..*)?|\.npmrc|\.magic-token|\.magic-apps\.json|\.gdpa|storageState\.json|[^/]*bots[^/]*\.json|data|log|platform|mcp-gateway)$/;

function isBuildOutput(rel: string): boolean {
  return rel.split('/').some(seg => BUILD_OUTPUT_SEGMENTS.has(seg));
}

/** Keep `.example` templates readable (tracked anyway; matters for the fallback). */
function isTemplate(name: string): boolean {
  return name.endsWith('.example');
}

function isSymlink(path: string): boolean {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
}

/** Ambient GIT_DIR / GIT_WORK_TREE / … would point `git -C root` at a
 *  different repository; drop every GIT_* variable. */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) env[k] = v;
  env.GIT_OPTIONAL_LOCKS = '0';
  return env;
}

function gitList(root: string, extra: string[]): string[] {
  const out = execFileSync('git', [
    '-C', root, 'ls-files', '-z', '--others', '--exclude-standard', '--directory', ...extra,
  ], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 5_000,
    maxBuffer: 16 * 1024 * 1024,
    env: gitEnv(),
  });
  return out.split('\0').filter(Boolean);
}

export interface SandboxInstallLayout {
  /** Real host path granted read-only: a checkout directory, or ONE binary file. */
  installRoot: string;
  /** Shared dependency tree used by source/npm checkouts only. */
  dependencyRoot?: string;
  /** True when installRoot is the standalone executable itself, not a directory. */
  standaloneBinary: boolean;
  /** Runtime entries whose PARENT directory is exposed for source/npm execution.
   *  Empty for a standalone binary: its exact file is already installRoot, and
   *  exposing a user bin directory would disclose unrelated sibling files. */
  parentDirExecPaths: string[];
}

/**
 * Resolve the botmux runtime surface for the file sandbox without ever deriving
 * a host grant from Bun's process-private module filesystem.
 *
 * Source/npm: <checkout>/dist/worker.js -> checkout + node_modules, preserving
 * the existing interpreter-directory grant. Standalone: realpath(execPath) is
 * the only install grant. The module-URL check is an independent backstop for a
 * Bun version whose standalone signal changes again.
 */
export function resolveSandboxInstallLayout(input: {
  workerModuleUrl: string;
  execPath?: string;
  standalone?: boolean;
  canonicalize?: (path: string) => string;
}): SandboxInstallLayout {
  const execPath = input.execPath ?? process.execPath;
  const canonicalize = input.canonicalize ?? ((path: string) => {
    try { return realpathSync(path); } catch { return path; }
  });
  const modulePath = fileURLToPath(input.workerModuleUrl);
  const standaloneBinary = (input.standalone ?? isStandaloneBinary()) || isBunVirtualFsPath(modulePath);
  if (standaloneBinary) {
    const installRoot = canonicalize(execPath);
    let isFile = false;
    try { isFile = statSync(installRoot).isFile(); } catch { /* handled below */ }
    if (!installRoot || installRoot === '/' || isBunVirtualFsPath(installRoot) || !isFile) {
      throw new Error(`[file-sandbox] standalone botmux executable is not a real host file: ${installRoot || execPath}`);
    }
    return { installRoot, standaloneBinary: true, parentDirExecPaths: [] };
  }
  const installRoot = canonicalize(dirname(dirname(modulePath)));
  return {
    installRoot,
    dependencyRoot: canonicalize(join(installRoot, 'node_modules')),
    standaloneBinary: false,
    parentDirExecPaths: [execPath],
  };
}

/**
 * Drop exec entries that resolve to the standalone botmux binary itself.
 *
 * In standalone form the binary is granted as the EXACT installRoot file (see
 * {@link resolveSandboxInstallLayout}). Several adapters set
 * `resolvedBin = process.execPath` (codex-app/dsh/mir/… self-running runners);
 * leaving that entry in the exec-dir list makes the worker grant
 * `dirname(realpath(execPath))` — the binary's parent directory — which exposes
 * unrelated sibling files in a custom install location, defeating the exact
 * file grant. Genuine second-stage CLI binaries (e.g. the real codex bin) do not
 * canonicalize to installRoot and are kept. No-op for source/npm layouts, where
 * installRoot is a checkout directory and process.execPath is the interpreter.
 */
export function filterSelfBinaryExecEntries(
  entries: readonly (string | undefined | null)[],
  opts: { standaloneBinary: boolean; installRoot: string; canonicalize?: (path: string) => string },
): string[] {
  if (!opts.standaloneBinary) {
    return entries.filter((e): e is string => typeof e === 'string' && !!e);
  }
  const canonicalize = opts.canonicalize ?? ((path: string) => {
    try { return realpathSync(path); } catch { return path; }
  });
  const self = canonicalize(opts.installRoot);
  return entries.filter((entry): entry is string => {
    if (typeof entry !== 'string' || !entry) return false;
    let resolved: string;
    try { resolved = canonicalize(entry); } catch { return true; }
    return resolved !== self;
  });
}

/**
 * Select the executable path to feed the data-root read-carve derivation
 * ({@link buildCliExecutableReadCarveOuts}).
 *
 * Self-running adapters (qodercli/codex-app) set `resolvedBin = process.execPath`,
 * i.e. the botmux binary. In standalone form that is the exact installRoot file;
 * a tree carve keyed off it would re-open the botmux binary's directory (e.g.
 * `~/.qoder/bin`) and expose siblings when botmux is installed there. When the
 * resolved bin IS the self binary, prefer the REAL second-stage CLI entry from
 * `extraExecPaths`; if none exists, return '' so the tree carve stays empty
 * (the read-isolation plan supplies the real carve). Non-standalone layouts
 * keep the adapter bin unchanged.
 */
export function selectCliExecutableCarveBin(input: {
  standaloneBinary: boolean;
  installRoot: string;
  resolvedBin: string;
  extraExecPaths: readonly string[];
  canonicalize?: (path: string) => string;
}): string {
  const canonicalize = input.canonicalize ?? ((path: string) => {
    try { return realpathSync(path); } catch { return path; }
  });
  const adapterBin = canonicalize(input.resolvedBin);
  if (input.standaloneBinary && adapterBin === canonicalize(input.installRoot)) {
    return input.extraExecPaths
      .map(p => canonicalize(p))
      .find(p => !!p && p !== adapterBin) ?? '';
  }
  return adapterBin;
}

export interface InstallRootMaskResult {
  paths: string[];
  /** Set when git could not list the checkout and the fixed fallback was used. */
  fallbackReason?: string;
}

/**
 * Absolute paths under `installRoot` to deny inside the sandbox. `installRoot`
 * must already be canonical (the worker passes the realpath it grants).
 */
export function botmuxInstallRootMaskPaths(installRoot: string): InstallRootMaskResult {
  // A standalone installRoot is an executable FILE. Never stat/git-scan its
  // parent, `/`, or a virtual Bun path if a future caller passes one directly.
  if (!installRoot || installRoot === '/' || isBunVirtualFsPath(installRoot)) return { paths: [] };
  try {
    if (!statSync(installRoot).isDirectory()) return { paths: [] };
  } catch {
    return { paths: [] };
  }
  if (!existsSync(join(installRoot, '.git'))) return { paths: [] };
  const abs = (rel: string) => join(installRoot, rel.replace(/\/+$/, ''));
  try {
    // Untracked (not ignored) + ignored, both with directories collapsed.
    const rels = [...gitList(installRoot, []), ...gitList(installRoot, ['--ignored'])];
    const paths = new Set<string>([join(installRoot, '.git')]);
    for (const rel of rels) {
      const clean = rel.replace(/\/+$/, '');
      if (!clean || isBuildOutput(clean) || isTemplate(clean) || isSymlink(abs(clean))) continue;
      paths.add(abs(clean));
    }
    return { paths: [...paths].sort() };
  } catch (err) {
    const paths: string[] = [];
    try {
      for (const name of readdirSync(installRoot)) {
        const path = join(installRoot, name);
        if (FALLBACK_TOP_LEVEL.test(name) && !isTemplate(name) && !isSymlink(path)) paths.push(path);
      }
    } catch { /* unreadable root: nothing is exposed either */ }
    return { paths: paths.sort(), fallbackReason: (err as Error).message.split('\n')[0] };
  }
}
