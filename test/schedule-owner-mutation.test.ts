import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { mutateOwnedSchedule } from '../src/dashboard/schedule-owner-mutation.js';

function makeTask(enabled = true) {
  return {
    id: 'sch_owner_mutation',
    name: 'owner mutation',
    prompt: 'check',
    parsed: { kind: 'cron', display: '0 9 * * *', expr: '0 9 * * *' },
    enabled,
    deliver: 'origin',
    scope: 'chat',
    executionPosition: 'top-level',
    chatId: 'oc_owner',
    larkAppId: 'cli_owner',
  };
}

describe('owner schedule mutation coordinator', () => {
  it('serializes real scheduler writes, rejects stale replay, and does not mutate twice', async () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'schedule-owner-mutation-'));
    const previousDataDir = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = join(sandbox, 'data');
    const scheduler = await import('../src/core/scheduler.js');
    const scheduleStore = await import('../src/services/schedule-store.js');
    const appId = 'cli_owner_race';
    let releaseMutation!: () => void;
    let markMutationStarted!: () => void;
    const mutationGate = new Promise<void>(resolve => { releaseMutation = resolve; });
    const mutationStarted = new Promise<void>(resolve => { markMutationStarted = resolve; });
    let mutations = 0;

    try {
      scheduleStore.__resetScheduleStoreForTest();
      scheduleStore.setScheduleScope(appId);
      scheduler.setScheduleAuthorityStore(null);
      scheduler.setOwnerFilter(appId, true);
      const task = scheduler.addTask({
        id: 'aa663355',
        name: 'owner race',
        schedule: 'every 30m',
        prompt: 'check',
        workingDir: sandbox,
        chatId: 'oc_race',
        executionPosition: 'top-level',
        larkAppId: appId,
        owner: { kind: 'human', openId: 'ou_owner' },
      });
      const deps = {
        getTask: (id: string) => scheduler.getRuntimeTask(id, appId),
        effectiveAppId: () => appId,
        setEnabled: async (id: string, enabled: boolean) => {
          mutations += 1;
          markMutationStarted();
          await mutationGate;
          return scheduler.setEnabled(id, enabled);
        },
        updateDelivery: () => { throw new Error('unexpected delivery update'); },
        toggleDelivery: () => { throw new Error('unexpected delivery toggle'); },
      };

      const first = mutateOwnedSchedule(task.id, 'pause', undefined, deps);
      await mutationStarted;
      const concurrent = await mutateOwnedSchedule(task.id, 'pause', undefined, deps);
      expect(concurrent.body).toEqual({ ok: false, error: 'schedule_write_busy' });
      expect(mutations).toBe(1);
      expect(scheduler.getRuntimeTask(task.id, appId)?.enabled).toBe(true);

      releaseMutation();
      expect((await first).body).toMatchObject({ ok: true });
      expect(scheduler.getRuntimeTask(task.id, appId)?.enabled).toBe(false);

      const staleReplay = await mutateOwnedSchedule(task.id, 'pause', undefined, deps);
      expect(staleReplay.body).toEqual({ ok: false, error: 'schedule_pause_unavailable' });
      expect(mutations).toBe(1);
    } finally {
      releaseMutation();
      scheduler.stopScheduler();
      scheduler.setScheduleAuthorityStore(null);
      scheduleStore.__resetScheduleStoreForTest();
      if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = previousDataDir;
      rmSync(sandbox, { recursive: true, force: true });
    }
  }, 30_000);

  it('releases the owner lock after a mutation failure so a later write can succeed', async () => {
    const task = makeTask();
    let fail = true;
    let mutations = 0;
    const result = await (async () => {
      const deps = {
        getTask: () => task,
        effectiveAppId: () => 'cli_owner',
        setEnabled: () => {
          mutations += 1;
          if (fail) throw new Error('owner write failed');
          return { ok: true };
        },
        updateDelivery: () => { throw new Error('unexpected delivery update'); },
        toggleDelivery: () => { throw new Error('unexpected delivery toggle'); },
      };
      await expect(mutateOwnedSchedule(task.id, 'pause', undefined, deps)).rejects.toThrow('owner write failed');
      fail = false;
      return mutateOwnedSchedule(task.id, 'pause', undefined, deps);
    })();

    expect(result.body).toEqual({ ok: true });
    expect(mutations).toBe(2);
  });
});
