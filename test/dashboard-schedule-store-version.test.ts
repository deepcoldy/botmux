import { describe, expect, it } from 'vitest';
import { Store } from '../src/dashboard/web/store.js';

const row = (id: string, prompt: string, taskKey = 'sha256:' + 'a'.repeat(64)) => ({
  id, prompt, personalRunAuthorizationTaskKey: taskKey,
});

describe('schedule mutation response observation arbitration', () => {
  it('accepts a composed response while the task has not advanced', () => {
    const store = new Store();
    store.replaceSchedulesSnapshot([row('task', 'old')]);
    const generation = store.scheduleVersion('task');
    expect(store.upsertSchedule(row('task', 'new', 'sha256:' + 'b'.repeat(64)), generation)).toBe(true);
    expect(store.schedules.get('task')?.prompt).toBe('new');
  });

  it('does not overwrite a newer SSE observation or another response', () => {
    const store = new Store();
    store.replaceSchedulesSnapshot([row('task', 'old')]);
    const generation = store.scheduleVersion('task');
    store.applySse('schedule.updated', { id: 'task', patch: { prompt: 'newer SSE' } });
    expect(store.upsertSchedule(row('task', 'older response'), generation)).toBe(false);
    expect(store.schedules.get('task')?.prompt).toBe('newer SSE');

    const secondResponseGeneration = store.scheduleVersion('task');
    expect(store.upsertSchedule(row('task', 'second response'), secondResponseGeneration)).toBe(true);
    expect(store.upsertSchedule(row('task', 'first delayed response'), generation)).toBe(false);
    expect(store.schedules.get('task')?.prompt).toBe('second response');
  });

  it('does not overwrite a snapshot tombstone', () => {
    const store = new Store();
    store.replaceSchedulesSnapshot([row('task', 'old')]);
    const generation = store.scheduleVersion('task');
    store.replaceSchedulesSnapshot([]);
    expect(store.upsertSchedule(row('task', 'delayed response'), generation)).toBe(false);
    expect(store.schedules.has('task')).toBe(false);
  });

  it('does not resurrect a task whose delete event preceded the create response', () => {
    const store = new Store();
    expect(store.scheduleVersion('created')).toBe(0);
    store.applySse('schedule.deleted', { id: 'created' });
    expect(store.upsertSchedule(row('created', 'delayed create response'), 0)).toBe(false);
    expect(store.schedules.has('created')).toBe(false);
  });
});
