import { existsSync } from 'node:fs';
import { openDatabaseSyncOrThrow } from '../../services/sqlite-compat.js';
import { superAgentDbPath } from './store.js';

export interface FinalOnlyRouterDeliveryGuardInput {
  dataDir: string;
  routerAppId: string;
  turnId?: string;
  targetChatId?: string;
}

/**
 * finalOnly 来源会话的最终发送前校验：按 Router 注入的内部完成事件 turnId
 * 回查工单当前回合/关闭状态。返回抑制原因时不得向来源会话发送；undefined 放行。
 * 只拦截内部完成事件派生出的 Router 回合，普通 Owner 对话/其它会话不受影响。
 */
export function checkFinalOnlyRouterDelivery(input: FinalOnlyRouterDeliveryGuardInput): string | undefined {
  const turnId = input.turnId;
  if (!turnId || (!turnId.startsWith('sa-relay:') && !turnId.startsWith('sa-relay-stale:'))) return undefined;
  const baseTurnId = turnId.startsWith('sa-relay-stale:')
    ? turnId.slice('sa-relay-stale:'.length)
    : turnId;
  const dbPath = superAgentDbPath(input.dataDir);
  if (!existsSync(dbPath)) return undefined;
  let db: ReturnType<typeof openDatabaseSyncOrThrow> | undefined;
  try {
    db = openDatabaseSyncOrThrow(dbPath, { readOnly: true });
    const row = db.prepare(`
      SELECT ticket_id, origin_chat_id, target_chat_id, stale, worker_turn_id
      FROM sa_internal_completions
      WHERE router_app_id = ? AND turn_id = ?
    `).get(input.routerAppId, baseTurnId) as {
      ticket_id?: string; origin_chat_id?: string; target_chat_id?: string; stale?: number; worker_turn_id?: string | null;
    } | undefined;
    if (!row?.ticket_id || !row.origin_chat_id) return undefined;
    // 只拦截这条完成事件涉及的两个落点：来源会话（cmdSend --chat-id origin）与
    // 注入该回合的 Router 会话（unified 下是 home，worker-pool 自动 final 落这里）。
    // 发往第三个会话不属本策略范围，保持放行以免误伤其它投递。
    if (input.targetChatId
      && input.targetChatId !== row.origin_chat_id
      && input.targetChatId !== (row.target_chat_id ?? '')) return undefined;
    if (Number(row.stale) === 1 || turnId.startsWith('sa-relay-stale:')) return 'stale_turn';
    const ticket = db.prepare(`
      SELECT status, active_worker_turn_id
      FROM sa_tickets
      WHERE router_app_id = ? AND ticket_id = ?
    `).get(input.routerAppId, row.ticket_id) as {
      status?: string; active_worker_turn_id?: string | null;
    } | undefined;
    if (!ticket) return 'ticket_missing';
    if (ticket.status === 'closed') return 'ticket_closed';
    if (ticket.active_worker_turn_id && ticket.active_worker_turn_id !== (row.worker_turn_id ?? '')) {
      return 'superseded_turn';
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}
