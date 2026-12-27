/**
 * Antigravity CLI (`agy` >= 1.6) MCP config layout guard.
 *
 * agy 1.6 relocates global configuration into `~/.gemini/config/` and keeps
 * `~/.gemini/antigravity-cli/mcp_config.json` as a symlink to
 * `~/.gemini/config/mcp_config.json`. Its first-run migration (1.6.4
 * `migrate.go`) can turn a pre-existing canonical symlink that points back at
 * the legacy file into a two-link cycle (ELOOP):
 *
 *   ~/.gemini/config/mcp_config.json          -> ../antigravity-cli/mcp_config.json
 *   ~/.gemini/antigravity-cli/mcp_config.json -> ../config/mcp_config.json
 *
 * Every agy process then logs
 * `Failed to load MCP config: ... too many levels of symbolic links`, starts
 * with no configured MCP servers, and the model loses `call_mcp_tool`
 * (`server hq is not allowed in this context`).
 *
 * The guard distinguishes the pre-migration state (`~/.gemini/config/.migrated`
 * absent) from the post-migration state:
 *
 * - Pre-migration: agy 1.6.4 performs `rename(legacy, canonical)` followed by
 *   `symlink(canonical, legacy)`. If legacy is still a regular file it
 *   overwrites canonical (rolling back gateway installs/removals); if legacy is
 *   a symlink (even a valid one pointing at canonical) the rename turns
 *   canonical into a self-loop and destroys the config. Therefore the guard
 *   normalizes canonical to a regular file with the readable config content and
 *   removes the legacy leaf entirely, leaving agy's migration to mark
 *   `.migrated` without moving anything. The marker itself is never forged.
 * - Post-migration: migration is skipped, so canonical is repaired in place
 *   when it loops, and a looping legacy leaf is repointed at canonical. A
 *   healthy canonical file is never overwritten.
 */
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  type Stats,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { logger } from '../utils/logger.js';

export interface AntigravityMcpConfigPaths {
  readonly home: string;
  /** agy >= 1.6 canonical config under `~/.gemini/config/`. */
  readonly canonical: string;
  /** Legacy config under `~/.gemini/antigravity-cli/` (now a symlink to canonical).
   *  Empty when an explicit non-Antigravity canonical path was supplied. */
  readonly legacy: string;
}

export type AntigravityMcpConfigAction =
  | 'ok'
  /** `.migrated` absent: canonical was normalized to a regular file with the
   *  readable content (if any) and the legacy leaf was removed so agy's first
   *  migration cannot overwrite canonical or rename a symlink into a loop. */
  | 'prepared-pre-migration'
  /** Post-migration canonical was a symlink back to the legacy regular file;
   *  materialized it as a regular file with the same content. */
  | 'materialized-canonical'
  /** Post-migration canonical symlink cycle was replaced with a valid regular file. */
  | 'repaired-symlink-loop'
  /** Post-migration canonical was healthy/missing; only the legacy symlink
   *  cycled and was repointed at canonical without touching canonical. */
  | 'repaired-legacy-symlink-loop'
  /** A cycle was detected but could not be repaired (e.g. read-only filesystem). */
  | 'unrecoverable-symlink-loop';

export interface AntigravityMcpConfigRepairResult {
  readonly action: AntigravityMcpConfigAction;
  readonly changed: boolean;
  readonly paths: AntigravityMcpConfigPaths;
  readonly reason?: string;
}

const MAX_MCP_CONFIG_BYTES = 4 * 1024 * 1024;
const EMPTY_MCP_CONFIG = '{"mcpServers":{}}\n';

export function antigravityMcpConfigPaths(home: string = homedir()): AntigravityMcpConfigPaths {
  return {
    home,
    canonical: join(home, '.gemini', 'config', 'mcp_config.json'),
    legacy: join(home, '.gemini', 'antigravity-cli', 'mcp_config.json'),
  };
}

/** Resolve the sibling legacy path for a caller-supplied canonical path
 *  (`<home>/.gemini/config/mcp_config.json`), or undefined when the path does
 *  not follow the Antigravity layout (e.g. a relocated custom target). */
export function antigravityLegacyMcpConfigPathFor(canonicalPath: string): string | undefined {
  const normalized = resolve(canonicalPath);
  const configDir = dirname(normalized);
  const geminiDir = dirname(configDir);
  if (basename(normalized) !== 'mcp_config.json') return undefined;
  if (basename(configDir) !== 'config') return undefined;
  if (basename(geminiDir) !== '.gemini') return undefined;
  return join(geminiDir, 'antigravity-cli', 'mcp_config.json');
}

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

function isSymlinkLoopError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ELOOP';
}

function statIsLoop(path: string): boolean {
  if (!path) return false;
  try {
    statSync(path);
    return false;
  } catch (error) {
    return isSymlinkLoopError(error);
  }
}

function readBoundedRegularFile(path: string): string | undefined {
  let fd: number | undefined;
  try {
    const noFollow = process.platform === 'win32' ? 0 : (constants.O_NOFOLLOW ?? 0);
    const nonBlock = process.platform === 'win32' ? 0 : (constants.O_NONBLOCK ?? 0);
    fd = openSync(path, (constants.O_RDONLY ?? 0) | noFollow | nonBlock);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_MCP_CONFIG_BYTES) return undefined;
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_MCP_CONFIG_BYTES) return undefined;
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
  }
}

/** Read the content behind a symlink only when it resolves to a bounded
 *  regular file (ELOOP/dangling targets return undefined). */
function readResolvedRegularFile(path: string): string | undefined {
  try {
    return readBoundedRegularFile(realpathSync(path));
  } catch {
    return undefined;
  }
}

function sameResolvedPath(left: string, right: string): boolean {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return resolve(left) === resolve(right);
  }
}

/** Atomically replace the legacy symlink leaf with a relative symlink to the
 *  canonical config. Never follows or overwrites the symlink target. */
function replaceLegacyWithCanonicalSymlink(canonicalPath: string, legacyPath: string): void {
  const legacyDir = dirname(legacyPath);
  mkdirSync(legacyDir, { recursive: true, mode: 0o700 });
  const target = relative(legacyDir, canonicalPath);
  const tmp = `${legacyPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    symlinkSync(target, tmp);
    try {
      renameSync(tmp, legacyPath);
    } catch {
      // Some platforms refuse rename over an existing symlink; replace the
      // broken leaf directly after cleaning up the temp link.
      try { unlinkSync(tmp); } catch { /* best effort */ }
      try { unlinkSync(legacyPath); } catch { /* best effort */ }
      symlinkSync(target, legacyPath);
    }
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* best effort */ }
    throw error;
  }
}

function migratedMarkerPath(canonicalPath: string): string {
  return join(dirname(canonicalPath), '.migrated');
}

/** Pre-migration normalization: canonical becomes a regular file carrying the
 *  readable config content (if any), and any legacy leaf is removed. */
function preparePreMigration(
  paths: AntigravityMcpConfigPaths,
  opts: { log?: boolean },
): AntigravityMcpConfigRepairResult {
  const canonicalStat = lstatOrUndefined(paths.canonical);
  const legacyStat = lstatOrUndefined(paths.legacy);
  const canonicalLoop = statIsLoop(paths.canonical);
  const hasLegacyLeaf = legacyStat !== undefined && !legacyStat.isDirectory();

  // Without a legacy leaf there is nothing agy's migration would move over
  // canonical. Only an unreadable canonical loop still needs breaking; a valid
  // canonical symlink (e.g. dotfiles) is left untouched.
  if (!hasLegacyLeaf) {
    if (!canonicalLoop) return { action: 'ok', changed: false, paths };
    try {
      mkdirSync(dirname(paths.canonical), { recursive: true, mode: 0o700 });
      atomicWriteFileSync(paths.canonical, EMPTY_MCP_CONFIG, {
        mode: 0o600,
        followTargetSymlink: false,
        preRename: target => {
          if (!statIsLoop(target)) throw new Error('antigravity_mcp_config_loop_changed');
        },
      });
      if (opts.log !== false) {
        logger.warn(`[antigravity] repaired pre-migration MCP config symlink loop: ${paths.canonical}`);
      }
      return { action: 'prepared-pre-migration', changed: true, paths };
    } catch (error) {
      if (!statIsLoop(paths.canonical)) return { action: 'ok', changed: false, paths };
      const reason = error instanceof Error ? error.message : String(error);
      if (opts.log !== false) {
        logger.warn(`[antigravity] could not repair pre-migration MCP config loop ${paths.canonical}: ${reason}`);
      }
      return { action: 'unrecoverable-symlink-loop', changed: false, paths, reason };
    }
  }

  // Legacy is agy's pre-1.6 source of truth; prefer its content when readable.
  let content: string | undefined;
  if (legacyStat?.isFile()) content = readBoundedRegularFile(paths.legacy);
  const canonicalRegularContent = canonicalStat?.isFile() ? readBoundedRegularFile(paths.canonical) : undefined;
  if (content === undefined) content = canonicalRegularContent;
  if (content === undefined && canonicalStat?.isSymbolicLink()) content = readResolvedRegularFile(paths.canonical);
  if (content === undefined && legacyStat?.isSymbolicLink()) content = readResolvedRegularFile(paths.legacy);

  const canonicalNeedsWrite = content !== undefined
    ? !(canonicalStat?.isFile() === true && canonicalRegularContent === content)
    : canonicalStat?.isSymbolicLink() === true;

  try {
    if (canonicalNeedsWrite) {
      mkdirSync(dirname(paths.canonical), { recursive: true, mode: 0o700 });
      if (content !== undefined) {
        atomicWriteFileSync(paths.canonical, content, { mode: 0o600, followTargetSymlink: false });
      } else {
        atomicWriteFileSync(paths.canonical, EMPTY_MCP_CONFIG, {
          mode: 0o600,
          followTargetSymlink: false,
          preRename: target => {
            if (!statIsLoop(target) && lstatOrUndefined(target)?.isSymbolicLink() !== true) {
              throw new Error('antigravity_mcp_config_changed');
            }
          },
        });
      }
    }
    try { unlinkSync(paths.legacy); } catch { /* raced removal is fine */ }
    if (opts.log !== false) {
      logger.warn(`[antigravity] normalized pre-migration MCP config: canonical=${paths.canonical} legacyRemoved=true`);
    }
    return { action: 'prepared-pre-migration', changed: true, paths };
  } catch (error) {
    if (!statIsLoop(paths.canonical) && lstatOrUndefined(paths.legacy) === undefined) {
      // A concurrent process already produced the safe layout.
      return { action: 'ok', changed: false, paths };
    }
    const reason = error instanceof Error ? error.message : String(error);
    if (opts.log !== false) {
      logger.warn(`[antigravity] could not normalize pre-migration MCP config ${paths.canonical}: ${reason}`);
    }
    return { action: 'unrecoverable-symlink-loop', changed: false, paths, reason };
  }
}

/**
 * Make the shared Antigravity MCP config safe for agy >= 1.6 to read and
 * migrate. Idempotent and best-effort; never throws for filesystem errors.
 * An explicit `canonicalPath` outside the `.../.gemini/config/mcp_config.json`
 * layout is left completely untouched.
 */
export function ensureAntigravityMcpConfigSafe(
  home: string = homedir(),
  opts: { canonicalPath?: string; log?: boolean } = {},
): AntigravityMcpConfigRepairResult {
  const defaults = antigravityMcpConfigPaths(home);
  const usingCustomPath = opts.canonicalPath !== undefined;
  const canonicalPath = opts.canonicalPath ?? defaults.canonical;
  const legacyPath = usingCustomPath ? antigravityLegacyMcpConfigPathFor(canonicalPath) : defaults.legacy;
  const paths: AntigravityMcpConfigPaths = {
    home,
    canonical: canonicalPath,
    legacy: legacyPath ?? '',
  };
  if (usingCustomPath && !legacyPath) {
    return { action: 'ok', changed: false, paths };
  }

  if (!existsSync(migratedMarkerPath(paths.canonical))) {
    return preparePreMigration(paths, opts);
  }

  // Post-migration: agy skips its config move, so symlinks can be repaired in place.
  if (statIsLoop(paths.canonical)) {
    try {
      mkdirSync(dirname(paths.canonical), { recursive: true, mode: 0o700 });
      atomicWriteFileSync(paths.canonical, EMPTY_MCP_CONFIG, {
        mode: 0o600,
        followTargetSymlink: false,
        // Another process may have repaired the loop between our check and
        // the commit; re-check at the last instant so we never clobber it.
        preRename: target => {
          if (!statIsLoop(target)) throw new Error('antigravity_mcp_config_loop_changed');
        },
      });
      if (statIsLoop(paths.legacy)) {
        replaceLegacyWithCanonicalSymlink(paths.canonical, paths.legacy);
      }
      if (opts.log !== false) {
        logger.warn(`[antigravity] repaired MCP config symlink loop: ${paths.canonical} (legacy content was unreadable; wrote empty mcpServers)`);
      }
      return { action: 'repaired-symlink-loop', changed: true, paths };
    } catch (error) {
      if (!statIsLoop(paths.canonical)) {
        // Concurrent repair won the race; treat as already safe.
        return { action: 'ok', changed: false, paths };
      }
      const reason = error instanceof Error ? error.message : String(error);
      if (opts.log !== false) {
        logger.warn(`[antigravity] detected MCP config symlink loop but could not repair ${paths.canonical}: ${reason}`);
      }
      return { action: 'unrecoverable-symlink-loop', changed: false, paths, reason };
    }
  }

  if (statIsLoop(paths.legacy)) {
    // Canonical is readable or absent — never overwrite it. Only the legacy
    // leaf is broken (e.g. a self-loop); repoint it at canonical.
    try {
      replaceLegacyWithCanonicalSymlink(paths.canonical, paths.legacy);
      if (opts.log !== false) {
        logger.warn(`[antigravity] repaired legacy MCP config symlink loop: ${paths.legacy} -> ${paths.canonical}`);
      }
      return { action: 'repaired-legacy-symlink-loop', changed: true, paths };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (opts.log !== false) {
        logger.warn(`[antigravity] detected legacy MCP config symlink loop but could not repair ${paths.legacy}: ${reason}`);
      }
      return { action: 'unrecoverable-symlink-loop', changed: false, paths, reason };
    }
  }

  // Post-migration canonical symlink pointing at a legacy regular file:
  // materialize canonical with the same content.
  const canonicalStat = lstatOrUndefined(paths.canonical);
  const legacyStat = lstatOrUndefined(paths.legacy);
  if (canonicalStat?.isSymbolicLink() && legacyStat?.isFile()
    && sameResolvedPath(paths.canonical, paths.legacy)) {
    const content = readBoundedRegularFile(paths.legacy);
    if (content !== undefined) {
      try {
        mkdirSync(dirname(paths.canonical), { recursive: true, mode: 0o700 });
        atomicWriteFileSync(paths.canonical, content, { mode: 0o600, followTargetSymlink: false });
        if (opts.log !== false) {
          logger.warn(`[antigravity] materialized MCP config symlink trap: ${paths.canonical}`);
        }
        return { action: 'materialized-canonical', changed: true, paths };
      } catch (error) {
        if (opts.log !== false) {
          logger.warn(`[antigravity] could not materialize MCP config ${paths.canonical}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  }

  return { action: 'ok', changed: false, paths };
}
