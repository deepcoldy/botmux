import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotDefaultsCard, BotDefaultsPage } from '../src/dashboard/web/bot-defaults-page.js';
import { RevertDirectDialog } from '../src/dashboard/web/revert-direct.js';
import { ui } from '../src/dashboard/web/ui.js';
import {
  normalizeRevertDirectLocation,
  openPlatformBaseinfoUrl,
  revertDirectAppIdFromHash,
} from '../src/dashboard/web/revert-direct-model.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock('../src/dashboard/web/toast.js', () => ({ toast: vi.fn() }));

const APP_ID = 'cli_hosted';
const SECRET = 'ui-revert-secret-canary';
let renderer: TestRenderer.ReactTestRenderer | undefined;

async function flush(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
  });
}

async function mount(element: React.ReactElement): Promise<TestRenderer.ReactTestRenderer> {
  await act(async () => { renderer = TestRenderer.create(element); });
  await flush();
  return renderer!;
}

afterEach(async () => {
  if (renderer) await act(async () => renderer!.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  ui.authed = true;
  ui.hostTerminal = false;
});

describe('revert-direct links and dialog', () => {
  it.each([
    { brand: 'feishu', expected: `https://open.feishu.cn/app/${APP_ID}/baseinfo` },
    { brand: undefined, expected: `https://open.feishu.cn/app/${APP_ID}/baseinfo` },
    { brand: 'lark', expected: `https://open.larksuite.com/app/${APP_ID}/baseinfo` },
  ])('builds the $brand Open Platform baseinfo shortcut', ({ brand, expected }) => {
    expect(openPlatformBaseinfoUrl(APP_ID, brand)).toBe(expected);
  });

  it('normalizes query and legacy hash handoffs and consumes only the one-shot query flag', () => {
    expect(normalizeRevertDirectLocation('?locale=zh&revertDirect=cli_hosted', '#/')).toEqual({
      search: '?locale=zh',
      hash: '#/bot-defaults?bot=cli_hosted&action=revert-direct',
    });
    expect(normalizeRevertDirectLocation('', '#bot=cli_hosted&action=revert-direct')).toEqual({
      search: '',
      hash: '#/bot-defaults?bot=cli_hosted&action=revert-direct',
    });
    expect(revertDirectAppIdFromHash('#/bot-defaults?bot=cli_hosted&action=revert-direct')).toBe(APP_ID);
    expect(normalizeRevertDirectLocation('', '#/bot-defaults?bot=cli_hosted')).toBeNull();
  });

  it.each([
    { brand: 'feishu', host: 'open.feishu.cn' },
    { brand: 'lark', host: 'open.larksuite.com' },
  ])('renders a safe external $brand shortcut', async ({ brand, host }) => {
    const page = await mount(React.createElement(RevertDirectDialog, {
      open: true, bot: { larkAppId: APP_ID, brand }, onClose: vi.fn(),
    }));
    const link = page.root.findByProps({ className: 'onboarding-link revert-direct-console-link' });
    expect(link.props.href).toBe(`https://${host}/app/${APP_ID}/baseinfo`);
    expect(link.props.target).toBe('_blank');
    expect(link.props.rel).toBe('noopener noreferrer');
    expect(page.root.findByProps({ id: 'revert-direct-secret' }).props.type).toBe('password');
  });

  it('offers forceLocal only after platform unbind failure, retries with CSRF and clears the secret on success', async () => {
    const requests: Array<{ body: any; headers: Record<string, string> }> = [];
    vi.stubGlobal('document', {
      querySelector: () => ({ getAttribute: () => 'csrf-revert-test' }),
    });
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      requests.push({ body: JSON.parse(String(init.body)), headers: init.headers as Record<string, string> });
      if (requests.length === 1) return Response.json({
        ok: false, error: 'revert_platform_unbind_failed', message: 'platform unavailable; local config unchanged',
      }, { status: 502 });
      return Response.json({
        ok: true, appId: APP_ID, transportMode: 'direct', restarted: true, platformUnbindConfirmed: false,
      });
    }));
    const onReverted = vi.fn();
    const page = await mount(React.createElement(RevertDirectDialog, {
      open: true, bot: { larkAppId: APP_ID, brand: 'feishu' }, onClose: vi.fn(), onReverted,
    }));
    expect(page.root.findAll(node => node.props.className === 'revert-direct-force')).toHaveLength(0);
    const input = page.root.findByProps({ id: 'revert-direct-secret' });
    await act(async () => input.props.onChange({ currentTarget: { value: `  ${SECRET}  ` } }));

    const submit = async () => {
      await act(async () => page.root.findByProps({ id: 'revert-direct-form' }).props.onSubmit({ preventDefault() {} }));
      await flush();
    };
    await submit();
    expect(requests[0]!.body).toEqual({ appSecret: SECRET });
    expect(page.root.findByProps({ 'data-revert-error': 'revert_platform_unbind_failed' })).toBeDefined();
    const force = page.root.findByProps({ className: 'revert-direct-force' }).findByType('input');
    await act(async () => force.props.onChange({ currentTarget: { checked: true } }));
    await submit();

    expect(requests[1]!.body).toEqual({ appSecret: SECRET, forceLocal: true });
    expect(requests.every(call => call.headers['x-botmux-csrf'] === 'csrf-revert-test')).toBe(true);
    expect(onReverted).toHaveBeenCalledTimes(1);
    expect(page.root.findByProps({ 'data-platform-unbind-confirmed': 'false' })).toBeDefined();
    expect(page.root.findAllByProps({ id: 'revert-direct-secret' })).toHaveLength(0);
    await act(async () => page.root.findByProps({ 'data-action': 'close-revert-direct' }).props.onClick());
    await act(async () => page.update(React.createElement(RevertDirectDialog, {
      open: false, bot: { larkAppId: APP_ID, brand: 'feishu' }, onClose: vi.fn(), onReverted,
    })));
    await act(async () => page.update(React.createElement(RevertDirectDialog, {
      open: true, bot: { larkAppId: APP_ID, brand: 'feishu' }, onClose: vi.fn(), onReverted,
    })));
    expect(page.root.findByProps({ id: 'revert-direct-secret' }).props.value).toBe('');
  });
});

describe('Bot Defaults hosted recovery entry', () => {
  function stubPage(hosted = true, hash = `#/bot-defaults?bot=${APP_ID}`, pending = false) {
    ui.authed = true;
    ui.hostTerminal = true;
    const location = { hash, search: '', pathname: '/' };
    vi.stubGlobal('location', location);
    vi.stubGlobal('history', {
      state: null,
      replaceState: vi.fn((_state: unknown, _title: string, url: string) => {
        const hashIndex = url.indexOf('#');
        if (hashIndex >= 0) location.hash = url.slice(hashIndex);
      }),
    });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/bots') return Response.json({ bots: [{
        larkAppId: APP_ID, botName: 'Hosted bot', cliId: 'codex', brand: 'lark', online: true,
        ...(hosted ? { transportMode: 'hosted' } : { transportMode: 'direct' }),
        ...(pending ? { revertDirectPending: true } : {}),
      }] });
      return Response.json({}, { status: 404 });
    }));
  }

  it('selects the deep-linked hosted bot and opens its recovery dialog after the roster arrives', async () => {
    stubPage(true, `#/bot-defaults?bot=${APP_ID}&action=revert-direct`);
    const page = await mount(React.createElement(BotDefaultsPage));
    expect(page.root.findByType(BotDefaultsCard).props.bot.larkAppId).toBe(APP_ID);
    expect(page.root.findAllByType(RevertDirectDialog)).toHaveLength(1);
    const link = page.root.findByProps({ className: 'onboarding-link revert-direct-console-link' });
    expect(link.props.href).toBe(`https://open.larksuite.com/app/${APP_ID}/baseinfo`);
  });

  it('opens from the hosted status action but never offers the action for a direct bot', async () => {
    stubPage(true);
    const page = await mount(React.createElement(BotDefaultsPage));
    expect(page.root.findAllByType(RevertDirectDialog)).toHaveLength(0);
    await act(async () => page.root.findByProps({ 'data-action': 'open-revert-direct' }).props.onClick());
    expect(page.root.findAllByType(RevertDirectDialog)).toHaveLength(1);
    await act(async () => page.unmount());
    renderer = undefined;

    stubPage(false);
    const direct = await mount(React.createElement(BotDefaultsPage));
    expect(direct.root.findAllByProps({ 'data-action': 'open-revert-direct' })).toHaveLength(0);
    expect(direct.root.findAllByType(RevertDirectDialog)).toHaveLength(0);
  });

  it('keeps the recovery action and deep link available for a direct pending row', async () => {
    stubPage(false, `#/bot-defaults?bot=${APP_ID}&action=revert-direct`, true);
    const page = await mount(React.createElement(BotDefaultsPage));
    expect(page.root.findAllByType(RevertDirectDialog)).toHaveLength(1);
    expect(page.root.findByProps({ 'data-hosted-transport': 'pending' })).toBeDefined();
  });

  it('hides both the hosted action and its deep link from a co-manager without host authority', async () => {
    stubPage(true, `#/bot-defaults?bot=${APP_ID}&action=revert-direct`);
    ui.authed = true;
    ui.hostTerminal = false;
    const page = await mount(React.createElement(BotDefaultsPage));
    expect(page.root.findByType(BotDefaultsCard).props.bot.larkAppId).toBe(APP_ID);
    expect(page.root.findAllByType(RevertDirectDialog)).toHaveLength(0);
    expect(page.root.findAllByProps({ 'data-action': 'open-revert-direct' })).toHaveLength(0);
  });
});
