import { realpathSync } from 'node:fs';
import { sep } from 'node:path';

/**
 * Canonicalize a path before ownership / boundary comparisons.
 *
 * Symlinks must be resolved: a Desktop shell launched through a symlinked
 * `.app` bundle sees alias paths in `process.resourcesPath` (and therefore in
 * the bundled runtime root/anchor), while the supervisor record carries the
 * realpath'd entry because Node resolves the main module. Comparing raw
 * strings then mistakes the app's own runtime for an external install.
 *
 * A path that does not exist falls back to its raw form: callers already
 * handle existence separately, and the fallback preserves the previous
 * string-prefix behavior for deleted entries.
 */
export function canonicalizePathForBoundary(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * True when `child` is `parent` itself or lives inside it, with an explicit
 * path boundary so a sibling directory such as `runtime-old` never matches
 * `runtime`. Both sides are canonicalized first so symlink aliases cannot
 * bypass the containment check.
 */
export function isPathInsideBoundary(child: string, parent: string): boolean {
  if (!child || !parent) return false;
  const canonicalParent = canonicalizePathForBoundary(parent);
  const base = canonicalParent.endsWith(sep) ? canonicalParent.slice(0, -sep.length) : canonicalParent;
  const canonicalChild = canonicalizePathForBoundary(child);
  return canonicalChild === base || canonicalChild.startsWith(base + sep);
}
