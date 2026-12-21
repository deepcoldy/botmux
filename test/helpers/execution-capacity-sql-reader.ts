import type { DatabaseSyncLike } from '../../src/services/sqlite-compat.js';

/** Independent raw-SQL reader for test observers (bypasses session-store caches).
 * Reads the normalized v2 capacity tables when present and falls back to the
 * legacy single-row `executing_session_capacity` table when unmigrated. */
export function readIndependentCapacityLedger(
  db: DatabaseSyncLike,
  parse: (text: string) => any = JSON.parse,
): any {
  if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='execution_capacity_meta'").get()) {
    const meta = db.prepare(
      'SELECT version, bot_id, next_order, last_cold_start_at, cursor, initiators FROM execution_capacity_meta WHERE id = 1',
    ).get() as { version: number; bot_id: string; next_order: number; last_cold_start_at: number | null; cursor: string | null; initiators: string | null } | undefined;
    if (meta) {
      const recordRows = db.prepare(
        'SELECT session_id, revision, row FROM execution_capacity_records',
      ).all() as Array<{ session_id: string; revision: number; row: string }>;
      const historyRows = db.prepare(
        'SELECT session_id, row FROM execution_capacity_history ORDER BY session_id ASC, seq ASC',
      ).all() as Array<{ session_id: string; row: string }>;
      const historyBySession = new Map<string, any[]>();
      for (const h of historyRows) {
        let list = historyBySession.get(h.session_id);
        if (!list) historyBySession.set(h.session_id, list = []);
        list.push(parse(h.row));
      }
      const records: Record<string, any> = Object.create(null);
      for (const r of recordRows) {
        const parsed = parse(r.row);
        parsed.revision = r.revision;
        parsed.history = historyBySession.get(r.session_id) ?? [];
        records[r.session_id] = parsed;
      }
      return {
        version: 1,
        botId: meta.bot_id,
        nextOrder: meta.next_order,
        ...(meta.last_cold_start_at !== null ? { lastColdStartAt: meta.last_cold_start_at } : {}),
        ...(meta.cursor !== null ? { cursor: meta.cursor } : {}),
        ...(meta.initiators !== null ? { initiators: parse(meta.initiators) } : {}),
        records,
      };
    }
  }
  if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='executing_session_capacity'").get()) {
    const hit = db.prepare('SELECT value FROM executing_session_capacity WHERE id = 1').get() as { value: string } | undefined;
    return hit ? parse(hit.value) : undefined;
  }
  return undefined;
}
