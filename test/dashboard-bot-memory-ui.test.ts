import React from 'react';
import Renderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import { currentBotCliFailureMessages } from '../src/services/oncall-improvement/cli-diagnostics.js';
import { memoryErrorKey } from '../src/dashboard/web/bot-memory-types.js';
import { BotMemoryPanel } from '../src/dashboard/web/bot-memory-panel.js';
import { BotDefaultsPage } from '../src/dashboard/web/bot-defaults-page.js';
import { DropdownMenu } from '../src/dashboard/web/dashboard-components.js';
import { toast } from '../src/dashboard/web/toast.js';
import { confirm } from '../src/dashboard/web/confirm-modal.js';
import { holdHashNavigation, pendingLeavePrompt } from '../src/dashboard/web/leave-guard.js';
import { t, ui } from '../src/dashboard/web/ui.js';

vi.mock('../src/dashboard/web/confirm-modal.js', () => ({ confirm: vi.fn(async () => true) }));
vi.mock('../src/dashboard/web/toast.js', () => ({ toast: vi.fn() }));
vi.mock('../src/dashboard/web/control-csrf.js', () => ({
  controlCsrfHeaders: () => ({ 'x-botmux-csrf': 'first' }),
}));
beforeEach(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
const label = (key: string) => t('botMemory.' + key);
const base = '/api/bots/a/memory';
const page = (name: string) => ({
  ok: true,
  path: 'topics/' + name + '.md',
  kind: 'page',
  title: name,
  summary: 'summary ' + name,
  body: '**' + name + '**',
  etag: 'revision-' + name,
  category: 'topic',
  editable: true,
  deletable: true,
  updatedAt: new Date().toISOString(),
  lineCount: 1,
});
const overview = {
  ok: true,
  enabled: true,
  source: 'bot',
  traceSupported: true,
  traceIncludePrivate: false,
  root: '/records',
  entries: [page('Alpha'), page('Beta')],
  stats: { pageCount: 2, inboxCount: 1, pendingTraceCount: 2, lastCompiledAt: null as string | null },
  autoCompile: { enabled: false, intervalMinutes: 60 },
};
const off = { ...overview, enabled: false, source: 'none', entries: [] };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const patchBot = vi.fn();
const panel = (id = 'a', apiOnly = false, active = true) =>
  React.createElement(BotMemoryPanel, { active, bot: { larkAppId: id, apiOnly }, patchBot });
let renderer: Renderer.ReactTestRenderer;
const requests = vi.fn<(url: string, init: RequestInit) => Response | Promise<Response>>();
async function mount(data: unknown = overview, apiOnly = false, onEnabledChange?: (enabled: boolean) => void) {
  requests.mockImplementation((url) =>
    json(url.includes('/page?') ? page(url.includes('Beta') ? 'Beta' : 'Alpha') : data),
  );
  vi.stubGlobal('fetch', requests);
  await act(async () => {
    renderer = Renderer.create(React.cloneElement(panel('a', apiOnly), { onEnabledChange }));
  });
}
afterEach(() => {
  act(() => renderer?.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  requests.mockReset();
});
const all = (type: string) => renderer.root.findAll((n) => n.type === type);
const text = (n: ReactTestInstance): string =>
  n.children.map((c) => (typeof c === 'string' ? c : text(c))).join('');
const button = (key: string) => all('button').find((n) => text(n).startsWith(label(key)))!;
async function click(n: ReactTestInstance) {
  expect(n.props.disabled).not.toBe(true);
  await act(async () => {
    await n.props.onClick();
  });
}
const press = (key: string) => click(button(key));
async function change(n: ReactTestInstance, value: string | boolean) {
  await act(async () => n.props.onChange({ target: { value, checked: value } }));
}
function write(method: string, route: string) {
  const call = requests.mock.calls.find(([url, init]) => url === base + route && init.method === method);
  expect(call).toBeDefined();
  const init = call![1];
  expect(new Headers(init.headers).get('x-botmux-csrf')).toBeTruthy();
  return init.body ? JSON.parse(String(init.body)) : undefined;
}
it('reports inherited global memory as enabled to the Advanced disclosure badge', async () => {
  const onEnabledChange = vi.fn();
  await mount({ ...overview, source: 'global', root: '/shared/memory', inheritedGlobalRoot: '/shared/memory' }, false, onEnabledChange);
  expect(onEnabledChange).toHaveBeenLastCalledWith(true);
});

it.each([false, true])(
  'preserves private recording policy when saved=%s and patches the bot after enabling',
  async (saved) => {
    await mount({ ...off, hasSavedTracePolicy: saved });
    expect(all('input')).toHaveLength(saved ? 0 : 1);
    if (saved) expect(text(renderer.root)).toContain(label('preserve'));
    else expect(all('input')[0].props.checked).toBe(false);
    const config = { root: '/records' };
    requests
      .mockReturnValueOnce(json({ ok: false, error: 'control_csrf_invalid', renewedCsrf: 'second' }, 403))
      .mockReturnValueOnce(json({ ...overview, compiledWiki: config }));
    await press('enable');
    expect(write('POST', '/enable')).toEqual(saved ? {} : { includePrivate: false });
    const calls = requests.mock.calls.filter(([url]) => url.endsWith('/enable'));
    expect(calls.map(([, init]) => new Headers(init.headers).get('x-botmux-csrf'))).toEqual(['first', 'second']);
    expect(patchBot).toHaveBeenCalledWith('a', { compiledWiki: config });
  },
);
it('blocks unreadable global settings and skips API-only requests', async () => {
  await mount({ ...off, globalConfigUnreadable: true });
  expect(button('enable').props.disabled).toBe(true);
  await act(async () => renderer.update(panel('b', true)));
  expect(requests).toHaveBeenCalledTimes(1);
  expect(text(renderer.root)).toContain(label('api'));
});
it('offers repair and leaves existing recording settings alone', async () => {
  await mount({ ...off, needsRepair: true, source: 'bot', traceEnabled: true });
  expect(all('input')).toHaveLength(0);
  expect(button('unbind')).toBeDefined();
  await press('rebuild');
  expect(write('POST', '/enable')).toEqual({});
});
it('groups, searches and hides system files, ignores a late page and sanitizes Markdown', async () => {
  await mount({
    ...overview,
    entries: [
      ...overview.entries,
      ...['index.md', 'SCHEMA.md', 'log.md'].map((path) => ({ ...page(path), kind: 'meta', path })),
    ],
  });
  const items = () => renderer.root.findAllByProps({ className: 'bm-mem-item' });
  expect(all('h3').map(text)).toEqual([label('topic')]);
  expect(items().map(text)).toEqual(['Alphasummary Alpha', 'Betasummary Beta', label('index')]);
  await press('show');
  expect(items()).toHaveLength(5);
  await change(all('input')[0], 'SUMMARY B');
  expect(items().map(text)).toEqual(['Betasummary Beta']);
  await click(renderer.root.findByProps({ 'aria-label': label('clear') }));
  let finish!: (r: Response) => void;
  requests
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    )
    .mockReturnValueOnce(
      json({
        ...page('Alpha'),
        body: '**safe** <img src=x onerror=alert()> <script>run()</script> [x](javascript:evil) [y](data:text/html,evil) ![pic](https://example.org) [ok](https://example.org)',
      }),
    );
  await click(items()[1]);
  await click(items()[0]);
  await act(async () => finish(json(page('Beta'))));
  const html = all('article')[0].props.dangerouslySetInnerHTML.__html;
  expect(html).toContain('<strong>safe</strong>');
  expect(html).toContain('&lt;script&gt;');
  expect(html).not.toMatch(/<(img|script)|href=["'](?:javascript|data):/i);
  expect(html).toContain('href="https://example.org');
});
it.each([false, true])('saves only the intended draft fields (pending=%s)', async (later) => {
  await mount();
  await press('add');
  const dialog = all('dialog')[0];
  const inputs = dialog.findAllByType('input');
  expect(inputs).toHaveLength(2);
  expect(inputs[1].props.checked).toBe(false);
  expect(dialog.findAllByType('textarea')).toHaveLength(1);
  expect(dialog.findAllByType('button').filter((b) => b.props['aria-pressed'] !== undefined)).toHaveLength(5);
  await change(inputs[0], 'Title');
  await change(all('textarea')[0], 'Body');
  await press('decision');
  if (later) await change(inputs[1], true);
  requests.mockReturnValueOnce(json(page('Beta')));
  await press('saveNew');
  expect(later ? write('POST', '/notes') : write('PUT', '/page')).toEqual({
    title: 'Title',
    body: 'Body',
    [later ? 'kind' : 'category']: 'decision',
  });
  expect(all('dialog')).toHaveLength(0);
  expect(all('h2').map(text)).toContain('Beta');
});
async function submitOverlongNote() {
  await press('add');
  const dialogs = () => all('dialog').filter(dialog => dialog.props['aria-label'] === label('new'));
  const [dialog] = dialogs();
  const [title, pending] = dialog.findAllByType('input');
  const body = Array.from({ length: 60 }, (_, i) => `Line ${i + 1}`).join('\n');
  await change(title, 'Long note');
  await change(dialog.findByType('textarea'), body);
  await press('decision');
  await change(pending, true);
  requests.mockReturnValueOnce(json({ ok: false, error: 'note_too_long', maxLines: 50 }, 400));
  await press('saveNew');
  expect(write('POST', '/notes')).toEqual({ title: 'Long note', body, kind: 'decision' });
  function expectDraft() {
    expect(dialogs()).toEqual([dialog]);
    expect(title.props.value).toBe('Long note');
    expect(dialog.findByType('textarea').props.value).toBe(body);
    expect(pending.props.checked).toBe(true);
    expect(button('decision').props['aria-pressed']).toBe(true);
    expect(text(dialog.findByProps({ role: 'alert' }))).toBe(label('error.note_too_long'));
  }
  expectDraft();
  return { dialog, pending, body, expectDraft };
}

it('keeps an overlong note open with its draft and allows saving it directly', async () => {
  await mount();
  const { pending, body } = await submitOverlongNote();

  await change(pending, false);
  requests.mockReturnValueOnce(json(page('Beta')));
  await press('saveNew');
  expect(write('PUT', '/page')).toEqual({ title: 'Long note', body, category: 'decision' });
  expect(all('dialog')).toHaveLength(0);
  expect(pendingLeavePrompt()).toBeNull();
});

it.each(['cancel', 'Escape', 'backdrop'])('guards an overlong note when dismissed via %s', async (action) => {
  await mount();
  const { dialog, expectDraft } = await submitOverlongNote();
  const cancel = new Event('cancel', { cancelable: true });
  const dismiss = () => {
    if (action === 'cancel') return button('cancel').props.onClick();
    if (action === 'Escape') return dialog.props.onCancel(cancel);
    dialog.props.onClick({ target: dialog, currentTarget: dialog });
  };
  let answer!: (discard: boolean) => void;
  vi.mocked(confirm).mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
  await act(async () => { void dismiss(); });
  if (action === 'Escape') expect(cancel.defaultPrevented).toBe(true);
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ ...pendingLeavePrompt(), danger: true }));
  expectDraft();
  await act(async () => answer(false));
  expectDraft();

  await act(async () => { await dismiss(); });
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(all('dialog')).toHaveLength(0);
  expect(pendingLeavePrompt()).toBeNull();
});

it('keeps an overlong note until leaving the page is approved', async () => {
  const target = new EventTarget();
  const from = '#/bot-defaults?tab=memory';
  const to = '#/agents';
  const location = { hash: from };
  vi.stubGlobal('window', target);
  vi.stubGlobal('location', location);
  vi.stubGlobal('history', { replaceState: (_state: unknown, _title: string, hash: string) => { location.hash = hash; } });
  await mount();
  const { expectDraft } = await submitOverlongNote();
  const beforeUnload = new Event('beforeunload', { cancelable: true });
  Object.defineProperty(beforeUnload, 'returnValue', { value: '', writable: true, configurable: true });
  target.dispatchEvent(beforeUnload);
  expect(beforeUnload.defaultPrevented).toBe(true);

  const navigate = async () => {
    await act(async () => {
      location.hash = to;
      expect(holdHashNavigation(from, to)).toBe(true);
      expect(location.hash).toBe(from);
    });
  };
  let answer!: (discard: boolean) => void;
  vi.mocked(confirm).mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
  await navigate();
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: label('discard'), danger: true }));
  expectDraft();
  await act(async () => answer(false));
  expect(location.hash).toBe(from);
  expectDraft();

  await navigate();
  expect(location.hash).toBe(to);
  expect(holdHashNavigation(from, to)).toBe(false);
  await act(async () => renderer.update(React.createElement('div')));
  expect(all('dialog')).toHaveLength(0);
  expect(pendingLeavePrompt()).toBeNull();
});

async function mountDefaults() {
  requests.mockImplementation(async (url) => {
    if (url === '/api/bots') return json({ bots: [{ larkAppId: 'a' }, { larkAppId: 'b' }] });
    if (url.includes('/memory/page?')) return json(page('Alpha'));
    if (url.endsWith('/memory')) return json(overview);
    if (url.endsWith('/session-env')) return json({
      ok: true, scope: 'bot', rows: [], reserved: { keys: [], prefixes: [] }, redactedHostKeys: [], conflicts: [],
    });
    return json({ ok: true });
  });
  vi.stubGlobal('fetch', requests);
  await act(async () => { renderer = Renderer.create(React.createElement(BotDefaultsPage)); });
  await click(renderer.root.findByProps({ id: 'bd-tab-advanced' }));
  const disclosure = renderer.root.findByProps({ 'data-bd-advanced-tool': 'bot-memory' });
  expect(disclosure.props.open).toBe(false);
  await act(async () => disclosure.props.onToggle({ currentTarget: { open: true } }));
}

it('asks before switching bots with an overlong note', async () => {
  await mountDefaults();
  const { expectDraft } = await submitOverlongNote();
  const selector = () => renderer.root.findAllByType(DropdownMenu).find(node => node.props.id === 'bd-bot-selector')!;
  const switchBot = () => act(async () => { await selector().props.onChange('lark:b'); });
  vi.mocked(confirm).mockResolvedValueOnce(false);
  await switchBot();
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: label('discard'), danger: true }));
  expect(selector().props.value).toBe('lark:a');
  expectDraft();

  await switchBot();
  expect(selector().props.value).toBe('lark:b');
  expect(all('dialog').some(dialog => dialog.props['aria-label'] === label('new'))).toBe(false);
  expect(pendingLeavePrompt()).toBeNull();
});

it.each([
  { draft: 'edit', via: 'tab' },
  { draft: 'add', via: 'tab' },
  { draft: 'edit', via: 'summary' },
  { draft: 'add', via: 'summary' },
])('asks before leaving a memory $draft draft via the $via', async ({ draft, via }) => {
  await mountDefaults();
  const advancedTab = () => renderer.root.findByProps({ id: 'bd-tab-advanced' });
  const memoryPanel = () => renderer.root.findByProps({ id: 'bd-section-bot-memory' });
  await click(memoryPanel().findAllByType('button').find(node => text(node).startsWith(label(draft)))!);
  const destination = () => renderer.root.findByProps({ id: 'bd-tab-common' });
  const navigate = () => via === 'tab'
    ? destination().props.onClick()
    : renderer.root.findByProps({ 'data-bd-summary': 'agent' }).props.onClick();
  const textarea = memoryPanel().findByType('textarea');
  await change(textarea, 'Keep this draft until I decide');
  const prompt = pendingLeavePrompt();
  expect(prompt).not.toBeNull();

  function expectDraft() {
    expect(advancedTab().props['aria-selected']).toBe(true);
    expect(destination().props['aria-selected']).toBe(false);
    expect(textarea.props.value).toBe('Keep this draft until I decide');
    expect(pendingLeavePrompt()).toEqual(prompt);
  }

  let answer!: (discard: boolean) => void;
  vi.mocked(confirm).mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
  await act(async () => { void navigate(); });
  expect(confirm).toHaveBeenCalledExactlyOnceWith({ ...prompt, danger: true, cancelLabel: label('cancel') });
  expectDraft();
  await act(async () => answer(false));
  expectDraft();

  await act(async () => { await navigate(); });
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(destination().props['aria-selected']).toBe(true);
  expect(pendingLeavePrompt()).toBeNull();
  await act(async () => { expect(advancedTab().props.onClick()).toBeUndefined(); });
  expect(advancedTab().props['aria-selected']).toBe(true);
  expect(memoryPanel().findAllByType('textarea')).toHaveLength(0);
  await act(async () => { expect(navigate()).toBeUndefined(); });
  expect(destination().props['aria-selected']).toBe(true);
  expect(confirm).toHaveBeenCalledTimes(2);
});

it.each([
  { title: '  ', body: '\n ', dirty: false },
  { title: 'Title', body: '', dirty: true },
  { title: '', body: 'Text', dirty: true },
])('guards a new draft only when it contains text (%j)', async ({ title, body, dirty }) => {
  await mount();
  await press('add');
  const dialog = all('dialog')[0];
  await change(dialog.findAllByType('input')[0], title);
  await change(dialog.findByType('textarea'), body);
  expect(!!pendingLeavePrompt()).toBe(dirty);
  await press('cancel');
  expect(confirm).toHaveBeenCalledTimes(dirty ? 1 : 0);
  expect(all('dialog')).toHaveLength(0);
});

it.each(['body', 'title', 'category'] as const)('only carries over the summary when title and body are unchanged (%s)', async (field) => {
  await mount();
  await press('edit');
  const original = page('Alpha');
  const controls = { body: all('textarea')[0], title: all('input')[1], category: all('select')[0] };
  const value = field === 'category' ? 'decision' : 'Revised';
  await change(controls[field], value);
  requests.mockReturnValueOnce(json(page('Beta')));
  await press('save');

  const payload = write('PUT', '/page');
  expect(payload).toMatchObject({ [field]: value, path: original.path, expectedEtag: original.etag });
  if (field === 'category') expect(payload.summary).toBe(original.summary);
  else expect(payload).not.toHaveProperty('summary');
});

it.each([false, true])('offers to use shared memory when a shared default exists (repair=%s)', async (needsRepair) => {
  await mount({ ...overview, needsRepair, inheritedGlobalRoot: '/shared' });
  if (!needsRepair) await press('advanced');
  expect(button(needsRepair ? 'unbind' : 'disable')).toBeUndefined();
  expect(text(button('useSharedMemory'))).toBe(label('useSharedMemory'));
  requests.mockReturnValueOnce(json({ ...overview, source: 'global', root: '/shared', compiledWiki: null }));
  await press('useSharedMemory');
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
    title: label('useSharedMemory'),
    confirmLabel: label('useSharedMemory'),
    message: label('useSharedMemoryHint'),
  }));
  expect(write('POST', '/disable')).toEqual({});
  expectBilingual('botMemory.useSharedMemory');
  expectBilingual('botMemory.useSharedMemoryHint');
});

function expectBilingual(key: string) {
  const zh = createDashboardTranslator('zh')(key);
  const en = createDashboardTranslator('en')(key);
  expect(zh.trim()).not.toBe('');
  expect(zh).not.toBe(key);
  expect(en.trim()).not.toBe('');
  expect(en).not.toBe(key);
  expect(en).not.toBe(zh);
}

it.each([
  'conflict', 'wiki_dir_not_empty', 'global_config_unreadable', 'deny_roots_unavailable', 'lint_failed',
  'configuration_changed', 'owner_required', 'feature_unavailable', 'control_csrf_invalid', 'invalid_path',
  'not_found', 'too_large', 'compiler_unavailable', 'analyzer_timeout', 'invalid_compiler_output', 'compiler_failed',
  'compile_aborted', 'page_not_found', 'note_too_long', 'lock_timeout', 'git_commit_failed', 'git_staged_conflict',
  'rollback_dirty_worktree', 'wiki_dir_conflict', 'git_unavailable', 'invalid_trace_scope', 'slug_exhausted',
  'index_capacity_exceeded', 'invalid_trace_group_regex', 'wiki_root_denied', 'memory_not_enabled', 'git_read_failed',
  'invalid_note', 'state_write_failed', 'state_file_unreadable', 'pending_settlement_unresolved',
  'git_index_not_empty', 'git_reset_failed', 'recovery_incomplete', 'file_unreadable', 'commit_not_found',
  'invalid_commit_tree',
])('shows a distinct bilingual error for %s in direct responses and background results', async (code) => {
  const key = memoryErrorKey(code);
  expect(key).toBe(`botMemory.error.${code}`);
  expect(key).not.toBe(memoryErrorKey('unrecognized_error'));
  expectBilingual(key);

  vi.useFakeTimers();
  await mount(scheduled);
  requests.mockReturnValueOnce(json({ ok: false, error: code }, 409));
  await press('compile');
  expect(text(renderer.root.findByProps({ role: 'alert' }))).toBe(t(key));
  expect(toast).toHaveBeenCalledExactlyOnceWith(t(key), { kind: 'error' });

  vi.mocked(toast).mockClear();
  requests.mockReturnValueOnce(started());
  await press('compile');
  requests.mockReturnValueOnce(json({
    ...complete,
    compiler: { ...complete.compiler, lastErrorCode: code },
  }));
  await advance();
  expect(text(renderer.root.findByProps({ role: 'alert' }))).toContain(t(key));
  expect(toast).toHaveBeenCalledExactlyOnceWith(t(key), { kind: 'error' });
});

it.each([
  { error: 'file_too_large', status: 400 },
  { error: undefined, status: 413 },
])('shows the content-length error for rejected requests (%j)', async ({ error, status }) => {
  await mount();
  requests.mockReturnValueOnce(json({ ok: false, error }, status));
  await press('compile');
  expect(text(renderer.root.findByProps({ role: 'alert' }))).toBe(label('error.too_large'));
  expect(button('compile').props.disabled).toBe(false);
});

it.each(['metaKey', 'ctrlKey'])('guards dirty edits and retains the draft after a stale %s+S', async (key) => {
  const target = new EventTarget();
  vi.stubGlobal('window', target);
  await mount();
  await press('edit');
  await change(all('textarea')[0], 'changed');
  expect(pendingLeavePrompt()).not.toBeNull();
  vi.mocked(confirm).mockResolvedValueOnce(false);
  await press('cancel');
  expect(confirm).toHaveBeenCalledTimes(1);
  requests.mockReturnValueOnce(json({ ok: false, error: 'conflict' }, 409));
  const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 's', [key]: true });
  await act(async () => {
    target.dispatchEvent(event);
  });
  expect(event.defaultPrevented).toBe(true);
  expect(write('PUT', '/page')).toMatchObject({
    path: 'topics/Alpha.md',
    expectedEtag: 'revision-Alpha',
    body: 'changed',
  });
  expect(all('textarea')[0].props.value).toBe('changed');
  expect(text(renderer.root.findByProps({ role: 'alert' }))).toBe(label('error.conflict'));
  await click(renderer.root.findAllByProps({ className: 'bm-mem-item' })[1]);
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(all('textarea')).toHaveLength(0);
});
it('organizes, checks integrity, confirms restore and unlink', async () => {
  await mount();
  expect(button('history')).toBeUndefined();
  requests.mockReturnValueOnce(json({ ok: true, overview, changed: true, processedInbox: 1, processedTraces: 2 }));
  await press('compile');
  expect(write('POST', '/compile')).toEqual({});
  await press('advanced');
  requests.mockReturnValueOnce(json({ ok: true, passed: true, errors: [], warnings: [] }));
  await press('lint');
  expect(write('POST', '/lint')).toEqual({});
  expect(renderer.root.findByProps({ role: 'status' })).toBeDefined();
  requests.mockReturnValueOnce(
    json({ ok: true, commits: [{ sha: 'revision', date: new Date().toISOString(), message: 'version' }] }),
  );
  await press('history');
  expect(requests.mock.calls.at(-1)?.[0]).toBe(base + '/history');
  vi.mocked(confirm).mockResolvedValueOnce(false);
  await press('restore');
  expect(all('dialog')).toHaveLength(1);
  requests.mockReturnValueOnce(json({ ok: true, overview }));
  await press('restore');
  expect(write('POST', '/rollback')).toEqual({ sha: 'revision' });
  vi.mocked(confirm).mockResolvedValueOnce(false);
  await press('disable');
  expect(requests.mock.calls.some(([url]) => url.endsWith('/disable'))).toBe(false);
  requests.mockReturnValueOnce(json({ ...off, compiledWiki: null }));
  await press('disable');
  expect(write('POST', '/disable')).toEqual({});
  expect(patchBot).toHaveBeenCalledWith('a', { compiledWiki: null });
  expect(button('enable')).toBeDefined();
});
it('deletes with an encoded path and revision only after confirmation', async () => {
  await mount();
  await press('delete');
  expect(confirm).toHaveBeenCalledOnce();
  write('DELETE', '/page?path=topics%2FAlpha.md&etag=revision-Alpha');
});
it('aborts an in-flight read and resets the notebook on bot switch', async () => {
  await mount();
  await press('advanced');
  let finish!: (value: Response) => void;
  requests.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await click(renderer.root.findAllByProps({ className: 'bm-mem-item' })[1]);
  const signal = requests.mock.calls.at(-1)![1].signal!;
  expect(signal.aborted).toBe(false);
  await act(async () => renderer.update(panel('b')));
  expect(signal.aborted).toBe(true);
  expect(button('history')).toBeUndefined();
  await act(async () => finish(json(page('Beta'))));
  expect(all('h2').map(text)).toEqual(['Alpha']);
  expect(requests.mock.calls.at(-1)![0]).toContain('/api/bots/b/memory/page');
});

it('retries a failed overview and keeps inherited memory bound', async () => {
  await mount({ ok: false, error: 'owner_required' });
  expect(text(renderer.root.findByProps({ role: 'alert' }))).toContain(label('error.owner_required'));
  requests.mockReturnValueOnce(json({ ...overview, source: 'global' }));
  await press('retry');
  await press('advanced');
  expect(button('disable')).toBeUndefined();
  expect(text(renderer.root)).toContain(label('global'));
});

it('saves the schedule switch immediately and uses the returned setting', async () => {
  await mount();
  await press('advanced');
  const settings = all('fieldset')[0];
  const toggle = settings.findAllByType('input').find(n => n.props.role === 'switch')!;
  expect(toggle.props.checked).toBe(false);
  expect(toggle.parent!.parent!.findAllByType('button')).toHaveLength(0);
  const autoCompile = { enabled: true, intervalMinutes: 60 };
  let finish!: (response: Response) => void;
  requests.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await act(async () => {
    void toggle.props.onChange({ target: { checked: true } });
  });
  expect(write('PUT', '/settings')).toEqual({ autoCompile });
  expect(settings.props.disabled).toBe(true);
  expect(toggle.props.checked).toBe(false);
  expect(toast).not.toHaveBeenCalled();
  await act(async () => finish(json({ ...overview, autoCompile })));
  expect(settings.props.disabled).toBe(false);
  expect(toggle.props.checked).toBe(true);
  expect(toast).toHaveBeenCalledExactlyOnceWith('已更新', { kind: 'success' });
});

it('keeps server values and lets the user retry when an immediate setting fails', async () => {
  await mount();
  await press('advanced');
  const settings = all('fieldset')[0];
  const toggle = settings.findAllByType('input').find(n => n.props.role === 'switch')!;
  const select = settings.findByType('select');
  const draft = settings.findByProps({ 'data-section': 'memory-storage' }).findByType('form').findAllByType('input')[0];
  await change(draft, '/draft');
  const denied = () => json({ ok: false, error: 'owner_required' }, 403);
  requests.mockReturnValueOnce(denied()).mockReturnValueOnce(denied());
  await change(toggle, true);
  await change(select, '360');
  expect(toggle.props.checked).toBe(false);
  expect(select.props.value).toBe(60);
  expect(settings.props.disabled).toBe(false);
  expect(toast).toHaveBeenCalledTimes(2);
  expect(toast).toHaveBeenLastCalledWith(label('error.owner_required'), { kind: 'error' });
  const autoCompile = { enabled: false, intervalMinutes: 360 };
  requests.mockClear().mockReturnValueOnce(json({ ...overview, autoCompile }));
  await change(select, '360');
  expect(write('PUT', '/settings')).toEqual({ autoCompile });
  expect(select.props.value).toBe(360);
  expect(draft.props.value).toBe('/draft');
  expect(toast).toHaveBeenLastCalledWith('已更新', { kind: 'success' });
});

it.each([
  ['zh', '除群聊话题外，同时从私聊提炼记忆', '提炼结果会写入该机器人的共享记忆库，对后续所有新会话生效。'],
  ['en', 'Also distill from direct messages (in addition to group chats)', "Distilled memories are saved to this bot's shared memory and apply to all future sessions."],
] as const)('shows the shared-memory boundary next to both private controls in %s', async (locale, caption, hint) => {
  const translate = vi.spyOn(ui, 't').mockImplementation(createDashboardTranslator(locale));
  try {
    await mount(off);
    function expectPrivateField(input: ReactTestInstance) {
      const label = input.parent!;
      expect(text(label)).toBe(caption);
      const [labelNode, description] = label.parent!.children;
      expect(labelNode).toBe(label);
      expect(description).toMatchObject({ type: 'small', props: { id: input.props['aria-describedby'] } });
      expect(text(description as ReactTestInstance)).toBe(hint);
    }
    expectPrivateField(all('input')[0]);
    await change(all('input')[0], true);
    requests.mockReturnValueOnce(json({ ...overview, traceIncludePrivate: true }));
    await press('enable');
    expect(write('POST', '/enable')).toEqual({ includePrivate: true });
    await press('advanced');
    const toggle = all('input').find(n => n.props.role === 'switch' && n.props['aria-describedby'])!;
    expectPrivateField(toggle);
    expect(toggle.props.checked).toBe(true);
    requests.mockReturnValueOnce(json({ ...overview, traceIncludePrivate: false }));
    await change(toggle, false);
    expect(write('PUT', '/settings')).toEqual({ traceIncludePrivate: false });
    expect(toggle.props.checked).toBe(false);
    expect(toast).toHaveBeenCalledExactlyOnceWith(locale === 'zh' ? '已更新' : 'Updated', { kind: 'success' });
  } finally {
    translate.mockRestore();
  }
});

it.each([
  ['zh', '2 条记忆', '3 条待提炼', '自动整理：暂未运行', '上次整理：刚刚'],
  ['en', '2 memories', '3 pending distillation', 'Auto-distill: not run yet', 'Last organized: Just now'],
] as const)('shows the counts and separate last-run states in %s', async (locale, count, pending, never, last) => {
  const translate = vi.spyOn(ui, 't').mockImplementation(createDashboardTranslator(locale));
  try {
    vi.useFakeTimers();
    const now = new Date('2026-12-19T06:00:00.000Z');
    vi.setSystemTime(now);
    await mount();
    const header = all('header')[0];
    expect(text(header)).toContain(`${count}·${pending}·${never}`);
    expect(text(header)).not.toMatch(/上次整理|Last organized/);
    requests.mockReturnValueOnce(json({
      ok: true, started: false, overview: { ...overview, stats: { ...overview.stats, lastCompiledAt: now.toISOString() } },
    }));
    await press('compile');
    expect(text(header)).toContain(`${count}·${pending}·${last}`);
    expect(text(header)).not.toContain(never);
  } finally {
    translate.mockRestore();
  }
});

it('keeps the labeled current folder and copy action inside the storage disclosure and saves only changes', async () => {
  await mount();
  await press('advanced');
  const settings = all('fieldset')[0];
  const details = settings.findByProps({ 'data-section': 'memory-storage' });
  expect(details.props.open).toBeUndefined();
  expect(text(details.findByType('summary'))).toBe('存储目录与索引上限');
  const folder = details.findByProps({ className: 'bm-mem-root-row' });
  expect(details.children[1]).toBe(folder);
  expect(text(folder)).toBe('当前存储目录' + overview.root + label('copy'));
  expect(settings.findAllByType('code')).toEqual([folder.findByType('code')]);
  expect(button('copy')).toBe(folder.findByType('button'));
  const writeText = vi.fn(async () => {});
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  await click(folder.findByType('button'));
  expect(writeText).toHaveBeenCalledExactlyOnceWith(overview.root);
  expect(toast).toHaveBeenCalledWith(label('copied'));
  const form = details.findByType('form');
  const submit = () => act(async () => form.props.onSubmit({ preventDefault() {} }));
  const save = form.findByType('button');
  expect(details.findAllByType('button').filter(n => text(n) === label('save'))).toEqual([save]);
  expect(save.props.disabled).toBe(true);
  await submit();
  const fields = form.findAllByType('input');
  await change(fields[0], '   ');
  await change(fields[1], '120');
  expect(save.props.disabled).toBe(true);
  await submit();
  expect(requests.mock.calls.some(([, init]) => init.method === 'PUT')).toBe(false);
  await change(fields[0], ' /custom ');
  await change(fields[2], '4096');
  expect(save.props.disabled).toBe(false);
  const compiledWiki = { root: '/custom', maxIndexLines: 120, maxIndexBytes: 4096 };
  requests.mockReturnValueOnce(json({ ...overview, ...compiledWiki, compiledWiki }));
  await submit();
  expect(write('PUT', '/settings')).toEqual({ compiledWiki });
  expect(patchBot).toHaveBeenCalledWith('a', { compiledWiki });
  const updatedStorage = all('fieldset')[0].findByProps({ 'data-section': 'memory-storage' });
  expect(text(updatedStorage.findByType('code'))).toBe('/custom');
  expect(updatedStorage.findByType('form').findByType('button').props.disabled).toBe(true);
});

const scheduled = { ...overview, autoCompile: { enabled: true, intervalMinutes: 60 } };
const startedAt = '2026-12-19T06:00:00.000Z';
const running = { ...scheduled, compiler: { available: true, status: 'running', startedAt, runSeq: 7 } };
const started = () => json({ ok: true, started: true, alreadyRunning: false, overview: running }, 202);
const result = { compiledAt: startedAt, changed: true, processedInbox: 3, processedTraces: 4, skippedTraces: 0, touchedPages: ['one'] };
const complete = {
  ...scheduled,
  entries: [...overview.entries, page('Gamma')],
  compiler: { available: true, status: 'idle', runSeq: 8, lastResult: result },
};
async function advance(ms = 2500) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}
it('starts asynchronously, allows navigation and refreshes the latest selection on completion', async () => {
  vi.useFakeTimers();
  await mount(scheduled);
  expect(text(renderer.root)).toContain(t('botMemory.schedule', { interval: label('hour') }));
  requests.mockReturnValueOnce(started());
  await press('compile');
  expect(write('POST', '/compile')).toEqual({});
  expect(toast).not.toHaveBeenCalled();
  expect(button('compiling').props.disabled).toBe(true);
  expect(text(renderer.root)).toContain(label('running'));
  await press('advanced');
  expect(button('disable').props.disabled).toBe(true);
  requests.mockClear();
  await advance(2499);
  expect(requests).not.toHaveBeenCalled();
  let finish!: (value: Response) => void;
  requests.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await advance(1);
  expect(requests).toHaveBeenCalledWith(base, expect.objectContaining({ method: 'GET' }));
  await click(renderer.root.findAllByProps({ className: 'bm-mem-item' })[1]);
  requests.mockReturnValueOnce(json({ ...page('Beta'), body: 'updated' }));
  await act(async () => finish(json(complete)));
  expect(requests.mock.calls.at(-1)?.[0]).toBe(base + '/page?path=topics%2FBeta.md');
  expect(all('article')[0].props.dangerouslySetInnerHTML.__html).toContain('updated');
  expect(text(renderer.root)).toContain('Gamma');
  expect(toast).toHaveBeenCalledWith(t('botMemory.compiled', { n: 3, m: 4, pages: 1 }), { kind: 'success' });
  requests.mockClear();
  await advance(5000);
  expect(requests).not.toHaveBeenCalled();
});

it.each([
  { runId: 'run-a', runSeq: 7 },
  { runId: undefined, runSeq: 8 },
])('keeps polling an idle snapshot until this run is settled (%j)', async (settlement) => {
  vi.useFakeTimers();
  await mount({ ...running, compiler: { ...running.compiler, runId: 'run-a' } });
  requests.mockReturnValueOnce(json({
    ...complete,
    compiler: { ...complete.compiler, runId: 'previous-run', runSeq: 7, lastErrorCode: 'analyzer_timeout' },
  }));
  await advance();
  expect(button('compiling').props.disabled).toBe(true);
  expect(toast).not.toHaveBeenCalled();
  expect(renderer.root.findAllByProps({ role: 'alert' })).toHaveLength(0);

  requests.mockReturnValueOnce(json({ ...complete, compiler: { ...complete.compiler, ...settlement } }));
  await advance();
  expect(button('compile').props.disabled).toBe(false);
  expect(toast).toHaveBeenCalledExactlyOnceWith(t('botMemory.compiled', { n: 3, m: 4, pages: 1 }), { kind: 'success' });
});

it('waits for a multi-batch run to settle after the next batch is interrupted', async () => {
  vi.useFakeTimers();
  const idle = { ...complete.compiler, running: false, runId: 'previous-run', runSeq: 7 };
  const job = { ...running.compiler, running: true, runId: 'manual-run' };
  await mount({ ...scheduled, compiler: idle });
  requests.mockReturnValueOnce(json({ ok: true, started: true, overview: { ...scheduled, compiler: job } }, 202));
  await press('compile');
  requests.mockClear().mockReturnValueOnce(json({
    ...scheduled,
    compiler: { ...job, runSeq: 8, lastResult: result },
  })).mockReturnValueOnce(json({
    ...scheduled,
    compiler: { ...job, status: 'idle', runSeq: 8, lastResult: result },
  }));
  for (let tick = 1; tick <= 2; tick++) {
    await advance();
    expect(requests).toHaveBeenCalledTimes(tick);
    expect(button('compiling').props.disabled).toBe(true);
    expect(toast).not.toHaveBeenCalled();
  }

  requests.mockReturnValueOnce(json({
    ...scheduled,
    compiler: { ...idle, runId: job.runId, runSeq: 8, lastResult: result, lastErrorCode: 'compile_aborted' },
  }));
  await advance();
  expect(toast).toHaveBeenCalledExactlyOnceWith(label('error.compile_aborted'), { kind: 'error' });
  expect(text(renderer.root.findByProps({ role: 'alert' }))).toContain(label('error.compile_aborted'));
  expect(button('retry').props.disabled).toBe(false);
  requests.mockClear();
  await advance(5000);
  expect(requests).not.toHaveBeenCalled();
});

it('keeps the pre-trigger sequence even when the start response shows newer progress', async () => {
  vi.useFakeTimers();
  await mount({ ...scheduled, compiler: { ...complete.compiler, runSeq: 7 } });
  const progress = { ...running, compiler: { ...running.compiler, runSeq: 8 } };
  requests.mockReturnValueOnce(json({ ok: true, started: true, overview: progress }, 202));
  await press('compile');
  expect(toast).not.toHaveBeenCalled();
  requests.mockReturnValueOnce(json(complete));
  await advance();
  expect(toast).toHaveBeenCalledExactlyOnceWith(t('botMemory.compiled', { n: 3, m: 4, pages: 1 }), { kind: 'success' });
});

it('updates the list but preserves the draft and its original revision when a job ends', async () => {
  vi.useFakeTimers();
  await mount(running);
  await press('edit');
  await change(all('textarea')[0], 'my changes');
  requests.mockClear().mockReturnValueOnce(json({
    ...complete,
    compiler: { ...complete.compiler, lastResult: { ...result, changed: false, processedTraces: 0, skippedTraces: 2 } },
  }));
  await advance();
  expect(requests).toHaveBeenCalledTimes(1);
  expect(text(renderer.root)).toContain('Gamma');
  expect(all('textarea')[0].props.value).toBe('my changes');
  expect(toast).toHaveBeenCalledWith(label('checked'), { kind: 'success' });
  requests.mockReturnValueOnce(json(page('Alpha')));
  await press('save');
  expect(write('PUT', '/page')).toMatchObject({ body: 'my changes', expectedEtag: 'revision-Alpha' });
});

it.each(['tab', 'bot', 'unmount'])('cancels polling and ignores late results on %s change', async (action) => {
  vi.useFakeTimers();
  await mount(running);
  let finish!: (value: Response) => void;
  requests.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await advance();
  const signal = requests.mock.calls.at(-1)![1].signal!;
  requests.mockImplementation(url => json(url.includes('/page?') ? page('Alpha') : overview));
  await act(async () => {
    if (action === 'unmount') renderer.unmount();
    else renderer.update(action === 'bot' ? panel('b') : panel('a', false, false));
  });
  expect(signal.aborted).toBe(true);
  requests.mockClear();
  await act(async () => finish(json(complete)));
  await advance(7500);
  expect(requests).not.toHaveBeenCalled();
  expect(toast).not.toHaveBeenCalled();
  if (action !== 'unmount') expect(text(renderer.root)).not.toContain('Gamma');
});

it('reports a failed job and retries from the notice, including a no-work response', async () => {
  vi.useFakeTimers();
  await mount(running);
  const failed = { ...scheduled, compiler: { available: true, status: 'idle', runSeq: 8, lastResult: result, lastError: 'analyzer_timeout' } };
  requests.mockReturnValueOnce(json(failed));
  await advance();
  expect(toast).toHaveBeenCalledWith(label('error.analyzer_timeout'), { kind: 'error' });
  expect(text(renderer.root.findByProps({ role: 'alert' }))).toContain(label('error.analyzer_timeout'));
  const retry = { ...running, compiler: { ...running.compiler, runSeq: 8 } };
  requests.mockReturnValueOnce(json({ ok: true, started: true, overview: retry }, 202));
  await press('retry');
  expect(write('POST', '/compile')).toEqual({});
  expect(button('retry')).toBeUndefined();
  requests.mockReturnValueOnce(json({ ...complete, compiler: { ...complete.compiler, runSeq: 9 } }));
  await advance();
  requests.mockReturnValueOnce(json({ ok: true, started: false, changed: false, overview: complete }));
  await press('compile');
  expect(toast).toHaveBeenLastCalledWith(label('unchanged'), { kind: 'success' });
});

it('normalizes an asynchronous content-length failure in both the notice and toast', async () => {
  vi.useFakeTimers();
  await mount(running);
  requests.mockReturnValueOnce(json({
    ...complete,
    compiler: { ...complete.compiler, lastErrorCode: 'file_too_large' },
  }));
  await advance();
  expect(toast).toHaveBeenCalledExactlyOnceWith(label('error.too_large'), { kind: 'error' });
  expect(text(renderer.root.findByProps({ role: 'alert' }))).toContain(label('error.too_large'));
  expect(button('retry').props.disabled).toBe(false);
});

it.each([
  ['isolated_cli_adapter', 'unsupported'],
  ['isolated_cli_login_required', 'login'],
  ['analyzer_network_policy_unsupported', 'network'],
])('keeps manual memory available for %s', async (unavailableReason, key) => {
  const compiler = { status: 'idle', available: false, unavailableReason };
  const data = { ...scheduled, compiler };
  await mount({ ...off, compiler });
  expect(text(renderer.root)).toContain(label(key));
  expect(text(renderer.root)).toContain(label('manualIntro'));
  expect(text(renderer.root)).not.toContain(label('intro'));
  requests.mockImplementation(url => json(url.includes('/page?') ? page('Alpha') : data));
  await press('enable');
  expect(text(renderer.root)).toContain(label(key));
  expect(text(renderer.root)).not.toContain(unavailableReason);
  expect(button('compile').props).toMatchObject({ disabled: true, title: label(key) });
  expect(text(renderer.root)).not.toContain(label('hour'));
  await press('advanced');
  expect(text(all('fieldset')[0])).toContain(label(key));
  await press('advanced');
  await press('add');
  await change(all('dialog')[0].findAllByType('input')[0], 'New');
  await change(all('textarea')[0], 'manual');
  requests.mockReturnValueOnce(json(page('Alpha')));
  await press('saveNew');
  expect(write('PUT', '/page')).toMatchObject({ title: 'New', body: 'manual' });
  requests.mockClear();
  await press('edit');
  await change(all('textarea')[0], 'revised');
  requests.mockReturnValueOnce(json(page('Alpha')));
  await press('save');
  expect(write('PUT', '/page')).toMatchObject({ body: 'revised', expectedEtag: 'revision-Alpha' });
});

it.each(['zh', 'en'] as const)('offers the seven schedule presets and retains a stored custom interval in %s', async locale => {
  const tr = createDashboardTranslator(locale);
  const translate = vi.spyOn(ui, 't').mockImplementation(tr);
  try {
    await mount({ ...scheduled, autoCompile: { enabled: true, intervalMinutes: 45 } });
    await press('advanced');
    const select = all('select')[0];
    const options = [
      [15, 'minutes', 15], [30, 'minutes', 30], [45, 'minutes', 45], [60, 'hour', 1],
      [180, 'hours', 3], [360, 'hours', 6], [720, 'hours', 12], [1440, 'daily', 1],
    ] as const;
    const expectedOptions = options.map(([value, key, n]) => [value, tr('botMemory.' + key, { n })]);
    expect(select.props.value).toBe(45);
    expect(select.findAllByType('option').map(option => [option.props.value, text(option)])).toEqual(expectedOptions);
    expectBilingual('botMemory.daily');

    requests.mockReturnValueOnce(json({ ...scheduled, autoCompile: { enabled: true, intervalMinutes: 720 } }));
    await change(select, '720');
    expect(select.props.value).toBe(720);
    expect(select.findAllByType('option').map(option => [option.props.value, text(option)]))
      .toEqual(expectedOptions.filter(([value]) => value !== 45));
    expect(write('PUT', '/settings')).toEqual({ autoCompile: { enabled: true, intervalMinutes: 720 } });
    expect(toast).toHaveBeenCalledExactlyOnceWith(locale === 'zh' ? '已更新' : 'Updated', { kind: 'success' });
  } finally {
    translate.mockRestore();
  }
});

it('renders a short interval and maps a rejected start to a readable reason', async () => {
  await mount({ ...scheduled, autoCompile: { enabled: true, intervalMinutes: 30 } });
  expect(text(renderer.root)).toContain(t('botMemory.schedule', { interval: t('botMemory.minutes', { n: 30 }) }));
  requests.mockReturnValueOnce(json({ ok: false, error: 'compiler_unavailable', reason: 'isolated_cli_isolated_login_required' }, 409));
  await press('compile');
  expect(toast).toHaveBeenCalledWith(label('reason.isolated_cli_isolated_login_required'), { kind: 'error' });
});

it('ignores a late start response after leaving and reopening the tab', async () => {
  vi.useFakeTimers();
  await mount();
  let finish!: (value: Response) => void;
  requests.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  act(() => { void button('compile').props.onClick(); });
  await act(async () => renderer.update(panel('a', false, false)));
  await act(async () => renderer.update(panel()));
  requests.mockClear();
  await act(async () => finish(started()));
  await advance();
  expect(requests).not.toHaveBeenCalled();
  expect(button('compile').props.disabled).toBe(false);
  expect(toast).not.toHaveBeenCalled();
});

it('recovers from a missed poll and cancels the next timer on tab exit', async () => {
  vi.useFakeTimers();
  await mount(running);
  requests.mockClear().mockRejectedValueOnce(new Error());
  await advance();
  await advance();
  expect(requests).toHaveBeenCalledTimes(2);
  expect(toast).not.toHaveBeenCalled();
  await act(async () => renderer.update(panel('a', false, false)));
  await advance();
  expect(requests).toHaveBeenCalledTimes(2);
});

it.each([
  'compiler_unavailable',
  'analyzer_timeout',
  'invalid_compiler_output',
  'compiler_failed',
  'compile_aborted',
])('shows a localized explanation and retry for %s', async (lastError) => {
  await mount({ ...overview, compiler: { available: true, status: 'idle', lastError } });
  const alert = text(renderer.root.findByProps({ role: 'alert' }));
  expect(alert).toContain(label('error.' + lastError));
  expect(alert).not.toContain(lastError);
  expect(button('retry').props.disabled).toBe(false);
});

it.each([...Object.keys(currentBotCliFailureMessages), 'isolated_cli_unsupported', 'isolated_cli_unavailable',
  'isolated_cli_no_tool_mode_unverified'])('explains %s in both memory locales', async unavailableReason => {
  const key = unavailableReason === 'isolated_cli_adapter' ? 'unsupported' : 'reason.' + unavailableReason;
  const fullKey = 'botMemory.' + key;
  const zh = createDashboardTranslator('zh')(fullKey);
  const en = createDashboardTranslator('en')(fullKey);
  expect(zh).toMatch(/[一-龥]/);
  expect(en).not.toBe(fullKey);
  expect(en).not.toBe(zh);
  await mount({ ...overview, compiler: { status: 'idle', available: false, unavailableReason } });
  expect(button('compile').props.title).toBe(label(key));
});

const sampleProposal = (overrides: Record<string, unknown> = {}) => ({
  id: 'prop-123',
  nonce: 'abc123def456',
  wikiRoot: '/records',
  createdAt: new Date().toISOString(),
  trigger: 'scheduled',
  status: 'pending',
  cardMessageId: 'om_card_1',
  ownerOpenId: 'ou_owner',
  processedInboxPaths: ['inbox/note-1.md'],
  processedTraceSessionIds: ['sess-1', 'sess-2'],
  skippedTraceSessionIds: [],
  changes: [
    {
      action: 'create',
      path: 'preferences/reply-style.md',
      category: 'preference',
      title: 'Reply style',
      summary: 'Prefer concise Chinese answers',
      sources: ['sess-1'],
      beforeBody: '',
      afterBody: 'Concise',
      beforeEtag: null,
      diffPreview: '@@ -0,0 +1,2 @@\n+Concise\n+Direct',
      addedLines: 2,
      removedLines: 0,
    },
    {
      action: 'update',
      path: 'topics/Alpha.md',
      category: 'topic',
      title: 'Alpha',
      summary: 'Update Alpha details',
      sources: ['sess-2'],
      beforeBody: 'old line',
      afterBody: 'new line',
      beforeEtag: 'revision-Alpha',
      diffPreview: '@@ -1,1 +1,1 @@\n-old line\n+new line\n context line',
      addedLines: 1,
      removedLines: 1,
    },
    {
      action: 'update',
      path: 'topics/Beta.md',
      category: 'topic',
      title: 'Beta',
      summary: 'Third change collapsed by default',
      sources: ['inbox/note-1.md'],
      beforeBody: 'before',
      afterBody: 'after',
      beforeEtag: 'revision-Beta',
      diffPreview: '-before\n+after',
      addedLines: 1,
      removedLines: 1,
    },
  ],
  ...overrides,
});

it('round10 offers only write and never and sends all-never choices to approval', async () => {
  await mount({ ...overview, pendingProposal: sampleProposal() });
  const card = renderer.root.findByProps({ className: 'bm-mem-proposal' });
  for (const select of card.findAllByType('select')) {
    expect(select.findAllByType('option').map(option => option.props.value)).toEqual(['write', 'never']);
    expect(select.props.value).toBe('write');
  }
  expect(text(card)).toContain('不记的内容以后不再提');
  requests.mockReturnValueOnce(json({ ok: true, proposal: sampleProposal({ status: 'rejected', submittedChoices: ['never', 'never', 'never'] }),
    overview: { ...overview, pendingProposal: null } }));
  await press('allSkip');
  expect(write('POST', '/proposals/prop-123/approve')).toEqual({ choices: ['never', 'never', 'never'] });
  expect(toast).toHaveBeenCalledWith(label('proposalNeverRecorded'), { kind: 'success' });
});

it('round11 offers ignore once for a note-only proposal', async () => {
  await mount({ ...overview, pendingProposal: sampleProposal({ changes: [] }) });
  const card = renderer.root.findByProps({ className: 'bm-mem-proposal' });
  expect(text(card)).not.toContain(label('allSkip'));
  expect(text(card)).toContain('忽略本次');
  requests.mockReturnValueOnce(json({ ok: true, proposal: sampleProposal({ status: 'rejected', changes: [] }),
    overview: { ...overview, pendingProposal: null } }));
  await click(card.findAllByType('button').find(item => text(item) === '忽略本次')!);
  expect(write('POST', '/proposals/prop-123/reject')).toEqual({});
});

it('round10 displays an old saved skip as ignore-once and retries it without rewriting', async () => {
  await mount({ ...overview, pendingProposal: sampleProposal({ submittedChoices: ['skip', 'never', 'write'] }) });
  const card = renderer.root.findByProps({ className: 'bm-mem-proposal' });
  const selects = card.findAllByType('select');
  expect(selects[0]!.props.value).toBe('skip');
  expect(text(selects[0]!)).toContain('忽略本次');
  expect(selects.every(select => select.props.disabled)).toBe(true);
  expect(button('allWrite').props.disabled).toBe(true);
  expect(button('allSkip').props.disabled).toBe(true);
  requests.mockReturnValueOnce(json({ ok: true, proposal: sampleProposal({ status: 'applied', submittedChoices: ['skip', 'never', 'write'] }),
    overview: { ...overview, pendingProposal: null } }));
  await press('submitChoices');
  expect(write('POST', '/proposals/prop-123/approve')).toEqual({ choices: ['skip', 'never', 'write'] });
});

it('renders pendingProposal with line-level diffs, expand toggle, and disables compile', async () => {
  await mount({ ...overview, pendingProposal: sampleProposal() });
  const card = renderer.root.findByProps({ className: 'bm-mem-proposal' });
  expect(text(card)).toContain(label('proposalTitle'));
  expect(text(card)).toContain(label('proposalCardSent'));
  expect(text(card)).toContain(t('botMemory.proposalSummary', { created: 1, updated: 2, traces: 2, inbox: 1 }));
  expect(text(card)).toContain('preferences/reply-style.md');
  expect(text(card)).toContain('(+2 / -0)');
  expect(text(card)).toContain('topics/Alpha.md');
  expect(text(card)).toContain('(+1 / -1)');

  // First 2 diffs expanded, 3rd collapsed by default
  expect(card.findAllByProps({ className: 'bm-mem-diff' })).toHaveLength(2);
  expect(card.findAllByProps({ className: 'bm-mem-diff-line bm-mem-diff-add' }).length).toBeGreaterThanOrEqual(3);
  expect(card.findAllByProps({ className: 'bm-mem-diff-line bm-mem-diff-del' }).length).toBeGreaterThanOrEqual(1);
  expect(card.findAllByProps({ className: 'bm-mem-diff-line bm-mem-diff-hunk' }).length).toBeGreaterThanOrEqual(2);

  // Compile button disabled while proposal is pending
  expect(button('compile').props.disabled).toBe(true);
  expect(button('compile').props.title).toBe(label('proposalPendingHint'));

  // Expanding 3rd item reveals its diff
  const expandBtn = card.findAllByType('button').find(b => text(b) === label('proposalExpandDiff'))!;
  await click(expandBtn);
  expect(card.findAllByProps({ className: 'bm-mem-diff' })).toHaveLength(3);
});

it('explains suppression and empty rejection lists and uses the bot-owner error', async () => {
  const suppressed = [{ title: '虚构候选', matches: [{ rejectionId: 'fictional', rejectionTitle: '虚构拒绝' }] }];
  await mount({ ...overview, pendingProposal: sampleProposal({ suppressed }), rejections: [], lastSuppressed: suppressed });
  expect(text(renderer.root)).toContain('「虚构候选」与不记清单中的「虚构拒绝」意思相同');
  expect(renderer.root.findAllByProps({ className: 'bm-mem-proposal-choice' })).toHaveLength(3);
  await press('advanced');
  expect(text(renderer.root)).toContain(label('rejectionsEmpty'));
  requests.mockReturnValueOnce(json({ ok: false, error: 'bot_owner_required' }, 403));
  await press('allWrite');
  expect(toast).toHaveBeenCalledWith(label('error.bot_owner_required'), { kind: 'error' });
});

it('refreshes a previously locked proposal after a failed write so choices become editable', async () => {
  const locked = sampleProposal({ submittedChoices: ['write', 'never', 'write'] });
  await mount({ ...overview, pendingProposal: locked });
  expect(all('select').filter((item) => item.props.disabled)).toHaveLength(3);
  requests.mockReturnValueOnce(json({ ok: false, error: 'lint_failed' }, 409))
    .mockReturnValueOnce(json({ ...overview, pendingProposal: sampleProposal() }));
  await press('submitChoices');
  expect(all('select').filter((item) => item.props.disabled)).toHaveLength(0);
  expect(toast).toHaveBeenCalledWith(label('error.lint_failed'), { kind: 'error' });
});

it('approves, rejects, and reloads on proposal_conflict', async () => {
  await mount({ ...overview, pendingProposal: sampleProposal() });
  requests.mockReturnValueOnce(json({
    ok: true,
    proposal: sampleProposal({ status: 'applied' }),
    overview: { ...overview, pendingProposal: null },
  }));
  await press('allWrite');
  expect(write('POST', '/proposals/prop-123/approve')).toEqual({});
  expect(toast).toHaveBeenCalledWith(label('proposalApproved'), { kind: 'success' });
  expect(renderer.root.findAllByProps({ className: 'bm-mem-proposal' })).toHaveLength(0);
  expect(button('compile').props.disabled).toBe(false);

  // All-never flow
  requests.mockClear();
  await mount({ ...overview, pendingProposal: sampleProposal() });
  requests.mockReturnValueOnce(json({
    ok: true,
    proposal: sampleProposal({ status: 'rejected', submittedChoices: ['never', 'never', 'never'] }),
    overview: { ...overview, pendingProposal: null },
  }));
  await press('allSkip');
  expect(write('POST', '/proposals/prop-123/approve')).toEqual({ choices: ['never', 'never', 'never'] });
  expect(toast).toHaveBeenCalledWith(label('proposalNeverRecorded'), { kind: 'success' });
  expect(renderer.root.findAllByProps({ className: 'bm-mem-proposal' })).toHaveLength(0);

  // Conflict reloads overview and clears stale pending card
  requests.mockClear();
  await mount({ ...overview, pendingProposal: sampleProposal() });
  requests
    .mockReturnValueOnce(json({
      ok: false,
      error: 'proposal_conflict',
      conflictPaths: ['topics/Alpha.md'],
      proposal: sampleProposal({ status: 'conflict' }),
    }, 409))
    .mockReturnValueOnce(json({ ...overview, pendingProposal: null }));
  await press('allWrite');
  expect(toast).toHaveBeenCalledWith(label('error.proposal_conflict'), { kind: 'error' });
  expect(renderer.root.findAllByProps({ className: 'bm-mem-proposal' })).toHaveLength(0);
});

it('submits individual memory choices with a single request', async () => {
  await mount({ ...overview, pendingProposal: sampleProposal() });
  const card = renderer.root.findByProps({ className: 'bm-mem-proposal' });
  const selects = card.findAllByType('select');
  expect(selects.map((item) => item.props.value)).toEqual(['write', 'write', 'write']);
  await change(selects[1]!, 'never');
  await change(selects[2]!, 'never');
  requests.mockReturnValueOnce(json({ ok: true, proposal: sampleProposal({ status: 'applied' }),
    overview: { ...overview, pendingProposal: null } }));
  await press('submitChoices');
  expect(write('POST', '/proposals/prop-123/approve')).toEqual({ choices: ['write', 'never', 'never'] });
});

it('round9-10 describes a restored legacy skip decision as ignored', async () => {
  await mount({ ...overview, pendingProposal: sampleProposal({ submittedChoices: ['skip', 'skip', 'skip'] }) });
  requests.mockReturnValueOnce(json({ ok: true, proposal: sampleProposal({ status: 'rejected', submittedChoices: ['skip', 'skip', 'skip'] }),
    overview: { ...overview, pendingProposal: null } }));
  await press('submitChoices');
  expect(toast).toHaveBeenCalledWith(label('proposalRejected'), { kind: 'success' });
});

it('round9-10 describes partial writes separately from writing all', async () => {
  await mount({ ...overview, pendingProposal: sampleProposal() });
  const selects = renderer.root.findByProps({ className: 'bm-mem-proposal' }).findAllByType('select');
  await change(selects[1]!, 'never');
  requests.mockReturnValueOnce(json({ ok: true, proposal: sampleProposal({ status: 'applied' }),
    overview: { ...overview, pendingProposal: null } }));
  await press('submitChoices');
  expectBilingual('botMemory.proposalPartiallyApplied');
  expect(toast).toHaveBeenCalledWith(label('proposalPartiallyApplied'), { kind: 'success' });
});

it('round9-11 refreshes saved choices on the same proposal and disables conflicting actions', async () => {
  await mount({ ...overview, pendingProposal: sampleProposal() });
  const selects = () => renderer.root.findByProps({ className: 'bm-mem-proposal' }).findAllByType('select');
  await change(selects()[0]!, 'never');
  requests.mockReturnValueOnce(json({ ok: false, error: 'proposal_choices_conflict' }, 409))
    .mockReturnValueOnce(json({ ...overview, pendingProposal: sampleProposal({ submittedChoices: ['never', 'skip', 'write'] }) }));
  await press('submitChoices');
  expect(selects().map(item => item.props.value)).toEqual(['never', 'skip', 'write']);
  expect(selects().every(item => item.props.disabled)).toBe(true);
  expect(button('allWrite').props.disabled).toBe(true);
  expect(button('allSkip').props.disabled).toBe(true);
  expect(button('submitChoices').props.disabled).not.toBe(true);
});

it('round9-11 preserves unsaved local choices on refresh and allows an unchanged saved retry', async () => {
  await mount({ ...overview, pendingProposal: sampleProposal() });
  const selects = () => renderer.root.findByProps({ className: 'bm-mem-proposal' }).findAllByType('select');
  await change(selects()[1]!, 'never');
  requests.mockReturnValueOnce(json({ ok: false, error: 'lint_failed' }, 409))
    .mockReturnValueOnce(json({ ...overview, pendingProposal: sampleProposal() }));
  await press('allWrite');
  expect(selects().map(item => item.props.value)).toEqual(['write', 'never', 'write']);
  requests.mockReturnValueOnce(json({ ok: false, error: 'proposal_choices_conflict' }, 409))
    .mockReturnValueOnce(json({ ...overview, pendingProposal: sampleProposal({ submittedChoices: ['write', 'write', 'write'] }) }));
  await press('submitChoices');
  expect(selects().map(item => item.props.value)).toEqual(['write', 'write', 'write']);
  expect(button('allWrite').props.disabled).not.toBe(true);
  expect(button('allSkip').props.disabled).toBe(true);
});

it.each(['rejection_check_failed', 'invalid_proposal_choices', 'empty_extraction_rules', 'extraction_rules_too_long', 'invalid_rejection_id'])
('round9-12 maps %s to a distinct bilingual error', (code) => {
  const key = memoryErrorKey(code);
  expect(key).toBe(`botMemory.error.${code}`);
  expectBilingual(key);
});

it('switches daily, weekly, interval schedules and approval mode with weekday min-1 guard', async () => {
  await mount({
    ...overview,
    autoCompile: {
      enabled: true,
      scheduleMode: 'daily',
      time: '22:00',
      weekdays: [1, 3, 5],
      timezone: 'Asia/Shanghai',
      intervalMinutes: 60,
      approvalMode: 'manual',
    },
  });
  expect(text(renderer.root)).toContain(t('botMemory.scheduleDailyBadge', { time: '22:00' }));

  await press('advanced');
  expect(text(all('fieldset')[0])).toContain('Asia/Shanghai');

  // Update daily time
  const timeInput = all('input').find(i => i.props.type === 'time')!;
  requests.mockReturnValueOnce(json({
    ...overview,
    autoCompile: {
      enabled: true,
      scheduleMode: 'daily',
      time: '09:30',
      weekdays: [1, 3, 5],
      timezone: 'Asia/Shanghai',
      intervalMinutes: 60,
      approvalMode: 'manual',
    },
  }));
  await change(timeInput, '09:30');
  expect(write('PUT', '/settings')).toMatchObject({
    autoCompile: { scheduleMode: 'daily', time: '09:30', timezone: 'Asia/Shanghai' },
  });

  // Switch to weekly
  requests.mockClear();
  requests.mockReturnValueOnce(json({
    ...overview,
    autoCompile: {
      enabled: true,
      scheduleMode: 'weekly',
      time: '09:30',
      weekdays: [1],
      timezone: 'Asia/Shanghai',
      intervalMinutes: 60,
      approvalMode: 'manual',
    },
  }));
  await press('scheduleWeekly');
  expect(write('PUT', '/settings')).toMatchObject({
    autoCompile: { scheduleMode: 'weekly', weekdays: [1, 3, 5], time: '09:30' },
  });
  expect(text(renderer.root)).toContain(t('botMemory.scheduleWeeklyBadge', { days: label('weekday.1'), time: '09:30' }));

  // Cannot deselect the last remaining weekday
  requests.mockClear();
  const mondayBtn = all('button').find(b => text(b) === label('weekday.1') && b.props['aria-pressed'] === true)!;
  await click(mondayBtn);
  expect(requests).not.toHaveBeenCalled();

  // Adding Wednesday sends sorted [1, 3]
  requests.mockReturnValueOnce(json({
    ...overview,
    autoCompile: {
      enabled: true,
      scheduleMode: 'weekly',
      time: '09:30',
      weekdays: [1, 3],
      timezone: 'Asia/Shanghai',
      intervalMinutes: 60,
      approvalMode: 'manual',
    },
  }));
  const wednesdayBtn = all('button').find(b => text(b) === label('weekday.3'))!;
  await click(wednesdayBtn);
  expect(write('PUT', '/settings')).toMatchObject({
    autoCompile: { scheduleMode: 'weekly', weekdays: [1, 3] },
  });

  // Switch approval mode to auto
  requests.mockClear();
  requests.mockReturnValueOnce(json({
    ...overview,
    autoCompile: {
      enabled: true,
      scheduleMode: 'weekly',
      time: '09:30',
      weekdays: [1, 3],
      timezone: 'Asia/Shanghai',
      intervalMinutes: 60,
      approvalMode: 'auto',
    },
  }));
  await press('approvalAuto');
  expect(write('PUT', '/settings')).toMatchObject({
    autoCompile: { approvalMode: 'auto' },
  });
});

it('shows an alert and disables organize when proposal_store_corrupted is reported', async () => {
  await mount({ ...overview, pendingProposal: null, issueCode: 'proposal_store_corrupted' });
  const alert = text(renderer.root.findByProps({ role: 'alert' }));
  expect(alert).toContain(label('error.proposal_store_corrupted'));
  expect(button('compile').props.disabled).toBe(true);
  expect(button('compile').props.title).toBe(label('error.proposal_store_corrupted'));
});
