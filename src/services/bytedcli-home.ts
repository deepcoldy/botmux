import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { withFileLockSync } from '../utils/file-lock.js';
import { logger } from '../utils/logger.js';
import { isUsableOpenId } from '../utils/user-token.js';
import { cliAuthEpochChangedAt, readCliAuthEpoch } from './cli-auth-epoch.js';
import { personOf, personStoreKey, type PersonRecord } from './person-directory.js';
import { grantSharedLoginConsentForPerson } from './shared-login-consent.js';

/** Host credentials and detached execution state share a fixed authority root,
 * independent of SESSION_DATA_DIR / core-only routing configuration. */
export const BYTEDCLI_HOME_ROOT = join(homedir(), '.botmux', 'data', 'bytedcli-home');
export const BACKGROUND_JOBS_HOME_ROOT = join(dirname(BYTEDCLI_HOME_ROOT), 'background-jobs');
/** Each person's Meego login, shared by every session of theirs on this host
 * (services/meego-auth.ts). */
export const MEEGO_HOME_ROOT = join(dirname(BYTEDCLI_HOME_ROOT), 'meego-home');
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
    const legacyLogin = meegoLoginMs(legacyHome);
    const live = legacyLogin >= 0 && legacyLogin > cliAuthEpochChangedAt(person.unionId);
    const home = join(personRoot, `epoch-${readCliAuthEpoch(person.unionId)}`);
    if (live) {
      const revokedAt = cliAuthEpochChangedAt(person.unionId);
      const legacy = liveMeegoLogins(legacyHome, revokedAt);
      const current = liveMeegoLogins(home, revokedAt);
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
        rmSync(home, { recursive: true, force: true });
        mkdirSync(personRoot, { recursive: true, mode: 0o700 });
        renameSync(legacyHome, home);
      } else {
        const dropped = [...legacy.keys()].filter(profile => !current.has(profile));
        if (dropped.length) logger.warn(`[meego-home] ${openId} had Meego logins (${dropped.join(', ')}) the person's store has not; they are not kept`);
      }
    }
    rmSync(legacyRoot, { recursive: true, force: true });
    if (live && meegoLoginMs(home) > cliAuthEpochChangedAt(person.unionId)) {
      grantSharedLoginConsentForPerson(person.unionId, person.appId);
    }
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
