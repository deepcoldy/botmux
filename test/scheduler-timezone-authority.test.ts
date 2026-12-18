import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import * as scheduler from '../src/core/scheduler.js';
import { ScheduleAuthorityStore } from '../src/services/schedule-authority-store.js';
import { setScheduleScope } from '../src/services/schedule-store.js';

it('uses realigned cron times in the very tick that notices a timezone change', async () => {
  const app = 'cli_timezone';
  const root = mkdtempSync(join(tmpdir(), 'scheduler-timezone-'));
  const previousDir = config.session.dataDir;
  const previousZone = process.env.BOTMUX_SCHEDULE_TIMEZONE;
  const authority = ScheduleAuthorityStore.open(join(root, 'data'));
  vi.useFakeTimers();
  try {
    config.session.dataDir = join(root, 'data');
    authority.initializeApp(app, []);
    setScheduleScope(app);
    scheduler.setScheduleAuthorityStore(authority);
    scheduler.setOwnerFilter(app, false);
    const fired: string[] = [];
    scheduler.setExecuteCallback(async task => { fired.push(task.id); });

    process.env.BOTMUX_SCHEDULE_TIMEZONE = 'Asia/Shanghai';
    vi.setSystemTime(new Date('2026-07-01T00:59:55Z'));
    const add = (schedule: string) => scheduler.addTask({
      name: 'check', schedule, prompt: 'check', workingDir: root,
      chatId: 'oc_example', larkAppId: app, owner: { kind: 'ownerless' },
    });
    const cron = add('0 9 * * *');
    const fixed = add('2026-07-01T01:00:00Z');
    scheduler.startScheduler();

    // The old cron time becomes due between ticks. A fixed instant still fires.
    process.env.BOTMUX_SCHEDULE_TIMEZONE = 'UTC';
    vi.setSystemTime(new Date('2026-07-01T01:00:05Z'));
    await scheduler.runSchedulerTickNow();
    expect(fired).toEqual([fixed.id]);
    expect(authority.getRecord(app, cron.id)?.task.nextRunAt).toBe('2026-07-01T09:00:00.000Z');

    vi.setSystemTime(new Date('2026-07-01T09:00:00Z'));
    await scheduler.runSchedulerTickNow();
    expect(fired).toEqual([fixed.id, cron.id]);
  } finally {
    scheduler.stopScheduler();
    scheduler.setExecuteCallback(async () => undefined);
    scheduler.setScheduleAuthorityStore(null);
    authority.close();
    config.session.dataDir = previousDir;
    if (previousZone === undefined) delete process.env.BOTMUX_SCHEDULE_TIMEZONE;
    else process.env.BOTMUX_SCHEDULE_TIMEZONE = previousZone;
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  }
});
