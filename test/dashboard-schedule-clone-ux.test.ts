import { createElement } from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeNextRun, parseSchedule } from '../src/core/scheduler.js';
import { BotSearchPicker } from '../src/dashboard/web/bot-search-picker.js';
import { confirm } from '../src/dashboard/web/confirm-modal.js';
import { fetchGroupsSnapshot } from '../src/dashboard/web/groups-api.js';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import {
  ScheduleFormModal,
  SchedulesPage,
  buildExpressionFromVisual,
  cloneScheduleName,
  defaultScheduleBuilderState,
  filterSchedules,
  formatScheduleRelativeTime,
  isOnceScheduleExpired,
  parseExpressionToVisual,
  planCloneForwardConfig,
  previewNextScheduleRuns,
  reconcileBotSwitchChats,
  scheduleInputHasInstant,
  summarizeBatchOutcome,
  summarizeSchedulePrompt,
} from '../src/dashboard/web/schedules-page.js';
import { store } from '../src/dashboard/web/store.js';
import { fetchWorkCalendars } from '../src/dashboard/web/work-calendars-api.js';

vi.mock('../src/dashboard/web/groups-api.js', () => ({
  fetchGroupsSnapshot: vi.fn(),
  fetchGroupsNamesSnapshot: vi.fn(),
}));
vi.mock('../src/dashboard/web/work-calendars-api.js', () => ({
  fetchWorkCalendars: vi.fn(),
}));
vi.mock('../src/dashboard/web/confirm-modal.js', () => ({
  confirm: vi.fn(),
}));

const BOT_A = {
  larkAppId: 'cli_bot_a',
  botName: 'Bot Alpha',
  scheduleWorkingDir: '/srv/bot-a',
  schedulePreconditionFileRoot: '/srv/bot-a/trusted',
};
const BOT_B = {
  larkAppId: 'cli_bot_b',
  botName: 'Bot Beta',
  scheduleWorkingDir: '/srv/bot-b',
  schedulePreconditionFileRoot: '/srv/bot-b/trusted',
};
const BOTS = [BOT_A, BOT_B];
const ONCE_RULE = '2027-06-15T10:00+13:00';
const CHATS = [
  {
    chatId: 'oc_shared',
    name: 'Shared Team',
    memberBots: [
      { larkAppId: 'cli_bot_a', inChat: true },
      { larkAppId: 'cli_bot_b', inChat: true },
    ],
  },
  {
    chatId: 'oc_only_a',
    name: 'Alpha Only Group',
    memberBots: [{ larkAppId: 'cli_bot_a', inChat: true }],
  },
];

function textOf(node: TestRenderer.ReactTestInstance): string {
  return node.children
    .map(child => (typeof child === 'string' ? child : textOf(child)))
    .join('');
}

afterEach(() => vi.restoreAllMocks());

describe('schedules-helpers pure logic', () => {
  it('builds localized copy names and detects expired one-shot schedules', () => {
    expect(cloneScheduleName('日报巡检', 'zh')).toBe('日报巡检 (副本)');
    expect(cloneScheduleName('Daily Digest', 'en')).toBe('Daily Digest (Copy)');
    expect(cloneScheduleName('', 'zh')).toBe('(副本)');

    const now = Date.parse('2026-12-07T08:00:00.000Z');
    expect(isOnceScheduleExpired({ parsed: { kind: 'once', runAt: '2026-12-06T08:00:00.000Z' } }, now)).toBe(true);
    expect(isOnceScheduleExpired({ parsed: { kind: 'once', runAt: '2026-12-08T08:00:00.000Z' } }, now)).toBe(false);
    expect(isOnceScheduleExpired({ parsed: { kind: 'cron', expr: '0 9 * * *' } }, now)).toBe(false);
  });

  it('reconciles chats explicitly on bot switch without silent loss', () => {
    const allowed = new Set(['oc_shared', 'oc_other']);
    expect(reconcileBotSwitchChats(['oc_shared', 'oc_only_a'], allowed)).toEqual({
      kept: ['oc_shared'],
      dropped: ['oc_only_a'],
    });
  });

  it('filters by bot, status (including error), resolved display names, and sorts cleanly', () => {
    const rows = [
      {
        id: 't1',
        name: 'Morning Report',
        prompt: 'Summarize metrics',
        larkAppId: 'cli_bot_a',
        chatIds: ['oc_shared'],
        enabled: true,
        lastStatus: 'ok' as const,
        lastRunAt: '2026-12-07T01:00:00.000Z',
        nextRunAt: '2026-12-08T01:00:00.000Z',
        parsed: { kind: 'cron', display: '0 9 * * *' },
      },
      {
        id: 't2',
        name: 'Alert Watcher',
        prompt: 'Check error budget',
        larkAppId: 'cli_bot_b',
        chatIds: ['oc_only_a'],
        enabled: true,
        lastStatus: 'error' as const,
        lastError: 'Gateway timeout',
        lastRunAt: '2026-12-07T03:00:00.000Z',
        nextRunAt: '2026-12-07T09:00:00.000Z',
        parsed: { kind: 'interval', display: 'every 30m' },
      },
      {
        id: 't3',
        name: 'Archived Sync',
        prompt: 'Sync legacy table',
        larkAppId: 'cli_bot_a',
        chatIds: ['oc_shared'],
        enabled: false,
        lastStatus: 'ok' as const,
        lastRunAt: '2026-12-06T01:00:00.000Z',
        nextRunAt: '2026-12-07T04:00:00.000Z',
        parsed: { kind: 'cron', display: '0 8 * * *' },
      },
    ];

    const resolvers = {
      botName: (id?: string) => (id === 'cli_bot_a' ? '活动研发助手' : '发布助手'),
      chatTitle: (chatId: string) => (chatId === 'oc_only_a' ? '大促应急群' : '前端例会群'),
    };

    expect(filterSchedules(rows, { q: '', kind: '', enabledOnly: false, botAppId: 'cli_bot_b' }).map(r => r.id))
      .toEqual(['t2']);
    expect(filterSchedules(rows, { q: '', kind: '', enabledOnly: false, status: 'error' }).map(r => r.id))
      .toEqual(['t2']);
    expect(filterSchedules(rows, { q: '', kind: '', enabledOnly: false, status: 'paused' }).map(r => r.id))
      .toEqual(['t3']);
    // Search matches resolved group display name & bot name, NOT raw JSON keys like "lastStatus".
    expect(filterSchedules(rows, { q: '大促应急群', kind: '', enabledOnly: false }, resolvers).map(r => r.id))
      .toEqual(['t2']);
    expect(filterSchedules(rows, { q: '活动研发助手', kind: '', enabledOnly: false }, resolvers).map(r => r.id))
      .toEqual(['t1', 't3']);
    expect(filterSchedules(rows, { q: 'lastStatus', kind: '', enabledOnly: false }, resolvers))
      .toEqual([]);
    // Sorting by last_run and name
    expect(filterSchedules(rows, { q: '', kind: '', enabledOnly: false, sort: 'last_run' }).map(r => r.id))
      .toEqual(['t2', 't1', 't3']);
    expect(filterSchedules(rows, { q: '', kind: '', enabledOnly: false, sort: 'name' }).map(r => r.id))
      .toEqual(['t2', 't3', 't1']);
  });

  it('formats relative times and collapses prompt summaries', () => {
    const now = Date.parse('2026-12-07T10:00:00.000Z');
    expect(formatScheduleRelativeTime('2026-12-07T10:25:00.000Z', now, 'zh', 'future')).toBe('25 分钟后');
    expect(formatScheduleRelativeTime('2026-12-07T10:25:00.000Z', now, 'en', 'future')).toBe('in 25m');
    expect(formatScheduleRelativeTime('2026-12-07T09:40:00.000Z', now, 'zh', 'past')).toBe('20 分钟前');
    expect(formatScheduleRelativeTime('2026-12-07T09:50:00.000Z', now, 'zh', 'future')).toBe('已超时');
    expect(formatScheduleRelativeTime(undefined, now, 'zh', 'future')).toBe('—');

    expect(summarizeSchedulePrompt('  Line 1\n\n  Line 2   Line 3  ')).toBe('Line 1 Line 2 Line 3');
    expect(summarizeSchedulePrompt('abcdefghij', 5)).toBe('abcde…');
  });

  it('round-trips visual schedule builder expressions and computes multi-run previews', () => {
    const base = defaultScheduleBuilderState();
    expect(buildExpressionFromVisual({ ...base, mode: 'daily', time: '09:30' })).toBe('30 9 * * *');
    expect(buildExpressionFromVisual({ ...base, mode: 'weekdays', time: '08:15' })).toBe('15 8 * * 1-5');
    expect(buildExpressionFromVisual({ ...base, mode: 'weekly', time: '10:00', weekdays: [5, 1, 3] })).toBe('0 10 * * 1,3,5');
    expect(buildExpressionFromVisual({ ...base, mode: 'interval', intervalValue: 15, intervalUnit: 'm' })).toBe('every 15m');

    expect(parseExpressionToVisual('30 9 * * *')).toMatchObject({ mode: 'daily', time: '09:30' });
    expect(parseExpressionToVisual('0 10 * * 1,3,5')).toMatchObject({ mode: 'weekly', time: '10:00', weekdays: [1, 3, 5] });
    expect(parseExpressionToVisual('every 2h')).toMatchObject({ mode: 'interval', intervalValue: 2, intervalUnit: 'h' });

    const now = Date.parse('2026-12-07T00:00:00.000Z');
    expect(previewNextScheduleRuns('0 9 * * *', 5, 'Asia/Shanghai', now)).toHaveLength(5);
    expect(previewNextScheduleRuns('every 30m', 5, 'Asia/Shanghai', now)).toHaveLength(5);
    expect(previewNextScheduleRuns('每日 09:00', 3, 'Asia/Shanghai', now)).toHaveLength(3);
    expect(previewNextScheduleRuns('每2小时', 4, 'Asia/Shanghai', now)).toHaveLength(4);
    expect(previewNextScheduleRuns('2028-05-15T10:00', 5, 'Asia/Shanghai', now, scheduleInputHasInstant)).toEqual([]);
    expect(previewNextScheduleRuns('2028-05-15T10:00+08:00', 5, 'Asia/Shanghai', now, scheduleInputHasInstant)).toHaveLength(1);
  });

  it.each([
    [ONCE_RULE, '2027-06-15T05:00'],
    ['2027-06-15T10:00:45.123Z', '2027-06-15T18:00'],
    ['2027-06-15 10:00:45 GMT+1300 (local time)', '2027-06-15T05:00'],
  ])('preserves the explicit instant when rebuilding an unchanged one-shot rule: %s', (rule, browserDateTime) => {
    vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(-480);
    const state = parseExpressionToVisual(rule)!;
    expect(state.onceDateTime).toBe(browserDateTime);
    expect(buildExpressionFromVisual(state)).toBe(rule);
    expect(buildExpressionFromVisual({ ...state, onceDateTime: '2027-06-16T11:30' }))
      .toBe('2027-06-16T11:30+08:00');
  });

  it('edits an existing instant relative to its browser-local wall time, not its source offset', () => {
    // January in America/Los_Angeles is UTC-08:00. The source instant is first
    // shown as 17:00 on the previous local day, so an edit to 18:00 adds one hour.
    vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(480);
    const original = '2030-01-02T09:00+08:00';
    const state = parseExpressionToVisual(original)!;
    expect(state.onceDateTime).toBe('2030-01-01T17:00');
    expect(buildExpressionFromVisual(state)).toBe(original);
    const edited = buildExpressionFromVisual({ ...state, onceDateTime: '2030-01-01T18:00' });
    expect(edited).toBe('2030-01-01T18:00-08:00');
    expect(Date.parse(edited) - Date.parse(original)).toBe(3_600_000);
  });

  it('orders Sunday last in weekly output and computes exact interval preview instants', () => {
    const base = defaultScheduleBuilderState();
    // Cron dow 0=Sunday; the builder sorts the Sunday sentinel (0) after Saturday (6).
    expect(buildExpressionFromVisual({ ...base, mode: 'weekly', time: '10:00', weekdays: [0, 6] }))
      .toBe('0 10 * * 6,0');
    expect(parseExpressionToVisual('0 10 * * 6,0')).toMatchObject({ mode: 'weekly', weekdays: [6, 0] });

    const now = Date.parse('2026-12-07T00:00:00.000Z');
    expect(previewNextScheduleRuns('every 30m', 2, undefined, now)).toEqual([
      '2026-12-07T00:30:00.000Z',
      '2026-12-07T01:00:00.000Z',
    ]);
    expect(previewNextScheduleRuns('每2小时', 2, 'Asia/Shanghai', now)).toEqual([
      '2026-12-07T02:00:00.000Z',
      '2026-12-07T04:00:00.000Z',
    ]);
    // Explicit-offset one-shot previews the exact instant in UTC.
    expect(previewNextScheduleRuns('2028-05-15T10:00+08:00', 5, 'Asia/Shanghai', now, scheduleInputHasInstant))
      .toEqual(['2028-05-15T02:00:00.000Z']);
  });

  describe('recurring schedule previews from 10:47:23 in Asia/Shanghai', () => {
    const timeZone = 'Asia/Shanghai';
    const now = Date.parse('2026-12-07T10:47:23+08:00');

    beforeEach(() => {
      vi.stubEnv('BOTMUX_SCHEDULE_TIMEZONE', timeZone);
      vi.spyOn(Date, 'now').mockReturnValue(now);
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      // The Date.now spy is not restored by unstubAllEnvs; without this the
      // frozen clock leaks into later tests in this file (vitest does not
      // restore spies unless restoreMocks is enabled).
      vi.restoreAllMocks();
    });

    it.each([
      ['每小时', '0 * * * *', '2026-12-07T03:00:00.000Z'],
      ['每1小时', '0 * * * *', '2026-12-07T03:00:00.000Z'],
      ['每5小时', '0 */5 * * *', '2026-12-07T07:00:00.000Z'],
      ['每7分钟', '*/7 * * * *', '2026-12-07T02:49:00.000Z'],
    ])('aligns the preview for %s with the scheduler wall clock', (rule, cron, firstRun) => {
      const expected = previewNextScheduleRuns(cron, 5, timeZone, now);
      expect(expected).toHaveLength(5);
      expect(expected[0]).toBe(firstRun);
      expect(computeNextRun(parseSchedule(rule))).toBe(firstRun);
      expect(previewNextScheduleRuns(rule, 5, timeZone, now)).toEqual(expected);
    });

    it('keeps every 1h a fixed interval from now', () => {
      const preview = previewNextScheduleRuns('every 1h', 2, timeZone, now);
      expect(preview).toEqual(['2026-12-07T03:47:23.000Z', '2026-12-07T04:47:23.000Z']);
      expect(computeNextRun(parseSchedule('every 1h'))).toBe(preview[0]);
    });
  });

  it('maps clone forward-execution config to carried DTO fields vs explicit losses', () => {
    // Same bot + topic position: workingDir/followActive ride the existing DTO;
    // finite repeat / untilDone / notify are not in the create DTO → losses.
    const faithful = planCloneForwardConfig(
      {
        larkAppId: 'cli_bot_a',
        workingDir: '/srv/custom-repo',
        repeat: { times: 2, completed: 1 },
        untilDone: { deadline: '2026-12-31' },
        notify: ['failing', 'deadline'],
        followActive: true,
      },
      { larkAppId: 'cli_bot_a', executionPosition: 'topic' },
    );
    expect(faithful.workingDir).toBe('/srv/custom-repo');
    expect(faithful.followActive).toBe(true);
    expect(faithful.loss).toEqual(['repeat', 'untilDone', 'notify']);

    // Switching bot and leaving topic position turns workingDir/followActive
    // into losses too; nothing is carried.
    const switched = planCloneForwardConfig(
      { larkAppId: 'cli_bot_a', workingDir: '/srv/custom-repo', followActive: true },
      { larkAppId: 'cli_bot_b', executionPosition: 'top-level' },
    );
    expect(switched).toEqual({ loss: ['workingDir', 'followActive'] });

    // Infinite repeat (times null), empty notify list, and no source → no loss.
    expect(planCloneForwardConfig(
      { repeat: { times: null, completed: 3 }, notify: [] },
      { larkAppId: 'cli_bot_a', executionPosition: 'top-level' },
    )).toEqual({ loss: [] });
    expect(planCloneForwardConfig(null, { larkAppId: 'cli_bot_a', executionPosition: 'top-level' }))
      .toEqual({ loss: [] });
  });

  it('summarizes batch operation outcomes accurately', () => {
    expect(summarizeBatchOutcome([
      { kind: 'confirmed' },
      { kind: 'confirmed' },
      { kind: 'rejected' },
      { kind: 'unconfirmed' },
    ])).toEqual({ confirmed: 2, rejected: 1, unconfirmed: 1 });
  });
});

describe('ScheduleFormModal clone, visual builder, and dirty-close guard', () => {
  let renderer: TestRenderer.ReactTestRenderer | undefined;
  const tr = createDashboardTranslator('zh');

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('document', { body: {}, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    vi.mocked(fetchGroupsSnapshot).mockResolvedValue({ bots: BOTS, chats: CHATS });
    vi.mocked(fetchWorkCalendars).mockResolvedValue({ calendars: [] });
    vi.mocked(confirm).mockResolvedValue(true);
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  async function renderModal(overrides: Partial<Parameters<typeof ScheduleFormModal>[0]> = {}) {
    const onClose = vi.fn();
    const onSubmit = vi.fn();
    const dialogNode = {
      open: false,
      showModal: vi.fn(() => { dialogNode.open = true; }),
      close: vi.fn(() => { dialogNode.open = false; }),
      querySelector: vi.fn(() => ({ focus: vi.fn(), select: vi.fn() })),
    };

    await act(async () => {
      renderer = TestRenderer.create(createElement(ScheduleFormModal, {
        open: true,
        editing: null,
        error: null,
        bots: BOTS,
        scheduleTimeZone: 'Asia/Shanghai',
        tr,
        onClose,
        onSubmit,
        ...overrides,
      }), {
        createNodeMock(element) {
          if (element.props.className === 'schedule-form-dialog') return dialogNode;
          return null;
        },
      });
    });

    return { root: renderer!.root, onClose, onSubmit, dialogNode };
  }

  it('clones a task, warns on dropped chats & model override when switching bot, and submits full precondition', async () => {
    const source = {
      id: 'orig-1',
      name: '巡检任务',
      schedule: '0 9 * * 1-5',
      prompt: 'Check service health',
      larkAppId: 'cli_bot_a',
      chatIds: ['oc_shared', 'oc_only_a'],
      executionPosition: 'top-level' as const,
      hasPrecondition: true,
      preconditionEnabled: true,
      preconditionSource: 'inline' as const,
      preconditionScript: 'printf 1',
      model: 'claude-sonnet-4',
      reasoningEffort: 'high',
    };

    const modal = await renderModal({ mode: 'clone', cloning: source });
    expect(modal.root.findByProps({ name: 'name' }).props.value).toBe('巡检任务 (副本)');
    expect(modal.root.findByProps({ className: 'schedule-form-clone-banner' })).toBeDefined();

    // Switch execution bot from Bot Alpha to Bot Beta via BotSearchPicker
    const botPicker = modal.root.findByType(BotSearchPicker);
    await act(async () => botPicker.props.onChange('cli_bot_b'));

    // oc_only_a is dropped with an explicit warning notice; oc_shared is kept
    const notices = modal.root.findAllByProps({ className: 'schedule-form-notice is-warning' });
    expect(notices.some(n => textOf(n).includes('Alpha Only Group'))).toBe(true);
    expect(notices.some(n => textOf(n).includes('重置为默认'))).toBe(true);

    // Click reset model override button
    const resetModelBtn = modal.root.findAllByType('button')
      .find(b => b.children.includes('重置为默认'))!;
    act(() => resetModelBtn.props.onClick());

    // Submit clone: must include full precondition fields (NOT omitted like edit diff) and new bot!
    act(() => modal.root.findByType('form').props.onSubmit({ preventDefault() {} }));
    expect(modal.onSubmit).toHaveBeenCalledWith(expect.objectContaining({
      name: '巡检任务 (副本)',
      larkAppId: 'cli_bot_b',
      chatIds: ['oc_shared'],
      preconditionEnabled: true,
      preconditionScript: 'printf 1',
      model: '',
      reasoningEffort: '',
    }));
  });

  it('preserves a paused inline precondition on clone and handles local-delivery fallback', async () => {
    const localSource = {
      id: 'local-1',
      name: '本地记录任务',
      schedule: '0 10 * * *',
      prompt: 'Record locally',
      larkAppId: 'cli_bot_a',
      deliver: 'local' as const,
      hasPrecondition: true,
      preconditionEnabled: false,
      preconditionSource: 'inline' as const,
      preconditionScript: 'printf 1',
    };
    const modal = await renderModal({ mode: 'clone', cloning: localSource });

    // Local delivery clone displays fallback notice and allows choosing chats
    expect(
      modal.root.findAllByProps({ className: 'schedule-form-notice is-warning' })
        .some(n => textOf(n).includes('仅记录')),
    ).toBe(true);

    // Pick a target chat and submit
    act(() => modal.root.findByProps({ className: 'schedule-chat-picker-trigger' }).props.onClick());
    act(() => modal.root.findAllByType('label')
      .find(l => String(l.props.title ?? '').includes('oc_shared'))!
      .findByType('input').props.onChange({ currentTarget: { checked: true } }));
    act(() => modal.root.findByType('form').props.onSubmit({ preventDefault() {} }));

    expect(modal.onSubmit).toHaveBeenCalledWith(expect.objectContaining({
      chatIds: ['oc_shared'],
      executionPosition: 'top-level',
      preconditionEnabled: false,
      preconditionScript: 'printf 1',
    }));
  });

  it('guards accidental backdrop/Esc dismissal only when the form is dirty', async () => {
    const modal = await renderModal();
    const dialog = modal.root.find(n => n.type === 'dialog' && n.props.className === 'schedule-form-dialog');

    // Clean form: backdrop click closes immediately without confirm()
    await act(async () => dialog.props.onClick({ target: dialog, currentTarget: dialog }));
    expect(confirm).not.toHaveBeenCalled();
    expect(modal.onClose).toHaveBeenCalledTimes(1);

    // Dirty form: backdrop click prompts confirm; cancel keeps modal open
    modal.onClose.mockClear();
    vi.mocked(confirm).mockResolvedValueOnce(false);
    act(() => modal.root.findByProps({ name: 'name' }).props.onChange({ target: { value: 'Unsaved Draft' } }));
    await act(async () => dialog.props.onClick({ target: dialog, currentTarget: dialog }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(modal.onClose).not.toHaveBeenCalled();

    // Confirming discard closes the modal
    vi.mocked(confirm).mockResolvedValueOnce(true);
    await act(async () => dialog.props.onClick({ target: dialog, currentTarget: dialog }));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(modal.onClose).toHaveBeenCalledTimes(1);
  });

  it('updates schedule expression from visual builder and shows multi-run previews', async () => {
    const modal = await renderModal();
    const builderToggle = modal.root.findByProps({ className: 'schedule-template-chip schedule-builder-toggle' });
    act(() => builderToggle.props.onClick());

    const builder = modal.root.findByProps({ 'data-testid': 'schedule-visual-builder' });
    const weeklyTab = builder.findAllByType('button').find(b => b.children.includes('每周'))!;
    act(() => weeklyTab.props.onClick());

    const scheduleInput = modal.root.findByProps({ placeholder: tr('schedules.form.scheduleHelp') });
    expect(scheduleInput.props.value).toBe('0 9 * * 1,3,5');

    const previewBox = modal.root.findByProps({ className: 'schedule-preview-runs' });
    expect(previewBox.findAllByType('li')).toHaveLength(5);
  });

  async function renderBuilder(rule?: string) {
    const modal = await renderModal(rule === undefined ? {} : { editing: {
      id: 'scheduled-job',
      name: 'Scheduled job',
      schedule: rule,
      prompt: 'Run the job',
      larkAppId: 'cli_bot_a',
      chatIds: ['oc_shared'],
    } });
    const { root } = modal;
    const toggle = root.findByProps({ className: 'schedule-template-chip schedule-builder-toggle' });
    act(() => toggle.props.onClick());
    const builder = root.findByProps({ 'data-testid': 'schedule-visual-builder' });
    const modeTab = (label: string) => builder.findAllByType('button')
      .find(b => b.props.role === 'tab' && b.children.includes(label))!;
    const scheduleInput = root.findByProps({ placeholder: tr('schedules.form.scheduleHelp') });
    return { ...modal, builder, modeTab, scheduleInput };
  }

  function renderOnceBuilder(rule = ONCE_RULE) {
    vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(-480);
    return renderBuilder(rule);
  }

  it.each([ONCE_RULE, '2027-06-15T10:00'])('keeps a one-shot rule byte-for-byte when reselecting its mode: %s', async rule => {
    const { root, onSubmit, modeTab, scheduleInput } = await renderOnceBuilder(rule);
    const onceTab = modeTab(tr('schedules.builder.modeOnce'));
    expect(onceTab.props['aria-selected']).toBe(true);
    expect(scheduleInput.props.value).toBe(rule);

    act(() => onceTab.props.onClick());
    expect(scheduleInput.props.value).toBe(rule);
    act(() => root.findByType('form').props.onSubmit({ preventDefault() {} }));
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ schedule: rule }));
  });

  it('rebuilds a one-shot rule after applying the hourly template', async () => {
    const { root, onSubmit, modeTab, scheduleInput } = await renderOnceBuilder();
    const hourlyCron = '0 * * * *';
    const templates = root.findByProps({ role: 'group', 'aria-label': tr('schedules.form.templates') });
    for (const button of templates.findAllByType('button')) {
      if (button.props['aria-expanded'] !== undefined) continue;
      act(() => button.props.onClick());
      if (scheduleInput.props.value === hourlyCron) break;
    }
    expect(scheduleInput.props.value).toBe(hourlyCron);

    const onceTab = modeTab(tr('schedules.builder.modeOnce'));
    expect(onceTab.props['aria-selected']).toBe(true);
    act(() => onceTab.props.onClick());
    expect(scheduleInput.props.value).toBe('2027-06-15T05:00+08:00');
    act(() => root.findByType('form').props.onSubmit({ preventDefault() {} }));
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ schedule: '2027-06-15T05:00+08:00' }));
  });

  it.each([
    ['a blank form', undefined],
    ['a rule the builder cannot represent', '0 6 1 * *'],
  ] as const)('applies the default daily rule to %s', async (_description, rule) => {
    const { modeTab, scheduleInput } = await renderBuilder(rule);
    expect(scheduleInput.props.value).toBe(rule ?? '');
    const dailyTab = modeTab(tr('schedules.builder.modeDaily'));
    expect(dailyTab.props['aria-selected']).toBe(true);

    act(() => dailyTab.props.onClick());
    expect(scheduleInput.props.value).toBe('0 9 * * *');
  });

  it('switches away from one-shot and back using the browser offset', async () => {
    const { modeTab, scheduleInput } = await renderOnceBuilder();
    act(() => modeTab(tr('schedules.builder.modeDaily')).props.onClick());
    expect(scheduleInput.props.value).toBe('0 5 * * *');

    act(() => modeTab(tr('schedules.builder.modeOnce')).props.onClick());
    expect(scheduleInput.props.value).toBe('2027-06-15T05:00+08:00');
  });

  it('uses the browser offset when editing a one-shot date/time, even after changing it back', async () => {
    const { builder, scheduleInput } = await renderOnceBuilder();
    const dateTime = builder.findByProps({ type: 'datetime-local' });
    act(() => dateTime.props.onChange({ target: { value: '2027-06-16T11:30' } }));
    expect(scheduleInput.props.value).toBe('2027-06-16T11:30+08:00');

    act(() => dateTime.props.onChange({ target: { value: '2027-06-15T05:00' } }));
    expect(scheduleInput.props.value).toBe('2027-06-15T05:00+08:00');
  });

  it('uses the browser offset after clearing and re-entering the same date/time', async () => {
    // Clearing the field rebuilds to '' and therefore does not update the
    // schedule text; the dt-change guard must still drop the preserved
    // source so re-entering the same wall time adopts the browser offset.
    const { builder, scheduleInput } = await renderOnceBuilder();
    const dateTime = builder.findByProps({ type: 'datetime-local' });
    act(() => dateTime.props.onChange({ target: { value: '' } }));
    act(() => dateTime.props.onChange({ target: { value: '2027-06-15T05:00' } }));
    expect(scheduleInput.props.value).toBe('2027-06-15T05:00+08:00');
  });

  it('requires explicit confirmation before cloning tasks with non-copyable forward config', async () => {
    const source = {
      id: 'fwd-1',
      name: '前向配置任务',
      schedule: '0 9 * * *',
      prompt: 'Keep the advanced execution semantics',
      larkAppId: 'cli_bot_a',
      chatIds: ['oc_shared'],
      executionPosition: 'top-level' as const,
      workingDir: '/srv/custom-repo',
      repeat: { times: 2, completed: 1 },
      untilDone: { deadline: '2026-12-31' },
      notify: ['failing', 'deadline'],
      followActive: true,
    };
    const modal = await renderModal({ mode: 'clone', cloning: source });
    // The gated submit is synchronous up to confirm(); the confirm resolution
    // and its .then continuation (which dispatches onSubmit) need a timer flush.
    const submitForm = () => act(async () => {
      modal.root.findByType('form').props.onSubmit({ preventDefault() {} });
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    // Cancel the gate: the clone must not be created.
    vi.mocked(confirm).mockResolvedValueOnce(false);
    await submitForm();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(modal.onSubmit).not.toHaveBeenCalled();

    // Confirm: submit carries the same-bot custom working dir; the non-topic
    // followActive is gated (not carried); the gate message enumerates losses.
    vi.mocked(confirm).mockResolvedValueOnce(true);
    await submitForm();
    expect(modal.onSubmit).toHaveBeenCalledTimes(1);
    const submitted = modal.onSubmit.mock.calls[0]![0] as Record<string, unknown>;
    expect(submitted).toMatchObject({
      name: '前向配置任务 (副本)',
      larkAppId: 'cli_bot_a',
      workingDir: '/srv/custom-repo',
    });
    expect(submitted.followActive).toBeUndefined();
    const gateMessage = String(vi.mocked(confirm).mock.calls.at(-1)![0]?.message ?? '');
    expect(gateMessage).toContain('有限执行次数');
    expect(gateMessage).toContain('直到完成策略');
    expect(gateMessage).toContain('失败与到期通知');
    expect(gateMessage).toContain('话题动态跟随');
  });

  it('runs the clone precondition test in the same carried workingDir as the final POST', async () => {
    const testFetch = vi.fn(async (input: unknown) => {
      if (String(input).includes('/api/schedules/precondition/test')) {
        return new Response(JSON.stringify({ ok: true, result: 'pass', durationMs: 3 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', testFetch);

    const source = {
      id: 'fwd-dir-1',
      name: '目录一致任务',
      schedule: '0 9 * * *',
      prompt: 'precondition must run in the carried directory',
      larkAppId: 'cli_bot_a',
      chatIds: ['oc_shared'],
      executionPosition: 'top-level' as const,
      workingDir: '/srv/custom-repository',
      hasPrecondition: true,
      preconditionEnabled: true,
      preconditionSource: 'inline' as const,
      preconditionScript: 'printf 1',
    };
    const modal = await renderModal({ mode: 'clone', cloning: source });

    const testButton = modal.root.findAllByType('button')
      .find(b => String(b.props.className ?? '').includes('schedule-precondition-test-button'))!;
    expect(testButton.props.disabled).toBeFalsy();
    await act(async () => {
      testButton.props.onClick();
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    const testCall = testFetch.mock.calls.find(([url]) => String(url).includes('/precondition/test'))!;
    const testBody = JSON.parse(String((testCall[1] as RequestInit).body));
    // The precondition probe must target the carried custom dir, not the
    // primary chat default that the server would resolve without workingDir.
    expect(testBody).toMatchObject({ larkAppId: 'cli_bot_a', workingDir: '/srv/custom-repository' });
    expect(testBody).not.toHaveProperty('chatId');
    expect(testBody.source).toEqual({ kind: 'inline', script: 'printf 1' });

    // The final clone submit carries the identical directory decision.
    act(() => modal.root.findByType('form').props.onSubmit({ preventDefault() {} }));
    expect(modal.onSubmit).toHaveBeenCalledTimes(1);
    const submitted = modal.onSubmit.mock.calls[0]![0] as Record<string, unknown>;
    expect(submitted.workingDir).toBe('/srv/custom-repository');
  });
});

describe('SchedulesPage clone trigger and batch operations', () => {
  let renderer: TestRenderer.ReactTestRenderer | undefined;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('document', { body: {}, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    fetchMock = vi.fn(async (input: string) => {
      if (input === '/api/bots') return new Response(JSON.stringify({ bots: BOTS }));
      return new Response(JSON.stringify({ ok: true }));
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(fetchGroupsSnapshot).mockResolvedValue({ bots: BOTS, chats: CHATS });
    vi.mocked(fetchWorkCalendars).mockResolvedValue({ calendars: [] });
    vi.mocked(confirm).mockResolvedValue(true);

    store.replaceSnapshot([], [
      {
        id: 'task-enabled',
        name: 'Enabled Job',
        prompt: 'Check pipeline status carefully',
        schedule: '0 9 * * *',
        parsed: { kind: 'cron', display: '0 9 * * *' },
        enabled: true,
        lastStatus: 'error',
        lastError: 'Connection refused',
        larkAppId: 'cli_bot_a',
        chatIds: ['oc_shared'],
        lastRunAt: '2026-12-07T01:00:00.000Z',
        nextRunAt: '2026-12-08T01:00:00.000Z',
      },
      {
        id: 'task-paused',
        name: 'Paused Job',
        prompt: 'Nightly cleanup',
        schedule: '0 2 * * *',
        parsed: { kind: 'cron', display: '0 2 * * *' },
        enabled: false,
        lastStatus: 'ok',
        larkAppId: 'cli_bot_b',
        chatIds: ['oc_shared'],
        // Pausing leaves the last computed plan time in place; it is now stale.
        lastRunAt: '2026-12-06T18:00:00.000Z',
        nextRunAt: '2026-12-07T04:00:00.000Z',
      },
    ], 'Asia/Shanghai');
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('renders prompt summary, inline error banner, and supports batch pause on selected enabled tasks', async () => {
    await act(async () => { renderer = TestRenderer.create(createElement(SchedulesPage)); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const root = renderer!.root;
    // Prompt summary & inline error banner visible on row card
    expect(root.findAllByProps({ className: 'schedule-row-prompt' }).some(p => textOf(p).includes('Check pipeline status'))).toBe(true);
    expect(root.findByProps({ className: 'schedule-row-error' })).toBeDefined();

    // A paused row keeps a stale planned nextRunAt (the scheduler does not
    // advance it while disabled); it must fall back to the absolute time and
    // never show the relative "overdue" label. The helper-level overdue
    // wording is positively pinned in the pure-logic test above.
    const pausedRow = root.findAllByType('li').find(li => textOf(li).includes('Paused Job'))!;
    const pausedText = textOf(pausedRow);
    expect(pausedText).not.toContain('已超时');
    expect(pausedText).not.toContain('overdue');
    expect(pausedText).toContain('2026');

    // Select both rows via row checkboxes
    const checkboxes = root.findAllByProps({ className: 'schedule-row-select' }).map(l => l.findByType('input'));
    expect(checkboxes).toHaveLength(2);
    act(() => checkboxes[0]!.props.onChange({ currentTarget: { checked: true } }));
    act(() => checkboxes[1]!.props.onChange({ currentTarget: { checked: true } }));

    // Batch bar appears; clicking batch pause only posts pause for the enabled task
    const pauseBtn = root.findByProps({ 'data-batch-op': 'pause' });
    await act(async () => pauseBtn.props.onClick());
    const pauseCalls = fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/pause'));
    expect(pauseCalls).toHaveLength(1);
    expect(pauseCalls[0]![0]).toBe('/api/schedules/task-enabled/pause');
  });

  it('opens clone modal from row action and creates a new task via POST /api/schedules', async () => {
    await act(async () => { renderer = TestRenderer.create(createElement(SchedulesPage)); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const root = renderer!.root;
    const cloneBtn = root.findAllByProps({ 'data-action': 'clone-schedule' })[0]!;
    await act(async () => cloneBtn.props.onClick());

    // Modal opened in clone mode with copied name
    const form = root.findAllByType('form').find(f => f.props.className === 'schedule-form')!;
    const botPicker = form.findByType(BotSearchPicker);
    await act(async () => botPicker.props.onChange('cli_bot_b'));
    await act(async () => form.props.onSubmit({ preventDefault() {} }));

    const postCalls = fetchMock.mock.calls.filter(([url, init]) => (
      String(url) === '/api/schedules' && (init as RequestInit | undefined)?.method === 'POST'
    ));
    expect(postCalls).toHaveLength(1);
    const body = JSON.parse(String((postCalls[0]![1] as RequestInit).body));
    expect(body).toMatchObject({
      name: 'Enabled Job (副本)',
      larkAppId: 'cli_bot_b',
      schedule: '0 9 * * *',
      prompt: 'Check pipeline status carefully',
      chatIds: ['oc_shared'],
    });
  });

  it('forwards clone source workingDir and followActive through the POST payload', async () => {
    store.replaceSnapshot([], [
      {
        id: 'task-fwd',
        name: 'Forward Job',
        prompt: 'Keep advanced execution config',
        schedule: '0 9 * * *',
        parsed: { kind: 'cron', display: '0 9 * * *' },
        enabled: true,
        lastStatus: 'ok',
        larkAppId: 'cli_bot_a',
        chatIds: ['oc_shared'],
        executionPosition: 'topic',
        rootMessageId: 'om_root_1',
        topicTitle: 'Forward Topic',
        workingDir: '/srv/custom-repo',
        followActive: true,
      },
    ], 'Asia/Shanghai');

    await act(async () => { renderer = TestRenderer.create(createElement(SchedulesPage)); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const root = renderer!.root;
    const cloneBtn = root.findAllByProps({ 'data-action': 'clone-schedule' })[0]!;
    await act(async () => { cloneBtn.props.onClick(); });

    const form = root.findAllByType('form').find(f => f.props.className === 'schedule-form')!;
    await act(async () => { await form.props.onSubmit({ preventDefault() {} }); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const postCalls = fetchMock.mock.calls.filter(([url, init]) => (
      String(url) === '/api/schedules' && (init as RequestInit | undefined)?.method === 'POST'
    ));
    expect(postCalls).toHaveLength(1);
    const body = JSON.parse(String((postCalls[0]![1] as RequestInit).body));
    expect(body).toMatchObject({
      larkAppId: 'cli_bot_a',
      workingDir: '/srv/custom-repo',
      followActive: true,
      executionPosition: 'topic',
      rootMessageId: 'om_root_1',
    });
  });
});
