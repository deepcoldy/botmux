/**
 * Physical identity of the TRAE CLI skills cache shared by every managed
 * runtime.
 *
 * Why the skills directory and not the CLI install path: TRAE's `.system`
 * skills cache lives at `<TRAE_HOME>/skills/.system`. Different installs,
 * different bots and different `TRAE_HOME` layouts can all resolve to the SAME
 * physical cache (a symlinked skills dir, a bind alias, a sandbox mapping).
 * A registry keyed by install path or bot id would therefore split one real
 * shared domain into several independent locks and allow mixed versions to
 * write the same cache again.
 *
 * The key is `sha256(dev:ino(realpath(<TRAE_HOME>/skills)))`. The skills root
 * exists before `.system` is created and is NOT deleted when TRAE rebuilds the
 * cache, so the key is stable across marker rebuilds.
 *
 * Registry metadata lives NEXT TO the physical skills dir, never inside it:
 * TRAE recursively watches `<TRAE_HOME>/skills` (and `plugins`), so a file that
 * is rewritten on every heartbeat wakes every managed runtime into a full
 * re-scan of the skills tree (N runtimes × N writes). Putting the metadata in
 * `<physical TRAE_HOME>/.botmux-traex-runtime` keeps the same shared-domain
 * property — every occupant of one physical skills dir has the same parent and
 * the same `domainKey` — while staying outside both watched subtrees.
 *
 * Availability assumption (fail closed): the physical skills PARENT must be
 * writable so the metadata dir can be created. If it is not, this returns
 * `uncoordinated` and callers must refuse to start.
 *
 * Residual limitation: a bind-mount alias (same `dev:ino`, different
 * `realpath`) is NOT collapsed here. Symlink aliases are (realpath resolves
 * them), but two bind paths can have different parents and therefore different
 * metadata roots. We do not claim bind-alias coverage; covering it would need
 * TRAE to exclude the metadata name from its watcher or a provably shared
 * external root.
 */
import { createHash } from 'node:crypto';
import { accessSync, constants, lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { isPrivateDarwinRuntimeDirectory } from '../utils/darwin-runtime-directory.js';
import { logger } from '../utils/logger.js';

/** Legacy in-skills names. Kept only to locate and clean pre-relocation files. */
export const TRAEX_RUNTIME_LOCK_NAME = '.botmux-traex-runtime.lock';
export const TRAEX_RUNTIME_REGISTRY_NAME = '.botmux-traex-runtime.json';
/** Metadata dir created next to (not inside) the physical skills dir. */
export const TRAEX_RUNTIME_METADATA_DIR_NAME = '.botmux-traex-runtime';
export const TRAEX_RUNTIME_LOCK_TIMEOUT_MS = 5_000;

export interface TraexRuntimeDomain {
  /** Canonical physical path of `<TRAE_HOME>/skills`. */
  skillsDir: string;
  /** Stable across `.system` rebuilds and independent of path text. */
  domainKey: string;
  /** `<dirname(skillsDir)>/.botmux-traex-runtime` — outside the watched trees. */
  coordinationRoot: string;
  /** `<coordinationRoot>/<domainKey>.lock` — one real file for one cache. */
  lockPath: string;
  /** `<coordinationRoot>/<domainKey>.json`. */
  registryPath: string;
  /** Pre-relocation lock inside skillsDir; cleaned after a successful seed. */
  legacyLockPath: string;
  /** Pre-relocation registry inside skillsDir; cleaned after a successful seed. */
  legacyRegistryPath: string;
}

export type TraexDomainResolution =
  | { kind: 'ready'; domain: TraexRuntimeDomain }
  | {
      kind: 'uncoordinated';
      reason:
        | 'trae-home-unavailable'
        | 'skills-dir-unavailable'
        | 'registry-root-unavailable'
        | 'identity-unprovable';
      detail?: string;
    };

/** `<TRAE_HOME>/skills` for this process, honouring the worker's per-bot home. */
export function traexHomeForDomain(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.TRAE_HOME?.trim();
  return configured && configured.length > 0 ? configured : join(homedir(), '.trae');
}

/**
 * Resolve the one physical coordination root for a TRAE skills cache.
 *
 * The skills directory is pre-created when missing: creating it here (instead
 * of letting the CLI create it later) is what keeps the domain key stable
 * between "cache not yet created" and "cache created", a round-3 review gap.
 *
 * The metadata directory is a SIBLING of the skills directory, derived from
 * the canonical physical path. Any two occupants that share a physical skills
 * dir therefore share the same parent and the same `domainKey`, so they land on
 * the same lock/registry file without depending on `homedir()` or the textual
 * `TRAE_HOME`.
 *
 * Writability is checked on the metadata directory (the thing that must be
 * written), not on the skills directory: the lock no longer lives inside
 * skills, so a read-only skills cache does not break coordination.
 */
export function resolveTraexRuntimeDomain(
  traeHome: string = traexHomeForDomain(),
): TraexDomainResolution {
  if (!traeHome) return { kind: 'uncoordinated', reason: 'trae-home-unavailable' };
  const skillsDir = join(traeHome, 'skills');
  let physical: string;
  try {
    mkdirSync(skillsDir, { recursive: true });
    physical = realpathSync(skillsDir);
  } catch (err) {
    const detail = errorText(err);
    logger.warn('[traex-runtime] skills dir unavailable', { traeHome, skillsDir, detail });
    return {
      kind: 'uncoordinated',
      reason: 'skills-dir-unavailable',
      detail,
    };
  }
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(physical, { bigint: true });
    if (!stat.isDirectory()) {
      const detail = `${physical} is not a directory`;
      logger.warn('[traex-runtime] skills identity unprovable', { physical, detail });
      return { kind: 'uncoordinated', reason: 'identity-unprovable', detail };
    }
  } catch (err) {
    const detail = errorText(err);
    logger.warn('[traex-runtime] skills identity unprovable', { physical, detail });
    return { kind: 'uncoordinated', reason: 'identity-unprovable', detail };
  }
  if (process.platform === 'darwin' && !isPrivateDarwinRuntimeDirectory(physical)) {
    const detail = 'Darwin runtime coordination requires a current-user-owned skills directory without writable sharing or extended ACLs';
    logger.warn('[traex-runtime] skills identity unprovable', { physical, detail });
    return {
      kind: 'uncoordinated', reason: 'identity-unprovable',
      detail,
    };
  }
  const coordinationRoot = join(dirname(physical), TRAEX_RUNTIME_METADATA_DIR_NAME);
  try {
    // 0700 applies only when this call creates the directory; an existing dir
    // keeps its mode. The registry file itself is written 0600.
    mkdirSync(coordinationRoot, { recursive: true, mode: 0o700 });
    accessSync(coordinationRoot, constants.W_OK);
  } catch (err) {
    const detail = `${coordinationRoot}: ${errorText(err)}`;
    logger.warn('[traex-runtime] coordination root unavailable', {
      physical,
      coordinationRoot,
      reason: 'registry-root-unavailable',
      detail,
    });
    return { kind: 'uncoordinated', reason: 'registry-root-unavailable', detail };
  }
  // The metadata root is shared by every occupant of this physical cache, so a
  // pre-planted redirect or a world-writable location must fail closed. This is
  // deliberately conservative: real directory (no symlink) + owner + not
  // world-writable. Group sharing is allowed for shared deployments. Windows
  // has no getuid and its mode bits are not POSIX, so the check is skipped.
  if (process.platform !== 'win32') {
    let coordinationStat: ReturnType<typeof lstatSync>;
    try {
      coordinationStat = lstatSync(coordinationRoot);
    } catch (err) {
      const detail = `${coordinationRoot}: ${errorText(err)}`;
      logger.warn('[traex-runtime] coordination root unprovable', { coordinationRoot, detail });
      return { kind: 'uncoordinated', reason: 'identity-unprovable', detail };
    }
    if (coordinationStat.isSymbolicLink() || !coordinationStat.isDirectory()) {
      const detail = `${coordinationRoot}: coordination root must be a real directory, not a symlink`;
      logger.warn('[traex-runtime] coordination root unprovable', { coordinationRoot, detail });
      return { kind: 'uncoordinated', reason: 'identity-unprovable', detail };
    }
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    if (uid !== undefined && coordinationStat.uid !== uid) {
      const detail = `${coordinationRoot}: coordination root owner uid ${coordinationStat.uid} != ${uid}`;
      logger.warn('[traex-runtime] coordination root unprovable', { coordinationRoot, detail });
      return { kind: 'uncoordinated', reason: 'identity-unprovable', detail };
    }
    if ((coordinationStat.mode & 0o002) !== 0) {
      const detail = `${coordinationRoot}: coordination root is world-writable`;
      logger.warn('[traex-runtime] coordination root unprovable', { coordinationRoot, detail });
      return { kind: 'uncoordinated', reason: 'identity-unprovable', detail };
    }
  }
  const domainKey = createHash('sha256')
    .update(`${stat.dev}:${stat.ino}`)
    .digest('hex');
  return {
    kind: 'ready',
    domain: {
      skillsDir: physical,
      domainKey,
      coordinationRoot,
      lockPath: join(coordinationRoot, `${domainKey}.lock`),
      registryPath: join(coordinationRoot, `${domainKey}.json`),
      legacyLockPath: join(physical, TRAEX_RUNTIME_LOCK_NAME),
      legacyRegistryPath: join(physical, TRAEX_RUNTIME_REGISTRY_NAME),
    },
  };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
