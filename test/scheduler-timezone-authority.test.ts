import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import * as scheduler from '../src/core/scheduler.js';
import { ScheduleAuthorityStore } from '../src/services/schedule-authority-store.js';
import { setScheduleScope } from '../src/services/schedule-store.js';

const previousDir = config.session.dataDir;
let root: string;
let authority: ScheduleAuthorityStore;

beforeEach(() => {
  vi.useFakeTimers();
  root = mkdtempSync(join(tmpdir(), 'scheduler-timezone-'));
  config.session.dataDir = join(root, 'data');
  authority = ScheduleAuthorityStore.open(config.session.dataDir);
});

afterEach(() => {
  scheduler.stopScheduler();
  scheduler.setExecuteCallback(async () => undefined);
  scheduler.setScheduleAuthorityStore(null);
  authority.close();
  config.session.dataDir = previousDir;
  vi.unstubAllEnvs();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

function fixture(provider: 'lark' | 'wecom', zone: string, start: string) {
  vi.stubEnv('BOTMUX_SCHEDULE_TIMEZONE', zone);
  vi.setSystemTime(new Date(start));
  const app = provider === 'wecom' ? 'wecom_timezone' : 'cli_timezone';
  authority.initializeApp(app, []);
  setScheduleScope(app);
  scheduler.setScheduleAuthorityStore(authority);
  scheduler.setOwnerFilter(app, false);
  const fired: string[] = [];
  scheduler.setExecuteCallback(async task => { fired.push(task.id); });
  scheduler.startScheduler();

  const add = (schedule: string) => scheduler.addTask({
    name: 'check', schedule, prompt: 'check', workingDir: root,
    chatId: 'room', chatType: 'group', larkAppId: app, owner: { kind: 'ownerless' },
  }, provider === 'wecom' ? { nativeGroupRevision: 'fixture' } : undefined);
  const next = (id: string) => authority.getRecord(app, id)?.task.nextRunAt;
  function restart(at: string) {
    scheduler.stopScheduler();
    authority.close();
    vi.setSystemTime(new Date(at));
    authority = ScheduleAuthorityStore.open(config.session.dataDir);
    scheduler.setScheduleAuthorityStore(authority);
    scheduler.startScheduler();
  }
  async function tick(at: string) {
    vi.setSystemTime(new Date(at));
    await scheduler.runSchedulerTickNow();
  }
  async function switchZone(zone: string, at: string, mode: 'live' | 'startup') {
    vi.stubEnv('BOTMUX_SCHEDULE_TIMEZONE', zone);
    if (mode === 'startup') restart(at);
    await tick(at);
  }
  return { add, next, fired, restart, tick, switchZone };
}

it('uses realigned cron times in the very tick that notices a timezone change', async () => {
  const { add, next, fired } = fixture('lark', 'Asia/Shanghai', '2026-07-01T00:59:55Z');
  const cron = add('0 9 * * *');
  const hourly = add('0 * * * *');
  const fixed = add('2026-07-01T01:00:00Z');

  // 01:00 UTC is on the hour in both zones, but only 09:00 in Shanghai.
  vi.stubEnv('BOTMUX_SCHEDULE_TIMEZONE', 'UTC');
  vi.setSystemTime(new Date('2026-07-01T01:00:05Z'));
  await scheduler.runSchedulerTickNow();
  expect([...fired].sort()).toEqual([fixed.id, hourly.id].sort());
  expect(next(hourly.id)).toBe('2026-07-01T02:00:00.000Z');
  expect(next(cron.id)).toBe('2026-07-01T09:00:00.000Z');

  vi.setSystemTime(new Date('2026-07-01T09:00:00Z'));
  await scheduler.runSchedulerTickNow();
  expect(fired.slice(2)).toEqual([cron.id]);
});

it.each(['lark', 'wecom'] as const)('keeps the spring-forward occurrence across a restart before it fires (%s)', async provider => {
  const { add, next, fired, restart } = fixture(provider, 'America/New_York', '2027-03-14T06:55:00Z');
  const task = add('30 2 * * *');
  expect(task.nextRunAt).toBe('2027-03-14T07:30:00.000Z');
  // The clock skipped 02:30. Croner planned 03:30, still in the future at 03:10.
  restart('2027-03-14T07:10:00Z');
  expect(next(task.id)).toBe(task.nextRunAt);
  await scheduler.runSchedulerTickNow();
  expect(fired).toEqual([]);
  vi.setSystemTime(new Date(task.nextRunAt!));
  await scheduler.runSchedulerTickNow();
  expect(fired).toEqual([task.id]);
});

it.each([
  ['America/New_York', '2027-03-14T06:55:00Z', '30 2 * * *', '2027-03-14T07:30:05Z'],
  ['America/New_York', '2027-03-14T06:55:00Z', '5,10,35 1,2 * * *', '2027-03-14T07:05:05Z'],
  ['Australia/Lord_Howe', '2027-10-02T15:25:00Z', '15 2 * * *', '2027-10-02T15:45:05Z'],
])('catches up exactly once after a spring-forward gap in %s from %s for %s', async (zone, start, schedule, late) => {
  const { add, next, fired, restart } = fixture('wecom', zone, start);
  const task = add(schedule);
  restart(late);
  await scheduler.runSchedulerTickNow();
  restart(late);
  await scheduler.runSchedulerTickNow();
  expect(fired).toEqual([task.id]);
  expect(Date.parse(next(task.id)!)).toBeGreaterThan(Date.parse(late));
});

it('still moves to an earlier occurrence when the new zone has a spring gap later that day', async () => {
  const { add, next, restart } = fixture('wecom', 'UTC', '2027-03-14T04:00:00Z');
  const task = add('30 1,2,7 * * *');
  expect(task.nextRunAt).toBe('2027-03-14T07:30:00.000Z');
  vi.stubEnv('BOTMUX_SCHEDULE_TIMEZONE', 'America/New_York');
  restart('2027-03-14T04:05:00Z');
  // 07:30 would be a valid shifted 02:30, but 01:30 comes first.
  expect(next(task.id)).toBe('2027-03-14T06:30:00.000Z');
});

it.each(['live', 'startup'] as const)('adopts an earlier occurrence even if both zones match the future one (%s)', async mode => {
  const { add, next, fired, tick, switchZone } = fixture('wecom', 'UTC', '2027-01-01T00:30:00Z');
  const task = add('0 2,9,10 * * *');
  expect(task.nextRunAt).toBe('2027-01-01T02:00:00.000Z');
  await switchZone('Asia/Shanghai', '2027-01-01T00:35:00Z', mode);
  expect(next(task.id)).toBe('2027-01-01T01:00:00.000Z');
  await tick('2027-01-01T01:00:05Z');
  expect(fired).toEqual([task.id]);
  expect(next(task.id)).toBe(task.nextRunAt);
});

it.each([
  ['live', 'created'], ['startup', 'created'], ['live', 'run'], ['startup', 'run'],
] as const)('rejects a shifted spring occurrence when switching zones (%s, %s after the jump)', async (mode, action) => {
  const start = action === 'created' ? '2027-03-14T07:05:00Z' : '2027-03-14T06:55:00Z';
  const { add, next, fired, tick, switchZone } = fixture('wecom', 'UTC', start);
  const task = add('30 2,7 * * *');
  if (action === 'run') {
    vi.setSystemTime(new Date('2027-03-14T07:05:00Z'));
    expect(scheduler.runNow(task.id).ok).toBe(true);
    await scheduler.runSchedulerTickNow();
  }
  expect(next(task.id)).toBe('2027-03-14T07:30:00.000Z');
  await switchZone('America/New_York', '2027-03-14T07:06:00Z', mode);
  await tick('2027-03-14T07:30:05Z');
  expect(fired).toEqual(action === 'run' ? [task.id] : []);
  expect(next(task.id)).toBe('2027-03-14T11:30:00.000Z');
});

it('never catches up a different old-zone occurrence near a spring gap', async () => {
  const { add, next, fired, restart } = fixture('wecom', 'Asia/Kolkata', '2027-03-14T06:55:00Z');
  const task = add('0 2,13 * * *');
  expect(task.nextRunAt).toBe('2027-03-14T07:30:00.000Z');
  vi.stubEnv('BOTMUX_SCHEDULE_TIMEZONE', 'America/New_York');
  restart('2027-03-14T07:30:05Z');
  await scheduler.runSchedulerTickNow();
  expect(fired).toEqual([]);
  expect(next(task.id)).toBe('2027-03-14T17:00:00.000Z');
});

it('retains the shifted occurrence when the previous WeCom dispatch settles across the spring jump', async () => {
  const { add, next, fired, restart, tick } = fixture('wecom', 'America/New_York', '2027-03-14T06:55:00Z');
  const task = add('59 1,2 * * *');
  let acknowledge!: () => void;
  const receipt = new Promise<void>(resolve => { acknowledge = resolve; });
  scheduler.setExecuteCallback(async task => {
    fired.push(task.id);
    await receipt;
  });
  await tick('2027-03-14T06:59:01Z');
  expect(next(task.id)).toBe('2027-03-14T07:59:00.000Z');
  vi.setSystemTime(new Date('2027-03-14T07:00:01Z'));
  acknowledge();
  await scheduler.flushDurableScheduleSettlements({ awaitAdmissions: true });
  restart('2027-03-14T07:10:05Z');
  await tick('2027-03-14T07:59:05Z');
  expect(fired).toEqual([task.id, task.id]);
  expect(next(task.id)).toBe('2027-03-15T05:59:00.000Z');
});

it.each([
  ['wecom', 'live'], ['wecom', 'startup'], ['lark', 'live'], ['lark', 'startup'],
] as const)('does not replay the first 01:30 when switching back during the second 01:30 (%s, %s)', async (provider, mode) => {
  const { add, next, fired, tick, switchZone } = fixture(provider, 'America/New_York', '2027-11-07T05:29:00Z');
  const task = add('30 1 * * *');
  await tick('2027-11-07T05:30:01Z');
  expect(fired).toEqual([task.id]);
  await switchZone('America/Panama', '2027-11-07T05:35:00Z', 'live');
  expect(next(task.id)).toBe('2027-11-07T06:30:00.000Z');
  await switchZone('America/New_York', '2027-11-07T06:30:01Z', mode);
  expect(fired).toEqual([task.id]);
  expect(next(task.id)).toBe('2027-11-08T06:30:00.000Z');
});

it('catches up the canonical second 01:30 at the exact half-hour rollback boundary', async () => {
  const { add, next, fired, restart } = fixture('wecom', 'Australia/Lord_Howe', '2027-04-03T14:20:00Z');
  const task = add('30 1 * * *');
  expect(task.nextRunAt).toBe('2027-04-03T15:00:00.000Z');
  restart('2027-04-03T15:00:05Z');
  await scheduler.runSchedulerTickNow();
  expect(fired).toEqual([task.id]);
  expect(next(task.id)).toBe('2027-04-04T15:00:00.000Z');
});

it('keeps Lark startup catch-up when the old zone occurrence is no longer on the new cron grid', async () => {
  const { add, next, fired, switchZone } = fixture('lark', 'UTC', '2027-01-01T00:55:00Z');
  const task = add('0 1 * * *');
  await switchZone('Asia/Shanghai', '2027-01-01T01:00:05Z', 'startup');
  expect(fired).toEqual([task.id]);
  expect(next(task.id)).toBe('2027-01-01T17:00:00.000Z');
});

it.each(['lark', 'wecom'] as const)('never replays an acknowledged occurrence after a restart in the repeated hour (%s)', async provider => {
  const { add, next, fired, restart } = fixture(provider, 'America/New_York', '2027-11-07T05:29:00Z');
  const task = add('30 1 * * *');
  vi.setSystemTime(new Date('2027-11-07T05:30:01Z'));
  await scheduler.runSchedulerTickNow();
  expect(fired).toEqual([task.id]);
  // 01:00 EST follows 01:59 EDT. The first 01:30 was already dispatched.
  restart('2027-11-07T06:00:01Z');
  for (const at of ['06:00:31', '06:01:01', '06:30:01']) {
    vi.setSystemTime(new Date(`2027-11-07T${at}Z`));
    await scheduler.runSchedulerTickNow();
  }
  expect(fired).toEqual([task.id]);
  expect(next(task.id)).toBe('2027-11-08T06:30:00.000Z');
});

it('advances past every elapsed minute when resuming a frequent cron during the repeated hour', () => {
  const { add, next } = fixture('lark', 'America/New_York', '2027-11-07T05:29:00Z');
  const task = add('* * * * *');
  scheduler.setEnabled(task.id, false);
  vi.setSystemTime(new Date('2027-11-07T06:00:01Z'));
  scheduler.setEnabled(task.id, true);
  expect(next(task.id)).toBe('2027-11-07T07:00:00.000Z');
});

it('finds the next future second for a stored six-field cron during the repeated hour', () => {
  vi.stubEnv('BOTMUX_SCHEDULE_TIMEZONE', 'America/New_York');
  vi.setSystemTime(new Date('2027-11-07T06:00:00.500Z'));
  const parsed = { kind: 'cron' as const, expr: '* * * * * *', display: 'every second' };
  expect(scheduler.computeNextRun(parsed)).toBe('2027-11-07T07:00:00.000Z');
  vi.setSystemTime(new Date('2027-11-07T07:00:00.500Z'));
  expect(scheduler.computeNextRun(parsed)).toBe('2027-11-07T07:00:01.000Z');
});
