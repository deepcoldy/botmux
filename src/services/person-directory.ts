/**
 * Which person an app-scoped open_id belongs to, kept on disk for every bot on
 * this host.
 *
 * Feishu scopes open_id to one app: the same person has a different open_id
 * under every bot, so a login stored under one of them was invisible to the
 * person's other bots. union_id is the same for the person across the apps of
 * a tenant. Stores a person shares across bots (services/shared-login-consent.ts,
 * the Meego login) are keyed by it.
 *
 * Only pairs the daemon learned from Feishu are recorded: a signed event, a
 * card callback, or this app's own contact lookup (see noteSenderUnionId).
 * A recorded open_id never changes owner; a different union_id for it later is
 * a fault and is refused.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { logger } from '../utils/logger.js';

const DIRECTORY_ROOT = join(homedir(), '.botmux', 'data', 'person-directory');

/**
 * The host-wide person-directory root. Deliberately home-derived rather than
 * `config.session.dataDir`: this directory is the cross-bot shared identity map
 * and `recordPerson` has always written here even when `SESSION_DATA_DIR`
 * redirects the per-instance data dir. Read-only consumers (e.g. usage
 * clustering) must resolve the same root the writer uses, otherwise a custom
 * `SESSION_DATA_DIR` silently disables cross-bot clustering.
 */
export function personDirectoryRoot(): string {
  return DIRECTORY_ROOT;
}

const OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{4,128}$/;
const UNION_ID_RE = /^on_[A-Za-z0-9_-]{4,128}$/;
const APP_ID_RE = /^cli_[A-Za-z0-9_-]{1,128}$/;

export interface PersonRecord {
  unionId: string;
  /** The app the open_id belongs to. */
  appId: string;
}

const cache = new Map<string, PersonRecord>();

function recordPath(openId: string): string {
  return join(DIRECTORY_ROOT, `${openId}.json`);
}

function readRecord(openId: string): PersonRecord | undefined {
  try {
    const raw = JSON.parse(readFileSync(recordPath(openId), 'utf8')) as Partial<PersonRecord>;
    if (typeof raw.unionId === 'string' && UNION_ID_RE.test(raw.unionId)
      && typeof raw.appId === 'string' && APP_ID_RE.test(raw.appId)) {
      return { unionId: raw.unionId, appId: raw.appId };
    }
  } catch { /* absent or unreadable: not known */ }
  return undefined;
}

/** Record that `openId` of `appId` is the person `unionId`. Malformed input is ignored. */
export function recordPerson(appId: string, openId: string, unionId: string, beforeFirstRecord?: () => void): void {
  if (!APP_ID_RE.test(appId) || !OPEN_ID_RE.test(openId) || !UNION_ID_RE.test(unionId)) return;
  const known = personOf(openId);
  if (known) {
    if (known.unionId !== unionId || known.appId !== appId) {
      logger.warn(`[person-directory] ${openId} is already recorded for another person or app; keeping the first record`);
    }
    return;
  }
  const path = recordPath(openId);
  try {
    mkdirSync(DIRECTORY_ROOT, { recursive: true, mode: 0o700 });
    // Atomic rename prevents torn JSON, not competing first writers. Only the
    // lock + second read makes "first record wins" true across bot daemons.
    withFileLockSync(path, () => {
      const winner = readRecord(openId);
      if (winner) {
        cache.set(openId, winner);
        if (winner.unionId !== unionId || winner.appId !== appId) {
          logger.warn(`[person-directory] ${openId} is already recorded for another person or app; keeping the first record`);
        }
        return;
      }
      // Apply an earlier person-wide tombstone before this mapping becomes
      // visible to any store resolver. If it fails, no record is published and
      // the next trusted event retries the cleanup.
      beforeFirstRecord?.();
      atomicWriteFileSync(path, JSON.stringify({ unionId, appId }), { mode: 0o600 });
      cache.set(openId, { unionId, appId });
    });
  } catch (error) {
    logger.warn(`[person-directory] could not record ${openId}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The person behind `openId`, when any bot on this host has learned it. */
export function personOf(openId: string): PersonRecord | undefined {
  if (!OPEN_ID_RE.test(openId)) return undefined;
  const hit = cache.get(openId);
  if (hit) return hit;
  const record = readRecord(openId);
  if (record) cache.set(openId, record);
  return record;
}

/**
 * The key a store shared by a person's bots uses for `openId`: the person's
 * union_id once known, else the open_id itself (the store then belongs to
 * this one app, as before).
 */
export function personStoreKey(openId: string): string {
  return personOf(openId)?.unionId ?? openId;
}

/** Every open_id recorded for the person `unionId`, with the app each belongs to. */
export function openIdsOfPerson(unionId: string): Array<{ openId: string; appId: string }> {
  if (!UNION_ID_RE.test(unionId) || !existsSync(DIRECTORY_ROOT)) return [];
  const found: Array<{ openId: string; appId: string }> = [];
  for (const name of readdirSync(DIRECTORY_ROOT)) {
    if (!name.endsWith('.json')) continue;
    const openId = name.slice(0, -'.json'.length);
    const record = personOf(openId);
    if (record?.unionId === unionId) found.push({ openId, appId: record.appId });
  }
  return found;
}

/** @internal test-only */
export function __resetPersonDirectoryForTest(): void {
  cache.clear();
  rmSync(DIRECTORY_ROOT, { recursive: true, force: true });
}
