import { createElement } from 'react';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import { OncallImprovementSection } from '../src/dashboard/web/bot-defaults-page.js';
import { t } from '../src/dashboard/web/ui.js';

const bot = { larkAppId: 'cli_fixture', cliId: 'codex', botName: 'Fixture', defaultOncall: { enabled: true, workingDir: '/tmp' } } as Parameters<typeof OncallImprovementSection>[0]['bot'];

let mounted: TestRenderer.ReactTestRenderer | undefined;
afterEach(async () => {
  if (mounted) await act(async () => mounted?.unmount());
  mounted = undefined;
  vi.unstubAllGlobals();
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
    scope: 'im:message.group_msg:get_as_user', status: 'missing',
    name: { zh: '以用户身份获取群聊消息', en: 'Read group messages as a user' }, url: scopeUrl,
  }] }, redirect: { status: 'configured', url: redirectUrl, settingsUrl: `${scopeUrl}/safe` }, publication: { status: 'published' } };
  const fetcher = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith('/repair-permissions')) {
      missingAppScope = false;
      return Response.json({ ok: true, state: 'published', readiness: { state: 'user_authorization_required', source: 'local' } });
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
    await act(async () => { renderer = TestRenderer.create(createElement(OncallImprovementSection, { bot, active: true, patchBot: vi.fn() })); });
    expect(renderer!.root.findByProps({ role: 'radiogroup' }).findAllByType('input')).toHaveLength(3);
    expect(button('oncallImproveCheck').props.disabled).toBe(false);
    expect(button('oncallV2Consent').props.disabled).toBe(false);
    await act(async () => { button('oncallImproveCheck').props.onClick(); });
    expect(renderer!.root.findByProps({ href: scopeUrl, className: 'oncall-v2-button' }).props.target).toBe('_blank');
    expect(renderer!.root.findAllByType('code').some(node => node.children.includes(redirectUrl))).toBe(true);
    expect(renderer!.root.findAllByType('button').some(node => node.children.includes(t('botDefaults.oncallV2Consent')))).toBe(false);
    await act(async () => { button('oncallV2Repair').props.onClick(); });
    expect(button('oncallV2Consent').props.disabled).toBe(false);
    expect(renderer!.root.findAllByProps({ role: 'status' }).filter(node => node.children.includes(t('botDefaults.oncallV2RepairSuccess.published')))).toHaveLength(1);
    await act(async () => { button('oncallV2Consent').props.onClick(); });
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
      expect(JSON.parse(String(init?.body))).toEqual({ config: expect.objectContaining({ enabled: false, time: '18:00' }) });
    }
  } finally {
    if (renderer) await act(async () => renderer!.unmount());
    vi.unstubAllGlobals();
  }
});

it('keeps the manual repair outcome and updated diagnostics from an HTTP 200 business failure', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const manualUrl = 'https://open.feishu.cn/app/cli_fixture/auth?token_type=user';
  const scope = { scope: 'im:message.group_msg:get_as_user', name: { zh: '群消息', en: 'Group messages' }, url: null };
  const readiness = { state: 'user_authorization_required', source: 'local' };
  const diagnostic = (status: string, redirectUrl: string, publication: string) => ({
    appPermissions: { status, scopes: [{ ...scope, status }] },
    redirect: { url: redirectUrl, status: 'configured', settingsUrl: null }, publication,
  });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/check')) return Response.json({ readiness, diagnostics: diagnostic('missing', 'http://127.0.0.1:9768/prior', 'published') });
    if (url.endsWith('/repair-permissions')) return Response.json({ ok: false, reason: 'pending_approval', manualUrl,
      readiness, diagnostics: diagnostic('pending_publication', 'http://127.0.0.1:9768/callback', 'in_review') });
    return Response.json({ config: null, candidates: [], proposals: [] });
  }));
  await act(async () => { mounted = TestRenderer.create(createElement(OncallImprovementSection, { bot, active: true, patchBot: vi.fn() })); });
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
});
