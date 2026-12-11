// Shape parsing only; scheduled-turn authorization remains in the existing host path.
/** Scheduled turn ids: `schedule:<taskId>:<uuid>`. Task ids come from two
 *  producers (see schedule-store.createTask): legacy `randomUUID().substring(0,
 *  8)` hex ids and workflow idempotency keys `wf_<47hex>` / `wf3_<46hex>`
 *  (total width 50). The strict [0-9a-z_]{1,50} shape keeps a crafted marker
 *  turnId from smuggling through the exemption; parsing alone never authorizes
 *  — the task is still looked up by id in the presenting bot's own
 *  schedules.json, so a forged id simply misses. */
const SCHEDULED_TURN_RE = /^schedule:([0-9a-z_]{1,50}):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Returns the task id embedded in a scheduled turn id, or null for any other
 *  turn id shape. */
export function parseScheduledTurnId(turnId: string): string | null {
  const match = SCHEDULED_TURN_RE.exec(turnId);
  return match ? match[1]! : null;
}
