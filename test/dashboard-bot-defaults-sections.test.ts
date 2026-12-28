import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BOT_PROFILE_SHARED_PARTS,
  BotAgentSection,
  CardBehaviorSection,
  DocCommentEditSection,
  LarkToolBindingSection,
  LocalAddressSection,
  OncallProfileChip,
  HostedTransportChip,
  SenderTagSection,
  SessionGroupTagRow,
  SharedBotSandboxAdvice,
  TaskRoutingSection,
  WorkingDirModeFields,
} from '../src/dashboard/web/bot-defaults-page.js';
import { fetchCliOptions, fmtSince, type BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';
import { createDashboardTranslator, type DashboardLocale } from '../src/dashboard/web/i18n.js';
import { botProfileCapabilities, botProfileSectionProps } from '../src/dashboard/web/providers/profile.js';
import { ui } from '../src/dashboard/web/ui.js';
import { BotProfileRequestContext } from '../src/dashboard/web/wecom-bot-config.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const activeRenderers: TestRenderer.ReactTestRenderer[] = [];
const originalLocale = ui.locale;

afterEach(async () => {
  for (const r of activeRenderers.splice(0)) await act(async () => r.unmount());
  act(() => { ui.setLocale(originalLocale); });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('WorkingDirSection advanced tool shortcuts', () => {
  it.each([undefined, '/repo'])('omits trace and memory placeholders without changing the ordinary directory mode (%s)', async defaultWorkingDir => {
    const onOpenOncall = vi.fn();
    const patchBot = vi.fn();
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(createElement(BOT_PROFILE_SHARED_PARTS.WorkingDirSection, {
        bot: { larkAppId: 'app_trace', defaultWorkingDir }, onOpenOncall, patchBot, putCardPref: vi.fn(),
      }));
    });
    activeRenderers.push(renderer);
    expect(renderer.root.findAllByProps({ 'data-action': 'open-traces' })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ 'data-action': 'open-memory' })).toHaveLength(0);
    expect(onOpenOncall).not.toHaveBeenCalled();
    expect(patchBot).not.toHaveBeenCalled();
    expect(renderer.root.findAllByProps({ 'data-input': 'oncallTraceDir' })).toHaveLength(0);
  });

  it('does not reintroduce memory outside the inert workspace AgentManagedLock container', async () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(createElement(BOT_PROFILE_SHARED_PARTS.WorkingDirSection, {
        bot: { larkAppId: 'app_agent_locked', defaultWorkingDir: '/repo' },
        lock: { id: 'agent-1', name: 'Ops Agent', sections: ['workspace'] },
        onOpenOncall: vi.fn(),
        patchBot: vi.fn(),
        putCardPref: vi.fn(),
      }));
    });
    activeRenderers.push(renderer);
    const lockBody = renderer.root.findByProps({ className: 'bd-agent-lock-body' });
    expect(lockBody.props.inert).toBe(true);
    expect(lockBody.findAllByProps({ 'data-action': 'open-memory' })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ 'data-action': 'open-memory' })).toHaveLength(0);
  });
});

describe('WorkingDirSection automatic worktree notices', () => {
  it.each([undefined, true])('requires confirmation of a notice change while keeping ordinary directory saves compatible (%s)', async confirmedNotify => {
    const request = vi.fn(async (_method: string, _url: string, body: any) => ({ ok: true, status: 200, body: {
      ok: true, defaultWorkingDir: body.workingDir, defaultWorkingDirAutoWorktree: body.autoWorktree,
      ...(confirmedNotify !== undefined ? { defaultWorkingDirAutoWorktreeNotify: confirmedNotify } : {}),
    } }));
    const patchBot = vi.fn();
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(createElement(BotProfileRequestContext.Provider, { value: request as any },
      createElement(BOT_PROFILE_SHARED_PARTS.WorkingDirSection, {
        bot: { larkAppId: 'app_old_daemon', defaultWorkingDir: '/repo', defaultWorkingDirAutoWorktree: true },
        patchBot, putCardPref: vi.fn(), capabilities: { autoStart: false } as any,
      })));
    });
    activeRenderers.push(renderer);
    await act(async () => renderer.root.findByProps({ 'data-input': 'workingDir' }).props.onChange({ currentTarget: { value: '/other' } }));
    await act(async () => renderer.root.findByProps({ 'data-action': 'save-working-dir' }).props.onClick());
    expect(patchBot).toHaveBeenCalledWith('app_old_daemon', expect.objectContaining({ defaultWorkingDir: '/other' }));
    patchBot.mockClear();
    await act(async () => renderer.root.findByProps({ 'data-input': 'autoWorktreeNotify' }).props.onChange({ currentTarget: { checked: false } }));
    await act(async () => renderer.root.findByProps({ 'data-action': 'save-working-dir' }).props.onClick());
    expect(patchBot).not.toHaveBeenCalled();
    const status = renderer.root.findAll(node => node.props.attr?.['data-status'] !== undefined)[0];
    expect(status.props.status?.ok).not.toBe(true);
    expect(status.props.status?.text).toBeTruthy();
  });

  it('saves worktree notices through the working-directory form and keeps the preference across visibility changes and refreshes', async () => {
    const request = vi.fn(async (_method: string, _url: string, body: any) => ({ ok: true, status: 200, body: {
      ok: true, defaultWorkingDir: body.workingDir, defaultWorkingDirAutoWorktree: body.autoWorktree,
      defaultWorkingDirAutoWorktreeNotify: body.autoWorktreeNotify,
    } }));
    const patchBot = vi.fn();
    const bot = { larkAppId: 'app_worktree', defaultWorkingDir: '/repo', defaultWorkingDirAutoWorktree: true };
    const element = (value: typeof bot & { defaultWorkingDirAutoWorktreeNotify?: boolean }) => createElement(BotProfileRequestContext.Provider, { value: request as any },
      createElement(BOT_PROFILE_SHARED_PARTS.WorkingDirSection, { bot: value, patchBot, putCardPref: vi.fn(), capabilities: { autoStart: false } as any }));
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(element(bot)); });
    activeRenderers.push(renderer);
    const notice = () => renderer.root.findByProps({ 'data-input': 'autoWorktreeNotify' });
    const auto = () => renderer.root.findByProps({ 'data-input': 'autoWorktree' });
    const row = () => renderer.root.findByProps({ 'data-wd-worktree-notify-row': true });
    expect(notice().props.checked).toBe(true);
    expect(row().props.hidden).toBe(false);
    await act(async () => notice().props.onChange({ currentTarget: { checked: false } }));
    await act(async () => auto().props.onChange({ currentTarget: { checked: false } }));
    expect(row().props.hidden).toBe(true);
    await act(async () => auto().props.onChange({ currentTarget: { checked: true } }));
    expect(notice().props.checked).toBe(false);
    await act(async () => renderer.root.findByProps({ 'data-action': 'save-working-dir' }).props.onClick());
    expect(request).toHaveBeenCalledWith('PUT', '/api/bots/app_worktree/working-dir-mode', {
      mode: 'default', workingDir: '/repo', autoWorktree: true, autoWorktreeNotify: false,
      autoWorktreeFailClosed: false,
    });
    expect(patchBot).toHaveBeenCalledWith('app_worktree', expect.objectContaining({ defaultWorkingDirAutoWorktreeNotify: false }));
    await act(async () => renderer.update(element({ ...bot, defaultWorkingDirAutoWorktreeNotify: false })));
    expect(notice().props.checked).toBe(false);
    await act(async () => renderer.update(element({ ...bot, defaultWorkingDirAutoWorktreeNotify: true })));
    expect(notice().props.checked).toBe(true);
  });
  it('rejects an unconfirmed fail-closed change from an older daemon', async () => {
    const request = vi.fn(async (_method: string, _url: string, body: any) => ({ ok: true, status: 200, body: {
      ok: true, defaultWorkingDir: body.workingDir, defaultWorkingDirAutoWorktree: body.autoWorktree,
      defaultWorkingDirAutoWorktreeNotify: body.autoWorktreeNotify,
      // Older daemon: no defaultWorkingDirAutoWorktreeFailClosed response field.
    } }));
    const patchBot = vi.fn();
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(createElement(BotProfileRequestContext.Provider, { value: request as any },
      createElement(BOT_PROFILE_SHARED_PARTS.WorkingDirSection, {
        bot: { larkAppId: 'app_old_fail_closed', defaultWorkingDir: '/repo', defaultWorkingDirAutoWorktree: true },
        patchBot, putCardPref: vi.fn(), capabilities: { autoStart: false } as any,
      })));
    });
    activeRenderers.push(renderer);
    await act(async () => renderer.root.findByProps({ 'data-input': 'autoWorktreeFailClosed' }).props.onChange({ currentTarget: { checked: true } }));
    await act(async () => renderer.root.findByProps({ 'data-action': 'save-working-dir' }).props.onClick());
    expect(patchBot).not.toHaveBeenCalled();
    const status = renderer.root.findAll(node => node.props.attr?.['data-status'] !== undefined)[0];
    expect(status.props.status?.ok).not.toBe(true);
    expect(status.props.status?.text).toBeTruthy();
  });
});

describe('WorkingDirSection launch-model confirmation sub-switch', () => {
  beforeEach(() => { ui.setLocale('zh'); });

  async function renderSection(
    bot: Record<string, unknown>,
    request: any,
    patchBot: ReturnType<typeof vi.fn>,
    capabilities: any = undefined,
    lock: any = undefined,
    putCardPref: ReturnType<typeof vi.fn> = vi.fn(),
  ) {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(createElement(BotProfileRequestContext.Provider, { value: request },
        createElement(BOT_PROFILE_SHARED_PARTS.WorkingDirSection, {
          bot, patchBot, putCardPref,
          ...(capabilities === undefined ? {} : { capabilities }),
          ...(lock === undefined ? {} : { lock }),
        })));
    });
    activeRenderers.push(renderer);
    return renderer;
  }

  const ancestorsOf = (node: any): any[] => {
    const out: any[] = [];
    let parent = node.parent;
    while (parent) { out.push(parent); parent = parent.parent; }
    return out;
  };

  const echoingRequest = () => vi.fn(async (_method: string, _url: string, body: any) => ({
    ok: true, status: 200,
    body: {
      ok: true, mode: body.mode, defaultWorkingDir: body.workingDir || null,
      defaultWorkingDirAutoWorktree: body.autoWorktree === true,
      defaultWorkingDirAutoWorktreeNotify: body.autoWorktreeNotify,
      defaultWorkingDirAutoWorktreeFailClosed: body.autoWorktreeFailClosed,
      topicStartConfirm: body.topicStartConfirm,
    },
  }));

  it('shows the sub-switch only under manual repository picking (off mode) and follows mode changes', async () => {
    const renderer = await renderSection({ larkAppId: 'app_topic_off', topicStartConfirm: true }, echoingRequest(), vi.fn());
    const row = () => renderer.root.findByProps({ 'data-wd-topic-confirm-row': true });
    const checkbox = () => renderer.root.findByProps({ 'data-input': 'topicStartConfirm' });
    expect(checkbox().props.checked).toBe(true);
    expect(row().props.hidden).toBe(false);

    await act(async () => renderer.root.findByProps({ 'data-value': 'default' }).props.onClick());
    expect(row().props.hidden).toBe(true);
    await act(async () => renderer.root.findByProps({ 'data-value': 'oncall' }).props.onClick());
    expect(row().props.hidden).toBe(true);
    await act(async () => renderer.root.findByProps({ 'data-value': 'off' }).props.onClick());
    expect(row().props.hidden).toBe(false);
  });

  it('is absent for platforms whose capability table disables auto-start (WeCom)', async () => {
    const renderer = await renderSection(
      { larkAppId: 'app_topic_wecom', topicStartConfirm: true },
      echoingRequest(), vi.fn(), { autoStart: false },
    );
    expect(renderer.root.findAllByProps({ 'data-input': 'topicStartConfirm' })).toHaveLength(0);
  });

  it('saves the preference with the working-dir form and patches the row from the echo', async () => {
    const request = echoingRequest();
    const patchBot = vi.fn();
    const renderer = await renderSection({ larkAppId: 'app_topic_save', topicStartConfirm: false }, request, patchBot);
    const save = () => renderer.root.findByProps({ 'data-action': 'save-working-dir' });
    expect(save().props['data-state']).toBe('clean');

    await act(async () => renderer.root.findByProps({ 'data-input': 'topicStartConfirm' })
      .props.onChange({ currentTarget: { checked: true } }));
    expect(save().props['data-state']).toBeUndefined();
    await act(async () => save().props.onClick());

    expect(request).toHaveBeenCalledWith(
      'PUT', '/api/bots/app_topic_save/working-dir-mode',
      expect.objectContaining({ mode: 'off', topicStartConfirm: true }),
    );
    expect(patchBot).toHaveBeenCalledWith('app_topic_save', expect.objectContaining({ topicStartConfirm: true }));
  });

  it('fails closed without patchBot when an older daemon omits the topicStartConfirm echo', async () => {
    const request = vi.fn(async () => ({
      ok: true, status: 200,
      body: { ok: true, mode: 'off', defaultWorkingDir: null },
    }));
    const patchBot = vi.fn();
    const renderer = await renderSection({ larkAppId: 'app_topic_old', topicStartConfirm: false }, request, patchBot);

    await act(async () => renderer.root.findByProps({ 'data-input': 'topicStartConfirm' })
      .props.onChange({ currentTarget: { checked: true } }));
    await act(async () => renderer.root.findByProps({ 'data-action': 'save-working-dir' }).props.onClick());

    expect(patchBot).not.toHaveBeenCalled();
    const status = renderer.root.findAll(node => node.props.attr?.['data-status'] !== undefined)[0];
    expect(status.props.status?.ok).not.toBe(true);
    expect(typeof status.props.status?.text).toBe('string');
    expect(status.props.status?.text.length).toBeGreaterThan(0);
  });

  it('omits topicStartConfirm from an unchanged save so concurrent external changes are preserved', async () => {
    const request = vi.fn(async () => ({
      ok: true, status: 200,
      body: { ok: true, mode: 'off', defaultWorkingDir: null },
    }));
    const patchBot = vi.fn();
    const renderer = await renderSection({ larkAppId: 'app_topic_same', topicStartConfirm: false }, request, patchBot);

    await act(async () => renderer.root.findByProps({ 'data-action': 'save-working-dir' }).props.onClick());
    const [, , body] = request.mock.calls[0] as [string, string, Record<string, unknown>];
    expect(body).not.toHaveProperty('topicStartConfirm');
    // No echo needed when the field was not submitted; the row must not be
    // rewritten with a stale local value.
    const patch = patchBot.mock.calls[0]![1] as Record<string, unknown>;
    expect(patch).not.toHaveProperty('topicStartConfirm');
  });

  it('does not send topicStartConfirm from the shared form on autoStart-disabled platforms (WeCom)', async () => {
    const request = echoingRequest();
    const patchBot = vi.fn();
    const renderer = await renderSection(
      { larkAppId: 'app_topic_wecom_save', topicStartConfirm: true },
      request, patchBot, { autoStart: false },
    );
    expect(renderer.root.findAllByProps({ 'data-input': 'topicStartConfirm' })).toHaveLength(0);

    await act(async () => renderer.root.findByProps({ 'data-action': 'save-working-dir' }).props.onClick());
    const [, , body] = request.mock.calls[0] as [string, string, Record<string, unknown>];
    expect(body).not.toHaveProperty('topicStartConfirm');
    const patch = patchBot.mock.calls[0]![1] as Record<string, unknown>;
    expect(patch).not.toHaveProperty('topicStartConfirm');
  });

  it('does not render the switch in the shared mode fields when the Agent workspace profile does not pass it', () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(createElement(WorkingDirModeFields, {
        mode: 'off', workingDir: '', autoWorktree: false, autoWorktreeNotify: true,
        onChange: () => {},
      }));
    });
    activeRenderers.push(renderer);
    expect(renderer.root.findAllByProps({ 'data-input': 'topicStartConfirm' })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ 'data-wd-topic-confirm-row': true })).toHaveLength(0);
  });

  it('keeps an unsaved directory draft when only the topic preference changes externally', async () => {
    const request = echoingRequest();
    const bot = { larkAppId: 'app_topic_draft', defaultWorkingDir: '/repo' };
    const element = (next: Record<string, unknown>) => createElement(BotProfileRequestContext.Provider, { value: request },
      createElement(BOT_PROFILE_SHARED_PARTS.WorkingDirSection, { bot: next, patchBot: vi.fn(), putCardPref: vi.fn() }));
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(element(bot)); });
    activeRenderers.push(renderer);

    const dirInput = () => renderer.root.findByProps({ 'data-input': 'workingDir' });
    await act(async () => dirInput().props.onChange({ currentTarget: { value: '/draft' } }));
    expect(dirInput().props.value).toBe('/draft');

    // An external /botconfig or another client flips only this preference.
    await act(async () => renderer.update(element({ ...bot, topicStartConfirm: true })));
    expect(dirInput().props.value).toBe('/draft');
    expect(renderer.root.findByProps({ 'data-input': 'topicStartConfirm' }).props.checked).toBe(true);
  });

  it('keeps the Bot-level switch editable outside the Agent workspace inert lock and saves via card-prefs without the directory snapshot', async () => {
    // 服务端 Agent 已托管 /managed，但本页行仍是旧 off 快照（inert 锁内不可改）。
    const request = echoingRequest();
    const patchBot = vi.fn();
    const putCardPref = vi.fn(async () => ({
      ok: true, status: 200, body: { ok: true, topicStartConfirm: true },
    }));
    const renderer = await renderSection(
      { larkAppId: 'app_topic_locked', topicStartConfirm: false },
      request, patchBot, undefined,
      { id: 'agent-1', name: 'Ops Agent', sections: ['workspace'] },
      putCardPref,
    );

    const lockBody = renderer.root.findByProps({ className: 'bd-agent-lock-body' });
    expect(lockBody.props.inert).toBe(true);
    // Directory fields stay inside the locked body.
    expect(lockBody.findAllByProps({ 'data-input': 'workingDir' })).toHaveLength(1);
    // The Bot-only preference is rendered outside the inert container.
    const checkbox = renderer.root.findByProps({ 'data-input': 'topicStartConfirm' });
    expect(ancestorsOf(checkbox).some(node => node.props?.className === 'bd-agent-lock-body')).toBe(false);
    const unlocked = renderer.root.findByProps({ 'data-wd-topic-unlocked': true });
    expect(unlocked.findAllByProps({ 'data-input': 'topicStartConfirm' })).toHaveLength(1);
    // Exactly one save button: the locked one is replaced by the unlocked chain.
    expect(renderer.root.findAllByProps({ 'data-action': 'save-working-dir' })).toHaveLength(1);

    await act(async () => checkbox.props.onChange({ currentTarget: { checked: true } }));
    await act(async () => renderer.root.findByProps({ 'data-action': 'save-working-dir' }).props.onClick());

    // Must NOT replay the stale mode/directory snapshot (would delete the managed dir).
    expect(request).not.toHaveBeenCalled();
    // Sparse single-field card-prefs write touches only the Bot preference.
    expect(putCardPref).toHaveBeenCalledTimes(1);
    expect(putCardPref).toHaveBeenCalledWith({ topicStartConfirm: true });
  });
});

describe('LocalAddressSection & SenderTagSection card-pref toggles', () => {
  it('LocalAddressSection starts off, saves preference, rolls back failures, and reflects refreshes', async () => {
    const patchBot = vi.fn();
    const putCardPref = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }));
    const props = { bot: { larkAppId: 'app_test' }, patchBot, putCardPref };
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(createElement(LocalAddressSection, props as any)); });
    activeRenderers.push(renderer);
    const toggle = () => renderer.root.findByProps({ 'data-action': 'toggle-hide-local-addresses' });
    expect(toggle().props.checked).toBe(false);
    await act(async () => { toggle().props.onChange({ currentTarget: { checked: true } }); });
    expect(putCardPref).toHaveBeenCalledWith({ hideLocalAddresses: true });
    expect(patchBot).toHaveBeenCalledWith('app_test', { hideLocalAddresses: true });
    expect(toggle().props.checked).toBe(true);
    putCardPref.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { toggle().props.onChange({ currentTarget: { checked: false } }); });
    expect(toggle().props.checked).toBe(true);
    expect(patchBot).toHaveBeenCalledTimes(1);
    await act(async () => { renderer.update(createElement(LocalAddressSection, { ...props, bot: { larkAppId: 'app_test', hideLocalAddresses: false } } as any)); });
    expect(toggle().props.checked).toBe(false);
  });

  it('SenderTagSection saves hide-email independently while master is off, reflects refreshes, and rolls back failures', async () => {
    const patchBot = vi.fn();
    const putCardPref = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }));
    const props = { bot: { larkAppId: 'app_test', senderTag: false }, patchBot, putCardPref };
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(createElement(SenderTagSection, props)); });
    activeRenderers.push(renderer);
    const toggle = () => renderer.root.findByProps({ 'data-action': 'toggle-sender-tag-hide-email' });
    expect(toggle().props.checked).toBe(false);
    expect(toggle().props.disabled).toBe(false);
    await act(async () => { toggle().props.onChange({ currentTarget: { checked: true } }); });
    expect(putCardPref).toHaveBeenCalledWith({ senderTagHideEmail: true });
    expect(patchBot).toHaveBeenCalledWith('app_test', { senderTagHideEmail: true });
    expect(toggle().props.checked).toBe(true);
    await act(async () => { renderer.update(createElement(SenderTagSection, { ...props, bot: { ...props.bot, senderTagHideEmail: true } })); });
    putCardPref.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { toggle().props.onChange({ currentTarget: { checked: false } }); });
    expect(toggle().props.checked).toBe(true);
    expect(patchBot).toHaveBeenCalledTimes(1);
    await act(async () => { renderer.update(createElement(SenderTagSection, { ...props, bot: { ...props.bot, senderTagHideEmail: false } })); });
    expect(toggle().props.checked).toBe(false);
  });
});

describe('BotAgentSection save patch & fetchCliOptions probe=none', () => {
  it('patches Forge launch mode and read-isolation capability from the save response', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => (init?.method === 'PUT'
        ? { ok: true, cliId: 'traex', selectionKey: 'forge-x-traex', cliLaunchMode: 'forge-traex', model: '', readIsolation: true, readIsolationSupported: true }
        : { models: [], source: 'static', profiles: [] }),
    })));
    const patchBot = vi.fn();
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(createElement(BotAgentSection, {
        bot: { larkAppId: 'cli_forge', cliId: 'traex', model: '', agentSelectionKey: 'forge-x-traex' },
        sessionFallback: 'traex',
        cliState: { options: [{ id: 'forge-x-traex', label: 'Forge x TraeX', cliLaunchMode: 'forge-traex' as const }], ttadkModelDefault: '', ttadkModelSuggestions: [] },
        patchBot,
      }));
    });
    activeRenderers.push(renderer);
    await act(async () => { renderer.root.findByProps({ 'data-action': 'save-agent' }).props.onClick(); });
    expect(patchBot).toHaveBeenLastCalledWith('cli_forge', expect.objectContaining({
      cliLaunchMode: 'forge-traex', agentSelectionKey: 'forge-x-traex', readIsolation: true, readIsolationSupported: true,
    }));
  });

  // 迁移自 #4313 合并删除的 dashboard-bot-defaults-agent-save-source.test.ts。
  // 点真实「保存 Agent」按钮，返回 400 + 指定 body，返回状态栏节点与保存按钮。
  async function renderAgentSaveFailure(locale: DashboardLocale, response: Record<string, unknown>) {
    vi.stubGlobal('window', { localStorage: { getItem: () => null, setItem: () => {} } });
    vi.stubGlobal('document', { documentElement: {}, addEventListener: () => {}, removeEventListener: () => {} });
    ui.setLocale(locale);
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => new Response(
      JSON.stringify(init?.method === 'PUT' ? { ok: false, ...response } : { models: [], source: 'static', profiles: [] }),
      { status: init?.method === 'PUT' ? 400 : 200 },
    )));
    const patchBot = vi.fn();
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(createElement(BotAgentSection, {
        bot: { larkAppId: 'cli_fixture', cliId: 'cursor', model: '', agentSelectionKey: 'cursor' },
        sessionFallback: 'cursor',
        cliState: {
          options: [{ id: 'cursor', label: 'Cursor' }],
          ttadkModelDefault: '',
          ttadkModelSuggestions: [],
        },
        patchBot,
      }));
    });
    activeRenderers.push(renderer);
    await act(async () => { renderer.root.findByProps({ 'data-action': 'save-agent' }).props.onClick(); });
    const status = renderer.root.findAll(node => node.props['data-agent-status'] !== undefined)[0];
    const saveButton = renderer.root.findByProps({ 'data-action': 'save-agent' });
    return { status, patchBot, saveButton };
  }

  it.each([
    ['zh', 'zero_prompt_unsupported', 'botDefaults.promptInjectionUnsupportedScratch'],
    ['en', 'zero_prompt_unsupported', 'botDefaults.promptInjectionUnsupportedScratch'],
    ['zh', 'reply_delivery_unsupported', 'botDefaults.replyDeliverySaveUnsupported'],
    ['en', 'reply_delivery_unsupported', 'botDefaults.replyDeliverySaveUnsupported'],
  ] as const)('shows the shared translated invariant copy (%s, %s)', async (locale, code, i18nKey) => {
    // 期望值从同一份 i18n 字典按 key 取：本用例钉的是「错误码接到了正确文案键」，
    // 文案本身改写不应让映射测试变红。
    const expected = createDashboardTranslator(locale)(i18nKey);
    const { status, patchBot, saveButton } = await renderAgentSaveFailure(locale, { error: code });
    expect(status.props.children).toContain(expected);
    expect(patchBot).not.toHaveBeenCalled();
    expect(saveButton.props.disabled).toBe(false);
  });

  it.each([
    ['zh', { error: 'reply_delivery_unsupported', message: 'Server-supplied explanation' }, 'Server-supplied explanation'],
    ['zh', { error: 'unexpected_failure', reason: 'specific_reason', manualCommand: 'botmux help' }, 'specific_reason（botmux help）'],
    ['zh', { error: 'unexpected_failure', reason: 'constructor', manualCommand: 'botmux help' }, 'constructor（botmux help）'],
    ['zh', { error: 'zero_prompt_unsupported', reason: '' }, createDashboardTranslator('zh')('botDefaults.promptInjectionUnsupportedScratch')],
  ] as const)('keeps server message and raw-reason fallback (%j)', async (locale, response, expected) => {
    const { status, patchBot, saveButton } = await renderAgentSaveFailure(locale, response);
    expect(status.props.children).toContain(expected);
    expect(patchBot).not.toHaveBeenCalled();
    expect(saveButton.props.disabled).toBe(false);
  });

  it('fetchCliOptions passes ?probe=none to skip remote login probing', async () => {
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ options: [{ id: 'codex', label: 'Codex', modelChoices: ['gpt-5.2'] }], ttadkModelDefault: 'glm-5.1', ttadkModelSuggestions: [] }),
    }));
    vi.stubGlobal('fetch', fetchSpy);
    const state = await fetchCliOptions();
    expect(fetchSpy).toHaveBeenCalledExactlyOnceWith('/api/cli-options?probe=none');
    expect(state.options.map(o => o.id)).toEqual(['codex']);
  });
});

describe('SessionGroupTagRow closed tag settings', () => {
  let closedTagName: string;
  let mode: string;
  const bodies: unknown[] = [];

  beforeEach(() => {
    closedTagName = 'Closed';
    mode = 'feed-group';
    bodies.length = 0;
    vi.stubGlobal('document', { body: {}, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { closedName: string };
        bodies.push(body);
        closedTagName = body.closedName.trim();
      }
      return Response.json({ ok: true, authorized: true, tagMode: mode, tagName: 'Active', closedTagName, defaultTagName: 'Test chats' });
    }));
  });

  async function renderRow(): Promise<TestRenderer.ReactTestRenderer> {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(createElement(SessionGroupTagRow, {
        bot: { larkAppId: 'cli_tag_test' } as React.ComponentProps<typeof SessionGroupTagRow>['bot'],
      }));
    });
    activeRenderers.push(renderer);
    return renderer;
  }

  it('loads, saves and clears the configured closed tag name independently', async () => {
    const row = await renderRow();
    const input = () => row.root.findByProps({ 'data-input': 'sessionGroupClosedTagName' });
    expect(input().props.value).toBe('Closed');
    await act(async () => input().props.onChange({ currentTarget: { value: 'Archived' } }));
    await act(async () => input().props.onBlur());
    expect(bodies).toEqual([{ closedName: 'Archived' }]);
    expect(input().props.value).toBe('Archived');
    expect(row.root.findByProps({ 'data-input': 'sessionGroupTagName' }).props.value).toBe('Active');
    await act(async () => input().props.onChange({ currentTarget: { value: '' } }));
    await act(async () => input().props.onBlur());
    expect(bodies.at(-1)).toEqual({ closedName: '' });
  });

  it('closed tag input accepts 60 emoji and clamps the 61st Unicode code point', async () => {
    const row = await renderRow();
    const input = () => row.root.findByProps({ 'data-input': 'sessionGroupClosedTagName' });
    const expected = '🗂'.repeat(60);

    await act(async () => input().props.onChange({ currentTarget: { value: `${expected}🗂` } }));

    expect(input().props.value).toBe(expected);
    expect(input().props.maxLength).toBeGreaterThanOrEqual(expected.length);
    expect(Array.from(input().props.value)).toHaveLength(60);
    await act(async () => input().props.onBlur());
    expect(bodies.at(-1)).toEqual({ closedName: expected });
  });

  it.each(['off', 'chat-tag'])('does not expose unsupported closed tagging in %s mode', async value => {
    mode = value;
    const row = await renderRow();
    expect(row.root.findAllByProps({ 'data-input': 'sessionGroupClosedTagName' })).toHaveLength(0);
  });
});

describe('LarkToolBindingSection owner-fallback & TaskRoutingSection switches', () => {
  it('LarkToolBindingSection toggles owner fallback and disables it under per-person or unbound states', async () => {
    const renderLark = (bot: Partial<BotDefaultsRow>, patchBot = vi.fn()) => {
      let view!: TestRenderer.ReactTestRenderer;
      act(() => { view = TestRenderer.create(createElement(LarkToolBindingSection, { bot: { larkAppId: 'app_a', ...bot } as BotDefaultsRow, patchBot })); });
      activeRenderers.push(view);
      return view;
    };
    const toggle = (v: TestRenderer.ReactTestRenderer) => v.root.findByProps({ 'data-action': 'toggle-lark-user-owner-fallback' });
    const note = (v: TestRenderer.ReactTestRenderer) => v.root.findAll(n => n.props['data-lark-user-owner-fallback-note'] !== undefined).map(n => n.props['data-lark-user-owner-fallback-note']);

    const fetcher = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, larkUserOwnerFallback: false }) }));
    vi.stubGlobal('fetch', fetcher);
    const patchBot = vi.fn();
    const view = renderLark({}, patchBot);
    expect(toggle(view).props.checked).toBe(true);
    expect(toggle(view).props.disabled).toBe(false);
    await act(async () => { toggle(view).props.onChange({ currentTarget: { checked: false } }); });
    expect(fetcher).toHaveBeenCalledWith('/api/bots/app_a/lark-user-owner-fallback', expect.objectContaining({
      method: 'PUT', body: JSON.stringify({ enabled: false }),
    }));
    expect(patchBot).toHaveBeenCalledWith('app_a', { larkUserOwnerFallback: false });

    expect(toggle(renderLark({ larkUserOwnerFallback: false })).props.checked).toBe(false);
    for (const triggerUserAuth of [{ enabled: true, capabilities: ['lark-user' as const] }, { enabled: true, tools: ['lark-cli' as const] }]) {
      const strict = renderLark({ triggerUserAuth });
      expect(toggle(strict).props.disabled).toBe(true);
      expect(note(strict)).toEqual(['per-person']);
    }
    const unbound = renderLark({ larkToolBinding: false });
    expect(toggle(unbound).props.disabled).toBe(true);
    expect(note(unbound)).toEqual(['unbound']);
    const other = renderLark({ triggerUserAuth: { enabled: true, capabilities: ['bytecloud'] } });
    expect(toggle(other).props.disabled).toBe(false);
    expect(note(other)).toEqual([]);
  });

  it('TaskRoutingSection opts in/out while preserving profile and disables apiOnly/steward bots', async () => {
    const renderTR = (bot: Partial<BotDefaultsRow>, patchBot = vi.fn()) => {
      let view!: TestRenderer.ReactTestRenderer;
      act(() => { view = TestRenderer.create(createElement(TaskRoutingSection, { bot: { larkAppId: 'app_a', ...bot } as BotDefaultsRow, patchBot })); });
      activeRenderers.push(view);
      return view;
    };
    const toggle = (v: TestRenderer.ReactTestRenderer) => v.root.findByProps({ 'data-action': 'toggle-task-routing' });

    const saved = { enabled: true, costTier: 'low', strengths: '小修', limitations: '不做迁移' };
    const fetcher = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, taskRouting: saved }) }));
    vi.stubGlobal('fetch', fetcher);
    const patchBot = vi.fn();
    const v1 = renderTR({ taskRouting: { ...saved, enabled: false } }, patchBot);
    expect(toggle(v1).props.checked).toBe(false);
    await act(async () => { toggle(v1).props.onChange({ currentTarget: { checked: true } }); });
    expect(fetcher).toHaveBeenCalledWith('/api/bots/app_a/task-routing', expect.objectContaining({
      method: 'PUT', body: JSON.stringify({ taskRouting: saved }),
    }));
    expect(patchBot).toHaveBeenCalledWith('app_a', { taskRouting: saved });

    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, taskRouting: null }) })));
    const patchBot2 = vi.fn();
    const v2 = renderTR({ taskRouting: { enabled: true, costTier: 'high' } }, patchBot2);
    await act(async () => { toggle(v2).props.onChange({ currentTarget: { checked: false } }); });
    expect(patchBot2).toHaveBeenCalledWith('app_a', { taskRouting: null });

    for (const bot of [{ apiOnly: true }, { steward: { enabled: true } }]) {
      expect(toggle(renderTR(bot)).props.disabled).toBe(true);
    }
  });
});

describe('SharedBotSandboxAdvice, RoleSection help, & OncallProfileChip', () => {
  it('SharedBotSandboxAdvice renders accurately across browser/CLI/sandbox/wrapper/remote states', () => {
    const shared = {
      larkAppId: 'cli_demo', cliId: 'claude-code', sandboxMode: 'off',
      oncallSharedChatCount: 2, allowedUsersCount: 3,
      localSandboxApplies: true, sandboxCapable: true, sandboxNetworkPolicyPlatform: 'linux',
    } as unknown as BotDefaultsRow;
    const render = (bot: Partial<BotDefaultsRow>) =>
      renderToStaticMarkup(createElement(SharedBotSandboxAdvice, { bot: { ...shared, ...bot } as BotDefaultsRow }));

    vi.stubGlobal('process', undefined);
    expect(render({ cliId: 'codex-app', sandboxNetworkPolicyPlatform: 'linux' })).toContain('data-shared-sandbox-advice="unsupported"');
    expect(render({ cliId: 'codex-app', sandboxNetworkPolicyPlatform: 'darwin' })).toContain('data-shared-sandbox-advice="unverified"');
    expect(render({ cliId: 'claude-code' })).toContain('data-shared-sandbox-advice="verified"');
    vi.unstubAllGlobals();

    const html = render({ cliId: 'claude-code' });
    expect(html).toContain('<p><strong>⚠️ 建议开启只读工具</strong></p>');
    expect(html).toContain('<p>原因：开了 Oncall 值班模式、allowedUsers 有多人</p>');
    expect(html).toContain('<p>当前 CLI：Claude，已验证可用。</p>');
    expect(html).toMatch(/<details><summary>白名单隔离已验证可用的 CLI（Linux 实测）<\/summary><p>Claude、Codex、Antigravity、OpenCode、Pi、Oh My Pi、Grok Build、Kimi<\/p><\/details>/);
    expect(html).not.toMatch(/<details open/);

    expect(render({ oncallSharedChatCount: 0, allowedUsersCount: 1 })).toBe('');
    expect(render({ effectiveSandboxMode: 'oncall' } as Partial<BotDefaultsRow>)).toBe('');
    expect(render({ effectiveSandboxMode: 'readonly' } as Partial<BotDefaultsRow>)).toBe('');
    expect(render({ oncallSharedChatCount: 0, allowedUsersCount: 1, allowedChatGroupsCount: 2 })).toContain('原因：allowedChatGroups 授权了整群发言');

    const wrapperHtml = render({ cliId: 'claude-code', wrapperCli: 'aiden --' });
    expect(wrapperHtml).toContain('data-shared-sandbox-advice="wrapper"');
    expect(wrapperHtml).toContain('wrapper 仍在沙盒内运行');
    expect(wrapperHtml).not.toContain('跳过 wrapper');
    expect(render({ cliId: 'claude-code', cliRuntime: { id: 'r', executable: '/x' } as BotDefaultsRow['cliRuntime'] })).toContain('data-shared-sandbox-advice="unverified"');

    expect(render({ localSandboxApplies: false })).toBe('');
    expect(render({ localSandboxApplies: null })).not.toBe('');

    const blocked = render({ cliId: 'claude-code', sandboxCapable: false });
    expect(blocked).toContain('data-shared-sandbox-advice="blocked"');
    expect(blocked).toContain('当前会话后端不支持文件沙盒');
    expect(blocked).toContain('在下方选「只读工具」');
    expect(blocked).not.toContain('<details');

    for (const cliId of ['codex', 'opencode']) {
      const fallback = render({ cliId });
      expect(fallback).toContain('建议开启白名单隔离');
      expect(fallback).toContain('在下方选「白名单隔离」');
      expect(fallback).not.toContain('在下方选「只读工具」');
    }
    const unknown = render({ cliId: 'unregistered-cli' });
    expect(unknown).toContain('共享 Bot 需要隔离宿主机凭据');
    expect(unknown).not.toContain('开启：在下方选');
  });

  it('SharedBotSandboxAdvice keeps credential-risk copy, enable guidance, and verified state for group-chat reasons', () => {
    // Restores the security-copy contract merged away from
    // dashboard-shared-sandbox-advice-ui: the credential-exposure risk line and
    // the enable path must remain, and the allowedChatGroups reason leg must
    // still carry the verified CLI state attribute.
    const shared = {
      larkAppId: 'cli_demo', cliId: 'claude-code', sandboxMode: 'off',
      oncallSharedChatCount: 2, allowedUsersCount: 3,
      localSandboxApplies: true, sandboxCapable: true, sandboxNetworkPolicyPlatform: 'linux',
    } as unknown as BotDefaultsRow;
    const render = (bot: Partial<BotDefaultsRow>) =>
      renderToStaticMarkup(createElement(SharedBotSandboxAdvice, { bot: { ...shared, ...bot } as BotDefaultsRow }));

    const html = render({ cliId: 'claude-code' });
    expect(html).toContain('群成员可以通过 agent 读到本机凭证');
    expect(html).toMatch(/开启：在下方选「[^」]+」，新会话生效/);

    const groupHtml = render({ oncallSharedChatCount: 0, allowedUsersCount: 1, allowedChatGroupsCount: 2 });
    expect(groupHtml).toContain('原因：allowedChatGroups 授权了整群发言');
    expect(groupHtml).toContain('data-shared-sandbox-advice="verified"');
    expect(groupHtml).toContain('群成员可以通过 agent 读到本机凭证');
    expect(groupHtml).toMatch(/开启：在下方选「[^」]+」，新会话生效/);
  });

  it.each(['zh', 'en'] as const)('RoleSection uses distinct Feishu vs WeCom help texts (%s)', async (locale: DashboardLocale) => {
    const roleHelp = async (bot: Record<string, unknown>, kind: 'lark' | 'wecom') => {
      vi.stubGlobal('window', { localStorage: { getItem: () => null, setItem: () => {} } });
      vi.stubGlobal('document', { documentElement: { dataset: {} }, addEventListener: () => {}, removeEventListener: () => {} });
      vi.stubGlobal('fetch', async () => ({ ok: true, status: 200, json: async () => ({ profiles: [] }) }));
      ui.setLocale(locale);
      const tr = createDashboardTranslator(locale);
      const request = async () => ({ ok: true, status: 200, body: { ok: true, role: 'fake role', injectMode: 'every' } });
      const { RoleSection } = BOT_PROFILE_SHARED_PARTS;
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(createElement(
          BotProfileRequestContext.Provider, { value: request as any },
          createElement(RoleSection, { ...botProfileSectionProps(botProfileCapabilities(kind)).role, bot: bot as any, patchBot: () => {} }),
        ));
      });
      activeRenderers.push(renderer);
      const titles = renderer.root.findAll(node => typeof node.type !== 'string' && 'help' in node.props && typeof node.props.children === 'string');
      const helpOf = (labelKey: string) => {
        const matching = titles.filter(node => node.props.children === tr(labelKey));
        expect(matching, labelKey).toHaveLength(1);
        return matching[0]!.props.help as string;
      };
      return { tr, section: helpOf('botDefaults.sectionRole'), injectMode: helpOf('roles.injectModeLabel') };
    };

    const feishu = await roleHelp({ larkAppId: 'cli_fakerolehelp', teamRole: 'fake role' }, 'lark');
    expect(feishu.section).toBe(feishu.tr('botDefaults.roleHelp'));
    expect(feishu.injectMode).toBe(feishu.tr('roles.injectModeHint'));

    const wecom = await roleHelp({ larkAppId: '', provider: 'wecom', providerBotId: 'conn-fake', teamRole: 'fake role' }, 'wecom');
    expect(wecom.section).toBe(wecom.tr('botDefaults.wecom.roleHelp'));
    expect(wecom.injectMode).toBe(wecom.tr('botDefaults.wecom.roleInjectModeHint'));
    expect(wecom.section).not.toBe(wecom.tr('botDefaults.roleHelp'));
    expect(wecom.injectMode).not.toBe(wecom.tr('roles.injectModeHint'));
  });

  it('OncallProfileChip merges counts and last-enabled time into one compact chip with full detail in the tip', () => {
    const zh = createDashboardTranslator('zh');
    const en = createDashboardTranslator('en');
    const since = Date.UTC(2026, 6, 3, 8, 14, 44);
    const render = (bot: Record<string, unknown>) => {
      let r!: TestRenderer.ReactTestRenderer;
      act(() => { r = TestRenderer.create(createElement(OncallProfileChip, { bot: bot as BotDefaultsRow })); });
      activeRenderers.push(r);
      return r;
    };
    const chip = (r: TestRenderer.ReactTestRenderer) => r.root.findByProps({ 'data-oncall-profile-chip': true });
    const label = (r: TestRenderer.ReactTestRenderer) =>
      chip(r).findByProps({ className: 'bd-meta-chip-label' }).props.children as string;
    // InfoTip 触发器的 aria-label 承载完整明细（关闭的 Popup 不进测试树）。
    const tipText = (r: TestRenderer.ReactTestRenderer) =>
      String(r.root.find(n => typeof n.props.className === 'string' && n.props.className.split(' ').includes('ui-info-tip')).props['aria-label'] ?? '');

    // bound=0（新 daemon 明确报 0）+ 名单 1052：主文案让位给名单，明细里仍保留绑定 0。
    const r1 = render({ autoboundChatCount: 1052, oncallChatCount: 0 });
    expect(label(r1)).toBe(zh('botDefaults.oncallChipAuto', { count: 1052 }));
    expect(tipText(r1)).toBe([
      zh('botDefaults.oncallTipBound', { count: 0 }),
      zh('botDefaults.oncallTipAuto', { count: 1052 }),
      zh('botDefaults.autoboundHelp'),
    ].join('\n'));

    // 有当前绑定数时主文案只说「值班 N 群」，两段长文案收进 tip。
    const r2 = render({ autoboundChatCount: 3, oncallChatCount: 2 });
    expect(label(r2)).toBe(zh('botDefaults.oncallChipBound', { count: 2 }));
    expect(tipText(r2)).toContain(zh('botDefaults.oncallTipBound', { count: 2 }));
    expect(tipText(r2)).toContain(zh('botDefaults.oncallTipAuto', { count: 3 }));

    // 旧 daemon 不报 oncallChatCount（null/undefined）：主文案用名单，tip 省略绑定行。
    for (const oncallChatCount of [null, undefined]) {
      const r = render({ autoboundChatCount: 7, oncallChatCount });
      expect(label(r)).toBe(zh('botDefaults.oncallChipAuto', { count: 7 }));
      expect(tipText(r)).not.toContain('oncallTipBound');
      expect(tipText(r)).not.toContain(zh('botDefaults.oncallTipBound', { count: 0 }));
    }

    // 只有当前绑定数：主文案 + 绑定明细，不出现名单行/帮助。
    const manualOnly = render({ autoboundChatCount: 0, oncallChatCount: 25 });
    expect(label(manualOnly)).toBe(zh('botDefaults.oncallChipBound', { count: 25 }));
    expect(tipText(manualOnly)).toBe(zh('botDefaults.oncallTipBound', { count: 25 }));

    // 仅 since>0、两计数皆无（旧 daemon 不报绑定数）：显示「自动值班已启用」，
    // tip 只给带歧义消除前缀的启用时间。
    const sinceOnly = render({ autoboundChatCount: 0, oncallChatCount: null, defaultOncall: { enabled: true, since } });
    expect(label(sinceOnly)).toBe(zh('botDefaults.oncallChipEnabled'));
    expect(tipText(sinceOnly)).toBe(zh('botDefaults.oncallTipSince', { time: fmtSince(since) }));

    // since 在关闭 oncall 后仍保留（开关往返会保留上次启用时间）：enabled=false
    // 时不能声称「已启用」，主文案改为「值班已关闭」，tip 仍保留上次启用时间。
    const sinceDisabled = render({ autoboundChatCount: 0, oncallChatCount: null, defaultOncall: { enabled: false, since } });
    expect(label(sinceDisabled)).toBe(zh('botDefaults.oncallChipOff'));
    expect(label(sinceDisabled)).not.toBe(zh('botDefaults.oncallChipEnabled'));
    expect(tipText(sinceDisabled)).toBe(zh('botDefaults.oncallTipSince', { time: fmtSince(since) }));

    // 没有任何可展示信息时不渲染胶囊。
    expect(render({ autoboundChatCount: 0, oncallChatCount: 0 }).toJSON()).toBeNull();
    expect(render({ autoboundChatCount: 0, oncallChatCount: null }).toJSON()).toBeNull();
    expect(render({}).toJSON()).toBeNull();

    const storage = new Map<string, string>();
    vi.stubGlobal('window', { localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) } });
    vi.stubGlobal('document', { documentElement: { lang: '', dataset: {} } });
    act(() => { ui.setLocale('en'); });
    const rEn = render({ autoboundChatCount: 1052, oncallChatCount: 0, defaultOncall: { since } });
    const enText = `${label(rEn)}\n${tipText(rEn)}`;
    expect(enText).toContain(en('botDefaults.oncallChipAuto', { count: 1052 }));
    expect(enText).toContain(en('botDefaults.oncallTipBound', { count: 0 }));
    expect(enText).toContain(en('botDefaults.oncallTipAuto', { count: 1052 }));
    expect(enText).toContain(en('botDefaults.oncallTipSince', { time: fmtSince(since) }));
    expect(enText).not.toMatch(/[一-鿿]/);
  });

  it('HostedTransportChip renders the compact hosted/pending capsule and gates the action', () => {
    const zh = createDashboardTranslator('zh');
    const render = (bot: Record<string, unknown>, onRevertDirect?: () => void) => {
      let r!: TestRenderer.ReactTestRenderer;
      act(() => { r = TestRenderer.create(createElement(HostedTransportChip, { bot: bot as BotDefaultsRow, onRevertDirect })); });
      activeRenderers.push(r);
      return r;
    };
    const action = (r: TestRenderer.ReactTestRenderer) =>
      r.root.findAllByProps({ 'data-action': 'open-revert-direct' });
    const tipLabel = (r: TestRenderer.ReactTestRenderer) =>
      String(r.root.find(n => typeof n.props.className === 'string' && n.props.className.split(' ').includes('ui-info-tip')).props['aria-label'] ?? '');

    const hosted = render({ transportMode: 'hosted' }, () => {});
    expect(hosted.root.findByProps({ 'data-hosted-transport': 'hosted' })).toBeDefined();
    expect(hosted.root.findByProps({ className: 'bd-meta-chip-label' }).props.children).toBe(zh('revertDirect.hostedChip'));
    expect(action(hosted)).toHaveLength(1);
    expect(action(hosted)[0]!.props.children).toBe(zh('revertDirect.chipRevert'));
    // 说明文字也要进无障碍名，不能只剩标题。
    expect(tipLabel(hosted)).toContain(zh('revertDirect.hostedTitle'));
    expect(tipLabel(hosted)).toContain(zh('revertDirect.hostedDescription'));

    const pending = render({ transportMode: 'direct', revertDirectPending: true }, () => {});
    expect(pending.root.findByProps({ 'data-hosted-transport': 'pending' })).toBeDefined();
    expect(pending.root.findByProps({ className: 'bd-meta-chip-label' }).props.children).toBe(zh('revertDirect.pendingChip'));
    expect(action(pending)[0]!.props.children).toBe(zh('revertDirect.chipResume'));

    // 无 host 权限：只读状态胶囊仍在，但不渲染动作按钮。
    const readOnly = render({ transportMode: 'hosted' });
    expect(readOnly.root.findByProps({ 'data-hosted-transport': 'hosted' })).toBeDefined();
    expect(action(readOnly)).toHaveLength(0);

    // 直连且无 pending：不渲染。
    expect(render({ transportMode: 'direct' }, () => {}).toJSON()).toBeNull();
  });

  it('CardBehaviorSection shows and saves costDisplay for Feishu bots and hides it when supportedFields narrows to WeCom', async () => {
    const putCardPref = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }));
    let feishuRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      feishuRenderer = TestRenderer.create(createElement(CardBehaviorSection, {
        bot: { larkAppId: 'cli_feishu_cost', usageSupported: true, costDisplay: 'off', costDisplaySupported: true } as any,
        putCardPref: putCardPref as any,
      }));
    });
    activeRenderers.push(feishuRenderer);
    const dropdown = feishuRenderer.root.findAll(n => n.props.dataInput === 'costDisplay')[0];
    expect(dropdown).toBeDefined();
    expect(dropdown!.props.value).toBe('off');
    await act(async () => { dropdown!.props.onChange('usd'); });
    expect(putCardPref).toHaveBeenCalledWith({ costDisplay: 'usd' });

    let wecomRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      wecomRenderer = TestRenderer.create(createElement(CardBehaviorSection, {
        bot: { larkAppId: '', provider: 'wecom', providerBotId: 'wc_cost', usageSupported: true } as any,
        supportedFields: ['usageDisplay'],
        putCardPref: putCardPref as any,
      }));
    });
    activeRenderers.push(wecomRenderer);
    expect(wecomRenderer.root.findAll(n => n.props.dataInput === 'usageDisplay')).toHaveLength(1);
    expect(wecomRenderer.root.findAll(n => n.props.dataInput === 'costDisplay')).toHaveLength(0);
  });

  it('shows costDisplay for remote-runner even without native usage support, and hides it when the daemon omits the capability (version skew)', async () => {
    const putCardPref = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }));

    // remote-runner: usageSupported=false hides usageDisplay, but cost is still computed → standalone cost row
    let remoteRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      remoteRenderer = TestRenderer.create(createElement(CardBehaviorSection, {
        bot: { larkAppId: 'cli_remote_cost', cliId: 'remote-runner', usageSupported: false, costDisplay: 'usd', costDisplaySupported: true } as any,
        putCardPref: putCardPref as any,
      }));
    });
    activeRenderers.push(remoteRenderer);
    expect(remoteRenderer.root.findAll(n => n.props.dataInput === 'usageDisplay')).toHaveLength(0);
    const remoteCost = remoteRenderer.root.findAll(n => n.props.dataInput === 'costDisplay');
    expect(remoteCost).toHaveLength(1);
    expect(remoteCost[0].props.value).toBe('usd');

    // Old daemon in the "restart later" window: new bundle but payload lacks costDisplaySupported.
    // The control must not appear (saving would 400 on the old daemon).
    let oldDaemonRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      oldDaemonRenderer = TestRenderer.create(createElement(CardBehaviorSection, {
        bot: { larkAppId: 'cli_old_daemon', usageSupported: true, costDisplay: 'off' } as any,
        putCardPref: putCardPref as any,
      }));
    });
    activeRenderers.push(oldDaemonRenderer);
    expect(oldDaemonRenderer.root.findAll(n => n.props.dataInput === 'costDisplay')).toHaveLength(0);
  });
});

describe('DocCommentEditSection', () => {
  it('renders all 4 options, saves selection to /doc-comment-edit-policy, and rolls back on failure', async () => {
    let failNext = false;
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      if (failNext) {
        return { ok: false, status: 500, text: async () => JSON.stringify({ ok: false, error: 'boom' }) };
      }
      const parsed = JSON.parse(String(init?.body ?? '{}'));
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, docCommentEditPolicy: parsed.docCommentEditPolicy }) };
    });
    vi.stubGlobal('fetch', fetcher);
    const patchBot = vi.fn();

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(createElement(DocCommentEditSection, {
        bot: { larkAppId: 'app_doc' } as BotDefaultsRow,
        patchBot,
      }));
    });
    activeRenderers.push(renderer);

    const radio = (opt: string) => renderer.root.findByProps({ 'data-action': `doc-comment-edit-policy-${opt}` });
    expect(radio('owner').props['aria-checked']).toBe(true);
    expect(radio('allowed-users').props['aria-checked']).toBe(false);
    expect(radio('doc-editors').props['aria-checked']).toBe(false);
    expect(radio('always').props['aria-checked']).toBe(false);

    await act(async () => { radio('doc-editors').props.onClick(); });
    expect(patchBot).toHaveBeenCalledWith('app_doc', { docCommentEditPolicy: 'doc-editors' });
    expect(fetcher).toHaveBeenCalledWith('/api/bots/app_doc/doc-comment-edit-policy', expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ docCommentEditPolicy: 'doc-editors' }),
    }));

    // Failed save rolls back to previous value.
    failNext = true;
    patchBot.mockClear();
    await act(async () => { radio('always').props.onClick(); });
    expect(patchBot).toHaveBeenNthCalledWith(1, 'app_doc', { docCommentEditPolicy: 'always' });
    expect(patchBot).toHaveBeenNthCalledWith(2, 'app_doc', { docCommentEditPolicy: 'owner' });
  });

  it('toggles docCommentNotifyOwner via /doc-comment-notify-owner and rolls back on failure', async () => {
    let failNext = false;
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      if (failNext) {
        return { ok: false, status: 500, text: async () => JSON.stringify({ ok: false, error: 'boom' }) };
      }
      const parsed = JSON.parse(String(init?.body ?? '{}'));
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, docCommentNotifyOwner: parsed.enabled }) };
    });
    vi.stubGlobal('fetch', fetcher);
    const patchBot = vi.fn();

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(createElement(DocCommentEditSection, {
        bot: { larkAppId: 'app_doc_notify' } as BotDefaultsRow,
        patchBot,
      }));
    });
    activeRenderers.push(renderer);

    const toggle = () => renderer.root.findByProps({ 'data-action': 'toggle-doc-comment-notify-owner' });
    expect(toggle().props.checked).toBe(true);

    await act(async () => { toggle().props.onChange({ currentTarget: { checked: false } }); });
    expect(patchBot).toHaveBeenCalledWith('app_doc_notify', { docCommentNotifyOwner: false });
    expect(fetcher).toHaveBeenCalledWith('/api/bots/app_doc_notify/doc-comment-notify-owner', expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ enabled: false }),
    }));

    failNext = true;
    patchBot.mockClear();
    await act(async () => { toggle().props.onChange({ currentTarget: { checked: false } }); });
    expect(patchBot).toHaveBeenNthCalledWith(1, 'app_doc_notify', { docCommentNotifyOwner: false });
    expect(patchBot).toHaveBeenNthCalledWith(2, 'app_doc_notify', { docCommentNotifyOwner: true });
  });
});
