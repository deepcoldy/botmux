import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { botEffectiveSummary, displayCliId, type BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';
import { normalizeOwnerGroupFollowConfig } from '../src/services/owner-group-follow-policy.js';
import {
  BotAgentSection,
  BotDefaultsTabs,
  CardBehaviorSection,
  patchCardPrefsFromBody,
  CodexAppDisplaySection,
  OwnerGroupFollowControls,
  TriggerUserAuthSection,
  type BotDefaultsTab,
} from '../src/dashboard/web/bot-defaults-page.js';
import {
  isOnboardingSubmitDisabled,
  onboardingRetryMode,
  selectDefaultOnboardingCliId,
} from '../src/dashboard/web/bot-onboarding.js';
import { shouldShowZeroBotOnboardingBanner } from '../src/dashboard/web/overview-page.js';
import { ui } from '../src/dashboard/web/ui.js';
import { DropdownMenu } from '../src/dashboard/web/dashboard-components.js';
import { filterDropdownOptions } from '../src/dashboard/web/dropdown-shared.js';
import { CLI_ALIASES, rawCliExecutable } from '../src/adapters/cli/registry.js';

// Profile scanning has its own component/browser tests. Keep these agent-save
// contract tests independent of that additional GET request.
vi.mock('../src/dashboard/web/codex-profile-picker.js', () => ({
  CodexProfilePicker: (props: any) => React.createElement('codex-profile-picker', props),
}));
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const originalFetch = globalThis.fetch;
afterEach(() => { vi.unstubAllGlobals(); globalThis.fetch = originalFetch; });

// Readiness and pin summaries have dedicated coverage. Keep this fixture's
// request recorders scoped to the save/model APIs they assert, without hiding writes.
function stubAgentAuxiliaryReads(): void {
  const configuredFetch = globalThis.fetch;
  vi.stubGlobal('fetch', ((url: any, init?: any) => {
    if (!init?.method || init.method === 'GET') {
      if (String(url).includes('/api/cli-options/availability?')) {
        return Promise.resolve({ ok: true, json: async () => ({ status: 'unknown' }) } as Response);
      }
      if (/^\/api\/bots\/[^/]+\/model-pins$/.test(String(url))) {
        return Promise.resolve({ ok: true, json: async () => ({ ok: true, total: 0, protected: 0 }) } as Response);
      }
    }
    return configuredFetch(url, init);
  }) as typeof fetch);
}

describe('bot defaults task tabs', () => {
  it('renders six in-page config categories plus a separate Oncall workbench entry', () => {
    const onChange = vi.fn();
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(BotDefaultsTabs, {
        active: 'overview' satisfies BotDefaultsTab,
        onChange,
      }));
    });

    const tablist = renderer.root.findByProps({ role: 'tablist' });
    const tabs = tablist.findAllByProps({ role: 'tab' });
    expect(tabs).toHaveLength(6);
    expect(tabs.map(tab => tab.props.id)).toEqual([
      'bd-tab-overview', 'bd-tab-common', 'bd-tab-sessions', 'bd-tab-security', 'bd-tab-cards', 'bd-tab-advanced',
    ]);
    expect(tabs[0]!.props['aria-selected']).toBe(true);
    expect(tabs[1]!.props.tabIndex).toBe(-1);

    // Oncall 已移出 tablist：仍是带原 id 的动作入口，但不再是 role="tab"。
    const oncallEntry = renderer.root.findByProps({ id: 'bd-tab-oncall' });
    expect(oncallEntry.props.role).toBeUndefined();
    expect(oncallEntry.props['aria-current']).toBeUndefined();
    expect(tablist.findAll(node => node === oncallEntry)).toHaveLength(0);
    act(() => oncallEntry.props.onClick());
    expect(onChange).toHaveBeenCalledWith('oncall');

    act(() => tabs[3]!.props.onClick());
    expect(onChange).toHaveBeenLastCalledWith('security');
  });

  it('marks the Oncall entry current while the workbench route is active', () => {
    const onChange = vi.fn();
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(BotDefaultsTabs, {
        active: 'oncall' satisfies BotDefaultsTab,
        oncallStatus: { tone: 'ready', value: 'Ready' },
        onChange,
      }));
    });
    const entry = renderer.root.findByProps({ id: 'bd-tab-oncall' });
    expect(entry.props['aria-current']).toBe('page');
    expect(entry.findByType('i').props.className).toBe('oncall-v2-dot is-ready');
    expect(renderer.root.findAllByProps({ role: 'tab' }).every(tab => tab.props['aria-selected'] === false)).toBe(true);
  });

  it('wraps arrow-key navigation and supports Home / End', () => {
    const onChange = vi.fn();
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(BotDefaultsTabs, {
        active: 'common' satisfies BotDefaultsTab,
        onChange,
      }));
    });
    const tabs = renderer.root.findAllByProps({ role: 'tab' });
    const event = (key: string) => ({ key, preventDefault: vi.fn() });

    act(() => tabs[0]!.props.onKeyDown(event('ArrowLeft')));
    expect(onChange).toHaveBeenLastCalledWith('advanced');
    act(() => tabs.at(-1)!.props.onKeyDown(event('ArrowRight')));
    expect(onChange).toHaveBeenLastCalledWith('overview');
    act(() => tabs[2]!.props.onKeyDown(event('Home')));
    expect(onChange).toHaveBeenLastCalledWith('overview');
    act(() => tabs[2]!.props.onKeyDown(event('End')));
    expect(onChange).toHaveBeenLastCalledWith('advanced');
  });
});

describe('trigger-user credential sources', () => {
  it('edits each override and keeps the policy when another setting changes', async () => {
    const appId = 'cli_split_auth';
    const request = vi.fn(async (_url: string, init?: RequestInit) => ({
      ok: true,
      json: async () => init?.method === 'PUT' ? { ok: true } : { ok: true, platformBound: true },
    } as Response));
    vi.stubGlobal('fetch', request);
    function Harness() {
      const [bot, setBot] = React.useState<BotDefaultsRow>({
        larkAppId: appId,
        triggerUserAuth: { enabled: true, credentialSource: 'platform' },
      });
      return React.createElement(TriggerUserAuthSection, {
        bot, patchBot: (_appId, patch) => setBot(previous => typeof patch === 'function' ? patch(previous) : { ...previous, ...patch }),
      });
    }
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(React.createElement(Harness)); });
    const control = (name: string) => renderer.root.findByProps({ 'data-action': name });
    const change = async (name: string, value: string) => act(async () => {
      control(name).props.onChange({ currentTarget: { value } });
    });
    const savedSource = () => {
      const puts = request.mock.calls.filter(([, init]) => init?.method === 'PUT');
      const body = puts.at(-1)?.[1]?.body;
      expect(body).toBeDefined();
      return JSON.parse(String(body)).triggerUserAuth.credentialSource;
    };

    expect(control('trigger-user-auth-source').props.value).toBe('platform');
    await change('trigger-user-auth-source', 'split');
    expect(savedSource()).toEqual({ default: 'platform' });
    expect(control('trigger-user-auth-source-bytecloud').props.value).toBe('');
    await change('trigger-user-auth-source-lark-user', 'local');
    expect(savedSource()).toEqual({ default: 'platform', 'lark-user': 'local' });
    await act(async () => {
      control('trigger-user-auth-capability-meego').props.onChange({ currentTarget: { checked: false } });
    });
    expect(savedSource()).toEqual({ default: 'platform', 'lark-user': 'local' });
    await change('trigger-user-auth-source-default', 'local');
    await change('trigger-user-auth-source-lark-user', '');
    expect(savedSource()).toEqual({ default: 'local' });
    await change('trigger-user-auth-source', 'auto');
    expect(savedSource()).toBe('auto');
    await act(async () => { renderer.unmount(); });
  });
});

describe('bot defaults cli label', () => {
  it('prefers /api/bots cliId before session fallback', () => {
    expect(displayCliId({ larkAppId: 'cli_traex', cliId: 'traex' }, 'codex')).toBe('traex');
    expect(displayCliId({ larkAppId: 'cli_traex' }, 'codex')).toBe('codex');
    expect(displayCliId({ larkAppId: 'cli_traex', cliId: '' }, '')).toBe('');
  });

  it('renders an editable CLI and model section from /api/bots values', () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(BotAgentSection, {
        bot: { larkAppId: 'cli_traex', cliId: 'traex', model: 'glm-5.1' },
        sessionFallback: 'codex',
        cliState: {
          options: [
            { id: 'claude-code', label: 'Claude' },
            { id: 'codex', label: 'Codex' },
            { id: 'traex', label: 'traex' },
          ],
          ttadkModelDefault: 'glm-5.1',
          ttadkModelSuggestions: [],
        },
        patchBot: () => undefined,
      }));
    });
    const root = renderer.root;
    expect(root.findByProps({ 'data-input': 'agentCliId' }).props.value).toBe('traex');
    expect(root.findByProps({ 'data-input': 'agentModel' }).props.value).toBe('glm-5.1');
    expect(root.findAllByProps({ 'data-action': 'save-agent' })).toHaveLength(1);
  });

  it('searches launch commands and aliases without changing label or config ID matching', () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
      ok: true,
      json: async () => url.includes('/availability?') ? { status: 'available' } : { models: [], source: 'static' },
    })));
    const option = (id: 'antigravity' | 'claude-code' | 'oh-my-pi', label: string) => ({
      id, label, command: rawCliExecutable(id), searchTerms: CLI_ALIASES[id],
    });
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(BotAgentSection, {
        bot: { larkAppId: 'cli_search', cliId: 'antigravity', model: '' },
        sessionFallback: 'antigravity',
        cliState: {
          options: [
            option('antigravity', 'Antigravity'),
            option('claude-code', 'Claude'),
            option('oh-my-pi', 'Oh My Pi'),
          ],
          ttadkModelDefault: 'glm-5.1',
          ttadkModelSuggestions: [],
        },
        patchBot: () => undefined,
      }));
    });
    const options = renderer.root.findByProps({ dataInput: 'agentCliId' }).props.options;
    const matches = (query: string) => filterDropdownOptions(options, query).map(item => item.value);
    expect(matches('agy')).toEqual(['antigravity']);
    expect(matches('CC')).toEqual(['claude-code']);
    expect(matches('Oh My')).toEqual(['oh-my-pi']);
    expect(matches('-my-pi')).toEqual(['oh-my-pi']);
    act(() => renderer.unmount());
  });

  it('marks a locally missing Agent in the dropdown and shows an inline warning', () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(BotAgentSection, {
        bot: { larkAppId: 'cli_missing', cliId: 'codex', model: '' },
        sessionFallback: 'codex',
        cliState: {
          options: [
            { id: 'codex', label: 'Codex', available: false, command: 'codex' },
          ],
          ttadkModelDefault: 'glm-5.1',
          ttadkModelSuggestions: [],
        },
        patchBot: () => undefined,
      }));
    });
    const root = renderer.root;
    const dropdown = root.findByProps({ dataInput: 'agentCliId' });
    expect(dropdown.props.options[0].label).toMatch(/未安装|不可用/);
    expect(root.findByProps({ className: 'hint-warn' }).children.join('')).toContain('codex');
  });
});

describe('Codex-compatible runtime editor', () => {
  const cliState = {
    options: [
      { id: 'claude-code', label: 'Claude' },
      { id: 'codex', label: 'Codex' },
      { id: 'traex', label: 'traex' },
      { id: 'kimi', label: 'Kimi' },
      { id: 'forge-x-traex', label: 'Forge x TraeX', cliLaunchMode: 'forge-traex' as const },
      { id: 'ttadk-x-codex', label: 'Codex via TTADK' },
    ],
    ttadkModelDefault: 'glm-5.1',
    ttadkModelSuggestions: [],
  };

  function renderAgent(bot: Record<string, any>, patchBot = vi.fn(), showAdoptHistoryDir = false) {
    stubAgentAuxiliaryReads();
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(BotAgentSection, {
        bot: { larkAppId: 'cli_runtime', model: '', ...bot },
        showAdoptHistoryDir,
        sessionFallback: 'codex',
        cliState,
        patchBot,
      }));
    });
    return { renderer, root: renderer.root, patchBot };
  }

  it('renders the opt-in Codex adopt history field below the launch home and saves or clears only that override', async () => {
    const puts: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'PUT') return Response.json({ models: [], source: 'static' });
      const body = JSON.parse(String(init.body));
      puts.push(body);
      return Response.json({ ok: true, cliId: 'codex', selectionKey: 'codex', ...body });
    }));
    for (const [cli, saved, draft] of [['codex', '', '/desktop'], ['codex', '/desktop', ''], ['claude-code', '', '']]) {
      const { root, renderer } = renderAgent({ cliId: cli, cliConfigDir: '/launch', codexAdoptHistoryDir: saved }, vi.fn(), true);
      const fields = root.findAllByType('input');
      const field = fields.find(node => node.props['data-input'] === 'codexAdoptHistoryDir');
      if (cli === 'codex') {
        expect(field?.props.value).toBe(saved);
        expect(fields[fields.indexOf(field!) - 1].props['data-input']).toBe('agentCliConfigDir');
        act(() => field!.props.onChange({ currentTarget: { value: draft } }));
        await act(async () => root.findByProps({ 'data-action': 'save-agent' }).props.onClick());
        expect(puts.at(-1)).toMatchObject({ codexAdoptHistoryDir: draft || null });
        expect(puts.at(-1)).not.toHaveProperty('cliConfigDir');
      } else expect(field).toBeUndefined();
      act(() => renderer.unmount());
    }
  });

  it('edits a local launcher, preserves it on failure and explicitly clears it', async () => {
    const puts: any[] = [];
    let fail = true;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'PUT') return { ok: true, json: async () => ({ models: [], source: 'static' }) };
      const body = JSON.parse(String(init.body)); puts.push(body);
      return { ok: !fail, status: fail ? 500 : 200, json: async () => fail
        ? { error: 'fixture_save_failed' }
        : { ok: true, cliId: 'codex', selectionKey: 'codex', model: '', wrapperCli: body.wrapperCli } };
    }));
    const { root } = renderAgent({ cliId: 'codex', localLauncherConfigSupported: true });
    expect(root.findAllByProps({ 'data-input': 'agentLauncherCommand' })).toHaveLength(0);
    act(() => root.findByProps({ dataInput: 'agentCliId' }).props.onChange('custom-local-cli'));
    const input = () => root.findByProps({ 'data-input': 'agentLauncherCommand' });
    const command = '"/opt/My Tools/launcher" --account "work profile"';
    act(() => input().props.onChange({ currentTarget: { value: command } }));
    await act(async () => root.findByProps({ 'data-action': 'save-agent' }).props.onClick());
    expect(input().props.value).toBe(command);
    expect(puts[0]).toMatchObject({ cliId: 'codex', wrapperCli: command });
    fail = false;
    await act(async () => root.findByProps({ 'data-action': 'save-agent' }).props.onClick());
    act(() => root.findByProps({ dataInput: 'agentCliId' }).props.onChange('codex'));
    await act(async () => root.findByProps({ 'data-action': 'save-agent' }).props.onClick());
    expect(puts.at(-1)).toMatchObject({ replaceCliSelection: true });
  });

  it('does not offer launcher writes to old daemons and blocks invalid commands before PUT', async () => {
    const request = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, json: async () => ({ models: [], source: 'static' }) }));
    vi.stubGlobal('fetch', request);
    const old = renderAgent({ cliId: 'codex' });
    expect(old.root.findAllByProps({ 'data-input': 'agentLauncherCommand' })).toHaveLength(0);
    const { root } = renderAgent({ cliId: 'codex', localLauncherConfigSupported: true });
    act(() => root.findByProps({ dataInput: 'agentCliId' }).props.onChange('custom-local-cli'));
    const input = root.findByProps({ 'data-input': 'agentLauncherCommand' });
    act(() => input.props.onChange({ currentTarget: { value: '"unclosed' } }));
    await act(async () => root.findByProps({ 'data-action': 'save-agent' }).props.onClick());
    expect(root.findByProps({ 'data-input': 'agentLauncherCommand' }).props['aria-invalid']).toBe(true);
    expect(request.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
  });

  it('sends the Codex profile only when edited, and resets touched state after authoritative clear', async () => {
    const original = globalThis.fetch;
    const requests: any[] = [];
    (globalThis as any).fetch = vi.fn(async (url: string, init?: any) => {
      if (String(url).includes('/api/cli-options/models')) return { ok: true, json: async () => ({ models: [] }) };
      const body = JSON.parse(init?.body ?? '{}'); requests.push(body);
      return { ok: true, json: async () => ({ ...body, ok: true, codexProfile: null }) };
    });
    try {
      const { root, renderer } = renderAgent({ cliId: 'codex', codexProfile: 'saved' });
      await act(async () => root.findByProps({ 'data-action': 'save-agent' }).props.onClick());
      expect(requests[0]).not.toHaveProperty('codexProfile');
      act(() => root.findByType('codex-profile-picker' as any).props.onChange(''));
      await act(async () => root.findByProps({ 'data-action': 'save-agent' }).props.onClick());
      expect(requests[1].codexProfile).toBeNull();
      await act(async () => root.findByProps({ 'data-action': 'save-agent' }).props.onClick());
      expect(requests[2]).not.toHaveProperty('codexProfile');
      act(() => renderer.unmount());
    } finally { globalThis.fetch = original; }
  });

  it('auto-clears the Codex profile when switching away; switching back before saving restores it', async () => {
    const original = globalThis.fetch;
    const requests: any[] = [];
    (globalThis as any).fetch = vi.fn(async (url: string, init?: any) => {
      if (String(url).includes('/api/cli-options/models')) return { ok: true, json: async () => ({ models: [] }) };
      const body = JSON.parse(init?.body ?? '{}'); requests.push(body);
      // The server preserves an omitted field: echo the draft's saved value when
      // the request does not carry codexProfile.
      return { ok: true, json: async () => ({ ...body, ok: true, codexProfile: 'codexProfile' in body ? body.codexProfile : 'saved' }) };
    });
    try {
      const { root, renderer } = renderAgent({ cliId: 'codex', codexProfile: 'saved' });
      // Round-trip BEFORE any save: leaving Codex marks a clear and explains it;
      // coming back restores the saved value and withdraws the clear.
      act(() => root.findByProps({ dataInput: 'agentCliId' }).props.onChange('claude-code'));
      expect(root.findAllByProps({ 'data-section': 'codex-profile-cleared' })).toHaveLength(1);
      act(() => root.findByProps({ dataInput: 'agentCliId' }).props.onChange('codex'));
      expect(root.findAllByProps({ 'data-section': 'codex-profile-cleared' })).toHaveLength(0);
      await act(async () => root.findByProps({ 'data-action': 'save-agent' }).props.onClick());
      expect(requests[0].cliId).toBe('codex');
      expect(requests[0]).not.toHaveProperty('codexProfile');
      // Actually leaving Codex and saving sends an explicit null so the daemon
      // clears the profile instead of rejecting cliId!=codex.
      act(() => root.findByProps({ dataInput: 'agentCliId' }).props.onChange('traex'));
      expect(root.findAllByProps({ 'data-section': 'codex-profile-cleared' })).toHaveLength(1);
      await act(async () => root.findByProps({ 'data-action': 'save-agent' }).props.onClick());
      expect(requests[1]).toMatchObject({ cliId: 'traex', codexProfile: null });
      act(() => renderer.unmount());
    } finally { globalThis.fetch = original; }
  });

  async function flushEffects(cycles = 1): Promise<void> {
    for (let i = 0; i < cycles; i += 1) {
      await act(async () => {
        await new Promise<void>(resolve => queueMicrotask(resolve));
      });
    }
  }

  async function waitForObserved<T>(read: () => T, done: (value: T) => boolean, tries = 20): Promise<T> {
    let last = read();
    for (let i = 0; i < tries; i += 1) {
      if (done(last)) return last;
      await flushEffects();
      last = read();
    }
    throw new Error(`condition not reached: ${JSON.stringify(last)}`);
  }

  it('defaults old payloads to Official Codex and keeps wrapper or non-Codex selections unchanged', () => {
    const official = renderAgent({ cliId: 'codex' });
    expect(official.root.findByProps({ 'data-input': 'agentRuntimeMode' }).props.value).toBe('official');
    expect(official.root.findByProps({ dataInput: 'agentReasoningEffort' }).props.value).toBe('');
    expect(official.root.findAllByProps({ 'data-input': 'agentRuntimeId' })).toHaveLength(0);

    const otherCli = renderAgent({ cliId: 'traex', agentSelectionKey: 'traex' });
    expect(otherCli.root.findAllByProps({ 'data-codex-runtime': '' })).toHaveLength(0);

    const wrapper = renderAgent({
      cliId: 'codex',
      wrapperCli: 'ttadk codex',
      agentSelectionKey: 'ttadk-x-codex',
    });
    expect(wrapper.root.findAllByProps({ 'data-codex-runtime': '' })).toHaveLength(0);

    const oldWrapperPayload = renderAgent({ cliId: 'codex', wrapperCli: 'custom-launcher codex' });
    expect(oldWrapperPayload.root.findAllByProps({ 'data-codex-runtime': '' })).toHaveLength(0);
  });


  it.each([
    ['codex', 'codex', 'codex --profile withhooks'],
    ['claude-code', 'claude-code', 'custom-launcher claude'],
    ['codex', 'ttadk-x-codex', 'ttadk codex'],
  ])('sends replacement intent only after explicitly selecting the launch option for %s', async (cliId, key, wrapperCli) => {
    const previousFetch = globalThis.fetch;
    const requests: any[] = [];
    globalThis.fetch = vi.fn(async (_url, init) => {
      if (init?.method !== 'PUT') return { ok: true, status: 200, json: async () => ({ models: [], source: 'static', profiles: [] }) } as any;
      const body = JSON.parse(String(init.body));
      requests.push(body);
      return { ok: true, status: 200, json: async () => ({
        ok: true, cliId, selectionKey: key, model: body.model,
        wrapperCli: body.replaceCliSelection ? null : wrapperCli,
      }) } as any;
    });
    let renderer: TestRenderer.ReactTestRenderer | undefined;
    try {
      const rendered = renderAgent({ cliId, wrapperCli, agentSelectionKey: key });
      renderer = rendered.renderer;
      const { root, patchBot } = rendered;
      const save = async () => { await act(async () => { root.findByProps({ 'data-action': 'save-agent' }).props.onClick(); }); };
      await save();
      expect(requests[0]).not.toHaveProperty('replaceCliSelection');
      expect(requests[0]).not.toHaveProperty('wrapperCli');
      expect(patchBot).toHaveBeenLastCalledWith('cli_runtime', expect.objectContaining({ wrapperCli }));
      act(() => root.findByProps({ dataInput: 'agentModel' }).props.onChange('new-model'));
      await save();
      expect(requests[1]).toMatchObject({ model: 'new-model' });
      expect(requests[1]).not.toHaveProperty('replaceCliSelection');
      // The picker can deliberately choose the same key. This is distinguishable
      // from an untouched fallback key even for an unregistered Codex wrapper.
      const cliMenu = root.find(node => node.type === DropdownMenu && node.props.id === 'bd-menu-agentCliId');
      expect(cliMenu.props.notifyOnReselect).toBe(true);
      act(() => cliMenu.props.onChange(cliMenu.props.value));
      await save();
      expect(requests[2]).toMatchObject({ cliId: key, replaceCliSelection: true });
      expect(patchBot).toHaveBeenLastCalledWith('cli_runtime', expect.objectContaining({ wrapperCli: null }));
      await save();
      expect(requests[3]).not.toHaveProperty('replaceCliSelection');
    } finally {
      if (renderer) act(() => renderer!.unmount());
      globalThis.fetch = previousFetch;
    }
  });

  it('shows and saves the configured Codex reasoning effort', async () => {
    const previousFetch = globalThis.fetch;
    const requests: any[] = [];
    (globalThis as any).fetch = vi.fn(async (_url: string, init?: any) => {
      // 模型下拉的 on-demand 探测请求（GET /api/cli-options/models）与本测试
      // 断言的 save 请求无关：返回空静态结果且不记入 requests，避免污染断言。
      if (String(_url).includes('/api/cli-options/models')) return { ok: true, status: 200, json: async () => ({ models: [], source: 'static' }) } as any;
      if (String(_url).includes('/api/dsh/profiles')) return { ok: true, status: 200, json: async () => ({ profiles: [] }) } as any;
      const body = JSON.parse(init?.body ?? '{}');
      requests.push(body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, cliId: 'codex', model: '', reasoningEffort: body.reasoningEffort, selectionKey: 'codex' }),
      } as any;
    });
    try {
      const { root } = renderAgent({ cliId: 'codex', model: 'gpt-5.6-sol', reasoningEffort: 'high' });
      const picker = root.findByProps({ dataInput: 'agentReasoningEffort' });
      expect(picker.props.value).toBe('high');
      act(() => picker.props.onChange('ultra'));
      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(requests).toEqual([{ cliId: 'codex', model: 'gpt-5.6-sol', reasoningEffort: 'ultra' }]);
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it('sends Codex serviceTier only after the field is edited', async () => {
    const previousFetch = globalThis.fetch;
    const requests: any[] = [];
    (globalThis as any).fetch = vi.fn(async (_url: string, init?: any) => {
      if (String(_url).includes('/api/cli-options/models')) {
        return { ok: true, status: 200, json: async () => ({ models: [], source: 'static' }) } as any;
      }
      if (String(_url).includes('/api/dsh/profiles')) {
        return { ok: true, status: 200, json: async () => ({ profiles: [] }) } as any;
      }
      const body = JSON.parse(init?.body ?? '{}');
      requests.push(body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, ...body, selectionKey: 'codex' }),
      } as any;
    });
    try {
      const { root } = renderAgent({ cliId: 'codex', model: 'gpt-6.1-sol', serviceTier: 'priority' });
      const picker = root.findByProps({ dataInput: 'agentServiceTier' });
      expect(picker.props.value).toBe('priority');
      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(requests).toEqual([{ cliId: 'codex', model: 'gpt-6.1-sol', reasoningEffort: '' }]);

      act(() => picker.props.onChange('default'));
      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(requests.at(-1)).toEqual({
        cliId: 'codex',
        model: 'gpt-6.1-sol',
        reasoningEffort: '',
        serviceTier: 'default',
      });
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it('renders service tier options from the selected model capabilities and keeps a saved value', async () => {
    const previousFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (_url: string, init?: any) => {
      if (String(_url).includes('/api/cli-options/models')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            models: ['gpt-6-astra'],
            source: 'live',
            modelCapabilities: [{ slug: 'gpt-6-astra', serviceTiers: ['priority', 'experimental'] }],
          }),
        } as any;
      }
      return { ok: true, status: 200, json: async () => ({ profiles: [] }) } as any;
    });
    try {
      const { root } = renderAgent({ cliId: 'codex', model: 'gpt-6-astra', serviceTier: 'ultrafast' });
      await flushEffects();
      const picker = root.findByProps({ dataInput: 'agentServiceTier' });
      expect(picker.props.options.map((option: any) => option.value)).toEqual(['', 'default', 'priority', 'ultrafast']);
      expect(picker.props.options.map((option: any) => option.label)).toContain('Fast');
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it('falls back to inherit and standard when the selected model is absent from the capabilities', async () => {
    const previousFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        models: ['gpt-6-astra'],
        source: 'live',
        modelCapabilities: [{ slug: 'gpt-6-astra', serviceTiers: ['priority'] }],
      }),
    } as any));
    try {
      const { root } = renderAgent({ cliId: 'codex', model: 'unknown-model' });
      await flushEffects();
      const picker = root.findByProps({ dataInput: 'agentServiceTier' });
      expect(picker.props.options.map((option: any) => option.value)).toEqual(['', 'default']);
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it('refetches model capabilities whenever the saved bot row identity changes', async () => {
    const previousFetch = globalThis.fetch;
    const modelFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        models: ['gpt-6-astra'],
        source: 'live',
        modelCapabilities: [{ slug: 'gpt-6-astra', serviceTiers: ['priority'] }],
      }),
    } as any));
    globalThis.fetch = modelFetch;
    try {
      const bot = { larkAppId: 'cli_runtime', cliId: 'codex', model: 'gpt-6-astra' };
      const { renderer } = renderAgent(bot);
      await flushEffects();
      expect(modelFetch).toHaveBeenCalledTimes(1);

      renderer.update(React.createElement(BotAgentSection, {
        bot: { ...bot, env: '', envKeys: ['OPENAI_API_KEY'] },
        sessionFallback: 'codex',
        cliState,
        patchBot: vi.fn(),
      }));
      await flushEffects();
      expect(modelFetch).toHaveBeenCalledTimes(2);
      expect(modelFetch.mock.calls[1]?.[0]).toBe('/api/cli-options/models?key=codex&bot=cli_runtime');
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  it('omits ultrafast when the selected model catalog only proves priority', async () => {
    const previousFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        models: ['gpt-6-sol'],
        source: 'live',
        modelCapabilities: [{ slug: 'gpt-6-sol', serviceTiers: ['priority'] }],
      }),
    } as any));
    try {
      const { root } = renderAgent({ cliId: 'codex', model: 'gpt-6-sol' });
      await flushEffects();
      const options = root.findByProps({ dataInput: 'agentServiceTier' }).props.options;
      expect(options.map((option: any) => option.value)).toEqual(['', 'default', 'priority']);
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  it('shows, saves and reloads the configured Kimi effort without inventing a CLI default', async () => {
    const previousFetch = globalThis.fetch;
    const saved: unknown[] = [];
    globalThis.fetch = vi.fn(async (_url, init) => {
      if (!init?.body) return new Response(JSON.stringify({ models: [], source: 'static' }));
      const body = JSON.parse(String(init.body));
      saved.push(body);
      return new Response(JSON.stringify({ ok: true, ...body, selectionKey: 'kimi' }));
    });
    try {
      const { root, patchBot } = renderAgent({ cliId: 'kimi', model: 'kimi-code/k3-256k' });
      const picker = root.findByProps({ dataInput: 'agentReasoningEffort' });
      expect(picker.props.value).toBe('');
      expect(picker.props.options.map((o: { value: string }) => o.value)).toEqual(['', 'low', 'high', 'max']);
      act(() => picker.props.onChange('max'));
      await act(async () => { await root.findByProps({ 'data-action': 'save-agent' }).props.onClick(); });
      expect(saved).toEqual([{ cliId: 'kimi', model: 'kimi-code/k3-256k', reasoningEffort: 'max' }]);
      expect(patchBot).toHaveBeenCalledWith('cli_runtime', expect.objectContaining({ reasoningEffort: 'max' }));
      const reloaded = renderAgent({ cliId: 'kimi', model: 'kimi-code/k3-256k', reasoningEffort: 'max' });
      expect(reloaded.root.findByProps({ dataInput: 'agentReasoningEffort' }).props.value).toBe('max');
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  it('shows the claude-code effort picker with all five levels and no ultra', () => {
    const claudeCliState = {
      options: [
        { id: 'claude-code', label: 'Claude Code' },
        { id: 'codex', label: 'Codex' },
      ],
      ttadkModelDefault: '',
      ttadkModelSuggestions: [],
    };
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(BotAgentSection, {
        bot: { larkAppId: 'cli_claude', cliId: 'claude-code', model: 'claude-opus-5', reasoningEffort: 'xhigh' },
        sessionFallback: 'claude-code',
        cliState: claudeCliState,
        patchBot: () => undefined,
      }));
    });
    // Without the dashboard half of the gate the picker is not rendered at all,
    // so findByProps throwing is itself the regression signal.
    const picker = renderer.root.findByProps({ dataInput: 'agentReasoningEffort' });
    expect(picker.props.value).toBe('xhigh');
    const values = (picker.props.options as Array<{ value: string }>).map(o => o.value);
    // opus-5 takes both xhigh and max; ultra is codex/traex-only and never offered.
    expect(values).toEqual(['', 'low', 'medium', 'high', 'xhigh', 'max']);
  });

  it.each(['aiden-x-claude', 'cjadk-x-claude', 'ttadk-x-claude'])(
    'shows and saves effort for the %s wrapper, which resolves to claude-code',
    async (selectionKey) => {
      // Gateway entries are selection keys, not CliIds. Matching the raw key
      // would hide the selector and blank the stored effort on save, even though
      // the wrapper only swaps the binary — stripWrapperUnsafeArgs drops
      // --settings / botmux -c / --dangerously-bypass-hook-trust, never --effort.
      const previousFetch = globalThis.fetch;
      const requests: any[] = [];
      (globalThis as any).fetch = vi.fn(async (_url: string, init?: any) => {
        if (String(_url).includes('/api/cli-options/models')) return { ok: true, status: 200, json: async () => ({ models: [], source: 'static' }) } as any;
        if (String(_url).includes('/api/dsh/profiles')) return { ok: true, status: 200, json: async () => ({ profiles: [] }) } as any;
        const body = JSON.parse(init?.body ?? '{}');
        requests.push(body);
        return { ok: true, status: 200, json: async () => ({ ok: true, cliId: 'claude-code', reasoningEffort: body.reasoningEffort, selectionKey }) } as any;
      });
      try {
        let renderer!: TestRenderer.ReactTestRenderer;
        act(() => {
          renderer = TestRenderer.create(React.createElement(BotAgentSection, {
            bot: { larkAppId: 'cli_wrapped', cliId: 'claude-code', agentSelectionKey: selectionKey, model: 'claude-opus-5', reasoningEffort: 'xhigh' },
            sessionFallback: selectionKey,
            cliState: {
              options: [{ id: selectionKey, label: selectionKey }, { id: 'codex', label: 'Codex' }],
              ttadkModelDefault: '',
              ttadkModelSuggestions: [],
            },
            patchBot: () => undefined,
          }));
        });
        expect(renderer.root.findByProps({ dataInput: 'agentReasoningEffort' }).props.value).toBe('xhigh');
        await act(async () => {
          renderer.root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        });
        expect(requests.at(-1)?.reasoningEffort).toBe('xhigh');
      } finally {
        (globalThis as any).fetch = previousFetch;
      }
    },
  );

  it('keeps the claude effort in the save payload instead of blanking it', async () => {
    // Regression: the selector, its option list and the save payload each had
    // their own inline CLI predicate. claude-code reached the first two but not
    // the third, so every save sent reasoningEffort:'' and the daemon read that
    // explicit empty value as a delete.
    const previousFetch = globalThis.fetch;
    const requests: any[] = [];
    (globalThis as any).fetch = vi.fn(async (_url: string, init?: any) => {
      if (String(_url).includes('/api/cli-options/models')) return { ok: true, status: 200, json: async () => ({ models: [], source: 'static' }) } as any;
      if (String(_url).includes('/api/dsh/profiles')) return { ok: true, status: 200, json: async () => ({ profiles: [] }) } as any;
      const body = JSON.parse(init?.body ?? '{}');
      requests.push(body);
      return { ok: true, status: 200, json: async () => ({ ok: true, cliId: 'claude-code', model: 'claude-opus-5', reasoningEffort: body.reasoningEffort, selectionKey: 'claude-code' }) } as any;
    });
    try {
      let renderer!: TestRenderer.ReactTestRenderer;
      act(() => {
        renderer = TestRenderer.create(React.createElement(BotAgentSection, {
          bot: { larkAppId: 'cli_claude', cliId: 'claude-code', model: 'claude-opus-5', reasoningEffort: 'xhigh' },
          sessionFallback: 'claude-code',
          cliState: {
            options: [{ id: 'claude-code', label: 'Claude Code' }, { id: 'codex', label: 'Codex' }],
            ttadkModelDefault: '',
            ttadkModelSuggestions: [],
          },
          patchBot: () => undefined,
        }));
      });
      await act(async () => {
        renderer.root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
      });
      const saved = requests.find(r => r.cliId === 'claude-code');
      expect(saved).toBeTruthy();
      expect(saved.reasoningEffort).toBe('xhigh');
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it('shows Grok reasoning effort and omits Codex-only max/ultra for grok-4.5', async () => {
    const previousFetch = globalThis.fetch;
    const requests: any[] = [];
    (globalThis as any).fetch = vi.fn(async (_url: string, init?: any) => {
      // 模型下拉的 on-demand 探测请求（GET /api/cli-options/models）与本测试
      // 断言的 save 请求无关：返回空静态结果且不记入 requests，避免污染断言。
      if (String(_url).includes('/api/cli-options/models')) return { ok: true, status: 200, json: async () => ({ models: [], source: 'static' }) } as any;
      if (String(_url).includes('/api/dsh/profiles')) return { ok: true, status: 200, json: async () => ({ profiles: [] }) } as any;
      const body = JSON.parse(init?.body ?? '{}');
      requests.push(body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, cliId: 'grok', model: 'grok-4.5', reasoningEffort: body.reasoningEffort, selectionKey: 'grok' }),
      } as any;
    });
    try {
      stubAgentAuxiliaryReads();
      const grokCliState = {
        options: [
          { id: 'grok', label: 'Grok' },
          { id: 'codex', label: 'Codex' },
        ],
        ttadkModelDefault: '',
        ttadkModelSuggestions: [],
      };
      let renderer!: TestRenderer.ReactTestRenderer;
      act(() => {
        renderer = TestRenderer.create(React.createElement(BotAgentSection, {
          bot: { larkAppId: 'cli_grok', cliId: 'grok', model: 'grok-4.5', reasoningEffort: 'high' },
          sessionFallback: 'grok',
          cliState: grokCliState,
          patchBot: () => undefined,
        }));
      });
      const picker = renderer.root.findByProps({ dataInput: 'agentReasoningEffort' });
      expect(picker.props.value).toBe('high');
      const options = picker.props.options as Array<{ value: string; label: string }>;
      expect(options.map(option => option.value)).toEqual(['', 'low', 'medium', 'high']);
      expect(options[0]?.label).toBe('跟随 Grok 默认值');
      expect(options.map(option => option.value)).not.toContain('xhigh');
      expect(options.map(option => option.value)).not.toContain('ultra');
      act(() => picker.props.onChange('medium'));
      await act(async () => {
        renderer.root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(requests).toEqual([{ cliId: 'grok', model: 'grok-4.5', reasoningEffort: 'medium' }]);
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it('shows TraeX reasoning effort with conservative common options', async () => {
    const previousFetch = globalThis.fetch;
    const requests: any[] = [];
    (globalThis as any).fetch = vi.fn(async (_url: string, init?: any) => {
      if (String(_url).includes('/api/cli-options/models')) return { ok: true, status: 200, json: async () => ({ models: [], source: 'static' }) } as any;
      if (String(_url).includes('/api/dsh/profiles')) return { ok: true, status: 200, json: async () => ({ profiles: [] }) } as any;
      const body = JSON.parse(init?.body ?? '{}');
      requests.push(body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, cliId: 'traex', model: 'DeepSeek-V4-Pro', reasoningEffort: body.reasoningEffort, selectionKey: 'traex' }),
      } as any;
    });
    try {
      stubAgentAuxiliaryReads();
      const traexCliState = {
        options: [
          { id: 'traex', label: 'TraeX' },
          { id: 'codex', label: 'Codex' },
        ],
        ttadkModelDefault: '',
        ttadkModelSuggestions: [],
      };
      let renderer!: TestRenderer.ReactTestRenderer;
      act(() => {
        renderer = TestRenderer.create(React.createElement(BotAgentSection, {
          bot: { larkAppId: 'cli_traex', cliId: 'traex', model: 'DeepSeek-V4-Pro', reasoningEffort: 'medium' },
          sessionFallback: 'traex',
          cliState: traexCliState,
          patchBot: () => undefined,
        }));
      });
      const picker = renderer.root.findByProps({ dataInput: 'agentReasoningEffort' });
      expect(picker.props.value).toBe('medium');
      const options = picker.props.options as Array<{ value: string; label: string }>;
      expect(options.map(option => option.value)).toEqual(['', 'low', 'medium', 'high']);
      expect(options[0]?.label).toBe('跟随 TraeX 默认值');
      act(() => picker.props.onChange('high'));
      await act(async () => {
        renderer.root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(requests).toEqual([{ cliId: 'traex', model: 'DeepSeek-V4-Pro', reasoningEffort: 'high' }]);
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it('shows and saves a TraeX-only backend variant', async () => {
    const previousFetch = globalThis.fetch;
    const requests: any[] = [];
    (globalThis as any).fetch = vi.fn(async (_url: string, init?: any) => {
      if (String(_url).includes('/api/cli-options/models')) {
        return { ok: true, status: 200, json: async () => ({ models: [], source: 'static' }) } as any;
      }
      const body = JSON.parse(init?.body ?? '{}');
      requests.push(body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          cliId: 'traex',
          model: body.model,
          reasoningEffort: body.reasoningEffort,
          modelBackendVariant: body.modelBackendVariant,
          selectionKey: 'traex',
        }),
      } as any;
    });
    try {
      const { root } = renderAgent({
        cliId: 'traex',
        model: 'GPT-5.6-Terra',
        reasoningEffort: 'xhigh',
        modelBackendVariant: 'max',
      });
      const picker = root.findByProps({ dataInput: 'agentModelBackendVariant' });
      expect(picker.props.value).toBe('max');
      expect((picker.props.options as Array<{ value: string }>).map(option => option.value)).toEqual(['', 'standard', 'max']);
      act(() => picker.props.onChange('standard'));
      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(requests).toEqual([{
        cliId: 'traex',
        model: 'GPT-5.6-Terra',
        reasoningEffort: 'xhigh',
        modelBackendVariant: 'standard',
      }]);

      const codex = renderAgent({ cliId: 'codex', model: 'gpt-5.6-sol' });
      expect(codex.root.findAllByProps({ dataInput: 'agentModelBackendVariant' })).toHaveLength(0);
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it('treats Forge x TraeX as TraeX for backend variant and native subagent settings', async () => {
    const previousFetch = globalThis.fetch;
    const requests: any[] = [];
    (globalThis as any).fetch = vi.fn(async (_url: string, init?: any) => {
      if (String(_url).includes('/api/cli-options/models')) {
        return { ok: true, status: 200, json: async () => ({ models: [], source: 'static' }) } as any;
      }
      const body = JSON.parse(init?.body ?? '{}');
      requests.push(body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ...body,
          ok: true,
          cliId: 'traex',
          cliLaunchMode: 'forge-traex',
          selectionKey: 'forge-x-traex',
          nativeSubagentRuntime: body.nativeSubagentRuntime ?? null,
        }),
      } as any;
    });
    try {
      const { root } = renderAgent({
        cliId: 'traex',
        cliLaunchMode: 'forge-traex',
        agentSelectionKey: 'forge-x-traex',
        model: 'GPT-5.6-Terra',
        reasoningEffort: 'xhigh',
        modelBackendVariant: 'max',
      });

      const variant = root.findByProps({ dataInput: 'agentModelBackendVariant' });
      expect(variant.props.value).toBe('max');
      expect(root.findAllByProps({ 'data-native-subagent-runtime': '' })).toHaveLength(1);

      act(() => variant.props.onChange('standard'));
      act(() => root.findByProps({ dataInput: 'nativeSubagentModelMode' }).props.onChange('custom'));
      act(() => root.findByProps({ 'data-input': 'nativeSubagentModel' }).props.onChange({ currentTarget: { value: 'GPT-5.6-Sol' } }));
      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
      });

      expect(requests[0]).toMatchObject({
        cliId: 'forge-x-traex',
        modelBackendVariant: 'standard',
        nativeSubagentRuntime: { model: { mode: 'custom', value: 'GPT-5.6-Sol' } },
      });
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it('shows independent pass-through/custom modes only for TraeX and rehydrates them', () => {
    const trae = renderAgent({
      cliId: 'traex',
      agentSelectionKey: 'traex',
      nativeSubagentRuntime: {
        model: { mode: 'custom', value: 'GPT-5.6-Sol' },
        // Legacy short-lived builds could persist this now-unsupported mode.
        reasoningEffort: { mode: 'inherit' } as any,
      },
    });
    expect(trae.root.findByProps({ dataInput: 'nativeSubagentModelMode' }).props.value).toBe('custom');
    expect(trae.root.findByProps({ 'data-input': 'nativeSubagentModel' }).props.value).toBe('GPT-5.6-Sol');
    const modelMode = trae.root.findByProps({ dataInput: 'nativeSubagentModelMode' });
    const effortMode = trae.root.findByProps({ dataInput: 'nativeSubagentReasoningEffortMode' });
    expect(modelMode.props.options.map((option: { value: string }) => option.value)).toEqual(['passthrough', 'custom']);
    expect(effortMode.props.options.map((option: { value: string }) => option.value)).toEqual(['passthrough', 'custom']);
    expect(effortMode.props.value).toBe('passthrough');
    expect(trae.root.findAllByProps({ dataInput: 'nativeSubagentReasoningEffort' })).toHaveLength(0);

    const codex = renderAgent({ cliId: 'codex' });
    expect(codex.root.findAllByProps({ 'data-native-subagent-runtime': '' })).toHaveLength(0);

    act(() => trae.root.findByProps({ dataInput: 'agentCliId' }).props.onChange('codex'));
    expect(trae.root.findAllByProps({ 'data-native-subagent-runtime': '' })).toHaveLength(0);
  });

  it('limits a custom native-subagent DeepSeek model to its supported effort options', () => {
    const { root } = renderAgent({
      cliId: 'traex',
      agentSelectionKey: 'traex',
      nativeSubagentRuntime: {
        model: { mode: 'custom', value: 'DeepSeek-V4-Pro' },
        reasoningEffort: { mode: 'custom', value: 'high' },
      },
    });
    const effort = root.findByProps({ dataInput: 'nativeSubagentReasoningEffort' });
    expect(effort.props.value).toBe('high');
    expect(effort.props.options.map((option: { value: string }) => option.value))
      .toEqual(['low', 'medium', 'high']);
  });

  it('omits untouched native-subagent policy and sends null when both dimensions become pass-through', async () => {
    const previousFetch = globalThis.fetch;
    const requests: any[] = [];
    (globalThis as any).fetch = vi.fn(async (_url: string, init?: any) => {
      if (String(_url).includes('/api/cli-options/models')) return { ok: true, status: 200, json: async () => ({ models: [], source: 'static' }) } as any;
      const body = JSON.parse(init?.body ?? '{}');
      requests.push(body);
      return {
        ok: true, status: 200,
        json: async () => ({ ...body, ok: true, selectionKey: body.cliId, nativeSubagentRuntime: null }),
      } as any;
    });
    try {
      const patchBot = vi.fn();
      const { root } = renderAgent({
        cliId: 'traex', agentSelectionKey: 'traex',
        nativeSubagentRuntime: { model: { mode: 'custom', value: 'GPT-5.6-Sol' } },
      }, patchBot);
      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
      });
      expect(requests[0]).not.toHaveProperty('nativeSubagentRuntime');

      act(() => root.findByProps({ dataInput: 'nativeSubagentModelMode' }).props.onChange('passthrough'));
      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
      });
      expect(requests[1]).toMatchObject({ nativeSubagentRuntime: null });
      expect(patchBot).toHaveBeenLastCalledWith('cli_runtime', expect.objectContaining({ nativeSubagentRuntime: undefined }));
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it('clears a TraeX backend variant when switching away and back before save', async () => {
    const previousFetch = globalThis.fetch;
    const requests: any[] = [];
    (globalThis as any).fetch = vi.fn(async (_url: string, init?: any) => {
      if (String(_url).includes('/api/cli-options/models')) {
        return { ok: true, status: 200, json: async () => ({ models: [], source: 'static' }) } as any;
      }
      const body = JSON.parse(init?.body ?? '{}');
      requests.push(body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          cliId: body.cliId,
          model: body.model,
          reasoningEffort: body.reasoningEffort,
          modelBackendVariant: null,
          selectionKey: body.cliId,
        }),
      } as any;
    });
    try {
      const { root } = renderAgent({
        cliId: 'traex',
        model: 'GPT-5.6-Terra',
        reasoningEffort: 'xhigh',
        modelBackendVariant: 'max',
      });
      const cliPicker = root.findByProps({ dataInput: 'agentCliId' });
      act(() => cliPicker.props.onChange('codex'));
      act(() => cliPicker.props.onChange('traex'));
      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(requests).toEqual([{
        cliId: 'traex', replaceCliSelection: true,
        model: 'GPT-5.6-Terra',
        reasoningEffort: 'xhigh',
        modelBackendVariant: '',
        cliRuntime: null,
      }]);
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it('builds independent custom native-subagent fields and patches the authoritative response', async () => {
    const previousFetch = globalThis.fetch;
    const requests: any[] = [];
    const authoritative = {
      model: { mode: 'custom', value: 'GPT-5.6-Sol' },
      reasoningEffort: { mode: 'custom', value: 'ultra' },
    };
    (globalThis as any).fetch = vi.fn(async (_url: string, init?: any) => {
      if (String(_url).includes('/api/cli-options/models')) return { ok: true, status: 200, json: async () => ({ models: ['GPT-5.6-Sol'], source: 'live' }) } as any;
      const body = JSON.parse(init?.body ?? '{}');
      requests.push(body);
      return { ok: true, status: 200, json: async () => ({ ...body, ok: true, selectionKey: 'traex', nativeSubagentRuntime: authoritative }) } as any;
    });
    try {
      const patchBot = vi.fn();
      const { root } = renderAgent({ cliId: 'traex', agentSelectionKey: 'traex' }, patchBot);
      act(() => root.findByProps({ dataInput: 'nativeSubagentModelMode' }).props.onChange('custom'));
      act(() => root.findByProps({ 'data-input': 'nativeSubagentModel' }).props.onChange({ currentTarget: { value: 'GPT-5.6-Sol' } }));
      act(() => root.findByProps({ dataInput: 'nativeSubagentReasoningEffortMode' }).props.onChange('custom'));
      act(() => root.findByProps({ dataInput: 'nativeSubagentReasoningEffort' }).props.onChange('ultra'));
      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
      });
      expect(requests[0]).toMatchObject({ nativeSubagentRuntime: authoritative });
      expect(patchBot).toHaveBeenLastCalledWith('cli_runtime', expect.objectContaining({ nativeSubagentRuntime: authoritative }));
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it('blocks save and shows inline errors when native custom fields are incomplete', async () => {
    const previousFetch = globalThis.fetch;
    const fetchSpy = vi.fn(async (_url: string, _init?: any) => {
      if (String(_url).includes('/api/cli-options/models')) {
        return { ok: true, status: 200, json: async () => ({ models: [], source: 'static' }) } as any;
      }
      throw new Error('save should not be attempted');
    });
    (globalThis as any).fetch = fetchSpy;
    try {
      const { root } = renderAgent({ cliId: 'traex', agentSelectionKey: 'traex' });
      act(() => root.findByProps({ dataInput: 'nativeSubagentModelMode' }).props.onChange('custom'));
      act(() => root.findByProps({ dataInput: 'nativeSubagentReasoningEffortMode' }).props.onChange('custom'));
      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
      });

      const errors = root.findAll(node => node.props?.['data-native-subagent-error'] === '');
      expect(errors.map(node => node.children.join(''))).toEqual([
        '请输入自定义 subagent model',
        '请选择自定义 subagent reasoning effort',
      ]);
      expect(root.findByProps({ 'data-agent-status': '' }).children.join('')).toContain('请先修正 native subagent runtime 的必填项');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it('does not erase a valid loaded native custom effort during initial model hydration', async () => {
    const previousFetch = globalThis.fetch;
    (globalThis as any).fetch = vi.fn(async (_url: string, _init?: any) => {
      if (String(_url).includes('/api/cli-options/models')) {
        return { ok: true, status: 200, json: async () => ({ models: ['DeepSeek-V4-Pro'], source: 'live' }) } as any;
      }
      throw new Error('save should not be attempted');
    });
    try {
      let renderer!: TestRenderer.ReactTestRenderer;
      const patchBot = vi.fn();
      act(() => {
        renderer = TestRenderer.create(React.createElement(BotAgentSection, {
          bot: { larkAppId: 'cli_runtime', cliId: 'traex', agentSelectionKey: 'traex', model: '' },
          sessionFallback: 'codex',
          cliState,
          patchBot,
        }));
      });

      act(() => {
        renderer.update(React.createElement(BotAgentSection, {
          bot: {
            larkAppId: 'cli_runtime',
            cliId: 'traex',
            agentSelectionKey: 'traex',
            model: '',
            nativeSubagentRuntime: {
              model: { mode: 'custom', value: 'DeepSeek-V4-Pro' },
              // Persisted payload can be temporarily incompatible with the
              // hydrated model, but must survive untouched initial hydration.
              reasoningEffort: { mode: 'custom', value: 'ultra' },
            },
          },
          sessionFallback: 'codex',
          cliState,
          patchBot,
        }));
      });

      const root = renderer.root;
      await waitForObserved(
        () => root.findByProps({ dataInput: 'nativeSubagentReasoningEffortMode' }).props.value,
        value => value === 'custom',
      );
      const effortValue = await waitForObserved(
        () => root.findByProps({ dataInput: 'nativeSubagentReasoningEffort' }).props.value,
        value => value === 'ultra',
      );

      expect(root.findByProps({ dataInput: 'nativeSubagentReasoningEffortMode' }).props.value).toBe('custom');
      expect(effortValue).toBe('ultra');
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it('resets native custom effort to pass-through when the custom model no longer allows it', async () => {
    const previousFetch = globalThis.fetch;
    const requests: any[] = [];
    (globalThis as any).fetch = vi.fn(async (_url: string, init?: any) => {
      if (String(_url).includes('/api/cli-options/models')) {
        return { ok: true, status: 200, json: async () => ({ models: ['GPT-5.6-Sol', 'DeepSeek-V4-Pro'], source: 'live' }) } as any;
      }
      const body = JSON.parse(init?.body ?? '{}');
      requests.push(body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          cliId: body.cliId,
          model: body.model ?? '',
          reasoningEffort: body.reasoningEffort ?? '',
          selectionKey: body.cliId,
          nativeSubagentRuntime: body.nativeSubagentRuntime ?? null,
        }),
      } as any;
    });
    try {
      const { root } = renderAgent({
        cliId: 'traex',
        agentSelectionKey: 'traex',
        nativeSubagentRuntime: {
          model: { mode: 'custom', value: 'GPT-5.6-Sol' },
          reasoningEffort: { mode: 'custom', value: 'ultra' },
        },
      });

      act(() => root.findByProps({ 'data-input': 'nativeSubagentModel' }).props.onChange({ currentTarget: { value: 'DeepSeek-V4-Pro' } }));

      await waitForObserved(
        () => root.findByProps({ dataInput: 'nativeSubagentReasoningEffortMode' }).props.value,
        value => value === 'passthrough',
      );

      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
      });
      await waitForObserved(() => requests.length, value => value === 1);

      expect(root.findByProps({ dataInput: 'nativeSubagentReasoningEffortMode' }).props.value).toBe('passthrough');
      expect(root.findAllByProps({ dataInput: 'nativeSubagentReasoningEffort' })).toHaveLength(0);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        cliId: 'traex',
        nativeSubagentRuntime: { model: { mode: 'custom', value: 'DeepSeek-V4-Pro' } },
      });
      expect(requests[0].nativeSubagentRuntime).not.toHaveProperty('reasoningEffort');
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it('does not let hidden native draft validation block saving another cli', async () => {
    const previousFetch = globalThis.fetch;
    const requests: any[] = [];
    (globalThis as any).fetch = vi.fn(async (_url: string, init?: any) => {
      if (String(_url).includes('/api/cli-options/models')) {
        return { ok: true, status: 200, json: async () => ({ models: [], source: 'static' }) } as any;
      }
      const body = JSON.parse(init?.body ?? '{}');
      requests.push(body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, cliId: body.cliId, model: body.model ?? '', reasoningEffort: body.reasoningEffort ?? '', selectionKey: body.cliId }),
      } as any;
    });
    try {
      const { root } = renderAgent({ cliId: 'traex', agentSelectionKey: 'traex' });
      act(() => root.findByProps({ dataInput: 'nativeSubagentModelMode' }).props.onChange('custom'));
      act(() => root.findByProps({ dataInput: 'nativeSubagentReasoningEffortMode' }).props.onChange('custom'));
      act(() => root.findByProps({ dataInput: 'agentCliId' }).props.onChange('codex'));

      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
      });

      await waitForObserved(
        () => requests.length,
        value => value === 1,
      );

      expect(requests).toEqual([{ cliId: 'codex', replaceCliSelection: true, model: '', reasoningEffort: '', cliRuntime: null }]);
      await waitForObserved(
        () => root.findByProps({ 'data-agent-status': '' }).children.join(''),
        text => text.includes('已保存'),
      );
      expect(root.findByProps({ 'data-agent-status': '' }).children.join('')).toContain('已保存');
      expect(root.findAll(node => node.props?.['data-native-subagent-error'] === '')).toHaveLength(0);
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it('offers every canonical effort for an effort-only override when the model passes through', () => {
    const { root } = renderAgent({
      cliId: 'traex', agentSelectionKey: 'traex', model: 'DeepSeek-V4-Pro',
    });
    act(() => root.findByProps({ dataInput: 'nativeSubagentReasoningEffortMode' }).props.onChange('custom'));
    const values = root.findByProps({ dataInput: 'nativeSubagentReasoningEffort' }).props.options
      .map((option: { value: string }) => option.value);
    expect(values).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  });

  it('rehydrates an effort-only ultra override while the model passes through', () => {
    const { root } = renderAgent({
      cliId: 'traex', agentSelectionKey: 'traex', model: 'DeepSeek-V4-Pro',
      nativeSubagentRuntime: { reasoningEffort: { mode: 'custom', value: 'ultra' } },
    });
    expect(root.findByProps({ dataInput: 'nativeSubagentModelMode' }).props.value).toBe('passthrough');
    expect(root.findByProps({ dataInput: 'nativeSubagentReasoningEffortMode' }).props.value).toBe('custom');
    expect(root.findByProps({ dataInput: 'nativeSubagentReasoningEffort' }).props.value).toBe('ultra');
  });

  const budgetCliState = {
    options: [
      { id: 'codex', label: 'Codex' },
      { id: 'dsh', label: 'dsh' },
      { id: 'minimax', label: 'MiniMax Code' },
    ],
    ttadkModelDefault: '',
    ttadkModelSuggestions: [],
  };

  function renderBudget(bot: Record<string, any>, patchBot = vi.fn()) {
    stubAgentAuxiliaryReads();
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(BotAgentSection, {
        bot: { larkAppId: 'cli_dsh', model: '', ...bot },
        sessionFallback: bot.cliId ?? 'dsh',
        cliState: budgetCliState as any,
        patchBot,
      }));
    });
    return { renderer, root: renderer.root, patchBot };
  }

  it.each(['dsh', 'minimax'])('shows the turn timeout in minutes and PUTs it as milliseconds (%s)', async cliId => {
    const previousFetch = globalThis.fetch;
    const requests: any[] = [];
    (globalThis as any).fetch = vi.fn(async (_url: string, init?: any) => {
      // 模型下拉的 on-demand 探测请求（GET /api/cli-options/models）与本测试
      // 断言的 save 请求无关：返回空静态结果且不记入 requests，避免污染断言。
      if (String(_url).includes('/api/cli-options/models')) return { ok: true, status: 200, json: async () => ({ models: [], source: 'static' }) } as any;
      if (String(_url).includes('/api/dsh/profiles')) return { ok: true, status: 200, json: async () => ({ profiles: [] }) } as any;
      const body = JSON.parse(init?.body ?? '{}');
      requests.push(body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, cliId, model: '', turnTimeoutMs: body.turnTimeoutMs, selectionKey: cliId }),
      } as any;
    });
    try {
      // 1_800_000 ms = 30 min
      const { root } = renderBudget({ cliId, turnTimeoutMs: 1_800_000 });
      const input = root.findByProps({ 'data-input': 'agentTurnTimeout' });
      expect(input.props.value).toBe('30');
      act(() => input.props.onChange({ currentTarget: { value: '45' } }));
      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
        await Promise.resolve();
      });
      // 45 min → 2_700_000 ms
      expect(requests).toEqual([{ cliId, model: '', reasoningEffort: '', turnTimeoutMs: 2_700_000 }]);
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it.each(['dsh', 'minimax'])('clears the turn timeout to the runner default when emptied (%s)', async cliId => {
    const previousFetch = globalThis.fetch;
    const requests: any[] = [];
    (globalThis as any).fetch = vi.fn(async (_url: string, init?: any) => {
      // 模型下拉的 on-demand 探测请求（GET /api/cli-options/models）与本测试
      // 断言的 save 请求无关：返回空静态结果且不记入 requests，避免污染断言。
      if (String(_url).includes('/api/cli-options/models')) return { ok: true, status: 200, json: async () => ({ models: [], source: 'static' }) } as any;
      if (String(_url).includes('/api/dsh/profiles')) return { ok: true, status: 200, json: async () => ({ profiles: [] }) } as any;
      const body = JSON.parse(init?.body ?? '{}');
      requests.push(body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, cliId, model: '', turnTimeoutMs: null, selectionKey: cliId }),
      } as any;
    });
    try {
      const { root } = renderBudget({ cliId, turnTimeoutMs: 1_800_000 });
      const input = root.findByProps({ 'data-input': 'agentTurnTimeout' });
      expect(input.props.value).toBe('30');
      act(() => input.props.onChange({ currentTarget: { value: '' } }));
      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
        await Promise.resolve();
      });
      // Empty → '' so the daemon deletes the field (remove the opt-in limit).
      expect(requests).toEqual([{ cliId, model: '', reasoningEffort: '', turnTimeoutMs: '' }]);
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it('omits the turn timeout field for unsupported CLIs', () => {
    const { root } = renderBudget({ cliId: 'codex' });
    expect(root.findAllByProps({ 'data-input': 'agentTurnTimeout' })).toHaveLength(0);
  });

  it.each(['dsh', 'minimax'])('shows a legal non-whole-minute timeout and preserves it on a model-only save (%s)', async cliId => {
    const previousFetch = globalThis.fetch;
    const requests: any[] = [];
    (globalThis as any).fetch = vi.fn(async (_url: string, init?: any) => {
      // 模型下拉的 on-demand 探测请求（GET /api/cli-options/models）与本测试
      // 断言的 save 请求无关：返回空静态结果且不记入 requests，避免污染断言。
      if (String(_url).includes('/api/cli-options/models')) return { ok: true, status: 200, json: async () => ({ models: [], source: 'static' }) } as any;
      if (String(_url).includes('/api/dsh/profiles')) return { ok: true, status: 200, json: async () => ({ profiles: [] }) } as any;
      const body = JSON.parse(init?.body ?? '{}');
      requests.push(body);
      return {
        ok: true,
        status: 200,
        // Daemon preserved the stored ms because the field was absent from the body.
        json: async () => ({ ok: true, cliId, model: body.model, turnTimeoutMs: 90_001, selectionKey: cliId }),
      } as any;
    });
    try {
      // 90_001 ms is a legal positive integer but not a whole minute.
      const { root } = renderBudget({ cliId, model: 'm0', turnTimeoutMs: 90_001 });
      const input = root.findByProps({ 'data-input': 'agentTurnTimeout' });
      // Shown as exact decimal minutes (≈ 1.5000166667), never blanked.
      expect(input.props.value).not.toBe('');
      expect(Math.round(Number(input.props.value) * 60_000)).toBe(90_001);
      // Edit only the model, then save. The untouched timeout must be omitted so
      // the daemon preserves 90_001 instead of clearing it.
      const modelInput = root.findByProps({ 'data-input': 'agentModel' });
      act(() => modelInput.props.onChange({ currentTarget: { value: 'm1' } }));
      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(requests).toEqual([{ cliId, model: 'm1', reasoningEffort: '' }]);
      expect(Object.prototype.hasOwnProperty.call(requests[0], 'turnTimeoutMs')).toBe(false);
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it.each(['dsh', 'minimax'])('re-saves the displayed non-whole-minute value back to the exact stored ms (%s)', async cliId => {
    const previousFetch = globalThis.fetch;
    const requests: any[] = [];
    (globalThis as any).fetch = vi.fn(async (_url: string, init?: any) => {
      // 模型下拉的 on-demand 探测请求（GET /api/cli-options/models）与本测试
      // 断言的 save 请求无关：返回空静态结果且不记入 requests，避免污染断言。
      if (String(_url).includes('/api/cli-options/models')) return { ok: true, status: 200, json: async () => ({ models: [], source: 'static' }) } as any;
      if (String(_url).includes('/api/dsh/profiles')) return { ok: true, status: 200, json: async () => ({ profiles: [] }) } as any;
      const body = JSON.parse(init?.body ?? '{}');
      requests.push(body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, cliId, model: '', turnTimeoutMs: body.turnTimeoutMs, selectionKey: cliId }),
      } as any;
    });
    try {
      const { root } = renderBudget({ cliId, turnTimeoutMs: 90_001 });
      const input = root.findByProps({ 'data-input': 'agentTurnTimeout' });
      const shown = input.props.value; // e.g. "1.5000166667"
      // Re-enter the exact displayed minutes (a touch) and save: rounding to the
      // nearest ms must reproduce 90_001, not error on a ~2e-6 float mismatch.
      act(() => input.props.onChange({ currentTarget: { value: shown } }));
      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(requests).toEqual([{ cliId, model: '', reasoningEffort: '', turnTimeoutMs: 90_001 }]);
      expect(root.findAllByProps({ 'data-turn-timeout-error': '' })).toHaveLength(0);
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it.each(['dsh', 'minimax'])('blocks the save and shows an inline error on invalid turn timeout input (%s)', async cliId => {
    const previousFetch = globalThis.fetch;
    const requests: any[] = [];
    (globalThis as any).fetch = vi.fn(async (_url: string, init?: any) => {
      // 模型下拉的 on-demand 探测请求（GET /api/cli-options/models）与本测试
      // 断言的 save 请求无关：返回空静态结果且不记入 requests，避免污染断言。
      if (String(_url).includes('/api/cli-options/models')) return { ok: true, status: 200, json: async () => ({ models: [], source: 'static' }) } as any;
      if (String(_url).includes('/api/dsh/profiles')) return { ok: true, status: 200, json: async () => ({ profiles: [] }) } as any;
      requests.push(JSON.parse(init?.body ?? '{}'));
      return { ok: true, status: 200, json: async () => ({ ok: true, cliId, model: '', turnTimeoutMs: null, selectionKey: cliId }) } as any;
    });
    try {
      const { root } = renderBudget({ cliId, turnTimeoutMs: 600_000 });
      const input = root.findByProps({ 'data-input': 'agentTurnTimeout' });
      // 0 is not a clearable blank and not a positive timeout → must error, not clear.
      act(() => input.props.onChange({ currentTarget: { value: '0' } }));
      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
        await Promise.resolve();
      });
      // No PUT happened; an inline error is shown.
      expect(requests).toEqual([]);
      expect(root.findAllByProps({ 'data-turn-timeout-error': '' }).length).toBeGreaterThan(0);
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it.each(['dsh', 'minimax'])('blocks the save when the minutes value exceeds the arm-able millisecond bound (%s)', async cliId => {
    const previousFetch = globalThis.fetch;
    const requests: any[] = [];
    (globalThis as any).fetch = vi.fn(async (_url: string, init?: any) => {
      // 模型下拉的 on-demand 探测请求（GET /api/cli-options/models）与本测试
      // 断言的 save 请求无关：返回空静态结果且不记入 requests，避免污染断言。
      if (String(_url).includes('/api/cli-options/models')) return { ok: true, status: 200, json: async () => ({ models: [], source: 'static' }) } as any;
      if (String(_url).includes('/api/dsh/profiles')) return { ok: true, status: 200, json: async () => ({ profiles: [] }) } as any;
      requests.push(JSON.parse(init?.body ?? '{}'));
      return { ok: true, status: 200, json: async () => ({ ok: true, cliId, model: '', turnTimeoutMs: null, selectionKey: cliId }) } as any;
    });
    try {
      const { root } = renderBudget({ cliId, turnTimeoutMs: 600_000 });
      const input = root.findByProps({ 'data-input': 'agentTurnTimeout' });
      // 40000 min = 2.4e9 ms > 2_147_483_647 ms → invalid (would overflow setTimeout).
      act(() => input.props.onChange({ currentTarget: { value: '40000' } }));
      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(requests).toEqual([]);
      expect(root.findAllByProps({ 'data-turn-timeout-error': '' }).length).toBeGreaterThan(0);
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it('shows a legacy path as read-only and omits cliRuntime on a model-only save', async () => {
    const previousFetch = globalThis.fetch;
    const requests: any[] = [];
    const legacyPath = '/opt/legacy/bin/legacy-codex';
    (globalThis as any).fetch = vi.fn(async (_url: string, init?: any) => {
      // 模型下拉的 on-demand 探测请求（GET /api/cli-options/models）与本测试
      // 断言的 save 请求无关：返回空静态结果且不记入 requests，避免污染断言。
      if (String(_url).includes('/api/cli-options/models')) return { ok: true, status: 200, json: async () => ({ models: [], source: 'static' }) } as any;
      if (String(_url).includes('/api/dsh/profiles')) return { ok: true, status: 200, json: async () => ({ profiles: [] }) } as any;
      requests.push(JSON.parse(init?.body ?? '{}'));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          cliId: 'codex',
          cliRuntime: null,
          cliPathOverride: legacyPath,
          wrapperCli: null,
          model: 'new-model',
          selectionKey: 'codex',
          closedMismatchedSessions: 0,
        }),
      } as any;
    });

    try {
      const patchBot = vi.fn();
      const { root } = renderAgent({
        cliId: 'codex',
        cliPathOverride: legacyPath,
        model: 'old-model',
      }, patchBot);
      expect(root.findByProps({ 'data-input': 'agentRuntimeMode' }).props.value).toBe('legacy');
      expect(root.findByProps({ 'data-runtime-legacy': '' })).toBeTruthy();
      const legacyInput = root.findByProps({ 'data-input': 'agentRuntimeLegacyPath' });
      expect(legacyInput.props.value).toBe(legacyPath);
      expect(legacyInput.props.readOnly).toBe(true);

      act(() => root.findByProps({ 'data-input': 'agentModel' }).props.onChange({ currentTarget: { value: 'new-model' } }));
      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(requests).toEqual([{ cliId: 'codex', model: 'new-model', reasoningEffort: '' }]);
      expect(patchBot).toHaveBeenCalledWith('cli_runtime', expect.objectContaining({
        cliRuntime: null,
        cliPathOverride: legacyPath,
      }));
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it('syncs authoritative sandbox fields into the effective summary after an agent save', async () => {
    const previousFetch = globalThis.fetch;
    (globalThis as any).fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        cliId: 'codex', cliRuntime: null, cliPathOverride: null, wrapperCli: null,
        model: '', selectionKey: 'codex', closedMismatchedSessions: 0,
        localSandboxApplies: true, effectiveSandboxMode: 'scratch', sandboxEnvForce: 'scratch',
      }),
    } as any));
    const original: BotDefaultsRow = {
      larkAppId: 'cli_runtime', cliId: 'codex', model: '', sandboxMode: 'oncall',
      localSandboxApplies: false, effectiveSandboxMode: 'off', sandboxEnvForce: 'oncall',
    };
    expect(botEffectiveSummary(original).sandbox).toBe('off');
    try {
      const { root, renderer, patchBot } = renderAgent(original);
      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(patchBot).toHaveBeenCalled();
      const patch = patchBot.mock.calls.at(-1)![1] as Partial<BotDefaultsRow>;
      expect(patch).toMatchObject({
        localSandboxApplies: true, effectiveSandboxMode: 'scratch', sandboxEnvForce: 'scratch',
      });
      expect(botEffectiveSummary({ ...original, ...patch }).sandbox).toBe('scratch');
      act(() => renderer.unmount());
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  async function saveAgentWithSweep(body: Record<string, unknown>) {
    const previousFetch = globalThis.fetch;
    (globalThis as any).fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        cliId: 'codex',
        cliRuntime: null,
        cliPathOverride: null,
        wrapperCli: null,
        model: '',
        selectionKey: 'codex',
        ...body,
      }),
    } as any));
    try {
      const { root } = renderAgent({ cliId: 'codex' });
      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
        await Promise.resolve();
      });
      const status = root.findByProps({ 'data-agent-status': '' });
      return { text: status.children.join(''), className: String(status.props.className ?? '') };
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  }

  it('warns about RESIDUAL sessions on their own (remote not cancelled)', async () => {
    // Proven separately from `failed`: a combined payload would stay green if
    // only one of the two branches existed.
    const { text, className } = await saveAgentWithSweep({
      closedMismatchedSessions: 3,
      closedMismatchedResidual: 2,
      closedMismatchedFailed: 0,
    });

    expect(text).toContain('2');
    // Localised residual copy, not the failure copy.
    expect(text).toContain('远端会话未取消');
    expect(text).not.toContain('关闭失败');
    expect(text).not.toContain('✓');
    expect(className).toContain('hint-warn-inline');
    expect(className).not.toContain('hint-ok');
  });

  it('warns about FAILED closes on their own (rows still active)', async () => {
    const { text, className } = await saveAgentWithSweep({
      closedMismatchedSessions: 1,
      closedMismatchedResidual: 0,
      closedMismatchedFailed: 4,
    });

    expect(text).toContain('4');
    expect(text).toContain('关闭失败');
    expect(text).not.toContain('远端会话未取消');
    expect(text).not.toContain('✓');
    expect(className).toContain('hint-warn-inline');
    expect(className).not.toContain('hint-ok');
  });

  it('shows the residual task ids on success, not just a count', async () => {
    // A count is not actionable; the id is the only handle for manual cleanup.
    const { text } = await saveAgentWithSweep({
      closedMismatchedSessions: 2,
      closedMismatchedResidual: 1,
      closedMismatchedFailed: 0,
      closedMismatchedResidualTaskIds: ['mojo-parked-9'],
    });

    expect(text).toContain('mojo-parked-9');
  });

  it('reports an aborted switch with its residual ids, and does not patch the bot', async () => {
    const previousFetch = globalThis.fetch;
    (globalThis as any).fetch = vi.fn(async () => ({
      ok: false,
      status: 409,
      json: async () => ({
        ok: false,
        error: 'agent_switch_close_failed',
        closedMismatchedSessions: 1,
        closedMismatchedResidual: 1,
        closedMismatchedFailed: 1,
        closedMismatchedResidualTaskIds: ['mojo-parked-9'],
      }),
    } as any));
    try {
      const patchBot = vi.fn();
      const { root } = renderAgent({ cliId: 'codex' }, patchBot);
      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
        await Promise.resolve();
      });

      const text = root.findByProps({ 'data-agent-status': '' }).children.join('');
      // Not a bare error code: says the switch did NOT happen, plus the counts…
      expect(text).toContain('Agent 未切换');
      // …and the surviving remote id.
      expect(text).toContain('mojo-parked-9');
      // The config was not committed, so the local bot row must not be patched.
      expect(patchBot).not.toHaveBeenCalled();
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it('shows unknown (and stays warn) when a residual count arrives with no ids', async () => {
    // Malformed payload must fail CLOSED: the count alone is evidence a remote
    // session survived, so it cannot render as a silent success.
    const { text, className } = await saveAgentWithSweep({
      closedMismatchedSessions: 1,
      closedMismatchedResidual: 1,
      closedMismatchedResidualTaskIds: [],
    });

    expect(text).toContain('unknown');
    expect(text).not.toContain('✓');
    expect(className).toContain('hint-warn-inline');
  });

  it('drops the green tick when ids arrive with no residual count', async () => {
    // The mirror case: ids are evidence too. This used to print "manual cleanup
    // required" AND the green tick at the same time.
    const { text, className } = await saveAgentWithSweep({
      closedMismatchedSessions: 1,
      closedMismatchedResidualTaskIds: ['mojo-parked-9'],
    });

    expect(text).toContain('mojo-parked-9');
    expect(text).not.toContain('✓');
    expect(className).not.toContain('hint-ok');
  });

  it('reports a commit failure that happened AFTER sessions were closed', async () => {
    // Third post-close exit: the closes are irreversible, so this response is the
    // only report of the surviving remote sessions.
    const previousFetch = globalThis.fetch;
    (globalThis as any).fetch = vi.fn(async () => ({
      ok: false,
      status: 400,
      json: async () => ({
        ok: false,
        error: 'agent_switch_commit_failed',
        reason: 'ENOSPC',
        closedMismatchedSessions: 2,
        closedMismatchedResidual: 1,
        closedMismatchedFailed: 0,
        closedMismatchedResidualTaskIds: ['mojo-parked-9'],
      }),
    } as any));
    try {
      const patchBot = vi.fn();
      const { root } = renderAgent({ cliId: 'codex' }, patchBot);
      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
        await Promise.resolve();
      });

      const text = root.findByProps({ 'data-agent-status': '' }).children.join('');
      expect(text).toContain('Agent 未切换');
      expect(text).toContain('mojo-parked-9');
      expect(patchBot).not.toHaveBeenCalled();
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it('keeps the green tick when the sweep was completely clean', async () => {
    const { text, className } = await saveAgentWithSweep({
      closedMismatchedSessions: 2,
      closedMismatchedResidual: 0,
      closedMismatchedFailed: 0,
    });

    expect(text).toContain('✓');
    expect(className).toContain('hint-ok');
  });

  it('explicitly clears a legacy path and reports sessions closed by the runtime switch', async () => {
    const previousFetch = globalThis.fetch;
    const requests: any[] = [];
    (globalThis as any).fetch = vi.fn(async (_url: string, init?: any) => {
      // 模型下拉的 on-demand 探测请求（GET /api/cli-options/models）与本测试
      // 断言的 save 请求无关：返回空静态结果且不记入 requests，避免污染断言。
      if (String(_url).includes('/api/cli-options/models')) return { ok: true, status: 200, json: async () => ({ models: [], source: 'static' }) } as any;
      if (String(_url).includes('/api/dsh/profiles')) return { ok: true, status: 200, json: async () => ({ profiles: [] }) } as any;
      requests.push(JSON.parse(init?.body ?? '{}'));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          cliId: 'codex',
          cliRuntime: null,
          cliPathOverride: null,
          wrapperCli: null,
          model: '',
          selectionKey: 'codex',
          closedMismatchedSessions: 2,
        }),
      } as any;
    });

    try {
      const { root } = renderAgent({
        cliId: 'codex',
        cliPathOverride: '/opt/legacy/bin/legacy-codex',
      });
      act(() => root.findByProps({ 'data-action': 'runtime-official' }).props.onClick());
      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(requests).toEqual([{ cliId: 'codex', model: '', reasoningEffort: '', cliRuntime: null }]);
      expect(root.findByProps({ 'data-agent-status': '' }).children.join('')).toContain('2');
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it('migrates a legacy path into a structured custom runtime without retyping the executable', async () => {
    const previousFetch = globalThis.fetch;
    const requests: any[] = [];
    const legacyPath = '/opt/legacy/bin/legacy-codex';
    const savedRuntime = {
      id: 'legacy-codex',
      executable: legacyPath,
      update: { provider: 'none' },
    };
    (globalThis as any).fetch = vi.fn(async (_url: string, init?: any) => {
      // 模型下拉的 on-demand 探测请求（GET /api/cli-options/models）与本测试
      // 断言的 save 请求无关：返回空静态结果且不记入 requests，避免污染断言。
      if (String(_url).includes('/api/cli-options/models')) return { ok: true, status: 200, json: async () => ({ models: [], source: 'static' }) } as any;
      if (String(_url).includes('/api/dsh/profiles')) return { ok: true, status: 200, json: async () => ({ profiles: [] }) } as any;
      requests.push(JSON.parse(init?.body ?? '{}'));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          cliId: 'codex',
          cliRuntime: savedRuntime,
          cliPathOverride: null,
          wrapperCli: null,
          model: '',
          selectionKey: 'codex',
          closedMismatchedSessions: 0,
          runtimeProbe: { version: '1.2.3', updateProvider: 'none' },
        }),
      } as any;
    });

    try {
      const { root } = renderAgent({ cliId: 'codex', cliPathOverride: legacyPath });
      act(() => root.findByProps({ 'data-action': 'runtime-custom' }).props.onClick());
      expect(root.findByProps({ 'data-input': 'agentRuntimeExecutable' }).props.value).toBe(legacyPath);
      act(() => root.findByProps({ 'data-input': 'agentRuntimeId' }).props.onChange({ currentTarget: { value: 'legacy-codex' } }));
      act(() => root.findByProps({ dataInput: 'agentRuntimeUpdateProvider' }).props.onChange('none'));
      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(requests).toEqual([{ cliId: 'codex', model: '', reasoningEffort: '', cliRuntime: savedRuntime }]);
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it('hydrates every custom runtime field, including an npm update source', () => {
    const { root } = renderAgent({
      cliId: 'codex',
      cliRuntime: {
        id: 'forge-codex',
        displayName: 'Forge Codex',
        executable: '/opt/forge/bin/forge-codex',
        update: { provider: 'npm', packageName: '@forge/codex' },
      },
    });

    expect(root.findByProps({ 'data-input': 'agentRuntimeMode' }).props.value).toBe('custom');
    expect(root.findByProps({ 'data-input': 'agentRuntimeId' }).props.value).toBe('forge-codex');
    expect(root.findByProps({ 'data-input': 'agentRuntimeDisplayName' }).props.value).toBe('Forge Codex');
    expect(root.findByProps({ 'data-input': 'agentRuntimeExecutable' }).props.value).toBe('/opt/forge/bin/forge-codex');
    expect(root.findByProps({ 'data-input': 'agentRuntimeUpdateProvider' }).props.value).toBe('npm');
    expect(root.findByProps({ 'data-input': 'agentRuntimePackageName' }).props.value).toBe('@forge/codex');
  });

  it('omits cliRuntime when only the model changes on an existing structured runtime', async () => {
    const previousFetch = globalThis.fetch;
    const requests: any[] = [];
    const runtime = { id: 'forge-codex', executable: 'forge-codex', update: { provider: 'none' } };
    (globalThis as any).fetch = vi.fn(async (_url: string, init?: any) => {
      // 模型下拉的 on-demand 探测请求（GET /api/cli-options/models）与本测试
      // 断言的 save 请求无关：返回空静态结果且不记入 requests，避免污染断言。
      if (String(_url).includes('/api/cli-options/models')) return { ok: true, status: 200, json: async () => ({ models: [], source: 'static' }) } as any;
      if (String(_url).includes('/api/dsh/profiles')) return { ok: true, status: 200, json: async () => ({ profiles: [] }) } as any;
      requests.push(JSON.parse(init?.body ?? '{}'));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          cliId: 'codex',
          cliRuntime: runtime,
          cliPathOverride: null,
          wrapperCli: null,
          model: 'gpt-next',
          selectionKey: 'codex',
          closedMismatchedSessions: 0,
        }),
      } as any;
    });

    try {
      const { root } = renderAgent({ cliId: 'codex', cliRuntime: runtime, model: 'gpt-old' });
      act(() => root.findByProps({ 'data-input': 'agentModel' }).props.onChange({ currentTarget: { value: 'gpt-next' } }));
      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(requests).toEqual([{ cliId: 'codex', model: 'gpt-next', reasoningEffort: '' }]);
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it('PUTs a structured custom runtime and surfaces the backend probe', async () => {
    const previousFetch = globalThis.fetch;
    const requests: Array<{ url: string; body: any }> = [];
    const savedRuntime = {
      id: 'forge-codex',
      displayName: 'Forge Codex',
      executable: 'forge-codex',
      update: { provider: 'npm', packageName: '@forge/codex' },
    };
    (globalThis as any).fetch = vi.fn(async (url: string, init?: any) => {
      if (String(url).includes('/api/cli-options/models')) return { ok: true, status: 200, json: async () => ({ models: [], source: 'static' }) } as any;
      if (String(url).includes('/api/dsh/profiles')) return { ok: true, status: 200, json: async () => ({ profiles: [] }) } as any;
      requests.push({ url: String(url), body: JSON.parse(init?.body ?? '{}') });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          cliId: 'codex',
          cliRuntime: savedRuntime,
          wrapperCli: null,
          model: '',
          selectionKey: 'codex',
          runtimeProbe: { version: '1.4.2', updateProvider: 'npm' },
        }),
      } as any;
    });

    try {
      const patchBot = vi.fn();
      const { root } = renderAgent({ cliId: 'codex' }, patchBot);
      act(() => root.findByProps({ 'data-action': 'runtime-custom' }).props.onClick());
      act(() => root.findByProps({ 'data-input': 'agentRuntimeId' }).props.onChange({ currentTarget: { value: ' forge-codex ' } }));
      act(() => root.findByProps({ 'data-input': 'agentRuntimeDisplayName' }).props.onChange({ currentTarget: { value: ' Forge Codex ' } }));
      act(() => root.findByProps({ 'data-input': 'agentRuntimeExecutable' }).props.onChange({ currentTarget: { value: ' forge-codex ' } }));
      act(() => root.findByProps({ dataInput: 'agentRuntimeUpdateProvider' }).props.onChange('npm'));
      act(() => root.findByProps({ 'data-input': 'agentRuntimePackageName' }).props.onChange({ currentTarget: { value: ' @forge/codex ' } }));
      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(requests).toEqual([{
        url: '/api/bots/cli_runtime/agent',
        body: { cliId: 'codex', model: '', reasoningEffort: '', cliRuntime: savedRuntime },
      }]);
      expect(patchBot).toHaveBeenCalledWith('cli_runtime', expect.objectContaining({ cliRuntime: savedRuntime }));
      const probeText = root.findByProps({ 'data-runtime-status': '' }).children.join('');
      expect(probeText).toContain('1.4.2');
      expect(probeText).toContain('npm');
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it('clears the draft after leaving Codex and PUTs null when switching back to official', async () => {
    const previousFetch = globalThis.fetch;
    const requests: any[] = [];
    (globalThis as any).fetch = vi.fn(async (_url: string, init?: any) => {
      // 模型下拉的 on-demand 探测请求（GET /api/cli-options/models）与本测试
      // 断言的 save 请求无关：返回空静态结果且不记入 requests，避免污染断言。
      if (String(_url).includes('/api/cli-options/models')) return { ok: true, status: 200, json: async () => ({ models: [], source: 'static' }) } as any;
      if (String(_url).includes('/api/dsh/profiles')) return { ok: true, status: 200, json: async () => ({ profiles: [] }) } as any;
      requests.push(JSON.parse(init?.body ?? '{}'));
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, cliId: 'codex', cliRuntime: null, wrapperCli: null, model: '', selectionKey: 'codex' }),
      } as any;
    });

    try {
      const { root } = renderAgent({
        cliId: 'codex',
        cliRuntime: { id: 'forge-codex', executable: 'forge-codex', update: { provider: 'none' } },
      });
      act(() => root.findByProps({ dataInput: 'agentCliId' }).props.onChange('traex'));
      expect(root.findAllByProps({ 'data-codex-runtime': '' })).toHaveLength(0);
      act(() => root.findByProps({ dataInput: 'agentCliId' }).props.onChange('codex'));
      expect(root.findByProps({ 'data-input': 'agentRuntimeMode' }).props.value).toBe('official');
      expect(root.findAllByProps({ 'data-input': 'agentRuntimeId' })).toHaveLength(0);

      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(requests[requests.length - 1]).toEqual({ cliId: 'codex', replaceCliSelection: true, model: '', reasoningEffort: '', cliRuntime: null });
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });

  it('shows backend runtime probe errors instead of the generic error code', async () => {
    const previousFetch = globalThis.fetch;
    (globalThis as any).fetch = vi.fn(async () => ({
      ok: false,
      status: 400,
      json: async () => ({
        ok: false,
        error: 'runtime_unavailable',
        message: 'daemon PATH 找不到 forge-codex',
      }),
    }) as any);

    try {
      const { root } = renderAgent({
        cliId: 'codex',
        cliRuntime: { id: 'forge-codex', executable: 'forge-codex', update: { provider: 'none' } },
      });
      await act(async () => {
        root.findByProps({ 'data-action': 'save-agent' }).props.onClick();
        await Promise.resolve();
        await Promise.resolve();
      });
      const runtimeError = root.findByProps({ 'data-runtime-status': '' }).children.join('');
      expect(runtimeError).toContain('daemon PATH 找不到 forge-codex');
      expect(runtimeError).not.toContain('runtime_unavailable');
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });
});

describe('bot onboarding Agent availability warning', () => {
  it('does not hard-disable submit from the PATH-only option-list probe', () => {
    expect(isOnboardingSubmitDisabled(false, 'reuse')).toBe(false);
    expect(isOnboardingSubmitDisabled(false, 'qr')).toBe(false);
    expect(isOnboardingSubmitDisabled(true, 'reuse')).toBe(true);
    expect(isOnboardingSubmitDisabled(false, 'checking')).toBe(true);
  });

  it('keeps a failed local job on the local retry path', () => {
    expect(onboardingRetryMode({ registrationMode: 'local' })).toBe('local');
    expect(onboardingRetryMode({ registrationMode: 'manual' })).toBe('manual');
    expect(onboardingRetryMode({ registrationMode: 'web' })).toBe('web');
    expect(onboardingRetryMode({ registrationMode: 'compat' })).toBe('web');
    expect(isOnboardingSubmitDisabled(false, 'checking', 'manual')).toBe(false);
    expect(isOnboardingSubmitDisabled(true, 'qr', 'manual')).toBe(true);
  });

  it('auto-selects an installed local CLI when claude-code is missing without silently picking API-only mira/riff', () => {
    expect(selectDefaultOnboardingCliId('claude-code', [
      { id: 'claude-code', availabilityStatus: 'available', command: 'claude' },
      { id: 'codex', availabilityStatus: 'available', command: 'codex' },
    ])).toBe('claude-code');

    expect(selectDefaultOnboardingCliId('claude-code', [
      { id: 'claude-code', availabilityStatus: 'unavailable', command: 'claude' },
      { id: 'mira', availabilityStatus: 'available' },
      { id: 'riff', availabilityStatus: 'available' },
      { id: 'codex', availabilityStatus: 'available', command: 'codex' },
    ])).toBe('codex');

    expect(selectDefaultOnboardingCliId('claude-code', [
      { id: 'claude-code', availabilityStatus: 'unavailable', command: 'claude' },
      { id: 'mira', availabilityStatus: 'available' },
      { id: 'riff', availabilityStatus: 'available' },
    ])).toBe('claude-code');
  });

  it('shows OverviewPage 0-bot onboarding banner only when confirmed authed, bootstrapped, and 0 configured bots', () => {
    expect(shouldShowZeroBotOnboardingBanner({
      authed: true,
      groupsLoaded: true,
      bootstrapped: true,
      cardCount: 0,
      configuredBotCount: 0,
    })).toBe(true);
    expect(shouldShowZeroBotOnboardingBanner({
      authed: true,
      groupsLoaded: true,
      bootstrapped: true,
      cardCount: 0,
      configuredBotCount: null,
    })).toBe(false);
    expect(shouldShowZeroBotOnboardingBanner({
      authed: true,
      groupsLoaded: true,
      bootstrapped: true,
      cardCount: 0,
      configuredBotCount: 1,
    })).toBe(false);
    expect(shouldShowZeroBotOnboardingBanner({
      authed: false,
      groupsLoaded: true,
      bootstrapped: true,
      cardCount: 0,
      configuredBotCount: 0,
    })).toBe(false);
  });

  it('queues a follow-up refreshConfiguredBotCount fetch when invalidated mid-flight so stale 0 cannot overwrite 1', async () => {
    ui.authed = true;
    ui.setConfiguredBotCount(0);
    let resolveFirst!: (res: Response) => void;
    let markFirstEntered!: () => void;
    const firstEntered = new Promise<void>(resolve => { markFirstEntered = resolve; });
    let calls = 0;
    const mockFetch = vi.fn((_url: string | URL | Request) => {
      calls += 1;
      if (calls === 1) {
        return new Promise<Response>(resolve => {
          resolveFirst = resolve;
          markFirstEntered();
        });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ authed: true, configuredBotCount: 1 }),
      } as Response);
    }) as unknown as typeof fetch;

    const first = ui.refreshConfiguredBotCount(mockFetch);
    await firstEntered;
    // Onboarding completes while first /api/settings fetch is still pending.
    const second = ui.refreshConfiguredBotCount(mockFetch);
    resolveFirst({
      ok: true,
      json: async () => ({ authed: true, configuredBotCount: 0 }),
    } as Response);
    await Promise.all([first, second]);

    expect(calls).toBe(2);
    expect(ui.configuredBotCount).toBe(1);
  });
});

describe('owner group follow transport gate', () => {
  it('shows an unavailable explanation for apiOnly while preserving Feishu controls', () => {
    const render = (apiOnly: boolean) => {
      let renderer!: TestRenderer.ReactTestRenderer;
      act(() => {
        renderer = TestRenderer.create(React.createElement(OwnerGroupFollowControls, {
          bot: { larkAppId: apiOnly ? 'local_x' : 'cli_x', apiOnly },
          patchBot: vi.fn(),
        }));
      });
      return renderer;
    };
    const local = render(true);
    expect(local.root.findAll(node => node.props['data-owner-group-follow'] !== undefined)).toHaveLength(0);
    expect(local.root.findAll(node => node.props['data-owner-group-follow-unavailable'] !== undefined)).toHaveLength(1);
    act(() => { local.unmount(); });

    const feishu = render(false);
    expect(feishu.root.findAll(node => node.props['data-owner-group-follow'] !== undefined)).toHaveLength(1);
    expect(feishu.root.findAll(node => node.props['data-owner-group-follow-unavailable'] !== undefined)).toHaveLength(0);
    act(() => { feishu.unmount(); });
  });
});

describe('owner group follow rule editor', () => {
  const defect = { field: 'name', op: 'endsWith', pattern: '[缺陷同步群]' } as const;
  const alertDescription = { field: 'description', op: 'regex', pattern: '报警处理群|告警处理|值班处理|alarm group|incident triage' } as const;
  const closed = { field: 'name', op: 'contains', pattern: '[已关单]' } as const;
  function render(config?: BotDefaultsRow['ownerGroupFollow'], defaultOncallEnabled = false) {
    let bot: BotDefaultsRow = { larkAppId: 'cli_follow', ownerGroupFollow: config, defaultOncall: { enabled: defaultOncallEnabled } };
    let renderer!: TestRenderer.ReactTestRenderer;
    const request = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      return new Response(JSON.stringify({ ok: true, ownerGroupFollow: normalizeOwnerGroupFollowConfig(body.ownerGroupFollow) ?? null }));
    });
    vi.stubGlobal('fetch', request);
    const element = (): React.ReactElement => React.createElement(OwnerGroupFollowControls, {
      bot,
      patchBot: (appId, patch) => {
        if (appId !== bot.larkAppId) return;
        bot = typeof patch === 'function' ? patch(bot) : { ...bot, ...patch };
        renderer.update(element());
      },
    });
    act(() => { renderer = TestRenderer.create(element()); });
    const action = (name: string) => renderer.root.findByProps({ 'data-action': name });
    const click = (name: string) => act(() => { action(name).props.onClick(); });
    return {
      renderer, request, action, click,
      preset: (name: string) => renderer.root.findByProps({ 'data-owner-group-follow-preset': name }),
      list: (list: 'includeRules' | 'excludeRules') => renderer.root.findByProps({ 'data-owner-group-follow-rules': list }),
      patterns: (list: 'includeRules' | 'excludeRules') => renderer.root
        .findByProps({ 'data-owner-group-follow-rules': list }).findAllByProps({ 'data-input': 'ownerGroupFollowRulePattern' })
        .map(node => node.props.value),
      input: (name: string) => renderer.root.findByProps({ 'data-input': name }),
      status: () => renderer.root.findByProps({ 'data-owner-group-follow-status': '' }).children.join(''),
      async save() { await act(async () => { action('save-owner-group-follow-exclusions').props.onClick(); }); },
      async toggle(checked: boolean) {
        await act(async () => { action('toggle-owner-group-follow').props.onChange({ currentTarget: { checked } }); });
      },
      lastBody() { return JSON.parse(request.mock.lastCall![1].body as string).ownerGroupFollow; },
      updateBot(next: BotDefaultsRow) { act(() => { bot = next; renderer.update(element()); }); },
    };
  }
  const type = (node: TestRenderer.ReactTestInstance, value: string) => act(() => node.props.onChange({ currentTarget: { value } }));

  it('edits the Oncall member limit and keeps the saved value when toggling follow', async () => {
    const h = render({ enabled: true });
    const input = () => h.input('ownerGroupFollowMaxOncallChatMembers');
    expect(input().props.value).toBe('50');
    for (const invalid of ['', '0', '-3', '4.5', '9007199254740992']) {
      type(input(), invalid);
      await h.save();
      expect(h.request).not.toHaveBeenCalled();
    }
    type(input(), '25');
    await h.save();
    expect(h.lastBody()).toMatchObject({ enabled: true, maxOncallChatMembers: 25 });
    await h.toggle(false);
    expect(h.lastBody()).toEqual({ enabled: false, maxOncallChatMembers: 25 });
    type(input(), '50');
    await h.save();
    expect(h.lastBody()).not.toHaveProperty('maxOncallChatMembers');
    expect(input().props.value).toBe('50');
  });

  it('switches scope with presets, deduplicates repeated clicks and clears only the include rules in all mode', async () => {
    const h = render({ enabled: true, pollIntervalSeconds: 90, excludeChatIds: ['oc_legacy'] });
    expect(h.action('owner-group-follow-scope-all').props['aria-pressed']).toBe(true);
    expect(h.renderer.root.findAllByProps({ 'data-owner-group-follow-rules': 'includeRules' })).toHaveLength(0);
    act(() => h.preset('exclude-closed').props.onClick());
    expect(h.action('owner-group-follow-scope-all').props['aria-pressed']).toBe(true);
    for (const name of ['defect-sync', 'alert-description', 'alert-description', 'generic-alert']) act(() => h.preset(name).props.onClick());
    expect(h.action('owner-group-follow-scope-filtered').props['aria-pressed']).toBe(true);
    expect(h.preset('alert-description').props).toMatchObject({ 'aria-pressed': true, className: 'is-applied' });
    expect(h.patterns('includeRules')).toEqual([
      defect.pattern, alertDescription.pattern, '告警|报警|故障|oncall|incident|🚨',
    ]);
    expect(h.patterns('excludeRules')).toEqual([closed.pattern]);
    type(h.input('ownerGroupFollowExcluded'), 'oc_legacy\noc_new');
    await h.save();
    expect(h.request.mock.lastCall?.[0]).toBe('/api/bots/cli_follow/owner-group-follow');
    expect(h.request.mock.lastCall?.[1].method).toBe('PUT');
    expect(h.lastBody()).toEqual({
      enabled: true, pollIntervalSeconds: 90, excludeChatIds: ['oc_legacy', 'oc_new'],
      includeRules: [defect, alertDescription,
        { field: 'any', op: 'regex', pattern: '告警|报警|故障|oncall|incident|🚨' },
      ],
      excludeRules: [closed],
    });
    h.click('owner-group-follow-scope-all');
    expect(h.renderer.root.findAllByProps({ 'data-owner-group-follow-rules': 'includeRules' })).toHaveLength(0);
    await h.save();
    expect(h.lastBody()).toEqual({ enabled: true, pollIntervalSeconds: 90, excludeChatIds: ['oc_legacy', 'oc_new'], excludeRules: [closed] });
  });

  it('allows manual editing and blocks saving an empty, invalid or unsafe rule', async () => {
    const h = render({ includeRules: [defect] });
    expect(h.action('owner-group-follow-scope-filtered').props['aria-pressed']).toBe(true);
    act(() => h.list('includeRules').findByProps({ className: 'ogf-remove-btn' }).props.onClick());
    await h.save();
    expect(h.status()).toMatch(/至少添加一条有效的包含规则|at least one valid include rule/);
    expect(h.request).not.toHaveBeenCalled();

    h.click('owner-group-follow-add-includeRules');
    h.click('owner-group-follow-add-excludeRules');
    const include = () => h.list('includeRules');
    const exclude = () => h.list('excludeRules');
    const includePattern = () => include().findByProps({ 'data-input': 'ownerGroupFollowRulePattern' });
    const excludePattern = () => exclude().findByProps({ 'data-input': 'ownerGroupFollowRulePattern' });
    type(include().findByProps({ 'data-input': 'ownerGroupFollowRuleField' }), 'description');
    type(include().findByProps({ 'data-input': 'ownerGroupFollowRuleOp' }), 'regex');
    type(includePattern(), '^Auto-created');
    act(() => include().findByProps({ className: 'ogf-case-btn' }).props.onClick());
    expect(include().findByProps({ className: 'ogf-case-btn' }).props['aria-pressed']).toBe(true);
    expect(includePattern().props.className).toBe('is-mono');

    type(exclude().findByProps({ 'data-input': 'ownerGroupFollowRuleOp' }), 'regex');
    type(excludePattern(), '[');
    expect(excludePattern().props['aria-invalid']).toBe(true);
    expect(exclude().findByProps({ className: 'ogf-rule-error' }).children.join('')).toMatch(/语法有误|syntax error/);
    await h.save();
    expect(h.request).not.toHaveBeenCalled();
    type(excludePattern(), '(a|aa)+');
    expect(exclude().findByProps({ className: 'ogf-rule-error' }).children.join('')).toMatch(/高风险|risky repetition/);
    await h.save();
    expect(h.request).not.toHaveBeenCalled();
    type(excludePattern(), '^Internal');
    expect(excludePattern().props['aria-invalid']).toBe(false);
    act(() => exclude().findByProps({ className: 'ogf-remove-btn' }).props.onClick());
    expect(h.patterns('excludeRules')).toEqual([]);
    await h.save();
    expect(h.lastBody()).toEqual({
      excludeChatIds: [], includeRules: [{ field: 'description', op: 'regex', pattern: '^Auto-created', caseSensitive: true }],
    });
  });

  it('tests the unsaved draft against sample metadata and reports the winning rule', () => {
    const h = render();
    expect(h.renderer.root.findByType('details').props.open).toBeUndefined();
    act(() => h.preset('defect-sync').props.onClick());
    act(() => h.preset('alert-description').props.onClick());
    act(() => h.preset('exclude-closed').props.onClick());
    const result = () => h.renderer.root.findByType('output');
    type(h.input('ownerGroupFollowTestName'), '日常讨论');
    expect(result().props.className).toContain('is-skip');
    expect(result().children.join('')).toMatch(/未命中任何包含规则|No include rule matched/);
    type(h.input('ownerGroupFollowTestDescription'), 'Auto-created alarm group for latency triage');
    expect(result().props.className).toContain('is-match');
    expect(result().children.join('')).toMatch(/(?:命中包含规则|Matched include rule) #2/);
    type(h.input('ownerGroupFollowTestName'), '[已关单] 日常讨论');
    expect(result().props.className).toContain('is-skip');
    expect(result().children.join('')).toMatch(/(?:命中排除规则|Matched exclude rule) #1/);
    expect(h.request).not.toHaveBeenCalled();
  });
  it('keeps a matching Oncall preview conditional on the actual chat member count', () => {
    const h = render(undefined, true);
    const result = () => h.renderer.root.findByType('output').children.join('');
    const countCheck = /人数检查|member count/i;
    expect(result()).toMatch(countCheck);
    act(() => h.preset('defect-sync').props.onClick());
    type(h.input('ownerGroupFollowTestName'), 'Example [缺陷同步群]');
    expect(result()).toMatch(/(?:命中包含规则|Matched include rule) #1/);
    expect(result()).toMatch(countCheck);
    type(h.input('ownerGroupFollowTestName'), 'Unrelated');
    expect(result()).toMatch(/未命中任何包含规则|No include rule matched/);
    expect(result()).not.toMatch(countCheck);
  });

  it('toggles only saved settings and resets draft on authoritative filter changes and bot switches', async () => {
    const saved = { enabled: true, pollIntervalSeconds: 90, includeRules: [defect], excludeRules: [closed], excludeChatIds: ['oc_saved'] };
    const h = render(saved);
    expect(h.action('owner-group-follow-toggle-exclude-rules').props['aria-expanded']).toBe(true);
    h.click('owner-group-follow-toggle-exclude-rules');
    expect(h.patterns('excludeRules')).toEqual([]);
    h.click('owner-group-follow-toggle-exclude-rules');
    expect(h.patterns('excludeRules')).toEqual([closed.pattern]);
    act(() => h.preset('alert-description').props.onClick());
    type(h.input('ownerGroupFollowExcluded'), 'oc_draft');
    await h.toggle(false);
    expect(h.lastBody()).toEqual({ ...saved, enabled: false });
    expect(h.patterns('includeRules')).toHaveLength(2);
    expect(h.input('ownerGroupFollowExcluded').props.value).toBe('oc_draft');
    h.updateBot({ larkAppId: 'cli_follow', ownerGroupFollow: { ...saved, excludeChatIds: ['oc_remote'] } });
    expect(h.patterns('includeRules')).toEqual([defect.pattern]);
    expect(h.input('ownerGroupFollowExcluded').props.value).toBe('oc_remote');
    type(h.input('ownerGroupFollowTestName'), 'draft test');
    h.updateBot({ larkAppId: 'cli_new', ownerGroupFollow: { excludeRules: [closed] } });
    expect(h.action('owner-group-follow-scope-all').props['aria-pressed']).toBe(true);
    expect(h.patterns('excludeRules')).toEqual([closed.pattern]);
    expect(h.input('ownerGroupFollowExcluded').props.value).toBe('');
    expect(h.input('ownerGroupFollowTestName').props.value).toBe('');
  });
});

describe('riff CLI switch persistence (PR #467 P1)', () => {
  it('save-riff saves the riff config first, then persists the CLI selection (PUT /riff → /agent)', async () => {
    const requests: Array<{ method: string; url: string; body: any }> = [];
    (globalThis as any).fetch = async (url: string, init?: any) => {
      requests.push({ method: init?.method ?? 'GET', url: String(url), body: init?.body ? JSON.parse(init.body) : undefined });
      const body = String(url).endsWith('/agent')
        ? { ok: true, cliId: 'riff', wrapperCli: null, model: '', selectionKey: 'riff' }
        : { ok: true, riff: JSON.stringify({ baseUrl: 'https://riff.example' }) };
      return { ok: true, status: 200, json: async () => body } as any;
    };
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(BotAgentSection, {
        bot: { larkAppId: 'cli_x', cliId: 'codex', model: '' },
        sessionFallback: 'codex',
        cliState: {
          options: [
            { id: 'codex', label: 'Codex' },
            { id: 'riff', label: 'Riff' },
          ],
          ttadkModelDefault: 'glm-5.1',
          ttadkModelSuggestions: [],
        },
        patchBot: () => undefined,
      }));
    });
    const root = renderer.root;
    // 下拉切到 riff → RiffSection 出现，「保存 Agent」按钮隐藏
    // （DropdownField 是自定义组件：按组件 prop dataInput 定位并调用其 onChange）
    act(() => { root.findByProps({ dataInput: 'agentCliId' }).props.onChange('riff'); });
    expect(root.findAllByProps({ 'data-action': 'save-agent' })).toHaveLength(0);
    // Riff Agent 下拉默认 codex，支持切换到 claude；切到 claude 后模型建议列表同步切换。
    expect(root.findByProps({ dataInput: 'riff-agent' }).props.value).toBe('codex');
    act(() => { root.findByProps({ dataInput: 'riff-agent' }).props.onChange('claude'); });
    const datalistOptions = root.findByType('datalist').findAllByType('option').map(o => o.props.value);
    expect(datalistOptions).toContain('gemini-4-neon');
    expect(datalistOptions).toContain('glm-5.3');
    // 运行环境选择 CN、思考等级选择 xhigh → 保存的 PUT /riff 必须一起携带
    // sandboxCluster / agent / reasoningEffort。
    act(() => { root.findByProps({ dataInput: 'riff-sandbox-cluster' }).props.onChange('cn'); });
    act(() => { root.findByProps({ dataInput: 'riff-reasoning-effort' }).props.onChange('xhigh'); });
    const baseUrlInput = root.findByProps({ 'data-input': 'riff-base-url' });
    act(() => { baseUrlInput.props.onChange({ currentTarget: { value: 'https://riff.example' } }); });
    // 点「保存 Riff 配置」→ 先 PUT /riff 存配置，成功后再 PUT /agent 落盘
    // cliId=riff（反过来会在 /riff 失败时留下已切 riff+空配置+旧会话被关的半配置态）
    await act(async () => { await root.findByProps({ 'data-action': 'save-riff' }).props.onClick(); });
    const puts = requests.filter(r => r.method === 'PUT');
    expect(puts.map(r => r.url.split('/').pop())).toEqual(['riff', 'agent']);
    expect(puts[1]!.body).toEqual({ cliId: 'riff', model: '' });
    expect(JSON.parse(puts[0]!.body.riff)).toMatchObject({ sandboxCluster: 'cn', agent: 'claude', reasoningEffort: 'xhigh' });
  });

  it('clears an explicitly configured model on either Riff agent transition before saving', async () => {
    const requests: Array<{ method: string; url: string; body: any }> = [];
    (globalThis as any).fetch = async (url: string, init?: any) => {
      requests.push({ method: init?.method ?? 'GET', url: String(url), body: init?.body ? JSON.parse(init.body) : undefined });
      const body = String(url).endsWith('/agent')
        ? { ok: true, cliId: 'riff', wrapperCli: null, model: '', selectionKey: 'riff' }
        : { ok: true, riff: init?.body ? JSON.parse(init.body).riff : JSON.stringify({}) };
      return { ok: true, status: 200, json: async () => body } as any;
    };
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(BotAgentSection, {
        bot: {
          larkAppId: 'cli_riff_agent_model', cliId: 'riff', model: '',
          riff: {
            baseUrl: 'https://riff.example', sandboxCluster: 'cn', agent: 'codex',
            model: 'gpt-5.5', reasoningEffort: 'high',
          },
        },
        sessionFallback: 'riff',
        cliState: {
          options: [{ id: 'codex', label: 'Codex' }, { id: 'riff', label: 'Riff' }],
          ttadkModelDefault: 'glm-5.1',
          ttadkModelSuggestions: [],
        },
        patchBot: () => undefined,
      }));
    });
    const root = renderer.root;
    expect(root.findByProps({ dataInput: 'riff-agent' }).props.value).toBe('codex');
    expect(root.findByProps({ 'data-input': 'riff-model' }).props.value).toBe('gpt-5.5');

    act(() => { root.findByProps({ dataInput: 'riff-agent' }).props.onChange('claude'); });
    expect(root.findByProps({ 'data-input': 'riff-model' }).props.value).toBe('');
    expect(root.findByProps({ dataInput: 'riff-reasoning-effort' }).props.value).toBe('high');

    // The reset is deliberately unconditional, not based on either suggestion list.
    act(() => { root.findByProps({ 'data-input': 'riff-model' }).props.onChange({ currentTarget: { value: 'glm-5.3' } }); });
    act(() => { root.findByProps({ dataInput: 'riff-agent' }).props.onChange('codex'); });
    expect(root.findByProps({ 'data-input': 'riff-model' }).props.value).toBe('');
    act(() => { root.findByProps({ dataInput: 'riff-agent' }).props.onChange('claude'); });

    await act(async () => { await root.findByProps({ 'data-action': 'save-riff' }).props.onClick(); });
    const put = requests.find(r => r.method === 'PUT' && r.url.endsWith('/riff'))!;
    const saved = JSON.parse(put.body.riff);
    expect(saved).toMatchObject({
      baseUrl: 'https://riff.example', sandboxCluster: 'cn', agent: 'claude', reasoningEffort: 'high',
    });
    expect(saved).not.toHaveProperty('model');
  });

  it('resets the native-subagent editor from the authoritative Trae-to-Riff response', async () => {
    const previousFetch = globalThis.fetch;
    const agentRequests: any[] = [];
    (globalThis as any).fetch = async (url: string, init?: any) => {
      if (String(url).includes('/api/cli-options/models')) {
        return { ok: true, status: 200, json: async () => ({ models: [], source: 'static' }) } as any;
      }
      if (String(url).endsWith('/agent')) {
        const body = JSON.parse(init?.body ?? '{}');
        agentRequests.push(body);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            cliId: body.cliId,
            wrapperCli: null,
            model: '',
            reasoningEffort: null,
            selectionKey: body.cliId,
            nativeSubagentRuntime: null,
          }),
        } as any;
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, riff: JSON.stringify({ baseUrl: 'https://riff.example' }) }) } as any;
    };
    try {
      const patchBot = vi.fn();
      let renderer!: TestRenderer.ReactTestRenderer;
      act(() => {
        renderer = TestRenderer.create(React.createElement(BotAgentSection, {
          bot: {
            larkAppId: 'cli_x', cliId: 'traex', agentSelectionKey: 'traex', reasoningEffort: 'high',
            nativeSubagentRuntime: { model: { mode: 'custom', value: 'GPT-5.6-Sol' }, reasoningEffort: { mode: 'custom', value: 'ultra' } },
          },
          sessionFallback: 'traex',
          cliState: {
            options: [{ id: 'traex', label: 'TraeX' }, { id: 'riff', label: 'Riff' }],
            ttadkModelDefault: '', ttadkModelSuggestions: [],
          },
          patchBot,
        }));
      });
      const root = renderer.root;
      act(() => root.findByProps({ dataInput: 'agentCliId' }).props.onChange('riff'));
      await act(async () => { await root.findByProps({ 'data-action': 'save-riff' }).props.onClick(); });
      expect(patchBot).toHaveBeenCalledWith('cli_x', expect.objectContaining({ reasoningEffort: undefined }));
      act(() => root.findByProps({ dataInput: 'agentCliId' }).props.onChange('traex'));
      expect(root.findByProps({ dataInput: 'nativeSubagentModelMode' }).props.value).toBe('passthrough');
      expect(root.findByProps({ dataInput: 'nativeSubagentReasoningEffortMode' }).props.value).toBe('passthrough');
      expect(root.findByProps({ dataInput: 'agentReasoningEffort' }).props.value).toBe('');
      await act(async () => { await root.findByProps({ 'data-action': 'save-agent' }).props.onClick(); });
      expect(agentRequests).toHaveLength(2);
      expect(agentRequests[1]).toMatchObject({ cliId: 'traex', reasoningEffort: '' });
    } finally {
      (globalThis as any).fetch = previousFetch;
    }
  });
});

describe('riff save consumes the agent-switch close summary', () => {
  function renderRiff(agentBody: any, agentStatus = 200) {
    const patchBot = vi.fn();
    (globalThis as any).fetch = async (url: string) => (String(url).endsWith('/agent')
      ? { ok: agentStatus === 200, status: agentStatus, json: async () => agentBody } as any
      : { ok: true, status: 200, json: async () => ({ ok: true, riff: JSON.stringify({ baseUrl: 'https://riff.example' }) }) } as any);
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(BotAgentSection, {
        bot: { larkAppId: 'cli_riff_sum', cliId: 'codex', model: '' },
        sessionFallback: 'codex',
        cliState: {
          options: [{ id: 'codex', label: 'Codex' }, { id: 'riff', label: 'Riff' }],
          ttadkModelDefault: 'glm-5.1',
          ttadkModelSuggestions: [],
        },
        patchBot,
      }));
    });
    act(() => { renderer.root.findByProps({ dataInput: 'agentCliId' }).props.onChange('riff'); });
    return { root: renderer.root, patchBot };
  }

  it('200 + residual: shows the id in the RIFF status and is not green', async () => {
    // setAgentStatus is rendered in the !isRiff branch, so a residual reported
    // there while Riff is selected is invisible. It has to land on this section.
    const { root } = renderRiff({
      ok: true,
      cliId: 'riff',
      wrapperCli: null,
      model: '',
      selectionKey: 'riff',
      closedMismatchedSessions: 1,
      closedMismatchedResidual: 1,
      closedMismatchedResidualTaskIds: ['mojo-parked-9'],
    });

    await act(async () => { await root.findByProps({ 'data-action': 'save-riff' }).props.onClick(); });

    const status = root.findByProps({ 'data-riff-status': '' });
    expect(status.children.join('')).toContain('mojo-parked-9');
    expect(status.children.join('')).not.toContain('✓');
  });

  it('409 aborted switch: shows Agent-not-switched + id, and does not patch cliId', async () => {
    const { root, patchBot } = renderRiff({
      ok: false,
      error: 'agent_switch_close_failed',
      closedMismatchedSessions: 1,
      closedMismatchedResidual: 1,
      closedMismatchedFailed: 1,
      closedMismatchedResidualTaskIds: ['mojo-parked-9'],
    }, 409);

    await act(async () => { await root.findByProps({ 'data-action': 'save-riff' }).props.onClick(); });

    const text = root.findByProps({ 'data-riff-status': '' }).children.join('');
    // Riff-specific truth: the /riff write already succeeded, so it must NOT claim
    // the config is unchanged — only the Agent selection failed to switch.
    expect(text).toContain('Riff 配置已保存');
    expect(text).toContain('Agent 选择未切换');
    expect(text).toContain('mojo-parked-9');
    // Exactly one status icon (the key used to carry its own ✗ as well).
    expect(text.match(/✗/g)?.length ?? 0).toBe(1);
    // The /riff write succeeded, but cliId must NOT be flipped to riff.
    expect(patchBot.mock.calls.some(c => (c[1] as any)?.cliId === 'riff')).toBe(false);
  });
});

describe('Codex App history switch', () => {
  it('keeps the clean-history control visible when the nested Codex dependency is unavailable', () => {
    let agentRenderer!: TestRenderer.ReactTestRenderer;
    let displayRenderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      agentRenderer = TestRenderer.create(React.createElement(BotAgentSection, {
        bot: { larkAppId: 'cli_codex_app_missing', cliId: 'codex-app', model: '' },
        sessionFallback: 'codex-app',
        cliState: {
          options: [{
            id: 'codex-app',
            label: 'Codex App',
            available: false,
            command: 'codex',
            availabilityReason: '找不到嵌套 codex',
          }],
          ttadkModelDefault: 'glm-5.1',
          ttadkModelSuggestions: [],
        },
        patchBot: () => undefined,
      }));
      displayRenderer = TestRenderer.create(React.createElement(CodexAppDisplaySection, {
        bot: { larkAppId: 'cli_codex_app_missing', cliId: 'codex-app' },
        putCardPref: vi.fn(),
      }));
    });

    expect(agentRenderer.root.findByProps({ className: 'hint-warn' }).children.join('')).toContain('codex');
    expect(displayRenderer.root.findByProps({ 'data-action': 'toggle-codex-app-clean-input' }).props.checked).toBe(false);
    expect(displayRenderer.root.findByProps({ 'data-action': 'toggle-codex-browser' }).props.checked).toBe(false);
  });

  it('renders a real default-off Codex App history switch and persists the opt-in', async () => {
    const putCardPref = vi.fn(async () => ({
      ok: true,
      status: 200,
      body: { ok: true, codexAppCleanInput: true },
    }));
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(CodexAppDisplaySection, {
        bot: { larkAppId: 'cli_codex_app', cliId: 'codex-app' },
        putCardPref,
      }));
    });

    const toggle = renderer.root.findByProps({ 'data-action': 'toggle-codex-app-clean-input' });
    expect(toggle.props.checked).toBe(false);
    const renderedText = JSON.stringify(renderer.toJSON());
    expect(renderedText).toContain('只影响 Codex App');
    expect(renderedText).toContain('默认关闭，保持原有兼容行为');

    await act(async () => {
      toggle.props.onChange({ currentTarget: { checked: true } });
      await Promise.resolve();
    });
    expect(putCardPref).toHaveBeenCalledWith({ codexAppCleanInput: true });
    expect(renderer.root.findByProps({ 'data-action': 'toggle-codex-app-clean-input' }).props.checked).toBe(true);
  });

  it('rolls the Codex App history switch back when persistence fails', async () => {
    const putCardPref = vi.fn(async () => ({
      ok: false,
      status: 500,
      body: { error: 'write_failed' },
    }));
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(CodexAppDisplaySection, {
        bot: { larkAppId: 'cli_codex_app', cliId: 'codex-app' },
        putCardPref,
      }));
    });

    const toggle = renderer.root.findByProps({ 'data-action': 'toggle-codex-app-clean-input' });
    await act(async () => {
      toggle.props.onChange({ currentTarget: { checked: true } });
      await Promise.resolve();
    });

    expect(renderer.root.findByProps({ 'data-action': 'toggle-codex-app-clean-input' }).props.checked).toBe(false);
    expect(renderer.root.findByProps({ 'data-codex-app-clean-input-status': '' }).children.join(''))
      .toContain('write_failed');
  });

  it('disables origin delegation without the browser bridge and saves an explicit opt-in', async () => {
    const putCardPref = vi.fn(async () => ({ ok: true, status: 200, body: { ok: true, codexBrowserAutoApproveOrigins: true } }));
    let renderer!: TestRenderer.ReactTestRenderer;
    const render = (enabled: boolean) => React.createElement(CodexAppDisplaySection, {
      bot: { larkAppId: 'cli_browser_policy', cliId: 'codex-app', codexBrowser: enabled },
      putCardPref,
    });
    act(() => { renderer = TestRenderer.create(render(false)); });
    const toggle = () => renderer.root.findByProps({ 'data-action': 'toggle-codex-browser-auto-approve-origins' });
    expect(toggle().props.disabled).toBe(true);
    expect(toggle().props.checked).toBe(false);
    act(() => { renderer.update(render(true)); });
    expect(toggle().props.disabled).toBe(false);
    await act(async () => { toggle().props.onChange({ currentTarget: { checked: true } }); await Promise.resolve(); });
    expect(putCardPref).toHaveBeenCalledWith({ codexBrowserAutoApproveOrigins: true });
    expect(toggle().props.checked).toBe(true);
  });

  it('rolls origin delegation back when the bot setting cannot be saved', async () => {
    const putCardPref = vi.fn(async () => ({ ok: false, status: 500, body: { error: 'write_failed' } }));
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => { renderer = TestRenderer.create(React.createElement(CodexAppDisplaySection, {
      bot: { larkAppId: 'cli_browser_policy', cliId: 'codex-app', codexBrowser: true }, putCardPref,
    })); });
    const toggle = () => renderer.root.findByProps({ 'data-action': 'toggle-codex-browser-auto-approve-origins' });
    await act(async () => { toggle().props.onChange({ currentTarget: { checked: true } }); await Promise.resolve(); });
    expect(toggle().props.checked).toBe(false);
  });

  it('renders and persists the default-off Codex browser bridge switch', async () => {
    const putCardPref = vi.fn(async () => ({
      ok: true,
      status: 200,
      body: { ok: true, codexBrowser: true },
    }));
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(CodexAppDisplaySection, {
        bot: { larkAppId: 'cli_codex_browser', cliId: 'codex-app' },
        putCardPref,
      }));
    });

    const toggle = renderer.root.findByProps({ 'data-action': 'toggle-codex-browser' });
    expect(toggle.props.checked).toBe(false);
    expect(JSON.stringify(renderer.toJSON())).toContain('浏览器桥接');

    await act(async () => {
      toggle.props.onChange({ currentTarget: { checked: true } });
      await Promise.resolve();
    });
    expect(putCardPref).toHaveBeenCalledWith({ codexBrowser: true });
    expect(renderer.root.findByProps({ 'data-action': 'toggle-codex-browser' }).props.checked).toBe(true);
  });
});

it('lets a Lark bot opt into adaptive replies without changing streaming preferences', async () => {
  const putCardPref = vi.fn(async (patch: Record<string, boolean>) => ({
    ok: true, status: 200, body: { ok: true, ...patch },
  }));
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(React.createElement(CardBehaviorSection, {
      bot: { larkAppId: 'cli_adaptive' }, putCardPref,
    }));
  });
  const toggle = () => renderer.root.findByProps({ 'data-action': 'toggle-adaptive-replies' });
  expect(toggle().props.checked).toBe(false);
  await act(async () => { toggle().props.onChange({ currentTarget: { checked: true } }); });
  expect(putCardPref).toHaveBeenCalledWith({ adaptiveReplies: true });
  expect(toggle().props.checked).toBe(true);
});

describe('reply-card usage display mode', () => {
  it('defaults to streaming and persists explicit footer/off changes', async () => {
    const putCardPref = vi.fn(async (patch: Record<string, string>) => ({
      ok: true,
      status: 200,
      body: { ok: true, ...patch },
    }));
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(CardBehaviorSection, {
        bot: { larkAppId: 'cli_usage', usageSupported: true },
        putCardPref,
      }));
    });

    const menu = () => renderer.root.findByProps({ id: 'bd-menu-usageDisplay' });
    expect(menu().props.value).toBe('streaming');

    await act(async () => {
      menu().props.onChange('footer');
      await Promise.resolve();
    });
    expect(putCardPref).toHaveBeenLastCalledWith({ usageDisplay: 'footer' });
    expect(menu().props.value).toBe('footer');

    await act(async () => {
      menu().props.onChange('off');
      await Promise.resolve();
    });
    expect(putCardPref).toHaveBeenLastCalledWith({ usageDisplay: 'off' });
    expect(menu().props.value).toBe('off');
  });

  it('rolls back when persistence fails', async () => {
    const putCardPref = vi.fn(async () => ({
      ok: false,
      status: 500,
      body: { error: 'write_failed' },
    }));
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(CardBehaviorSection, {
        bot: { larkAppId: 'cli_usage', usageSupported: true },
        putCardPref,
      }));
    });

    const menu = () => renderer.root.findByProps({ id: 'bd-menu-usageDisplay' });
    await act(async () => {
      menu().props.onChange('off');
      await Promise.resolve();
    });

    expect(menu().props.value).toBe('streaming');
    expect(renderer.root.findByProps({ 'data-card-pref-status': '' }).children.join(''))
      .toContain('write_failed');
  });

  it('toggles showUsageQuota independently and keeps token controls for CLIs without rolling quotas', async () => {
    const putCardPref = vi.fn(async (patch: Record<string, unknown>) => ({
      ok: true,
      status: 200,
      body: { ok: true, ...patch },
    }));
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(CardBehaviorSection, {
        bot: { larkAppId: 'cli_quota', cliId: 'claude-code', usageSupported: true, usageQuotaSupported: true },
        putCardPref,
      }));
    });
    const toggle = () => renderer.root.findByProps({ 'data-action': 'toggle-show-usage-quota' });
    expect(toggle().props.checked).toBe(true);

    await act(async () => {
      toggle().props.onChange({ currentTarget: { checked: false } });
      await Promise.resolve();
    });
    expect(putCardPref).toHaveBeenLastCalledWith({ showUsageQuota: false });
    expect(toggle().props.checked).toBe(false);

    // Rollback on failure
    putCardPref.mockResolvedValueOnce({ ok: false, status: 500, body: { error: 'write_failed' } });
    await act(async () => {
      toggle().props.onChange({ currentTarget: { checked: true } });
      await Promise.resolve();
    });
    expect(toggle().props.checked).toBe(false);

    act(() => {
      renderer.update(React.createElement(CardBehaviorSection, {
        bot: { larkAppId: 'cli_quota', cliId: 'codex', usageSupported: true, usageQuotaSupported: false },
        putCardPref,
      }));
    });
    expect(renderer.root.findAllByProps({ 'data-action': 'toggle-show-usage-quota' })).toHaveLength(0);
    expect(renderer.root.findByProps({ id: 'bd-menu-usageDisplay' })).toBeDefined();

    act(() => {
      renderer.update(React.createElement(CardBehaviorSection, {
        bot: { larkAppId: 'cli_quota', cliId: 'codex', usageSupported: true, usageQuotaSupported: true },
        putCardPref,
      }));
    });
    expect(toggle().props.checked).toBe(false);
  });
});

describe('card behavior defaults', () => {
  it('defaults to automatic cards while keeping explicit card-off controls usable', () => {
    let existing!: TestRenderer.ReactTestRenderer;
    let cardOff!: TestRenderer.ReactTestRenderer;
    const putCardPref = vi.fn(async () => ({ ok: true, status: 200, body: { ok: true } }));

    act(() => {
      existing = TestRenderer.create(React.createElement(CardBehaviorSection, {
        bot: { larkAppId: 'cli_existing' },
        putCardPref,
      }));
      cardOff = TestRenderer.create(React.createElement(CardBehaviorSection, {
        bot: { larkAppId: 'cli_new', disableStreamingCard: true },
        putCardPref,
      }));
    });

    expect(existing.root.findByProps({ 'data-action': 'toggle-disable-streaming' }).props.checked).toBe(true);
    expect(existing.root.findByProps({ 'data-card-off-options': true }).props.hidden).toBe(true);
    expect(cardOff.root.findByProps({ 'data-action': 'toggle-disable-streaming' }).props.checked).toBe(false);
    expect(cardOff.root.findByProps({ 'data-card-off-options': true }).props.hidden).toBe(false);
    expect(cardOff.root.findByProps({ 'data-action': 'toggle-silent-reactions' }).props.checked).toBe(true);
    expect(cardOff.root.findByProps({ 'data-action': 'toggle-silent-reactions' }).props.disabled).toBe(false);
    expect(cardOff.root.findByProps({ 'data-action': 'toggle-pin-streaming-card' }).props.checked).toBe(false);
    expect(cardOff.root.findByProps({ 'data-action': 'toggle-pin-streaming-card' }).props.disabled).toBe(false);
    expect(cardOff.root.findByProps({ 'data-action': 'toggle-writable-link' }).props.disabled).toBe(false);
    expect(cardOff.root.findByProps({ 'data-card-pref-status': '' }).props).toMatchObject({
      role: 'status',
      'aria-live': 'polite',
    });
  });

  it('pin streaming toggle defaults unchecked when the payload omits it', () => {
    const putCardPref = vi.fn(async () => ({ ok: true, status: 200, body: { ok: true } }));
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(CardBehaviorSection, {
        bot: { larkAppId: 'cli_pin_absent' },
        putCardPref,
      }));
    });

    expect(renderer.root.findByProps({ 'data-action': 'toggle-pin-streaming-card' }).props.checked).toBe(false);
    expect(renderer.root.findByProps({ 'data-streaming-card-pin-toggle': 'bot-defaults' })).toBeTruthy();
  });

  it('uses one CoT switch for thinking, tool calls, and tool results', async () => {
    const putCardPref = vi.fn(async (patch: Record<string, boolean>) => ({
      ok: true,
      status: 200,
      body: { ok: true, ...patch },
    }));
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(CardBehaviorSection, {
        bot: { larkAppId: 'cli_cot' }, putCardPref,
      }));
    });

    expect(renderer.root.findAllByProps({ 'data-action': 'toggle-cot' })).toHaveLength(1);
    expect(renderer.root.findAllByProps({ 'data-action': 'toggle-thinking-card-tool-result' })).toHaveLength(0);

    const toggle = renderer.root.findByProps({ 'data-action': 'toggle-cot' });
    await act(async () => {
      toggle.props.onChange({ currentTarget: { checked: false } });
      await Promise.resolve();
    });

    expect(putCardPref).toHaveBeenCalledWith({ cotEnabled: false });
    expect(renderer.root.findByProps({ 'data-action': 'toggle-cot' }).props.checked).toBe(false);
  });

  it('PUTs replyCardShowTools from the unified-card tool toggle and stays disabled in legacy mode', async () => {
    const putCardPref = vi.fn(async (patch: Record<string, boolean>) => ({
      ok: true,
      status: 200,
      body: { ok: true, ...patch },
    }));
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(CardBehaviorSection, {
        bot: { larkAppId: 'cli_show_tools', replyCardMode: 'unified' }, putCardPref,
      }));
    });

    const toggle = renderer.root.findByProps({ 'data-action': 'toggle-show-tools' });
    expect(toggle.props.checked).toBe(true);
    expect(toggle.props.disabled).toBe(false);
    await act(async () => {
      toggle.props.onChange({ currentTarget: { checked: false } });
      await Promise.resolve();
    });
    expect(putCardPref).toHaveBeenCalledWith({ replyCardShowTools: false });
    expect(renderer.root.findByProps({ 'data-action': 'toggle-show-tools' }).props.checked).toBe(false);
    act(() => renderer.unmount());

    act(() => {
      renderer = TestRenderer.create(React.createElement(CardBehaviorSection, {
        bot: { larkAppId: 'cli_show_tools_legacy' }, putCardPref,
      }));
    });
    expect(renderer.root.findByProps({ 'data-action': 'toggle-show-tools' }).props.disabled).toBe(true);
    act(() => renderer.unmount());
  });

  it('persists live-card button visibility as a canonical hidden list', async () => {
    const putCardPref = vi.fn(async (patch: Record<string, unknown>) => ({
      ok: true,
      status: 200,
      body: { ok: true, ...patch },
    }));
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(CardBehaviorSection, {
        bot: { larkAppId: 'cli_buttons', hiddenStreamingCardButtons: ['close'] },
        putCardPref,
      }));
    });

    expect(renderer.root.findByProps({ 'data-action': 'toggle-streaming-button-close' }).props.checked).toBe(false);
    const terminal = renderer.root.findByProps({ 'data-action': 'toggle-streaming-button-terminal' });
    expect(terminal.props.checked).toBe(true);
    await act(async () => {
      terminal.props.onChange({ currentTarget: { checked: false } });
      await Promise.resolve();
    });

    expect(putCardPref).toHaveBeenCalledWith({
      hiddenStreamingCardButtons: ['terminal', 'close'],
    });
    expect(renderer.root.findByProps({ 'data-action': 'toggle-streaming-button-terminal' }).props.checked).toBe(false);
  });

  it('places the default-on folded-layout switch beside the live-card buttons and saves both states', async () => {
    const putCardPref = vi.fn(async (patch: Record<string, unknown>) => ({
      ok: true, status: 200, body: { ok: true, ...patch },
    }));
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(CardBehaviorSection, {
        bot: { larkAppId: 'cli_layout', hiddenStreamingCardButtons: ['close'] }, putCardPref,
      }));
    });
    const toggle = () => renderer.root.findByProps({ 'data-action': 'toggle-streaming-card-folded-layout' });
    expect(toggle().props.checked).toBe(true);
    const group = renderer.root.findByProps({ 'data-card-buttons-group': true });
    expect(group.findByProps({ 'data-action': 'toggle-streaming-card-folded-layout' })).toBeDefined();
    await act(async () => { toggle().props.onChange({ currentTarget: { checked: false } }); });
    expect(putCardPref).toHaveBeenLastCalledWith({ streamingCardFoldedLayout: false });
    expect(toggle().props.checked).toBe(false);
    expect(renderer.root.findByProps({ 'data-action': 'toggle-streaming-button-close' }).props.checked).toBe(false);
    await act(async () => { toggle().props.onChange({ currentTarget: { checked: true } }); });
    expect(putCardPref).toHaveBeenLastCalledWith({ streamingCardFoldedLayout: true });
    expect(toggle().props.checked).toBe(true);
    act(() => renderer.unmount());
  });

  it('rolls the folded-layout switch back after a failed save', async () => {
    const putCardPref = vi.fn(async () => ({ ok: false, status: 500, body: { ok: false, error: 'save_failed' } }));
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(CardBehaviorSection, {
        bot: { larkAppId: 'cli_layout_fail', streamingCardFoldedLayout: false }, putCardPref,
      }));
    });
    const toggle = () => renderer.root.findByProps({ 'data-action': 'toggle-streaming-card-folded-layout' });
    await act(async () => { toggle().props.onChange({ currentTarget: { checked: true } }); });
    expect(toggle().props.checked).toBe(false);
    act(() => renderer.unmount());
  });

  it('renders live-card controls in the compact button grid', () => {
    const putCardPref = vi.fn(async () => ({ ok: true, status: 200, body: { ok: true } }));
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(CardBehaviorSection, {
        bot: { larkAppId: 'cli_button_grid' },
        putCardPref,
      }));
    });

    const grid = renderer.root.findByProps({ 'data-card-button-grid': true });
    const toggles = grid.findAllByProps({ className: 'toggle-row bd-card-button-toggle' });
    // 紧凑网格逐一枚举 STREAMING_CARD_BUTTON_IDS（output/terminal/writeLink/compact/stop/close/substitute）。
    expect(toggles).toHaveLength(7);
    expect(toggles.every(toggle => toggle.findAllByType('small').length === 0)).toBe(true);
  });

  it('toggling pin streaming on persists pinStreamingCard=true', async () => {
    const putCardPref = vi.fn(async (patch: Record<string, boolean>) => ({
      ok: true,
      status: 200,
      body: { ok: true, ...patch },
    }));
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(CardBehaviorSection, {
        bot: { larkAppId: 'cli_pin_toggle' },
        putCardPref,
      }));
    });

    const toggle = renderer.root.findByProps({ 'data-action': 'toggle-pin-streaming-card' });
    await act(async () => {
      toggle.props.onChange({ currentTarget: { checked: true } });
      await Promise.resolve();
    });

    expect(putCardPref).toHaveBeenCalledWith({ pinStreamingCard: true });
    expect(renderer.root.findByProps({ 'data-action': 'toggle-pin-streaming-card' }).props.checked).toBe(true);
  });

  it('enabling automatic cards persists disableStreamingCard=false', async () => {
    const putCardPref = vi.fn(async (patch: Record<string, boolean>) => ({
      ok: true,
      status: 200,
      body: { ok: true, ...patch },
    }));
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(CardBehaviorSection, {
        bot: { larkAppId: 'cli_new', disableStreamingCard: true },
        putCardPref,
      }));
    });

    const toggle = renderer.root.findByProps({ 'data-action': 'toggle-disable-streaming' });
    await act(async () => {
      toggle.props.onChange({ currentTarget: { checked: true } });
      await Promise.resolve();
    });

    expect(putCardPref).toHaveBeenCalledWith({ disableStreamingCard: false });
    expect(renderer.root.findByProps({ 'data-action': 'toggle-disable-streaming' }).props.checked).toBe(true);
  });

  it('maps the no-card processing-status switch to the inverse storage field', async () => {
    const putCardPref = vi.fn(async (patch: Record<string, boolean>) => ({
      ok: true,
      status: 200,
      body: { ok: true, ...patch },
    }));
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(CardBehaviorSection, {
        bot: { larkAppId: 'cli_no_card', disableStreamingCard: true },
        putCardPref,
      }));
    });

    const toggle = renderer.root.findByProps({ 'data-action': 'toggle-silent-reactions' });
    expect(toggle.props.checked).toBe(true);
    await act(async () => {
      toggle.props.onChange({ currentTarget: { checked: false } });
      await Promise.resolve();
    });

    expect(putCardPref).toHaveBeenCalledWith({ silentTurnReactions: true });
    expect(renderer.root.findByProps({ 'data-action': 'toggle-silent-reactions' }).props.checked).toBe(false);
  });

  it('rolls every card toggle back when persistence fails', async () => {
    const putCardPref = vi.fn(async () => ({
      ok: false,
      status: 500,
      body: { error: 'write_failed' },
    }));
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(CardBehaviorSection, {
        bot: { larkAppId: 'cli_card_fail', disableStreamingCard: true },
        putCardPref,
      }));
    });

    for (const action of [
      'toggle-disable-streaming',
      'toggle-silent-reactions',
      'toggle-pin-streaming-card',
      'toggle-writable-link',
      'toggle-private-card',
      'toggle-cot',
      'toggle-show-tools',
      'toggle-streaming-button-output',
      'toggle-streaming-button-terminal',
      'toggle-streaming-button-writeLink',
      'toggle-streaming-button-compact',
      'toggle-streaming-button-stop',
      'toggle-streaming-button-close',
    ]) {
      const before = renderer.root.findByProps({ 'data-action': action }).props.checked;
      await act(async () => {
        renderer.root.findByProps({ 'data-action': action }).props.onChange({ currentTarget: { checked: !before } });
        await Promise.resolve();
      });
      expect(renderer.root.findByProps({ 'data-action': action }).props.checked).toBe(before);
    }
    expect(renderer.root.findByProps({ 'data-card-pref-status': '' }).children.join('')).toContain('write_failed');
  });

  it('uses a single-flight save so another card setting cannot race it', async () => {
    let finish!: (value: { ok: true; status: 200; body: { ok: true } }) => void;
    const pending = new Promise<{ ok: true; status: 200; body: { ok: true } }>(resolve => { finish = resolve; });
    const putCardPref = vi.fn(() => pending);
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(CardBehaviorSection, {
        bot: { larkAppId: 'cli_card_busy', disableStreamingCard: true, usageSupported: true },
        putCardPref,
      }));
    });

    act(() => {
      renderer.root.findByProps({ 'data-action': 'toggle-disable-streaming' }).props.onChange({ currentTarget: { checked: true } });
    });

    for (const action of ['toggle-disable-streaming', 'toggle-silent-reactions', 'toggle-pin-streaming-card', 'toggle-writable-link', 'toggle-private-card', 'toggle-cot', 'toggle-show-tools']) {
      expect(renderer.root.findByProps({ 'data-action': action }).props.disabled).toBe(true);
    }
    expect(renderer.root.findByProps({ id: 'bd-menu-usageDisplay' }).props.disabled).toBe(true);

    await act(async () => {
      finish({ ok: true, status: 200, body: { ok: true } });
      await pending;
    });
    expect(renderer.root.findByProps({ 'data-action': 'toggle-private-card' }).props.disabled).toBe(false);
  });
});


describe('reply footer controls', () => {
  it('preserves independent choices while toggling the master and rolls back failed saves', async () => {
    let fail = false;
    const putCardPref = vi.fn(async (patch: Record<string, boolean>) => ({ ok: !fail, status: fail ? 500 : 200, body: fail ? { error: 'write_failed' } : { ok: true, ...patch } }));
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => { renderer = TestRenderer.create(React.createElement(CardBehaviorSection, {
      bot: { larkAppId: 'cli_footer', replyFooterModel: false }, putCardPref,
    })); });
    const toggle = (key: string) => renderer.root.findByProps({ 'data-action': `toggle-${key}` });
    const set = async (key: string, checked: boolean) => {
      await act(async () => { toggle(key).props.onChange({ currentTarget: { checked } }); await Promise.resolve(); });
    };
    await set('replyFooterEnabled', false);
    expect(putCardPref).toHaveBeenLastCalledWith({ replyFooterEnabled: false });
    expect(toggle('replyFooterModel').props.checked).toBe(false);
    // Child settings remain visible and editable while the master is off.
    expect(toggle('replyFooterUsage').props.disabled).toBe(false);
    await set('replyFooterUsage', false);
    await set('replyFooterEnabled', true);
    expect(toggle('replyFooterModel').props.checked).toBe(false);
    expect(toggle('replyFooterUsage').props.checked).toBe(false);
    fail = true;
    await set('replyFooterModel', true);
    expect(toggle('replyFooterModel').props.checked).toBe(false);
    act(() => renderer.unmount());
  });
});


describe('card pref save response backfills tool visibility onto the page row', () => {
  it('clears stale classic layout when the response restores the default', () => {
    const base = { larkAppId: 'layout', streamingCardFoldedLayout: false };
    expect(patchCardPrefsFromBody(base, {}).streamingCardFoldedLayout).toBe(true);
    expect(patchCardPrefsFromBody(base, { streamingCardFoldedLayout: false }).streamingCardFoldedLayout).toBe(false);
  });
  it('maps replyCardShowTools from the PUT response body back onto the bot row', () => {
    const base = { larkAppId: 'cli_show_tools_backfill' };
    expect(patchCardPrefsFromBody(base, { replyCardShowTools: false }).replyCardShowTools).toBe(false);
    // A true response restores the default-on display state.
    expect(patchCardPrefsFromBody({ ...base, replyCardShowTools: false }, { replyCardShowTools: true }).replyCardShowTools).toBe(true);
  });

  it('maps both group-manager switches from the PUT response body back onto the bot row', () => {
    const base = {
      larkAppId: 'cli_chat_manager_backfill',
      chatManagerEnabled: false,
      chatManagerSharedTopic: false,
    };
    expect(patchCardPrefsFromBody(base, {
      chatManagerEnabled: true,
      chatManagerSharedTopic: true,
    })).toMatchObject({
      chatManagerEnabled: true,
      chatManagerSharedTopic: true,
    });
  });
});

describe('reply footer parent response synchronization', () => {
  it('clears saved false values when a sparse response restores defaults', async () => {
    const backend: Record<string, boolean> = { replyFooterEnabled: false, replyFooterModel: false };
    function Parent() {
      const [bot, setBot] = React.useState({ larkAppId: 'cli_footer_parent', ...backend });
      return React.createElement(CardBehaviorSection, { bot, putCardPref: async patch => {
        for (const [key, value] of Object.entries(patch)) {
          if (value === true) delete backend[key];
          else backend[key] = value as boolean;
        }
        const body = { ok: true, ...backend };
        setBot(current => patchCardPrefsFromBody(current, body));
        return { ok: true, status: 200, body };
      } });
    }
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => { renderer = TestRenderer.create(React.createElement(Parent)); });
    const toggle = (key: string) => renderer.root.findByProps({ 'data-action': `toggle-${key}` });
    const set = async (key: string, checked: boolean) => {
      await act(async () => { toggle(key).props.onChange({ currentTarget: { checked } }); });
    };
    await set('replyFooterEnabled', true);
    await set('replyFooterModel', true);
    await set('replyFooterBrand', false);
    expect(toggle('replyFooterEnabled').props.checked).toBe(true);
    expect(toggle('replyFooterModel').props.checked).toBe(true);
    expect(toggle('replyFooterBrand').props.checked).toBe(false);
    expect(backend).toEqual({ replyFooterBrand: false });
    act(() => renderer.unmount());
  });
});

describe('Codex CLI runtime no-progress notice (3.2 dashboard switch)', () => {
  it.each(['codex-app', 'codex'])('shows the default first reminder at 300s for Lark %s', cliId => {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(CodexAppDisplaySection, {
        bot: { larkAppId: 'cli_codex', cliId }, putCardPref: vi.fn(), patchBot: vi.fn(),
      }));
    });
    expect(renderer.root.findByProps({ 'data-input': 'no-progress-timeout-sec' }).props.placeholder).toBe('300');
    act(() => renderer.unmount());
  });

  it('shows the CLI opt-in (not App-only controls) and PUTs cliEnabled while preserving enabled', async () => {
    const patchBot = vi.fn();
    const fetches: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal('fetch', ((url: any, init?: any) => {
      const body = init?.body ? JSON.parse(init.body) : undefined;
      fetches.push({ url: String(url), body });
      return Promise.resolve({ ok: true, json: async () => ({ ok: true, noProgressNotify: body.noProgressNotify }) } as Response);
    }) as typeof fetch);
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(CodexAppDisplaySection, {
        bot: { larkAppId: 'cli_codex', cliId: 'codex', noProgressNotify: { enabled: true } },
        putCardPref: vi.fn(),
        patchBot,
      }));
    });
    const tree = () => JSON.stringify(renderer.toJSON());
    expect(tree()).toContain('Codex CLI');
    expect(renderer.root.findAllByProps({ 'data-action': 'toggle-codex-app-clean-input' })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ 'data-action': 'toggle-codex-browser' })).toHaveLength(0);
    const toggle = renderer.root.findByProps({ 'data-action': 'toggle-cli-no-progress' });
    expect(toggle.props.checked).toBe(false);
    await act(async () => {
      toggle.props.onChange({ currentTarget: { checked: true } });
      await Promise.resolve();
    });
    expect(fetches).toHaveLength(1);
    expect(fetches[0]!.url).toContain('/api/bots/cli_codex/no-progress-notify');
    expect(fetches[0]!.body).toEqual({ noProgressNotify: { enabled: true, cliEnabled: true } });
    expect(patchBot).toHaveBeenCalledWith('cli_codex', { noProgressNotify: { enabled: true, cliEnabled: true } });
    expect(renderer.root.findByProps({ 'data-action': 'toggle-cli-no-progress' }).props.checked).toBe(true);
  });

  it('rolls the CLI switch back when the PUT fails and keeps existing timeout/cliEnabled merge shape', async () => {
    vi.stubGlobal('fetch', (() => Promise.resolve({
      ok: false,
      json: async () => ({ ok: false, error: 'write_failed' }),
    })) as typeof fetch);
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(CodexAppDisplaySection, {
        bot: { larkAppId: 'cli_codex2', cliId: 'codex', noProgressNotify: { enabled: true, cliEnabled: false, timeoutMs: 300000 } },
        putCardPref: vi.fn(),
        patchBot: vi.fn(),
      }));
    });
    const toggle = renderer.root.findByProps({ 'data-action': 'toggle-cli-no-progress' });
    await act(async () => {
      toggle.props.onChange({ currentTarget: { checked: true } });
      await Promise.resolve();
    });
    expect(renderer.root.findByProps({ 'data-action': 'toggle-cli-no-progress' }).props.checked).toBe(false);
  });
});
