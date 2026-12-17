import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The production modal portals to document.body; react-test-renderer has no DOM
// host, so render that portal inline while keeping the real modal state machine.
// Zero-arg factory + require inside: the vitest-only importActual callback is
// unavailable on the Bun leg (which also runs this file), and a top-level import
// would be hoisted above vi.mock. Same pattern as
// dashboard-bot-defaults-refresh-race.test.ts.
vi.mock('react-dom', () => {
  const actual = require('react-dom') as typeof import('react-dom');
  return { ...actual, createPortal: (children: React.ReactNode) => children };
});

vi.mock('../src/dashboard/web/dropdown-select.js', () => ({
  default: (props: { id?: string }) => React.createElement('div', { id: props.id, 'data-test-dropdown': true }),
}));
vi.mock('../src/dashboard/web/dropdown-combobox.js', () => ({
  default: (props: { id?: string }) => React.createElement('div', { id: props.id, 'data-test-dropdown': true }),
}));

import { SettingsPage } from '../src/dashboard/web/settings-page.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const active: TestRenderer.ReactTestRenderer[] = [];
const repairBodies: Array<Record<string, unknown>> = [];
let putCount = 0;
let serverSettings: Record<string, unknown>;
type MockResult = { ok: boolean; body: Record<string, unknown>; status?: number };
let repair: () => MockResult | Promise<MockResult>;
let loginStart: (() => MockResult | Promise<MockResult>) | undefined;
let timers: Array<{ callback: () => void; delay: number }>;

function response(ok: boolean, body: Record<string, unknown>, status = ok ? 200 : 503): Response {
  return { ok, status, json: async () => body } as Response;
}

async function flush(action?: () => void): Promise<void> {
  await act(async () => {
    action?.();
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
}

async function renderPage(): Promise<TestRenderer.ReactTestRenderer> {
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => { renderer = TestRenderer.create(React.createElement(SettingsPage)); });
  active.push(renderer);
  await flush();
  return renderer;
}

beforeEach(() => {
  repairBodies.length = 0;
  putCount = 0;
  timers = [];
  loginStart = undefined;
  serverSettings = {
    oauthRedirectBase: '', effectiveOAuthRedirectBase: null, oauthRedirectBaseSource: 'loopback',
    scheduleTimeZone: 'UTC', hostTimeZone: 'UTC', effectiveScheduleTimeZone: 'UTC',
    taskRouting: { enabled: false, botOptions: [] },
  };
  repair = () => ({ ok: true, body: { ok: true, results: [{ appId: 'cli_a', status: 'fixed' }] } });
  vi.stubGlobal('document', { body: {}, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal('window', {
    setTimeout: vi.fn((callback: () => void, delay: number) => { timers.push({ callback, delay }); return timers.length; }),
    clearTimeout: vi.fn(),
    setInterval: vi.fn(() => 100),
    clearInterval: vi.fn(),
    requestAnimationFrame: () => 1,
    addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true,
    location: { hash: '#/settings' }, open: vi.fn(),
  });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method?.toUpperCase() ?? 'GET';
    if (url === '/api/settings' && method === 'GET') {
      return response(true, {
        settings: serverSettings, authed: true, bound: true,
        platforms: [{ platformUrl: 'https://platform.example.com', machineId: 'machine-a', running: true, primary: true }],
      });
    }
    if (url === '/api/settings' && method === 'PUT') {
      putCount += 1;
      const body = JSON.parse(String(init.body)) as { oauthRedirectBase?: string };
      if (typeof body.oauthRedirectBase === 'string') {
        serverSettings = {
          ...serverSettings,
          oauthRedirectBase: body.oauthRedirectBase,
          effectiveOAuthRedirectBase: body.oauthRedirectBase || null,
          oauthRedirectBaseSource: body.oauthRedirectBase ? 'manual' : 'loopback',
        };
      }
      return response(true, { ok: true, settings: serverSettings });
    }
    if (url === '/api/open-platform/repair-redirects' && method === 'POST') {
      repairBodies.push(JSON.parse(String(init.body)));
      const result = await repair();
      return response(result.ok, result.body, result.status ?? (result.ok ? 200 : 502));
    }
    if (url === '/api/feishu-login/start' && method === 'POST') {
      const result = await (loginStart?.() ?? { ok: true, body: { login: { status: 'starting' } } });
      return response(result.ok, result.body, result.status);
    }
    return response(false, {});
  }));
});

afterEach(() => {
  for (const renderer of active.splice(0)) act(() => renderer.unmount());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('SettingsPage OAuth callback repair', () => {
  it('supports both one-click full repair and automatic repair after saving', async () => {
    const renderer = await renderPage();
    const repairButton = () => renderer.root.findByProps({ 'data-action': 'oauth-redirect-repair-all' });

    await flush(() => repairButton().props.onClick());
    expect(repairBodies).toEqual([{}]);
    expect(putCount).toBe(0);

    const input = () => renderer.root.findByProps({ 'data-input': 'oauthRedirectBase' });
    await flush(() => input().props.onChange({ currentTarget: { value: 'https://m-machine-b.secondary.example.com' } }));
    await flush(() => renderer.root.findByProps({ 'data-action': 'oauth-redirect-base-save' }).props.onClick());

    expect(putCount).toBe(1);
    expect(repairBodies).toEqual([{}, {}]);
    expect(input().props.value).toBe('https://m-machine-b.secondary.example.com');
    expect(renderer.root.findByProps({ 'data-oauth-redirect-repair-message': true }).props.className).toBe('hint-ok');
  });

  it('does not show green success when the server fails to load bots (load_failed)', async () => {
    repair = () => ({
      ok: false, status: 502,
      body: { ok: false, errorCode: 'load_failed', message: '读取本机 Bot 配置失败：EACCES' },
    });
    const renderer = await renderPage();
    const input = () => renderer.root.findByProps({ 'data-input': 'oauthRedirectBase' });
    await flush(() => input().props.onChange({ currentTarget: { value: 'https://saved.example.com' } }));
    await flush(() => renderer.root.findByProps({ 'data-action': 'oauth-redirect-base-save' }).props.onClick());

    const message = renderer.root.findByProps({ 'data-oauth-redirect-repair-message': true });
    expect(message.props.className).toBe('hint-warn-inline');
    expect(String(message.props.children)).toContain('EACCES');
  });

  it('shows a neutral no-targets message (not green success) when repair returns zero items', async () => {
    repair = () => ({ ok: true, body: { ok: true, results: [] } });
    const renderer = await renderPage();
    const input = () => renderer.root.findByProps({ 'data-input': 'oauthRedirectBase' });
    await flush(() => input().props.onChange({ currentTarget: { value: 'https://saved.example.com' } }));
    await flush(() => renderer.root.findByProps({ 'data-action': 'oauth-redirect-base-save' }).props.onClick());

    const message = renderer.root.findByProps({ 'data-oauth-redirect-repair-message': true });
    expect(message.props.className).toBe('hint-muted');
    expect(message.props.className).not.toBe('hint-ok');
  });

  it('keeps a newer saved address queued through client timeout and server 409', async () => {
    let rejectFirst!: (error: Error) => void;
    const first = new Promise<MockResult>((_resolve, reject) => { rejectFirst = reject; });
    let calls = 0;
    repair = () => {
      calls += 1;
      if (calls === 1) return first;
      if (calls === 2) return {
        ok: false, status: 409,
        body: { ok: false, errorCode: 'repair_in_flight', message: 'older server batch still running' },
      };
      return { ok: true, body: { ok: true, results: [{ appId: 'cli_a', status: 'fixed' }] } };
    };
    const renderer = await renderPage();
    const input = () => renderer.root.findByProps({ 'data-input': 'oauthRedirectBase' });
    const save = () => renderer.root.findByProps({ 'data-action': 'oauth-redirect-base-save' });

    await flush(() => input().props.onChange({ currentTarget: { value: 'https://first.example.com' } }));
    await flush(() => save().props.onClick());
    expect(repairBodies).toEqual([{}]);
    await flush(() => input().props.onChange({ currentTarget: { value: 'https://latest.example.com' } }));
    await flush(() => save().props.onClick());
    expect(putCount).toBe(2);

    // Browser-side wait expires, but the old server batch still owns single-flight.
    await flush(() => rejectFirst(new Error('browser repair timeout')));
    expect(repairBodies).toEqual([{}, {}]);
    const retry = timers.find(timer => timer.delay === 2000);
    expect(retry).toBeDefined();

    // The old server batch has now finished; the retained intent runs once more.
    await flush(() => retry!.callback());
    expect(repairBodies).toEqual([{}, {}, {}]);
    expect(putCount).toBe(2);
    expect(input().props.value).toBe('https://latest.example.com');
    expect(renderer.root.findByProps({ 'data-oauth-redirect-repair-message': true }).props.className).toBe('hint-ok');
  });

  it('opens QR after a committed save and resumes only the full repair', async () => {
    let loggedIn = false;
    repair = () => loggedIn
      ? { ok: true, body: { ok: true, results: [{ appId: 'cli_a', status: 'fixed' }] } }
      : { ok: true, body: { ok: false, errorCode: 'feishu_login_required', message: 'expired' } };
    loginStart = () => {
      loggedIn = true;
      return { ok: true, body: { login: { status: 'success' } } };
    };
    const renderer = await renderPage();
    const input = () => renderer.root.findByProps({ 'data-input': 'oauthRedirectBase' });
    await flush(() => input().props.onChange({ currentTarget: { value: 'https://m-machine-b.secondary.example.com' } }));
    await flush(() => renderer.root.findByProps({ 'data-action': 'oauth-redirect-base-save' }).props.onClick());

    expect(putCount).toBe(1);
    expect(repairBodies).toEqual([{}]);
    expect(renderer.root.findByProps({ className: 'feishu-login-title' })).toBeTruthy();
    expect(input().props.value).toBe('https://m-machine-b.secondary.example.com');

    await flush(() => {
      for (const timer of timers.filter(timer => timer.delay === 900)) timer.callback();
    });

    expect(repairBodies).toEqual([{}, {}]);
    expect(putCount).toBe(1);
    expect(renderer.root.findAllByProps({ className: 'feishu-login-title' })).toHaveLength(0);
  });

  it('does not resume repair when a closed QR modal receives a late start success', async () => {
    let resolveStart!: (result: MockResult) => void;
    loginStart = () => new Promise<MockResult>(resolve => { resolveStart = resolve; });
    repair = () => ({ ok: true, body: { ok: false, errorCode: 'feishu_login_required', message: 'expired' } });
    const renderer = await renderPage();
    const input = () => renderer.root.findByProps({ 'data-input': 'oauthRedirectBase' });
    await flush(() => input().props.onChange({ currentTarget: { value: 'https://saved.example.com' } }));
    await flush(() => renderer.root.findByProps({ 'data-action': 'oauth-redirect-base-save' }).props.onClick());
    const close = renderer.root.findAllByType('button')
      .find(button => button.props.className === 'feishu-login-close')!;
    expect(close).toBeDefined();

    await flush(() => close.props.onClick());
    expect(renderer.root.findAllByProps({ className: 'feishu-login-title' })).toHaveLength(0);
    await flush(() => resolveStart({ ok: true, body: { login: { status: 'success' } } }));

    expect(timers.filter(timer => timer.delay === 900)).toHaveLength(0);
    expect(repairBodies).toEqual([{}]);
    expect(putCount).toBe(1);
    expect(renderer.root.findAllByProps({ className: 'feishu-login-title' })).toHaveLength(0);
  });
});