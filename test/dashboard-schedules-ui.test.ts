import { describe, expect, it } from 'vitest';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import { store } from '../src/dashboard/web/store.js';
import {
  buildSchedulePreconditionFormFields,
  canSubmitSchedule,
  checkSchedule,
  countScheduleRunHistory,
  describeScheduleRule,
  filterBatchRunnableSchedules,
  filterSchedules,
  formatScheduleRepeat,
  formatScheduleRunDuration,
  fmtScheduleDate,
  isSchedulePreconditionAbsolutePath,
  isSchedulePreconditionPathWithinTrustedRoot,
  partitionSelectedSchedules,
  runWithConcurrency,
  schedulePreconditionFileExamplePath,
  scheduleInputHasInstant,
  scheduleRunTargetResults,
  scheduleRunHistoryForBackdrop,
  schedulePreconditionEditorInitialState,
  scheduleExecutionPlacement,
  initialScheduleEditPosition,
  scheduleTargetChatIds,
  scheduleCalendarLabel,
} from '../src/dashboard/web/schedules-page.js';

const TRUSTED_FILE_ROOT = '/srv/botmux-data/schedule-preconditions/trusted-files';
const TRUSTED_FILE_PATH = `${TRUSTED_FILE_ROOT}/check-ready.sh`;

describe('dashboard schedules React page helpers', () => {
  it('shows localized calendar names and day selections instead of a builtin ID', () => {
    const names = { zh: '中国法定工作日历', en: 'China Statutory Work Calendar' };
    expect(scheduleCalendarLabel('cn', names, 'zh')).toBe(names.zh);
    expect(scheduleCalendarLabel('cn', names, 'en')).toBe(names.en);
    expect(scheduleCalendarLabel('company', { zh: '公司日历' }, 'en')).toBe('公司日历');
    expect(scheduleCalendarLabel('company', undefined, 'zh')).toBe('company');
    for (const lang of ['zh', 'en'] as const) {
      const t = createDashboardTranslator(lang);
      expect(t('schedules.calendarDayType.workday')).not.toBe(t('schedules.calendarDayType.restday'));
      expect(t('schedules.form.calendar')).not.toContain('schedules.form');
    }
  });
  it('clears the previous Bash source from the browser cache on a live replacement', () => {
    store.replaceSnapshot([], [{
      id: 'schedule-precondition-live',
      hasPrecondition: true,
      preconditionSource: 'inline',
      preconditionScript: 'printf 1',
    }]);

    store.applySse('schedule.updated', {
      id: 'schedule-precondition-live',
      patch: {
        preconditionSource: 'file',
        preconditionScript: null,
        preconditionFilePath: TRUSTED_FILE_PATH,
      },
    });

    expect(store.schedules.get('schedule-precondition-live')).toMatchObject({
      preconditionSource: 'file',
      preconditionScript: null,
      preconditionFilePath: TRUSTED_FILE_PATH,
    });
  });

  const tr = ((key: string) => key) as Parameters<typeof checkSchedule>[1];

  it('filters by kind, enabled state, and text query', () => {
    const rows = [
      { id: 'daily', name: 'Daily Standup', enabled: true, parsed: { kind: 'cron', display: '0 9 * * *' }, nextRunAt: '2026-06-30T09:00:00.000Z' },
      { id: 'paused', name: 'Paused Cleanup', enabled: false, parsed: { kind: 'interval', display: 'every 1h' }, nextRunAt: '2026-06-30T08:00:00.000Z' },
      { id: 'once', name: 'One-shot Deploy', enabled: true, parsed: { kind: 'once', display: 'once' }, nextRunAt: '2026-06-30T07:00:00.000Z' },
    ];

    expect(filterSchedules(rows, { q: 'deploy', kind: '', enabledOnly: true }).map(s => s.id)).toEqual(['once']);
    expect(filterSchedules(rows, { q: '', kind: 'interval', enabledOnly: false }).map(s => s.id)).toEqual(['paused']);
  });

  it('sorts enabled schedules before disabled, then by next run time', () => {
    const rows = [
      { id: 'disabled-sooner', enabled: false, nextRunAt: '2026-06-30T01:00:00.000Z' },
      { id: 'enabled-later', enabled: true, nextRunAt: '2026-06-30T03:00:00.000Z' },
      { id: 'enabled-sooner', enabled: true, nextRunAt: '2026-06-30T02:00:00.000Z' },
    ];

    expect(filterSchedules(rows, { q: '', kind: '', enabledOnly: false }).map(s => s.id))
      .toEqual(['enabled-sooner', 'enabled-later', 'disabled-sooner']);
  });

  it.each([
    '每天 09:00',
    '每日 09:00',
    '每日 9点30分',
    '每周一 09:00',
    '每周日 9点',
    '每月1号 09:00',
    '每小时',
    '每1小时',
    '每2小时',
    '每24小时',
    '每1分钟',
    '每7分钟',
    '每30分钟',
    '每59分钟',
    '每60分钟',
    '30分钟后',
    '2小时后',
    '明天 09:00',
    '明天9点',
    '每个工作日 09:00',
    '工作日每天 09:00',
  ])('accepts the server-supported Chinese schedule %s', input => {
    expect(checkSchedule(input, tr, 'Asia/Shanghai').ok).toBe(true);
  });

  it.each([
    '每90分钟',
    '每61分钟',
    '每0分钟',
    '每25小时',
    '每0小时',
    'every 0m',
    'every 0h',
    'every 99999999d',
    '每天 25:00',
    '每日 10:65',
    '每周一 24:00',
    '每月0号 09:00',
    '每月32号 09:00',
    '明天 25:00',
    '每天',
    '0 9 31 2 *',
  ])('rejects out-of-range or invalid schedule %s in dashboard form validation', input => {
    const res = checkSchedule(input, tr, 'Asia/Shanghai');
    expect(res.ok).toBe(false);
    expect(res.error).toBeTruthy();
    expect(canSubmitSchedule(input, undefined, tr, 'Asia/Shanghai')).toBe(false);
  });

  it('still lets an unchanged legacy out-of-range schedule save when editing unrelated fields', () => {
    expect(canSubmitSchedule('每90分钟', '每90分钟', tr, 'Asia/Shanghai')).toBe(true);
  });

  it('rejects date-overflowing one-shot durations instead of throwing', () => {
    expect(() => checkSchedule('99999999d', tr, 'Asia/Shanghai')).not.toThrow();
    expect(checkSchedule('99999999d', tr, 'Asia/Shanghai').ok).toBe(false);
  });

  it.each([
    ['2028-05-15', true],
    ['2028-05-15T10:00Z', true],
    ['2028-05-15T10:00+08:00', true],
    ['2028-05-15T10:00+0800', true],
    ['2028-05-15T10:00:00+08:00', true],
    ['2028-05-15 10:00:00 GMT+8', true],
    ['2028-05-15 10:00:00 GMT+08', true],
    ['2028-05-15 10:00:00 UTC+8', true],
    ['2028-05-15 10:00:00 GMT+0800', true],
    ['2028-05-15 10:00:00 GMT+08:00', true],
    ['2028-05-15 10:00:00 GMT-5', true],
    ['2028-05-15 10:00:00 PST', true],
    ['2028-05-15 10:00:00 PDT', true],
    ['2028-05-15 10:00:00 EST', true],
    ['2028-05-15 10:00:00 CST', true],
    // 括号里是时区的人类可读说明，显式区标识在括号前。
    ['2028-05-15 10:00:00 GMT+0800 (China Standard Time)', true],
    ['2028-05-15 10:00:00 GMT+08:00 (China Standard Time)', true],
    ['2028-05-15 10:00:00 UTC (Coordinated Universal Time)', true],
    ['2028-05-15 10:00 (PST)', false],
    ['2028-05-15 (UTC)', false],
    ['2028-05-15 10:00 May', false],
    ['2028-05-15 10:00 (note (GMT-0500))', false],
    ['2028-05-15 10:00 PST (note (UTC))', true],
    ['2028-05-15 10:00 -0500 (note) (UTC)', true],
    // AM/PM 是 12 小时制时间标记，不是时区；带命名时区时以后缀区为准。
    ['2028-05-15 10:00 PM PST', true],
    // R4：时区在前、meridiem 在末尾，规范化去尾 meridiem 后仍是确定瞬时。
    ['2028-05-15 10:00 PST PM', true],
    ['2028-05-15 10:00 GMT+0800 PM', true],
    ['2028-05-15 10:00+08:00 PM', true],
    ['2028-05-15 10:00 GMT+0800 (comment) PM', true],
    ['2028-05-15T10:00', false],
    ['2028-05-15 10:00', false],
    ['2028-05-15 10:00:00', false],
    ['2028-05-15T10:00:00', false],
    ['2028-03-12T02:30', false],
    ['2028-11-05T01:30', false],
    ['2028-05-15 10:00 PM', false],
    ['2028-05-15 10:00 AM', false],
    ['2028-05-15 10:00 pm', false],
    ['2028-05-15 10:00 am', false],
    ['2028-05-15 10:00:00 PM', false],
    ['2028-05-15 10:00 P.M.', false],
    ['2028-05-15 10:00PM', false],
  ])('scheduleInputHasInstant classifies %s as instant=%s', (input, expected) => {
    expect(scheduleInputHasInstant(input)).toBe(expected);
  });

  it('routes explicit zone forms (incl. parenthesized) to a preview and naive date-time (incl. AM/PM) to host clock', () => {
    for (const input of [
      '2028-05-15 10:00:00 GMT+8',
      '2028-05-15 10:00:00 UTC+8',
      '2028-05-15 10:00:00 PST',
      '2028-05-15 10:00:00 GMT+0800 (China Standard Time)',
      '2028-05-15 10:00:00 UTC (Coordinated Universal Time)',
      '2028-05-15 10:00 PST PM',
      '2028-05-15 10:00 GMT+0800 PM',
      '2028-05-15 10:00+08:00 PM',
      '2028-05-15 10:00 GMT+0800 (comment) PM',
    ]) {
      const result = checkSchedule(input, tr, 'Asia/Shanghai');
      expect(result.ok).toBe(true);
      expect(result.usesHostClock).toBeUndefined();
      expect(result.preview).toBeTruthy();
    }
    for (const input of [
      '2028-05-15T10:00',
      '2028-05-15 10:00 PM',
      '2028-05-15 10:00 am',
      '2028-05-15 10:00:00 PM',
    ]) {
      const naive = checkSchedule(input, tr, 'Asia/Shanghai');
      expect(naive).toMatchObject({ ok: true, usesHostClock: true });
      expect(naive.preview).toBeUndefined();
    }
  });

  it('lets an unchanged legacy schedule save while still rejecting a new unknown value', () => {
    expect(canSubmitSchedule('legacy daily syntax', 'legacy daily syntax', tr, 'Asia/Shanghai')).toBe(true);
    expect(canSubmitSchedule('new unknown syntax', 'legacy daily syntax', tr, 'Asia/Shanghai')).toBe(false);
  });

  it('keeps the legacy empty date placeholder', () => {
    expect(fmtScheduleDate()).toBe('—');
  });

  it('formats a run count only for schedules that configure a repeat limit', () => {
    expect(formatScheduleRepeat()).toBeNull();
    expect(formatScheduleRepeat({ times: null, completed: 5 })).toBe('5/∞');
    expect(formatScheduleRepeat({ times: 10, completed: 3 })).toBe('3/10');
  });

  it('fills task backgrounds with the latest run outcomes from older to newer', () => {
    const newestFirst = [
      { id: 'newest', outcome: 'error' as const },
      { id: 'middle', outcome: 'precondition_skipped' as const },
      { id: 'oldest', outcome: 'model_dispatched' as const },
    ];
    const original = [...newestFirst];

    expect(scheduleRunHistoryForBackdrop(newestFirst).map(entry => entry.id))
      .toEqual(['oldest', 'middle', 'newest']);
    expect(newestFirst).toEqual(original);
    expect(countScheduleRunHistory(newestFirst)).toEqual({
      model_dispatched: 1,
      precondition_skipped: 1,
      calendar_skipped: 0,
      error: 1,
    });

    const moreThanOnePage = Array.from({ length: 51 }, (_, index) => ({
      id: `run-${index}`,
      outcome: 'model_dispatched' as const,
    }));
    const capped = scheduleRunHistoryForBackdrop(moreThanOnePage);
    expect(capped).toHaveLength(50);
    expect(capped[0]?.id).toBe('run-49');
    expect(capped.at(-1)?.id).toBe('run-0');
  });

  it('invalidates only the fired task history and all histories after a snapshot refresh', () => {
    const invalidated: Array<string | undefined> = [];
    const unsubscribe = store.onScheduleRunLogsChanged(taskId => invalidated.push(taskId));

    store.applySse('schedule.fired', { id: 'task-fired', status: 'ok' });
    store.replaceSnapshot([], [{ id: 'task-snapshot' }]);
    unsubscribe();

    expect(invalidated).toEqual(['task-fired', undefined]);
  });

  it('prefills revealed preconditions and keeps a fail-safe for incomplete legacy projections', () => {
    expect(schedulePreconditionEditorInitialState({
      hasPrecondition: true,
      preconditionEnabled: true,
      preconditionSource: 'inline',
      preconditionScript: 'printf 1',
    })).toEqual({
      hasExisting: true,
      enabled: true,
      mode: 'inline',
      script: 'printf 1',
      filePath: '',
    });
    expect(schedulePreconditionEditorInitialState({
      hasPrecondition: true,
      preconditionEnabled: false,
      preconditionSource: 'file',
      preconditionFilePath: TRUSTED_FILE_PATH,
    })).toEqual({
      hasExisting: true,
      enabled: false,
      mode: 'file',
      script: '',
      filePath: TRUSTED_FILE_PATH,
    });
    expect(schedulePreconditionEditorInitialState({ hasPrecondition: true })).toEqual({
      hasExisting: true,
      enabled: true,
      mode: 'keep',
      script: '',
      filePath: '',
    });
  });

  it('omits precondition fields when create is off or a revealed source is unchanged', () => {
    expect(buildSchedulePreconditionFormFields({
      hasExisting: false,
      initialEnabled: false,
      initialMode: 'inline',
      initialScript: '',
      initialFilePath: '',
      enabled: false,
      mode: 'inline',
      script: '',
      filePath: '',
    })).toEqual({ ok: true, fields: {} });

    expect(buildSchedulePreconditionFormFields({
      hasExisting: true,
      initialEnabled: true,
      initialMode: 'inline',
      initialScript: 'printf 1',
      initialFilePath: '',
      enabled: true,
      mode: 'inline',
      script: 'printf 1',
      filePath: '',
    })).toEqual({ ok: true, fields: {} });

    expect(buildSchedulePreconditionFormFields({
      hasExisting: true,
      initialEnabled: false,
      initialMode: 'file',
      initialScript: '',
      initialFilePath: TRUSTED_FILE_PATH,
      trustedFileRoot: TRUSTED_FILE_ROOT,
      enabled: false,
      mode: 'file',
      script: '',
      filePath: TRUSTED_FILE_PATH,
    })).toEqual({ ok: true, fields: {} });
  });

  it('sends only an actual toggle, source replacement, or removal by clearing the current source', () => {
    const base = {
      hasExisting: true,
      initialEnabled: true,
      initialMode: 'inline',
      initialScript: 'printf 1',
      initialFilePath: '',
      trustedFileRoot: TRUSTED_FILE_ROOT,
      script: 'printf 1',
      filePath: '',
    } as const;

    expect(buildSchedulePreconditionFormFields({
      ...base,
      enabled: false,
      mode: 'inline',
    })).toEqual({ ok: true, fields: { preconditionEnabled: false } });
    expect(buildSchedulePreconditionFormFields({
      ...base,
      initialEnabled: false,
      enabled: true,
      mode: 'inline',
    })).toEqual({ ok: true, fields: { preconditionEnabled: true } });
    expect(buildSchedulePreconditionFormFields({
      ...base,
      enabled: true,
      mode: 'inline',
      script: 'printf 2',
    })).toEqual({
      ok: true,
      fields: { preconditionScript: 'printf 2' },
    });
    expect(buildSchedulePreconditionFormFields({
      ...base,
      enabled: true,
      mode: 'file',
      filePath: ` ${TRUSTED_FILE_PATH} `,
    })).toEqual({
      ok: true,
      fields: { preconditionFilePath: TRUSTED_FILE_PATH },
    });
    expect(buildSchedulePreconditionFormFields({
      ...base,
      initialEnabled: false,
      initialMode: 'file',
      initialScript: '',
      initialFilePath: TRUSTED_FILE_PATH,
      enabled: false,
      mode: 'file',
      filePath: `${TRUSTED_FILE_ROOT}/check-next.sh`,
    })).toEqual({
      ok: true,
      fields: { preconditionFilePath: `${TRUSTED_FILE_ROOT}/check-next.sh` },
    });
    expect(buildSchedulePreconditionFormFields({
      ...base,
      enabled: true,
      mode: 'inline',
      script: '',
    })).toEqual({ ok: true, fields: { preconditionScript: null } });

    expect(buildSchedulePreconditionFormFields({
      hasExisting: false,
      initialEnabled: false,
      initialMode: 'inline',
      initialScript: '',
      initialFilePath: '',
      trustedFileRoot: TRUSTED_FILE_ROOT,
      enabled: true,
      mode: 'inline',
      script: 'printf 1',
      filePath: '',
    })).toEqual({
      ok: true,
      fields: { preconditionEnabled: true, preconditionScript: 'printf 1' },
    });
  });

  it.each(['inline', 'file'] as const)('clears an existing %s source when its visible value is blank, even while paused', mode => {
    for (const enabled of [true, false]) {
      for (const value of ['', ' \n\t ']) {
        expect(buildSchedulePreconditionFormFields({
          hasExisting: true,
          initialEnabled: true,
          initialMode: mode,
          initialScript: mode === 'inline' ? 'printf 1' : '',
          initialFilePath: mode === 'file' ? TRUSTED_FILE_PATH : '',
          trustedFileRoot: TRUSTED_FILE_ROOT,
          enabled,
          mode,
          script: value,
          filePath: value,
        })).toEqual({ ok: true, fields: { preconditionScript: null } });
      }
    }
  });

  it('preserves the unreadable legacy keep source instead of treating it as an empty editor', () => {
    const base = {
      hasExisting: true,
      initialEnabled: true,
      initialMode: 'keep',
      mode: 'keep',
      initialScript: '',
      initialFilePath: '',
      script: '',
      filePath: '',
    } as const;
    expect(buildSchedulePreconditionFormFields({ ...base, enabled: true }))
      .toEqual({ ok: true, fields: {} });
    expect(buildSchedulePreconditionFormFields({ ...base, enabled: false }))
      .toEqual({ ok: true, fields: { preconditionEnabled: false } });
  });

  it('omits blank new sources and still validates nonempty live-file paths before submit', () => {
    const base = {
      hasExisting: false,
      initialEnabled: false,
      initialMode: 'inline',
      initialScript: '',
      initialFilePath: '',
      trustedFileRoot: TRUSTED_FILE_ROOT,
      enabled: true,
      script: '',
      filePath: '',
    } as const;
    expect(buildSchedulePreconditionFormFields({ ...base, mode: 'inline' }))
      .toEqual({ ok: true, fields: {} });
    expect(buildSchedulePreconditionFormFields({ ...base, mode: 'inline', script: ' \n\t ' }))
      .toEqual({ ok: true, fields: {} });
    expect(buildSchedulePreconditionFormFields({ ...base, mode: 'file' }))
      .toEqual({ ok: true, fields: {} });
    expect(buildSchedulePreconditionFormFields({ ...base, mode: 'file', filePath: ' \n\t ' }))
      .toEqual({ ok: true, fields: {} });
    expect(buildSchedulePreconditionFormFields({ ...base, mode: 'file', filePath: '~/.ready' }))
      .toEqual({ ok: false, error: 'file_tilde' });
    expect(buildSchedulePreconditionFormFields({ ...base, mode: 'file', filePath: 'bad\0path' }))
      .toEqual({ ok: false, error: 'file_nul' });
    expect(buildSchedulePreconditionFormFields({ ...base, mode: 'file', filePath: 'scripts/check-ready.sh' }))
      .toEqual({ ok: false, error: 'file_absolute' });
    expect(buildSchedulePreconditionFormFields({
      ...base,
      mode: 'file',
      filePath: '/srv/botmux/scripts/check-ready.sh',
    })).toEqual({ ok: false, error: 'file_outside_trusted_root' });
    expect(buildSchedulePreconditionFormFields({
      ...base,
      trustedFileRoot: null,
      mode: 'file',
      filePath: TRUSTED_FILE_PATH,
    })).toEqual({ ok: false, error: 'file_root_unavailable' });
    expect(buildSchedulePreconditionFormFields({
      ...base,
      mode: 'file',
      filePath: TRUSTED_FILE_PATH,
    })).toEqual({
      ok: true,
      fields: { preconditionEnabled: true, preconditionFilePath: TRUSTED_FILE_PATH },
    });
    expect(isSchedulePreconditionAbsolutePath('/srv/botmux/check-ready.sh')).toBe(true);
    expect(isSchedulePreconditionAbsolutePath('scripts/check-ready.sh')).toBe(false);
    expect(isSchedulePreconditionPathWithinTrustedRoot(TRUSTED_FILE_PATH, TRUSTED_FILE_ROOT)).toBe(true);
    expect(isSchedulePreconditionPathWithinTrustedRoot(TRUSTED_FILE_ROOT, TRUSTED_FILE_ROOT)).toBe(false);
    expect(isSchedulePreconditionPathWithinTrustedRoot(
      `${TRUSTED_FILE_ROOT}-other/check-ready.sh`,
      TRUSTED_FILE_ROOT,
    )).toBe(false);
    expect(isSchedulePreconditionPathWithinTrustedRoot(
      `${TRUSTED_FILE_ROOT}/../outside/check-ready.sh`,
      TRUSTED_FILE_ROOT,
    )).toBe(false);
    expect(schedulePreconditionFileExamplePath(TRUSTED_FILE_ROOT)).toBe(TRUSTED_FILE_PATH);
    expect(schedulePreconditionFileExamplePath(null)).toBe('');
  });

  it('prefers normalized chatIds and falls back to legacy chatId', () => {
    expect(scheduleTargetChatIds({ chatId: ' oc_legacy ' })).toEqual(['oc_legacy']);
    expect(scheduleTargetChatIds({ chatIds: [' oc_a ', 'oc_b', 'oc_a', '', 7] })).toEqual([
      'oc_a',
      'oc_b',
    ]);
    expect(scheduleTargetChatIds({ chatIds: [], chatId: 'oc_ignored' })).toEqual([]);
  });

  it('normalizes per-group run results without rejecting legacy or malformed logs', () => {
    expect(scheduleRunTargetResults({})).toEqual([]);
    expect(scheduleRunTargetResults({ targetResults: 'legacy' })).toEqual([]);
    expect(scheduleRunTargetResults({
      targetResults: [
        { chatId: ' oc_ok ', outcome: 'model_dispatched' },
        { chatId: 'oc_failed', outcome: 'error', error: 'dispatch failed' },
        { chatId: '', outcome: 'error' },
        { chatId: 'oc_unknown', outcome: 'skipped' },
        null,
      ],
    })).toEqual([
      { chatId: 'oc_ok', outcome: 'model_dispatched' },
      { chatId: 'oc_failed', outcome: 'error', error: 'dispatch failed' },
    ]);
  });

  it('maps stored state to top-level, retained-topic, fresh-topic, or local execution', () => {
    expect(scheduleExecutionPlacement({ id: 'chat', scope: 'chat', rootMessageId: 'om_old' })).toBe('chat');
    expect(scheduleExecutionPlacement({ id: 'thread', scope: 'thread', rootMessageId: 'om_root' })).toBe('thread');
    expect(scheduleExecutionPlacement({ id: 'fresh', executionPosition: 'new-topic', rootMessageId: 'om_root' })).toBe('new-topic');
    expect(scheduleExecutionPlacement({ id: 'legacy-fresh', deliver: 'new-topic' })).toBe('new-topic');
    expect(scheduleExecutionPlacement({ id: 'local', deliver: 'local' })).toBe('local');
  });

  it('edit form keeps the dedicated-task identity for a materialized task row', () => {
    // A materialized dedicated task projects to 'thread' for display, but the
    // edit dialog must initialize to 'task': saving an unrelated field with the
    // form state otherwise PATCHes executionPosition:'topic' and silently
    // downgrades the task (its first-fire root then pins the wrong semantics).
    expect(initialScheduleEditPosition({
      id: 'task-materialized', executionPosition: 'task', rootMessageId: 'om_task_root',
    } as never)).toBe('task');
    expect(initialScheduleEditPosition({
      id: 'task-rootless', executionPosition: 'task',
    } as never)).toBe('task');
    // Non-task positions keep following the display placement.
    expect(initialScheduleEditPosition({
      id: 'topic', executionPosition: 'topic', scope: 'thread', rootMessageId: 'om_root',
    } as never)).toBe('topic');
    expect(initialScheduleEditPosition({
      id: 'fresh', executionPosition: 'new-topic', rootMessageId: 'om_root',
    } as never)).toBe('new-topic');
    expect(initialScheduleEditPosition({ id: 'top', scope: 'chat' } as never)).toBe('top-level');
    expect(initialScheduleEditPosition(null)).toBe('top-level');
  });

  it('formats in the given schedule timezone, not the browser zone', () => {
    // 2026-07-08T01:00Z = 09:00 in Asia/Shanghai. Rendering with the effective
    // schedule tz must show 09 (+ a zone suffix), regardless of the test host zone.
    const out = fmtScheduleDate('2026-07-08T01:00:00.000Z', 'Asia/Shanghai');
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Shanghai', hourCycle: 'h23', hour: '2-digit', minute: '2-digit',
    }).formatToParts(new Date('2026-07-08T01:00:00.000Z'));
    expect(parts.find(p => p.type === 'hour')!.value).toBe('09');
    // The formatted string carries a zone-name suffix (GMT+8 / CST / …) so a
    // viewer in another browser zone isn't misled.
    expect(out).toMatch(/GMT|UTC|[A-Z]{2,5}/);
  });

  it('formats scheduler dispatch duration without implying model runtime', () => {
    expect(formatScheduleRunDuration(-1)).toBe('—');
    expect(formatScheduleRunDuration(248)).toBe('248 ms');
    expect(formatScheduleRunDuration(1_250)).toBe('1.3 s');
    expect(formatScheduleRunDuration(12_400)).toBe('12 s');
    expect(formatScheduleRunDuration(61_000)).toBe('1 min 1 s');
  });

  it.each([
    ['* * * * *', '每分钟', 'Every minute'],
    ['*/1 * * * *', '每分钟', 'Every minute'],
    ['*/5 * * * *', '每 5 分钟', 'Every 5 minutes'],
    ['*/60 * * * *', '每小时', 'Every hour'],
    ['0 * * * *', '每小时', 'Every hour'],
    ['15 * * * *', '每小时第 15 分', 'Every hour at :15'],
    ['0 */2 * * *', '每 2 小时', 'Every 2 hours'],
    ['30 */4 * * *', '每 4 小时第 30 分', 'Every 4 hours at :30'],
    ['0 9 * * *', '每天 09:00', 'Daily at 09:00'],
    ['30 9,18 * * *', '每天 09:30、18:30', 'Daily at 09:30, 18:30'],
    ['0 9 * * 1-5', '工作日 09:00', 'Weekdays at 09:00'],
    ['0 9 * * 1,2,3,4,5', '工作日 09:00', 'Weekdays at 09:00'],
    ['0 9 * * MON-FRI', '工作日 09:00', 'Weekdays at 09:00'],
    ['0 9 * * MON-SUN', '每天 09:00', 'Daily at 09:00'],
    ['0 9 * * FRI-SUN', '每周五、六、日 09:00', 'Every Fri, Sat, Sun at 09:00'],
    ['0 10 * * 0,6', '周末 10:00', 'Weekends at 10:00'],
    ['0 10 * * 6-7', '周末 10:00', 'Weekends at 10:00'],
    ['0 9 * * 1', '每周一 09:00', 'Every Monday at 09:00'],
    ['0 9 * * 0', '每周日 09:00', 'Every Sunday at 09:00'],
    ['0 9 * * 7', '每周日 09:00', 'Every Sunday at 09:00'],
    ['0 10 * * 1,3,5', '每周一、三、五 10:00', 'Every Mon, Wed, Fri at 10:00'],
    ['0 8 * * 1-3', '每周一、二、三 08:00', 'Every Mon, Tue, Wed at 08:00'],
    ['0 9 1 * *', '每月 1 号 09:00', 'Monthly on the 1st at 09:00'],
    ['0 9 2 * *', '每月 2 号 09:00', 'Monthly on the 2nd at 09:00'],
    ['0 9 3 * *', '每月 3 号 09:00', 'Monthly on the 3rd at 09:00'],
    ['0 9 11 * *', '每月 11 号 09:00', 'Monthly on the 11th at 09:00'],
    ['0 9 15 * *', '每月 15 号 09:00', 'Monthly on the 15th at 09:00'],
    ['0 9 21 * *', '每月 21 号 09:00', 'Monthly on the 21st at 09:00'],
    ['0 9 1,15 * *', '每月 1、15 号 09:00', 'Monthly on days 1, 15 at 09:00'],
    ['0 9 1 1 *', '每年 1 月 1 日 09:00', 'Yearly on Jan 1 at 09:00'],
    ['every 1m', '每 1 分钟', 'Every minute'],
    ['every 15m', '每 15 分钟', 'Every 15 minutes'],
    ['every 1h', '每 1 小时', 'Every hour'],
    ['every 2 hours', '每 2 小时', 'Every 2 hours'],
    ['every 1d', '每 1 天', 'Every day'],
    ['every 3 days', '每 3 天', 'Every 3 days'],
    ['每日 9点30分', '每天 09:30', 'Daily at 09:30'],
    ['weekdays at 9am', '工作日 09:00', 'Weekdays at 09:00'],
  ])('describes schedule rule %s in both zh and en', (expr, expectedZh, expectedEn) => {
    expect(describeScheduleRule(expr, 'zh')).toBe(expectedZh);
    expect(describeScheduleRule(expr, 'en')).toBe(expectedEn);
  });

  it.each([
    '',
    '   ',
    null,
    undefined,
    'every 0m',
    '*/0 * * * *',
    '*/7 * * * *',
    '*/61 * * * *',
    '0 */0 * * *',
    '0 */5 * * *',
    '0 */25 * * *',
    '60 9 * * *',
    '0 24 * * *',
    '0 9 32 * *',
    '0 9 * * 5-1',
    '0 9 * * 1-5/2',
    'not a rule',
  ])('returns null from describeScheduleRule for unsupported or invalid input %s', input => {
    expect(describeScheduleRule(input as any, 'zh')).toBeNull();
    expect(describeScheduleRule(input as any, 'en')).toBeNull();
  });

  it('partitions selected schedules into visible vs hidden without mutating the input set', () => {
    const selected = new Set(['s1', 's2', 's3']);
    const result = partitionSelectedSchedules(selected, ['s2', 's4']);
    expect(result).toEqual({
      visibleSelectedIds: ['s2'],
      hiddenSelectedIds: ['s1', 's3'],
      visibleSelectedCount: 1,
      hiddenSelectedCount: 2,
      totalSelectedCount: 3,
    });
    expect([...selected]).toEqual(['s1', 's2', 's3']);
    expect(partitionSelectedSchedules(new Set(), ['s1'])).toEqual({
      visibleSelectedIds: [],
      hiddenSelectedIds: [],
      visibleSelectedCount: 0,
      hiddenSelectedCount: 0,
      totalSelectedCount: 0,
    });
  });

  it('filters out running, completed one-shot, and delivery-uncertain rows from batch run', () => {
    const now = Date.parse('2026-12-07T08:00:00.000Z');
    const rows = [
      { id: 'ok-cron', enabled: true, lastStatus: 'ok' as const, parsed: { kind: 'cron' } },
      { id: 'paused-cron', enabled: false, lastStatus: 'ok' as const, parsed: { kind: 'cron' } },
      { id: 'future-once', enabled: true, parsed: { kind: 'once', runAt: '2026-12-08T08:00:00.000Z' } },
      { id: 'running-row', enabled: true, lastStatus: 'running' as const, parsed: { kind: 'cron' } },
      { id: 'uncertain-wecom', enabled: true, lastError: 'wecom_schedule_delivery_uncertain', parsed: { kind: 'cron' } },
      { id: 'uncertain-generic', enabled: true, lastError: 'delivery_uncertain', parsed: { kind: 'cron' } },
      { id: 'done-once-lark', enabled: false, disabledReason: 'once_completed', parsed: { kind: 'once' } },
      { id: 'done-once-legacy', enabled: false, lastRunAt: '2026-12-06T08:00:00.000Z', lastStatus: 'ok' as const, parsed: { kind: 'once' } },
      { id: 'done-once-wecom-flag', enabled: false, onceFinished: true, parsed: { kind: 'once' } },
      {
        id: 'done-once-wecom-expired',
        enabled: true,
        wecom: { connectionId: 'c1', taskId: 't1', timeZone: 'Asia/Shanghai', revision: 'r1' },
        parsed: { kind: 'once', runAt: '2026-12-06T08:00:00.000Z' },
      },
    ];

    const partitioned = filterBatchRunnableSchedules(rows, now);
    expect(partitioned.runnable.map(r => r.id)).toEqual(['ok-cron', 'paused-cron', 'future-once']);
    expect(partitioned.skipped.map(entry => ({ id: entry.schedule.id, reason: entry.reason }))).toEqual([
      { id: 'running-row', reason: 'running' },
      { id: 'uncertain-wecom', reason: 'delivery_uncertain' },
      { id: 'uncertain-generic', reason: 'delivery_uncertain' },
      { id: 'done-once-lark', reason: 'once_finished' },
      { id: 'done-once-legacy', reason: 'once_finished' },
      { id: 'done-once-wecom-flag', reason: 'once_finished' },
      { id: 'done-once-wecom-expired', reason: 'once_finished' },
    ]);
  });

  it('bounds concurrent async execution while preserving result ordering', async () => {
    let active = 0;
    let peak = 0;
    const delays = [30, 5, 25, 10, 15, 5];
    const results = await runWithConcurrency(delays, 2, async (ms, index) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, ms));
      active -= 1;
      return `item-${index}:${ms}`;
    });

    expect(peak).toBeLessThanOrEqual(2);
    expect(peak).toBe(2);
    expect(results).toEqual(['item-0:30', 'item-1:5', 'item-2:25', 'item-3:10', 'item-4:15', 'item-5:5']);
    expect(await runWithConcurrency([], 3, async x => x)).toEqual([]);
  });
});
