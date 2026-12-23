import { accessSync, constants as fsConstants, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { expandHomePath } from '../utils/working-dir.js';

/** The historical backing root. An explicit spelling of this path is still the
 * default: it neither needs a persisted override nor changes legacy creation
 * semantics. */
export function defaultSessionTempCacheRoot(): string {
  return join(homedir(), '.cache', 'botmux', 'session-tmp');
}

/** Same accepted path spellings as worktreeRoot: absolute or `~/`-prefixed. */
export function normalizeSessionTmpRoot(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  return value && (isAbsolute(value) || value === '~' || value.startsWith('~/')) ? value : undefined;
}

export function resolveSessionTmpRoot(path: string): string {
  return resolve(expandHomePath(path));
}

export const SESSION_TMP_ROOT_MARKER = '.botmux-session-tmp-root';
const SESSION_TMP_ROOT_MARKER_CONTENT = 'botmux-session-tmp-v1\n';

export function hasSessionTmpRootMarker(root: string): boolean {
  try { return readFileSync(join(root, SESSION_TMP_ROOT_MARKER), 'utf8') === SESSION_TMP_ROOT_MARKER_CONTENT; }
  catch { return false; }
}

/** Dedicated private storage prevents both foreign-directory deletion and
 * another account pre-creating a session leaf before its real owner starts. */
function usableDedicatedRoot(root: string): boolean {
  try {
    const stat = statSync(root);
    if (!stat.isDirectory()) return false;
    if (process.getuid && stat.uid !== process.getuid()) return false;
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) return false;
    accessSync(root, fsConstants.W_OK | fsConstants.X_OK);
    return hasSessionTmpRootMarker(root) || readdirSync(root).length === 0;
  } catch {
    return false;
  }
}

/** Install the ownership marker on first use; concurrent first writers settle
 * by re-reading the marker rather than overwriting it. */
export function ensureCustomSessionTmpRoot(root: string): void {
  if (!usableDedicatedRoot(root)) throw new Error('sessionTmpRoot must be an owned private (0700) empty or botmux-marked directory');
  if (hasSessionTmpRootMarker(root)) return;
  try { writeFileSync(join(root, SESSION_TMP_ROOT_MARKER), SESSION_TMP_ROOT_MARKER_CONTENT, { mode: 0o600, flag: 'wx' }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !hasSessionTmpRootMarker(root)) throw error;
  }
}

export function isValidSessionTmpIdleMaxDays(raw: unknown): raw is number {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0;
}

function pathVariants(path: string): string[] {
  const absolute = resolve(path);
  try { return [...new Set([absolute, realpathSync(absolute)])]; }
  catch { return [absolute]; }
}

function pathInside(parent: string, candidate: string): boolean {
  const rel = relative(parent, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Every authority root the worker freezes as BOTMUX_HOME. Keep scratch out of
 * all of them, including a symlinked configured root; core-only sandboxes must
 * never need a writable carve-out beside credentials. */
export function sessionTmpRootInsideBotmuxHome(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const homes = new Set([join(homedir(), '.botmux')]);
  const dataDir = env.SESSION_DATA_DIR?.trim();
  if (dataDir) homes.add(dirname(resolveSessionTmpRoot(dataDir)));
  const explicitHome = env.BOTMUX_HOME?.trim();
  if (explicitHome) homes.add(resolveSessionTmpRoot(explicitHome));
  const candidates = pathVariants(resolveSessionTmpRoot(root));
  for (const home of homes) {
    for (const authority of pathVariants(home)) {
      if (candidates.some(candidate => pathInside(authority, candidate))) return true;
    }
  }
  return false;
}

export type SessionTmpRootWrite =
  | { ok: true; value: string | null }
  | { ok: false };

/** Shared Dashboard/CLI write validation. The directory must already exist so
 * an unmounted data disk cannot be recreated silently on the system disk. */
export function validateSessionTmpRootWrite(
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env,
): SessionTmpRootWrite {
  if (typeof raw !== 'string') return { ok: false };
  if (!raw.trim()) return { ok: true, value: null };
  const normalized = normalizeSessionTmpRoot(raw);
  if (!normalized) return { ok: false };
  const resolved = resolveSessionTmpRoot(normalized);
  // Saving the historical path is an explicit reset to legacy auto-create
  // semantics, and therefore does not require the directory to pre-exist.
  if (resolved === resolve(defaultSessionTempCacheRoot())) return { ok: true, value: null };
  if (resolved === parse(resolved).root || sessionTmpRootInsideBotmuxHome(resolved, env)) return { ok: false };
  if (!usableDedicatedRoot(resolved)) return { ok: false };
  return { ok: true, value: normalized };
}
