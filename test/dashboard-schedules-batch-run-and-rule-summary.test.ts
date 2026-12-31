import { createElement } from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { confirm } from '../src/dashboard/web/confirm-modal.js';
import { fetchGroupsSnapshot } from '../src/dashboard/web/groups-api.js';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import {
  ScheduleFormModal,
  ScheduleRowCard,
  SchedulesPage,
} from '../src/dashboard/web/schedules-page.js';
import { store } from '../src/dashboard/web/store.js';
import { ui } from '../src/dashboard/web/ui.js';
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
vi.mock('../src/dashboard/web/toast.js', () => ({
  toast: vi.fn(),
}));

const originalLocale = ui.locale;

const BOTS = [
  { larkAppId: 'cli_bot_a', botName: 'Bot Alpha', scheduleWorkingDir: '/srv/bot-a' },
];
const CHATS = [
  { chatId: 'oc_shared', name: 'Shared Team', memberBots: [{ larkAppId: 'cli_bot_a', inChat: true }] },
];

function setTestLocale(locale: 'zh' | 'en'): void {
  vi.stubGlobal('window', {
    localStorage: { setItem() {} },
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  });
  vi.stubGlobal('document', {
    body: {},
    documentElement: {},
    hidden: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  ui.setLocale(locale);
}

function textOf(node: TestRenderer.ReactTestInstance): string {
  return node.children
    .map(child => (typeof child === 'string' ? child : textOf(child)))
    .join('');
}

describe('Schedules UX: rule summaries, batch run, hidden-selection safety, and row memoization', () => {
  let renderer: TestRenderer.ReactTestRenderer | undefined;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    setTestLocale('zh');
    fetchMock = vi.fn(async (input: string) => {
      const url = String(input);
      if (url === '/api/bots') return new Response(JSON.stringify({ bots: BOTS }));
      if (url.includes('/logs')) return new Response(JSON.stringify({ logs: [], total: 0 }));
      return new Response(JSON.stringify({ ok: true }));
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(fetchGroupsSnapshot).mockResolvedValue({ bots: BOTS, chats: CHATS });
    vi.mocked(fetchWorkCalendars).mockResolvedValue({ calendars: [] });
    vi.mocked(confirm).mockResolvedValue(true);
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    setTestLocale(originalLocale);
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('renders human-readable rule summaries alongside original expressions in ScheduleRowCard (zh & en)', async () => {
    const cronRow = {
      id: 'cron-weekdays',
      name: 'Standup Reminder',
      prompt: 'Send daily standup',
      schedule: '0 9 * * 1-5',
      parsed: { kind: 'cron', expr: '0 9 * * 1-5', display: '0 9 * * 1-5' },
      enabled: true,
      larkAppId: 'cli_bot_a',
      chatIds: ['oc_shared'],
      nextRunAt: '2026-12-08T01:00:00.000Z',
    };
    const intervalRow = {
      id: 'interval-30m',
      name: 'Health Probe',
      prompt: 'Ping health endpoint',
      schedule: 'every 30m',
      parsed: { kind: 'interval', display: 'every 30m', minutes: 30 },
      enabled: true,
      larkAppId: 'cli_bot_a',
      chatIds: ['oc_shared'],
      nextRunAt: '2026-12-08T01:30:00.000Z',
    };
    const alreadyReadableRow = {
      id: 'readable-zh',
      name: 'Morning Sync',
      prompt: 'Sync docs',
      schedule: '每天 09:00',
      parsed: { kind: 'cron', expr: '0 9 * * *', display: '每天 9:00' },
      enabled: true,
      larkAppId: 'cli_bot_a',
      chatIds: ['oc_shared'],
      nextRunAt: '2026-12-08T01:00:00.000Z',
    };

    const noop = () => {};
    const trZh = createDashboardTranslator('zh');
    await act(async () => {
      renderer = TestRenderer.create(createElement('ul', null,
        createElement(ScheduleRowCard, {
          schedule: cronRow,
          scheduleTimeZone: 'Asia/Shanghai',
          tr: trZh,
          onAction: noop,
          onOpenLogs: noop,
          onClone: noop,
          onEdit: noop,
          onDelete: noop,
        }),
        createElement(ScheduleRowCard, {
          schedule: intervalRow,
          scheduleTimeZone: 'Asia/Shanghai',
          tr: trZh,
          onAction: noop,
          onOpenLogs: noop,
          onClone: noop,
          onEdit: noop,
          onDelete: noop,
        }),
        createElement(ScheduleRowCard, {
          schedule: alreadyReadableRow,
          scheduleTimeZone: 'Asia/Shanghai',
          tr: trZh,
          onAction: noop,
          onOpenLogs: noop,
          onClone: noop,
          onEdit: noop,
          onDelete: noop,
        }),
      ));
    });

    const summariesZh = renderer!.root.findAllByProps({ 'data-schedule-rule-summary': '' }).map(textOf);
    expect(summariesZh).toEqual(['工作日 09:00', '每 30 分钟']);
    const codesZh = renderer!.root.findAllByType('code').map(textOf);
    expect(codesZh).toContain('0 9 * * 1-5');
    expect(codesZh).toContain('every 30m');
    expect(codesZh).toContain('每天 9:00');

    // Switch to English: all three rows translate to English without CJK in summaries.
    await act(async () => {
      setTestLocale('en');
    });
    const trEn = createDashboardTranslator('en');
    await act(async () => {
      renderer!.update(createElement('ul', null,
        createElement(ScheduleRowCard, {
          schedule: cronRow,
          scheduleTimeZone: 'Asia/Shanghai',
          tr: trEn,
          onAction: noop,
          onOpenLogs: noop,
          onClone: noop,
          onEdit: noop,
          onDelete: noop,
        }),
        createElement(ScheduleRowCard, {
          schedule: intervalRow,
          scheduleTimeZone: 'Asia/Shanghai',
          tr: trEn,
          onAction: noop,
          onOpenLogs: noop,
          onClone: noop,
          onEdit: noop,
          onDelete: noop,
        }),
        createElement(ScheduleRowCard, {
          schedule: alreadyReadableRow,
          scheduleTimeZone: 'Asia/Shanghai',
          tr: trEn,
          onAction: noop,
          onOpenLogs: noop,
          onClone: noop,
          onEdit: noop,
          onDelete: noop,
        }),
      ));
    });

    const summariesEn = renderer!.root.findAllByProps({ 'data-schedule-rule-summary': '' }).map(textOf);
    expect(summariesEn).toEqual(['Weekdays at 09:00', 'Every 30 minutes', 'Daily at 09:00']);
    expect(summariesEn.join(' ')).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it('memoizes ScheduleRowCard so unchanged sibling rows skip re-render on unrelated updates', async () => {
    const rowA = {
      id: 'memo-a',
      name: 'Row A',
      prompt: 'Prompt A',
      schedule: '0 9 * * *',
      parsed: { kind: 'cron', display: '0 9 * * *' },
      enabled: true,
      larkAppId: 'cli_bot_a',
      chatIds: ['oc_shared'],
    };
    const rowB = {
      id: 'memo-b',
      name: 'Row B',
      prompt: 'Prompt B',
      schedule: 'every 1h',
      parsed: { kind: 'interval', display: 'every 1h' },
      enabled: true,
      larkAppId: 'cli_bot_a',
      chatIds: ['oc_shared'],
    };
    const trZh = createDashboardTranslator('zh');
    const onToggleSelect = () => {};
    const onAction = () => {};
    const onOpenLogs = () => {};
    const onClone = () => {};
    const onEdit = () => {};
    const onDelete = () => {};
    const resolveLabelA = vi.fn((chatId: string) => ({ text: chatId, name: chatId, tooltip: chatId }));
    const resolveLabelB = vi.fn((chatId: string) => ({ text: chatId, name: chatId, tooltip: chatId }));

    const renderList = (selectedA: boolean, runPendingA: boolean) => createElement('ul', null,
      createElement(ScheduleRowCard, {
        schedule: rowA,
        scheduleTimeZone: 'Asia/Shanghai',
        resolveLabel: resolveLabelA,
        runPending: runPendingA,
        togglePending: false,
        runFeedback: null,
        toggleFeedback: null,
        selected: selectedA,
        batchBusy: false,
        tr: trZh,
        onToggleSelect,
        onAction,
        onOpenLogs,
        onClone,
        onEdit,
        onDelete,
      }),
      createElement(ScheduleRowCard, {
        schedule: rowB,
        scheduleTimeZone: 'Asia/Shanghai',
        resolveLabel: resolveLabelB,
        runPending: false,
        togglePending: false,
        runFeedback: null,
        toggleFeedback: null,
        selected: false,
        batchBusy: false,
        tr: trZh,
        onToggleSelect,
        onAction,
        onOpenLogs,
        onClone,
        onEdit,
        onDelete,
      }),
    );

    await act(async () => { renderer = TestRenderer.create(renderList(false, false)); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const countABefore = resolveLabelA.mock.calls.length;
    const countBBefore = resolveLabelB.mock.calls.length;
    expect(countABefore).toBeGreaterThan(0);
    expect(countBBefore).toBeGreaterThan(0);

    // Toggling row A selection and pending state should re-render row A, NOT sibling row B.
    await act(async () => { renderer!.update(renderList(true, true)); });
    expect(resolveLabelA.mock.calls.length).toBeGreaterThan(countABefore);
    expect(resolveLabelB.mock.calls.length).toBe(countBBefore);
  });

  it('displays human-readable rule summary in ScheduleFormModal for cron, interval, and Chinese clock rules', async () => {
    const trZh = createDashboardTranslator('zh');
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
        tr: trZh,
        onClose: vi.fn(),
        onSubmit: vi.fn(),
      }), {
        createNodeMock(element) {
          if (element.props.className === 'schedule-form-dialog') return dialogNode;
          return null;
        },
      });
    });

    const root = renderer!.root;
    const scheduleInput = root.findByProps({ placeholder: trZh('schedules.form.scheduleHelp') });

    // 5-field cron shows summary + next run while keeping raw expression in input
    act(() => scheduleInput.props.onChange({ target: { value: '0 9 * * 1-5' } }));
    expect(scheduleInput.props.value).toBe('0 9 * * 1-5');
    expect(textOf(root.findByProps({ 'data-schedule-rule-summary': '' }))).toContain('工作日 09:00');

    // every N(m|h|d) shows summary even without next-run preview text
    act(() => scheduleInput.props.onChange({ target: { value: 'every 30m' } }));
    expect(scheduleInput.props.value).toBe('every 30m');
    expect(textOf(root.findByProps({ 'data-schedule-rule-summary': '' }))).toContain('每 30 分钟');

    // Chinese clock phrase (每日 9点30分) shows both summary and 5 upcoming runs
    act(() => scheduleInput.props.onChange({ target: { value: '每日 9点30分' } }));
    expect(textOf(root.findByProps({ 'data-schedule-rule-summary': '' }))).toContain('每天 09:30');
    expect(root.findByProps({ className: 'schedule-preview-runs' }).findAllByType('li')).toHaveLength(5);
  });

  it('provides toolbar select-all-visible, warns on hidden selections, and trims to visible items in one click', async () => {
    store.replaceSnapshot([], [
      {
        id: 'alpha-1',
        name: 'Alpha Daily',
        prompt: 'Check alpha',
        schedule: '0 9 * * *',
        parsed: { kind: 'cron', display: '0 9 * * *' },
        enabled: true,
        lastStatus: 'ok',
        larkAppId: 'cli_bot_a',
        chatIds: ['oc_shared'],
        nextRunAt: '2026-12-08T01:00:00.000Z',
      },
      {
        id: 'beta-1',
        name: 'Beta Cleanup',
        prompt: 'Clean beta',
        schedule: '0 10 * * *',
        parsed: { kind: 'cron', display: '0 10 * * *' },
        enabled: true,
        lastStatus: 'ok',
        larkAppId: 'cli_bot_a',
        chatIds: ['oc_shared'],
        nextRunAt: '2026-12-08T02:00:00.000Z',
      },
      {
        id: 'gamma-1',
        name: 'Gamma Sync',
        prompt: 'Sync gamma',
        schedule: '0 11 * * *',
        parsed: { kind: 'cron', display: '0 11 * * *' },
        enabled: true,
        lastStatus: 'ok',
        larkAppId: 'cli_bot_a',
        chatIds: ['oc_shared'],
        nextRunAt: '2026-12-08T03:00:00.000Z',
      },
    ], 'Asia/Shanghai');

    await act(async () => { renderer = TestRenderer.create(createElement(SchedulesPage)); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const root = renderer!.root;
    // Toolbar select-all-visible button is always present before any row is selected
    const selectAllBtn = root.findByProps({ 'data-action': 'select-all-visible' });
    expect(selectAllBtn.props['aria-pressed']).toBe(false);

    act(() => selectAllBtn.props.onClick());
    expect(root.findByProps({ 'data-action': 'select-all-visible' }).props['aria-pressed']).toBe(true);
    expect(root.findAllByProps({ 'data-batch-hidden-warning': '' })).toHaveLength(0);

    // Filter down to only "Alpha Daily" (unique to alpha-1, not matching botName "Bot Alpha") -> 2 selected items are hidden
    const searchInput = root.findByProps({ name: 'q' });
    act(() => searchInput.props.onChange({ currentTarget: { value: 'Alpha Daily' } }));

    const hiddenWarning = root.findByProps({ 'data-batch-hidden-warning': '' });
    expect(textOf(hiddenWarning)).toContain('2');

    // Click "仅保留可见项 (1)" -> trims selection to only alpha-1 and clears warning
    const keepVisibleBtn = root.findByProps({ 'data-batch-op': 'keep-visible' });
    expect(textOf(keepVisibleBtn)).toContain('1');
    act(() => keepVisibleBtn.props.onClick());
    expect(root.findAllByProps({ 'data-batch-hidden-warning': '' })).toHaveLength(0);

    // Batch pause now affects ONLY the visible task alpha-1, never beta-1 or gamma-1
    await act(async () => { root.findByProps({ 'data-batch-op': 'pause' }).props.onClick(); });
    const pauseUrls = fetchMock.mock.calls
      .filter(([url]) => String(url).endsWith('/pause'))
      .map(([url]) => String(url));
    expect(pauseUrls).toEqual(['/api/schedules/alpha-1/pause']);
  });

  it('batch-runs only runnable selected schedules with confirmation and bounded concurrency', async () => {
    let inFlight = 0;
    let peakInFlight = 0;
    const runUrls: string[] = [];

    fetchMock = vi.fn(async (input: string) => {
      const url = String(input);
      if (url === '/api/bots') return new Response(JSON.stringify({ bots: BOTS }));
      if (url.includes('/logs')) return new Response(JSON.stringify({ logs: [], total: 0 }));
      if (url.endsWith('/run')) {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        runUrls.push(url);
        await new Promise(resolve => setTimeout(resolve, 15));
        inFlight -= 1;
        return new Response(JSON.stringify({ ok: true }));
      }
      return new Response(JSON.stringify({ ok: true }));
    });
    vi.stubGlobal('fetch', fetchMock);

    store.replaceSnapshot([], [
      { id: 'run-1', name: 'Job 1', schedule: '0 9 * * *', parsed: { kind: 'cron', display: '0 9 * * *' }, enabled: true, lastStatus: 'ok', larkAppId: 'cli_bot_a' },
      { id: 'run-2', name: 'Job 2', schedule: '0 9 * * *', parsed: { kind: 'cron', display: '0 9 * * *' }, enabled: true, lastStatus: 'ok', larkAppId: 'cli_bot_a' },
      { id: 'run-3', name: 'Job 3', schedule: '0 9 * * *', parsed: { kind: 'cron', display: '0 9 * * *' }, enabled: true, lastStatus: 'ok', larkAppId: 'cli_bot_a' },
      { id: 'run-4', name: 'Job 4', schedule: '0 9 * * *', parsed: { kind: 'cron', display: '0 9 * * *' }, enabled: false, lastStatus: 'ok', larkAppId: 'cli_bot_a' },
      { id: 'skip-running', name: 'Running Job', schedule: '0 9 * * *', parsed: { kind: 'cron', display: '0 9 * * *' }, enabled: true, lastStatus: 'running', larkAppId: 'cli_bot_a' },
      { id: 'skip-once', name: 'Done Once', schedule: '2026-01-01T00:00Z', parsed: { kind: 'once', display: 'once' }, enabled: false, disabledReason: 'once_completed', larkAppId: 'cli_bot_a' },
      { id: 'skip-uncertain', name: 'Uncertain Job', schedule: '0 9 * * *', parsed: { kind: 'cron', display: '0 9 * * *' }, enabled: true, lastError: 'wecom_schedule_delivery_uncertain', larkAppId: 'cli_bot_a' },
    ], 'Asia/Shanghai');

    await act(async () => { renderer = TestRenderer.create(createElement(SchedulesPage)); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const root = renderer!.root;
    act(() => root.findByProps({ 'data-action': 'select-all-visible' }).props.onClick());

    const runBtn = root.findByProps({ 'data-batch-op': 'run' });
    expect(runBtn.props.disabled).toBe(false);
    expect(textOf(runBtn)).toContain('4');

    // Cancelling confirm must not fire any /run request
    vi.mocked(confirm).mockResolvedValueOnce(false);
    await act(async () => { await runBtn.props.onClick(); });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(confirm).mock.calls[0]![0]?.message ?? '')).toContain('4');
    expect(String(vi.mocked(confirm).mock.calls[0]![0]?.message ?? '')).toContain('3');
    expect(runUrls).toEqual([]);

    // Confirming fires only the 4 runnable tasks with concurrency <= 3
    vi.mocked(confirm).mockResolvedValueOnce(true);
    await act(async () => {
      runBtn.props.onClick();
      await new Promise(resolve => setTimeout(resolve, 100));
    });

    expect(runUrls.sort()).toEqual([
      '/api/schedules/run-1/run',
      '/api/schedules/run-2/run',
      '/api/schedules/run-3/run',
      '/api/schedules/run-4/run',
    ]);
    expect(peakInFlight).toBeGreaterThan(1);
  });

  it('revalidates a one-shot row that completes while its batch confirmation is pending', async () => {
    const once = {
      id: 'once-during-confirm',
      name: 'One-shot',
      schedule: '2027-01-01T00:00:00.000Z',
      parsed: { kind: 'once' as const, runAt: '2027-01-01T00:00:00.000Z', display: 'once' },
      enabled: true,
      nextRunAt: '2027-01-01T00:00:00.000Z',
      lastStatus: 'ok' as const,
      larkAppId: 'cli_bot_a',
    };
    store.replaceSnapshot([], [once], 'Asia/Shanghai');
    await act(async () => { renderer = TestRenderer.create(createElement(SchedulesPage)); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const root = renderer!.root;
    act(() => root.findByProps({ 'data-action': 'select-all-visible' }).props.onClick());

    let accept!: (value: boolean) => void;
    vi.mocked(confirm).mockImplementationOnce(() => new Promise<boolean>(resolve => { accept = resolve; }));
    act(() => { root.findByProps({ 'data-batch-op': 'run' }).props.onClick(); });
    expect(vi.mocked(confirm)).toHaveBeenCalledTimes(1);
    expect(root.findByProps({ 'data-batch-op': 'run' }).props.disabled).toBe(true);

    act(() => store.replaceSnapshot([], [{
      ...once,
      enabled: false,
      disabledReason: 'once_completed',
      nextRunAt: undefined,
      lastRunAt: '2026-12-30T00:00:00.000Z',
      lastStatus: 'ok' as const,
    }], 'Asia/Shanghai'));
    await act(async () => {
      accept(true);
      await Promise.resolve();
      await Promise.resolve();
    });

    const runUrls = fetchMock.mock.calls.map(([url]) => String(url)).filter(url => url.endsWith('/run'));
    expect(runUrls).toEqual([]);
    // Revalidation can reject every target; it must still release the operation lock.
    expect(root.findByProps({ 'data-batch-op': 'delete' }).props.disabled).toBe(false);
  });

  it('keeps overlapping manual runs pending independently and blocks a batch containing the same task', async () => {
    const rows = ['alpha', 'beta', 'gamma'].map(id => ({
      id, name: id, schedule: '0 9 * * *', parsed: { kind: 'cron' as const, display: 'daily' },
      enabled: true, lastStatus: 'ok' as const, larkAppId: 'cli_bot_a',
    }));
    store.replaceSnapshot([], rows, 'Asia/Shanghai');
    let now = 0;
    vi.stubGlobal('performance', { now: () => now });
    const runs: string[] = [];
    const replies: Array<(response: Response) => void> = [];
    vi.stubGlobal('fetch', async (url: string) => {
      if (!url.endsWith('/run')) return fetchMock(url);
      runs.push(url);
      return new Promise<Response>(resolve => replies.push(resolve));
    });
    await act(async () => { renderer = TestRenderer.create(createElement(SchedulesPage)); });
    const root = renderer!.root;
    const row = (id: string) => root.findAllByProps({ 'data-id': id })[0]!;
    const run = (id: string) => row(id).findByProps({ 'data-op': 'run' });
    const batch = () => root.findByProps({ 'data-batch-op': 'run' });
    act(() => root.findByProps({ 'data-action': 'select-all-visible' }).props.onClick());

    act(() => {
      run('alpha').props.onClick();
      run('beta').props.onClick();
    });
    expect(run('alpha').props.disabled).toBe(true);
    expect(run('beta').props.disabled).toBe(true);
    expect(run('gamma').props.disabled).toBe(false);
    expect(batch().props.disabled).toBe(true);
    // A late activation may reach the handler even with the button disabled.
    await act(async () => {
      run('alpha').props.onClick();
      batch().props.onClick();
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(runs).toEqual(['/api/schedules/alpha/run', '/api/schedules/beta/run']);

    now += 60_000;
    await act(async () => { replies[0]!(Response.json({ ok: false })); });
    expect(run('alpha').props.disabled).toBe(false);
    expect(run('beta').props.disabled).toBe(true);
    expect(batch().props.disabled).toBe(true);
    await act(async () => { replies[1]!(Response.json({ ok: true })); });
    expect(batch().props.disabled).toBe(false);
    await act(async () => {
      batch().props.onClick();
      // The inverse race must be guarded before the confirmation is resolved.
      run('alpha').props.onClick();
    });
    expect(runs.slice(2).sort()).toEqual([
      '/api/schedules/alpha/run', '/api/schedules/beta/run', '/api/schedules/gamma/run',
    ]);
    await act(async () => { for (const reply of replies.slice(2)) reply(Response.json({ ok: true })); });
  });

  it('claims a batch before confirmation and releases it after completion', async () => {
    store.replaceSnapshot([], [
      { id: 'double-1', name: 'One', schedule: '0 9 * * *', parsed: { kind: 'cron', display: '0 9 * * *' }, enabled: true, lastStatus: 'ok', larkAppId: 'cli_bot_a' },
      { id: 'double-2', name: 'Two', schedule: '0 10 * * *', parsed: { kind: 'cron', display: '0 10 * * *' }, enabled: true, lastStatus: 'ok', larkAppId: 'cli_bot_a' },
    ], 'Asia/Shanghai');
    await act(async () => { renderer = TestRenderer.create(createElement(SchedulesPage)); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const root = renderer!.root;
    act(() => root.findByProps({ 'data-action': 'select-all-visible' }).props.onClick());

    let accept!: (value: boolean) => void;
    vi.mocked(confirm).mockImplementationOnce(() => new Promise<boolean>(resolve => { accept = resolve; }));
    act(() => {
      const run = root.findByProps({ 'data-batch-op': 'run' });
      run.props.onClick();
      run.props.onClick();
    });
    expect(vi.mocked(confirm)).toHaveBeenCalledTimes(1);
    await act(async () => {
      accept(true);
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    const runUrls = () => fetchMock.mock.calls.map(([url]) => String(url)).filter(url => url.endsWith('/run'));
    expect(runUrls().sort()).toEqual(['/api/schedules/double-1/run', '/api/schedules/double-2/run']);

    // Completion releases the synchronous claim, so a deliberate new batch still works.
    act(() => root.findByProps({ 'data-action': 'select-all-visible' }).props.onClick());
    await act(async () => {
      root.findByProps({ 'data-batch-op': 'run' }).props.onClick();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(runUrls()).toHaveLength(4);
  });

  it('rechecks a queued concurrency worker before starting its request', async () => {
    const once = {
      id: 'wave-once', name: 'Once', schedule: '2027-01-01T00:00:00.000Z',
      parsed: { kind: 'once' as const, runAt: '2027-01-01T00:00:00.000Z', display: 'once' },
      enabled: true, nextRunAt: '2027-01-01T00:00:00.000Z', lastStatus: 'ok' as const, larkAppId: 'cli_bot_a',
    };
    const rows = [
      { id: 'wave-1', name: 'One', schedule: '0 9 * * *', parsed: { kind: 'cron' as const, display: '0 9 * * *' }, enabled: true, lastStatus: 'ok' as const, larkAppId: 'cli_bot_a' },
      { id: 'wave-2', name: 'Two', schedule: '0 10 * * *', parsed: { kind: 'cron' as const, display: '0 10 * * *' }, enabled: true, lastStatus: 'ok' as const, larkAppId: 'cli_bot_a' },
      { id: 'wave-3', name: 'Three', schedule: '0 11 * * *', parsed: { kind: 'cron' as const, display: '0 11 * * *' }, enabled: true, lastStatus: 'ok' as const, larkAppId: 'cli_bot_a' },
      once,
    ];
    const runUrls: string[] = [];
    const releases = new Map<string, () => void>();
    fetchMock = vi.fn(async (input: string) => {
      const url = String(input);
      if (url === '/api/bots') return new Response(JSON.stringify({ bots: BOTS }));
      if (url.includes('/logs')) return new Response(JSON.stringify({ logs: [], total: 0 }));
      if (url.endsWith('/run')) {
        runUrls.push(url);
        if (url.includes('wave-once')) return new Response(JSON.stringify({ ok: true }));
        return new Promise<Response>(resolve => {
          releases.set(url, () => resolve(new Response(JSON.stringify({ ok: true }))));
        });
      }
      return new Response(JSON.stringify({ ok: true }));
    });
    vi.stubGlobal('fetch', fetchMock);
    store.replaceSnapshot([], rows, 'Asia/Shanghai');
    await act(async () => { renderer = TestRenderer.create(createElement(SchedulesPage)); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const root = renderer!.root;
    act(() => root.findByProps({ 'data-action': 'select-all-visible' }).props.onClick());
    await act(async () => {
      root.findByProps({ 'data-batch-op': 'run' }).props.onClick();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(runUrls).toEqual(['/api/schedules/wave-1/run', '/api/schedules/wave-2/run', '/api/schedules/wave-3/run']);

    act(() => store.replaceSnapshot([], rows.map(row => row.id === once.id ? {
      ...once,
      enabled: false,
      disabledReason: 'once_completed',
      nextRunAt: undefined,
      lastRunAt: '2026-12-30T00:00:00.000Z',
    } : row), 'Asia/Shanghai'));
    await act(async () => {
      releases.get('/api/schedules/wave-1/run')!();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const observedBeforeCleanup = [...runUrls];
    for (const release of releases.values()) release();
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(observedBeforeCleanup).toEqual(['/api/schedules/wave-1/run', '/api/schedules/wave-2/run', '/api/schedules/wave-3/run']);
    expect(runUrls).toEqual(observedBeforeCleanup);
  });

  it('does not keep an unconfirmed run selected for one-click retry after it settles', async () => {
    const row = {
      id: 'lost-receipt', name: 'Lost receipt', schedule: '0 9 * * *',
      parsed: { kind: 'cron' as const, display: '0 9 * * *' }, enabled: true,
      lastStatus: 'ok' as const, larkAppId: 'cli_bot_a',
    };
    const runUrls: string[] = [];
    fetchMock = vi.fn(async (input: string) => {
      const url = String(input);
      if (url === '/api/bots') return new Response(JSON.stringify({ bots: BOTS }));
      if (url.includes('/logs')) return new Response(JSON.stringify({ logs: [], total: 0 }));
      if (url.endsWith('/run')) {
        runUrls.push(url);
        return new Response(JSON.stringify({}));
      }
      return new Response(JSON.stringify({ ok: true }));
    });
    vi.stubGlobal('fetch', fetchMock);
    store.replaceSnapshot([], [row], 'Asia/Shanghai');
    await act(async () => { renderer = TestRenderer.create(createElement(SchedulesPage)); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const root = renderer!.root;
    act(() => root.findByProps({ 'data-action': 'select-all-visible' }).props.onClick());
    await act(async () => {
      root.findByProps({ 'data-batch-op': 'run' }).props.onClick();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(runUrls).toEqual(['/api/schedules/lost-receipt/run']);

    // The mutation actually succeeded despite its lost response. The new live
    // state must not leave the old batch row armed for an immediate retry.
    act(() => store.replaceSnapshot([], [{
      ...row,
      lastRunAt: '2026-12-30T00:00:00.000Z',
      lastRunId: 'run-that-actually-succeeded',
      lastStatus: 'ok' as const,
    }], 'Asia/Shanghai'));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(root.findAllByProps({ className: 'schedules-batch-bar' })).toHaveLength(0);
    expect(root.findAllByProps({ 'data-batch-op': 'run' })).toHaveLength(0);
  });

  it('renders new toolbar and batch controls in English without Chinese chrome when locale is en', async () => {
    setTestLocale('en');
    store.replaceSnapshot([], [
      { id: 'en-1', name: 'Deploy Canary', schedule: '0 9 * * 1-5', parsed: { kind: 'cron', display: '0 9 * * 1-5' }, enabled: true, lastStatus: 'ok', larkAppId: 'cli_bot_a' },
      { id: 'en-2', name: 'Nightly Backup', schedule: 'every 15m', parsed: { kind: 'interval', display: 'every 15m' }, enabled: true, lastStatus: 'ok', larkAppId: 'cli_bot_a' },
    ], 'Asia/Shanghai');

    await act(async () => { renderer = TestRenderer.create(createElement(SchedulesPage)); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const root = renderer!.root;
    const selectAllBtn = root.findByProps({ 'data-action': 'select-all-visible' });
    expect(selectAllBtn.props['aria-pressed']).toBe(false);
    act(() => selectAllBtn.props.onClick());

    act(() => root.findByProps({ name: 'q' }).props.onChange({ currentTarget: { value: 'Deploy Canary' } }));
    const batchBarText = textOf(root.findByProps({ className: 'schedules-batch-bar' }));
    expect(root.findByProps({ 'data-batch-op': 'run' }).props.disabled).toBe(false);
    expect(root.findAllByProps({ 'data-batch-hidden-warning': '' })).toHaveLength(1);
    expect(root.findByProps({ 'data-batch-op': 'keep-visible' }).props.disabled).toBe(false);
    expect(batchBarText).not.toMatch(/[\u4e00-\u9fff]/);
  });
});
