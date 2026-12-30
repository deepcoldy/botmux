import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GrantSection } from '../src/dashboard/web/bot-defaults-page.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const HOUR = 60 * 60 * 1000;

function renderGrantSection(bot: Record<string, any> = {}, patchBot = vi.fn()) {
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(React.createElement(GrantSection, {
      bot: { larkAppId: 'app_grant', ...bot },
      patchBot,
    }));
  });
  return { renderer, root: renderer.root, patchBot };
}

async function flushAction(action: () => void): Promise<void> {
  await act(async () => {
    action();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('dashboard grant defaults', () => {
  const previousFetch = globalThis.fetch;

  function installServer(initial: { duration?: number | null; quota?: number | null } = {}) {
    let allowArbitraryMention = false;
    let duration = initial.duration ?? null;
    let quota = initial.quota ?? null;
    const requests: Array<{ url: string; body: any }> = [];
    (globalThis as any).fetch = vi.fn(async (url: string, init?: any) => {
      const body = JSON.parse(init?.body ?? '{}');
      requests.push({ url, body });
      if ('allowArbitraryMention' in body) allowArbitraryMention = body.allowArbitraryMention;
      if ('grantDefaultDurationMs' in body) duration = body.grantDefaultDurationMs;
      if ('messageQuotaDefaultLimit' in body) quota = body.messageQuotaDefaultLimit;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          allowArbitraryMention,
          autoGrantRequestCards: true,
          restrictGrantCommands: false,
          grantDefaultDurationMs: duration,
          messageQuotaDefaultLimit: quota,
        }),
      } as any;
    });
    return requests;
  }

  afterEach(() => {
    (globalThis as any).fetch = previousFetch;
    vi.restoreAllMocks();
  });

  it('keeps the quota override on invalid numeric input, but allows a deliberate clear', async () => {
    const requests = installServer({ quota: 5 });
    const validity = { badInput: true };
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(GrantSection, {
        bot: { larkAppId: 'app_grant', messageQuotaDefaultLimit: 5 }, patchBot: vi.fn(),
      }), {
        createNodeMock: el => (el.props as { 'data-input'?: string })['data-input'] === 'quotaLimit' ? { validity } : null,
      });
    });
    const input = renderer.root.findByProps({ 'data-input': 'quotaLimit' });
    act(() => input.props.onChange({ currentTarget: { value: '' } }));
    await flushAction(() => input.props.onBlur());
    expect(requests).toHaveLength(0);
    expect(input.props['aria-invalid']).toBe(true);
    validity.badInput = false;
    await flushAction(() => input.props.onBlur());
    expect(requests.map(req => req.body)).toEqual([{ messageQuotaDefaultLimit: null }]);
    act(() => renderer.unmount());
  });

  it('shows the built-in values without save or reset buttons', () => {
    const requests = installServer();
    const { root } = renderGrantSection();
    expect(root.findByProps({ 'data-input': 'grantDefaultDurationMs' }).props.value).toBe(String(HOUR));
    expect(root.findByProps({ 'data-input': 'quotaLimit' }).props.value).toBe('');
    expect(root.findByProps({ 'data-input': 'quotaLimit' }).props.disabled).toBe(false);
    expect(root.findByProps({ 'data-input': 'quotaLimit' }).props.placeholder).toBe('留空＝内置默认：授权卡每人 3 条');
    expect(root.findByProps({ 'data-input': 'quotaLimit' }).props['aria-label']).toBe('消息额度覆盖');
    expect(root.findByProps({ 'data-input': 'quotaLimit' }).props['aria-describedby']).toBe('grant-defaults-state');
    expect(root.findAllByProps({ 'data-action': 'toggle-grant-quota-oncall' })).toHaveLength(0);
    expect(root.findByProps({ className: 'bd-grant-defaults' }).props.noValidate).toBe(true);
    expect(root.findByProps({ 'data-grant-defaults-state': true }).children.join('')).toContain('当前内置默认：1 小时 · 授权卡每人 3 条；Oncall 不限');
    expect(root.findAllByProps({ 'data-action': 'save-grant-defaults' })).toHaveLength(0);
    expect(root.findAllByProps({ 'data-action': 'reset-grant-defaults' })).toHaveLength(0);
    act(() => root.findByProps({ 'data-input': 'quotaLimit' }).props.onBlur());
    expect(requests).toHaveLength(0);
  });

  it('shows a previously enabled mention permission and saves revocation for this bot', async () => {
    const requests = installServer();
    const { root, patchBot } = renderGrantSection({ allowArbitraryMention: true });
    const toggle = root.findByProps({ dataAction: 'toggle-allow-arbitrary-mention' });
    expect(toggle.props.checked).toBe(true);
    await flushAction(() => toggle.props.onChange(false));
    expect(requests).toEqual([{ url: '/api/bots/app_grant/grant-prefs', body: { allowArbitraryMention: false } }]);
    expect(patchBot).toHaveBeenCalledWith('app_grant', expect.objectContaining({ allowArbitraryMention: false }));
  });

  it('auto-saves duration selections and maps one hour back to the built-in value', async () => {
    const requests = installServer();
    const { root, patchBot } = renderGrantSection();
    await flushAction(() => root.findByProps({ dataInput: 'grantDefaultDurationMs' }).props.onChange(String(8 * HOUR)));

    expect(requests.map(request => request.body)).toEqual([{ grantDefaultDurationMs: 8 * HOUR }]);
    expect(patchBot).toHaveBeenCalledWith('app_grant', expect.objectContaining({
      grantDefaultDurationMs: 8 * HOUR,
    }));
    expect(root.findByProps({ 'data-grant-defaults-state': true }).children.join(''))
      .toContain('当前自定义：8 小时 · 消息额度为内置默认');
    expect(root.findAllByProps({ 'data-action': 'save-grant-defaults' })).toHaveLength(0);
    expect(root.findAllByProps({ 'data-action': 'reset-grant-defaults' })).toHaveLength(0);
    await flushAction(() => root.findByProps({ dataInput: 'grantDefaultDurationMs' }).props.onChange(String(HOUR)));
    expect(requests.map(request => request.body)).toEqual([
      { grantDefaultDurationMs: 8 * HOUR },
      { grantDefaultDurationMs: null },
    ]);
  });

  it('keeps quota as a draft until blur, then auto-saves it', async () => {
    const requests = installServer();
    const { root } = renderGrantSection();
    act(() => root.findByProps({ 'data-input': 'quotaLimit' }).props.onChange({ currentTarget: { value: '5' } }));
    expect(requests).toHaveLength(0);

    await flushAction(() => root.findByProps({ 'data-input': 'quotaLimit' }).props.onBlur());

    expect(requests.map(request => request.body)).toEqual([{ messageQuotaDefaultLimit: 5 }]);
    expect(root.findByProps({ 'data-grant-defaults-state': true }).children.join(''))
      .toContain('当前自定义：1 小时 · 授权卡每人 5 条；Oncall 不限额');
  });

  it('submits quota through Enter by blurring exactly once', async () => {
    const requests = installServer({ quota: 5 });
    const { root } = renderGrantSection({ messageQuotaDefaultLimit: 5 });
    act(() => root.findByProps({ 'data-input': 'quotaLimit' }).props.onChange({ currentTarget: { value: '6' } }));
    const preventDefault = vi.fn();
    const blur = vi.fn(() => root.findByProps({ 'data-input': 'quotaLimit' }).props.onBlur());

    await flushAction(() => {
      root.findByProps({ 'data-input': 'quotaLimit' }).props.onKeyDown({
        key: 'Enter',
        preventDefault,
        currentTarget: { blur },
      });
    });

    expect(preventDefault).toHaveBeenCalledOnce();
    expect(blur).toHaveBeenCalledOnce();
    expect(requests.map(request => request.body)).toEqual([{ messageQuotaDefaultLimit: 6 }]);
  });

  it('clears a custom quota on blur and explains that this restores the built-in value', async () => {
    const requests = installServer({ quota: 10 });
    const { root } = renderGrantSection({ messageQuotaDefaultLimit: 10 });
    const quotaTip = root.findAll(node => String(node.props['aria-label'] ?? '').includes('当前使用自定义额度'))[0];
    expect(quotaTip.props['aria-label']).toContain('清空输入框并离开后');
    expect(quotaTip.props['aria-label']).toContain('清空输入框并离开后恢复每人 3 条');

    act(() => root.findByProps({ 'data-input': 'quotaLimit' }).props.onChange({ currentTarget: { value: '' } }));
    expect(requests).toHaveLength(0);
    await flushAction(() => root.findByProps({ 'data-input': 'quotaLimit' }).props.onBlur());

    expect(requests.map(request => request.body)).toEqual([{ messageQuotaDefaultLimit: null }]);
    expect(root.findByProps({ 'data-grant-defaults-state': true }).children.join(''))
      .toContain('当前内置默认：1 小时 · 授权卡每人 3 条；Oncall 不限');
  });

  it('keeps an edited three-message quota explicit rather than falling back to the built-in', async () => {
    const requests = installServer({ quota: 5 });
    const { root } = renderGrantSection({ messageQuotaDefaultLimit: 5 });
    act(() => root.findByProps({ 'data-input': 'quotaLimit' }).props.onChange({ currentTarget: { value: '3' } }));
    await flushAction(() => root.findByProps({ 'data-input': 'quotaLimit' }).props.onBlur());

    expect(requests.map(request => request.body)).toEqual([{ messageQuotaDefaultLimit: 3 }]);
    expect(root.findByProps({ 'data-grant-defaults-state': true }).children.join(''))
      .toContain('当前自定义：1 小时 · 授权卡每人 3 条；Oncall 不限额');
  });

  it('rolls a failed duration selection back so the same choice can be retried', async () => {
    let fail = true;
    (globalThis as any).fetch = vi.fn(async (_url: string, init?: any) => {
      const body = JSON.parse(init?.body ?? '{}');
      if (fail) return {
        ok: false,
        status: 500,
        json: async () => ({ ok: false, error: 'duration_failed' }),
      } as any;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          autoGrantRequestCards: true,
          restrictGrantCommands: false,
          grantDefaultDurationMs: body.grantDefaultDurationMs,
          messageQuotaDefaultLimit: null,
        }),
      } as any;
    });
    const { root } = renderGrantSection();

    await flushAction(() => root.findByProps({ dataInput: 'grantDefaultDurationMs' }).props.onChange(String(8 * HOUR)));
    expect(root.findByProps({ 'data-input': 'grantDefaultDurationMs' }).props.value).toBe(String(HOUR));
    expect(root.findByProps({ 'data-grant-status': '' }).children.join('')).toContain('duration_failed');

    fail = false;
    await flushAction(() => root.findByProps({ dataInput: 'grantDefaultDurationMs' }).props.onChange(String(8 * HOUR)));
    expect(root.findByProps({ 'data-input': 'grantDefaultDurationMs' }).props.value).toBe(String(8 * HOUR));
    expect((globalThis.fetch as any).mock.calls).toHaveLength(2);
  });

  it('disables the limit fields while an auto-save request is in flight', async () => {
    let resolveFetch!: () => void;
    (globalThis as any).fetch = vi.fn(() => new Promise(resolve => {
      resolveFetch = () => resolve({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          autoGrantRequestCards: true,
          restrictGrantCommands: false,
          grantDefaultDurationMs: 8 * HOUR,
          messageQuotaDefaultLimit: null,
        }),
      } as any);
    }));
    const { root } = renderGrantSection();

    act(() => root.findByProps({ dataInput: 'grantDefaultDurationMs' }).props.onChange(String(8 * HOUR)));
    expect(root.findByProps({ dataInput: 'grantDefaultDurationMs' }).props.disabled).toBe(true);
    expect(root.findByProps({ 'data-input': 'quotaLimit' }).props.disabled).toBe(true);
    expect(root.findByProps({ 'data-grant-status': '' }).children.join('')).toContain('保存中');

    await act(async () => {
      resolveFetch();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(root.findByProps({ dataInput: 'grantDefaultDurationMs' }).props.disabled).toBe(false);
    expect(root.findByProps({ 'data-input': 'quotaLimit' }).props.disabled).toBe(false);
  });

  it('keeps a failed quota draft and retries it on the next blur', async () => {
    let fail = true;
    (globalThis as any).fetch = vi.fn(async () => {
      if (fail) return {
        ok: false,
        status: 500,
        json: async () => ({ ok: false, error: 'quota_failed' }),
      } as any;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          autoGrantRequestCards: true,
          restrictGrantCommands: false,
          grantDefaultDurationMs: null,
          messageQuotaDefaultLimit: 9,
        }),
      } as any;
    });
    const { root } = renderGrantSection({ messageQuotaDefaultLimit: 10 });
    act(() => root.findByProps({ 'data-input': 'quotaLimit' }).props.onChange({ currentTarget: { value: '9' } }));

    await flushAction(() => root.findByProps({ 'data-input': 'quotaLimit' }).props.onBlur());
    expect(root.findByProps({ 'data-input': 'quotaLimit' }).props.value).toBe('9');
    expect(root.findByProps({ 'data-grant-defaults-state': true }).children.join(''))
      .toContain('当前自定义：1 小时 · 授权卡每人 10 条');
    expect(root.findByProps({ 'data-grant-status': '' }).children.join('')).toContain('quota_failed');

    fail = false;
    await flushAction(() => root.findByProps({ 'data-input': 'quotaLimit' }).props.onBlur());
    expect(root.findByProps({ 'data-grant-defaults-state': true }).children.join(''))
      .toContain('当前自定义：1 小时 · 授权卡每人 9 条');
    expect((globalThis.fetch as any).mock.calls).toHaveLength(2);
  });

  it('keeps an unsaved quota draft when a toggle prop changes', () => {
    const initialBot = { larkAppId: 'app_grant', autoGrantRequestCards: true };
    const { renderer, root, patchBot } = renderGrantSection(initialBot);
    act(() => root.findByProps({ 'data-input': 'quotaLimit' }).props.onChange({ currentTarget: { value: '9' } }));

    act(() => {
      renderer.update(React.createElement(GrantSection, {
        bot: { ...initialBot, autoGrantRequestCards: false },
        patchBot,
      }));
    });

    expect(root.findByProps({ 'data-input': 'quotaLimit' }).props.value).toBe('9');
    expect(root.findAllByProps({ 'data-action': 'save-grant-defaults' })).toHaveLength(0);
    expect(root.findAllByProps({ 'data-action': 'reset-grant-defaults' })).toHaveLength(0);
  });

  it('keeps an uncommitted quota draft when duration auto-save succeeds', async () => {
    const requests = installServer();
    const { root } = renderGrantSection();
    act(() => root.findByProps({ 'data-input': 'quotaLimit' }).props.onChange({ currentTarget: { value: '9' } }));

    await flushAction(() => root.findByProps({ dataInput: 'grantDefaultDurationMs' }).props.onChange(String(8 * HOUR)));

    expect(requests.map(request => request.body)).toEqual([{ grantDefaultDurationMs: 8 * HOUR }]);
    expect(root.findByProps({ 'data-input': 'quotaLimit' }).props.value).toBe('9');
  });

  it('preserves a legacy quota above the editor limit when only duration changes', async () => {
    const requests = installServer({ quota: 5000 });
    const { root } = renderGrantSection({ messageQuotaDefaultLimit: 5000 });
    act(() => root.findByProps({ 'data-input': 'quotaLimit' }).props.onBlur());
    expect(requests).toHaveLength(0);
    expect(root.findByProps({ 'data-input': 'quotaLimit' }).props['aria-invalid']).toBeUndefined();

    await flushAction(() => root.findByProps({ dataInput: 'grantDefaultDurationMs' }).props.onChange(String(8 * HOUR)));

    expect(requests.map(request => request.body)).toEqual([{ grantDefaultDurationMs: 8 * HOUR }]);
    expect(root.findByProps({ 'data-input': 'quotaLimit' }).props.value).toBe('5000');
    expect(root.findByProps({ 'data-grant-defaults-state': true }).children.join('')).toContain('当前配置值 5000 超上限：8 小时 · 授权卡按 1000 条执行；Oncall 不限额');
    const quotaTip = root.findAll(node => String(node.props['aria-label'] ?? '').includes('当前配置值 5000 超过上限'))[0];
    expect(quotaTip.props['aria-label']).toContain('授权卡按每人 1000 条执行');
    // 超限值不再被 oncall 原样使用：oncall 恒不限额、不读 defaultLimit。
    expect(quotaTip.props['aria-label']).toContain('Oncall 群恒不限额（不读此值）');
    expect(quotaTip.props['aria-label']).not.toContain('Oncall 每人 5000 条');
  });

  it('saves the DM-open toggle through the grant-prefs endpoint', async () => {
    const requests: Array<{ url: string; body: any }> = [];
    (globalThis as any).fetch = vi.fn(async (url: string, init?: any) => {
      requests.push({ url, body: JSON.parse(init?.body ?? '{}') });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          autoGrantRequestCards: true,
          restrictGrantCommands: false,
          p2pOpen: true,
          grantDefaultDurationMs: null,
          messageQuotaDefaultLimit: null,
        }),
      } as any;
    });

    const { root, patchBot } = renderGrantSection();
    const toggle = root.findByProps({ 'data-action': 'toggle-p2p-open' });
    expect(toggle.props.checked).toBe(false);
    await flushAction(() => toggle.props.onChange({ currentTarget: { checked: true } }));

    expect(requests).toEqual([{ url: '/api/bots/app_grant/grant-prefs', body: { p2pOpen: true } }]);
    expect(patchBot).toHaveBeenCalledWith('app_grant', expect.objectContaining({ p2pOpen: true }));
    expect(root.findByProps({ 'data-action': 'toggle-p2p-open' }).props.checked).toBe(true);
  });

  it('saves the talker-schedules toggle through the grant-prefs endpoint and rolls back on failure', async () => {
    const requests: Array<{ url: string; body: any }> = [];
    (globalThis as any).fetch = vi.fn(async (url: string, init?: any) => {
      requests.push({ url, body: JSON.parse(init?.body ?? '{}') });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          autoGrantRequestCards: true,
          restrictGrantCommands: false,
          p2pOpen: false,
          scheduleCreateByTalkers: true,
          grantDefaultDurationMs: null,
          messageQuotaDefaultLimit: null,
        }),
      } as any;
    });

    const { root, patchBot } = renderGrantSection();
    const toggle = root.findByProps({ 'data-action': 'toggle-schedule-create-by-talkers' });
    expect(toggle.props.checked).toBe(false);
    await flushAction(() => toggle.props.onChange({ currentTarget: { checked: true } }));

    expect(requests).toEqual([{ url: '/api/bots/app_grant/grant-prefs', body: { scheduleCreateByTalkers: true } }]);
    expect(patchBot).toHaveBeenCalledWith('app_grant', expect.objectContaining({ scheduleCreateByTalkers: true }));
    expect(root.findByProps({ 'data-action': 'toggle-schedule-create-by-talkers' }).props.checked).toBe(true);

    (globalThis as any).fetch = vi.fn(async () => ({
      ok: false,
      status: 500,
      json: async () => ({ ok: false, error: 'write_failed' }),
    } as any));
    const failing = renderGrantSection({ scheduleCreateByTalkers: true });
    const on = failing.root.findByProps({ 'data-action': 'toggle-schedule-create-by-talkers' });
    expect(on.props.checked).toBe(true);
    await flushAction(() => on.props.onChange({ currentTarget: { checked: false } }));
    // A failed write must not leave the UI claiming talkers can no longer schedule.
    expect(failing.root.findByProps({ 'data-action': 'toggle-schedule-create-by-talkers' }).props.checked).toBe(true);
  });

  it('saves the scheduled workflow human-gate toggle through the grant-prefs endpoint and rolls back on failure', async () => {
    const requests: Array<{ url: string; body: any }> = [];
    (globalThis as any).fetch = vi.fn(async (url: string, init?: any) => {
      requests.push({ url, body: JSON.parse(init?.body ?? '{}') });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          autoGrantRequestCards: true,
          restrictGrantCommands: false,
          p2pOpen: false,
          workflowAutoApproveHumanGates: true,
          grantDefaultDurationMs: null,
          messageQuotaDefaultLimit: null,
        }),
      } as any;
    });

    const { root, patchBot } = renderGrantSection();
    const toggle = root.findByProps({ 'data-action': 'toggle-workflow-auto-approve-human-gates' });
    expect(toggle.props.checked).toBe(false);
    await flushAction(() => toggle.props.onChange({ currentTarget: { checked: true } }));

    expect(requests).toEqual([{ url: '/api/bots/app_grant/grant-prefs', body: { workflowAutoApproveHumanGates: true } }]);
    expect(patchBot).toHaveBeenCalledWith('app_grant', expect.objectContaining({ workflowAutoApproveHumanGates: true }));
    expect(root.findByProps({ 'data-action': 'toggle-workflow-auto-approve-human-gates' }).props.checked).toBe(true);

    (globalThis as any).fetch = vi.fn(async () => ({
      ok: false,
      status: 500,
      json: async () => ({ ok: false, error: 'write_failed' }),
    } as any));
    const failing = renderGrantSection({ workflowAutoApproveHumanGates: true });
    const on = failing.root.findByProps({ 'data-action': 'toggle-workflow-auto-approve-human-gates' });
    expect(on.props.checked).toBe(true);
    await flushAction(() => on.props.onChange({ currentTarget: { checked: false } }));
    // A failed write must not leave the UI claiming gates require approval again.
    expect(failing.root.findByProps({ 'data-action': 'toggle-workflow-auto-approve-human-gates' }).props.checked).toBe(true);
  });

  it('saves the permission auto-approve toggle through the grant-prefs endpoint and rolls back on failure', async () => {
    const requests: Array<{ url: string; body: any }> = [];
    (globalThis as any).fetch = vi.fn(async (url: string, init?: any) => {
      requests.push({ url, body: JSON.parse(init?.body ?? '{}') });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          autoGrantRequestCards: true,
          restrictGrantCommands: false,
          p2pOpen: false,
          autoApprovePermissionRequests: true,
          grantDefaultDurationMs: null,
          messageQuotaDefaultLimit: null,
        }),
      } as any;
    });

    const { root, patchBot } = renderGrantSection();
    const toggle = root.findByProps({ 'data-action': 'toggle-auto-approve-permission-requests' });
    expect(toggle.props.checked).toBe(false);
    await flushAction(() => toggle.props.onChange({ currentTarget: { checked: true } }));

    expect(requests).toEqual([{ url: '/api/bots/app_grant/grant-prefs', body: { autoApprovePermissionRequests: true } }]);
    expect(patchBot).toHaveBeenCalledWith('app_grant', expect.objectContaining({ autoApprovePermissionRequests: true }));
    expect(root.findByProps({ 'data-action': 'toggle-auto-approve-permission-requests' }).props.checked).toBe(true);

    (globalThis as any).fetch = vi.fn(async () => ({
      ok: false,
      status: 500,
      json: async () => ({ ok: false, error: 'write_failed' }),
    } as any));
    const failing = renderGrantSection({ autoApprovePermissionRequests: true });
    const on = failing.root.findByProps({ 'data-action': 'toggle-auto-approve-permission-requests' });
    expect(on.props.checked).toBe(true);
    await flushAction(() => on.props.onChange({ currentTarget: { checked: false } }));
    expect(failing.root.findByProps({ 'data-action': 'toggle-auto-approve-permission-requests' }).props.checked).toBe(true);
  });

  it('saves the owner-DM forwarding toggle through the grant-prefs endpoint', async () => {
    const requests: Array<{ url: string; body: any }> = [];
    (globalThis as any).fetch = vi.fn(async (url: string, init?: any) => {
      requests.push({ url, body: JSON.parse(init?.body ?? '{}') });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          autoGrantRequestCards: true,
          restrictGrantCommands: false,
          p2pOpen: false,
          grantRequestToOwnerDm: true,
          grantDefaultDurationMs: null,
          messageQuotaDefaultLimit: null,
        }),
      } as any;
    });

    const { root, patchBot } = renderGrantSection();
    const toggle = root.findByProps({ 'data-action': 'toggle-grant-request-owner-dm' });
    expect(toggle.props.checked).toBe(false);
    await flushAction(() => toggle.props.onChange({ currentTarget: { checked: true } }));

    expect(requests).toEqual([{ url: '/api/bots/app_grant/grant-prefs', body: { grantRequestToOwnerDm: true } }]);
    expect(patchBot).toHaveBeenCalledWith('app_grant', expect.objectContaining({ grantRequestToOwnerDm: true }));
    expect(root.findByProps({ 'data-action': 'toggle-grant-request-owner-dm' }).props.checked).toBe(true);
  });

  it('saves the blocked-DM reply on blur, clears it when emptied and restores it when the save fails', async () => {
    const requests: any[] = [];
    let ok = true;
    (globalThis as any).fetch = vi.fn(async (_url: string, init?: any) => {
      const body = JSON.parse(init?.body ?? '{}');
      requests.push(body);
      return { ok, status: ok ? 200 : 500, json: async () => (ok ? { ok: true, ...body } : { ok: false, error: 'boom' }) } as any;
    });
    const { root, patchBot } = renderGrantSection({ p2pDeniedReply: '旧文案' });
    const input = () => root.findByProps({ 'data-input': 'p2pDeniedReply' });
    const edit = async (value: string) => {
      await flushAction(() => input().props.onChange({ currentTarget: { value } }));
      await flushAction(() => input().props.onBlur());
    };
    expect(input().props.value).toBe('旧文案');
    await edit(' 旧文案 ');
    expect(requests).toEqual([]);
    await edit(' 去群里找我 ');
    await edit('');
    expect(requests).toEqual([{ p2pDeniedReply: '去群里找我' }, { p2pDeniedReply: null }]);
    expect(patchBot).toHaveBeenLastCalledWith('app_grant', expect.objectContaining({ p2pDeniedReply: null }));
    ok = false;
    await edit('存不上');
    expect(input().props.value).toBe('旧文案');
  });

  it('shows the same-owner bot trust toggle on by default and saves turning it off', async () => {
    const requests: Array<{ url: string; body: any }> = [];
    (globalThis as any).fetch = vi.fn(async (url: string, init?: any) => {
      requests.push({ url, body: JSON.parse(init?.body ?? '{}') });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          autoGrantRequestCards: true,
          restrictGrantCommands: false,
          p2pOpen: false,
          grantRequestToOwnerDm: false,
          trustSameOwnerBots: false,
          grantDefaultDurationMs: null,
          messageQuotaDefaultLimit: null,
        }),
      } as any;
    });

    const { root, patchBot } = renderGrantSection();
    const toggle = root.findByProps({ 'data-action': 'toggle-trust-same-owner-bots' });
    expect(toggle.props.checked).toBe(true);
    await flushAction(() => toggle.props.onChange({ currentTarget: { checked: false } }));

    expect(requests).toEqual([{ url: '/api/bots/app_grant/grant-prefs', body: { trustSameOwnerBots: false } }]);
    expect(patchBot).toHaveBeenCalledWith('app_grant', expect.objectContaining({ trustSameOwnerBots: false }));
    expect(root.findByProps({ 'data-action': 'toggle-trust-same-owner-bots' }).props.checked).toBe(false);
    expect(renderGrantSection({ trustSameOwnerBots: false }).root
      .findByProps({ 'data-action': 'toggle-trust-same-owner-bots' }).props.checked).toBe(false);
  });

  it('saves the delegate-bots list normalized through the grant-prefs endpoint and clears it on empty save', async () => {
    const requests: Array<{ url: string; body: any }> = [];
    let saved: string[] = [];
    (globalThis as any).fetch = vi.fn(async (url: string, init?: any) => {
      const body = JSON.parse(init?.body ?? '{}');
      requests.push({ url, body });
      if ('grantDelegateBots' in body) saved = body.grantDelegateBots;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          autoGrantRequestCards: true,
          restrictGrantCommands: false,
          p2pOpen: false,
          grantRequestToOwnerDm: false,
          trustSameOwnerBots: true,
          grantDelegateBots: saved,
          grantDefaultDurationMs: null,
          messageQuotaDefaultLimit: null,
        }),
      } as any;
    });

    const { root, patchBot } = renderGrantSection();
    const input = root.findByProps({ 'data-input': 'grantDelegateBots' });
    expect(input.props.value).toBe('');

    await flushAction(() => input.props.onChange({ currentTarget: { value: ' ou_platform_bot,, cli_platform  ou_platform_bot ' } }));
    await flushAction(() => root.findByProps({ 'data-input': 'grantDelegateBots' }).props.onBlur());

    expect(requests).toEqual([{
      url: '/api/bots/app_grant/grant-prefs',
      body: { grantDelegateBots: ['ou_platform_bot', 'cli_platform'] },
    }]);
    expect(patchBot).toHaveBeenCalledWith('app_grant', expect.objectContaining({
      grantDelegateBots: ['ou_platform_bot', 'cli_platform'],
    }));
    expect(root.findByProps({ 'data-input': 'grantDelegateBots' }).props.value).toBe('ou_platform_bot, cli_platform');

    // 清空输入并保存 → 发空名单（daemon 删 key）；已配置的行初始渲染显示名单。
    await flushAction(() => root.findByProps({ 'data-input': 'grantDelegateBots' }).props.onChange({ currentTarget: { value: '  ' } }));
    await flushAction(() => root.findByProps({ 'data-input': 'grantDelegateBots' }).props.onBlur());
    expect(requests[1]!.body).toEqual({ grantDelegateBots: [] });

    expect(renderGrantSection({ grantDelegateBots: ['ou_x'] }).root
      .findByProps({ 'data-input': 'grantDelegateBots' }).props.value).toBe('ou_x');
  });

  it('greys out the owner-DM forwarding toggle while auto grant cards are off', () => {
    (globalThis as any).fetch = vi.fn();
    const off = renderGrantSection({ autoGrantRequestCards: false, grantRequestToOwnerDm: true });
    const offToggle = off.root.findByProps({ 'data-action': 'toggle-grant-request-owner-dm' });
    expect(offToggle.props.disabled).toBe(true);
    expect(offToggle.props.checked).toBe(true);

    const on = renderGrantSection({ autoGrantRequestCards: true });
    expect(on.root.findByProps({ 'data-action': 'toggle-grant-request-owner-dm' }).props.disabled).toBe(false);
  });

  it('rolls the owner-DM forwarding toggle back when the save fails', async () => {
    (globalThis as any).fetch = vi.fn(async () => ({
      ok: false,
      status: 500,
      json: async () => ({ ok: false, error: 'write_failed' }),
    } as any));

    const { root } = renderGrantSection({ grantRequestToOwnerDm: true });
    const toggle = root.findByProps({ 'data-action': 'toggle-grant-request-owner-dm' });
    expect(toggle.props.checked).toBe(true);
    await flushAction(() => toggle.props.onChange({ currentTarget: { checked: false } }));

    expect(root.findByProps({ 'data-action': 'toggle-grant-request-owner-dm' }).props.checked).toBe(true);
    expect(root.findByProps({ 'data-grant-status': '' }).children.join('')).toContain('write_failed');
  });

  it('rolls the DM-open toggle back when the save fails', async () => {
    (globalThis as any).fetch = vi.fn(async () => ({
      ok: false,
      status: 500,
      json: async () => ({ ok: false, error: 'write_failed' }),
    } as any));

    const { root } = renderGrantSection({ p2pOpen: true });
    const toggle = root.findByProps({ 'data-action': 'toggle-p2p-open' });
    expect(toggle.props.checked).toBe(true);
    await flushAction(() => toggle.props.onChange({ currentTarget: { checked: false } }));

    // A failed write must not leave the UI claiming DMs are closed.
    expect(root.findByProps({ 'data-action': 'toggle-p2p-open' }).props.checked).toBe(true);
    expect(root.findByProps({ 'data-grant-status': '' }).children.join('')).toContain('write_failed');
  });

  it('keeps p2pOpen on when another grant pref is saved (response is a full snapshot)', async () => {
    (globalThis as any).fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        autoGrantRequestCards: true,
        restrictGrantCommands: true,
        p2pOpen: true,
        grantDefaultDurationMs: null,
        messageQuotaDefaultLimit: null,
      }),
    } as any));

    // Local state says DMs are closed, but the authoritative post-write snapshot
    // says they are open (another admin / the IM config card flipped it in between).
    const { root, patchBot } = renderGrantSection({ p2pOpen: false });
    await flushAction(() => root
      .findByProps({ 'data-action': 'toggle-restrict-grant' })
      .props.onChange({ currentTarget: { checked: true } }));

    // savePatch refills every field from the response, so the toggle must follow
    // the snapshot instead of keeping a stale "closed" reading of the DM gate.
    expect(root.findByProps({ 'data-action': 'toggle-p2p-open' }).props.checked).toBe(true);
    expect(patchBot).toHaveBeenCalledWith('app_grant', expect.objectContaining({ p2pOpen: true }));
  });

  it('shows a field-level accessible error for an invalid quota', () => {
    (globalThis as any).fetch = vi.fn();
    const { root } = renderGrantSection();
    act(() => root.findByProps({ 'data-input': 'quotaLimit' }).props.onChange({ currentTarget: { value: '1001' } }));
    act(() => root.findByProps({ 'data-input': 'quotaLimit' }).props.onBlur());

    const input = root.findByProps({ 'data-input': 'quotaLimit' });
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(input.props['aria-invalid']).toBe(true);
    expect(input.props['aria-describedby']).toBe('grant-defaults-state grant-default-quota-error');
    expect(root.findByProps({ id: 'grant-default-quota-error' }).props.role).toBe('alert');
  });

  it('does not clear a quota error when duration auto-save succeeds', async () => {
    installServer();
    const { root } = renderGrantSection();
    act(() => root.findByProps({ 'data-input': 'quotaLimit' }).props.onChange({ currentTarget: { value: '1001' } }));
    act(() => root.findByProps({ 'data-input': 'quotaLimit' }).props.onBlur());
    expect(root.findByProps({ id: 'grant-default-quota-error' }).props.role).toBe('alert');

    await flushAction(() => root.findByProps({ dataInput: 'grantDefaultDurationMs' }).props.onChange(String(8 * HOUR)));
    expect(root.findByProps({ id: 'grant-default-quota-error' }).props.role).toBe('alert');
  });

});
