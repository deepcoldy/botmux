import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { scheduleListErrorJson, scheduleListJson } from '../src/cli/schedule-list.js';
import type { ScheduledTask } from '../src/types.js';
import { app, describeBatched, setupScheduleCliUpdateTests } from './helpers/schedule-cli-update-fixture.js';

const { withFixture } = setupScheduleCliUpdateTests();

describeBatched('schedule list JSON CLI', 2, test => {
  test.each(['list', 'ls'])('%s emits parseable metadata and preserves the store', command => withFixture(async f => {
    const tasks = f.read();
    Object.assign(tasks[f.task.id], {
      name: 'private-name', prompt: 'private-body', model: 'private-model',
      lastError: 'private-error', lastDeliveryError: 'private-delivery',
      runStats: { dispatched: 4, skipped: 1, failed: 3, missed: 2, consecutiveFailures: 3 },
    });
    writeFileSync(f.path, JSON.stringify(tasks));
    const before = readFileSync(f.path, 'utf8');
    const result = await f.run([command, '--json']);
    expect(result.code, result.output).toBe(0);
    const output = JSON.parse(result.output);
    expect(output).toMatchObject({ schemaVersion: 1, status: 'ok', tasks: [{
      id: f.task.id, larkAppId: f.task.larkAppId, enabled: false, scheduleKind: 'cron', lastStatus: 'ok',
      nextRunAt: f.task.nextRunAt,
      runStats: { dispatched: 4, skipped: 1, failed: 3, missed: 2, consecutiveFailures: 3 },
    }] });
    expect(output.tasks).toHaveLength(1);
    expect(result.output).not.toContain('private-');
    for (const key of ['name', 'prompt', 'model', 'workingDir', 'chatId', 'ownerOpenId', 'lastError']) {
      expect(output.tasks[0]).not.toHaveProperty(key);
    }
    expect(readFileSync(f.path, 'utf8')).toBe(before);
  }));

  test('applies the existing chat filter before JSON serialization', () => withFixture(async f => {
    const tasks = f.read();
    tasks['11223344'] = { ...f.task, id: '11223344', chatId: 'oc_other' };
    writeFileSync(f.path, JSON.stringify(tasks));
    const matched = await f.run(['list', '--json', '--chat-id', 'oc_other']);
    expect(matched.code, matched.output).toBe(0);
    expect(JSON.parse(matched.output).tasks.map((t: { id: string }) => t.id)).toEqual(['11223344']);
    const unmatched = await f.run(['list', '--json', '--chat-id', 'oc_missing']);
    expect(unmatched.code, unmatched.output).toBe(0);
    expect(JSON.parse(unmatched.output).tasks).toEqual([]);
  }));

  test('returns an empty array for an empty store', () => withFixture(async f => {
    writeFileSync(f.path, '{}');
    const result = await f.run(['list', '--json']);
    expect(result.code, result.output).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({ status: 'ok', tasks: [] });
  }));

  test('reports an unreadable store without exposing the parser input', () => withFixture(async f => {
    writeFileSync(f.path, '{private-invalid-json');
    const result = await f.run(['list', '--json']);
    expect(result.code, result.output).toBe(1);
    expect(JSON.parse(result.output)).toEqual({ schemaVersion: 1, status: 'error', error: 'schedule_store_unreadable', code: 'unknown' });
    expect(readFileSync(f.path, 'utf8')).toBe('{private-invalid-json');
  }));

  test('uses the aggregate store id for legacy rows without larkAppId', () => withFixture(async f => {
    delete f.env.BOTMUX_LARK_APP_ID;
    const tasks = f.read();
    delete tasks[f.task.id].larkAppId;
    writeFileSync(f.path, JSON.stringify(tasks));
    writeFileSync(join(f.root, '.botmux', 'bots.json'), JSON.stringify([{ larkAppId: app }]));
    const result = await f.run(['list', '--json']);
    expect(result.code, result.output).toBe(0);
    expect(JSON.parse(result.output).tasks[0]).toMatchObject({ id: f.task.id, larkAppId: app });
  }));

  test('fails JSON aggregate listing closed when another bot store is unreadable', () => withFixture(async f => {
    delete f.env.BOTMUX_LARK_APP_ID;
    writeFileSync(join(f.root, '.botmux', 'bots.json'), JSON.stringify([{ larkAppId: app }, { larkAppId: 'cli_bad' }]));
    mkdirSync(join(f.root, '.botmux', 'bots', 'cli_bad'), { recursive: true });
    writeFileSync(join(f.root, '.botmux', 'bots', 'cli_bad', 'schedules.json'), '{private-invalid-json');
    const result = await f.run(['list', '--json']);
    expect(result.code, result.output).toBe(1);
    expect(JSON.parse(result.output)).toEqual({ schemaVersion: 1, status: 'error', error: 'schedule_store_unreadable', code: 'unknown' });
  }));

  test('fails JSON aggregate listing closed when the bot registry is unreadable', () => withFixture(async f => {
    delete f.env.BOTMUX_LARK_APP_ID;
    writeFileSync(join(f.root, '.botmux', 'bots.json'), '{private-invalid-json');
    const result = await f.run(['list', '--json']);
    expect(result.code, result.output).toBe(1);
    expect(JSON.parse(result.output)).toEqual({ schemaVersion: 1, status: 'error', error: 'schedule_store_unreadable', code: 'unknown' });
  }));

  test.each([
    ['null member', [null]],
    ['missing app id', [{ name: 'cli_b' }]],
    ['empty app id', [{ larkAppId: '' }]],
    ['non-string app id', [{ larkAppId: 42 }]],
  ])('fails closed for an invalid registry member: %s', (_label, invalidEntry) => withFixture(async f => {
    delete f.env.BOTMUX_LARK_APP_ID;
    writeFileSync(join(f.root, '.botmux', 'bots.json'), JSON.stringify([{ larkAppId: app }, invalidEntry]));
    const result = await f.run(['list', '--json']);
    expect(result.code, result.output).toBe(1);
    expect(JSON.parse(result.output)).toEqual({ schemaVersion: 1, status: 'error', error: 'schedule_store_unreadable', code: 'unknown' });
  }));

  test('treats a dangling default bots.json symlink as an unreadable registry', () => withFixture(async f => {
    delete f.env.BOTMUX_LARK_APP_ID;
    symlinkSync(join(f.root, 'missing-bots.json'), join(f.root, '.botmux', 'bots.json'));
    const result = await f.run(['list', '--json']);
    expect(result.code, result.output).toBe(1);
    expect(JSON.parse(result.output)).toEqual({ schemaVersion: 1, status: 'error', error: 'schedule_store_unreadable', code: 'ENOENT' });
  }));

  test('returns an empty aggregate when the default registry is absent', () => withFixture(async f => {
    delete f.env.BOTMUX_LARK_APP_ID;
    const result = await f.run(['list', '--json']);
    expect(result.code, result.output).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({ status: 'ok', tasks: [] });
  }));

  test('honors BOTS_CONFIG for JSON aggregate listing', () => withFixture(async f => {
    delete f.env.BOTMUX_LARK_APP_ID;
    const configPath = join(f.root, 'custom-bots.json');
    writeFileSync(configPath, JSON.stringify([{ larkAppId: app }]));
    f.env.BOTS_CONFIG = configPath;
    const result = await f.run(['list', '--json']);
    expect(result.code, result.output).toBe(0);
    expect(JSON.parse(result.output).tasks.map((task: { id: string }) => task.id)).toEqual([f.task.id]);
  }));

  test('deduplicates repeated bot registry slots before reading stores', () => withFixture(async f => {
    delete f.env.BOTMUX_LARK_APP_ID;
    writeFileSync(join(f.root, '.botmux', 'bots.json'), JSON.stringify([
      { larkAppId: app }, { larkAppId: app, activationPending: true },
    ]));
    const result = await f.run(['list', '--json']);
    expect(result.code, result.output).toBe(0);
    expect(JSON.parse(result.output).tasks).toHaveLength(1);
  }));

  test('fails closed when explicit BOTS_CONFIG is missing', () => withFixture(async f => {
    delete f.env.BOTMUX_LARK_APP_ID;
    f.env.BOTS_CONFIG = join(f.root, 'missing-bots.json');
    const result = await f.run(['list', '--json']);
    expect(result.code, result.output).toBe(1);
    expect(JSON.parse(result.output)).toEqual({ schemaVersion: 1, status: 'error', error: 'schedule_store_unreadable', code: 'ENOENT' });
  }));

  test('keeps the human-readable listing available', () => withFixture(async f => {
    const result = await f.run(['list']);
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain(f.task.id);
    expect(result.output).toContain(f.task.prompt);
  }));

  test('human listing keeps its existing registry failure tolerance', () => withFixture(async f => {
    delete f.env.BOTMUX_LARK_APP_ID;
    writeFileSync(join(f.root, '.botmux', 'bots.json'), '{private-invalid-json');
    const result = await f.run(['list']);
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('暂无定时任务');
  }));
});

describe('schedule metadata projection', () => {
  it('does not copy nested free text or unknown enum values', () => {
    const task = {
      id: 'aabbccdd', enabled: true, parsed: { kind: 'private-kind' },
      createdAt: 'private-date', lastStatus: 'private-status', disabledReason: 'private-reason',
      repeat: { times: null, completed: 2, note: 'private-repeat' },
      runStats: { dispatched: NaN, skipped: -1, failed: 0, missed: 1, consecutiveFailures: 0, note: 'private-stats' },
      untilDone: { status: 'open', attempts: 3, deadline: '2030-01-01T00:00:00Z', doneNote: 'private-note' },
    } as unknown as ScheduledTask;
    const output = scheduleListJson([task], 'Australia/Sydney');
    expect(output.tasks[0]).toMatchObject({ scheduleKind: 'unknown', createdAt: null, lastStatus: null, disabledReason: null,
      repeat: { times: null, completed: 2 }, runStats: { dispatched: null, skipped: null, failed: 0 },
      untilDone: { status: 'open', deadline: '2030-01-01T00:00:00.000Z', attempts: 3 } });
    expect(JSON.stringify(output)).not.toContain('private-');
  });

  it('preserves known transient statuses and resolves the owning store app id', () => {
    const tasks = [
      { id: 'aabbccdd', lastStatus: 'running', _storeAppId: 'cli_store' },
      { id: 'eeff0011' },
    ] as unknown as Parameters<typeof scheduleListJson>[0];
    const output = scheduleListJson(tasks, 'UTC', 'cli_scope');
    expect(output.tasks[0]).toMatchObject({ lastStatus: 'running', larkAppId: 'cli_store' });
    expect(output.tasks[1]).toMatchObject({ lastStatus: null, larkAppId: 'cli_scope' });
  });

  it.each(['EPERM', 'EACCES'])('keeps %s actionable while discarding error text and paths', code => {
    expect(scheduleListErrorJson(Object.assign(new Error('private-error'), { code, path: 'private-path' })))
      .toEqual({ schemaVersion: 1, status: 'error', error: 'schedule_store_unreadable', code });
    expect(scheduleListErrorJson({ code: 'private-code' }).code).toBe('unknown');
  });
});
