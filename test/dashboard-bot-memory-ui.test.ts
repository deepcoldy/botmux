import React from 'react';
import Renderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import { memoryErrorKey } from '../src/dashboard/web/bot-memory-types.js';
import { BotMemoryPanel } from '../src/dashboard/web/bot-memory-panel.js';
import { toast } from '../src/dashboard/web/toast.js';
import { confirm } from '../src/dashboard/web/confirm-modal.js';
import { pendingLeavePrompt } from '../src/dashboard/web/leave-guard.js';
import { t } from '../src/dashboard/web/ui.js';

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
  root: '/records',
  entries: [page('Alpha'), page('Beta')],
  stats: { pageCount: 2, inboxCount: 1, pendingTraceCount: 2 },
  autoCompile: { enabled: false, intervalMinutes: 60 },
};
const off = { ...overview, enabled: false, source: 'none', entries: [] };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const patchBot = vi.fn();
const panel = (id = 'a', apiOnly = false, active = true) =>
  React.createElement(BotMemoryPanel, { active, bot: { larkAppId: id, apiOnly }, patchBot });
let renderer: Renderer.ReactTestRenderer;
const requests = vi.fn<(url: string, init: RequestInit) => Response | Promise<Response>>();
async function mount(data: unknown = overview, apiOnly = false) {
  requests.mockImplementation((url) =>
    json(url.includes('/page?') ? page(url.includes('Beta') ? 'Beta' : 'Alpha') : data),
  );
  vi.stubGlobal('fetch', requests);
  await act(async () => {
    renderer = Renderer.create(panel('a', apiOnly));
  });
}
afterEach(() => {
  act(() => renderer?.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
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
it('keeps an overlong note open with its draft and allows saving it directly', async () => {
  await mount();
  await press('add');
  const dialog = all('dialog')[0];
  const [title, pending] = dialog.findAllByType('input');
  const body = Array.from({ length: 60 }, (_, i) => `Line ${i + 1}`).join('\n');
  await change(title, 'Long note');
  await change(dialog.findByType('textarea'), body);
  await press('decision');
  await change(pending, true);
  requests.mockReturnValueOnce(json({ ok: false, error: 'note_too_long', maxLines: 50 }, 400));
  await press('saveNew');
  expect(write('POST', '/notes')).toEqual({ title: 'Long note', body, kind: 'decision' });
  expect(all('dialog')).toEqual([dialog]);
  expect(title.props.value).toBe('Long note');
  expect(dialog.findByType('textarea').props.value).toBe(body);
  expect(pending.props.checked).toBe(true);
  expect(button('decision').props['aria-pressed']).toBe(true);
  expect(text(dialog.findByProps({ role: 'alert' }))).toBe(label('error.note_too_long'));

  await change(pending, false);
  requests.mockReturnValueOnce(json(page('Beta')));
  await press('saveNew');
  expect(write('PUT', '/page')).toEqual({ title: 'Long note', body, category: 'decision' });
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
  expect(createDashboardTranslator('zh')('botMemory.useSharedMemory')).toBe('恢复使用共享记忆');
  expect(createDashboardTranslator('zh')('botMemory.useSharedMemoryHint'))
    .toBe('移除本机器人的独立记忆后，将自动恢复使用共享默认记忆；原目录中的文件不会被删除。');
  expect(createDashboardTranslator('en')('botMemory.useSharedMemory')).toBe('Use shared memory');
});

it.each([
  ['page_not_found', '找不到这条记忆，可能已被删除。'],
  ['note_too_long', '待整理便签内容过长，请精简后再保存，或取消勾选「先放进待整理」直接存为正式记忆。'],
  ['lock_timeout', '记忆正在被其他操作使用，请稍后再试。'],
  ['git_commit_failed', '保存历史版本失败，本次改动已撤销，请稍后重试。'],
  ['git_staged_conflict', '记忆目录中有未提交的本地暂存修改，请先处理后再保存。'],
  ['rollback_dirty_worktree', '记忆目录中有未提交的本地修改，为防覆盖已取消还原。'],
  ['wiki_dir_conflict', '该记忆目录已被其他机器人使用，请换一个目录。'],
  ['git_unavailable', '当前记忆目录不支持历史还原。'],
  ['invalid_trace_scope', '原有对话记录规则无效，请先在设置中检查后再开启。'],
  ['slug_exhausted', '同名记忆过多，请换一个标题。'],
  ['index_capacity_exceeded', '记忆条目已达总览上限，请先合并或清理部分条目。'],
  ['not_found', '找不到这条记忆，请刷新后重试'],
])('maps %s to a specific explanation in both languages', (code, chinese) => {
  const zh = createDashboardTranslator('zh');
  const en = createDashboardTranslator('en');
  const key = memoryErrorKey(code);
  expect(zh(key)).toBe(chinese);
  expect(en(key)).not.toBe(zh(key));
  expect(en(key)).not.toBe(en('botMemory.error.unknown'));
  expect(en(key)).not.toMatch(/\b(Git|Etag|Slug|Lint|Trace|Inbox|SHA|Index)\b/i);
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
it('organizes, schedules, checks integrity, confirms restore and unlink', async () => {
  await mount();
  expect(button('history')).toBeUndefined();
  requests.mockReturnValueOnce(json({ ok: true, overview, changed: true, processedInbox: 1, processedTraces: 2 }));
  await press('compile');
  expect(write('POST', '/compile')).toEqual({});
  await press('advanced');
  await change(
    all('input').find((n) => n.props.role === 'switch')!,
    true,
  );
  await change(all('select')[0], '360');
  await press('save');
  expect(write('PUT', '/settings')).toEqual({ autoCompile: { enabled: true, intervalMinutes: 360 } });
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

it('patches the bot with the saved custom folder and limits', async () => {
  await mount();
  await press('advanced');
  const form = all('form')[0];
  const fields = form.findAllByType('input');
  await change(fields[0], '/custom');
  await change(fields[1], '120');
  await change(fields[2], '4096');
  const compiledWiki = { root: '/custom', maxIndexLines: 120, maxIndexBytes: 4096 };
  requests.mockReturnValueOnce(json({ ...overview, ...compiledWiki, compiledWiki }));
  await act(async () => form.props.onSubmit({ preventDefault() {} }));
  expect(write('PUT', '/settings')).toEqual({ compiledWiki });
  expect(patchBot).toHaveBeenCalledWith('a', { compiledWiki });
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
  { runSeq: 7, compiledAt: startedAt, success: false },
  { runSeq: undefined, compiledAt: '2026-12-19T05:59:59.999Z', success: false },
  { runSeq: undefined, compiledAt: startedAt, success: true },
  { runSeq: 8, compiledAt: '2026-12-19T06:01:00.000Z', success: true },
])('only announces an idle result from this run (%j)', async ({ runSeq, compiledAt, success }) => {
  vi.useFakeTimers();
  await mount({ ...running, compiler: { ...running.compiler, runSeq: runSeq === undefined ? undefined : 7 } });
  requests.mockReturnValueOnce(json({
    ...complete,
    compiler: { ...complete.compiler, runSeq, lastResult: { ...result, compiledAt } },
  }));
  await advance();
  expect(button('compile').props.disabled).toBe(false);
  if (success) {
    expect(toast).toHaveBeenCalledExactlyOnceWith(t('botMemory.compiled', { n: 3, m: 4, pages: 1 }), { kind: 'success' });
  } else {
    expect(toast).not.toHaveBeenCalled();
  }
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
  requests.mockReturnValueOnce(started());
  await press('retry');
  expect(write('POST', '/compile')).toEqual({});
  expect(button('retry')).toBeUndefined();
  requests.mockReturnValueOnce(json(complete));
  await advance();
  requests.mockReturnValueOnce(json({ ok: true, started: false, changed: false, overview: complete }));
  await press('compile');
  expect(toast).toHaveBeenLastCalledWith(label('unchanged'), { kind: 'success' });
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
  expect(text(all('fieldset')[0])).toContain(label('unsupported'));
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

it('renders a custom interval and maps a rejected start to a readable reason', async () => {
  await mount({ ...scheduled, autoCompile: { enabled: true, intervalMinutes: 30 } });
  expect(text(renderer.root)).toContain(t('botMemory.schedule', { interval: t('botMemory.minutes', { n: 30 }) }));
  requests.mockReturnValueOnce(json({ ok: false, error: 'compiler_unavailable', reason: 'isolated_cli_isolated_login_required' }, 409));
  await press('compile');
  expect(toast).toHaveBeenCalledWith(label('login'), { kind: 'error' });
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
