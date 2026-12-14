import { parseScheduledTurnId } from './scheduled-turn-id.js';
import type { ScheduledTask, ScheduleExecutionPosition } from '../types.js';

/** Explicit output destinations, independent of the conversation used to run the task. */
export interface ScheduleResultDelivery {
  users: string[];
  chats: string[];
  /** Frozen personal placement for this turn; omitted on legacy direct sends. */
  position?: 'top-level' | 'new-topic' | 'task';
  topicTitle?: string;
}

/** Internal execution target, never a Lark chat or a recipient. */
export const SCHEDULE_PRIVATE_CHAT_ID = 'schedule-private';

export type ScheduleResultTarget = { kind: 'user' | 'chat'; id: string };

export function privateScheduleExecutionAnchor(taskId: string, position: ScheduleExecutionPosition, turnId: string): string {
  if (parseScheduledTurnId(turnId) !== taskId || position === 'topic') throw new Error('schedule_private_turn_invalid');
  return position === 'new-topic'
    ? `schedule-private:${taskId}:${turnId.slice(turnId.lastIndexOf(':') + 1)}`
    : `schedule-private:${taskId}`;
}

/** The surrounding authorizer still checks the Bot and current owner/turn. */
export function privateScheduleExecutionMatches(task: Pick<ScheduledTask, 'id' | 'executionPosition' | 'resultDelivery'>,
  chatId: string, turnId: string): boolean {
  if (!isSchedulePrivateDelivery(task.resultDelivery)) return false;
  try { return chatId === privateScheduleExecutionAnchor(task.id,
    task.executionPosition ?? task.resultDelivery?.position ?? 'top-level', turnId); }
  catch { return false; }
}

export function isSchedulePrivateDelivery(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const route = value as Partial<ScheduleResultDelivery>;
  return Array.isArray(route.users) && route.users.length > 0
    && (route.chats === undefined || Array.isArray(route.chats) && route.chats.length === 0);
}

/** Undefined preserves the legacy reply route; null clears an explicit route. */
export function normalizeScheduleResultDelivery(value: unknown, options?: { allowMixed?: boolean }): ScheduleResultDelivery | undefined {
  if (value === undefined || value === null) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_schedule_result_delivery');
  const raw = value as Record<string, unknown>;
  if (Object.keys(raw).some(key => !['users', 'chats', 'position', 'topicTitle'].includes(key))) throw new Error('invalid_schedule_result_delivery');
  const list = (input: unknown, user: boolean): string[] => {
    if (input === undefined) return [];
    if (!Array.isArray(input) || input.length > 20) throw new Error('invalid_schedule_result_delivery');
    const result = input.map(id => {
      if (typeof id !== 'string') throw new Error('invalid_schedule_result_delivery');
      const trimmed = id.trim();
      if (!(user ? /^(?:ou_|on_)[A-Za-z0-9_-]{1,160}$/.test(trimmed)
        || /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(trimmed) && trimmed.length <= 254
        : /^oc_[A-Za-z0-9_-]{1,128}$/.test(trimmed))) throw new Error('invalid_schedule_result_delivery');
      return trimmed;
    });
    return [...new Set(result)].sort();
  };
  const users = list(raw.users, true);
  const chats = list(raw.chats, false);
  if (!users.length && !chats.length || users.length + chats.length > 20) throw new Error('invalid_schedule_result_delivery');
  if (users.length && chats.length && !options?.allowMixed) throw new Error('schedule_result_mixed_unsupported');
  if (raw.position !== undefined && (!users.length || !['top-level', 'new-topic', 'task'].includes(raw.position as string))) {
    throw new Error('invalid_schedule_result_delivery');
  }
  if (raw.topicTitle !== undefined && (!users.length || typeof raw.topicTitle !== 'string'
    || Array.from(raw.topicTitle).length > 200)) throw new Error('invalid_schedule_result_delivery');
  return { users, chats,
    ...(raw.position !== undefined ? { position: raw.position as ScheduleResultDelivery['position'] } : {}),
    ...(raw.topicTitle !== undefined ? { topicTitle: (raw.topicTitle as string).trim() } : {}),
  };
}

export async function resolveScheduleResultDelivery(value: unknown, larkAppId: string,
  resolve: (appId: string, users: string[]) => Promise<{ map: Map<string, string> }>,
): Promise<ScheduleResultDelivery | undefined> {
  const route = normalizeScheduleResultDelivery(value);
  if (!route) return;
  if (!route.users.length) return route;
  const { map } = await resolve(larkAppId, route.users);
  const users = route.users.map(user => map.get(user));
  if (users.some(user => !user || !/^ou_[A-Za-z0-9_-]{1,160}$/.test(user))) {
    throw new Error('schedule_result_user_unresolved');
  }
  return { ...route, users: [...new Set(users as string[])].sort() };
}
