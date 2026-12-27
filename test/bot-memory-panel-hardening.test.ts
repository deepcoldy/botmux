import React from 'react';
import Renderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WIKI_L1_HARD_MAX_BYTES, WIKI_L1_HARD_MAX_LINES } from '../src/core/wiki/types.js';
import { DashboardRequestError } from '../src/dashboard/web/dashboard-api.js';
import {
  advanceOverviewSeq,
  BotMemoryPanel,
  effectiveTime,
  effectiveWeekdays,
  formatRelativeTime,
  InvalidOverviewPayloadError,
  isLatestOverviewSeq,
  isValidScheduleTime,
  nextPollOutcome,
  POLL_BASE_DELAY_MS,
  POLL_MAX_CONSECUTIVE_FAILURES,
  POLL_MAX_DELAY_MS,
  renderSafeMemoryHtml,
  resolveCsrfRetry,
  sanitizeMemoryHtml,
  sanitizeSafeMemoryUrl,
  shouldResetDraftForOverview,
  validateStorageSettings,
} from '../src/dashboard/web/bot-memory-panel.js';
import { confirm } from '../src/dashboard/web/confirm-modal.js';
import { controlCsrfHeaders } from '../src/dashboard/web/control-csrf.js';
import { pendingLeavePrompt } from '../src/dashboard/web/leave-guard.js';
import { toast } from '../src/dashboard/web/toast.js';
import { t } from '../src/dashboard/web/ui.js';

vi.mock('../src/dashboard/web/confirm-modal.js', () => ({
  confirm: vi.fn(async () => true),
}));
vi.mock('../src/dashboard/web/toast.js', () => ({
  toast: vi.fn(),
}));
vi.mock('../src/dashboard/web/control-csrf.js', () => ({
  controlCsrfHeaders: vi.fn(() => ({ 'x-botmux-csrf': 'csrf-initial' })),
}));

const label = (key: string) => t('botMemory.' + key);
const base = '/api/bots/a/memory';
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

const makePage = (name: string, overrides: Record<string, unknown> = {}) => ({
  ok: true,
  path: `topics/${name}.md`,
  kind: 'page',
  title: name,
  summary: `summary ${name}`,
  body: `**${name}**`,
  raw: `**${name}**`,
  etag: `rev-${name}`,
  category: 'topic',
  editable: true,
  deletable: true,
  updatedAt: new Date().toISOString(),
  lineCount: 1,
  bytes: 16,
  ...overrides,
});

const makeOverview = (overrides: Record<string, unknown> = {}) => ({
  ok: true,
  enabled: true,
  needsRepair: false,
  source: 'bot',
  root: '/records',
  inheritedGlobalRoot: null,
  globalConfigUnreadable: false,
  maxIndexLines: 120,
  maxIndexBytes: 8192,
  traceSupported: true,
  traceEnabled: true,
  hasSavedTracePolicy: true,
  traceIncludePrivate: false,
  traceDir: '/traces',
  autoCompile: {
    enabled: false,
    scheduleMode: 'interval',
    intervalMinutes: 60,
    approvalMode: 'manual',
  },
  pendingProposal: null,
  stats: {
    pageCount: 2,
    inboxCount: 1,
    pendingTraceCount: 0,
    indexLines: 10,
    indexMaxLines: 120,
    lastCompiledAt: null,
    lastLintStatus: 'unknown',
    lastLintWarnings: 0,
    lastLintErrors: 0,
  },
  entries: [makePage('Alpha'), makePage('Beta')],
  ...overrides,
});

const makeProposal = (id = 'prop-1') => ({
  id,
  nonce: 'nonce-1',
  wikiRoot: '/records',
  createdAt: new Date().toISOString(),
  trigger: 'manual' as const,
  status: 'pending' as const,
  processedInboxPaths: ['inbox/a.md'],
  processedTraceSessionIds: [],
  skippedTraceSessionIds: [],
  changes: [
    {
      action: 'update' as const,
      path: 'topics/Alpha.md',
      category: 'topic' as const,
      title: 'Alpha',
      summary: 'Update Alpha',
      sources: ['inbox/a.md'],
      beforeBody: 'old',
      afterBody: 'new',
      beforeEtag: 'rev-Alpha',
      diffPreview: '-old\n+new',
      addedLines: 1,
      removedLines: 1,
    },
  ],
});

describe('bot-memory-panel pure hardening primitives', () => {
  describe('XSS & URL defense-in-depth sanitization', () => {
    it('strips dangerous elements, nested script tricks, event handlers, and inline styles', () => {
      const dirty = [
        '<script>alert(1)</script>',
        '<<x>script>alert(2)<</x>/script>',
        '<style>body{background:url(javascript:alert(3))}</style>',
        '<iframe src="https://evil.example">frame</iframe>',
        '<object data="javascript:alert(4)">obj</object>',
        '<embed src="https://evil.example/a.swf">',
        '<svg onload="alert(5)"><script>alert(6)</script></svg>',
        '<img src="x" onerror="alert(7)">',
        '<p onclick="alert(8)" onmouseover=alert(9) style="position:fixed">Hello <strong>world</strong></p>',
      ].join('');

      const clean = sanitizeMemoryHtml(dirty);
      expect(clean).toBe('<p>Hello <strong>world</strong></p>');
      expect(clean).not.toMatch(/<(script|style|iframe|object|embed|svg|img)/i);
      expect(clean).not.toMatch(/\bon\w+\s*=|style\s*=/i);

      const mangled = sanitizeMemoryHtml('<scr<script>ipt>alert(2)</scr</script>ipt>');
      expect(mangled).not.toMatch(/<script/i);
      expect(mangled).not.toContain('<');
    });

    it.each([
      ['javascript:alert(1)'],
      ['JAVASCRIPT:alert(1)'],
      ['vbscript:msgbox(1)'],
      ['data:text/html,<script>alert(1)</script>'],
      ['&#106;&#97;&#118;&#97;&#115;&#99;&#114;&#105;&#112;&#116;:alert(1)'],
      ['java&#x09;script:alert(1)'],
      ['java\x00script:alert(1)'],
      ['\r\njavascript:alert(1)'],
      ['https://example.org/\x00evil'],
      ['https://example.org/\r\nSet-Cookie:a=1'],
      ['http:evil'],
      ['https:evil'],
      ['http:///evil.example'],
      ['http:\\\\evil.example'],
      ['mailto:'],
      ['mailto:bad user@example.org'],
    ])('rejects unsafe or malformed URL: %s', (badUrl) => {
      expect(sanitizeSafeMemoryUrl(badUrl)).toBeNull();
      const html = sanitizeMemoryHtml(`<a href="${badUrl}" onclick="evil()">link</a>`);
      expect(html).toBe('<a>link</a>');
      expect(html).not.toContain('href=');
      expect(html).not.toContain('onclick');
    });

    it('preserves safe http/https/mailto links and enforces target=_blank and rel hardening', () => {
      const html = sanitizeMemoryHtml(
        '<a href="https://example.org/docs?a=1&amp;b=2" target="_self" rel="opener" onclick="evil()">Docs</a>' +
          '<a href="mailto:team@example.org">Mail</a>',
      );
      expect(html).toBe(
        '<a href="https://example.org/docs?a=1&amp;b=2" target="_blank" rel="noopener noreferrer nofollow">Docs</a>' +
          '<a href="mailto:team@example.org" target="_blank" rel="noopener noreferrer nofollow">Mail</a>',
      );
    });

    it('blocks malformed image-link schemes that markdown preview alone would emit', () => {
      const rendered = renderSafeMemoryHtml('![pic](http:evil) [ok](https://example.org/path?x=1&y=2)');
      expect(rendered).not.toContain('href="http:evil"');
      expect(rendered).toContain('class="session-card-exchange-img"');
      expect(rendered).toContain('href="https://example.org/path?x=1&amp;y=2"');
      expect(rendered).toContain('rel="noopener noreferrer nofollow"');
      expect(rendered).toContain('target="_blank"');
    });
  });

  describe('sequence fencing and draft reset predicates', () => {
    it('advances overview sequence monotonically and rejects stale sequences', () => {
      const seqRef = { current: 0 };
      const s1 = advanceOverviewSeq(seqRef);
      expect(s1).toBe(1);
      expect(isLatestOverviewSeq(seqRef, s1)).toBe(true);
      const s2 = advanceOverviewSeq(seqRef);
      expect(s2).toBe(2);
      expect(isLatestOverviewSeq(seqRef, s1)).toBe(false);
      expect(isLatestOverviewSeq(seqRef, s2)).toBe(true);
    });

    it('requests draft reset only when draft exists and overview leaves active workspace', () => {
      expect(shouldResetDraftForOverview({ enabled: false, needsRepair: false }, true)).toBe(true);
      expect(shouldResetDraftForOverview({ enabled: true, needsRepair: true }, true)).toBe(true);
      expect(shouldResetDraftForOverview({ enabled: true, needsRepair: false }, true)).toBe(false);
      expect(shouldResetDraftForOverview({ enabled: false, needsRepair: true }, false)).toBe(false);
    });
  });

  describe('schedule, weekday, storage, and relative time validation', () => {
    it('accepts only 00:00..23:59 schedule times and falls back safely', () => {
      expect(isValidScheduleTime('00:00')).toBe(true);
      expect(isValidScheduleTime('09:30')).toBe(true);
      expect(isValidScheduleTime('23:59')).toBe(true);
      for (const bad of ['24:00', '24:60', '29:99', '9:30', '-1:00', '12:60', '', 'ab:cd', null, undefined]) {
        expect(isValidScheduleTime(bad)).toBe(false);
        expect(effectiveTime({ time: bad as string })).toBe('22:00');
      }
    });

    it('sanitizes weekdays to unique sorted integers in 0..6 and falls back to [1, 3, 5]', () => {
      expect(effectiveWeekdays({ weekdays: [5, 1, 1, -1, 7, 2.5, Number.NaN, 0] })).toEqual([0, 1, 5]);
      expect(effectiveWeekdays({ weekdays: [-1, 7, 99, Number.NaN] })).toEqual([1, 3, 5]);
      expect(effectiveWeekdays({ weekdays: [] })).toEqual([1, 3, 5]);
    });

    it('validates custom storage root and integer bounds strictly', () => {
      expect(validateStorageSettings({ root: ' /safe/dir ', maxIndexLines: '100', maxIndexBytes: '4096' })).toEqual({
        ok: true,
        value: { root: '/safe/dir', maxIndexLines: 100, maxIndexBytes: 4096 },
      });
      expect(validateStorageSettings({ root: '/safe/dir', maxIndexLines: '', maxIndexBytes: '' })).toEqual({
        ok: true,
        value: { root: '/safe/dir', maxIndexLines: undefined, maxIndexBytes: undefined },
      });
      expect(validateStorageSettings({ root: '/bad\x00dir' })).toEqual({
        ok: false,
        field: 'root',
        code: 'invalid_root',
      });
      expect(validateStorageSettings({ root: '/bad\ndir' })).toEqual({
        ok: false,
        field: 'root',
        code: 'invalid_root',
      });
      for (const badLines of ['0', '-5', '10.5', 'NaN', String(WIKI_L1_HARD_MAX_LINES + 1)]) {
        expect(validateStorageSettings({ root: '/safe', maxIndexLines: badLines })).toEqual({
          ok: false,
          field: 'maxIndexLines',
          code: 'invalid_max_index_lines',
        });
      }
      for (const badBytes of ['1023', '-1', '2048.5', 'abc', String(WIKI_L1_HARD_MAX_BYTES + 1)]) {
        expect(validateStorageSettings({ root: '/safe', maxIndexBytes: badBytes })).toEqual({
          ok: false,
          field: 'maxIndexBytes',
          code: 'invalid_max_index_bytes',
        });
      }
    });

    it('formats relative time safely for invalid dates and invalid locales', () => {
      const now = Date.parse('2026-12-20T12:00:00.000Z');
      expect(formatRelativeTime('not-a-date', 'en', 'Just now', now)).toBe('Just now');
      expect(formatRelativeTime('2026-12-20T11:55:00.000Z', 'invalid___locale', 'Just now', now)).toMatch(/5/);
    });
  });

  describe('poll convergence and CSRF retry decisions', () => {
    it('stops immediately on fatal HTTP/payload errors and backs off exponentially on transient failures', () => {
      for (const status of [400, 401, 403, 404, 422]) {
        expect(nextPollOutcome(new DashboardRequestError('denied', status, {}), 0)).toEqual({
          action: 'stop',
          reason: 'fatal',
        });
      }
      expect(nextPollOutcome(new InvalidOverviewPayloadError(), 0)).toEqual({
        action: 'stop',
        reason: 'fatal',
      });

      const transient = new DashboardRequestError('server_error', 503, {});
      const expectedDelays = [2500, 5000, 10_000, 20_000, POLL_MAX_DELAY_MS];
      let failures = 0;
      for (const delay of expectedDelays) {
        const outcome = nextPollOutcome(transient, failures);
        expect(outcome).toEqual({ action: 'retry', delayMs: delay, consecutiveFailures: failures + 1 });
        failures += 1;
      }
      expect(failures).toBe(POLL_MAX_CONSECUTIVE_FAILURES);
      expect(nextPollOutcome(transient, failures)).toEqual({
        action: 'stop',
        reason: 'max_retries',
      });
    });

    it('clears sticky cached CSRF token when 403 control_csrf_invalid omits a valid renewedCsrf', () => {
      const csrfErrNoToken = new DashboardRequestError('control_csrf_invalid', 403, { error: 'control_csrf_invalid' });
      expect(resolveCsrfRetry('stale-token', csrfErrNoToken, 'POST', false)).toEqual({
        retry: false,
        nextCachedToken: '',
      });

      const csrfErrBadToken = new DashboardRequestError('control_csrf_invalid', 403, {
        error: 'control_csrf_invalid',
        renewedCsrf: 'bad token with spaces!',
      });
      expect(resolveCsrfRetry('stale-token', csrfErrBadToken, 'PUT', false)).toEqual({
        retry: false,
        nextCachedToken: '',
      });

      const csrfErrRenewed = new DashboardRequestError('control_csrf_invalid', 403, {
        error: 'control_csrf_invalid',
        renewedCsrf: 'fresh-token-2',
      });
      expect(resolveCsrfRetry('stale-token', csrfErrRenewed, 'POST', false)).toEqual({
        retry: true,
        nextCachedToken: 'fresh-token-2',
      });

      const otherErr = new DashboardRequestError('owner_required', 403, { error: 'owner_required' });
      expect(resolveCsrfRetry('keep-token', otherErr, 'POST', false)).toEqual({
        retry: false,
        nextCachedToken: 'keep-token',
      });
    });
  });
});

describe('BotMemoryPanel behavioral hardening integration', () => {
  let renderer: Renderer.ReactTestRenderer;
  const patchBot = vi.fn();
  const requests = vi.fn<(url: string, init: RequestInit) => Response | Promise<Response>>();

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.mocked(confirm).mockImplementation(async () => true);
    vi.mocked(controlCsrfHeaders).mockReturnValue({ 'x-botmux-csrf': 'csrf-initial' });
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    requests.mockReset();
  });

  const makePanel = (props: Partial<React.ComponentProps<typeof BotMemoryPanel>> = {}) =>
    React.createElement(BotMemoryPanel, {
      active: true,
      bot: { larkAppId: 'a', apiOnly: false },
      patchBot,
      ...props,
    });

  async function mount(
    data: unknown = makeOverview(),
    props: Partial<React.ComponentProps<typeof BotMemoryPanel>> = {},
  ) {
    requests.mockImplementation((url) =>
      json(url.includes('/page?') ? makePage(url.includes('Beta') ? 'Beta' : 'Alpha') : data),
    );
    vi.stubGlobal('fetch', requests);
    await act(async () => {
      renderer = Renderer.create(makePanel(props));
    });
  }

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
    await act(async () => {
      n.props.onChange({ target: { value, checked: value } });
    });
  }
  async function advance(ms = POLL_BASE_DELAY_MS) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  it('prevents a slow GET /memory from overwriting a newer write response (configure & proposal)', async () => {
    const initial = makeOverview({ pendingProposal: makeProposal('prop-race') });
    await mount(initial, { bot: { larkAppId: 'a', apiOnly: false, compiledWiki: { root: '/r1' } } });

    let resolveSlowLoad!: (res: Response) => void;
    requests.mockImplementation((url, init) => {
      if (url === base && (!init?.method || init.method === 'GET')) {
        return new Promise((resolve) => {
          resolveSlowLoad = resolve;
        });
      }
      if (url === `${base}/proposals/prop-race/approve` && init?.method === 'POST') {
        return json({
          ok: true,
          proposal: { ...makeProposal('prop-race'), status: 'applied' },
          overview: makeOverview({ pendingProposal: null, entries: [makePage('Alpha'), makePage('Gamma')] }),
        });
      }
      return json(makePage('Alpha'));
    });

    // Trigger a slow GET /memory via overrideSignature change without locking writes.
    await act(async () => {
      renderer.update(makePanel({ bot: { larkAppId: 'a', apiOnly: false, compiledWiki: { root: '/r2' } } }));
    });
    expect(resolveSlowLoad).toBeDefined();

    // Approve proposal while slow load is still in-flight.
    await press('proposalApprove');
    expect(renderer.root.findAllByProps({ className: 'bm-mem-proposal' })).toHaveLength(0);
    expect(text(renderer.root)).toContain('Gamma');

    // Now the stale GET /memory resolves with old pendingProposal; it must be ignored.
    await act(async () => {
      resolveSlowLoad(json(initial));
    });
    expect(renderer.root.findAllByProps({ className: 'bm-mem-proposal' })).toHaveLength(0);
    expect(text(renderer.root)).toContain('Gamma');
  });

  it('rejects a stale poll response when an override reload advances overviewSeq', async () => {
    vi.useFakeTimers();
    const running = makeOverview({
      compiler: { available: true, status: 'running', runSeq: 1, startedAt: new Date().toISOString() },
    });
    await mount(running, { bot: { larkAppId: 'a', apiOnly: false, compiledWiki: { root: '/r1' } } });

    let resolvePoll!: (res: Response) => void;
    let pollIssued = false;
    requests.mockImplementation((url) => {
      if (url === base && !pollIssued) {
        pollIssued = true;
        return new Promise((resolve) => {
          resolvePoll = resolve;
        });
      }
      if (url === base) {
        return json(makeOverview({
          root: '/r2',
          entries: [makePage('Alpha'), makePage('FreshAfterOverride')],
          compiler: { available: true, status: 'running', runSeq: 1, startedAt: new Date().toISOString() },
        }));
      }
      return json(makePage('Alpha'));
    });

    await advance();
    expect(pollIssued).toBe(true);

    // Override signature changes and reloads fresher overview while poll is in flight.
    await act(async () => {
      renderer.update(makePanel({ bot: { larkAppId: 'a', apiOnly: false, compiledWiki: { root: '/r2' } } }));
    });
    expect(text(renderer.root)).toContain('FreshAfterOverride');

    // Stale poll returns older entries without FreshAfterOverride -> must NOT overwrite.
    await act(async () => {
      resolvePoll(json(makeOverview({
        root: '/r1',
        entries: [makePage('Alpha'), makePage('StalePollEntry')],
        compiler: { available: true, status: 'idle', runSeq: 2, lastResult: { compiledAt: new Date().toISOString(), changed: true, processedInbox: 1, processedTraces: 0, skippedTraces: 0, touchedPages: ['a'] } },
      })));
    });
    expect(text(renderer.root)).toContain('FreshAfterOverride');
    expect(text(renderer.root)).not.toContain('StalePollEntry');
  });

  it('aborts in-flight page select when leaving tab and ignores late error/data', async () => {
    await mount();
    let resolvePage!: (res: Response) => void;
    requests.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePage = resolve;
      }),
    );

    const items = renderer.root.findAllByProps({ className: 'bm-mem-item' });
    await click(items[1]!);
    const selectSignal = requests.mock.calls.at(-1)![1].signal!;
    expect(selectSignal.aborted).toBe(false);

    await act(async () => {
      renderer.update(makePanel({ active: false }));
    });
    expect(selectSignal.aborted).toBe(true);

    await act(async () => {
      resolvePage(json(makePage('Beta', { body: 'STALE_BETA' })));
    });
    expect(renderer.root.findAllByProps({ role: 'alert' })).toHaveLength(0);
  });

  it.each([
    { label: 'disabled', patch: { enabled: false, needsRepair: false }, btnKey: 'enable' },
    { label: 'needsRepair', patch: { enabled: true, needsRepair: true }, btnKey: 'rebuild' },
  ])('resets open draft and unlocks onboarding controls when overview transitions to $label under preservePage=true', async ({ patch, btnKey }) => {
    const dirtyRef = { current: false };
    await mount(makeOverview(), {
      dirtyRef,
      bot: { larkAppId: 'a', apiOnly: false, compiledWiki: { root: '/r1' } },
    });

    await press('edit');
    await change(all('textarea')[0]!, 'unsaved work');
    expect(dirtyRef.current).toBe(true);
    expect(pendingLeavePrompt()).not.toBeNull();

    // Override signature change invokes load(path, true) (preservePage=true), returning onboarding state.
    requests.mockImplementation((url) =>
      url === base ? json(makeOverview({ ...patch, entries: [] })) : json(makePage('Alpha')),
    );
    await act(async () => {
      renderer.update(makePanel({
        dirtyRef,
        bot: { larkAppId: 'a', apiOnly: false, compiledWiki: { root: '/r2' } },
      }));
    });

    // Draft must be cleared: onboarding primary action is NOT deadlocked/disabled and leave guards are released.
    expect(button(btnKey).props.disabled).toBe(false);
    expect(dirtyRef.current).toBe(false);
    expect(pendingLeavePrompt()).toBeNull();
    expect(toast).toHaveBeenCalledWith(label('error.configuration_changed'), { kind: 'error' });
  });

  it('withdraws pending destructive confirmation on tab exit so no cross-tab write executes', async () => {
    await mount();
    let capturedSignal: AbortSignal | undefined;
    vi.mocked(confirm).mockImplementationOnce(
      (opts) =>
        new Promise<boolean>((resolve) => {
          capturedSignal = opts.signal;
          opts.signal?.addEventListener('abort', () => resolve(false), { once: true });
        }),
    );

    await act(async () => {
      void button('delete').props.onClick();
    });
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal!.aborted).toBe(false);

    // Leave tab before confirming -> signal aborts -> confirm resolves false -> DELETE never sent.
    await act(async () => {
      renderer.update(makePanel({ active: false }));
    });
    expect(capturedSignal!.aborted).toBe(true);
    expect(requests.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
  });

  it('prevents re-entrant leave() confirmations on rapid double cancel', async () => {
    await mount();
    await press('edit');
    await change(all('textarea')[0]!, 'dirty text');

    let finishConfirm!: (ok: boolean) => void;
    vi.mocked(confirm).mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finishConfirm = resolve;
        }),
    );

    const cancelBtn = button('cancel');
    await act(async () => {
      void cancelBtn.props.onClick();
      void cancelBtn.props.onClick();
    });
    expect(confirm).toHaveBeenCalledTimes(1);

    await act(async () => {
      finishConfirm(true);
    });
    expect(all('textarea')).toHaveLength(0);
  });

  it('attaches Cmd/Ctrl+S listener once per edit session and ignores invalid blank drafts', async () => {
    const target = new EventTarget();
    const addSpy = vi.spyOn(target, 'addEventListener');
    vi.stubGlobal('window', target);

    await mount();
    await press('edit');
    const keydownAddsBeforeTyping = addSpy.mock.calls.filter(([ev]) => ev === 'keydown').length;
    expect(keydownAddsBeforeTyping).toBe(1);

    await change(all('textarea')[0]!, 'first edit');
    await change(all('textarea')[0]!, 'second edit');
    expect(addSpy.mock.calls.filter(([ev]) => ev === 'keydown').length).toBe(1);

    // Clear body -> invalid draft -> Ctrl+S must NOT fire PUT /page.
    await change(all('textarea')[0]!, '   ');
    requests.mockClear();
    const evt = Object.assign(new Event('keydown', { cancelable: true }), { key: 's', ctrlKey: true });
    await act(async () => {
      target.dispatchEvent(evt);
    });
    expect(evt.defaultPrevented).toBe(true);
    expect(requests.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  });

  it('blocks invalid schedule time, sanitizes dirty weekdays, and rejects invalid custom storage settings in UI', async () => {
    await mount(
      makeOverview({
        autoCompile: {
          enabled: true,
          scheduleMode: 'weekly',
          time: '29:99',
          weekdays: [1, 99, -2],
          timezone: 'UTC',
          intervalMinutes: 60,
          approvalMode: 'manual',
        },
      }),
    );

    // Dirty time falls back to 22:00 and dirty weekdays sanitize to [1] (no botMemory.weekday.99 leak).
    expect(text(renderer.root)).toContain('22:00');
    expect(text(renderer.root)).not.toContain('weekday.99');

    await press('advanced');
    requests.mockClear();

    // Min-1 weekday guard must hold because sanitized weekdays is [1], not [1, 99, -2].
    const monBtn = all('button').find((b) => text(b) === label('weekday.1') && b.props['aria-pressed'] === true)!;
    await click(monBtn);
    expect(requests).not.toHaveBeenCalled();

    // Invalid timeDraft 29:99 must not send PUT /settings.
    const timeInput = all('input').find((i) => i.props.type === 'time')!;
    await change(timeInput, '29:99');
    expect(requests).not.toHaveBeenCalled();

    // Invalid storage root with NUL byte and out-of-range lines must block PUT /settings and show alert.
    const form = all('form')[0]!;
    const fields = form.findAllByType('input');
    const submit = () => act(async () => {
      form.props.onSubmit({ preventDefault() {} });
    });

    await change(fields[0]!, '/bad\x00root');
    await submit();
    expect(requests.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
    expect(text(all('details')[0]!.findByProps({ role: 'alert' }))).toBe(label('error.invalid_path'));

    await change(fields[0]!, '/good/root');
    await change(fields[1]!, String(WIKI_L1_HARD_MAX_LINES + 5));
    await submit();
    expect(requests.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
    expect(all('details')[0]!.findByProps({ role: 'alert' })).toBeDefined();
  });

  it('does not toast saved on post-save refresh failure and retries using the newly saved path', async () => {
    await mount();
    await press('add');
    const dialog = all('dialog')[0]!;
    await change(dialog.findAllByType('input')[0]!, 'New Note');
    await change(dialog.findByType('textarea'), 'Body text');

    const createdPage = makePage('NewNote', { path: 'topics/NewNote.md', title: 'New Note' });
    requests
      .mockReturnValueOnce(json(createdPage))
      .mockReturnValueOnce(json({ ok: false, error: 'lock_timeout' }, 503));

    await press('saveNew');

    // Must NOT show green saved toast; must show error alert and error toast.
    expect(toast).not.toHaveBeenCalledWith(label('saved'), { kind: 'success' });
    expect(toast).toHaveBeenCalledWith(label('error.lock_timeout'), { kind: 'error' });
    expect(text(renderer.root.findByProps({ role: 'alert' }))).toContain(label('error.lock_timeout'));

    // Retrying from the error view must load and select the newly created path, not old Alpha.
    requests.mockImplementation((url) => {
      if (url === base) return json(makeOverview({ entries: [makePage('Alpha'), createdPage] }));
      if (url.includes('NewNote')) return json(createdPage);
      return json(makePage('Alpha'));
    });
    await press('retry');
    expect(requests.mock.calls.some(([url]) => url.includes('path=topics%2FNewNote.md'))).toBe(true);
    expect(all('h2').map(text)).toContain('New Note');
  });

  it('clears lastRequestedPath on delete so retry after refresh failure does not re-request deleted page', async () => {
    await mount();
    requests
      .mockReturnValueOnce(json({ ok: true }))
      .mockReturnValueOnce(json({ ok: false, error: 'unknown' }, 500));

    await press('delete');
    expect(renderer.root.findByProps({ role: 'alert' })).toBeDefined();

    requests.mockClear();
    requests.mockImplementation((url) => {
      if (url === base) return json(makeOverview({ entries: [makePage('Beta')] }));
      return json(makePage('Beta'));
    });
    await press('retry');
    expect(requests.mock.calls.some(([url]) => url.includes('Alpha'))).toBe(false);
    expect(requests.mock.calls.some(([url]) => url.includes('Beta'))).toBe(true);
  });

  it('stops polling immediately on 403 or malformed overview payload and surfaces visible error', async () => {
    vi.useFakeTimers();
    const running = makeOverview({
      compiler: { available: true, status: 'running', runSeq: 3, startedAt: new Date().toISOString() },
    });
    await mount(running);

    requests.mockClear().mockReturnValueOnce(json({ ok: false, error: 'owner_required' }, 403));
    await advance();
    expect(text(renderer.root.findByProps({ role: 'alert' }))).toContain(label('error.owner_required'));

    // Polling must have completely stopped.
    requests.mockClear();
    await advance(POLL_MAX_DELAY_MS * 2);
    expect(requests).not.toHaveBeenCalled();

    // Also test malformed payload stops polling immediately.
    await mount(running);
    requests.mockClear().mockReturnValueOnce(json({ ok: true, enabled: true }));
    await advance();
    expect(renderer.root.findByProps({ role: 'alert' })).toBeDefined();
    requests.mockClear();
    await advance(POLL_MAX_DELAY_MS * 2);
    expect(requests).not.toHaveBeenCalled();
  });

  it('backs off exponentially on repeated transient poll failures and halts after max retries', async () => {
    vi.useFakeTimers();
    const running = makeOverview({
      compiler: { available: true, status: 'running', runSeq: 4, startedAt: new Date().toISOString() },
    });
    await mount(running);

    requests.mockClear().mockImplementation(() => json({ ok: false, error: 'unknown' }, 503));

    const intervals = [2500, 2500, 5000, 10_000, 20_000, 30_000];
    for (let idx = 0; idx < intervals.length; idx++) {
      await advance(intervals[idx]!);
      expect(requests).toHaveBeenCalledTimes(idx + 1);
    }

    // After exceeding max consecutive failures, polling stops and error alert is displayed.
    expect(renderer.root.findByProps({ role: 'alert' })).toBeDefined();
    requests.mockClear();
    await advance(POLL_MAX_DELAY_MS * 2);
    expect(requests).not.toHaveBeenCalled();
  });

  it('clears actionError when closing History modal so errors do not leak to main workspace', async () => {
    await mount();
    await press('advanced');
    requests.mockReturnValueOnce(
      json({ ok: true, commits: [{ sha: 'abc123', shortSha: 'abc123', date: new Date().toISOString(), message: 'snap' }] }),
    );
    await press('history');

    requests.mockReturnValueOnce(json({ ok: false, error: 'rollback_dirty_worktree' }, 409));
    await press('restore');
    const dialog = all('dialog')[0]!;
    expect(text(dialog.findByProps({ role: 'alert' }))).toBe(label('error.rollback_dirty_worktree'));

    const closeBtn = dialog.findAllByType('button').find((b) => text(b) === label('close'))!;
    await click(closeBtn);
    expect(all('dialog')).toHaveLength(0);
    expect(renderer.root.findAllByProps({ role: 'alert' })).toHaveLength(0);
  });

  it('recovers from sticky renewed CSRF token when a subsequent 403 returns no renewedCsrf', async () => {
    await mount();
    await press('advanced');
    const toggle = all('fieldset')[0]!.findAllByType('input').find((n) => n.props.role === 'switch')!;

    // Write #1: initial CSRF fails with renewedCsrf='csrf-second' -> retries and caches 'csrf-second'.
    requests
      .mockReturnValueOnce(json({ ok: false, error: 'control_csrf_invalid', renewedCsrf: 'csrf-second' }, 403))
      .mockReturnValueOnce(json(makeOverview({ autoCompile: { enabled: true, intervalMinutes: 60 } })));
    await change(toggle, true);
    const firstBatch = requests.mock.calls.filter(([url]) => url.endsWith('/settings'));
    expect(firstBatch.map(([, init]) => new Headers(init.headers).get('x-botmux-csrf'))).toEqual([
      'csrf-initial',
      'csrf-second',
    ]);

    // Write #2: cached 'csrf-second' fails with 403 control_csrf_invalid and NO renewedCsrf -> clears cache.
    requests.mockClear();
    requests.mockReturnValueOnce(json({ ok: false, error: 'control_csrf_invalid' }, 403));
    await change(toggle, false);
    expect(new Headers(requests.mock.calls[0]![1].headers).get('x-botmux-csrf')).toBe('csrf-second');

    // Host rotates CSRF headers -> Write #3 must read fresh controlCsrfHeaders(), not sticky 'csrf-second'.
    vi.mocked(controlCsrfHeaders).mockReturnValue({ 'x-botmux-csrf': 'csrf-third' });
    requests.mockClear();
    requests.mockReturnValueOnce(json(makeOverview({ autoCompile: { enabled: false, intervalMinutes: 60 } })));
    await change(toggle, false);
    expect(new Headers(requests.mock.calls[0]![1].headers).get('x-botmux-csrf')).toBe('csrf-third');
  });

  it('sanitizes rendered article HTML against unsafe image/link schemes', async () => {
    requests.mockImplementation((url) => {
      if (url.includes('/page?')) {
        return json(makePage('Alpha', { body: '![evil](http:evil) [ok](https://example.org/a?x=1&y=2)' }));
      }
      return json(makeOverview());
    });
    vi.stubGlobal('fetch', requests);
    await act(async () => {
      renderer = Renderer.create(makePanel());
    });

    const html = all('article')[0]!.props.dangerouslySetInnerHTML.__html as string;
    expect(html).not.toContain('href="http:evil"');
    expect(html).toContain('href="https://example.org/a?x=1&amp;y=2"');
    expect(html).toContain('rel="noopener noreferrer nofollow"');
  });
});
