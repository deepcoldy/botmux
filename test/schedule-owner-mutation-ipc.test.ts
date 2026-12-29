import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

// Keep the large IPC module graph outside the per-test timeout. Dynamic import
// inside the test made cold Vitest transforms consume the entire 30s budget.
import { config } from '../src/config.js';
import * as scheduler from '../src/core/scheduler.js';
import * as scheduleStore from '../src/services/schedule-store.js';
import { ScheduleAuthorityStore } from '../src/services/schedule-authority-store.js';
import {
  setLarkAppId,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';

describe('owner schedule mutation IPC with authoritative state', () => {
  it('uses runtime authority instead of a diverged agent-writable projection', async () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'schedule-owner-mutation-ipc-'));
    const previousDataDir = config.session.dataDir;
    config.session.dataDir = join(sandbox, 'data');
    const appId = 'cli_authority_ipc';
    let handle: IpcServerHandle | undefined;
    let authority: ScheduleAuthorityStore | undefined;

    try {
      scheduleStore.__resetScheduleStoreForTest();
      scheduleStore.setScheduleScope(appId);
      authority = ScheduleAuthorityStore.open(config.session.dataDir);
      authority.initializeApp(appId, []);
      scheduler.setScheduleAuthorityStore(authority);
      scheduler.setOwnerFilter(appId, true);
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const enabledTask = scheduler.addTask({
        id: 'aa663355',
        name: 'authority enabled',
        schedule: 'every 30m',
        prompt: 'check',
        workingDir: sandbox,
        chatId: 'oc_authority',
        executionPosition: 'top-level',
        larkAppId: appId,
        owner: { kind: 'human', openId: 'ou_owner' },
      });
      const deliveryTask = scheduler.addTask({
        id: 'bb663355',
        name: 'authority delivery',
        schedule: 'every 30m',
        prompt: 'check',
        workingDir: sandbox,
        chatId: 'oc_authority',
        executionPosition: 'top-level',
        larkAppId: appId,
        owner: { kind: 'human', openId: 'ou_owner' },
      });
      const post = async (path: string, body?: unknown) => {
        const response = await fetch(`http://127.0.0.1:${handle!.port}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: response.status, body: await response.json() };
      };

      // Authority is paused while the JSON projection falsely says enabled.
      scheduler.setEnabled(enabledTask.id, false);
      scheduleStore.updateTask(enabledTask.id, { enabled: true }, appId);
      expect(scheduler.getRuntimeTask(enabledTask.id, appId)?.enabled).toBe(false);
      expect(scheduleStore.getTask(enabledTask.id, appId)?.enabled).toBe(true);
      const paused = await post(`/api/schedules/${enabledTask.id}/pause`);
      expect(paused.body).toEqual({ ok: false, error: 'schedule_pause_unavailable' });

      // The same authoritative state is a legal resume and must not be hidden
      // by the diverged projection.
      const resumed = await post(`/api/schedules/${enabledTask.id}/resume`);
      expect(resumed.body).toMatchObject({ ok: true });
      expect(scheduler.getRuntimeTask(enabledTask.id, appId)?.enabled).toBe(true);

      // Reverse the divergence: authority is enabled, projection is paused.
      scheduleStore.updateTask(enabledTask.id, { enabled: false }, appId);
      expect(scheduler.getRuntimeTask(enabledTask.id, appId)?.enabled).toBe(true);
      expect(scheduleStore.getTask(enabledTask.id, appId)?.enabled).toBe(false);
      const validPause = await post(`/api/schedules/${enabledTask.id}/pause`);
      expect(validPause.body).toMatchObject({ ok: true });
      expect(scheduler.getRuntimeTask(enabledTask.id, appId)?.enabled).toBe(false);

      // Authority says top-level, so new-topic is legal even though the JSON
      // projection already claims new-topic and would disable the transition.
      scheduleStore.updateTask(deliveryTask.id, { executionPosition: 'new-topic', scope: 'chat' }, appId);
      expect(scheduler.getRuntimeTask(deliveryTask.id, appId)?.executionPosition).toBe('top-level');
      expect(scheduleStore.getTask(deliveryTask.id, appId)?.executionPosition).toBe('new-topic');
      const delivered = await post(`/api/schedules/${deliveryTask.id}/delivery`, { executionPosition: 'new-topic' });
      expect(delivered.body).toMatchObject({ ok: true, executionPosition: 'new-topic' });
      expect(scheduler.getRuntimeTask(deliveryTask.id, appId)?.executionPosition).toBe('new-topic');
    } finally {
      if (handle) await handle.close();
      setLarkAppId('');
      scheduler.stopScheduler();
      scheduler.setScheduleAuthorityStore(null);
      authority?.close();
      scheduleStore.__resetScheduleStoreForTest();
      config.session.dataDir = previousDataDir;
      rmSync(sandbox, { recursive: true, force: true });
    }
  }, 30_000);
});
