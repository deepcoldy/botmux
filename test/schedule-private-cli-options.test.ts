import { describe, expect, it } from 'vitest';
import { readScheduleUpdate } from '../src/cli/schedule-update.js';

describe('personal schedule CLI placement', () => {
  it.each([['direct', 'top-level'], ['new-topic', 'new-topic'], ['task', 'task']])(
    'accepts %s placement for multiple personal recipients', (flag, position) => {
      expect(readScheduleUpdate(['abcdef12', '--result-users', 'ou_a,ou_b', '--result-position', flag]))
        .toEqual({ resultDelivery: { users: ['ou_a', 'ou_b'], chats: [], position } });
    },
  );
  it('updates the private topic title with its placement', () => {
    expect(readScheduleUpdate(['abcdef12', '--result-users', 'ou_a', '--result-position', 'task',
      '--result-topic-title', 'Daily report']))
      .toEqual({ resultDelivery: { users: ['ou_a'], chats: [], position: 'task', topicTitle: 'Daily report' } });
  });
  it.each([
    ['--result-users', 'ou_a', '--result-position', 'topic'],
    ['--result-chats', 'oc_group', '--result-position', 'new-topic'],
    ['--result-position', 'task'],
    ['--result-users', 'ou_a', '--result-chats', 'oc_group'],
  ])('rejects incompatible personal placement options %j', (...args) => {
    expect(() => readScheduleUpdate(['abcdef12', ...args])).toThrow();
  });
});
