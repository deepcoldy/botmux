import React from 'react';
import Renderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { it, expect, vi, afterEach } from 'vitest';
import { BotMemoryPanel } from '../src/dashboard/web/bot-memory-panel.js';
import { confirm } from '../src/dashboard/web/confirm-modal.js';
import { pendingLeavePrompt } from '../src/dashboard/web/leave-guard.js';
import { t } from '../src/dashboard/web/ui.js';

vi.mock('../src/dashboard/web/confirm-modal.js', () => ({ confirm: vi.fn(async () => true) }));
vi.mock('../src/dashboard/web/toast.js', () => ({ toast: vi.fn() }));
vi.mock('../src/dashboard/web/control-csrf.js', () => ({
  controlCsrfHeaders: () => ({ 'x-botmux-csrf': 'first' }),
}));
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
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
const panel = (id = 'a', apiOnly = false) =>
  React.createElement(BotMemoryPanel, { active: true, bot: { larkAppId: id, apiOnly }, patchBot });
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
