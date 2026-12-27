import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { withFileLockSync } from '../utils/file-lock.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { logger } from '../utils/logger.js';
import { isUsableOpenId } from '../utils/open-id.js';
import { cliAuthEpochChangedAt, readCliAuthEpoch } from './cli-auth-epoch.js';
import { personOf, personStoreKey, type PersonRecord } from './person-directory.js';
import { grantSharedLoginConsentForPerson } from './shared-login-consent.js';
import { meegoChallengePath, meegoGenerationPath, meegoInterruptedPath, meegoNotSavedPath, readLiveMeegoChallenge } from './meego-challenge-layout.js';

/** Host credentials and detached execution state share a fixed authority root,
 * independent of SESSION_DATA_DIR / core-only routing configuration. */
const DEFAULT_BYTEDCLI_HOME_ROOT = join(homedir(), '.botmux', 'data', 'bytedcli-home');
export let BYTEDCLI_HOME_ROOT = DEFAULT_BYTEDCLI_HOME_ROOT;
export let BACKGROUND_JOBS_HOME_ROOT = join(dirname(BYTEDCLI_HOME_ROOT), 'background-jobs');
/** Each person's Meego login, shared by every session of theirs on this host
 * (services/meego-auth.ts). */
export let MEEGO_HOME_ROOT = join(dirname(BYTEDCLI_HOME_ROOT), 'meego-home');

/** Bind bytedcli, background-job and Meego roots to one test HOME; null restores defaults. */
export function __testOnly_setBytedcliHomeRoot(root: string | null): void {
  BYTEDCLI_HOME_ROOT = root ?? DEFAULT_BYTEDCLI_HOME_ROOT;
  BACKGROUND_JOBS_HOME_ROOT = join(dirname(BYTEDCLI_HOME_ROOT), 'background-jobs');
  MEEGO_HOME_ROOT = join(dirname(BYTEDCLI_HOME_ROOT), 'meego-home');
}
/** Where the official meegle CLI keeps its login: `$HOME/.meegle`, resolved
 * through the OS home directory with no override. */
export const MEEGO_STORE_DIR = '.meegle';
/** Meego credentials bytedcli takes from the environment ahead of the HOME's
 *  login. Inherited, they are the host operator's, never the person's. */
/** bytedcli's only non-default Meego tenant; no tenant is the default one. */
export type MeegoTenant = 'dcar';
export const MEEGO_TENANTS: readonly MeegoTenant[] = ['dcar'];
export const MEEGO_ENV_CREDENTIALS = ['MEEGLE_USER_ACCESS_TOKEN', 'BYTEDCLI_MEEGO_ACCESS_TOKEN', 'BYTEDCLI_MEEGO_COOKIE'] as const;

/**
 * Everything this host keeps for one person's Meego login, all epochs.
 *
 * Keyed by the person's union_id once known (person-directory.ts), so every
 * bot of theirs finds the same login; a bot still needs the person's consent to
 * use it (shared-login-consent.ts). Until then it is keyed by the open_id and
 * belongs to that one app.
 */
export function meegoPersonRoot(openId: string): string {
  // Concatenated into a path: a `../`-shaped id must not reach another directory.
  if (!isUsableOpenId(openId)) throw new Error(`[meego-home] unusable open_id: ${JSON.stringify(openId)}`);
  const person = personOf(openId);
  if (!person) return join(MEEGO_HOME_ROOT, openId);
  adoptOpenIdMeegoStore(openId, person);
  return join(MEEGO_HOME_ROOT, person.unionId);
}

/** Serialize store adoption with person-wide logout cleanup. The callback gets
 * the immutable current root without triggering adoption recursively. */
export function withMeegoPersonStoreLock<T>(openId: string, fn: (root: string) => T): T {
  if (!isUsableOpenId(openId)) throw new Error(`[meego-home] unusable open_id: ${JSON.stringify(openId)}`);
  const root = join(MEEGO_HOME_ROOT, personOf(openId)?.unionId ?? openId);
  mkdirSync(dirname(root), { recursive: true, mode: 0o700 });
  return withFileLockSync(root, () => fn(root));
}

/** The revocation epoch of this person's Meego login. */
export function meegoAuthEpoch(openId: string): number {
  meegoPersonRoot(openId);
  return readCliAuthEpoch(personStoreKey(openId));
}

/** Newest non-empty meegle credential file in one Meego HOME; -1 when it holds no login. */
function meegoLoginMs(home: string): number {
  const store = join(home, MEEGO_STORE_DIR);
  let newest = -1;
  let files: string[];
  try { files = readdirSync(store); } catch { return newest; }
  for (const file of files) {
    if (!/^credentials.*\.enc$/.test(file)) continue;
    try {
      const stat = statSync(join(store, file));
      if (stat.size > 0) newest = Math.max(newest, stat.mtimeMs);
    } catch { /* vanished meanwhile */ }
  }
  return newest;
}

/**
 * The meegle logins in one HOME (a credential file per profile, i.e. per
 * tenant) with when each was saved. Those saved before `revokedAt` (the
 * person's last /logout all) are deleted: a newer login of another profile in
 * the same store must not keep them alive.
 */
function liveMeegoLogins(home: string, revokedAt: number): Map<string, number> {
  const store = join(home, MEEGO_STORE_DIR);
  const logins = new Map<string, number>();
  let files: string[];
  try { files = readdirSync(store); } catch { return logins; }
  for (const file of files) {
    if (!/^credentials.*\.enc$/.test(file)) continue;
    const path = join(store, file);
    let stat: ReturnType<typeof statSync>;
    try { stat = statSync(path); } catch { continue; }
    if (stat.size === 0) continue;
    if (stat.mtimeMs <= revokedAt) rmSync(path, { force: true });
    else logins.set(file, stat.mtimeMs);
  }
  return logins;
}

/** Move the independent poll/failure/retry records under the same locks as the
 * challenge. Newer generations win; equal generations use their observation time. */
function migrateMeegoFlowFiles(legacyHome: string, home: string, tenant: 'dcar' | undefined, revokedAt: number): void {
  const files = [
    { kind: 'at' as const, legacy: meegoInterruptedPath(legacyHome, tenant), current: meegoInterruptedPath(home, tenant) },
    { kind: 'at' as const, legacy: meegoNotSavedPath(legacyHome, tenant), current: meegoNotSavedPath(home, tenant) },
    { kind: 'generation' as const, legacy: meegoGenerationPath(legacyHome, tenant), current: meegoGenerationPath(home, tenant) },
  ];
  const read = (path: string): { raw: string; value: Record<string, unknown> } | null => {
    try {
      const raw = readFileSync(path, 'utf8');
      const value = JSON.parse(raw) as Record<string, unknown>;
      return value && typeof value === 'object' ? { raw, value } : null;
    } catch { return null; }
  };
  for (const file of files) {
    const legacy = read(file.legacy);
    if (!legacy) continue;
    if (file.kind === 'generation') {
      const legacyGeneration = typeof legacy.value.generation === 'number' && Number.isInteger(legacy.value.generation)
        ? legacy.value.generation : 0;
      const current = read(file.current);
      const currentGeneration = current && typeof current.value.generation === 'number' && Number.isInteger(current.value.generation)
        ? current.value.generation as number : 0;
      if (legacyGeneration > currentGeneration) atomicWriteFileSync(file.current, legacy.raw, { mode: 0o600, followTargetSymlink: false });
      rmSync(file.legacy, { force: true });
      continue;
    }
    const at = typeof legacy.value.at === 'number' && Number.isFinite(legacy.value.at) ? legacy.value.at : 0;
    if (at <= revokedAt) { rmSync(file.legacy, { force: true }); continue; }
    const current = read(file.current);
    const currentAt = current && typeof current.value.at === 'number' && Number.isFinite(current.value.at) ? current.value.at : 0;
    const generation = typeof legacy.value.generation === 'number' && Number.isInteger(legacy.value.generation) ? legacy.value.generation : 0;
    const currentGeneration = current && typeof current.value.generation === 'number' && Number.isInteger(current.value.generation)
      ? current.value.generation as number : 0;
    if (!current || generation > currentGeneration || (generation === currentGeneration && at > currentAt)) {
      atomicWriteFileSync(file.current, legacy.raw, { mode: 0o600, followTargetSymlink: false });
    }
    rmSync(file.legacy, { force: true });
  }
}

/** Move live device-flow control state without losing a link already delivered.
 * Pollers re-resolve meegoHomeFor on every tick, so after this locked move they
 * continue at the person's current HOME instead of the vanished legacy path. */
function migrateLiveMeegoChallenges(legacyHome: string, home: string, now: number, revokedAt: number): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  let entries: string[];
  try { entries = readdirSync(legacyHome); } catch { return; }
  const tenants = new Set<'dcar' | undefined>([undefined]);
  for (const name of entries) if (name.endsWith('-dcar')) tenants.add('dcar');
  for (const tenant of tenants) {
    const legacyPath = meegoChallengePath(legacyHome, tenant);
    const currentPath = meegoChallengePath(home, tenant);
    withFileLockSync(legacyPath, () => {
      withFileLockSync(currentPath, () => {
        const legacy = readLiveMeegoChallenge(legacyPath, now);
        if (!legacy || legacy.createdAt <= revokedAt) {
          rmSync(legacyPath, { force: true });
          migrateMeegoFlowFiles(legacyHome, home, tenant, revokedAt);
          return;
        }
        let current = readLiveMeegoChallenge(currentPath, now);
        if (current && current.createdAt <= revokedAt) {
          rmSync(currentPath, { force: true });
          current = null;
        }
        if (current?.token === legacy.token) {
          // Delivery confirmations may have updated one copy after creation.
          if (legacy.mtimeMs > current.mtimeMs) atomicWriteFileSync(currentPath, legacy.raw, { mode: 0o600 });
        } else if (!current || legacy.createdAt > current.createdAt) {
          atomicWriteFileSync(currentPath, legacy.raw, { mode: 0o600 });
        }
        rmSync(legacyPath, { force: true });
        migrateMeegoFlowFiles(legacyHome, home, tenant, revokedAt);
      });
    });
  }
}

/**
 * Move a login stored under one of the person's open_ids to their union_id.
 * Only the open_id's current epoch counts, and it lands in the person's current
 * epoch. Logins older than the person's last revocation of all bots are
 * deleted; of two stores with live logins one is kept whole (see below). A bot
 * whose open_id held a live login keeps the person's consent: they had logged
 * in through it.
 */
function adoptOpenIdMeegoStore(openId: string, person: PersonRecord): void {
  const legacyRoot = join(MEEGO_HOME_ROOT, openId);
  if (!existsSync(legacyRoot)) return;
  const personRoot = join(MEEGO_HOME_ROOT, person.unionId);
  withFileLockSync(personRoot, () => {
    if (!existsSync(legacyRoot)) return;
    const legacyHome = join(legacyRoot, `epoch-${readCliAuthEpoch(openId)}`);
    const revokedAt = cliAuthEpochChangedAt(person.unionId);
    const legacy = liveMeegoLogins(legacyHome, revokedAt);
    const home = join(personRoot, `epoch-${readCliAuthEpoch(person.unionId)}`);
    const current = liveMeegoLogins(home, revokedAt);
    const live = legacy.size > 0;
    // Complete all fallible challenge moves BEFORE the credential store swap;
    // a failure therefore leaves the legacy login intact for a later retry.
    migrateLiveMeegoChallenges(legacyHome, home, Date.now(), revokedAt);
    if (live) {
      // meegle encrypts the logins of a `.meegle` with the key kept beside them
      // (`.machine-key`, random per store): a credential file copied into
      // another store no longer authenticates. One store is kept whole. The
      // open_id's store replaces the person's only when it covers every
      // current profile without making any shared profile older, and it either
      // adds a profile or has at least one strictly newer shared one — never
      // downgrading a login the person already has.
      const sharedProfiles = [...current.keys()].filter(profile => legacy.has(profile));
      const coversAllCurrent = [...current.keys()].every(profile => legacy.has(profile));
      const noSharedDowngrade = sharedProfiles.every(
        profile => (legacy.get(profile) ?? Number.NEGATIVE_INFINITY) >= (current.get(profile) ?? Number.NEGATIVE_INFINITY),
      );
      const addsProfile = legacy.size > current.size;
      const hasNewerShared = sharedProfiles.some(
        profile => (legacy.get(profile) ?? Number.NEGATIVE_INFINITY) > (current.get(profile) ?? Number.NEGATIVE_INFINITY),
      );
      if (coversAllCurrent && noSharedDowngrade && (addsProfile || hasNewerShared)) {
        // Only the encrypted store changes hands. Login challenges live in the
        // epoch HOME root and must survive a store replacement.
        mkdirSync(home, { recursive: true, mode: 0o700 });
        rmSync(join(home, MEEGO_STORE_DIR), { recursive: true, force: true });
        renameSync(join(legacyHome, MEEGO_STORE_DIR), join(home, MEEGO_STORE_DIR));
      } else {
        const dropped = [...legacy.keys()].filter(profile => !current.has(profile));
        if (dropped.length) logger.warn(`[meego-home] ${openId} had Meego logins (${dropped.join(', ')}) the person's store has not; they are not kept`);
      }
    }
    // Consent is written before legacy cleanup too. If either the swap or the
    // final removal fails, replaying adoption still finds the live login or
    // the already-persisted consent instead of losing it halfway through.
    if (live && meegoLoginMs(home) > revokedAt) {
      grantSharedLoginConsentForPerson(person.unionId, person.appId);
    }
    rmSync(legacyRoot, { recursive: true, force: true });
    logger.info(`[meego-home] moved the Meego login of ${openId} to its person key`);
  });
}

/**
 * The HOME whose `.meegle` holds this person's current Meego login.
 *
 * Keyed by the revocation epoch: revoking bumps it, so a meegle process that
 * was refreshing at that moment can only write under a directory that is never
 * handed out again.
 */
export function meegoHomeFor(openId: string, epoch = meegoAuthEpoch(openId)): string {
  return join(meegoPersonRoot(openId), `epoch-${epoch}`);
}

/** Whether this person's current Meego store holds a login; a read, never a login attempt. */
export function hasMeegoLogin(openId: string): boolean {
  return isUsableOpenId(openId) && meegoLoginMs(meegoHomeFor(openId)) >= 0;
}

/** Create this person's Meego store (0700 throughout) and return its HOME.
 *  The session wrapper only links to it; it never creates it. */
export function ensureMeegoStore(openId: string, epoch = meegoAuthEpoch(openId)): string {
  const home = meegoHomeFor(openId, epoch);
  mkdirSync(join(home, MEEGO_STORE_DIR), { recursive: true, mode: 0o700 });
  return home;
}

const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function backgroundJobHome(jobId: string): string {
  if (!JOB_ID.test(jobId)) throw new Error('invalid_background_job_id');
  return join(BACKGROUND_JOBS_HOME_ROOT, jobId);
}

export function ensureBackgroundJobHome(jobId: string): string {
  const home = backgroundJobHome(jobId);
  for (const dir of [BACKGROUND_JOBS_HOME_ROOT, home]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('invalid_background_home');
    chmodSync(dir, 0o700);
  }
  return home;
}

/** Tombstone first, then best-effort removal of this job only. Reads retry a
 * failed cleanup; a filesystem error must never roll back durable revocation. */
export function cleanupBackgroundJobHome(jobId: string): void {
  try { rmSync(backgroundJobHome(jobId), { recursive: true, force: true }); }
  catch (error) {
    logger.warn(`[background-execution] state cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
