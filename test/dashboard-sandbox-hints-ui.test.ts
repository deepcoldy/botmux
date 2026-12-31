/**
 * Dashboard 文件沙盒相关的提示与确认：
 *   - Bot 配置页切到白名单隔离 / scratch 先弹确认，取消不保存；切回关闭不弹
 *   - 零注入不支持时按具体原因给出说明
 *   - 开了沙盒的 bot 在「动态单卡」旁提示不生效
 *   - 独立 CODEX_HOME 的 config.toml：亮出路径，「从宿主重新同步」先确认再 POST
 *   - 会话行：冻结沙盒与当前配置不一致时出徽标
 *   - Skill 更新成功后提示运行中的会话需 /restart
 */
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const confirmMock = vi.fn<(options: { title: string; message: string }) => Promise<boolean>>();
vi.mock('../src/dashboard/web/confirm-modal.js', () => ({
  confirm: (options: any) => confirmMock(options),
  promptText: () => Promise.resolve(null),
  ConfirmModalRoot: () => null,
}));

import {
  BotOverviewPanel,
  CardBehaviorSection,
  CodexIsolatedConfigInfo,
  PromptInjectionSection,
  SandboxSection,
  sandboxSelectionOverride,
} from '../src/dashboard/web/bot-defaults-page.js';
import { GuestToolPolicySection } from '../src/dashboard/web/guest-tool-policy-section.js';
import type { BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';
import { SandboxDriftChip } from '../src/dashboard/web/session-sandbox-drift-chip.js';
import { runSkillUpdate } from '../src/dashboard/web/skills-page.js';
import { t } from '../src/dashboard/web/ui.js';
import { GUEST_TOOL_POLICIES } from '../src/core/guest-tool-policy.js';
import { DEFAULT_READ_ONLY_TOOLS, READ_ONLY_TOOL_KEYS } from '../src/core/read-only-tool-options.js';
import { botDefaultsPayload, sparseOverridesFromRawBotConfig } from '../src/dashboard/bot-payload.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

type FetchCall = { url: string; method: string; body?: string };
let calls: FetchCall[];
let responder: (call: FetchCall) => { status?: number; body: unknown };

beforeEach(() => {
  calls = [];
  responder = () => ({ body: { ok: true } });
  confirmMock.mockReset();
  vi.stubGlobal('fetch', vi.fn(async (url: any, init?: RequestInit) => {
    const call = { url: String(url), method: init?.method ?? 'GET', body: init?.body as string | undefined };
    calls.push(call);
    const { status = 200, body } = responder(call);
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

const mounted: TestRenderer.ReactTestRenderer[] = [];
afterEach(() => {
  act(() => { for (const view of mounted.splice(0)) view.unmount(); });
});
function mount(element: React.ReactElement): TestRenderer.ReactTestRenderer {
  let view!: TestRenderer.ReactTestRenderer;
  act(() => { view = TestRenderer.create(element); });
  mounted.push(view);
  return view;
}
const bot = (over: Partial<BotDefaultsRow>): BotDefaultsRow => ({ larkAppId: 'app_a', ...over } as BotDefaultsRow);
const sandboxPuts = () => calls.filter(c => c.method === 'PUT' && c.url === '/api/bots/app_a/sandbox');
const guestPolicyPuts = () => calls.filter(c => c.method === 'PUT' && c.url === '/api/bots/app_a/guest-tool-policy');

describe('SandboxSection — says when the selection is not what new sessions run', () => {
  const overrideNote = (view: TestRenderer.ReactTestRenderer) =>
    view.root.findAll(n => typeof n.type === 'string' && n.props['data-sandbox-override'] !== undefined);
  const overrideReasons = (view: TestRenderer.ReactTestRenderer) =>
    view.root.findAll(n => typeof n.type === 'string' && typeof n.props['data-sandbox-override-reason'] === 'string')
      .map(n => n.props['data-sandbox-override-reason']);
  const clearButtons = (view: TestRenderer.ReactTestRenderer) =>
    view.root.findAll(n => typeof n.type === 'string' && n.props['data-action'] === 'clear-legacy-read-isolation');

  it('legacy readIsolation keeps "off" confined: the page says so and offers to clear it', async () => {
    const patchBot = vi.fn();
    responder = () => ({ body: { ok: true, readIsolation: false } });
    const view = mount(React.createElement(SandboxSection, { bot: bot({ sandboxMode: 'off', readIsolation: true }), patchBot }));
    expect(overrideReasons(view)).toEqual(['readIsolation']);
    await act(async () => { await view.root.findByProps({ 'data-action': 'clear-legacy-read-isolation' }).props.onClick(); });
    expect(calls.filter(c => c.method === 'PUT').map(c => [c.url, c.body])).toEqual([
      ['/api/bots/app_a/read-isolation', JSON.stringify({ enabled: false })],
    ]);
    // 清除 legacy readIsolation 后同时丢弃 daemon 旧计算值，让摘要回落到 env/配置解析，
    // 避免行内残留 effectiveSandboxMode='oncall' 继续显示已不生效的隔离态。
    expect(patchBot).toHaveBeenCalledWith('app_a', { readIsolation: false, effectiveSandboxMode: null });
  });

  it('a daemon-wide BOTMUX_SANDBOX force is named; no note when it matches the selection', () => {
    const forced = mount(React.createElement(SandboxSection, { bot: bot({ sandboxMode: 'off', sandboxEnvForce: 'oncall' }), patchBot: vi.fn() }));
    expect(overrideReasons(forced)).toEqual(['env']);
    const same = mount(React.createElement(SandboxSection, { bot: bot({ sandboxMode: 'oncall', sandboxEnvForce: 'oncall' }), patchBot: vi.fn() }));
    expect(overrideNote(same)).toEqual([]);
  });

  it('no note for a plain off/oncall bot, nor for oncall + readIsolation (same effect)', () => {
    for (const row of [bot({ sandboxMode: 'off' }), bot({ sandboxMode: 'oncall', readIsolation: true })]) {
      expect(overrideNote(mount(React.createElement(SandboxSection, { bot: row, patchBot: vi.fn() })))).toEqual([]);
    }
  });

  it('remote backends (localSandboxApplies=false) never show a force/legacy override — worker exempts the whole resolution', () => {
    // remote-runner / provably-remote mojo run no local CLI; BOTMUX_SANDBOX is
    // bypassed there and the page must not claim the selection does not apply.
    for (const row of [
      bot({ sandboxMode: 'off', sandboxEnvForce: 'oncall', localSandboxApplies: false }),
      bot({ sandboxMode: 'off', readIsolation: true, localSandboxApplies: false }),
      bot({ sandboxMode: 'scratch', sandboxEnvForce: 'scratch', readIsolation: true, localSandboxApplies: false }),
    ]) {
      expect(overrideNote(mount(React.createElement(SandboxSection, { bot: row, patchBot: vi.fn() })))).toEqual([]);
    }
  });

  it('old daemons sending localSandboxApplies=null keep the historical local-backend behaviour', () => {
    const view = mount(React.createElement(SandboxSection, {
      bot: bot({ sandboxMode: 'off', sandboxEnvForce: 'oncall', localSandboxApplies: null }), patchBot: vi.fn(),
    }));
    expect(overrideReasons(view)).toEqual(['env']);
  });

  it('BOTMUX_SANDBOX=scratch + legacy readIsolation, scratch selected: warns new sessions refuse to START (no force-mismatch line) and clears', async () => {
    responder = () => ({ body: { ok: true, readIsolation: false } });
    const view = mount(React.createElement(SandboxSection, {
      bot: bot({ sandboxMode: 'scratch', sandboxEnvForce: 'scratch', readIsolation: true }), patchBot: vi.fn(),
    }));
    expect(overrideReasons(view)).toEqual(['combo']);
    expect(clearButtons(view)).toHaveLength(1);
    await act(async () => { await clearButtons(view)[0].props.onClick(); });
    expect(calls.filter(c => c.method === 'PUT').map(c => c.url)).toEqual(['/api/bots/app_a/read-isolation']);
  });

  it('env=scratch + readIsolation, off selected: shows the force line and the fatal combo, one clear button', () => {
    const view = mount(React.createElement(SandboxSection, {
      bot: bot({ sandboxMode: 'off', sandboxEnvForce: 'scratch', readIsolation: true }), patchBot: vi.fn(),
    }));
    expect(overrideReasons(view)).toEqual(['env', 'combo']);
    expect(clearButtons(view)).toHaveLength(1);
  });

  it('env=oncall + readIsolation: force line only — clearing the legacy flag would change nothing while the env wins', () => {
    const view = mount(React.createElement(SandboxSection, {
      bot: bot({ sandboxMode: 'off', sandboxEnvForce: 'oncall', readIsolation: true }), patchBot: vi.fn(),
    }));
    expect(overrideReasons(view)).toEqual(['env']);
    expect(clearButtons(view)).toEqual([]);
  });
});

describe('sandboxSelectionOverride (pure resolver)', () => {
  const resolve = (over: Partial<BotDefaultsRow>, selected: 'off' | 'oncall' | 'scratch') =>
    sandboxSelectionOverride(bot(over), selected);

  it('localSandboxApplies=false silences every override (incl. the scratch combo); null keeps old behaviour', () => {
    expect(resolve({ sandboxEnvForce: 'oncall', localSandboxApplies: false }, 'off')).toBeNull();
    expect(resolve({ readIsolation: true, localSandboxApplies: false }, 'off')).toBeNull();
    expect(resolve({ sandboxEnvForce: 'scratch', readIsolation: true, localSandboxApplies: false }, 'scratch')).toBeNull();
    expect(resolve({ sandboxEnvForce: 'oncall', localSandboxApplies: null }, 'off')).toEqual({ envMode: 'oncall' });
  });

  it('env force shows only when it differs from the selection', () => {
    expect(resolve({ sandboxEnvForce: 'oncall' }, 'off')).toEqual({ envMode: 'oncall' });
    expect(resolve({ sandboxEnvForce: 'scratch' }, 'oncall')).toEqual({ envMode: 'scratch' });
    expect(resolve({ sandboxEnvForce: 'oncall' }, 'oncall')).toBeNull();
    expect(resolve({ sandboxEnvForce: 'scratch' }, 'scratch')).toBeNull();
  });

  it('legacy readIsolation is offered without an env force and hidden under oncall', () => {
    expect(resolve({ readIsolation: true }, 'off')).toEqual({ legacyReadIsolation: true });
    expect(resolve({ readIsolation: true }, 'scratch')).toEqual({ legacyReadIsolation: true });
    expect(resolve({ readIsolation: true }, 'oncall')).toBeNull();
    expect(resolve({}, 'off')).toBeNull();
  });

  it('env=oncall does not offer the useless clear; env=scratch × readIsolation is the start-refusing combo', () => {
    expect(resolve({ sandboxEnvForce: 'oncall', readIsolation: true }, 'off')).toEqual({ envMode: 'oncall' });
    expect(resolve({ sandboxEnvForce: 'scratch', readIsolation: true }, 'scratch')).toEqual({ rejectsCombo: true });
    expect(resolve({ sandboxEnvForce: 'scratch', readIsolation: true }, 'off'))
      .toEqual({ envMode: 'scratch', rejectsCombo: true });
  });
});

describe('SandboxSection — confirm before switching the sandbox on', () => {
  async function click(view: TestRenderer.ReactTestRenderer, action: string): Promise<void> {
    await act(async () => { await view.root.findByProps({ 'data-action': action }).props.onClick(); });
  }

  it.each(['oncall', 'scratch'] as const)('cancelling the %s confirm saves nothing and keeps the old mode', async (mode) => {
    confirmMock.mockResolvedValue(false);
    const patchBot = vi.fn();
    const view = mount(React.createElement(SandboxSection, { bot: bot({ sandboxMode: 'off', scratchSupported: true }), patchBot }));
    await click(view, `sandbox-mode-${mode}`);
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(sandboxPuts()).toEqual([]);
    expect(patchBot).not.toHaveBeenCalled();
    expect(view.root.findByProps({ 'data-action': 'sandbox-mode-off' }).props['aria-pressed']).toBe(true);
  });

  it.each(['oncall', 'scratch'] as const)('confirming %s saves exactly that mode', async (mode) => {
    confirmMock.mockResolvedValue(true);
    responder = () => ({ body: { ok: true, sandbox: true, mode } });
    const patchBot = vi.fn();
    const view = mount(React.createElement(SandboxSection, { bot: bot({ sandboxMode: 'off', scratchSupported: true }), patchBot }));
    await click(view, `sandbox-mode-${mode}`);
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(sandboxPuts()).toHaveLength(1);
    expect(JSON.parse(sandboxPuts()[0]!.body!)).toMatchObject({ mode });
    expect(patchBot).toHaveBeenCalledWith('app_a', expect.objectContaining({ sandboxMode: mode }));
  });

  it('the oncall and scratch dialogs explain different things', async () => {
    confirmMock.mockResolvedValue(false);
    const view = mount(React.createElement(SandboxSection, { bot: bot({ sandboxMode: 'off', scratchSupported: true }), patchBot: vi.fn() }));
    await click(view, 'sandbox-mode-oncall');
    await click(view, 'sandbox-mode-scratch');
    const [oncall, scratch] = confirmMock.mock.calls.map(([options]) => options);
    expect(oncall!.message).not.toBe(scratch!.message);
    expect(oncall!.title).not.toBe(scratch!.title);
  });

  it('switching off saves immediately without a dialog', async () => {
    const view = mount(React.createElement(SandboxSection, { bot: bot({ sandboxMode: 'oncall' }), patchBot: vi.fn() }));
    await click(view, 'sandbox-mode-off');
    expect(confirmMock).not.toHaveBeenCalled();
    expect(JSON.parse(sandboxPuts()[0]!.body!)).toEqual({ mode: 'off' });
  });

  it.each(['legacy-sandbox', 'legacy-substitute'] as const)('confirms when readonly sandbox is removed through file-sandbox entry (%s)', async source => {
    const legacy = bot({
      sandboxMode: 'readonly',
      guestToolPolicy: { mode: 'readonly', source },
    });
    confirmMock.mockResolvedValue(false);
    const cancelled = mount(React.createElement(SandboxSection, { bot: legacy, patchBot: vi.fn() }));
    await click(cancelled, 'sandbox-mode-off');
    expect(confirmMock).toHaveBeenCalledOnce();
    expect(confirmMock.mock.calls[0]![0].message).toContain('只读');
    expect(sandboxPuts()).toEqual([]);

    confirmMock.mockResolvedValue(true);
    responder = () => ({ body: {
      ok: true, sandbox: false, mode: 'off',
      guestToolPolicy: { mode: 'off', source: 'default' },
    } });
    const confirmed = mount(React.createElement(SandboxSection, { bot: legacy, patchBot: vi.fn() }));
    await click(confirmed, 'sandbox-mode-off');
    expect(JSON.parse(sandboxPuts()[0]!.body!)).toEqual({ mode: 'off', confirmAccessExpansion: true });
  });

  it('overview sandbox switch opens the guest policy editor for legacy readonly', async () => {
    const onLocate = vi.fn();
    const view = mount(React.createElement(BotOverviewPanel, {
      bot: bot({ sandboxMode: 'readonly', guestToolPolicy: { mode: 'readonly', source: 'legacy-sandbox' } }),
      cliLabel: 'Claude Code', active: true, supportsOncall: true, patchBot: vi.fn(),
      putCardPref: vi.fn(async () => ({ ok: true })), onTabChange: vi.fn(), onLocate,
    }));
    const cell = view.root.findByProps({ 'data-bd-cap': 'sandbox' });
    const toggle = cell.findAllByType('button').find(node => node.props.role === 'switch')!;
    await act(async () => { await toggle.props.onClick(); });
    expect(onLocate).toHaveBeenCalledWith('guest-tool-policy');
    expect(sandboxPuts()).toHaveLength(0);
  });

  it('a zero-injection rejection of scratch shows the existing scratch zero-injection note', async () => {
    confirmMock.mockResolvedValue(true);
    responder = () => ({ status: 400, body: { ok: false, error: 'zero_prompt_unsupported' } });
    const view = mount(React.createElement(SandboxSection, {
      bot: bot({ cliId: 'cursor', promptInjection: 'none', sandboxMode: 'off', scratchSupported: true }), patchBot: vi.fn(),
    }));
    await click(view, 'sandbox-mode-scratch');
    expect(view.root.findByProps({ 'data-sandbox-status': '' }).children.join(''))
      .toBe(`✗ ${t('botDefaults.promptInjectionUnsupportedScratch')}`);
    expect(view.root.findByProps({ 'data-action': 'sandbox-mode-off' }).props['aria-pressed']).toBe(true);
  });

  it('re-picking the current mode or changing scratch storage does not ask again', async () => {
    const view = mount(React.createElement(SandboxSection, { bot: bot({ sandboxMode: 'scratch', scratchSupported: true }), patchBot: vi.fn() }));
    await click(view, 'sandbox-mode-scratch');
    await click(view, 'scratch-storage-disk');
    expect(confirmMock).not.toHaveBeenCalled();
    expect(sandboxPuts()).toHaveLength(2);
  });
});

describe('GuestToolPolicySection — unified visitor tool permissions', () => {
  async function click(view: TestRenderer.ReactTestRenderer, action: string): Promise<void> {
    await act(async () => { await view.root.findByProps({ 'data-action': action }).props.onClick(); });
  }
  async function setTool(view: TestRenderer.ReactTestRenderer, key: string, checked: boolean): Promise<void> {
    await act(async () => {
      await view.root.findByProps({ 'data-readonly-tool': key }).props.onChange({ currentTarget: { checked } });
    });
  }
  const options = (view: TestRenderer.ReactTestRenderer) => Object.fromEntries(
    READ_ONLY_TOOL_KEYS.map(key => [key, view.root.findByProps({ 'data-readonly-tool': key }).props.checked]),
  );
  const policy = (mode: 'off' | 'guarded' | 'readonly', source: 'configured' | 'legacy-sandbox' = 'configured') => ({ mode, source });

  it('offers every policy and keeps readonly out of the file sandbox', async () => {
    const sandbox = mount(React.createElement(SandboxSection, { bot: bot({ sandboxMode: 'off' }), patchBot: vi.fn() }));
    expect(sandbox.root.findAllByProps({ 'data-action': 'sandbox-mode-readonly' })).toHaveLength(0);
    expect(sandbox.root.findAll(node => String(node.props['data-action']).startsWith('sandbox-mode-'))).toHaveLength(3);

    responder = call => {
      const body = JSON.parse(call.body!);
      return { body: { ok: true, sandbox: true, sandboxMode: 'readonly', guestToolPolicy: policy('readonly'), readOnlyTools: body.readOnlyTools } };
    };
    const patchBot = vi.fn();
    const view = mount(React.createElement(GuestToolPolicySection, {
      bot: bot({ cliId: 'claude-code', sandboxMode: 'off', guestToolPolicy: policy('off') }), patchBot,
    }));
    expect(view.root.findAll(node => String(node.props['data-action']).startsWith('guest-tool-policy-')).map(node => node.props['data-action']))
      .toEqual(GUEST_TOOL_POLICIES.map(mode => `guest-tool-policy-${mode}`));
    await click(view, 'guest-tool-policy-readonly');
    expect(JSON.parse(guestPolicyPuts()[0]!.body!)).toEqual({ mode: 'readonly', readOnlyTools: DEFAULT_READ_ONLY_TOOLS });
    expect(options(view)).toEqual(DEFAULT_READ_ONLY_TOOLS);
    expect(view.root.findAllByProps({ 'data-readonly-support': 'full' })).toHaveLength(1);
    expect(confirmMock).not.toHaveBeenCalled();
    expect(patchBot).toHaveBeenCalledWith('app_a', expect.objectContaining({
      sandboxMode: 'readonly', guestToolPolicy: policy('readonly'), readOnlyTools: DEFAULT_READ_ONLY_TOOLS,
    }));
  });

  it('offers approvals for any local CLI and says how they are enforced', async () => {
    const disabled = (view: TestRenderer.ReactTestRenderer) => GUEST_TOOL_POLICIES
      .filter(mode => view.root.findByProps({ 'data-action': `guest-tool-policy-${mode}` }).props.disabled);
    const show = (row: Partial<BotDefaultsRow>) => mount(React.createElement(GuestToolPolicySection, {
      bot: bot({ sandboxMode: 'off', guestToolPolicy: policy('guarded'), ...row }), patchBot: vi.fn(),
    }));
    const support = (view: TestRenderer.ReactTestRenderer) =>
      view.root.findAll(node => typeof node.type === 'string' && node.props['data-guest-guard-support'] !== undefined)
        .map(node => node.props['data-guest-guard-support']);
    expect(support(show({ cliId: 'claude-code' }))).toEqual(['hook']);
    expect(disabled(show({ cliId: 'claude-code' }))).toEqual([]);
    expect(support(show({ cliId: 'claude-code', wrapperCli: 'wrap claude' }))).toEqual(['sandbox']);
    expect(support(show({ cliId: 'kimi' }))).toEqual(['sandbox']);
    // Only what cannot work at all is out of reach, and the page says why.
    const remote = show({ cliId: 'claude-code', backendType: 'remote-runner', guestToolPolicy: policy('off') });
    expect(disabled(remote)).toEqual(['guarded']);
    expect(support(remote)).toEqual(['remote_backend']);
    await click(remote, 'guest-tool-policy-guarded');
    expect(guestPolicyPuts()).toHaveLength(0);
    // The daemon knows more about the launch than the row does.
    expect(support(show({ cliId: 'codex', guestGuard: { ok: false, reason: 'shared_server' } }))).toEqual(['shared_server']);
  });

  it('asks for consent only when a switch gives visitors more', async () => {
    responder = call => ({ body: { ok: true, sandbox: false, sandboxMode: 'off', guestToolPolicy: policy(JSON.parse(call.body!).mode) } });
    const from = (mode: 'off' | 'guarded' | 'readonly') => mount(React.createElement(GuestToolPolicySection, {
      bot: bot({ cliId: 'claude-code', sandboxMode: 'oncall', guestToolPolicy: policy(mode) }), patchBot: vi.fn(),
    }));
    await click(from('off'), 'guest-tool-policy-guarded');
    expect(confirmMock).not.toHaveBeenCalled();
    expect(JSON.parse(guestPolicyPuts()[0]!.body!)).toEqual({ mode: 'guarded' });
    confirmMock.mockResolvedValue(true);
    await click(from('readonly'), 'guest-tool-policy-guarded');
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(guestPolicyPuts()[1]!.body!)).toEqual({ mode: 'guarded', confirmAccessExpansion: true });
  });

  it('sends an explicit all-off preset without reviving defaults or asking for mode consent', async () => {
    responder = call => {
      const body = JSON.parse(call.body!);
      return { body: { ok: true, sandbox: true, sandboxMode: 'readonly', guestToolPolicy: policy('readonly'), readOnlyTools: body.readOnlyTools } };
    };
    const view = mount(React.createElement(GuestToolPolicySection, {
      bot: bot({ cliId: 'claude-code', sandboxMode: 'readonly', guestToolPolicy: policy('readonly') }), patchBot: vi.fn(),
    }));
    for (const key of READ_ONLY_TOOL_KEYS) await setTool(view, key, false);
    const allOff = Object.fromEntries(READ_ONLY_TOOL_KEYS.map(key => [key, false]));
    expect(JSON.parse(guestPolicyPuts().at(-1)!.body!)).toEqual({ mode: 'readonly', readOnlyTools: allOff });
    expect(options(view)).toEqual(allOff);
    expect(confirmMock).not.toHaveBeenCalled();
  });

  it('rolls back both a failed mode selection and a failed checkbox mutation', async () => {
    responder = () => ({ status: 400, body: { ok: false, error: 'readonly_failed' } });
    const patchBot = vi.fn();
    const off = mount(React.createElement(GuestToolPolicySection, {
      bot: bot({ cliId: 'claude-code', sandboxMode: 'off', guestToolPolicy: policy('off') }), patchBot,
    }));
    await click(off, 'guest-tool-policy-readonly');
    expect(off.root.findByProps({ 'data-action': 'guest-tool-policy-off' }).props['aria-pressed']).toBe(true);
    expect(off.root.findAllByProps({ 'data-readonly-tools': true })).toHaveLength(0);

    const selected = mount(React.createElement(GuestToolPolicySection, {
      bot: bot({ cliId: 'claude-code', sandboxMode: 'readonly', guestToolPolicy: policy('readonly') }), patchBot,
    }));
    await setTool(selected, 'webRead', false);
    expect(options(selected)).toEqual(DEFAULT_READ_ONLY_TOOLS);
    expect(patchBot).not.toHaveBeenCalled();
  });

  it('requires confirmation before turning a legacy readonly restriction off', async () => {
    confirmMock.mockResolvedValue(false);
    const view = mount(React.createElement(GuestToolPolicySection, {
      bot: bot({ cliId: 'claude-code', sandboxMode: 'readonly', guestToolPolicy: policy('readonly', 'legacy-sandbox') }), patchBot: vi.fn(),
    }));
    expect(view.root.findAllByProps({ 'data-guest-policy-legacy': '' })).toHaveLength(1);
    await click(view, 'guest-tool-policy-off');
    expect(guestPolicyPuts()).toHaveLength(0);
    confirmMock.mockResolvedValue(true);
    responder = () => ({ body: { ok: true, sandbox: false, sandboxMode: 'off', guestToolPolicy: policy('off'), readOnlyTools: DEFAULT_READ_ONLY_TOOLS } });
    await click(view, 'guest-tool-policy-off');
    expect(JSON.parse(guestPolicyPuts()[0]!.body!)).toEqual({ mode: 'off', confirmAccessExpansion: true });
  });

  it('disables unsupported read-only without issuing a write', async () => {
    const off = mount(React.createElement(GuestToolPolicySection, {
      bot: bot({ cliId: 'opencode', sandboxMode: 'off', guestToolPolicy: policy('off') }), patchBot: vi.fn(),
    }));
    expect(off.root.findByProps({ 'data-action': 'guest-tool-policy-readonly' }).props.disabled).toBe(true);
    await click(off, 'guest-tool-policy-readonly');
    expect(guestPolicyPuts()).toHaveLength(0);

    const selected = mount(React.createElement(GuestToolPolicySection, {
      bot: bot({ cliId: 'opencode', sandboxMode: 'readonly', guestToolPolicy: policy('readonly') }), patchBot: vi.fn(),
    }));
    for (const key of READ_ONLY_TOOL_KEYS) expect(selected.root.findByProps({ 'data-readonly-tool': key }).props.disabled).toBe(true);
  });

  it('requires risk consent before replacing a file sandbox with readonly', async () => {
    confirmMock.mockResolvedValue(true);
    responder = () => ({ body: { ok: true, sandbox: true, sandboxMode: 'readonly', guestToolPolicy: policy('readonly'), readOnlyTools: DEFAULT_READ_ONLY_TOOLS } });
    const fileSandbox = mount(React.createElement(GuestToolPolicySection, {
      bot: bot({ cliId: 'claude-code', sandboxMode: 'oncall', sandbox: true, guestToolPolicy: policy('off') }), patchBot: vi.fn(),
    }));
    await click(fileSandbox, 'guest-tool-policy-readonly');
    expect(confirmMock).toHaveBeenCalledOnce();
    expect(confirmMock.mock.calls[0]![0].message).toContain('文件沙盒');
    expect(confirmMock.mock.calls[0]![0].message).not.toContain('关闭限制');
    expect(JSON.parse(guestPolicyPuts().at(-1)!.body!)).toMatchObject({ mode: 'readonly', confirmAccessExpansion: true });
  });

  it('requires confirmation when readIsolation makes the file sandbox effectively oncall', async () => {
    confirmMock.mockResolvedValue(true);
    responder = () => ({ body: { ok: true, sandbox: true, sandboxMode: 'oncall', guestToolPolicy: policy('readonly'), readOnlyTools: DEFAULT_READ_ONLY_TOOLS } });
    const view = mount(React.createElement(GuestToolPolicySection, {
      bot: bot({ cliId: 'claude-code', sandboxMode: 'off', readIsolation: true, guestToolPolicy: policy('off') }),
      patchBot: vi.fn(),
    }));
    await click(view, 'guest-tool-policy-readonly');
    expect(confirmMock).toHaveBeenCalledOnce();
    expect(JSON.parse(guestPolicyPuts()[0]!.body!)).toMatchObject({ mode: 'readonly', confirmAccessExpansion: true });
  });

});

describe('readonly tools Dashboard payload', () => {
  it('projects partial options as an effective six-key object without reviving explicit false', () => {
    const payload = botDefaultsPayload({ larkAppId: 'app_a' }, {
      sandbox: 'readonly', readOnlyTools: { webRead: false },
    });
    expect(payload).toMatchObject({
      sandbox: true, sandboxMode: 'readonly',
      readOnlyTools: { ...DEFAULT_READ_ONLY_TOOLS, webRead: false },
    });
  });

  it('projects the explicit policy on online and offline Bot rows and drops malformed values', () => {
    expect(botDefaultsPayload({ larkAppId: 'app_a' }, {
      guestToolPolicy: { mode: 'readonly', source: 'configured' },
    }).guestToolPolicy).toEqual({ mode: 'readonly', source: 'configured' });
    expect(botDefaultsPayload({ larkAppId: 'app_a' }, sparseOverridesFromRawBotConfig({
      guestToolPolicy: 'off',
    })).guestToolPolicy).toEqual({ mode: 'off', source: 'configured' });
    expect(botDefaultsPayload({ larkAppId: 'app_a' }, {
      guestToolPolicy: { mode: 'everything', source: 'configured' },
    }).guestToolPolicy).toBeNull();
  });

  it('keeps readonly and all-off options on offline recovery rows, but fails soft on malformed aggregation input', () => {
    const allOff = Object.fromEntries(READ_ONLY_TOOL_KEYS.map(key => [key, false]));
    const offline = botDefaultsPayload({ larkAppId: 'app_a' }, sparseOverridesFromRawBotConfig({
      sandbox: 'readonly', readOnlyTools: allOff,
    }));
    expect(offline).toMatchObject({ sandboxMode: 'readonly', readOnlyTools: allOff });
    expect(botDefaultsPayload({ larkAppId: 'app_a' }, { readOnlyTools: { bash: true } }).readOnlyTools)
      .toEqual(DEFAULT_READ_ONLY_TOOLS);
  });
});

describe('PromptInjectionSection — reason-specific unsupported note', () => {
  it.each([
    [{ cliId: 'opencode' }, 'cli_unsupported'],
    [{ cliId: 'cursor', sandboxMode: 'scratch' as const }, 'scratch_unsupported_for_cli'],
    [{ cliId: 'hermes', sandboxMode: 'oncall' as const }, 'oncall_unsupported_for_cli'],
    [{ cliId: 'antigravity', backendType: 'zmx' }, 'zmx_unsupported_for_antigravity'],
  ])('%j → %s', (over, reason) => {
    const view = mount(React.createElement(PromptInjectionSection, { bot: bot({ promptInjection: 'default', ...over }), patchBot: vi.fn() }));
    const note = view.root.findByProps({ 'data-zero-prompt-unsupported': reason });
    expect(note).toBeTruthy();
  });

  it('each reason renders its own sentence, and a supported CLI renders none of them', () => {
    const texts = (['opencode', 'cursor', 'antigravity'] as const).map((cliId, i) => {
      const over = [{}, { sandboxMode: 'scratch' as const }, { backendType: 'zmx' }][i];
      const view = mount(React.createElement(PromptInjectionSection, { bot: bot({ cliId, promptInjection: 'default', ...over }), patchBot: vi.fn() }));
      // The section now also contains the scoped update entry's own helper notes,
      // so locate the reason-specific unsupported sentence via its data hook.
      const note = view.root.findAll(node => typeof node.type === 'string'
        && node.props['data-zero-prompt-unsupported'] !== undefined)[0];
      return JSON.stringify(note.props.children);
    });
    expect(new Set(texts).size).toBe(3);
    const ok = mount(React.createElement(PromptInjectionSection, { bot: bot({ cliId: 'claude-code', promptInjection: 'default' }), patchBot: vi.fn() }));
    expect(ok.root.findAll(node => node.props['data-zero-prompt-unsupported'] !== undefined && typeof node.type === 'string')).toEqual([]);
  });
});

describe('CardBehaviorSection — dynamic single card under a sandbox', () => {
  const render = (over: Partial<BotDefaultsRow>) => mount(React.createElement(CardBehaviorSection, {
    bot: bot(over),
    putCardPref: vi.fn(async () => ({ ok: true, status: 200, body: { ok: true } })),
  }));
  const blocked = (view: TestRenderer.ReactTestRenderer) =>
    view.root.findAll(node => typeof node.type === 'string' && node.props['data-reply-card-sandbox-blocked'] !== undefined);

  it('shows the forced fallback for the current config without changing the unified example', () => {
    const view = render({ cliId: 'codex', sandboxMode: 'off', sandboxEnvForce: 'oncall', replyCardMode: 'unified' });
    expect(blocked(view)).toHaveLength(1);
    expect(view.root.findAllByProps({ children: t('botDefaults.replyCardUnifiedDescription') })).toHaveLength(0);
    const example = view.root.findByProps({ 'data-card-example': '' });
    expect(example.findByProps({ 'data-example-reply': 'new' })).toBeDefined();
    act(() => example.findByType('select').props.onChange({ currentTarget: { value: 'unified' } }));
    expect(example.findByProps({ 'data-example-reply': 'updated' })).toBeDefined();
  });

  it('still describes unified replies without a sandbox', () => {
    const view = render({ cliId: 'codex', sandboxMode: 'off', replyCardMode: 'unified' });
    expect(view.root.findAllByProps({ children: t('botDefaults.replyCardUnifiedDescription') })).toHaveLength(1);
  });

  it.each([
    [{ sandboxMode: 'off' as const, effectiveSandboxMode: 'scratch' as const }],
    [{ sandboxMode: 'off' as const, sandboxEnvForce: 'oncall' as const, localSandboxApplies: false, effectiveSandboxMode: 'off' as const }],
    [{ sandboxMode: 'oncall' as const }],
    [{ sandboxMode: 'scratch' as const }],
    [{ sandbox: true }],
    [{ sandboxMode: 'off' as const, readIsolation: true }],
  ])('%j shows the not-effective note', (over) => {
    expect(blocked(render(over))).toHaveLength(1);
  });

  it.each([
    [{ sandboxMode: 'off' as const }],
    [{ sandboxMode: 'readonly' as const, effectiveSandboxMode: 'readonly' as const }],
    [{}],
  ])('%j shows nothing extra', (over) => {
    expect(blocked(render(over))).toHaveLength(0);
  });
});

describe('CodexIsolatedConfigInfo — isolated config.toml path + re-sync', () => {
  const INFO = {
    ok: true, isolated: true, path: '/srv/bots/app_a/codex/config.toml', exists: true,
    hostPath: '/home/u/.codex/config.toml', hostExists: true,
  };
  async function mountInfo(info: Record<string, unknown>): Promise<TestRenderer.ReactTestRenderer> {
    responder = call => call.method === 'GET' ? { body: info } : { body: { ok: true, backupPath: '/srv/bots/app_a/codex/config.toml.bak-x' } };
    const view = mount(React.createElement(CodexIsolatedConfigInfo, { bot: bot({ cliId: 'codex', sandboxMode: 'oncall' }) }));
    await act(async () => { await Promise.resolve(); });
    return view;
  }
  const posts = () => calls.filter(c => c.method === 'POST');
  const resyncButton = (view: TestRenderer.ReactTestRenderer) => view.root.findByProps({ 'data-action': 'codex-config-resync' });

  it('shows the per-bot path for an isolated Codex home', async () => {
    const view = await mountInfo(INFO);
    expect(calls[0]).toMatchObject({ method: 'GET', url: '/api/bots/app_a/codex-config' });
    expect(view.root.findByProps({ 'data-codex-config-path': '' }).props.children).toBe(INFO.path);
  });

  it('renders nothing when new sessions use the shared ~/.codex', async () => {
    const view = await mountInfo({ ...INFO, isolated: false });
    expect(view.toJSON()).toBeNull();
  });

  it('cancelling the confirm sends no request', async () => {
    confirmMock.mockResolvedValue(false);
    const view = await mountInfo(INFO);
    await act(async () => { await resyncButton(view).props.onClick(); });
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(posts()).toEqual([]);
  });

  it('confirming POSTs the resync and reports the backup', async () => {
    confirmMock.mockResolvedValue(true);
    const view = await mountInfo(INFO);
    await act(async () => { await resyncButton(view).props.onClick(); });
    expect(posts()).toEqual([expect.objectContaining({ url: '/api/bots/app_a/codex-config/resync' })]);
    const status = view.root.findByProps({ 'data-codex-config-status': '' });
    expect(JSON.stringify(status.props)).toContain('/srv/bots/app_a/codex/config.toml.bak-x');
  });

  it('surfaces a daemon error (host config missing) as a failed status', async () => {
    confirmMock.mockResolvedValue(true);
    const view = await mountInfo(INFO);
    responder = call => call.method === 'GET' ? { body: INFO } : { status: 404, body: { ok: false, error: 'host_config_missing' } };
    await act(async () => { await resyncButton(view).props.onClick(); });
    expect(JSON.stringify(view.root.findByProps({ 'data-codex-config-status': '' }).props)).toContain(INFO.hostPath);
  });

  it('names AGENTS.md in the confirm and reports both backups when the host has one', async () => {
    confirmMock.mockResolvedValue(true);
    const info = { ...INFO, agentsPath: '/srv/bots/app_a/codex/AGENTS.md', hostAgentsPath: '/home/u/.codex/AGENTS.md', hostAgentsExists: true };
    const view = await mountInfo(info);
    responder = call => call.method === 'GET' ? { body: info } : {
      body: { ok: true, backupPath: '/srv/bots/app_a/codex/config.toml.bak-x', agentsBackupPath: '/srv/bots/app_a/codex/AGENTS.md.bak-x' },
    };
    await act(async () => { await resyncButton(view).props.onClick(); });
    const asked = JSON.stringify(confirmMock.mock.calls[0][0]);
    expect(asked).toContain(info.agentsPath);
    expect(asked).toContain(info.hostAgentsPath);
    const status = JSON.stringify(view.root.findByProps({ 'data-codex-config-status': '' }).props);
    expect(status).toContain('/srv/bots/app_a/codex/config.toml.bak-x');
    expect(status).toContain('/srv/bots/app_a/codex/AGENTS.md.bak-x');
  });

  it.each([false, true])('confirms override instructions and reports their backup (base=%s)', async withBase => {
    confirmMock.mockResolvedValue(true);
    const info = {
      ...INFO,
      agentsPath: '/srv/bots/app_a/codex/AGENTS.md', hostAgentsPath: '/home/u/.codex/AGENTS.md', hostAgentsExists: withBase,
      agentsOverridePath: '/srv/bots/app_a/codex/AGENTS.override.md', hostAgentsOverridePath: '/home/u/.codex/AGENTS.override.md', hostAgentsOverrideExists: true,
    };
    const view = await mountInfo(info);
    const backup = '/srv/bots/app_a/codex/AGENTS.override.md.bak-x';
    responder = call => call.method === 'GET' ? { body: info } : { body: { ok: true, agentsOverrideBackupPath: backup } };
    await act(async () => { await resyncButton(view).props.onClick(); });
    const asked = JSON.stringify(confirmMock.mock.calls[0][0]);
    expect(asked).toContain(info.agentsOverridePath);
    expect(asked).toContain(info.hostAgentsOverridePath);
    expect(JSON.parse(posts()[0].body!)).toMatchObject({ expectedHostAgents: withBase, expectedHostAgentsOverride: true });
    expect(JSON.stringify(view.root.findByProps({ 'data-codex-config-status': '' }).props)).toContain(backup);
  });

  it('keeps the config.toml-only confirm when the host has no AGENTS.md', async () => {
    confirmMock.mockResolvedValue(false);
    const view = await mountInfo({ ...INFO, agentsPath: '/srv/bots/app_a/codex/AGENTS.md', hostAgentsPath: '/home/u/.codex/AGENTS.md', hostAgentsExists: false });
    await act(async () => { await resyncButton(view).props.onClick(); });
    const asked = JSON.stringify(confirmMock.mock.calls[0][0]);
    expect(asked).toContain(INFO.path);
    expect(asked).not.toContain('AGENTS.md');
  });
});

describe('SandboxDriftChip', () => {
  it('renders only for rows that carry sandboxDrift, naming both modes in its tooltip', () => {
    expect(mount(React.createElement(SandboxDriftChip, { row: {} })).toJSON()).toBeNull();
    const view = mount(React.createElement(SandboxDriftChip, { row: { sandboxDrift: { session: 'scratch', current: 'off' } } }));
    const chip = view.root.findByProps({ 'data-sandbox-drift': '' });
    const swapped = mount(React.createElement(SandboxDriftChip, { row: { sandboxDrift: { session: 'off', current: 'scratch' } } }));
    expect(chip.props.title).not.toBe(swapped.root.findByProps({ 'data-sandbox-drift': '' }).props.title);
    for (const drift of [{ session: 'readonly', current: 'off' }, { session: 'off', current: 'readonly' }]) {
      const readonlyChip = mount(React.createElement(SandboxDriftChip, { row: { sandboxDrift: drift } }));
      const title = readonlyChip.root.findByProps({ 'data-sandbox-drift': '' }).props.title;
      expect(title).toContain(t('botDefaults.sandboxModeReadonly'));
      expect(title).not.toBe(t('sessions.sandboxDrift', {
        session: t('botDefaults.sandboxModeOff'), current: t('botDefaults.sandboxModeOff'),
      }));
    }
  });
});

describe('runSkillUpdate', () => {
  const tr = (key: string) => `<${key}>`;
  const deps = (over: Partial<Parameters<typeof runSkillUpdate>[1]> = {}) => ({
    request: vi.fn(async () => ({ job: { id: 'j1', status: 'running' } })),
    waitForJob: vi.fn(async (job: any) => ({ ...job, status: 'succeeded' })),
    isMounted: () => true,
    setStatus: vi.fn(),
    tr,
    ...over,
  });

  it('after a successful update tells the user running sessions need /restart', async () => {
    const d = deps();
    await runSkillUpdate('deploy', d);
    expect(d.request).toHaveBeenCalledWith('/api/skills/deploy/update', { method: 'POST', body: '{}' });
    expect(d.setStatus).toHaveBeenLastCalledWith({ text: '<skills.saved> <skills.updateRestartHint>', ok: true });
  });

  it('says nothing more when the page unmounted while waiting', async () => {
    const d = deps({ waitForJob: vi.fn(async () => null) });
    await runSkillUpdate('deploy', d);
    expect(d.setStatus).not.toHaveBeenCalled();
  });

  it('lets a failed job reach the caller (toast) instead of claiming success', async () => {
    const d = deps({ waitForJob: vi.fn(async () => { throw new Error('job_failed'); }) });
    await expect(runSkillUpdate('deploy', d)).rejects.toThrow('job_failed');
    expect(d.setStatus).not.toHaveBeenCalled();
  });
});
