/**
 * CreateSessionDialog 的读取失败接线（PR #4852 补的行为测试）：
 * 机器人列表读取失败时，对话框必须渲染失败原因 + 重试 + 取消，而不是落到
 * 「没有在线的机器人可选」的空表单；重试/取消接到页面传入的回调；父级给出
 * 成功状态后失败卡片消失、正常表单出现。
 *
 * 这里直接渲染导出的对话框组件（与 FeedGroupAuthPrompt 同样的测试接缝），
 * 不读源码文本；分类本身由 dashboard-load-failure.test.ts 覆盖。
 */
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CreateSessionDialog } from '../src/dashboard/web/sessions-page.js';
import { t } from '../src/dashboard/web/ui.js';
import type { LoadFailure } from '../src/dashboard/web/load-failure.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function stubBrowser(): void {
  const storage = new Map<string, string>();
  // 页面里的 base-ui 控件在 layout effect 里做 instanceof 判断；没有 DOM 构造器时会直接抛错。
  class FakeElement {}
  class FakeHTMLElement extends FakeElement {}
  vi.stubGlobal('Element', FakeElement);
  vi.stubGlobal('HTMLElement', FakeHTMLElement);
  vi.stubGlobal('window', {
    Element: FakeElement,
    HTMLElement: FakeHTMLElement,
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
      removeItem: (key: string) => { storage.delete(key); },
    },
    location: { hash: '#/sessions', protocol: 'https:', origin: 'https://fixture.invalid', hostname: 'fixture.invalid' },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    setInterval: () => 0,
    clearInterval: () => undefined,
  });
  vi.stubGlobal('document', { getElementById: () => null, documentElement: { lang: '', dataset: {} } });
}

function fakeDialog(): HTMLDialogElement {
  return {
    open: false,
    showModal: vi.fn(),
    close: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as HTMLDialogElement;
}

function failureAlerts(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.findAll(node => node.props && node.props['data-load-failure'] != null);
}

let renderer: TestRenderer.ReactTestRenderer | undefined;

afterEach(async () => {
  if (renderer) await act(async () => { renderer!.unmount(); });
  renderer = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('CreateSessionDialog — 机器人选择器读取失败', () => {
  beforeEach(() => {
    stubBrowser();
  });

  it('网络失败：显示分类文案与重试，重试/取消接到回调，并尝试打开 dialog', async () => {
    const dialog = fakeDialog();
    const onRetry = vi.fn();
    const onClose = vi.fn();
    const state = { bots: [], loadFailure: { kind: 'network' } as LoadFailure };

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(CreateSessionDialog, {
        dialog, state, onClose, onRetry, onSuccess: vi.fn(),
      }));
    });

    const alerts = failureAlerts(renderer!);
    expect(alerts).toHaveLength(1);
    const alert = alerts[0];
    expect(alert.props.role).toBe('alert');
    expect(alert.props['data-load-failure']).toBe('network');
    expect(alert.findByType('small').props.children).toBe(t('loadFailure.network'));

    // alert 内只有「重试」一个按钮；「取消」在卡片 actions 区（id=cs-cancel）。
    const retryButton = alert.findByType('button');
    await act(async () => { retryButton.props.onClick(); });
    expect(onRetry).toHaveBeenCalledTimes(1);

    const cancel = renderer!.root.findByProps({ id: 'cs-cancel' });
    await act(async () => { cancel.props.onClick(); });
    expect(onClose).toHaveBeenCalledTimes(1);

    expect(dialog.showModal).toHaveBeenCalledTimes(1);
  });

  it('Dashboard 登录失效与接口报错分别显示对应原因，且都提供重试', async () => {
    const cases: Array<{ failure: LoadFailure; expectedText: string }> = [
      { failure: { kind: 'dashboard-auth' }, expectedText: t('loadFailure.dashboardAuth') },
      { failure: { kind: 'http', status: 500, code: 'boom', message: '服务异常' }, expectedText: '服务异常' },
      { failure: { kind: 'http', status: 503, code: 'feed_group_api_unavailable' }, expectedText: 'feed_group_api_unavailable' },
    ];
    for (const { failure, expectedText } of cases) {
      const dialog = fakeDialog();
      const onRetry = vi.fn();
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(CreateSessionDialog, {
          dialog,
          state: { bots: [], loadFailure: failure },
          onClose: vi.fn(),
          onRetry,
          onSuccess: vi.fn(),
        }));
      });
      const alerts = failureAlerts(renderer!);
      expect(alerts).toHaveLength(1);
      expect(alerts[0].props['data-load-failure']).toBe(failure.kind);
      expect(String(alerts[0].findByType('small').props.children)).toContain(expectedText);
      await act(async () => { alerts[0].findByType('button').props.onClick(); });
      expect(onRetry).toHaveBeenCalledTimes(1);
      await act(async () => { renderer!.unmount(); });
      renderer = undefined;
    }
  });

  it('父级重试成功后给出机器人列表：失败卡片消失，正常表单（提交按钮）出现', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      const url = String(input);
      const body = url.includes('/api/feed-groups')
        ? { ok: true, larkAppId: 'cli_a', groups: [] }
        : { ok: true, bots: [{ larkAppId: 'cli_test', botName: '测试机器人' }] };
      return { ok: true, status: 200, json: async () => body } as unknown as Response;
    }));

    const dialog = fakeDialog();
    const onRetry = vi.fn();
    const onClose = vi.fn();
    const element = (state: unknown) => React.createElement(CreateSessionDialog, {
      dialog, state, onClose, onRetry, onSuccess: vi.fn(),
    });

    let state: unknown = { bots: [], loadFailure: { kind: 'network' } as LoadFailure };
    await act(async () => {
      renderer = TestRenderer.create(element(state));
    });
    expect(failureAlerts(renderer!)).toHaveLength(1);

    // 模拟页面 openCreateSession 重试成功后用新的 createState 重渲染。
    state = { bots: [{ larkAppId: 'cli_test', botName: '测试机器人' }] };
    await act(async () => {
      renderer!.update(element(state));
      await new Promise(resolve => setTimeout(resolve, 20));
    });

    expect(failureAlerts(renderer!)).toHaveLength(0);
    expect(renderer!.root.findByProps({ className: 'cs-submit' })).toBeTruthy();
    // 机器人列表已交给 BotMultiSelect（其渲染由 dashboard-bot-multi-select 测试覆盖）：
    // 选择器字段集存在即说明成功态表单完整挂载。
    expect(renderer!.root.findByProps({ className: 'cs-bots' })).toBeTruthy();
  });
});
