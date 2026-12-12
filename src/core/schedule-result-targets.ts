/** Explicit output destinations, independent of the conversation used to run the task. */
export interface ScheduleResultDelivery {
  users: string[];
  chats: string[];
}

/** Undefined preserves the legacy reply route; null clears an explicit route. */
export function normalizeScheduleResultDelivery(value: unknown): ScheduleResultDelivery | undefined {
  if (value === undefined || value === null) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_schedule_result_delivery');
  const raw = value as Record<string, unknown>;
  if (Object.keys(raw).some(key => key !== 'users' && key !== 'chats')) throw new Error('invalid_schedule_result_delivery');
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
  return { users, chats };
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
  return { users: [...new Set(users as string[])].sort(), chats: route.chats };
}
