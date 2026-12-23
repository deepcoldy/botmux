/**
 * Self bot union_id store: each LOCAL bot's own tenant-stable `union_id`.
 *
 * Why we need it: the platform aggregates a team roster of bot union_ids and
 * pushes it to member deployments (see [[platform-team-store]]), so receivers
 * can trust a teammate bot in ANY chat without /grant. But a bot cannot ask
 * Feishu for its own union_id — /bot/v3/info doesn't return it and the contact
 * API can't resolve bot open_ids. Two event-borne sources exist:
 * - @mention 盖章（主腿）: mentions[] 里每个被 @ 实体都带 union_id，且 @ 驱动
 *   的事件投递不需要额外 scope——bot 在任何群被 @ 一次就学到自己的 union_id。
 * - 自家消息回声（兜底）: bot 发的群消息回推自己 daemon 时 sender.sender_id
 *   带 union_id——但仅限有 receive-all 群消息 scope 的应用，且 bot-only 大厅
 *   实测完全不推事件，回声独木难支。
 *
 * Written from the event dispatcher (once per bot — idempotent), read by the
 * platform tunnel heartbeat (PlatformBotInfo.unionId).
 *
 * Storage: `{dataDir}/bot-union-ids.json` — { [larkAppId]: { unionId, learnedAt } }
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync, type FileLockOptions } from '../utils/file-lock.js';
import { logger } from '../utils/logger.js';

type FileEntry = { unionId: string; learnedAt: number };
type FileShape = Record<string, FileEntry>;

function filePath(dataDir: string): string {
  return join(dataDir, 'bot-union-ids.json');
}

function readFile(dataDir: string): FileShape {
  const fp = filePath(dataDir);
  if (!existsSync(fp)) return {};
  try {
    const parsed = JSON.parse(readFileSync(fp, 'utf-8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as FileShape;
  } catch { /* corrupt — fall through */ }
  return {};
}

/** This bot's own learned union_id, or undefined if not yet echoed. */
export function getBotUnionId(dataDir: string, larkAppId: string): string | undefined {
  const id = (larkAppId ?? '').trim();
  if (!id) return undefined;
  return readFile(dataDir)[id]?.unionId;
}

/**
 * Persist a bot's own union_id learned from its message echo. Returns true iff
 * the store changed (first learn or a corrected value), so callers can log
 * exactly once. No-op on empty ids.
 *
 * The identical-mapping case returns BEFORE taking the cross-process lock:
 * learning runs on the hot message path (every self-@mention / self echo), and
 * an idempotent re-learn must not queue behind another process's lock or turn a
 * lock-timeout into a thrown error. The locked section re-reads and re-checks,
 * so concurrent writers still serialize the read-modify-write.
 *
 * `lockOptions` defaults to the lock's bounded blocking wait (used by deliberate
 * callers/tests). The event-path safe wrapper passes `maxWaitMs: 0` for a
 * non-blocking try-lock: the synchronous lock wait parks the whole daemon event
 * loop via Atomics.wait, so a contended first learn on the hot path must fail
 * fast and let a later event retry instead of freezing every message/timer.
 */
export function recordBotUnionId(
  dataDir: string,
  larkAppId: string,
  unionId: string,
  now: number = Date.now(),
  lockOptions: FileLockOptions = {},
): boolean {
  const app = (larkAppId ?? '').trim();
  const uid = (unionId ?? '').trim();
  if (!app || !uid) return false;
  const fp = filePath(dataDir);
  if (readFile(dataDir)[app]?.unionId === uid) return false;
  return withFileLockSync(fp, () => {
    const data = readFile(dataDir);
    const current = data[app];
    if (current?.unionId === uid || (current && current.learnedAt > now)) return false;
    data[app] = { unionId: uid, learnedAt: now };
    atomicWriteFileSync(fp, JSON.stringify(data, null, 2) + '\n');
    return true;
  }, lockOptions);
}

/**
 * Best-effort variant for the event-ingest path: union-id learning is an
 * identity cache write, never part of message routing. It uses a non-blocking
 * try-lock (`maxWaitMs: 0`): the synchronous lock wait parks the whole daemon
 * event loop, so under contention the call fails fast, logs, and reports "no
 * change"; the next self-@mention / self echo retries the learn. Any disk
 * error is contained the same way instead of propagating into
 * processMessageEvent and aborting that message's routing.
 */
export function recordBotUnionIdSafely(
  dataDir: string,
  larkAppId: string,
  unionId: string,
  now: number = Date.now(),
): boolean {
  try {
    return recordBotUnionId(dataDir, larkAppId, unionId, now, { maxWaitMs: 0 });
  } catch (err) {
    logger.warn(
      `[bot-union-ids] failed to record union_id for app ${(larkAppId ?? '').trim()}: `
      + `${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

/** A mention entry from a Lark message event (shape-tolerant subset). */
type MentionLike = { id?: { open_id?: string; union_id?: string } | string };

/**
 * Learn our OWN union_id from a message's mentions[]: Lark stamps every
 * mentioned entity with its union_id. Matches self strictly by open_id（app_id
 * 形态的 mention 不带 union_id，无从学起，忽略）。Returns true iff the store
 * changed. Idempotent — safe to call on every event.
 */
export function recordBotUnionIdFromMentions(
  dataDir: string,
  larkAppId: string,
  selfOpenId: string | undefined,
  mentions: MentionLike[] | undefined,
  now: number = Date.now(),
): boolean {
  if (!selfOpenId || !mentions?.length) return false;
  for (const m of mentions) {
    const id = m && typeof m.id === 'object' ? m.id : undefined;
    if (id?.open_id === selfOpenId && typeof id.union_id === 'string' && id.union_id.trim()) {
      return recordBotUnionIdSafely(dataDir, larkAppId, id.union_id, now);
    }
  }
  return false;
}
