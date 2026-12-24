/**
 * Read-only local caller identity & cross-bot person clustering for Usage Analytics.
 *
 * Feishu scopes `open_id` per app, so the same real person talking to two bots
 * records two different `callerOpenId` values in the ledger. When local
 * `person-directory` links those `open_id`s to a shared `union_id`, we cluster
 * them under that `union_id` and resolve the freshest human-readable name from
 * local `identities-<appId>.json` caches — with zero network calls and without
 * exposing email PII.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.js';
import { personDirectoryRoot } from './person-directory.js';

const OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{4,128}$/;
const UNION_ID_RE = /^on_[A-Za-z0-9_-]{4,128}$/;
const APP_ID_RE = /^cli_[A-Za-z0-9_-]{1,128}$/;

export interface ResolvedUsageCaller {
  /** Stable cluster key: tenant-wide `unionId` when known, else raw `callerOpenId` (or `''`). */
  id: string;
  /** Display name resolved from local identity cache, or empty when unknown. */
  name: string;
  /** Original normalized `callerOpenId` from the ledger record. */
  openId: string;
}

export type UsageCallerResolver = (bot: string, callerOpenId: string) => ResolvedUsageCaller;

interface CachedIdentityEntry {
  name: string;
  updatedAt: number;
}

interface CachedIdentityFile {
  mtimeMs: number;
  byOpenId: Map<string, CachedIdentityEntry>;
}

interface PersonDirRecord {
  unionId: string;
  appId: string;
}

interface CachedPersonDir {
  dirMtimeMs: number;
  byOpenId: Map<string, PersonDirRecord>;
  byUnionId: Map<string, Array<{ openId: string; appId: string }>>;
}

function sanitizeDisplayName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 120);
}

/** Create a read-only local caller resolver with mtime-validated disk caches so
 *  long-running Dashboard processes observe newly learned names automatically. */
export function createLocalUsageCallerResolver(options: {
  /** Root for per-app `identities-<appId>.json` caches. Defaults to config data dir. */
  dataDir?: string;
  /** Person-directory root. Must match `recordPerson()`'s writer root; defaults
   *  to the home-derived host-wide root, NOT `config.session.dataDir`, because
   *  the writer ignores a redirected `SESSION_DATA_DIR`. */
  personDir?: string;
} = {}): UsageCallerResolver {
  const identityCache = new Map<string, CachedIdentityFile>();
  let personDirCache: CachedPersonDir | null = null;

  const dataDir = () => options.dataDir ?? config.session.dataDir;
  const personDirectory = () => options.personDir ?? personDirectoryRoot();

  function loadIdentityFile(appId: string): Map<string, CachedIdentityEntry> {
    if (!APP_ID_RE.test(appId)) return new Map();
    const fp = join(dataDir(), `identities-${appId}.json`);
    let mtimeMs: number;
    try {
      mtimeMs = statSync(fp).mtimeMs;
    } catch {
      identityCache.delete(appId);
      return new Map();
    }
    const cached = identityCache.get(appId);
    if (cached && cached.mtimeMs === mtimeMs) return cached.byOpenId;

    const byOpenId = new Map<string, CachedIdentityEntry>();
    try {
      const parsed = JSON.parse(readFileSync(fp, 'utf-8'));
      if (Array.isArray(parsed)) {
        for (const rec of parsed) {
          if (!rec || typeof rec !== 'object') continue;
          const openId = typeof rec.openId === 'string' ? rec.openId.trim() : '';
          const name = sanitizeDisplayName(rec.name);
          if (!openId || !name) continue;
          const updatedAt = typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0;
          const prev = byOpenId.get(openId);
          if (!prev || updatedAt >= prev.updatedAt) {
            byOpenId.set(openId, { name, updatedAt });
          }
        }
      }
    } catch {
      /* corrupt or mid-write file: degrade gracefully to empty map */
    }
    identityCache.set(appId, { mtimeMs, byOpenId });
    return byOpenId;
  }

  function loadPersonDirectory(): CachedPersonDir {
    const dir = personDirectory();
    let dirMtimeMs = -1;
    try {
      if (existsSync(dir)) dirMtimeMs = statSync(dir).mtimeMs;
    } catch {
      dirMtimeMs = -1;
    }
    if (dirMtimeMs < 0) {
      return { dirMtimeMs: -1, byOpenId: new Map(), byUnionId: new Map() };
    }
    if (personDirCache && personDirCache.dirMtimeMs === dirMtimeMs) return personDirCache;

    const byOpenId = new Map<string, PersonDirRecord>();
    const byUnionId = new Map<string, Array<{ openId: string; appId: string }>>();
    try {
      for (const fileName of readdirSync(dir)) {
        if (!fileName.endsWith('.json')) continue;
        const openId = fileName.slice(0, -'.json'.length);
        if (!OPEN_ID_RE.test(openId)) continue;
        try {
          const raw = JSON.parse(readFileSync(join(dir, fileName), 'utf-8')) as Partial<PersonDirRecord>;
          if (typeof raw.unionId === 'string' && UNION_ID_RE.test(raw.unionId)
            && typeof raw.appId === 'string' && APP_ID_RE.test(raw.appId)) {
            const entry = { unionId: raw.unionId, appId: raw.appId };
            byOpenId.set(openId, entry);
            let group = byUnionId.get(raw.unionId);
            if (!group) { group = []; byUnionId.set(raw.unionId, group); }
            group.push({ openId, appId: raw.appId });
          }
        } catch { /* skip unreadable record */ }
      }
    } catch { /* directory disappeared or unreadable */ }
    personDirCache = { dirMtimeMs, byOpenId, byUnionId };
    return personDirCache;
  }

  return (bot: string, rawCallerOpenId: string): ResolvedUsageCaller => {
    const openId = rawCallerOpenId.trim();
    if (!openId) return { id: '', name: '', openId: '' };

    const personDir = loadPersonDirectory();
    const person = personDir.byOpenId.get(openId);
    const clusterId = person?.unionId ?? openId;

    // 1. Try the exact bot's identity cache first.
    let best: CachedIdentityEntry | undefined = bot ? loadIdentityFile(bot).get(openId) : undefined;

    // 2. If person-directory links this openId to an app or cross-bot unionId,
    //    check linked identities to pick the freshest known human name.
    if (person) {
      const linked = personDir.byUnionId.get(person.unionId) ?? [{ openId, appId: person.appId }];
      for (const peer of linked) {
        const hit = loadIdentityFile(peer.appId).get(peer.openId);
        if (hit && (!best || hit.updatedAt > best.updatedAt)) {
          best = hit;
        }
      }
    }

    return {
      id: clusterId,
      name: best?.name ?? '',
      openId,
    };
  };
}
