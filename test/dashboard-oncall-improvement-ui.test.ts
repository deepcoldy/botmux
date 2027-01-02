import { createElement } from 'react';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import { OncallImprovementSection, sameOncallImprovementConfig, WorkingDirSection } from '../src/dashboard/web/bot-defaults-page.js';
import { t } from '../src/dashboard/web/ui.js';
import { BotProfileRequestContext } from '../src/dashboard/web/wecom-bot-config.js';
import { TraceViewer, TraceSettings } from '../src/dashboard/web/oncall-traces.js';
import { DropdownField } from '../src/dashboard/web/field-controls.js';
import { OncallWorkbench, type OncallReviewPanel } from '../src/dashboard/web/oncall-workbench.js';
import { __testOnly_resetGroupsSnapshotCache } from '../src/dashboard/web/groups-api.js';
import type { TraceRow } from '../src/services/oncall-trace-view.js';
import type { AuthorizationDiagnostics } from '../src/services/oncall-improvement/authorization-diagnostics.js';
import type { OncallSelfImprovementConfig } from '../src/services/oncall-improvement/policy.js';

const bot = { larkAppId: 'cli_fixture', cliId: 'codex', botName: 'Fixture', defaultOncall: { enabled: true, workingDir: '/tmp' } } as Parameters<typeof OncallImprovementSection>[0]['bot'];
const expansionBot = { ...bot, oncallSelfImprovement: {
  enabled: false, time: '18:00', timezone: 'UTC', analyzer: { kind: 'isolated-cli' as const }, teamRole: true,
  skillPaths: [], playbookSkillName: 'oncall-playbook', expansion: { kind: 'all' as const },
} };

let mounted: TestRenderer.ReactTestRenderer | undefined;
afterEach(async () => {
  if (mounted) await act(async () => mounted?.unmount());
  mounted = undefined;
  __testOnly_resetGroupsSnapshotCache();
  vi.unstubAllGlobals();
});

it('loads groups on demand and binds only the chosen bot and chat after confirmation', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const refreshBot = vi.fn();
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') return Response.json({ ok: true });
    const member = { larkAppId: bot.larkAppId, inChat: true };
    return Response.json({ chats: [
      { chatId: 'oc_other', memberBots: [{ ...member, larkAppId: 'cli_other' }] },
      { chatId: 'oc_left', memberBots: [{ ...member, inChat: false }] },
      { chatId: 'oc_session', sessionGroup: true, memberBots: [member] },
      { chatId: 'oc_selected', memberBots: [{ ...member, oncallChat: url.includes('refresh') ? { workingDir: '/tmp' } : null }] },
    ] });
  });
  vi.stubGlobal('fetch', fetcher);
  const review: OncallReviewPanel = {
    view: null, editor: null, history: null, run: vi.fn(), pendingCount: 0, notice: '', busy: false, running: false, runNotice: '', accessNeeded: false, accessReason: '',
    loading: false, runReason: 'disabled', saved: null, schedule: '', preview: vi.fn(), firstPage: vi.fn(), proposalLabel: vi.fn(),
  };
  await act(async () => { mounted = TestRenderer.create(createElement(OncallWorkbench, {
    bot, review, active: true, refreshBot, filtering: false, onClear: vi.fn(), onAdjustDirectory: vi.fn(), children: () => null,
  })); });
  const root = mounted!.root;
  expect(fetcher).not.toHaveBeenCalled();
  await act(async () => root.findByProps({ 'data-oncall-page': 'groups' }).props.onClick());
  const choices = root.findAllByProps({ className: 'oc-row' });
  expect(choices).toHaveLength(1);
  await act(async () => choices[0].props.onClick());
  expect(fetcher).toHaveBeenCalledTimes(1);
  const dialog = root.findByType('dialog');
  expect(dialog.findByType('input').props.value).toBe('/tmp');
  await act(async () => dialog.findByProps({ className: 'btn-sm btn-primary' }).props.onClick());
  expect(fetcher).toHaveBeenCalledWith('/api/groups/oc_selected/oncall/cli_fixture',
    expect.objectContaining({ method: 'PUT', body: JSON.stringify({ workingDir: '/tmp' }) }));
  expect(refreshBot).toHaveBeenCalledTimes(1);
  expect(root.findAllByType('dialog')).toHaveLength(0);
  expect(fetcher).toHaveBeenCalledWith('/api/groups?refresh=1');
});

it('falls back for prototype-key run states instead of indexing Object.prototype', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const collectText = (node: unknown, out: string[] = []): string[] => {
    if (typeof node === 'string' || typeof node === 'number') out.push(String(node));
    if (Array.isArray(node)) node.forEach(child => collectText(child, out));
    else if (node && typeof node === 'object' && 'children' in (node as Record<string, unknown>)) {
      collectText((node as { children: unknown }).children, out);
    }
    return out;
  };
  for (const state of ['constructor', '__proto__', 'future_state']) {
    const review: OncallReviewPanel = {
      view: { proposals: [], run: { id: 'run-1', state, startedAt: 1796731900000 } } as OncallReviewPanel['view'],
      editor: null, history: null, run: vi.fn(), pendingCount: 0, notice: '', busy: false, running: false, runNotice: '',
      accessNeeded: false, accessReason: '', loading: false, runReason: 'disabled', saved: null, schedule: '',
      preview: vi.fn(), firstPage: vi.fn(), proposalLabel: vi.fn(),
    };
    let renderer: TestRenderer.ReactTestRenderer | undefined;
    await act(async () => {
      renderer = TestRenderer.create(createElement(OncallWorkbench, {
        bot, review, active: true, refreshBot: vi.fn(), filtering: false, onClear: vi.fn(), onAdjustDirectory: vi.fn(), children: () => null,
      }));
    });
    expect(() => collectText(renderer!.toJSON())).not.toThrow();
    const text = collectText(renderer!.toJSON()).join('');
    expect(text).toContain(t('botDefaults.oncallImproveRunResult', { state }));
    await act(async () => renderer?.unmount());
  }
});

it('keeps the trace tab independent of self-improvement authorization', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const value = { ...bot, oncallChatCount: 1, defaultOncall: { ...bot.defaultOncall!, traceDir: '/fixture' } };
  const review: OncallReviewPanel = {
    view: null, editor: null, history: null, run: vi.fn(), pendingCount: 0, notice: '', busy: false, running: false, runNotice: '',
    accessNeeded: true, accessReason: 'Missing review authorization', loading: false, runReason: 'Owner required',
    saved: null, schedule: '', preview: vi.fn(), firstPage: vi.fn(), proposalLabel: vi.fn(),
  };
  const fetcher = vi.fn(async () => Response.json({ error: 'owner_required' }, { status: 403 }));
  vi.stubGlobal('fetch', fetcher);
  const render = (panel: OncallReviewPanel) => createElement(OncallWorkbench, {
    bot: value, review: panel, active: true, filtering: false, onClear: vi.fn(), onAdjustDirectory: vi.fn(),
    children: page => page === 'traces' && createElement(TraceViewer, {
      bot: value, active: true, expand: false, children: () => null,
    }),
  });
  await act(async () => { mounted = TestRenderer.create(render(review)); });
  const root = mounted!.root;
  const configure = () => root.findAllByType('button').filter(button => button.children.includes(t('oncallBoard.configure')));
  expect(configure()).toHaveLength(1);
  await act(async () => root.findByProps({ 'data-oncall-page': 'traces' }).props.onClick());
  expect(configure()).toHaveLength(0);
  expect(root.findByProps({ role: 'alert' }).children).toEqual([t('ocTrace.owner')]);
  expect(fetcher).toHaveBeenCalledTimes(1);
  await act(async () => mounted!.update(render({ ...review, accessNeeded: false, runReason: '' })));
  expect(root.findByProps({ 'data-action': 'oncall-run' }).props.disabled).toBe(false);
});

it('shows the trace field only in Oncall mode and saves the generated sibling directory', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const initial = { ...bot, defaultWorkingDir: '/repos/project/', defaultOncall: { enabled: false, traceDir: '~/stored' } };
  const request = vi.fn(async (_method: string, _url: string, body: { workingDir: string; traceDir: string }) => ({
    ok: true, status: 200,
    body: { ok: true, defaultWorkingDir: null, defaultOncall: { enabled: true, workingDir: body.workingDir, traceDir: body.traceDir } },
  }));
  const patchBot = vi.fn();
  const form = (value: typeof initial) => createElement(BotProfileRequestContext.Provider, { value: request as any },
    createElement(WorkingDirSection, { bot: value, patchBot, putCardPref: vi.fn(), capabilities: { autoStart: false } as any }));
  await act(async () => { mounted = TestRenderer.create(form(initial)); });
  const root = mounted!.root;
  const selectMode = (mode: string) => act(async () => root.findByProps({ 'data-value': mode, role: 'radio' }).props.onClick());
  const trace = () => root.findByProps({ 'data-input': 'oncallTraceDir' });
  const suggest = () => root.findByProps({ 'data-action': 'suggest-oncall-trace-dir' });
  const workingDir = () => root.findByProps({ 'data-input': 'workingDir' });
  expect(root.findAllByProps({ 'data-input': 'oncallTraceDir' })).toHaveLength(0);
  await selectMode('oncall');
  expect(trace().props.value).toBe('~/stored');
  await act(async () => workingDir().props.onChange({ currentTarget: { value: '' } }));
  expect(suggest().props.disabled).toBe(true);
  await act(async () => workingDir().props.onChange({ currentTarget: { value: '/repos/project/' } }));
  await act(async () => suggest().props.onClick());
  expect(trace().props.value).toBe('/repos/project-oncall-trace');
  await selectMode('off');
  expect(root.findAllByProps({ 'data-input': 'oncallTraceDir' })).toHaveLength(0);
  await selectMode('oncall');
  await act(async () => root.findByProps({ 'data-action': 'save-working-dir' }).props.onClick());
  expect(request).toHaveBeenCalledWith('PUT', '/api/bots/cli_fixture/working-dir-mode', expect.objectContaining({
    mode: 'oncall', traceDir: '/repos/project-oncall-trace', createTraceDir: true,
  }));
  expect(patchBot).toHaveBeenCalledWith('cli_fixture', expect.objectContaining({
    defaultOncall: { enabled: true, workingDir: '/repos/project/', traceDir: '/repos/project-oncall-trace' },
  }));

  await act(async () => mounted!.update(form({ ...initial, defaultOncall: { enabled: true, traceDir: '~/updated' } })));
  expect(trace().props.value).toBe('~/updated');
});

async function mountGeneralTraces(settings?: typeof bot.defaultOncall) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const saved = vi.fn();
  const value = { ...bot, defaultOncall: settings };
  const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method !== 'PUT') return Response.json({ rows: traceRows(1), bytes: 0 });
    const body = JSON.parse(String(init.body));
    return Response.json({ ok: true, defaultOncall: { enabled: false, workingDir: '', ...body } });
  });
  vi.stubGlobal('fetch', fetcher);
  await act(async () => { mounted = TestRenderer.create(createElement(TraceViewer, {
    bot: value, active: true, expand: false,
    children: () => createElement(TraceSettings, { bot: value, saved }),
  })); });
  const root = mounted!.root;
  const input = (name: string) => root.findByProps({ 'data-input': name });
  const choose = (name: string, val: string) => act(async () => {
    root.findAllByType(DropdownField).find(field => field.props.dataInput === name)!.props.onChange(val);
  });
  const change = (name: string, value: string | boolean) => act(async () => {
    const target = typeof value === 'boolean' ? { checked: value } : { value };
    input(name).props.onChange({ target, currentTarget: target });
  });
  const click = (action: string) => act(async () => root.findByProps({ 'data-action': action }).props.onClick());
  const submitted = () => JSON.parse(String(fetcher.mock.calls.at(-1)![1]?.body));
  return { root, saved, fetcher, input, choose, change, click, submitted, value };
}

it('lets a bot without Oncall configure trace recording directly and restore the suggested group rule', async () => {
  const { root, saved, fetcher, input, change, click, submitted } = await mountGeneralTraces();
  expect(root.findByProps({ 'data-oc-record-settings': 'panel' }).props.hidden).toBe(false);
  expect(input('traceEnabled').props.checked).toBe(false);
  await act(async () => root.findByProps({ 'data-trace-tab': 'records' }).props.onClick());
  expect(root.findByProps({ 'data-oc-record-settings': 'panel' }).props.hidden).toBe(true);
  await act(async () => root.findByProps({ className: 'oc-blank' }).findByType('button').props.onClick());
  expect(root.findByProps({ 'data-oc-record-settings': 'panel' }).props.hidden).toBe(false);
  await change('traceEnabled', true);
  const suggested = 'oncall|p0|p1|告警|报警|值班|故障|应急|incident';
  expect(input('oncallTraceScope').props.value).toBe('group_regex');
  expect(input('oncallTraceGroupRegex').props.value).toBe(suggested);
  expect(input('oncallTraceIncludePrivate').props.checked).toBe(false);
  await change('oncallTraceGroupRegex', '^test');
  await click('reset-trace-group-regex');
  expect(input('oncallTraceGroupRegex').props.value).toBe(suggested);
  await change('oncallTraceDir', ' /traces ');
  expect(fetcher).not.toHaveBeenCalled();
  await click('save-traces');
  expect(fetcher).toHaveBeenCalledWith('/api/bots/cli_fixture/oncall-self-improvement/traces', expect.objectContaining({ method: 'PUT' }));
  expect(submitted()).toEqual({ traceDir: '/traces', days: 0, confirmExpiry: false,
    traceScope: 'group_regex', traceIncludePrivate: false, traceGroupNameRegexEnabled: true, traceGroupNameRegex: suggested });
  expect(saved).toHaveBeenCalledWith(expect.objectContaining({ enabled: false, traceDir: '/traces' }));
});

it('blocks empty, malformed and oversized rules locally and explains server-side safety rejections', async () => {
  const { root, saved, fetcher, input, change, click, submitted } = await mountGeneralTraces({ enabled: false });
  await change('traceEnabled', true);
  for (const pattern of ['   ', '[', 'x'.repeat(257)]) {
    await change('oncallTraceGroupRegex', pattern);
    expect(input('oncallTraceGroupRegex').props['aria-invalid']).toBe(true);
    expect(root.findByProps({ role: 'alert' }).children).toEqual([t('ocTrace.groupRegexInvalid')]);
    expect(root.findByProps({ 'data-action': 'save-traces' }).props.disabled).toBe(true);
    await click('save-traces');
  }
  expect(fetcher).not.toHaveBeenCalled();
  await change('oncallTraceGroupRegex', '(x+)+');
  fetcher.mockResolvedValueOnce(Response.json({ error: 'invalid_trace_group_regex' }, { status: 400 }));
  await click('save-traces');
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(root.findByProps({ role: 'alert' }).children).toEqual([t('ocTrace.groupRegexInvalid')]);
  expect(saved).not.toHaveBeenCalled();
  await change('oncallTraceGroupRegex', '  ^incident  ');
  expect(root.findByProps({ role: 'alert' }).children).toEqual([]);
  await click('save-traces');
  expect(submitted().traceGroupNameRegex).toBe('^incident');
  expect(saved).toHaveBeenCalledTimes(1);
});

it('reads matching group traces without Oncall, hides prompt editing and preserves the saved rule on stop', async () => {
  const { root, fetcher, change, click, submitted } = await mountGeneralTraces({
    enabled: false, traceDir: '/traces', traceGroupNameRegexEnabled: true, traceGroupNameRegex: '^incident',
  });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(root.findAllByProps({ className: 'oc-session' })).toHaveLength(1);
  await act(async () => root.findByProps({ 'data-trace-tab': 'settings' }).props.onClick());
  expect(root.findAllByProps({ className: 'oc-prompts' })).toHaveLength(0);
  await change('oncallTraceGroupRegex', '[');
  await change('traceEnabled', false);
  await click('save-traces');
  expect(submitted().traceDir).toBe('');
  expect(submitted()).not.toHaveProperty('traceGroupNameRegex');
  expect(submitted()).not.toHaveProperty('traceGroupNameRegexEnabled');
  expect(submitted()).not.toHaveProperty('traceScope');
  expect(submitted()).not.toHaveProperty('traceIncludePrivate');
});

it('does not read dormant non-Oncall directories and saves a regex-only opt-in with the retained pattern', async () => {
  const { root, fetcher, input, choose, change, click, submitted } = await mountGeneralTraces({
    enabled: false, traceDir: '/traces', traceGroupNameRegexEnabled: false, traceGroupNameRegex: '^incident',
  });
  expect(fetcher).not.toHaveBeenCalled();
  expect(input('oncallTraceScope').props.value).toBe('oncall_only');
  expect(root.findAllByProps({ 'data-input': 'oncallTraceIncludePrivate' })).toHaveLength(0);
  await choose('oncallTraceScope', 'group_regex');
  expect(input('oncallTraceGroupRegex').props.value).toBe('^incident');
  await change('oncallTraceIncludePrivate', true);
  await click('save-traces');
  expect(submitted()).toMatchObject({
    traceDir: '/traces', traceScope: 'group_regex', traceIncludePrivate: true,
    traceGroupNameRegexEnabled: true, traceGroupNameRegex: '^incident',
  });
  await choose('oncallTraceScope', 'all_chats');
  expect(root.findAllByProps({ 'data-input': 'oncallTraceGroupRegex' })).toHaveLength(0);
  await click('save-traces');
  expect(submitted()).toMatchObject({
    traceDir: '/traces', traceScope: 'all_chats', traceIncludePrivate: true, traceGroupNameRegexEnabled: false,
  });
});

it('requires scope/private acknowledgement instead of accepting an old daemon 200 response', async () => {
  const { root, fetcher, saved, choose, change, click } = await mountGeneralTraces({
    enabled: false, traceDir: '/traces', traceGroupNameRegexEnabled: true, traceGroupNameRegex: '^incident',
  });
  await choose('oncallTraceScope', 'all_chats');
  await change('oncallTraceIncludePrivate', true);
  let modern = false;
  fetcher.mockImplementation(async (_url: string, init?: RequestInit) => {
    if (init?.method !== 'PUT') return Response.json({ rows: [], bytes: 0 });
    const body = JSON.parse(String(init.body));
    return Response.json({
      ok: true,
      defaultOncall: {
        enabled: false, workingDir: '', traceDir: '/traces',
        traceGroupNameRegexEnabled: true, traceGroupNameRegex: '^incident',
        ...(modern ? { traceScope: body.traceScope, traceIncludePrivate: body.traceIncludePrivate } : {}),
      },
    });
  });
  await click('save-traces');
  expect(saved).not.toHaveBeenCalled();
  expect(root.findByProps({ role: 'alert' }).children.join(''))
    .toBe(t('botDefaults.oncallTraceScopeUnconfirmed'));
  modern = true;
  await click('save-traces');
  expect(saved).toHaveBeenCalledTimes(1);
  expect(saved.mock.calls[0]![0]).toMatchObject({ traceScope: 'all_chats', traceIncludePrivate: true });
});

it('does not re-expand private capture from a stale snapshot on an unrelated save', async () => {
  const { fetcher, saved, change, click, submitted, value } = await mountGeneralTraces({
    enabled: false, traceDir: '/traces', traceScope: 'all_chats', traceIncludePrivate: true,
    traceGroupNameRegexEnabled: false, traceGroupNameRegex: '^ops',
  });
  fetcher.mockImplementation(async (_url: string, init?: RequestInit) => {
    if (init?.method !== 'PUT') return Response.json({ rows: [], bytes: 0 });
    return Response.json({
      ok: true, traceBytedcli: true,
      defaultOncall: {
        enabled: false, workingDir: '', traceDir: '/traces',
        traceScope: 'group_regex', traceGroupNameRegexEnabled: true, traceGroupNameRegex: '^ops',
      },
    });
  });
  // Another client has already narrowed the shared bot object after this page mounted.
  value.defaultOncall = {
    enabled: false, workingDir: '', traceDir: '/traces',
    traceScope: 'group_regex', traceGroupNameRegexEnabled: true, traceGroupNameRegex: '^ops',
  };
  await change('oncallTraceBytedcli', true);
  await click('save-traces');
  expect(submitted()).toMatchObject({ traceBytedcli: true });
  for (const key of ['traceScope', 'traceIncludePrivate', 'traceGroupNameRegexEnabled', 'traceGroupNameRegex']) {
    expect(submitted()).not.toHaveProperty(key);
  }
  expect(saved).toHaveBeenCalledTimes(1);
  expect(saved.mock.calls[0]![0]).toMatchObject({ traceScope: 'group_regex' });
  expect(saved.mock.calls[0]![0]).not.toHaveProperty('traceIncludePrivate');
});

it('requires explicit repair of an enabled rule missing its pattern before reading a non-Oncall directory', async () => {
  const { fetcher, input, click, submitted } = await mountGeneralTraces({
    enabled: false, traceDir: '/traces', traceGroupNameRegexEnabled: true,
  });
  expect(input('oncallTraceGroupRegex').props['aria-invalid']).toBe(true);
  await click('reset-trace-group-regex');
  expect(fetcher).not.toHaveBeenCalled();
  await click('save-traces');
  expect(submitted().traceGroupNameRegex).toBe(input('oncallTraceGroupRegex').props.value);
  expect(submitted().traceGroupNameRegexEnabled).toBe(true);
});

it('edits recording in the trace list without resubmitting the bot working directory', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const settings = { enabled: true, workingDir: '/repo', traceDir: '/custom', traceScope: 'oncall_only' as const, traceIncludePrivate: false };
  const value = { ...bot, defaultOncall: settings };
  const saved = vi.fn();
  const fetcher = vi.fn(async (_url: string, init: RequestInit) => Response.json(init.method === 'PUT'
    ? { ok: true, traceBytedcli: true, defaultOncall: { ...settings, traceBytedcli: true, traceDir: '/repo-oncall-trace', traceScope: 'oncall_only', traceIncludePrivate: false } }
    : { ok: true, rows: [], bytes: 0 }));
  vi.stubGlobal('fetch', fetcher);
  await act(async () => { mounted = TestRenderer.create(createElement(TraceViewer, {
    bot: value, active: true, expand: false,
    children: () => createElement(TraceSettings, { bot: value, saved }),
  })); });
  const root = mounted!.root;
  expect(root.findByProps({ 'data-oc-record-settings': 'panel' }).props.hidden).toBe(true);
  await act(async () => root.findByProps({ 'data-trace-tab': 'settings' }).props.onClick());
  expect(root.findByProps({ 'data-oc-record-settings': 'panel' }).props.hidden).toBe(false);
  expect(root.findByProps({ 'data-input': 'oncallTraceDir' }).props.value).toBe('/custom');
  expect(root.findByProps({ 'data-input': 'oncallTraceScope' }).props.value).toBe('oncall_only');
  await act(async () => root.findByProps({ 'data-action': 'suggest-oncall-trace-dir' }).props.onClick());
  await act(async () => root.findByProps({ 'data-input': 'oncallTraceBytedcli' }).props.onChange({ currentTarget: { checked: true } }));
  await act(async () => root.findByProps({ 'data-action': 'save-traces' }).props.onClick());
  expect(fetcher).toHaveBeenCalledTimes(2);
  for (const [, init] of fetcher.mock.calls) expect(new Headers(init.headers).has('x-botmux-oncall-browser')).toBe(false);
  expect(fetcher.mock.calls[1][0]).toBe('/api/bots/cli_fixture/oncall-self-improvement/traces');
  expect(JSON.parse(String(fetcher.mock.calls[1][1].body))).toEqual({
    traceDir: '/repo-oncall-trace', days: 0, confirmExpiry: false, traceBytedcli: true,
  });
  expect(saved).toHaveBeenCalledWith(expect.objectContaining({ traceDir: '/repo-oncall-trace' }));
});

it('saves the thread follow-up opt-in as the normalized object and omits it when untouched', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const settings = { enabled: true, workingDir: '/repo', traceDir: '/custom', traceScope: 'oncall_only' as const, traceIncludePrivate: false };
  const value = { ...bot, defaultOncall: settings };
  const saved = vi.fn();
  const fetcher = vi.fn(async (_url: string, init: RequestInit) => Response.json(init.method === 'PUT'
    ? { ok: true, defaultOncall: { ...settings, traceThreadFollowup: JSON.parse(String(init.body)).traceThreadFollowup } }
    : { ok: true, rows: [], bytes: 0 }));
  vi.stubGlobal('fetch', fetcher);
  await act(async () => { mounted = TestRenderer.create(createElement(TraceViewer, {
    bot: value, active: true, expand: false,
    children: () => createElement(TraceSettings, { bot: value, saved }),
  })); });
  const root = mounted!.root;
  await act(async () => root.findByProps({ 'data-trace-tab': 'settings' }).props.onClick());
  await act(async () => root.findByProps({ 'data-action': 'suggest-oncall-trace-dir' }).props.onClick());
  // Untouched opt-in must not add the field to the request body.
  await act(async () => root.findByProps({ 'data-action': 'save-traces' }).props.onClick());
  let put = fetcher.mock.calls.find(([, init]) => init?.method === 'PUT')!;
  expect(JSON.parse(String(put[1].body)).traceThreadFollowup).toBeUndefined();
  await act(async () => root.findByProps({ 'data-input': 'traceThreadFollowupEnabled' }).props.onChange({ currentTarget: { checked: true } }));
  await act(async () => root.findByProps({ 'data-input': 'traceThreadFollowupDelay' }).props.onChange({ target: { value: '12' } }));
  await act(async () => root.findByProps({ 'data-action': 'save-traces' }).props.onClick());
  put = fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT').at(-1)!;
  expect(JSON.parse(String(put[1].body)).traceThreadFollowup)
    .toEqual({ enabled: true, delayHours: 12, maxMessages: 50, maxBytes: 131072 });
  await act(async () => root.findByProps({ 'data-input': 'traceChatFollowupEnabled' }).props.onChange({ currentTarget: { checked: true } }));
  await act(async () => root.findByProps({ 'data-action': 'save-traces' }).props.onClick());
  put = fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT').at(-1)!;
  const body = JSON.parse(String(put[1].body));
  expect(body.traceChatFollowup).toEqual({ enabled: true, delayHours: 24, maxMessages: 50, maxBytes: 131072 });
  expect(body.traceThreadFollowup).toEqual({ enabled: true, delayHours: 12, maxMessages: 50, maxBytes: 131072 });
  expect(saved).toHaveBeenCalled();
});

it('preserves byte limits from hand-edited settings until the KiB field itself changes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const settings = { enabled: true, workingDir: '/repo', traceDir: '/custom', traceScope: 'oncall_only' as const, traceIncludePrivate: false,
    traceThreadFollowup: { enabled: true, delayHours: 24, maxMessages: 50, maxBytes: 1500 },
    traceChatFollowup: { enabled: true, delayHours: 24, maxMessages: 50, maxBytes: 1900 } };
  const writes: Partial<typeof settings>[] = [];
  vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') writes.push(JSON.parse(String(init.body)));
    return Response.json({ ok: true, defaultOncall: settings });
  });
  await act(async () => { mounted = TestRenderer.create(createElement(TraceSettings, {
    bot: { ...bot, defaultOncall: settings }, saved: vi.fn(),
  })); });
  const root = mounted!.root;
  expect(root.findAllByProps({ 'data-action': 'save-traces' })).toHaveLength(0);
  const change = (name: string, value: string) => act(async () =>
    root.findByProps({ 'data-input': name }).props.onChange({ target: { value } }));
  const save = () => act(async () => root.findByProps({ 'data-action': 'save-traces' }).props.onClick());
  await change('traceChatFollowupDelay', '12');
  await save();
  expect(writes[0].traceThreadFollowup).toBeUndefined();
  expect(writes[0].traceChatFollowup).toEqual({ ...settings.traceChatFollowup, delayHours: 12 });
  await change('traceThreadFollowupKib', '1.5');
  await save();
  expect(writes).toHaveLength(1);
  await change('traceThreadFollowupKib', '1');
  await save();
  expect(writes[1].traceThreadFollowup?.maxBytes).toBe(1024);
});

it('validates follow-up ranges before saving and sends enabled:false to turn a persisted opt-in off', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const settings = { enabled: true, workingDir: '/repo', traceDir: '/custom', traceScope: 'oncall_only' as const, traceIncludePrivate: false,
    traceThreadFollowup: { enabled: true, delayHours: 24, maxMessages: 50, maxBytes: 131072 } };
  const value = { ...bot, defaultOncall: settings };
  const fetcher = vi.fn(async (_url: string, init: RequestInit) => Response.json(init.method === 'PUT'
    ? { ok: true, defaultOncall: settings } : { ok: true, rows: [], bytes: 0 }));
  vi.stubGlobal('fetch', fetcher);
  await act(async () => { mounted = TestRenderer.create(createElement(TraceViewer, {
    bot: value, active: true, expand: false,
    children: () => createElement(TraceSettings, { bot: value, saved: vi.fn() }),
  })); });
  const root = mounted!.root;
  await act(async () => root.findByProps({ 'data-trace-tab': 'settings' }).props.onClick());
  await act(async () => root.findByProps({ 'data-input': 'traceThreadFollowupDelay' }).props.onChange({ target: { value: '99' } }));
  await act(async () => root.findByProps({ 'data-action': 'save-traces' }).props.onClick());
  expect(root.findByProps({ role: 'alert' }).children.join('')).toContain(t('ocTrace.followup.invalid'));
  expect(fetcher.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  await act(async () => root.findByProps({ 'data-input': 'traceThreadFollowupEnabled' }).props.onChange({ currentTarget: { checked: false } }));
  await act(async () => root.findByProps({ 'data-action': 'save-traces' }).props.onClick());
  const put = fetcher.mock.calls.find(([, init]) => init?.method === 'PUT')!;
  expect(JSON.parse(String(put[1].body)).traceThreadFollowup).toEqual({ enabled: false });
});

async function mountTraceList(rows: TraceRow[], options?: Parameters<typeof TestRenderer.create>[1]) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const props = {
    bot: { ...bot, defaultOncall: { enabled: true, workingDir: '/repo', traceDir: '/traces' } },
    browser: '1'.repeat(32), active: true, expand: false, children: () => null,
  };
  const fetcher = vi.fn(async (url: string) => {
    const session = new URL(url, 'http://localhost').searchParams.get('session');
    return Response.json(session ? {
      row: rows.find(row => row.sessionId === session), path: '/traces', repos: [], skills: [], userSkills: [],
    } : { rows, bytes: 0 });
  });
  vi.stubGlobal('fetch', fetcher);
  await act(async () => { mounted = TestRenderer.create(createElement(TraceViewer, props), options); });
  const root = mounted!.root;
  const sessions = () => root.findAllByProps({ className: 'oc-session' });
  const status = () => root.findByProps({ className: 'oc-trace-page-status' });
  const arrow = (direction: 'prev' | 'next') => root.findByProps({ 'data-action': 'trace-page-' + direction });
  const pageButton = (page: number) => root.findByProps({ 'aria-label': t('ocTrace.pagination.page', { page }) });
  const choose = (dataInput: string, value: string) => act(async () => {
    root.findAllByType(DropdownField).find(field => field.props.dataInput === dataInput)!.props.onChange(value);
  });
  const click = (button: ReactTestInstance) => act(async () => button.props.onClick());
  function expectPage(page: number, from: number, to: number, total: number) {
    expect(pageButton(page).props['aria-current']).toBe('page');
    expect(status().children.join('')).toBe(t('ocTrace.pagination.summary', { from, to, total }));
    expect(sessions()).toHaveLength(to - from + 1);
  }
  return { root, props, fetcher, sessions, arrow, pageButton, choose, click, expectPage };
}

function traceRows(count: number): TraceRow[] {
  return Array.from({ length: count }, (_, i) => ({
    sessionId: 'trace-' + (i + 1), topic: 'Trace ' + (i + 1), chatId: 'oc_recent', chatName: 'Recent group',
    createdAt: new Date().toISOString(), turnCount: 1,
  }));
}

it('paginates traces locally with 20 rows by default and offers all three page sizes', async () => {
  const scrollIntoView = vi.fn();
  let top = 120;
  const list = await mountTraceList(traceRows(45), {
    createNodeMock: el => el.type === 'section' && el.props.className === 'oc-card oc-traces'
      ? { getBoundingClientRect: () => ({ top }), scrollIntoView } : null,
  });
  const { arrow, pageButton, choose, click, expectPage } = list;
  expect(list.root.findByType('nav').props['aria-label']).toBe(t('ocTrace.pagination.label'));
  expect(list.root.findByProps({ className: 'oc-trace-page-status' }).props['aria-live']).toBe('polite');
  const size = list.root.findAllByType(DropdownField).find(field => field.props.dataInput === 'tracePageSize')!;
  expect(size.props.options.map((option: { value: string }) => option.value)).toEqual(['10', '20', '50']);
  expect(size.props.value).toBe('20');
  expectPage(1, 1, 20, 45);
  expect(arrow('prev').props.disabled).toBe(true);
  await click(arrow('next'));
  expectPage(2, 21, 40, 45);
  expect(list.sessions()[0].findByType('strong').children).toEqual(['Trace 21']);
  expect(scrollIntoView).not.toHaveBeenCalled();
  top = 119;
  await click(pageButton(3));
  expectPage(3, 41, 45, 45);
  expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start' });
  expect(arrow('next').props.disabled).toBe(true);
  await click(arrow('prev'));
  expectPage(2, 21, 40, 45);
  await choose('tracePageSize', '10');
  expectPage(1, 1, 10, 45);
  expect(list.root.findAllByProps({ className: 'oc-page-btn oc-page-num' }).map(node => node.children[0])).toEqual(['1', '2', '3', '4', '5']);
  await click(pageButton(5));
  await choose('tracePageSize', '20');
  expectPage(1, 1, 20, 45);
  await click(arrow('next'));
  await choose('tracePageSize', '50');
  expectPage(1, 1, 45, 45);
  expect(arrow('prev').props.disabled).toBe(true);
  expect(arrow('next').props.disabled).toBe(true);
  expect(list.fetcher).toHaveBeenCalledTimes(1);
});

it('shows the endpoints, adjacent pages and ellipses in a long trace list', async () => {
  const { root, pageButton, choose, click, expectPage } = await mountTraceList(traceRows(81));
  const items = () => root.findByProps({ className: 'oc-trace-page-buttons' })
    .findAll(node => ['oc-page-btn oc-page-num', 'oc-page-ellipsis'].includes(node.props.className))
    .map(node => node.children[0]);
  await choose('tracePageSize', '10');
  expect(items()).toEqual(['1', '2', '…', '9']);
  await click(pageButton(2));
  await click(pageButton(3));
  await click(pageButton(4));
  await click(pageButton(5));
  expect(items()).toEqual(['1', '…', '4', '5', '6', '…', '9']);
  expectPage(5, 41, 50, 81);
  expect(root.findAllByProps({ className: 'oc-page-ellipsis', 'aria-hidden': 'true' })).toHaveLength(2);
  await click(pageButton(9));
  expect(items()).toEqual(['1', '…', '8', '9']);
  expectPage(9, 81, 81, 81);
});

it('resets trace pagination and dismisses the reader on filter and bot changes', async () => {
  const old = new Date(Date.now() - 45 * 86400000).toISOString();
  const rows = traceRows(91).map((row, i) => i < 50 ? row
    : { ...row, chatId: 'oc_old', chatName: 'Archive group', createdAt: old });
  const { root, props, sessions, arrow, choose, click, expectPage } = await mountTraceList(rows);
  await click(arrow('next'));
  await click(sessions()[0]);
  expect(root.findAllByType('dialog')).toHaveLength(1);
  await choose('traceGroup', 'oc_recent');
  expectPage(1, 1, 20, 50);
  expect(root.findAllByType('dialog')).toHaveLength(0);
  await click(arrow('next'));
  await click(sessions()[0]);
  await choose('traceTime', '7');
  expectPage(1, 1, 20, 50);
  expect(root.findAllByType('dialog')).toHaveLength(0);
  await choose('traceGroup', 'oc_old');
  expect(root.findAllByType('nav')).toHaveLength(0);
  const clear = root.findAllByType('button').find(node => node.children.includes(t('ocTrace.clear')))!;
  await click(clear);
  expectPage(1, 1, 20, 91);
  expect(root.findByProps({ 'data-input': 'traceGroup' }).props.value).toBe('');
  expect(root.findByProps({ 'data-input': 'traceTime' }).props.value).toBe('0');
  await click(arrow('next'));
  await click(sessions()[0]);
  await choose('tracePageSize', '10');
  expect(root.findAllByType('dialog')).toHaveLength(0);
  expectPage(1, 1, 10, 91);
  await click(arrow('next'));
  await click(sessions()[0]);
  await act(async () => mounted!.update(createElement(TraceViewer, {
    ...props, bot: { ...props.bot, larkAppId: 'cli_other' },
  })));
  expectPage(1, 1, 10, 91);
  expect(root.findAllByType('dialog')).toHaveLength(0);
});

it('filters trace rows by mode, status, skill and keyword without exposing restricted metadata or querying groups for p2p', async () => {
  const nowIso = new Date().toISOString();
  const rows: TraceRow[] = [
    { sessionId: 's-oncall', chatId: 'oc_ops', chatType: 'group', chatName: 'Ops', traceMode: 'oncall', status: 'closed', skills: ['triage'], topic: 'DB timeout', createdAt: nowIso, restricted: false, turnCount: 2 },
    { sessionId: 's-general', chatId: 'oc_dm99', chatType: 'p2p', chatName: 'oc_dm99', traceMode: 'general', status: 'active', skills: ['deploy', 'triage'], topic: 'Release prep', createdAt: nowIso, restricted: false, turnCount: 1 },
    { sessionId: 's-secret', chatId: 'oc_priv', chatType: 'group', chatName: 'Private', traceMode: 'general', status: 'active', skills: ['hidden-skill'], topic: 'Classified', signal: 'Secret signal', problem: 'Secret problem', createdAt: nowIso, restricted: true, turnCount: 3 },
    { sessionId: 's-legacy', chatId: 'oc_legacy', chatType: 'group', chatName: 'Legacy', traceMode: 'unknown', status: 'closed', topic: 'Old thread', createdAt: nowIso, restricted: false, turnCount: 1 },
  ];
  const { root, fetcher, sessions, choose, click } = await mountTraceList(rows);
  // p2p row must not trigger a group directory lookup.
  expect(fetcher.mock.calls.some(([url]) => String(url).includes('/api/groups'))).toBe(false);
  expect(sessions()).toHaveLength(4);
  const rendered = JSON.stringify(mounted!.toJSON());
  for (const hiddenText of ['Classified', 'Secret signal', 'Secret problem', 'hidden-skill']) {
    expect(rendered, hiddenText).not.toContain(hiddenText);
  }
  const skillOptions = root.findAllByType(DropdownField).find(f => f.props.dataInput === 'traceSkill')!.props.options.map((o: { value: string }) => o.value);
  expect(skillOptions).toEqual(['', 'deploy', 'triage']);

  await choose('traceMode', 'unknown');
  expect(sessions()).toHaveLength(1);
  expect(sessions()[0].findByType('strong').children).toEqual(['Old thread']);
  await choose('traceMode', 'general');
  expect(sessions()).toHaveLength(2);
  await choose('traceMode', 'oncall');
  expect(sessions()).toHaveLength(1);
  expect(sessions()[0].findByType('strong').children).toEqual(['DB timeout']);

  await choose('traceMode', 'all');
  await choose('traceStatus', 'closed');
  expect(sessions()).toHaveLength(2);
  await choose('traceStatus', 'active');
  expect(sessions()).toHaveLength(2);

  await choose('traceStatus', '');
  await choose('traceSkill', 'deploy');
  expect(sessions()).toHaveLength(1);
  expect(sessions()[0].findByType('strong').children).toEqual(['Release prep']);

  await choose('traceSkill', '');
  const search = (value: string) => act(async () => {
    root.findByProps({ 'data-input': 'traceSearch' }).props.onChange({ currentTarget: { value } });
  });
  await search('timeout');
  expect(sessions()).toHaveLength(1);
  // Restricted topic/skill must not be searchable.
  await search('Classified');
  expect(sessions()).toHaveLength(0);
  const clear = root.findAllByType('button').find(node => node.children.includes(t('ocTrace.clear')))!;
  await click(clear);
  expect(sessions()).toHaveLength(4);
  expect(root.findByProps({ 'data-input': 'traceSearch' }).props.value).toBe('');
});

it('treats missing status as unknown and excludes invalid dates from active time ranges', async () => {
  const nowIso = new Date().toISOString();
  const rows: TraceRow[] = [
    { sessionId: 'legacy', chatId: 'oc_legacy', chatName: 'Legacy', topic: 'Legacy status', createdAt: nowIso, restricted: false, turnCount: 1 },
    { sessionId: 'active', chatId: 'oc_active', chatName: 'Active', topic: 'Current active', status: 'active', createdAt: nowIso, restricted: false, turnCount: 1 },
    { sessionId: 'closed', chatId: 'oc_closed', chatName: 'Closed', topic: 'Current closed', status: 'closed', createdAt: nowIso, restricted: false, turnCount: 1 },
    { sessionId: 'bad-date', chatId: 'oc_bad_date', chatName: 'Bad date', topic: 'Invalid date', status: 'active', createdAt: 'not-a-date', restricted: false, turnCount: 1 },
  ];
  const { sessions, choose } = await mountTraceList(rows);
  const topics = () => sessions().map(node => node.findByType('strong').children);
  await choose('traceStatus', 'unknown');
  expect(topics()).toEqual([['Legacy status']]);
  await choose('traceStatus', 'closed');
  expect(topics()).toEqual([['Current closed']]);
  await choose('traceStatus', 'active');
  expect(topics()).toEqual([['Current active'], ['Invalid date']]);
  await choose('traceStatus', '');
  await choose('traceTime', '7');
  expect(topics()).toEqual([['Legacy status'], ['Current active'], ['Current closed']]);
});

it('returns to the page and focuses the row reached in the inline trace reader', async () => {
  const rows = traceRows(25);
  rows[20].restricted = true;
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: (entries: { contentRect: { width: number } }[]) => void) {}
    observe() { this.callback([{ contentRect: { width: 800 } }]); }
    disconnect() {}
  });
  const focus = vi.fn();
  const scrollIntoView = vi.fn();
  const card = {
    getBoundingClientRect: () => ({ top: 200 }),
    querySelector: () => null,
    querySelectorAll: () => list.sessions().map(session => {
      const topic = session.findByType('strong').children[0];
      return { focus: () => focus(topic), scrollIntoView: (options: ScrollIntoViewOptions) => scrollIntoView(topic, options) };
    }),
  };
  const list = await mountTraceList(rows, { createNodeMock: el => el.type === 'section' && el.props.className === 'oc-card oc-traces' ? card : null });
  const { root, sessions, click, expectPage } = list;
  await click(sessions()[19]);
  await click(root.findByProps({ 'aria-label': t('ocTrace.next') }));
  expect(root.findByType('article').props['aria-label']).toBe('Trace 22');
  for (const callback of frames.splice(0)) callback(0);
  await click(root.findByProps({ 'aria-label': t('ocTrace.back') }));
  expectPage(2, 21, 25, 25);
  expect(focus).not.toHaveBeenCalled();
  for (const callback of frames.splice(0)) callback(0);
  expect(focus).toHaveBeenCalledExactlyOnceWith('Trace 22');
  expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith('Trace 22', { block: 'nearest' });
});

it.each([true, false])('requires explicit confirmation when changing bytedcli capture to %s', async enabled => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const value = { ...bot, defaultOncall: { ...bot.defaultOncall!, traceBytedcli: !enabled } };
  let modern = false;
  const request = vi.fn(async (_method: string, _url: string, body: { traceBytedcli: boolean }) => ({
    ok: true, status: 200,
    body: {
      ok: true,
      defaultOncall: { ...bot.defaultOncall!, ...(modern && body.traceBytedcli ? { traceBytedcli: true } : {}) },
      ...(modern ? { traceBytedcli: body.traceBytedcli } : {}),
    },
  }));
  const patchBot = vi.fn();
  await act(async () => {
    mounted = TestRenderer.create(createElement(BotProfileRequestContext.Provider, { value: request as any },
      createElement(WorkingDirSection, { bot: value, patchBot, putCardPref: vi.fn(), capabilities: { autoStart: false } as any })));
  });
  const root = mounted!.root;
  await act(async () => root.findByProps({ 'data-input': 'oncallTraceBytedcli' }).props.onChange({ currentTarget: { checked: enabled } }));
  const save = () => act(async () => root.findByProps({ 'data-action': 'save-working-dir' }).props.onClick());
  await save();
  expect(patchBot).not.toHaveBeenCalled();
  expect(root.findByProps({ 'data-status': '' }).children.join('')).toContain(t('botDefaults.oncallTraceBytedcliUnconfirmed'));
  modern = true;
  await save();
  expect(patchBot).toHaveBeenCalledTimes(1);
});

it('checks and authorizes the unsaved draft, then rechecks once on focus', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const open = vi.fn();
  const browser = new EventTarget();
  Object.assign(browser, { open });
  vi.stubGlobal('window', browser);
  let renderer: TestRenderer.ReactTestRenderer | undefined;
  const authUrl = 'https://accounts.example.test/authorize';
  const scopeUrl = 'https://open.feishu.cn/app/cli_fixture/auth';
  const redirectUrl = 'http://127.0.0.1:9768/callback';
  let missingAppScope = true;
  const diagnostics = { appPermissions: { status: 'missing', scopes: [{
    scope: 'im:message.group_msg', status: 'missing',
    name: { zh: '读取群历史消息（机器人身份）', en: 'Read group history as the bot' }, url: scopeUrl,
  }] }, userPermissions: { status: 'granted', scopes: [] },
    redirect: { status: 'configured', url: redirectUrl, settingsUrl: `${scopeUrl}/safe` }, publication: { status: 'published' } };
  const fetcher = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith('/repair-permissions')) {
      missingAppScope = false;
      return Response.json({ ok: true, state: 'published', canAuthorize: true, readiness: { state: 'user_authorization_required', source: 'local' } });
    }
    if (path.endsWith('/authorize')) return Response.json({
      readiness: { state: 'user_authorization_required', source: 'local' }, authUrl,
    });
    if (path.endsWith('/check')) return Response.json(open.mock.calls.length ? { readiness: { state: 'ready', source: 'local' } }
      : { readiness: { state: 'user_authorization_required', source: 'local' }, diagnostics: missingAppScope ? diagnostics : undefined });
    return Response.json({ config: null, candidates: [], proposals: [] });
  });
  vi.stubGlobal('fetch', fetcher);
  function button(key: string): ReactTestInstance {
    return renderer!.root.findAllByType('button').find(node => node.children.includes(t(`botDefaults.${key}`)))!;
  }
  try {
    await act(async () => { renderer = TestRenderer.create(createElement(OncallImprovementSection, { bot: expansionBot, active: true, patchBot: vi.fn() })); });
    expect(renderer!.root.findByProps({ role: 'radiogroup' }).findAllByType('input')).toHaveLength(3);
    expect(button('oncallImproveCheck').props.disabled).toBe(false);
    expect(button('oncallV2Consent').props.disabled).toBe(false);
    await act(async () => { button('oncallImproveCheck').props.onClick(); });
    expect(renderer!.root.findByProps({ href: scopeUrl, className: 'oncall-v2-button' }).props.target).toBe('_blank');
    expect(renderer!.root.findAllByType('code').some(node => node.children.includes(redirectUrl))).toBe(true);
    expect(renderer!.root.findAllByType('button').some(node => node.children.includes(t('botDefaults.oncallV2Consent')))).toBe(false);
    await act(async () => { button('oncallV2Repair').props.onClick(); });
    expect(open).toHaveBeenCalledWith(authUrl, '_blank', 'noopener,noreferrer');
    expect(renderer!.root.findByProps({ href: authUrl })).toBeDefined();
    await act(async () => { browser.dispatchEvent(new Event('focus')); });
    await act(async () => { browser.dispatchEvent(new Event('focus')); });
    expect(renderer!.root.findAllByProps({ href: authUrl })).toHaveLength(0);
    expect(renderer!.root.findAllByType('button').some(node => node.children.includes(t('botDefaults.oncallV2Consent')))).toBe(false);
    const posts = fetcher.mock.calls.filter(([url]) => /\/(check|authorize|repair-permissions)$/.test(String(url)));
    expect(posts).toHaveLength(4);
    for (const [, init] of posts) {
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual({ config: expect.objectContaining({
        enabled: false, time: '18:00', expansion: { kind: 'all' },
      }) });
    }
  } finally {
    if (renderer) await act(async () => renderer!.unmount());
    vi.unstubAllGlobals();
  }
});

it('keeps the manual repair outcome and updated diagnostics from an HTTP 200 business failure', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const manualUrl = 'https://open.feishu.cn/app/cli_fixture/auth?token_type=tenant';
  const scope = { scope: 'im:message.group_msg', name: { zh: '群消息', en: 'Group messages' }, url: null };
  const readiness = { state: 'app_permissions_required', source: 'local' };
  const diagnostic = (status: string, redirectUrl: string, publication: string) => ({
    appPermissions: { status, scopes: [{ ...scope, status }] },
    userPermissions: { status: 'granted', scopes: [] },
    redirect: { url: redirectUrl, status: 'configured', settingsUrl: null }, publication,
  });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/check')) return Response.json({ readiness, diagnostics: diagnostic('missing', 'http://127.0.0.1:9768/prior', 'published') });
    if (url.endsWith('/repair-permissions')) return Response.json({ ok: false, reason: 'pending_approval', manualUrl,
      readiness, diagnostics: diagnostic('pending_publication', 'http://127.0.0.1:9768/callback', 'in_review') });
    return Response.json({ config: null, candidates: [], proposals: [] });
  }));
  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, { bot: expansionBot, active: true, patchBot: vi.fn() })); });
  const root = mounted!.root;
  const button = (key: string) => root.findAllByType('button').find(node => node.children.includes(t(`botDefaults.${key}`)))!;
  await act(async () => { button('oncallImproveCheck').props.onClick(); });
  expect(root.findByProps({ className: 'oncall-v2-diagnostics' }).props.open).toBeUndefined();
  await act(async () => { button('oncallV2Repair').props.onClick(); });
  expect(root.findByProps({ href: manualUrl }).props.target).toBe('_blank');
  const status = root.findAllByProps({ role: 'status' }).map(node => node.children.join(''));
  expect(status.filter(text => text === t('botDefaults.oncallV2RepairReason.pending_approval'))).toHaveLength(1);
  expect(status).not.toContain(t('botDefaults.oncallImproveActionFailed', { reason: '200' }));
  expect(root.findAllByType('code').map(node => node.children.join(''))).toContain('http://127.0.0.1:9768/callback');
  expect(root.findAllByType('code').map(node => node.children.join(''))).not.toContain('http://127.0.0.1:9768/prior');
  expect(button('oncallV2RunOnce').props.disabled).toBe(true);
  expect(root.findAllByType('button').filter(node => node.children.includes(t('botDefaults.oncallV2RunOnce')))).toHaveLength(1);
  const timeInputs = () => root.findAllByProps({ type: 'time' });
  expect(timeInputs()).toHaveLength(0);
  await act(async () => { button('oncallV2CustomTime').props.onClick(); });
  expect(timeInputs()).toHaveLength(1);
  await act(async () => { root.findAllByType('button').find(node => node.children.includes('20:00'))!.props.onClick(); });
  expect(timeInputs()).toHaveLength(0);
});

it('does not check authorization in the background until Oncall is open or the schedule is enabled', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const fetcher = vi.fn(async (url: string) => Response.json(url.endsWith('/check')
    ? { readiness: { state: 'user_authorization_required', source: 'local' } }
    : { config: null, candidates: [], proposals: [] }));
  vi.stubGlobal('fetch', fetcher);
  const props = { bot, active: false, patchBot: vi.fn(), onSummary: vi.fn() };
  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, props)); });
  expect(fetcher.mock.calls.some(([url]) => url.endsWith('/check'))).toBe(false);
  await act(async () => { mounted!.update(createElement(OncallImprovementSection, { ...props, active: true })); });
  expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/check'))).toHaveLength(1);
  expect(mounted!.root.findAllByType('button').some(node => renderedText(node) === t('botDefaults.oncallV2Consent'))).toBe(false);
});

function renderedText(node: ReactTestInstance): string {
  return node.children.map(child => typeof child === 'string' ? child : renderedText(child)).join('');
}

function improvementButton(root: ReactTestInstance, key: string): ReactTestInstance {
  const button = root.findAllByType('button').find(node => renderedText(node) === t(`botDefaults.${key}`));
  if (!button) throw new Error(`Missing Oncall button: ${key}`);
  return button;
}

function collectionSection(root: ReactTestInstance) {
  return root.findByProps({ 'aria-label': t('botDefaults.oncallImproveCollection') });
}

function accessSection(root: ReactTestInstance) {
  return root.findByProps({ 'aria-label': t('botDefaults.oncallImproveAccessTitle') });
}

function permissionItems(root: ReactTestInstance) {
  const list = accessSection(root).findByProps({ role: 'list', 'aria-label': t('botDefaults.oncallImproveChecklist') });
  return list.findAllByType('li').map(renderedText);
}

function permissionItem(step: string, value = 'Granted') {
  return t(`botDefaults.oncallImproveChecklist${step}`) + t(`botDefaults.oncallImproveChecklist${value}`);
}

const healthyDiagnostics = {
  appPermissions: { status: 'granted', scopes: [] },
  userPermissions: { status: 'granted', scopes: [] },
  redirect: { status: 'configured', url: 'http://127.0.0.1:9768/callback', settingsUrl: null },
  publication: { status: 'published' },
} satisfies AuthorizationDiagnostics;

it('keeps a bound-only ready review free of owner OAuth and ignores redirect state', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const config: OncallSelfImprovementConfig = {
    enabled: true, time: '18:00', timezone: 'UTC', analyzer: { kind: 'isolated-cli' }, teamRole: true, skillPaths: [],
  };
  const diagnostics: AuthorizationDiagnostics = {
    appPermissions: { status: 'granted', scopes: [{
      scope: 'im:message.group_msg', status: 'granted', name: { zh: '机器人读取群历史', en: 'Bot history' }, url: null,
    }] },
    userPermissions: { status: 'granted', scopes: [] },
    redirect: { status: 'missing', url: 'http://127.0.0.1:9768/callback', settingsUrl: 'https://example.test/safe' },
    publication: { status: 'published' },
  };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    config, readiness: { state: 'ready', checkedAt: 1 }, diagnostics, candidates: [], proposals: [],
  })));
  let workspace: OncallReviewPanel | undefined;
  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, {
    bot: { ...bot, oncallSelfImprovement: config }, active: true, patchBot: vi.fn(),
    renderWorkspace: review => { workspace = review; return review.editor; },
  })); });
  const root = mounted!.root;
  expect(workspace?.accessNeeded).toBe(false);
  expect(workspace?.runReason).toBe('');
  expect(permissionItems(root)).toEqual([permissionItem('Messages')]);
  const text = renderedText(accessSection(root));
  expect(text).not.toContain(t('botDefaults.oncallImproveOwnerGranted'));
  expect(text).not.toContain(t('botDefaults.oncallV2Consent'));
  expect(text).not.toContain(t('botDefaults.oncallImproveReauthorize'));
  expect(text).not.toContain('get_as_user');
});

it('repairs a bound-only tenant permission and rechecks without starting owner OAuth', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const config: OncallSelfImprovementConfig = {
    enabled: true, time: '18:00', timezone: 'UTC', analyzer: { kind: 'isolated-cli' }, teamRole: true, skillPaths: [],
  };
  const missingDiagnostics: AuthorizationDiagnostics = {
    appPermissions: { status: 'missing', scopes: [{
      scope: 'im:message.group_msg', status: 'missing', name: { zh: '机器人读取群历史', en: 'Bot history' }, url: null,
    }] },
    userPermissions: { status: 'granted', scopes: [] },
    redirect: { status: 'unknown', url: null, settingsUrl: null }, publication: { status: 'published' },
  };
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/repair-permissions')) return Response.json({
      ok: true, state: 'published', canAuthorize: false, readiness: { state: 'authorized' }, diagnostics: healthyDiagnostics,
    });
    if (url.endsWith('/check')) return Response.json({ readiness: { state: 'ready', checkedAt: 2 }, diagnostics: healthyDiagnostics });
    return Response.json({ config, readiness: { state: 'app_permissions_required', checkedAt: 1 },
      diagnostics: missingDiagnostics, candidates: [], proposals: [] });
  });
  vi.stubGlobal('fetch', fetcher);
  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, {
    bot: { ...bot, oncallSelfImprovement: config }, active: true, patchBot: vi.fn(),
  })); });
  const root = mounted!.root;
  expect(permissionItems(root)).toEqual([permissionItem('App', 'Pending')]);
  expect(root.findAllByType('button').some(node => renderedText(node) === t('botDefaults.oncallV2Consent'))).toBe(false);
  await act(async () => { improvementButton(root, 'oncallV2Repair').props.onClick(); });
  expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => url.split('/').at(-1)))
    .toEqual(['repair-permissions', 'check']);
  expect(fetcher.mock.calls.some(([url]) => url.endsWith('/authorize'))).toBe(false);
  expect(improvementButton(root, 'oncallV2RunOnce').props.disabled).toBe(false);
});

it('links a pending follow-only user permission to the user console instead of the tenant console', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const config: OncallSelfImprovementConfig = {
    enabled: true, time: '18:00', timezone: 'UTC', analyzer: { kind: 'isolated-cli' }, teamRole: true, skillPaths: [],
  };
  const tenantUrl = 'https://example.test/auth?token_type=tenant';
  const userUrl = 'https://example.test/auth?q=im%3Achat.members%3Awrite_only&token_type=user';
  const diagnostics: AuthorizationDiagnostics = {
    appPermissions: { status: 'granted', scopes: [{
      scope: 'im:message.group_msg', status: 'granted', name: { zh: '机器人读取群历史', en: 'Bot history' }, url: tenantUrl,
    }] },
    userPermissions: { status: 'pending_publication', scopes: [{
      scope: 'im:chat.members:write_only', status: 'pending_publication', followOnly: true,
      name: { zh: '邀请机器人入群', en: 'Invite the bot' }, url: userUrl,
    }] },
    redirect: { status: 'configured', url: 'http://127.0.0.1:9768/callback', settingsUrl: null },
    publication: { status: 'published' },
  };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    config, readiness: { state: 'ready', source: 'local', checkedAt: 1 }, diagnostics, candidates: [], proposals: [],
  })));
  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, {
    bot: { ...bot, oncallSelfImprovement: config, ownerGroupFollow: { enabled: true } }, active: true, patchBot: vi.fn(),
  })); });
  const root = mounted!.root;
  expect(root.findAllByProps({ href: userUrl }).some(node => node.props.target === '_blank')).toBe(true);
  expect(root.findAllByProps({ href: tenantUrl })).toHaveLength(0);
});

it.each([true, false])('separates an empty collection from follow consent (missing invitation grant: %s)', async missing => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const readiness = { state: 'no_oncall_groups', source: 'local', missingFollowScopes: missing ? ['im:chat.members:write_only'] : [] };
  const fetcher = vi.fn(async (url: string) => Response.json(url.endsWith('/check')
    ? { readiness, diagnostics: healthyDiagnostics } : { config: null, candidates: [], proposals: [] }));
  vi.stubGlobal('fetch', fetcher);
  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, {
    bot: { ...bot, ownerGroupFollow: { enabled: true } }, active: true, patchBot: vi.fn(), onSummary: vi.fn(),
  })); });
  const root = mounted!.root;
  expect(permissionItems(root)).toEqual([
    permissionItem('Messages'), permissionItem('Groups'), permissionItem('Invite', missing ? 'Pending' : 'Granted'),
  ]);
  expect(renderedText(accessSection(root))).not.toContain(t('botDefaults.oncallImproveAllGranted'));
  expect(renderedText(collectionSection(root))).toContain(t('botDefaults.oncallImproveNoOncallGroups'));
  expect(improvementButton(root, 'oncallV2RunOnce').props.disabled).toBe(true);
  if (missing) {
    await act(async () => { improvementButton(accessSection(root), 'oncallImproveCompleteAccess').props.onClick(); });
    expect(fetcher.mock.calls.some(([url]) => url.endsWith('/authorize'))).toBe(true);
  } else {
    expect(fetcher.mock.calls.some(([url]) => url.endsWith('/authorize'))).toBe(false);
  }
});

it('guides a bot with no Oncall groups to check an unsaved all-groups draft', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/check')) {
      const { config } = JSON.parse(String(init?.body));
      return Response.json({
        readiness: { state: config.expansion?.kind === 'all' ? 'no_expansion_groups' : 'no_oncall_groups', source: 'local' },
        diagnostics: healthyDiagnostics,
      });
    }
    return Response.json({ config: null, candidates: [], proposals: [] });
  });
  vi.stubGlobal('fetch', fetcher);
  const patchBot = vi.fn();
  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, {
    bot, active: true, patchBot, onSummary: vi.fn(),
  })); });
  const root = mounted!.root;
  const check = () => improvementButton(root, 'oncallImproveCheck');

  expect(renderedText(collectionSection(root))).toContain(t('botDefaults.oncallImproveNoOncallGroups'));
  expect(renderedText(accessSection(root))).not.toContain(t('botDefaults.oncallImproveAllGranted'));
  expect(permissionItems(root)).toEqual([permissionItem('Messages')]);
  expect(collectionSection(root).findAllByType('button')).toEqual([improvementButton(root, 'oncallImproveUseAllGroups')]);
  expect(check().props.disabled).toBe(false);
  expect(root.findAllByType('button').some(node => renderedText(node) === t('botDefaults.oncallImproveReauthorize'))).toBe(false);

  const submittedRequests = () => fetcher.mock.calls.filter(([, init]) => init?.method === 'POST' || init?.method === 'PUT');
  expect(submittedRequests()).toHaveLength(1);
  expect(JSON.parse(String(submittedRequests()[0]?.[1]?.body)).config).not.toHaveProperty('expansion');
  await act(async () => { improvementButton(root, 'oncallImproveUseAllGroups').props.onClick(); });
  expect(patchBot).not.toHaveBeenCalled();
  expect(submittedRequests()).toHaveLength(2);
  const [url, init] = submittedRequests()[1]!;
  expect(url).toMatch(/\/check$/);
  expect(init?.method).toBe('POST');
  expect(JSON.parse(String(init?.body))).toMatchObject({ config: { expansion: { kind: 'all' } } });
  expect(renderedText(collectionSection(root))).toContain(t('botDefaults.oncallImproveNoExpansionGroups'));
  expect(permissionItems(root)).toEqual([permissionItem('Messages'), permissionItem('Groups')]);
  expect(improvementButton(root, 'oncallImproveReauthorize').props.disabled).toBe(false);
  expect(patchBot).not.toHaveBeenCalled();
});

it.each([
  ['no_oncall_groups', 'oncallImproveNoOncallGroups'],
  ['no_expansion_groups', 'oncallImproveNoExpansionGroups'],
  ['group_history_unavailable', 'oncallImproveNoHistory'],
  ['temporarily_unavailable', 'oncallImproveUnavailable'],
])('shows %s and withholds the saved schedule from the summary until ready', async (state, headingKey) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const config: OncallSelfImprovementConfig = {
    enabled: true, time: '22:00', timezone: 'UTC', teamRole: true, analyzer: { kind: 'isolated-cli' }, skillPaths: [],
    expansion: state === 'no_expansion_groups' ? { kind: 'all' } : undefined,
  };
  let currentState = state;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const readiness = { state: currentState, source: 'local' };
    if (url.endsWith('/check')) return Response.json({ readiness });
    return Response.json({ config, available: true, readiness, candidates: [], proposals: [] });
  }));
  type OnSummary = NonNullable<Parameters<typeof OncallImprovementSection>[0]['onSummary']>;
  const onSummary = vi.fn<OnSummary>();
  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, {
    bot: { ...bot, oncallSelfImprovement: config }, active: true, patchBot: vi.fn(), onSummary,
  })); });
  const root = mounted!.root;
  const section = state === 'temporarily_unavailable' ? accessSection(root) : collectionSection(root);
  expect(renderedText(section)).toContain(t(`botDefaults.${headingKey}`));
  expect(renderedText(accessSection(root))).not.toContain(t('botDefaults.oncallImproveAllGranted'));
  const summaryKey = state.startsWith('no_') ? 'oncallImproveSummaryWaiting'
    : state === 'group_history_unavailable' ? 'oncallImproveNoHistory' : 'oncallImproveSummaryPending';
  expect(onSummary).toHaveBeenLastCalledWith({ tone: 'warn', value: t(`botDefaults.${summaryKey}`) });
  expect(onSummary.mock.calls.map(([summary]) => summary?.value).join(' ')).not.toContain(config.time);

  currentState = 'ready';
  const retry = state === 'group_history_unavailable' ? improvementButton(section, 'oncallImproveRetryHistory')
    : improvementButton(root, 'oncallImproveCheck');
  await act(async () => { retry.props.onClick(); });
  expect(root.findAllByProps({ 'aria-label': t('botDefaults.oncallImproveCollection') })).toHaveLength(0);
  expect(onSummary).toHaveBeenLastCalledWith({ tone: 'ready', value: t('botDefaults.oncallV2SummaryTime', { time: config.time }) });
});

it.each([
  ['app permissions', { ...healthyDiagnostics, appPermissions: { status: 'missing', scopes: [{
    scope: 'im:message.group_msg', status: 'missing', name: { zh: '群消息', en: 'Group messages' }, url: null,
  }] } }],
  ['callback', { ...healthyDiagnostics, redirect: { ...healthyDiagnostics.redirect, status: 'missing' } }],
  ['publication', { ...healthyDiagnostics, publication: { status: 'unpublished' } }],
] satisfies Array<[string, AuthorizationDiagnostics]>)('can recheck %s while the diagnostics stay collapsed', async (_blocker, diagnostics) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let repaired = false;
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url.endsWith('/check')) return Response.json(repaired
      ? { readiness: { state: 'ready', source: 'local' }, diagnostics: healthyDiagnostics }
      : { readiness: { state: 'user_authorization_required', source: 'local' }, diagnostics });
    return Response.json({ config: null, candidates: [], proposals: [] });
  });
  vi.stubGlobal('fetch', fetcher);
  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, { bot: expansionBot, active: true, patchBot: vi.fn() })); });
  const root = mounted!.root;
  await act(async () => { improvementButton(root, 'oncallImproveCheck').props.onClick(); });
  const details = root.findAllByType('details').find(node => node.findAllByType('summary')
    .some(summary => renderedText(summary) === t('botDefaults.oncallV2Diagnostics')));
  expect(details).toBeDefined();
  expect(details?.props.open).toBeFalsy();
  const recheck = improvementButton(root, 'oncallImproveRecheck');
  expect(recheck.props.disabled).toBe(false);
  expect(details?.findAllByType('button').includes(recheck)).toBe(false);

  repaired = true;
  await act(async () => { recheck.props.onClick(); });
  expect(fetcher.mock.calls.filter(([url, init]) => url.endsWith('/check') && init?.method === 'POST')).toHaveLength(2);
  expect(root.findAllByType('span').some(node => node.children.includes(t('botDefaults.oncallV2Authorized')))).toBe(true);
});

it('supports pasting a remote 127.0.0.1 callback URL to complete authorization and shows exchange errors', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const open = vi.fn();
  const browser = new EventTarget();
  Object.assign(browser, { open });
  vi.stubGlobal('window', browser);
  const authUrl = 'https://accounts.feishu.cn/open-apis/authen/v1/authorize?client_id=cli_fixture&redirect_uri=http%3A%2F%2F127.0.0.1%3A9768%2Fcallback&state=abc';
  let callbackAttempts = 0;
  const fetcher = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith('/authorize')) {
      return Response.json({ readiness: { state: 'user_authorization_required', source: 'local' }, authUrl });
    }
    if (path.endsWith('/oauth-callback')) {
      callbackAttempts += 1;
      if (callbackAttempts === 1) {
        return Response.json({
          ok: false, error: 'oauth_exchange_failed', message: '❌ callback-denied-detail',
          readiness: { state: 'user_authorization_required', source: 'local' },
        }, { status: 400 });
      }
      return Response.json({
        ok: true, message: '✅ callback-account-detail', warning: 'callback-scope-warning',
        readiness: { state: 'ready', source: 'local' },
      });
    }
    return Response.json({ config: null, candidates: [], proposals: [] });
  });
  vi.stubGlobal('fetch', fetcher);
  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, { bot: expansionBot, active: true, patchBot: vi.fn() })); });
  const root = mounted!.root;
  const button = (key: string) => root.findAllByType('button').find(node => node.children.includes(t(`botDefaults.${key}`)))!;
  await act(async () => { button('oncallV2Consent').props.onClick(); });

  const input = root.findByProps({ type: 'url' });
  await act(async () => {
    input.props.onChange({ currentTarget: { value: 'http://127.0.0.1:9768/callback?code=bad&state=other' } });
  });
  await act(async () => { button('oncallV2CallbackSubmit').props.onClick(); });
  expect(root.findAllByProps({ role: 'status' }).some(node => node.children.join('').includes('callback-denied-detail'))).toBe(true);

  await act(async () => {
    root.findByProps({ type: 'url' }).props.onChange({ currentTarget: { value: 'http://127.0.0.1:9768/callback?code=good&state=abc' } });
  });
  await act(async () => { button('oncallV2CallbackSubmit').props.onClick(); });
  expect(root.findAllByProps({ type: 'url' })).toHaveLength(0);
  expect(root.findAllByProps({ role: 'status' }).some(node => {
    const text = node.children.join('');
    return text.includes('callback-account-detail') && text.includes('callback-scope-warning');
  })).toBe(true);
  const callbackCalls = fetcher.mock.calls.filter(([u]) => String(u).endsWith('/oauth-callback'));
  expect(callbackCalls).toHaveLength(2);
  expect(JSON.parse(String(callbackCalls[1]?.[1]?.body))).toMatchObject({
    callbackUrl: 'http://127.0.0.1:9768/callback?code=good&state=abc',
    config: expect.objectContaining({ time: '18:00' }),
  });
});

it('filters and selects existing user-level skills even when auto-playbook is unchecked', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const candidates = [
    { name: 'repo-guide', path: '/repo/.agents/skills/repo-guide/SKILL.md', scope: 'project', sourceLabel: '.agents/skills' },
    ...Array.from({ length: 6 }, (_, i) => ({
      name: `extra-skill-${i}`, path: `/home/u/.agents/skills/extra-skill-${i}/SKILL.md`, scope: 'user', sourceLabel: '~/.agents/skills',
    })),
    { name: 'vca-meeting-summary-ai', path: '/home/u/.agents/skills/vca-meeting-summary-ai/SKILL.md', scope: 'user', sourceLabel: '~/.agents/skills' },
  ];
  let savedBody: Record<string, unknown> | undefined;
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input);
    if (init?.method === 'PUT' && path.endsWith('/oncall-self-improvement')) {
      savedBody = JSON.parse(String(init.body));
      return Response.json({ config: savedBody?.config, candidates, proposals: [], readiness: { state: 'ready', source: 'local' } });
    }
    return Response.json({ config: null, candidates, proposals: [] });
  }));
  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, { bot, active: true, patchBot: vi.fn() })); });
  const root = mounted!.root;
  // Uncheck auto-created playbook skill, filter for vca-meeting-summary-ai, select it, and save.
  const skillCard = root.findAllByProps({ className: 'oncall-v2-choice is-current' })
    .find(node => node.findAllByType('strong').some(el => el.children.includes(t('botDefaults.oncallV2Skill'))))!;
  const playbookCheckbox = skillCard.findAllByType('input').find(el => el.props.type === 'checkbox')!;
  await act(async () => { playbookCheckbox.props.onChange({ currentTarget: { checked: false } }); });

  const search = root.findByProps({ type: 'search' });
  await act(async () => { search.props.onChange({ currentTarget: { value: 'vca-meeting' } }); });
  const existingBox = root.findByProps({ className: 'oncall-v2-existing-list' }).findAllByType('input');
  expect(existingBox).toHaveLength(1);
  await act(async () => { existingBox[0]!.props.onChange({ currentTarget: { checked: true } }); });

  const saveBtn = root.findAllByType('button').find(node => node.children.includes(t('botDefaults.oncallV2Save')))!;
  await act(async () => { saveBtn.props.onClick(); });
  expect(savedBody).toMatchObject({
    config: {
      skillPaths: ['/home/u/.agents/skills/vca-meeting-summary-ai/SKILL.md'],
    },
  });
  expect((savedBody as { config?: Record<string, unknown> })?.config).not.toHaveProperty('playbookSkillName');
});

it('counts the bound auto-playbook as occupying one of the 12 skill slots (cap 11 existing)', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const managedPath = '/tmp/.botmux/skills/oncall-playbook/SKILL.md';
  const selectedExisting = '/home/u/.agents/skills/already-linked/SKILL.md';
  const boundBot = {
    ...bot,
    oncallSelfImprovement: {
      enabled: true, time: '18:00', timezone: 'UTC', teamRole: false,
      analyzer: { kind: 'isolated-cli' },
      skillPaths: [managedPath, selectedExisting],
      playbookSkillName: 'oncall-playbook',
    },
  } as Parameters<typeof OncallImprovementSection>[0]['bot'];
  const candidates = [
    { name: 'already-linked', path: selectedExisting, scope: 'user' as const, sourceLabel: '~/.agents/skills' },
    ...Array.from({ length: 12 }, (_, i) => ({
      name: `extra-${i}`, path: `/home/u/.agents/skills/extra-${i}/SKILL.md`, scope: 'user' as const, sourceLabel: '~/.agents/skills',
    })),
    { name: 'oncall-playbook', path: managedPath, scope: 'project' as const, sourceLabel: '.botmux/skills' },
  ];
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ config: boundBot.oncallSelfImprovement, candidates, proposals: [] })));
  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, { bot: boundBot, active: true, patchBot: vi.fn() })); });
  const root = mounted!.root;
  const countNode = () => root.findAllByType('small').find(node => node.props.className === 'oncall-v2-existing-count');
  // The managed playbook path is excluded from the existing-skill count; with it bound,
  // only 11 non-managed skills may be selected (backend normalizes skillPaths to at most 12).
  expect(countNode()?.children.join('')).toBe(t('botDefaults.oncallV2SelectedSkills', { count: 1, max: 11 }));
  const checkboxByPath = (path: string) => root.findByProps({ className: 'oncall-v2-existing-list' })
    .findAllByType('label').find(label => label.props.title === path)!.findAllByType('input')[0]!;
  for (let i = 0; i < 10; i++) {
    await act(async () => { checkboxByPath(`/home/u/.agents/skills/extra-${i}/SKILL.md`).props.onChange({ currentTarget: { checked: true } }); });
  }
  expect(countNode()?.children.join('')).toBe(t('botDefaults.oncallV2SelectedSkills', { count: 11, max: 11 }));
  expect(checkboxByPath('/home/u/.agents/skills/extra-10/SKILL.md').props.disabled).toBe(true);
  expect(checkboxByPath('/home/u/.agents/skills/extra-11/SKILL.md').props.disabled).toBe(true);
  expect(checkboxByPath(selectedExisting).props.disabled).toBe(false);
});

it('blocks saving when enabling auto-playbook makes an already full existing-skill selection exceed the cap', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const selected = Array.from({ length: 12 }, (_, i) => `/home/u/.agents/skills/extra-${i}/SKILL.md`);
  const fullBot = {
    ...bot,
    oncallSelfImprovement: {
      enabled: true, time: '18:00', timezone: 'UTC', teamRole: false,
      analyzer: { kind: 'isolated-cli' }, skillPaths: selected,
    },
  } as Parameters<typeof OncallImprovementSection>[0]['bot'];
  const candidates = selected.map((path, i) => ({ name: `extra-${i}`, path, scope: 'user' as const, sourceLabel: '~/.agents/skills' }));
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ config: fullBot.oncallSelfImprovement, candidates, proposals: [] })));
  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, { bot: fullBot, active: true, patchBot: vi.fn() })); });
  const root = mounted!.root;
  const skillCard = root.findAllByProps({ className: 'oncall-v2-choice is-current' })
    .find(node => node.findAllByType('strong').some(el => el.children.includes(t('botDefaults.oncallV2Skill'))))!;
  const autoPlaybook = skillCard.findAllByType('input').find(input => input.props.type === 'checkbox')!;
  const saveButton = () => root.findAllByType('button').find(node => node.children.includes(t('botDefaults.oncallV2SaveEnable')))!;
  const count = () => root.findByProps({ className: 'oncall-v2-existing-count' }).children.join('');

  expect(count()).toBe(t('botDefaults.oncallV2SelectedSkills', { count: 12, max: 12 }));
  expect(saveButton().props.disabled).toBe(false);
  await act(async () => { autoPlaybook.props.onChange({ currentTarget: { checked: true } }); });

  expect(count()).toBe(t('botDefaults.oncallV2SelectedSkills', { count: 12, max: 11 }));
  // Saving now would submit 12 existing skills plus the managed playbook; the backend
  // rejects the resulting 13-slot configuration. Keep the draft editable but block that submit.
  expect(saveButton().props.disabled).toBe(true);

  const firstSelected = root.findByProps({ className: 'oncall-v2-existing-list' }).findAllByType('label')
    .find(label => label.props.title === selected[0])!.findAllByType('input')[0]!;
  await act(async () => { firstSelected.props.onChange({ currentTarget: { checked: false } }); });
  expect(count()).toBe(t('botDefaults.oncallV2SelectedSkills', { count: 11, max: 11 }));
  expect(saveButton().props.disabled).toBe(false);
});

it('keeps a same-named user skill visible and counted separately from the managed project playbook', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const managedPath = '/repo/.botmux/skills/oncall-playbook/SKILL.md';
  const userPath = '/home/u/.botmux/skills/oncall-playbook/SKILL.md';
  const otherPath = '/home/u/.agents/skills/other/SKILL.md';
  const boundBot = {
    ...bot,
    oncallSelfImprovement: {
      enabled: true, time: '18:00', timezone: 'UTC', teamRole: false,
      analyzer: { kind: 'isolated-cli' }, skillPaths: [managedPath, userPath, otherPath],
      playbookSkillName: 'oncall-playbook',
    },
  } as Parameters<typeof OncallImprovementSection>[0]['bot'];
  const candidates = [
    { name: 'oncall-playbook', path: managedPath, scope: 'project' as const, sourceLabel: '.botmux/skills' },
    { name: 'user-oncall-playbook', path: userPath, scope: 'user' as const, sourceLabel: '~/.botmux/skills' },
    { name: 'other', path: otherPath, scope: 'user' as const, sourceLabel: '~/.agents/skills' },
  ];
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ config: boundBot.oncallSelfImprovement, candidates, proposals: [] })));
  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, { bot: boundBot, active: true, patchBot: vi.fn() })); });
  const root = mounted!.root;

  expect(root.findByProps({ className: 'oncall-v2-existing-count' }).children.join(''))
    .toBe(t('botDefaults.oncallV2SelectedSkills', { count: 2, max: 11 }));
  expect(root.findByProps({ className: 'oncall-v2-existing-list' }).findAllByType('label')
    .some(label => label.props.title === userPath)).toBe(true);
});

it('shows target file and line number when save is blocked by sensitive_target_content', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      return Response.json({
        ok: false,
        error: 'sensitive_target_content',
        detail: { targetId: 'skill-abc', targetKind: 'skill', targetLabel: 'vca-meeting-summary-ai/SKILL.md', line: 74 },
      }, { status: 400 });
    }
    return Response.json({ config: null, candidates: [], proposals: [] });
  }));
  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, { bot, active: true, patchBot: vi.fn() })); });
  const root = mounted!.root;
  const saveBtn = root.findAllByType('button').find(node => node.children.includes(t('botDefaults.oncallV2Save')))!;
  await act(async () => { saveBtn.props.onClick(); });
  const expected = t('botDefaults.oncallImproveSensitiveTarget', { target: 'vca-meeting-summary-ai/SKILL.md', line: 74 });
  expect(root.findAllByProps({ role: 'status' }).some(node => node.children.join('') === expected)).toBe(true);
});

it.each([false, true])('only offers the current Bot CLI when the backend marks it eligible (%s)', async botCliEligible => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
    const config = init?.method === 'PUT' ? JSON.parse(String(init.body)).config : null;
    return Response.json({ config, botCliEligible,
      botCliUnavailableReason: botCliEligible ? undefined : 'isolated_cli_model_provider', candidates: [], proposals: [] });
  });
  vi.stubGlobal('fetch', fetcher);
  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, { bot, active: true, patchBot: vi.fn() })); });
  const root = mounted!.root;
  const analyzer = root.findAllByType('select').find(select => select.props.value === (botCliEligible ? 'bot-cli' : 'isolated-cli'))!;
  expect(analyzer.findByProps({ value: 'bot-cli' }).props.disabled).toBe(!botCliEligible);
  if (!botCliEligible) {
    const hint = t('botDefaults.oncallImproveRunError.isolated_cli_model_provider');
    expect(hint).toContain('OpenAI-compatible HTTP');
    const description = analyzer.parent!.findByProps({ id: analyzer.props['aria-describedby'] });
    expect(description.children).toContain(hint);
    return;
  }
  const save = root.findAllByType('button').find(button => button.children.includes(t('botDefaults.oncallV2Save')))!;
  await act(async () => save.props.onClick());
  const request = fetcher.mock.calls.find(([, init]) => init?.method === 'PUT');
  expect(JSON.parse(String(request?.[1]?.body)).config.analyzer).toEqual({ kind: 'bot-cli', scope: 'current-bot' });
});

it('localizes claimed run status, surfaces background isolated_cli_model_provider failure, and switches to HTTP analyzer', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const enabledConfig = {
    enabled: true, time: '22:00', timezone: 'Asia/Shanghai', teamRole: true,
    analyzer: { kind: 'bot-cli' as const, scope: 'current-bot' as const }, skillPaths: [], playbookSkillName: 'oncall-playbook',
  };
  const enabledBot = { ...bot, oncallSelfImprovement: enabledConfig } as Parameters<typeof OncallImprovementSection>[0]['bot'];
  let runState: { id: string; state: string; error?: string; startedAt?: number } | null = null;
  let releaseSecondPoll!: () => void;
  let getCount = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith('/run') && init?.method === 'POST') {
      runState = { id: 'run-1', state: 'failed', error: 'isolated_cli_model_provider', startedAt: 1796731900000 };
      return Response.json({ status: 'claimed', id: 'run-1' });
    }
    getCount += 1;
    if (getCount === 2) {
      await new Promise<void>(resolve => { releaseSecondPoll = resolve; });
    }
    return Response.json({
      config: enabledConfig,
      available: true,
      readiness: { state: 'ready', source: 'local', checkedAt: 1796731800000 },
      candidates: [],
      proposals: [],
      run: runState,
    });
  }));
  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, { bot: enabledBot, active: true, patchBot: vi.fn() })); });
  const root = mounted!.root;
  const runBtn = root.findAllByType('button').find(node => node.children.includes(t('botDefaults.oncallV2RunOnce')))!;
  expect(runBtn.props.disabled).toBe(false);

  // Clicking Run Now shows localized claimed status (never raw "claimed") while the follow-up GET is in flight.
  await act(async () => { runBtn.props.onClick(); });
  const footerStatuses = () => root.findAllByType('small').filter(node => node.props.role === 'status').map(node => node.children.join(''));
  expect(footerStatuses()).toContain(t('botDefaults.oncallImproveRunStatus.claimed'));
  expect(footerStatuses().some(text => text.includes('claimed'))).toBe(false);

  // Once the follow-up GET resolves with the failed run, the stale claimed notice clears and the error card appears.
  await act(async () => { releaseSecondPoll(); });
  expect(footerStatuses()).not.toContain(t('botDefaults.oncallImproveRunStatus.claimed'));
  const failureCard = root.findByProps({ 'data-oncall-run-status': 'failed' });
  expect(failureCard.findAllByType('code').some(node => node.children.includes('isolated_cli_model_provider'))).toBe(true);
  expect(failureCard.findAllByType('p').some(node => node.children.includes(t('botDefaults.oncallImproveRunError.isolated_cli_model_provider')))).toBe(true);

  // Clicking the switch button opens Advanced settings and switches the draft analyzer to openai-compatible.
  const switchBtn = root.findByProps({ 'data-action': 'switch-oncall-http-analyzer' });
  await act(async () => { switchBtn.props.onClick(); });
  expect(root.findByProps({ className: 'oncall-v2-advanced' }).props.open).toBe(true);
  expect(root.findAllByType('select').some(sel => sel.props.value === 'openai-compatible')).toBe(true);
  expect(root.findAllByProps({ 'data-action': 'switch-oncall-http-analyzer' })).toHaveLength(0);
});

it('shows completed run coverage summary when a run finishes with no proposals and handles unknown errors without HTTP switch', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const enabledConfig = {
    enabled: true, time: '22:00', timezone: 'Asia/Shanghai', teamRole: true,
    analyzer: { kind: 'isolated-cli' as const }, skillPaths: [], playbookSkillName: 'oncall-playbook',
  };
  const enabledBot = { ...bot, oncallSelfImprovement: enabledConfig } as Parameters<typeof OncallImprovementSection>[0]['bot'];
  let currentRun: Record<string, unknown> = {
    id: 'run-done', state: 'done', startedAt: 1796731900000,
    coverage: { chatsRead: 5, chatsSkipped: [], sessionsRead: 3, sessionsSkipped: 0, truncated: false },
  };
  const fetch = vi.fn(async () => Response.json({
    config: enabledConfig,
    available: true,
    readiness: { state: 'ready', source: 'local', checkedAt: 1796731800000 },
    candidates: [],
    proposals: [],
    run: currentRun,
    resultDelivery: { blocked: 0, retired: 1, unconfirmed: 2 },
  }));
  vi.stubGlobal('fetch', fetch);

  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, { bot: enabledBot, active: true, patchBot: vi.fn() })); });
  const statusText = mounted!.root.findAllByProps({ role: 'status' }).flatMap(node => node.children).join(' ');
  expect(statusText).toContain(t('botDefaults.oncallImproveResultBlocked', { count: 1 }));
  expect(statusText).toContain(t('botDefaults.oncallImproveResultUnconfirmed', { count: 2 }));
  const retry = mounted!.root.findAllByType('button').find(button => button.children.includes(t('botDefaults.oncallImproveRetryResultDelivery')))!;
  await act(async () => { retry.props.onClick(); });
  expect(fetch).toHaveBeenCalledWith(expect.stringContaining('/retry-result-delivery'), expect.objectContaining({ method: 'POST' }));
  const doneCard = mounted!.root.findByProps({ 'data-oncall-run-status': 'done' });
  expect(doneCard.findAllByType('span').some(node => node.children.join('') === t('botDefaults.oncallImproveRunDoneCoverage', { chats: 5, sessions: 3 }))).toBe(true);

  currentRun = { id: 'run-unknown', state: 'failed', error: 'custom_future_error', startedAt: 1796732000000 };
  await act(async () => { mounted!.unmount(); });
  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, { bot: enabledBot, active: true, patchBot: vi.fn() })); });
  const failedCard = mounted!.root.findByProps({ 'data-oncall-run-status': 'failed' });
  expect(failedCard.findAllByType('p').some(node => node.children.includes(t('botDefaults.oncallImproveRunErrorFallback', { code: 'custom_future_error' })))).toBe(true);
  expect(mounted!.root.findAllByProps({ 'data-action': 'switch-oncall-http-analyzer' })).toHaveLength(0);
});

it('shows how far a running review got instead of the generic started notice', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const enabledConfig = {
    enabled: true, time: '22:00', timezone: 'Asia/Shanghai', teamRole: true,
    analyzer: { kind: 'isolated-cli' as const }, skillPaths: [], playbookSkillName: 'oncall-playbook',
  };
  const enabledBot = { ...bot, oncallSelfImprovement: enabledConfig } as Parameters<typeof OncallImprovementSection>[0]['bot'];
  let run: Record<string, unknown> | null = null;
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith('/run') && init?.method === 'POST') {
      run = { id: 'run-p', state: 'running', startedAt: Date.now(), progress: { stage: 'analyzing', done: 1, total: 3 } };
      return Response.json({ status: 'claimed', id: 'run-p' });
    }
    return Response.json({ config: enabledConfig, available: true, candidates: [], proposals: [], run,
      readiness: { state: 'ready', source: 'local', checkedAt: 1796731800000 } });
  }));
  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, { bot: enabledBot, active: true, patchBot: vi.fn() })); });
  const root = mounted!.root;
  const runBtn = root.findAllByType('button').find(node => node.children.includes(t('botDefaults.oncallV2RunOnce')))!;
  await act(async () => { runBtn.props.onClick(); });
  const footer = () => root.findAllByType('small').filter(node => node.props.role === 'status').map(node => node.children.join(''));
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(footer().join(' ')).toContain(t('botDefaults.oncallImproveProgressAnalyzing', { done: 1, total: 3 }));
  }, { timeout: 5000 });
});

it('shows the saved unsupported analyzer and its failure without choosing a fallback', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const config = {
    enabled: true, time: '22:00', timezone: 'Asia/Shanghai', teamRole: true,
    analyzer: { kind: 'unsupported' as const }, skillPaths: [], playbookSkillName: 'oncall-playbook',
  };
  const enabledBot = { ...bot, oncallSelfImprovement: config } as Parameters<typeof OncallImprovementSection>[0]['bot'];
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    config, available: true, candidates: [], proposals: [],
    readiness: { state: 'ready', source: 'local', checkedAt: 1796731800000 },
    run: { id: 'preview', state: 'failed', error: 'analyzer_unsupported' },
  })));
  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, { bot: enabledBot, active: true, patchBot: vi.fn() })); });
  const root = mounted!.root;
  const analyzer = root.findAllByType('select').find(select => select.props.value === 'unsupported')!;
  expect(analyzer.findByProps({ value: 'unsupported', disabled: true })).toBeDefined();
  const failed = root.findByProps({ 'data-oncall-run-status': 'failed' });
  expect(failed.findAllByType('p').some(p => p.children.includes(t('botDefaults.oncallImproveRunError.analyzer_unsupported')))).toBe(true);
});

it('picks a review cycle: every day, weekdays, or chosen days of the week', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const config = { enabled: true, time: '22:00', timezone: 'Asia/Shanghai', teamRole: true,
    analyzer: { kind: 'isolated-cli' as const }, skillPaths: [], playbookSkillName: 'oncall-playbook' };
  const enabledBot = { ...bot, oncallSelfImprovement: config } as Parameters<typeof OncallImprovementSection>[0]['bot'];
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ config, available: true, candidates: [], proposals: [], run: null,
    readiness: { state: 'ready', source: 'local', checkedAt: 1796731800000 } })));
  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, { bot: enabledBot, active: true, patchBot: vi.fn() })); });
  const root = mounted!.root;
  const mode = (name: string) => root.findByProps({ 'data-oncall-frequency': name });
  const day = (n: number) => root.findAllByProps({ 'data-oncall-weekday': n });
  expect(mode('daily').props['aria-pressed']).toBe(true);
  expect(day(1)).toHaveLength(0);

  await act(async () => { mode('workdays').props.onClick(); });
  expect(mode('workdays').props['aria-pressed']).toBe(true);

  await act(async () => { mode('custom').props.onClick(); });
  expect(day(1)[0]!.props['aria-pressed']).toBe(true);
  expect(day(3)[0]!.props['aria-pressed']).toBe(false);
  await act(async () => { day(3)[0]!.props.onClick(); });
  expect(day(3)[0]!.props['aria-pressed']).toBe(true);
  // The last chosen day cannot be switched off.
  await act(async () => { day(1)[0]!.props.onClick(); });
  await act(async () => { day(3)[0]!.props.onClick(); });
  expect(day(3)[0]!.props['aria-pressed']).toBe(true);
});

it('edits the review prompt starting from the default and resets it', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { DEFAULT_ONCALL_REVIEW_PROMPT } = await import('../src/services/oncall-improvement/review-prompt.js');
  const config = { enabled: true, time: '22:00', timezone: 'Asia/Shanghai', teamRole: true,
    analyzer: { kind: 'isolated-cli' as const }, skillPaths: [], playbookSkillName: 'oncall-playbook' };
  const enabledBot = { ...bot, oncallSelfImprovement: config } as Parameters<typeof OncallImprovementSection>[0]['bot'];
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ config, available: true, candidates: [], proposals: [], run: null,
    readiness: { state: 'ready', source: 'local', checkedAt: 1796731800000 } })));
  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, { bot: enabledBot, active: true, patchBot: vi.fn() })); });
  const root = mounted!.root;
  const box = () => root.findByProps({ 'data-oncall-review-prompt': true });
  const reset = () => root.findByProps({ 'data-oncall-review-prompt-reset': true });
  expect(box().props.value).toBe(DEFAULT_ONCALL_REVIEW_PROMPT);
  expect(reset().props.disabled).toBe(true);
  await act(async () => { box().props.onChange({ currentTarget: { value: '只看排查步骤。' } }); });
  expect(box().props.value).toBe('只看排查步骤。');
  expect(reset().props.disabled).toBe(false);
  await act(async () => { reset().props.onClick(); });
  expect(box().props.value).toBe(DEFAULT_ONCALL_REVIEW_PROMPT);
});

it('settles claimed notice and 1.5s polling when another run supersedes latest state.run while inactive', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  try {
    const enabledConfig = {
      enabled: true, time: '22:00', timezone: 'Asia/Shanghai', teamRole: true,
      analyzer: { kind: 'isolated-cli' as const }, skillPaths: [], playbookSkillName: 'oncall-playbook',
    };
    const enabledBot = { ...bot, oncallSelfImprovement: enabledConfig } as Parameters<typeof OncallImprovementSection>[0]['bot'];
    let currentRun: { id: string; state: string; startedAt: number } = {
      id: 'run-old', state: 'done', startedAt: 1796731000000,
    };
    let getCount = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith('/run') && init?.method === 'POST') {
        return Response.json({ status: 'claimed', id: 'run-a' });
      }
      getCount += 1;
      return Response.json({
        config: enabledConfig,
        available: true,
        readiness: { state: 'ready', source: 'local', checkedAt: 1796731800000 },
        candidates: [],
        proposals: [],
        run: { ...currentRun },
      });
    }));

    const props = { bot: enabledBot, active: true, patchBot: vi.fn() };
    await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, props)); });
    const root = mounted!.root;
    const footerStatuses = () => root.findAllByType('small').filter(node => node.props.role === 'status').map(node => node.children.join(''));
    const runBtn = root.findAllByType('button').find(node => node.children.includes(t('botDefaults.oncallV2RunOnce')))!;

    // Trigger run-a while backend GET still returns the old baseline run-old/done.
    await act(async () => { runBtn.props.onClick(); });
    expect(footerStatuses()).toContain(t('botDefaults.oncallImproveRunStatus.claimed'));
    const countAfterClaim = getCount;
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(getCount).toBe(countAfterClaim + 1);
    expect(footerStatuses()).toContain(t('botDefaults.oncallImproveRunStatus.claimed'));

    // Go inactive while run-a finishes and another run-b overwrites latest state.run.
    await act(async () => { mounted!.update(createElement(OncallImprovementSection, { ...props, active: false })); });
    currentRun = { id: 'run-b', state: 'done', startedAt: 1796732500000 };
    const countWhileInactive = getCount;
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(getCount).toBe(countWhileInactive);

    // Returning active sees run-b/done: stale claimed notice clears and polling drops back from 1.5s to 4s.
    await act(async () => { mounted!.update(createElement(OncallImprovementSection, { ...props, active: true })); });
    expect(footerStatuses()).not.toContain(t('botDefaults.oncallImproveRunStatus.claimed'));
    const countAfterResume = getCount;
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(getCount).toBe(countAfterResume);
    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
    expect(getCount).toBe(countAfterResume + 1);
  } finally {
    vi.useRealTimers();
  }
});

it('shows latest superseded run status even when historical proposals exist', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const enabledConfig = {
    enabled: true, time: '22:00', timezone: 'Asia/Shanghai', teamRole: true,
    analyzer: { kind: 'isolated-cli' as const }, skillPaths: [], playbookSkillName: 'oncall-playbook',
  };
  const enabledBot = { ...bot, oncallSelfImprovement: enabledConfig } as Parameters<typeof OncallImprovementSection>[0]['bot'];
  const historicalProposal = {
    id: 'prop-old',
    version: 'v1',
    createdAt: 1796700000000,
    state: 'applied' as const,
    coverage: { chatsRead: 2, chatsSkipped: [], sessionsRead: 1, sessionsSkipped: 0, truncated: false },
    evidence: [],
    hasSnapshot: true,
    notification: 'sent' as const,
    edits: [{
      targetId: 'role',
      kind: 'role' as const,
      rationale: 'Keep triage concise',
      evidenceIds: [],
      diff: '@@ -1 +1 @@\n-old\n+new',
    }],
  };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    config: enabledConfig,
    available: true,
    readiness: { state: 'ready', source: 'local', checkedAt: 1796731800000 },
    candidates: [],
    proposals: [historicalProposal],
    run: { id: 'run-superseded', state: 'superseded', startedAt: 1796732600000 },
  })));

  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, { bot: enabledBot, active: true, patchBot: vi.fn() })); });
  const supersededCard = mounted!.root.findByProps({ 'data-oncall-run-status': 'superseded' });
  expect(supersededCard.findAllByType('span').some(node => node.children.join('') === t('botDefaults.oncallImproveRunSupersededHint'))).toBe(true);
  expect(mounted!.root.findAllByProps({ className: 'oncall-v2-proposals' })).toHaveLength(1);
});

it.each([true, false, undefined])('keeps the latest run result accurate on older proposal pages (has proposal: %s)', async runHasProposal => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const config = {
    enabled: true, time: '22:00', timezone: 'Asia/Shanghai', teamRole: true,
    analyzer: { kind: 'isolated-cli' as const }, skillPaths: [],
  };
  const enabledBot = { ...bot, oncallSelfImprovement: config };
  const proposal = {
    version: 'v1', createdAt: 1796700000000, state: 'applied', hasSnapshot: false, notification: 'sent', evidence: [], edits: [],
    coverage: { chatsRead: 1, chatsSkipped: [], sessionsRead: 1, sessionsSkipped: 0 },
  };
  const request = vi.fn(async (_method: string, url: string) => {
    const older = url.includes('?before=page-2');
    return { ok: true, body: {
      config, available: true, candidates: [], readiness: { state: 'ready', checkedAt: 1796731800000 },
      run: { id: runHasProposal === undefined ? undefined : 'latest-run', state: 'done' }, runHasProposal,
      proposals: [{ ...proposal, id: older || !runHasProposal ? 'old-run' : 'latest-run' }],
      nextCursor: older ? undefined : 'page-2',
    } };
  });
  await act(async () => {
    mounted = TestRenderer.create(createElement(BotProfileRequestContext.Provider, { value: request as any },
      createElement(OncallImprovementSection, { bot: enabledBot, active: true, patchBot: vi.fn() })));
  });
  const root = mounted!.root;
  const doneCards = () => root.findAllByProps({ 'data-oncall-run-status': 'done' });
  expect(doneCards()).toHaveLength(runHasProposal === false ? 1 : 0);
  const older = root.findAllByType('button').find(button => button.children.includes(t('botDefaults.oncallImproveOlder')))!;
  await act(async () => { older.props.onClick(); });
  expect(request).toHaveBeenCalledWith('GET', expect.stringContaining('?before=page-2'), undefined, expect.anything());
  expect(doneCards()).toHaveLength(runHasProposal === false ? 1 : 0);
});

it('offers follow consent without blocking an authorized review or expanding its scope', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const config: OncallSelfImprovementConfig = {
    enabled: true, time: '18:00', timezone: 'UTC', analyzer: { kind: 'isolated-cli' }, teamRole: true, skillPaths: [],
  };
  const readiness = { state: 'ready', source: 'local', missingFollowScopes: ['im:chat.members:write_only'] };
  const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({
    config, readiness, diagnostics: healthyDiagnostics, candidates: [], proposals: [],
  }));
  vi.stubGlobal('fetch', fetcher);
  let workspace: OncallReviewPanel | undefined;
  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, {
    bot: { ...bot, oncallSelfImprovement: config, ownerGroupFollow: { enabled: true } }, active: true, patchBot: vi.fn(),
    renderWorkspace: review => { workspace = review; return review.editor; },
  })); });
  const root = mounted!.root;
  expect(workspace?.accessNeeded).toBe(false);
  expect(workspace?.runReason).toBe('');
  expect(permissionItems(root)).toEqual([
    permissionItem('Messages'), permissionItem('Groups'), permissionItem('Invite', 'Pending'),
  ]);
  await act(async () => { improvementButton(root, 'oncallImproveCompleteAccess').props.onClick(); });
  const posts = fetcher.mock.calls.filter(([, init]) => init?.method === 'POST');
  expect(posts.map(([url]) => url.split('/').at(-1))).toEqual(['authorize']);
  expect(JSON.parse(String(posts[0]![1]!.body)).config).not.toHaveProperty('expansion');
});

it('can start consent during a slow background check and ignores its stale result', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let release!: (response: Response) => void;
  const slow = new Promise<Response>(resolve => { release = resolve; });
  const authUrl = 'https://accounts.example.test/authorize';
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/check')) return slow;
    if (url.endsWith('/authorize')) return Response.json({ readiness: { state: 'user_authorization_required' }, authUrl });
    return Response.json({ config: null, candidates: [], proposals: [] });
  }));
  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, {
    bot: expansionBot, active: true, patchBot: vi.fn(), onSummary: vi.fn(),
  })); });
  const root = mounted!.root;
  const consent = improvementButton(root, 'oncallV2Consent');
  expect(consent.props.disabled).toBe(false);
  await act(async () => { consent.props.onClick(); });
  await act(async () => { release(Response.json({ readiness: { state: 'ready' } })); });
  expect(root.findByProps({ href: authUrl })).toBeDefined();
});

it('keeps the tab and manual run key when renewing a stale ticket, then reuses the new ticket', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const config: OncallSelfImprovementConfig = {
    enabled: true, time: '18:00', timezone: 'UTC', teamRole: true, analyzer: { kind: 'isolated-cli' }, skillPaths: [],
  };
  const enabled = { ...bot, oncallSelfImprovement: config, oncallChatCount: 1 };
  const writes: RequestInit[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/run')) {
      writes.push(init!);
      return writes.length === 2 ? Response.json({ status: 'duplicate' })
        : Response.json({ error: 'control_csrf_invalid', renewedCsrf: 'fresh-ticket' }, { status: 403 });
    }
    return Response.json({ config, candidates: [], proposals: [], readiness: { state: 'ready', checkedAt: 1 } });
  }));
  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, {
    bot: enabled, active: true, patchBot: vi.fn(),
    renderWorkspace: review => createElement(OncallWorkbench, {
      bot: enabled, review, active: true, filtering: false, onClear: vi.fn(), onAdjustDirectory: vi.fn(),
      children: page => page === 'review' ? review.editor : null,
    }),
  })); });
  const root = mounted!.root;
  const run = () => act(async () => root.findByProps({ 'data-action': 'oncall-run' }).props.onClick());
  await run();
  expect(writes).toHaveLength(2);
  expect(JSON.parse(String(writes[0].body)).key).toBeTruthy();
  expect(writes[1].body).toEqual(writes[0].body);
  expect(new Headers(writes[1].headers).get('x-botmux-csrf')).toBe('fresh-ticket');
  expect(root.findByProps({ 'data-oncall-page': 'home' }).props['aria-current']).toBe('page');
  await run();
  expect(writes).toHaveLength(4);
  expect(new Headers(writes[2].headers).get('x-botmux-csrf')).toBe('fresh-ticket');
  await act(async () => root.findByProps({ 'data-oncall-page': 'review' }).props.onClick());
  expect(root.findByProps({ 'data-oncall-frequency': 'daily' }).props.disabled).toBe(false);
});

it.each(['legacy', 'open', 'diagnosed'])('separates original input, observations, findings and notes for a %s trace', async mode => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const row = { chatId: 'oc_demo', chatName: 'oc_demo', sessionId: 'incident', createdAt: new Date().toISOString(),
    turnCount: 3, ...(mode === 'legacy' ? { problem: 'Combined historical analysis' } : { signal: 'West checkout timeout' }) };
  const finding = 'Gateway timeout changed to 80 ms';
  const summary = { signal: row.signal, problem: row.problem, finding: mode === 'diagnosed' ? finding : undefined, notes: '- 350 failures\n- 350 commits\n\n![hidden](https://example.com/image.png)' };
  const text = 'original incident input';
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.includes('/api/groups')) return Response.json({ chats: [{ chatId: row.chatId, name: 'Checkout team' }] });
    if (url.includes('?session=')) return Response.json({ row, summary, origin: [{ kind: 'trigger', messageId: 'om_signal', text }],
      path: '/work/trace', skills: [], userSkills: [], repos: [] });
    return Response.json({ rows: [row], bytes: 200 });
  });
  await act(async () => { mounted = TestRenderer.create(createElement(TraceViewer, {
    bot: { ...bot, defaultOncall: { enabled: true, workingDir: '/work', traceDir: '/work/trace' } },
    active: true, expand: false, children: () => null,
  })); });
  const root = mounted!.root;
  const entry = root.findByProps({ className: 'oc-session' });
  expect(entry.findByType('strong').children).toEqual(['Checkout team']);
  await act(async () => entry.props.onClick());
  const dialog = root.findByType('dialog');
  expect(dialog.props['aria-label']).toBe('Checkout team');
  expect(dialog.findByProps({ className: 'oc-source-body' }).children).toEqual([text]);
  const notes = dialog.findByProps({ className: 'oc-notes' });
  expect(notes.props.open).toBeFalsy();
  const markup = notes.findByProps({ className: 'oc-trace-text' }).props.dangerouslySetInnerHTML.__html;
  expect(markup).toContain('<li>350 commits</li>');
  expect(markup).not.toContain('<img');
  function rendered(className: string) {
    return dialog.findAllByProps({ className })[0]?.findAllByProps({ className: 'oc-trace-text' })[0]?.props.dangerouslySetInnerHTML.__html;
  }
  if (mode === 'legacy') {
    expect(rendered('oc-findings')).toContain(row.problem);
    expect(rendered('oc-observation')).toBeUndefined();
  } else {
    expect(rendered('oc-observation')).toContain(row.signal);
    expect(rendered('oc-observation')).not.toContain(finding);
    expect(entry.findByProps({ className: 'oc-problem' }).children).toEqual([row.signal]);
  }
  if (mode === 'diagnosed') expect(rendered('oc-diagnosis')).toContain(finding);
  else expect(rendered('oc-diagnosis')).toBeUndefined();
});

it('saves and clears source registry commands in Advanced settings', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const config = { enabled: true, time: '22:00', timezone: 'UTC', teamRole: true,
    analyzer: { kind: 'isolated-cli' as const }, skillPaths: [] };
  const enabledBot = { ...bot, oncallSelfImprovement: config };
  let saved: typeof config & { skillRegistries?: Record<string, { latest: string[]; publish: string[] }> } = config;
  const request = vi.fn(async (method: string, _url: string, body?: { config: typeof saved }) => {
    if (method === 'PUT') saved = body!.config;
    return { ok: true, body: { config: saved, available: true, candidates: [], proposals: [], run: null,
      readiness: { state: 'ready', source: 'local', checkedAt: 1796731800000 } } };
  });
  await act(async () => {
    mounted = TestRenderer.create(createElement(BotProfileRequestContext.Provider, { value: request as any },
      createElement(OncallImprovementSection, { bot: enabledBot, active: true, patchBot: vi.fn() })));
  });
  const root = mounted!.root;
  const field = () => root.findByProps({ 'data-oncall-skill-registries': true });
  const save = () => root.findAllByType('button').find(node => node.children.includes(t('botDefaults.oncallV2SaveEnable')))!;
  const edit = (value: string) => act(async () => field().props.onChange({ currentTarget: { value } }));
  expect(field().props.value).toBe('');
  await edit('{');
  expect(save().props.disabled).toBe(true);
  const registries = {
    'example-registry': {
      latest: ['/example/latest', '{name}'],
      publish: ['/example/publish', '{name}', '{directory}', '{baseVersion}', '{version}'],
    },
  };
  await edit(JSON.stringify(registries));
  expect(save().props.disabled).toBe(false);
  await act(async () => save().props.onClick());
  expect(saved.skillRegistries).toEqual(registries);
  await edit('');
  await act(async () => save().props.onClick());
  expect(saved.skillRegistries).toBeUndefined();
});

it('pairs diagnostics with the same snapshot as the winning readiness', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const config: OncallSelfImprovementConfig = {
    enabled: true, time: '18:00', timezone: 'UTC', analyzer: { kind: 'isolated-cli' }, teamRole: true, skillPaths: [],
  };
  // The late /check is older and carries stale missing-app diagnostics; the
  // newer GET poll reports ready and, like production status(), has no diagnostics.
  const olderCheck = { state: 'app_permissions_required', source: 'local', checkedAt: 1000 };
  const newerPoll = { state: 'ready', source: 'local', checkedAt: 2000 };
  const staleDiagnostics = {
    appPermissions: { status: 'missing', scopes: [] },
    userPermissions: { status: 'granted', scopes: [] },
    redirect: { status: 'configured', url: null, settingsUrl: null },
    publication: { status: 'published' },
  } satisfies AuthorizationDiagnostics;
  let releaseCheck!: (response: Response) => void;
  const checkPromise = new Promise<Response>(resolve => { releaseCheck = resolve; });
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if ((init?.method ?? 'GET') === 'POST' && String(url).endsWith('/check')) return checkPromise;
    return Response.json({ ok: true, config, readiness: newerPoll, candidates: [], proposals: [] });
  });
  vi.stubGlobal('fetch', fetcher);
  await act(async () => {
    mounted = TestRenderer.create(createElement(OncallImprovementSection, {
      bot: { ...bot, oncallSelfImprovement: config }, active: true, patchBot: vi.fn(), onSummary: vi.fn(),
    }));
  });
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalled());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  await act(async () => {
    releaseCheck(Response.json({ ok: true, readiness: olderCheck, diagnostics: staleDiagnostics }));
    await checkPromise;
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  const root = mounted!.root;
  expect(improvementButton(root, 'oncallV2RunOnce').props.disabled).toBe(false);
});

it('keeps a saved isolated analyzer until the user explicitly switches the failed review', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const config: OncallSelfImprovementConfig = {
    enabled: true, time: '18:00', timezone: 'UTC', teamRole: true, skillPaths: [], analyzer: { kind: 'isolated-cli' },
  };
  const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({
    config, botCliEligible: true, candidates: [], proposals: [],
    run: { id: 'old', state: 'failed', error: 'isolated_cli_unsupported' },
  }));
  vi.stubGlobal('fetch', fetcher);
  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, {
    bot: { ...bot, oncallSelfImprovement: config }, active: true, patchBot: vi.fn(),
  })); });
  const root = mounted!.root;
  const analyzer = root.findAllByType('select').find(select => select.props.value === 'isolated-cli')!;
  expect(analyzer.props.value).toBe('isolated-cli');
  await act(async () => root.findByProps({ 'data-action': 'switch-oncall-bot-analyzer' }).props.onClick());
  expect(analyzer.props.value).toBe('bot-cli');
  expect(fetcher.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
});

it('tracks wikiInboxEnabled dirty state in sameOncallImprovementConfig and toggles it cleanly on save', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const base: OncallSelfImprovementConfig = {
    enabled: true, time: '18:00', timezone: 'UTC', analyzer: { kind: 'isolated-cli' }, teamRole: true, skillPaths: [],
  };
  expect(sameOncallImprovementConfig(base, { ...base, wikiInboxEnabled: false })).toBe(true);
  expect(sameOncallImprovementConfig(base, { ...base, wikiInboxEnabled: true })).toBe(false);
  expect(sameOncallImprovementConfig({ ...base, wikiInboxEnabled: true }, { ...base, wikiInboxEnabled: true })).toBe(true);

  let savedConfig: OncallSelfImprovementConfig = base;
  const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as { config: OncallSelfImprovementConfig };
      savedConfig = body.config;
      return Response.json({ config: savedConfig, candidates: [], proposals: [], readiness: { state: 'ready', checkedAt: 1 } });
    }
    return Response.json({ config: savedConfig, candidates: [], proposals: [], readiness: { state: 'ready', checkedAt: 1 } });
  });
  vi.stubGlobal('fetch', fetcher);
  const wikiBot = { ...bot, compiledWiki: { root: '/srv/fixture-wiki' }, oncallSelfImprovement: base };
  await act(async () => {
    mounted = TestRenderer.create(createElement(OncallImprovementSection, {
      bot: wikiBot, active: true, patchBot: vi.fn(),
    }));
  });
  const root = mounted!.root;
  const footer = () => root.findByType('footer');
  const toggle = () => root.findByProps({ 'data-oncall-wiki-inbox-toggle': true });
  expect(toggle().props.checked).toBe(false);
  expect(footer().props['data-changed']).toBeUndefined();

  await act(async () => toggle().props.onChange({ currentTarget: { checked: true } }));
  expect(toggle().props.checked).toBe(true);
  expect(footer().props['data-changed']).toBe(true);

  await act(async () => improvementButton(root, 'oncallV2SaveEnable').props.onClick());
  expect(savedConfig.wikiInboxEnabled).toBe(true);
  expect(footer().props['data-changed']).toBeUndefined();

  await act(async () => toggle().props.onChange({ currentTarget: { checked: false } }));
  expect(footer().props['data-changed']).toBe(true);
  await act(async () => improvementButton(root, 'oncallV2SaveEnable').props.onClick());
  expect(savedConfig.wikiInboxEnabled).toBeUndefined();
});

it('renders full wikiNotes with truncation badge and rollback notice, supports default-checked one-click and mixed/wiki-only approval', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const collectText = (node: unknown, out: string[] = []): string[] => {
    if (typeof node === 'string' || typeof node === 'number') out.push(String(node));
    if (Array.isArray(node)) node.forEach(child => collectText(child, out));
    else if (node && typeof node === 'object' && 'children' in (node as Record<string, unknown>)) {
      collectText((node as { children: unknown }).children, out);
    }
    return out;
  };
  const config: OncallSelfImprovementConfig = {
    enabled: true, time: '18:00', timezone: 'UTC', analyzer: { kind: 'isolated-cli' }, teamRole: true, skillPaths: [], wikiInboxEnabled: true,
  };
  const longMarker = 'TAIL_MARKER_PAST_220_CHARS';
  const longBody = `${'A'.repeat(240)} ${longMarker}`;
  const truncatedBody = Array.from({ length: 40 }, (_, i) => `Line ${i + 1}`).join('\n');
  const approveBodies: Array<Record<string, unknown>> = [];
  const proposals = [
    {
      id: 'prop-mixed',
      version: 'v-mixed',
      createdAt: Date.parse('2026-12-19T01:00:00.000Z'),
      state: 'pending' as const,
      coverage: { chatsRead: 2, chatsSkipped: [], sessionsRead: 1, sessionsSkipped: 0, truncated: false },
      evidence: [{ id: 'ev-1', source: 'oncall', at: Date.parse('2026-12-19T00:30:00.000Z'), sessionId: 'sess-1' }],
      hasSnapshot: false,
      notification: 'sent' as const,
      wikiRoot: '/srv/fixture-wiki',
      edits: [{ targetId: 'team-role', kind: 'role' as const, rationale: 'Tighten SOP', evidenceIds: ['ev-1'], diff: '+Check pool' }],
      wikiNotes: [
        { entity: 'order-service', kind: 'entity' as const, title: 'Long note', body: longBody, confidence: 'high' as const, evidenceIds: ['ev-1'] },
        { entity: 'billing-service', kind: 'pattern' as const, title: 'Truncated note', body: truncatedBody, confidence: 'medium' as const, evidenceIds: ['ev-1'] },
      ],
    },
  ];
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).endsWith('/approve') && init?.method === 'POST') {
      approveBodies.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true, state: 'approved' }, { status: 202 });
    }
    return Response.json({ config, candidates: [], proposals, readiness: { state: 'ready', checkedAt: 1 } });
  });
  vi.stubGlobal('fetch', fetcher);
  await act(async () => {
    mounted = TestRenderer.create(createElement(OncallImprovementSection, {
      bot: { ...bot, oncallSelfImprovement: config }, active: true, patchBot: vi.fn(),
    }));
  });
  const root = mounted!.root;
  const fullText = collectText(mounted!.toJSON()).join(' ');
  expect(fullText).toContain('order-service');
  expect(fullText).toContain('billing-service');
  expect(fullText).toContain('high');
  expect(fullText).toContain('ev-1');
  expect(fullText).toContain(longMarker);
  expect(root.findAllByProps({ 'data-oncall-wiki-truncated': true })).toHaveLength(1);
  expect(root.findAllByProps({ 'data-oncall-wiki-rollback-notice': true }).length).toBeGreaterThan(0);

  // Feishu preview card for mixed proposal mirrors the real four actions and updated Wiki help.
  const mixedPreviewActions = collectText(root.findByProps({ className: 'oncall-v2-preview-actions' }).children).join(' ');
  expect(mixedPreviewActions).toContain(t('botDefaults.oncallV2ApplyChangesOnly'));
  expect(mixedPreviewActions).toContain(t('botDefaults.oncallV2ApplyWikiNotesOnly'));
  expect(mixedPreviewActions).toContain(t('botDefaults.oncallV2ApplyChangesAndWiki'));
  expect(mixedPreviewActions).toContain(t('botDefaults.oncallV2Reject'));
  expect(mixedPreviewActions).not.toContain(t('botDefaults.oncallV2ApplyAll'));
  expect(mixedPreviewActions.indexOf(t('botDefaults.oncallV2ApplyChangesOnly')))
    .toBeLessThan(mixedPreviewActions.indexOf(t('botDefaults.oncallV2ApplyWikiNotesOnly')));
  expect(mixedPreviewActions.indexOf(t('botDefaults.oncallV2ApplyWikiNotesOnly')))
    .toBeLessThan(mixedPreviewActions.indexOf(t('botDefaults.oncallV2ApplyChangesAndWiki')));
  const mixedFeishuAside = collectText(root.findByProps({ className: 'oncall-v2-feishu' }).children).join(' ');
  expect(mixedFeishuAside).toContain(t('botDefaults.oncallV2FeishuHelpWithWiki'));
  expect(mixedFeishuAside).toContain(t('botDefaults.oncallV2FeishuTotalWithWiki', { edits: 1, notes: 2 }));

  // Checked by default for smooth one-click approval: top "Apply all" sends includeWikiNotes: true.
  const includeBox = () => root.findByProps({ 'data-oncall-wiki-include': true });
  expect(includeBox().props.checked).toBe(true);
  await act(async () => improvementButton(root, 'oncallV2ApplyAll').props.onClick());
  expect(approveBodies.at(-1)).toEqual({
    id: 'prop-mixed', version: 'v-mixed', selected: ['team-role'], includeWikiNotes: true,
  });

  // Unchecking makes BOTH bottom approve and top approve respect includeWikiNotes: false.
  await act(async () => includeBox().props.onChange({ currentTarget: { checked: false } }));
  const approveSelected = root.findAllByType('button').find(btn => collectText(btn.children).join('').includes(t('botDefaults.oncallImproveApprove')))!;
  await act(async () => approveSelected.props.onClick());
  expect(approveBodies.at(-1)).toEqual({
    id: 'prop-mixed', version: 'v-mixed', selected: ['team-role'], includeWikiNotes: false,
  });

  // Top primary button reflects "Apply edits only" and sends includeWikiNotes: false when unchecked.
  await act(async () => improvementButton(root, 'oncallV2ApplyChangesOnly').props.onClick());
  expect(approveBodies.at(-1)).toEqual({
    id: 'prop-mixed', version: 'v-mixed', selected: ['team-role'], includeWikiNotes: false,
  });
  await act(async () => mounted?.unmount());
  mounted = undefined;

  // Wiki-only proposal: checked by default (one-click); unchecking disables both approve buttons.
  approveBodies.length = 0;
  const wikiOnlyProposal = { ...proposals[0]!, id: 'prop-wiki-only', version: 'v-wo', edits: [] };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).endsWith('/approve') && init?.method === 'POST') {
      approveBodies.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true, state: 'approved' }, { status: 202 });
    }
    return Response.json({ config, candidates: [], proposals: [wikiOnlyProposal], readiness: { state: 'ready', checkedAt: 1 } });
  }));
  await act(async () => {
    mounted = TestRenderer.create(createElement(OncallImprovementSection, {
      bot: { ...bot, oncallSelfImprovement: config }, active: true, patchBot: vi.fn(),
    }));
  });
  const woRoot = mounted!.root;
  const woPreviewActions = collectText(woRoot.findByProps({ className: 'oncall-v2-preview-actions' }).children).join(' ');
  expect(woPreviewActions).toContain(t('botDefaults.oncallV2ApplyWikiNotes'));
  expect(woPreviewActions).toContain(t('botDefaults.oncallV2Reject'));
  expect(woPreviewActions).not.toContain(t('botDefaults.oncallV2ApplyAll'));
  expect(woPreviewActions).not.toContain(t('botDefaults.oncallV2ApplyChangesOnly'));
  expect(collectText(woRoot.findByProps({ className: 'oncall-v2-feishu' }).children).join(' '))
    .toContain(t('botDefaults.oncallV2FeishuHelpWithWiki'));
  const woInclude = () => woRoot.findByProps({ 'data-oncall-wiki-include': true });
  const woApplyAll = () => woRoot.findAllByType('button').find(btn => collectText(btn.children).join('').includes(t('botDefaults.oncallV2ApplyAllWiki', { count: 2 })))!;
  const woApprove = () => woRoot.findAllByType('button').find(btn => collectText(btn.children).join('').includes(t('botDefaults.oncallImproveApprove')))!;
  expect(woInclude().props.checked).toBe(true);
  expect(woApplyAll().props.disabled).toBe(false);
  expect(woApprove().props.disabled).toBe(false);

  await act(async () => woApplyAll().props.onClick());
  expect(approveBodies.at(-1)).toEqual({
    id: 'prop-wiki-only', version: 'v-wo', selected: [], includeWikiNotes: true,
  });

  await act(async () => woInclude().props.onChange({ currentTarget: { checked: false } }));
  expect(woApplyAll().props.disabled).toBe(true);
  expect(woApprove().props.disabled).toBe(true);
  await act(async () => mounted?.unmount());
  mounted = undefined;

  // Edits-only proposal (no Wiki notes): Feishu preview keeps "Apply all" + Reject + standard help.
  const editsOnlyProposal = { ...proposals[0]!, id: 'prop-edits-only', version: 'v-eo', wikiNotes: [] };
  vi.stubGlobal('fetch', vi.fn(async () => (
    Response.json({ config, candidates: [], proposals: [editsOnlyProposal], readiness: { state: 'ready', checkedAt: 1 } })
  )));
  await act(async () => {
    mounted = TestRenderer.create(createElement(OncallImprovementSection, {
      bot: { ...bot, oncallSelfImprovement: config }, active: true, patchBot: vi.fn(),
    }));
  });
  const eoRoot = mounted!.root;
  const eoPreviewActions = collectText(eoRoot.findByProps({ className: 'oncall-v2-preview-actions' }).children).join(' ');
  expect(eoPreviewActions).toContain(t('botDefaults.oncallV2ApplyAll'));
  expect(eoPreviewActions).toContain(t('botDefaults.oncallV2Reject'));
  expect(collectText(eoRoot.findByProps({ className: 'oncall-v2-feishu' }).children).join(' '))
    .toContain(t('botDefaults.oncallV2FeishuHelp'));
});

it('renders a standalone trace header when Oncall is off on traces page, and restores full workbench on switch or view-oncall', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const ordinaryBot = { ...bot, larkAppId: 'cli_ordinary', botName: 'Codex', defaultOncall: { enabled: false } };
  const oncallBot = { ...bot, larkAppId: 'cli_oncall', botName: 'OncallBot', defaultOncall: { enabled: true, workingDir: '/tmp' } };
  const review: OncallReviewPanel = {
    view: null, editor: null, history: null, run: vi.fn(), pendingCount: 0, notice: '', busy: false, running: false, runNotice: '',
    accessNeeded: false, accessReason: '', loading: false, runReason: 'disabled', saved: null, schedule: '',
    preview: vi.fn(), firstPage: vi.fn(), proposalLabel: vi.fn(),
  };
  const back = vi.fn();
  const selectBot = vi.fn();
  const onOpenMemory = vi.fn();
  const target = { tab: 'oncall' as const, section: { id: 'oncall-traces' } as any, field: 'ocTrace.record' };
  const render = (current: typeof bot, filtering = false) => createElement(OncallWorkbench, {
    bot: current, bots: [ordinaryBot, oncallBot], selectBot, back, onOpenMemory, review, target,
    active: true, filtering, onClear: vi.fn(), onAdjustDirectory: vi.fn(), children: () => null,
  });

  await act(async () => { mounted = TestRenderer.create(render(ordinaryBot)); });
  const root = mounted!.root;
  expect(root.findByProps({ className: 'oc-board' }).props['data-standalone-traces']).toBe('true');
  expect(root.findByType('h2').children).toEqual([t('oncallBoard.traces')]);
  expect(root.findAllByProps({ className: 'oc-status is-off' })).toHaveLength(0);
  expect(root.findAllByType('nav')).toHaveLength(0);
  expect(root.findAllByType(DropdownField).some(field => field.props.dataInput === 'oncallBot')).toBe(true);

  await act(async () => root.findByProps({ 'data-action': 'open-memory' }).props.onClick());
  expect(onOpenMemory).toHaveBeenCalledTimes(1);

  // Switching to an Oncall-enabled bot seamlessly restores the 6-tab workbench.
  await act(async () => mounted!.update(render(oncallBot)));
  expect(root.findByProps({ className: 'oc-board' }).props['data-standalone-traces']).toBeUndefined();
  expect(root.findAllByType('nav')).toHaveLength(1);
  expect(root.findAll(node => typeof node.props['data-oncall-page'] === 'string')).toHaveLength(6);

  // Switching back to ordinary bot restores standalone trace header; clicking view-oncall goes to home with full nav.
  await act(async () => mounted!.update(render(ordinaryBot)));
  expect(root.findAllByType('nav')).toHaveLength(0);
  await act(async () => root.findByProps({ 'data-action': 'open-oncall' }).props.onClick());
  expect(root.findByProps({ className: 'oc-board' }).props['data-oc-page']).toBe('home');
  expect(root.findByProps({ className: 'oc-board' }).props['data-standalone-traces']).toBeUndefined();
  expect(root.findAllByType('nav')).toHaveLength(1);
});

it('uses botName to suggest distinct default trace directories when no working directory is configured', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const ordinaryBot = { ...bot, larkAppId: 'cli_codex', botName: 'Codex Bot', defaultWorkingDir: undefined, defaultOncall: { enabled: false } };
  await act(async () => {
    mounted = TestRenderer.create(createElement(TraceSettings, { bot: ordinaryBot, saved: vi.fn() }));
  });
  const root = mounted!.root;
  await act(async () => root.findByProps({ 'data-input': 'traceEnabled' }).props.onChange({ target: { checked: true } }));
  const input = () => root.findByProps({ 'data-input': 'oncallTraceDir' });
  expect(input().props.value).toBe('~/botmux-trace-codex-bot');
  await act(async () => input().props.onChange({ target: { value: '/custom' } }));
  await act(async () => root.findByProps({ 'data-action': 'suggest-oncall-trace-dir' }).props.onClick());
  expect(input().props.value).toBe('~/botmux-trace-codex-bot');
});
