import { describe, expect, it } from 'vitest';
import { normalizeScheduleResultDelivery, resolveScheduleResultDelivery } from '../src/core/schedule-result-targets.js';
import { freezeDeferredContext } from '../src/core/scheduler.js';
import type { ScheduledTask } from '../src/types.js';

describe('schedule result destinations', () => {
  it('resolves users with the task bot and deduplicates two identifiers for one person', async () => {
    const seen: unknown[] = [];
    const route = await resolveScheduleResultDelivery({ users: ['alice@example.com', 'on_alice'], chats: ['oc_reports'] },
      'cli_target', async (app, users) => {
        seen.push([app, users]);
        return { map: new Map([['alice@example.com', 'ou_alice_target'], ['on_alice', 'ou_alice_target']]) };
      });
    expect(seen).toEqual([['cli_target', ['alice@example.com', 'on_alice']]]);
    expect(route).toEqual({ users: ['ou_alice_target'], chats: ['oc_reports'] });
  });

  it('fails the whole run rather than losing a private destination when identity resolution is incomplete', async () => {
    await expect(resolveScheduleResultDelivery({ users: ['ou_wrong_app'], chats: [] }, 'cli_target',
      async () => ({ map: new Map() }))).rejects.toThrow('schedule_result_user_unresolved');
  });

  it.each([{}, { users: [], chats: [] }, { users: ['somebody'], chats: [] }, { users: [''], chats: [] },
    { users: 'ou_alice' }, { users: ['ou_alice'], chats: ['ou_group'] }, { users: ['ou_alice'], unexpected: true }])
  ('rejects invalid or empty output selections: %j', value => {
    expect(() => normalizeScheduleResultDelivery(value)).toThrow('invalid_schedule_result_delivery');
  });

  it('keeps legacy routing absent and canonicalizes selection order', () => {
    expect(normalizeScheduleResultDelivery(undefined)).toBeUndefined();
    expect(normalizeScheduleResultDelivery(null)).toBeUndefined();
    expect(normalizeScheduleResultDelivery({ users: [' ou_b ', 'ou_a', 'ou_b'], chats: ['oc_second', 'oc_first'] }))
      .toEqual({ users: ['ou_a', 'ou_b'], chats: ['oc_first', 'oc_second'] });
  });

  it('does not let a later edit mutate a parked run destination snapshot', () => {
    const task = { prompt: 'report', workingDir: '/tmp', chatId: 'oc_execution',
      resultDelivery: { users: ['ou_original'], chats: [] } } as ScheduledTask;
    const frozen = freezeDeferredContext(task);
    task.resultDelivery!.users.push('ou_new');
    expect(frozen.resultDelivery).toEqual({ users: ['ou_original'], chats: [] });
  });
});
