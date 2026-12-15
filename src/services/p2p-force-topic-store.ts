/**
 * Durable, app-scoped provenance for DM topics explicitly materialized by /t.
 *
 * Default P2P routing deliberately folds root_id + thread_id replies into one
 * chat-scope session. A /t-created topic is the exception, including a bare /t
 * that intentionally creates no Session yet. Active-session ownership alone
 * cannot represent that setup-only state and also has a short registration race,
 * so the dispatcher records the explicit user intent before releasing its raw
 * per-chat routing lane.
 */
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from '../config.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { logger } from '../utils/logger.js';
import { withFileLockSync } from '../utils/file-lock.js';

const MAX_ROOTS_PER_APP = 10_000;

type RootRecord = { chatId: string; createdAt: number };
type RootStore = Record<string, RootRecord>;

const caches = new Map<string, Map<string, RootRecord>>();
const fileStamps = new Map<string, string>();

function fileStamp(file: string): string {
  if (!existsSync(file)) return `${file}:missing`;
  const stat = statSync(file, { bigint: true });
  return `${file}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
}

function fileFor(larkAppId: string): string {
  return join(config.session.dataDir, 'p2p-force-topic-roots', `${larkAppId}.json`);
}

function load(larkAppId: string, strict = false): Map<string, RootRecord> {
  const file = fileFor(larkAppId);
  const stamp = fileStamp(file);
  const cached = caches.get(larkAppId);
  if (cached && fileStamps.get(larkAppId) === stamp) return cached;

  const roots = new Map<string, RootRecord>();
  try {
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf-8')) as RootStore;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const entries = Object.entries(parsed)
          .filter((entry): entry is [string, RootRecord] => {
            const [rootId, record] = entry;
            return !!rootId
              && !!record
              && typeof record === 'object'
              && typeof record.chatId === 'string'
              && record.chatId.length > 0
              && typeof record.createdAt === 'number'
              && Number.isFinite(record.createdAt);
          })
          .sort((a, b) => a[1].createdAt - b[1].createdAt)
          .slice(-MAX_ROOTS_PER_APP);
        for (const entry of entries) roots.set(...entry);
      }
    }
  } catch (err) {
    logger.warn(`[p2p-force-topic] failed to load ${file}: ${err}`);
    if (strict) throw err;
  }
  fileStamps.set(larkAppId, stamp);
  caches.set(larkAppId, roots);
  return roots;
}

function persist(larkAppId: string, roots: Map<string, RootRecord>, durable = false): void {
  const file = fileFor(larkAppId);
  try {
    mkdirSync(dirname(file), { recursive: true });
    atomicWriteFileSync(file, `${JSON.stringify(Object.fromEntries(roots), null, 2)}\n`, { mode: 0o600, durable });
    fileStamps.set(larkAppId, fileStamp(file));
  } catch (err) {
    // Keep the in-process marker even if persistence is temporarily unavailable.
    logger.warn(`[p2p-force-topic] failed to persist ${file}: ${err}`);
    if (durable) {
      caches.delete(larkAppId); fileStamps.delete(larkAppId);
      throw err;
    }
  }
}

export function recordP2pForceTopicRoot(larkAppId: string, rootId: string, chatId: string, options?: { durable?: boolean }): void {
  if (!larkAppId || !rootId || !chatId) return;
  const file = fileFor(larkAppId);
  mkdirSync(dirname(file), { recursive: true });
  withFileLockSync(file, () => {
    // Re-read under the lock, even if this process has an older cached map.
    fileStamps.delete(larkAppId);
    const roots = load(larkAppId, true);
    roots.delete(rootId);
    roots.set(rootId, { chatId, createdAt: Date.now() });
    while (roots.size > MAX_ROOTS_PER_APP) {
      const oldest = roots.keys().next().value as string | undefined;
      if (!oldest) break;
      roots.delete(oldest);
    }
    persist(larkAppId, roots, options?.durable);
  });
}

export function isP2pForceTopicRoot(larkAppId: string, rootId: string, chatId: string): boolean {
  if (!larkAppId || !rootId || !chatId) return false;
  return load(larkAppId).get(rootId)?.chatId === chatId;
}

/** Drop an explicit-topic marker. Used when a fork anchor is recalled after a
 *  failed fork: the topic never materialized, so later root-linked replies must
 *  keep folding into the flat DM session instead of promoting to thread-scope.
 *  chatId is optional — the marker is app-scoped by root, but passing it keeps
 *  the delete symmetric with isP2pForceTopicRoot's chat match. */
export function removeP2pForceTopicRoot(larkAppId: string, rootId: string, chatId?: string): void {
  if (!larkAppId || !rootId) return;
  const file = fileFor(larkAppId);
  mkdirSync(dirname(file), { recursive: true });
  withFileLockSync(file, () => {
    fileStamps.delete(larkAppId);
    const roots = load(larkAppId, true);
    if (chatId && roots.get(rootId)?.chatId !== chatId) return;
    if (!roots.delete(rootId)) return;
    persist(larkAppId, roots);
  });
}

/** Test-only: simulate a daemon restart without touching persisted files. */
export function __resetP2pForceTopicRootsForTest(): void {
  caches.clear();
  fileStamps.clear();
}
