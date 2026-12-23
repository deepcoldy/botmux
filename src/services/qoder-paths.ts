/**
 * Shared pure leaf path normalization and deepest-existing-ancestor
 * canonicalization helpers for Qoder CLI surfaces (`qoder-launch-home`,
 * `qoder-isolated-home`, `qoder-models`, and `adapters/cli/qodercli`).
 *
 * Design invariants:
 * - Zero internal repo imports (pure leaf module; safe to import from any
 *   service or adapter without introducing cycles).
 * - Never accesses `node:fs` `constants.O_*` at module evaluation time so
 *   test suites with partial `node:fs` mocks can import this module safely.
 * - Explicitly separates lexical tilde expansion (`resolveQoderPathWithTilde`),
 *   deepest-existing-ancestor canonicalization (`canonicalizeDeepestExistingPath`),
 *   and parent-only canonicalization (`canonicalizeParentPreservingLeaf`) so
 *   symlinked `$HOME` hosts canonicalize consistently without silently
 *   dereferencing a symlinked config-directory leaf.
 */
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export const QODER_DEFAULT_DIR_NAME = '.qoder';

function stripTrailingSlashes(pathValue: string): string {
  if (pathValue === '/') return '/';
  const stripped = pathValue.replace(/\/+$/, '');
  return stripped || '/';
}

/**
 * Resolve the effective home directory from an explicit environment map
 * (`HOME`, then `USERPROFILE`, falling back to `os.homedir()`).
 */
export function resolveQoderHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
}

/**
 * Resolve Qoder's default host config directory (`<home>/.qoder`) from `env`,
 * ignoring any `QODER_CONFIG_DIR` override.
 */
export function defaultQoderConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveQoderHome(env), QODER_DEFAULT_DIR_NAME);
}

/**
 * Resolve a path with leading `~` / `~/` expansion against `resolveQoderHome(env)`
 * into an absolute lexical path (without following symlinks).
 *
 * Non-self tilde prefixes like `~other` or `~other/sub` are NOT expanded and
 * are resolved as ordinary relative paths.
 */
export function resolveQoderPathWithTilde(
  pathValue: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (pathValue === '~') {
    return resolve(resolveQoderHome(env));
  }
  if (pathValue.startsWith('~/') || (process.platform === 'win32' && pathValue.startsWith('~\\'))) {
    return resolve(resolveQoderHome(env), pathValue.slice(2));
  }
  return resolve(pathValue);
}

/**
 * Resolve Qoder CLI's user-level config root (`QODER_CONFIG_DIR` or `~/.qoder`),
 * treating blank env values as unset so they never resolve to cwd.
 */
export function qoderConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.QODER_CONFIG_DIR?.trim();
  if (configured) {
    return resolveQoderPathWithTilde(configured, env);
  }
  return defaultQoderConfigDir(env);
}

/**
 * Canonicalize a filesystem path by resolving symlinks via `realpathSync` when
 * present, or canonicalizing the deepest existing ancestor and appending the
 * remaining lexical segments (so symlinked parents like macOS `/var -> /private/var`
 * or symlinked `$HOME` canonicalize consistently even before leaf creation).
 *
 * Does not trim leading/trailing whitespace so real directory names containing
 * spaces are preserved verbatim.
 */
export function canonicalizeDeepestExistingPath(pathValue: string): string {
  const abs = resolve(pathValue);
  const tail: string[] = [];
  let current = abs;
  while (true) {
    try {
      const canonical = realpathSync(current);
      return stripTrailingSlashes(tail.length > 0 ? join(canonical, ...tail) : canonical);
    } catch {
      const parent = dirname(current);
      if (parent === current) return stripTrailingSlashes(abs);
      tail.unshift(basename(current));
      current = parent;
    }
  }
}

/**
 * Canonicalize only the parent of `pathValue` (via `canonicalizeDeepestExistingPath`),
 * preserving the leaf component itself.
 *
 * Used for `<QODER_CONFIG_DIR>` so symlinked `$HOME` hosts resolve cleanly
 * without dereferencing a symlinked config directory leaf (keeping leaf-level
 * symlink checks like `lstatSync` / `O_NOFOLLOW` effective).
 */
export function canonicalizeParentPreservingLeaf(pathValue: string): string {
  const abs = resolve(pathValue);
  const parent = dirname(abs);
  if (parent === abs) return stripTrailingSlashes(abs);
  return stripTrailingSlashes(join(canonicalizeDeepestExistingPath(parent), basename(abs)));
}
