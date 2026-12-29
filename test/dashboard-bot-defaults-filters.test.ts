import { Fragment, createElement } from 'react';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  botDefaultsSectionDomId, botEffectiveSummary, botModifiedSectionIds, type BotDefaultsRow,
} from '../src/dashboard/web/bot-defaults.js';
import { BdTabGrid, BotDefaultsPage } from '../src/dashboard/web/bot-defaults-page.js';
import { DropdownMenu } from '../src/dashboard/web/dashboard-components.js';
import { DropdownField } from '../src/dashboard/web/field-controls.js';
import { t } from '../src/dashboard/web/ui.js';
import { DEFAULT_SESSION_OWNER_REMINDER } from '../src/core/session-owner-reminder-config.js';
import { botDefaultsPayload, sparseOverridesFromRawBotConfig } from '../src/dashboard/bot-payload.js';

const cedar: BotDefaultsRow = {
  larkAppId: 'demo-cedar', botName: 'Cedar', cliId: 'codex', model: 'gpt-5',
  reasoningEffort: 'high', defaultWorkingDir: '/projects/demo', sandboxMode: 'oncall',
  ownerGroupFollow: {
    enabled: true,
    includeRules: [{ field: 'name', op: 'contains', pattern: 'Studio' }],
    excludeRules: [{ field: 'name', op: 'contains', pattern: 'Archive' }],
  },
  startupCommands: 'pnpm --version',
};
const maple: BotDefaultsRow = {
  larkAppId: 'demo-maple', botName: 'Maple', cliId: 'claude-code',
  commandTriggersConfigured: false, blockedUsersConfigured: false,
};

describe('Bot settings summaries', () => {
  it('keeps retained trace rules discoverable without marking the working directory modified', () => {
    for (const rule of [
      { traceGroupNameRegexEnabled: true },
      { traceGroupNameRegex: 'incident', traceGroupNameRegexEnabled: false },
      { traceScope: 'all_chats' as const },
      { traceIncludePrivate: true },
    ]) {
      expect(botModifiedSectionIds({ ...maple, defaultOncall: { enabled: false, ...rule } })).toEqual(new Set(['oncall-traces', 'advanced-traces']));
    }
    expect(botModifiedSectionIds({ ...maple, defaultOncall: { enabled: false, traceScope: 'oncall_only', traceIncludePrivate: false } }))
      .toEqual(new Set());
  });

  it('keeps dormant document delivery discoverable as a modified identity setting', () => {
    expect(botModifiedSectionIds({ ...maple, larkBotDocumentDelivery: true, triggerUserAuth: { enabled: false } }))
      .toEqual(new Set(['trigger-user-auth']));
    expect(botModifiedSectionIds({ ...maple, larkBotDocumentDelivery: false })).toEqual(new Set());
  });

  const defaultCost = { enabled: false, mode: 'compact', currency: 'usd', showSessionTotal: false } as const;

  it('leaves absent and default reply costs out of the modified sections', () => {
    expect(botModifiedSectionIds(maple)).not.toContain('card-behavior');
    expect(botModifiedSectionIds({ ...maple, replyFooterCost: defaultCost })).not.toContain('card-behavior');
  });

  it.each([
    { enabled: true },
    { mode: 'detailed' },
    { currency: 'cny' },
    { showSessionTotal: true },
  ] as const)('keeps enabled or retained reply cost preferences discoverable: %j', preference => {
    const replyFooterCost = { ...defaultCost, ...preference };
    expect(botModifiedSectionIds({ ...maple, replyFooterCost })).toEqual(new Set(['card-behavior']));
  });

  it('summarizes manual, default directory and on-call configurations', () => {
    expect(botEffectiveSummary(maple)).toEqual({
      cli: 'claude-code', model: null, autoModel: false, workingDirMode: 'manual', sandbox: 'off',
      followEnabled: false, followRuleCount: 0,
    });
    expect(botEffectiveSummary(cedar)).toMatchObject({
      cli: 'codex', model: 'gpt-5', workingDirMode: 'default', sandbox: 'oncall',
      followEnabled: true, followRuleCount: 2,
    });
    expect(botEffectiveSummary({
      ...cedar, defaultOncall: { enabled: true }, effectiveSandboxMode: 'scratch', ownerGroupFollow: { enabled: true },
    })).toMatchObject({ workingDirMode: 'oncall', sandbox: 'scratch', followEnabled: true, followRuleCount: 0 });
  });

  it('uses daemon sandbox state, supports legacy rows and omits local-only settings when unavailable', () => {
    expect(botEffectiveSummary({ ...maple, sandbox: true }).sandbox).toBe('oncall');
    expect(botEffectiveSummary({ ...maple, sandboxMode: 'off', readIsolation: true }).sandbox).toBe('oncall');
    expect(botEffectiveSummary({ ...cedar, sandboxEnvForce: 'scratch' }).sandbox).toBe('scratch');
    expect(botEffectiveSummary({ ...cedar, sandboxEnvForce: 'scratch', effectiveSandboxMode: 'off' }).sandbox).toBe('off');
    expect(botEffectiveSummary({ ...cedar, cliId: 'riff', apiOnly: true })).toMatchObject({
      sandbox: 'off', followEnabled: false, followRuleCount: 0,
    });
    expect(botEffectiveSummary({ larkAppId: 'legacy' }, 'codex').cli).toBe('codex');
  });

  it('covers overrides across tabs and distinguishes daemon defaults from Bot overrides', () => {
    expect([...botModifiedSectionIds({
      ...maple, p2pMode: 'chat', replyCardMode: 'legacy', usageDisplay: 'streaming',
      streamingCardFoldedLayout: true, autoInviteOwnerOnGroupAdd: true, botToBotSameDir: true,
      replyDelivery: 'transcript', replyDeliveryDefault: 'transcript', sandboxMode: 'off',
      effectiveSandboxMode: 'scratch', replyStyle: {}, ownerGroupFollow: { enabled: false },
      sessionOwnerReminder: DEFAULT_SESSION_OWNER_REMINDER,
      hiddenStreamingCardButtons: [], autoGrantRequestCards: true,
    })]).toEqual([]);
    const modified = botModifiedSectionIds({
      ...cedar, triggerUserAuth: { enabled: true }, streamingCardFoldedLayout: false,
      hideLocalAddresses: true, replyDelivery: 'transcript', replyDeliveryDefault: 'send',
      promptCache: { keepalive: { enabled: false } }, archiveCodex: false, larkToolBinding: false,
      commandTriggersConfigured: true, blockedUsersConfigured: true,
    });
    expect(modified).toEqual(new Set([
      'agent', 'working-dir', 'oncall-owner-group-follow', 'command-trigger', 'codex-archive', 'prompt-cache', 'startup-commands', 'sandbox',
      'trigger-user-auth', 'lark-tool-binding', 'blocked-users', 'card-behavior', 'local-address', 'reply-delivery',
    ]));
  });

  it('treats resolved owner-reminder defaults as unmodified and preserves offline overrides', () => {
    const online = botDefaultsPayload({ larkAppId: 'owner-default' }, {
      sessionOwnerReminder: DEFAULT_SESSION_OWNER_REMINDER,
      commandTriggersConfigured: false,
      blockedUsersConfigured: false,
    }) as BotDefaultsRow;
    expect(botModifiedSectionIds(online).has('owner-reminder')).toBe(false);

    const saved = { ...DEFAULT_SESSION_OWNER_REMINDER, enabled: true };
    const offline = botDefaultsPayload(
      { larkAppId: 'owner-offline' },
      sparseOverridesFromRawBotConfig({ sessionOwnerReminder: saved }),
    ) as BotDefaultsRow;
    expect(offline.sessionOwnerReminder).toEqual(saved);
    expect(botModifiedSectionIds(offline).has('owner-reminder')).toBe(true);
  });

  it('treats the session-tag default timeout as unmodified but custom values as changed', () => {
    // N1 regression: the section predicate used `timeoutMs != null`, so a saved
    // config carrying the built-in default 5000ms was always flagged modified.
    const pristine = {
      larkAppId: 'tag-default',
      sessionTag: { enabled: false, optionsCommand: '', submitCommand: '', timeoutMs: 5000 },
    } as BotDefaultsRow;
    expect(botModifiedSectionIds(pristine).has('session-tag')).toBe(false);

    const customTimeout = {
      larkAppId: 'tag-custom-timeout',
      sessionTag: { enabled: false, optionsCommand: '', submitCommand: '', timeoutMs: 12000 },
    } as BotDefaultsRow;
    expect(botModifiedSectionIds(customTimeout).has('session-tag')).toBe(true);

    const enabled = {
      larkAppId: 'tag-enabled',
      sessionTag: { enabled: true, optionsCommand: 'opts', submitCommand: 'submit', timeoutMs: 5000 },
    } as BotDefaultsRow;
    expect(botModifiedSectionIds(enabled).has('session-tag')).toBe(true);

    // Unconfigured row (no sessionTag block) is never modified.
    const unconfigured = { larkAppId: 'tag-none' } as BotDefaultsRow;
    expect(botModifiedSectionIds(unconfigured).has('session-tag')).toBe(false);

    // A saved command draft (commands present, switch off, default timeout) is a
    // real customization because the command paths differ from the empty default.
    const commandDraft = {
      larkAppId: 'tag-draft',
      sessionTag: { enabled: false, optionsCommand: 'sh /opt/opts.sh', submitCommand: '', timeoutMs: 5000 },
    } as BotDefaultsRow;
    expect(botModifiedSectionIds(commandDraft).has('session-tag')).toBe(true);
  });

  it('recognizes explicit standard, topic stop, and a preserved oncall directory as customized', () => {
    expect(botModifiedSectionIds({ ...maple, modelBackendVariant: 'standard' }), 'explicit Standard')
      .toContain('agent');
    expect(botModifiedSectionIds({ ...maple, topicUnavailablePolicy: 'stop' }), 'topic Stop')
      .toContain('reply-delivery');
    expect(botModifiedSectionIds({
      ...maple, defaultOncall: { enabled: false, workingDir: '/repo/x', since: 1 },
    }), 'preserved Oncall directory').toContain('working-dir');
    expect(botModifiedSectionIds({
      ...maple, defaultOncall: { enabled: false, workingDir: '', since: 0 },
    }), 'pristine Oncall state').not.toContain('working-dir');
  });

  it('fails open when an older daemon cannot report trigger or blocked-user configuration', () => {
    const unknown = botModifiedSectionIds({
      ...maple, commandTriggersConfigured: undefined, blockedUsersConfigured: undefined,
    });
    expect([...unknown]).toEqual(expect.arrayContaining(['command-trigger', 'blocked-users']));
    const empty = botModifiedSectionIds({
      ...maple, commandTriggersConfigured: false, blockedUsersConfigured: false,
    });
    expect(empty).not.toContain('command-trigger');
    expect(empty).not.toContain('blocked-users');
  });

  it('keeps the modified automation on Working Directory for a Lark-branded Bot', () => {
    const modified = botModifiedSectionIds({ ...maple, brand: 'lark', ownerGroupFollow: { enabled: true }, autoStartOnGroupJoin: true });
    expect(modified).toContain('working-dir');
    expect(modified).not.toContain('oncall-owner-group-follow');
    expect(modified).not.toContain('oncall-auto-start');
  });

  it('attributes the launch-model confirmation switch to the working-directory section', () => {
    const modified = botModifiedSectionIds({ ...maple, topicStartConfirm: true });
    expect(modified).toContain('working-dir');
    expect(modified).not.toContain('oncall-auto-start');
    expect(botModifiedSectionIds({ ...maple, topicStartConfirm: false })).not.toContain('working-dir');
    expect(botModifiedSectionIds({ ...maple, topicStartConfirm: undefined })).not.toContain('working-dir');
  });
});

describe('BdTabGrid filter with capability-gated Fragment children', () => {
  let renderer: ReactTestRenderer;
  const tile = (id: string) => createElement('section', { className: 'bd-tile', id: botDefaultsSectionDomId(id), key: id }, id);
  const noopFilter = { query: '', modifiedIds: null as ReadonlySet<string> | null, onClear: () => {} };

  afterEach(() => { renderer?.unmount(); });

  function hidden(id: string): boolean | undefined {
    return renderer.root.findByProps({ id: botDefaultsSectionDomId(id) }).props.hidden;
  }
  function emptyShown(): number {
    return renderer.root.findAllByProps({ 'data-bd-filter-empty': true }).length;
  }

  it('applies a text search to tiles nested inside a Fragment', () => {
    const children = createElement(Fragment, null, tile('owner-reminder'), tile('prompt-injection'));
    act(() => {
      renderer = TestRenderer.create(createElement(BdTabGrid, {
        filter: { ...noopFilter, query: t('botDefaults.ownerReminderTitle') },
      }, children));
    });
    expect(hidden('owner-reminder')).toBe(false);
    expect(hidden('prompt-injection')).toBe(true);
    expect(emptyShown()).toBe(0);
  });

  it('reports the empty state only when every Fragment tile is filtered out', () => {
    const children = createElement(Fragment, null, tile('owner-reminder'), tile('prompt-injection'));
    act(() => {
      renderer = TestRenderer.create(createElement(BdTabGrid, {
        filter: { ...noopFilter, query: 'zzz-no-such-setting-xyz' },
      }, children));
    });
    expect(hidden('owner-reminder')).toBe(true);
    expect(hidden('prompt-injection')).toBe(true);
    expect(emptyShown()).toBe(1);
  });

  it('applies modified-only to Fragment tiles and keeps direct children in the same walk', () => {
    const children = [
      createElement(Fragment, { key: 'g' }, tile('owner-reminder'), tile('prompt-injection')),
      null,
      false,
      tile('backend'),
    ];
    act(() => {
      renderer = TestRenderer.create(createElement(BdTabGrid, {
        filter: { ...noopFilter, modifiedIds: new Set(['owner-reminder', 'backend']) },
      }, children));
    });
    expect(hidden('owner-reminder')).toBe(false);
    expect(hidden('prompt-injection')).toBe(true);
    expect(hidden('backend')).toBe(false);
    act(() => {
      renderer.update(createElement(BdTabGrid, {
        filter: { ...noopFilter, modifiedIds: new Set() },
      }, children));
    });
    expect(hidden('owner-reminder')).toBe(true);
    expect(hidden('backend')).toBe(true);
  });
});

describe('BotDefaultsPage summary and filters', () => {
  let renderer: ReactTestRenderer;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path === '/api/bots') return Response.json({ bots: [cedar, maple] });
      if (path === '/api/agents') return Response.json({ agents: [], links: {} });
      if (path.endsWith('/session-env')) return Response.json({
        ok: true, scope: 'bot', rows: [], reserved: { keys: [], prefixes: [] }, redactedHostKeys: [], conflicts: [],
      });
      return Response.json({ ok: true });
    }));
  });

  async function mount() {
    await act(async () => { renderer = TestRenderer.create(createElement(BotDefaultsPage)); });
  }

  afterEach(async () => {
    if (renderer) await act(async () => { renderer.unmount(); });
    vi.unstubAllGlobals();
  });

  function tile(id: string) {
    return renderer.root.findByProps({ id: botDefaultsSectionDomId(id) });
  }

  function click(props: Record<string, string>) {
    return act(async () => { renderer.root.findByProps(props).props.onClick(); });
  }

  function input(value: string) {
    return act(async () => {
      renderer.root.findByProps({ 'data-input': 'botDefaultsFilter' }).props.onChange({ currentTarget: { value } });
    });
  }

  async function openAdvancedTool(id: 'bot-memory' | 'compiled-wiki' | 'advanced-traces') {
    await click({ id: 'bd-tab-advanced' });
    const disclosure = () => renderer.root.findByProps({ 'data-bd-advanced-tool': id });
    expect(disclosure().props.open).toBe(false);
    await act(async () => disclosure().props.onToggle({ currentTarget: { open: true } }));
    expect(disclosure().props.open).toBe(true);
  }

  it('keeps Advanced active across bots and resets memory to its compact state', async () => {
    await mount();
    const request = vi.mocked(globalThis.fetch);
    expect(request.mock.calls.some(([url]) => String(url).endsWith('/memory'))).toBe(false);
    await openAdvancedTool('bot-memory');
    expect(renderer.root.findAllByProps({ 'data-input': 'botDefaultsFilter' })).toHaveLength(1);
    expect(tile('bot-memory')).toBeDefined();
    await act(async () => {
      await renderer.root.findAllByType(DropdownMenu).find(node => node.props.id === 'bd-bot-selector')!
        .props.onChange(`lark:${maple.larkAppId}`);
    });
    expect(renderer.root.findByProps({ id: 'bd-tab-advanced' }).props['aria-selected']).toBe(true);
    expect(renderer.root.findByProps({ 'data-bd-advanced-tool': 'bot-memory' }).props.open).toBe(false);
    expect(request.mock.calls.map(([url]) => String(url)).filter(url => url.endsWith('/memory')))
      .toEqual([cedar, maple].map(bot => `/api/bots/${bot.larkAppId}/memory`));
    await click({ id: 'bd-tab-common' });
    expect(renderer.root.findAllByProps({ 'data-input': 'botDefaultsFilter' })).toHaveLength(1);
  });

  it('does not call an enabled but unread oncall schedule paused', async () => {
    const enabled: BotDefaultsRow = {
      ...cedar,
      defaultOncall: { enabled: true },
      oncallSelfImprovement: {
        enabled: true, time: '22:00', timezone: 'Asia/Shanghai', teamRole: true,
        playbookSkillName: 'oncall-playbook', skillPaths: [],
        analyzer: { kind: 'openai-compatible', endpoint: 'https://example.test/v1', model: 'fixture' },
      },
    };
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path === '/api/bots') return Response.json({ bots: [enabled] });
      if (path === '/api/agents') return Response.json({ agents: [], links: {} });
      if (path.endsWith('/session-env')) return Response.json({
        ok: true, scope: 'bot', rows: [], reserved: { keys: [], prefixes: [] }, redactedHostKeys: [], conflicts: [],
      });
      return Response.json({ ok: true });
    }));
    await mount();

    const summary = renderer.root.findByProps({ 'data-bd-summary': 'oncall-self-improve' });
    expect(summary.props.title).toBe(t('botDefaults.oncallImproveStatusLoading'));
    expect(summary.props.title).not.toBe(t('botDefaults.oncallImprovePausedPill'));
    expect(vi.mocked(globalThis.fetch).mock.calls.some(([url]) => String(url).includes('/oncall-self-improvement'))).toBe(false);
  });

  it('defers oncall reads until the first tab visit', async () => {
    await mount();
    const request = vi.mocked(globalThis.fetch);
    expect(request.mock.calls.some(([url]) => String(url).includes('/oncall-self-improvement'))).toBe(false);
    await click({ id: 'bd-tab-oncall' });
    expect(request.mock.calls.some(([url]) => String(url).includes('/oncall-self-improvement'))).toBe(true);
  });

  it('opens ordinary trace settings from Advanced without saving a working directory', async () => {
    await mount();
    await openAdvancedTool('advanced-traces');
    expect(tile('advanced-traces').findByProps({ 'data-oc-record-settings': 'panel' }).props.hidden).toBe(false);
    expect(tile('advanced-traces').findByProps({ 'data-input': 'traceEnabled' }).props.checked).toBe(false);
    expect(renderer.root.findByProps({ id: 'bd-panel-oncall' }).props.hidden).toBe(true);
    expect(vi.mocked(globalThis.fetch).mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  });

  it('shows automation, feedback and traces only on their respective Oncall pages', async () => {
    const oncallCedar: BotDefaultsRow = { ...cedar, defaultOncall: { enabled: true, workingDir: '/projects/demo' } };
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path === '/api/bots') return Response.json({ bots: [oncallCedar, maple] });
      if (path === '/api/agents') return Response.json({ agents: [], links: {} });
      if (path.endsWith('/session-env')) return Response.json({
        ok: true, scope: 'bot', rows: [], reserved: { keys: [], prefixes: [] }, redactedHostKeys: [], conflicts: [],
      });
      return Response.json({ ok: true });
    }));
    await mount();
    await click({ id: 'bd-tab-oncall' });
    const panel = renderer.root.findByProps({ id: 'bd-panel-oncall' });
    expect(panel.props.hidden).toBe(false);
    const visible = () => panel.findAll(node => node.type === 'section' && !node.props.hidden
      && node.props.id?.startsWith('bd-section-oncall-')).map(node => node.props.id);
    await click({ 'data-oncall-page': 'traces' });
    expect(visible()).toEqual(['bd-section-oncall-traces']);
    await click({ 'data-oncall-page': 'feedback' });
    expect(visible()).toEqual(['bd-section-oncall-feedback']);
    const feedback = tile('oncall-feedback');
    expect(feedback.findByProps({ 'data-action': 'apply-oncall-feedback-preset' })).toBeDefined();
    expect(feedback.findByProps({ 'data-field': 'feedback-audience' })).toBeDefined();
    await click({ 'data-oncall-page': 'automation' });
    expect(visible()).toEqual(['bd-section-oncall-owner-group-follow', 'bd-section-oncall-auto-start']);
    const follow = tile('oncall-owner-group-follow');
    expect(follow.findAllByType('details')).toHaveLength(0);
    for (const list of ['includeRules', 'excludeRules']) {
      const rules = follow.findByProps({ 'data-owner-group-follow-rules': list });
      expect(rules.findByProps({ 'data-input': 'ownerGroupFollowRulePattern' })).toBeDefined();
    }
    expect(follow.findByProps({ 'data-input': 'ownerGroupFollowTestName' })).toBeDefined();
    const autoStart = tile('oncall-auto-start');
    expect(autoStart.findAllByType('details')).toHaveLength(0);
    for (const field of ['autoJoinPrompt', 'autoJoinSeed', 'groupJoinCommand', 'autoStartExcludedChats']) {
      expect(autoStart.findByProps({ 'data-input': field })).toBeDefined();
    }
  });

  it('shows standalone trace header for an ordinary bot and returns to full Oncall workbench via open-oncall', async () => {
    await mount();
    await click({ id: 'bd-tab-oncall' });
    const panel = renderer.root.findByProps({ id: 'bd-panel-oncall' });
    await click({ 'data-oncall-page': 'traces' });
    expect(panel.findByProps({ className: 'oc-board' }).props['data-standalone-traces']).toBe('true');
    expect(panel.findAllByProps({ 'data-oncall-page': 'feedback' })).toHaveLength(0);
    await click({ 'data-action': 'open-oncall' });
    expect(panel.findByProps({ className: 'oc-board' }).props['data-standalone-traces']).toBeUndefined();
    await click({ 'data-oncall-page': 'feedback' });
    expect(tile('oncall-feedback').props.hidden).toBe(false);
  });

  it('preserves traces landing across real Oncall bot dropdown switches between ordinary and Oncall-enabled bots', async () => {
    const oncallSpruce: BotDefaultsRow = {
      larkAppId: 'demo-spruce', botName: 'Spruce', cliId: 'codex',
      defaultOncall: { enabled: true, workingDir: '/projects/spruce' },
    };
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path === '/api/bots') return Response.json({ bots: [cedar, maple, oncallSpruce] });
      if (path === '/api/agents') return Response.json({ agents: [], links: {} });
      if (path.endsWith('/session-env')) return Response.json({
        ok: true, scope: 'bot', rows: [], reserved: { keys: [], prefixes: [] }, redactedHostKeys: [], conflicts: [],
      });
      return Response.json({ ok: true });
    }));
    await mount();
    await click({ id: 'bd-tab-oncall' });
    await click({ 'data-oncall-page': 'traces' });
    const board = () => renderer.root.findByProps({ className: 'oc-board' });
    const switchOncallBot = (id: string) => act(async () => {
      renderer.root.findAllByType(DropdownField).find(field => field.props.dataInput === 'oncallBot')!.props.onChange(id);
    });

    expect(board().props['data-oc-page']).toBe('traces');
    expect(board().props['data-standalone-traces']).toBe('true');

    // Ordinary Bot A -> Ordinary Bot B: stays on standalone traces.
    await switchOncallBot(maple.larkAppId);
    expect(board().props['data-oc-page']).toBe('traces');
    expect(board().props['data-standalone-traces']).toBe('true');
    expect(board().findAllByType('nav')).toHaveLength(0);

    // Ordinary Bot B -> Oncall-enabled Bot C: stays on traces with full 6-tab nav.
    await switchOncallBot(oncallSpruce.larkAppId);
    expect(board().props['data-oc-page']).toBe('traces');
    expect(board().props['data-standalone-traces']).toBeUndefined();
    expect(board().findAll(node => typeof node.props['data-oncall-page'] === 'string')).toHaveLength(6);

    // Oncall-enabled Bot C -> Ordinary Bot A: stays on standalone traces.
    await switchOncallBot(cedar.larkAppId);
    expect(board().props['data-oc-page']).toBe('traces');
    expect(board().props['data-standalone-traces']).toBe('true');
    expect(board().findAllByType('nav')).toHaveLength(0);

    // Leaving traces via open-oncall and returning to Bot Config clears the traces landing target
    // so switching back to Oncall is not pulled back to traces.
    await click({ 'data-action': 'open-oncall' });
    expect(board().props['data-oc-page']).toBe('home');
    await act(async () => {
      board().findByProps({ className: 'oc-crumb' }).findByProps({ className: 'oc-link' }).props.onClick();
    });
    expect(renderer.root.findByProps({ id: 'bd-panel-overview' }).props.hidden).toBe(false);
    await click({ id: 'bd-tab-oncall' });
    expect(board().props['data-oc-page']).toBe('home');
  });

  it('resets and hides the Oncall search bar when entering standalone traces and returning home', async () => {
    await mount();
    await click({ id: 'bd-tab-oncall' });
    await click({ 'data-action': 'oncall-search' });
    const panel = () => renderer.root.findByProps({ id: 'bd-panel-oncall' });
    expect(panel().findAllByProps({ 'data-input': 'botDefaultsFilter' })).toHaveLength(1);

    // 从 Oncall 搜索页进入独立轨迹页，筛选栏不跟过去。
    await click({ 'data-oncall-page': 'traces' });
    expect(panel().findByProps({ className: 'oc-board' }).props['data-standalone-traces']).toBe('true');
    expect(panel().findAllByProps({ 'data-input': 'botDefaultsFilter' })).toHaveLength(0);

    // Returning to Oncall home must not resurrect a stale open search bar.
    await click({ 'data-action': 'open-oncall' });
    expect(panel().findByProps({ className: 'oc-board' }).props['data-oc-page']).toBe('home');
    expect(panel().findAllByProps({ 'data-input': 'botDefaultsFilter' })).toHaveLength(0);
  });

  it('selects an Oncall tab-only link without scrolling to the sticky tab button', async () => {
    const scrollIntoView = vi.fn();
    const tabButton = { scrollIntoView, style: {}, offsetWidth: 100, classList: { add: vi.fn(), remove: vi.fn() } };
    const getElementById = vi.fn(id => id === 'bd-tab-oncall' ? tabButton : null);
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('location', { hash: '#/bot-defaults?tab=oncall' });
    vi.stubGlobal('window', {
      requestAnimationFrame: (callback: FrameRequestCallback) => frames.push(callback),
      cancelAnimationFrame: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(),
      setTimeout: vi.fn(), matchMedia: () => ({ matches: false }),
    });
    vi.stubGlobal('document', { getElementById, querySelector: () => null });
    await mount();
    // Oncall 已是导航末端的工作台入口（非 role="tab"），激活态用 aria-current 表达。
    const oncallEntry = renderer.root.findByProps({ id: 'bd-tab-oncall' });
    expect(oncallEntry.props.role).toBeUndefined();
    expect(oncallEntry.props['aria-current']).toBe('page');
    await act(async () => { for (const frame of frames) frame(0); });
    expect(tabButton.classList.add).toHaveBeenCalledWith('palette-target-flash');
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it('starts a settings search in Overview and filters both Model & Directory columns', async () => {
    vi.stubGlobal('location', { hash: '#/bot-defaults?bot=demo-cedar' });
    await mount();
    expect(renderer.root.findByProps({ id: 'bd-tab-overview' }).props['aria-selected']).toBe(true);
    await input(t('botDefaults.sectionRole'));
    expect(renderer.root.findByProps({ id: 'bd-tab-common' }).props['aria-selected']).toBe(true);
    expect(tile('role').props.hidden).toBe(false);
    expect(tile('working-dir').props.hidden).toBe(true);
    expect(tile('agent').props.hidden).toBe(true);
  });

  it('matches titles and translated field labels, combines filters and clears no results', async () => {
    await mount();
    await click({ id: 'bd-tab-oncall' });
    await click({ 'data-action': 'oncall-search' });
    await input(t('botDefaults.ownerGroupFollowEnabled').toLocaleUpperCase());
    expect(tile('oncall-owner-group-follow').props.hidden).toBe(false);
    expect(tile('oncall-auto-start').props.hidden).toBe(true);
    await click({ id: 'bd-tab-common' });
    await input(t('botDefaults.sectionRole'));
    expect(tile('role').props.hidden).toBe(false);
    await click({ 'data-action': 'bot-defaults-modified-only' });
    expect(tile('role').props.hidden).toBe(true);
    expect(renderer.root.findByProps({ 'data-bd-filter-empty': true })).toBeDefined();
    await click({ 'data-action': 'bot-defaults-clear-filter' });
    expect(tile('role').props.hidden).toBeFalsy();
    expect(renderer.root.findByProps({ 'data-input': 'botDefaultsFilter' }).props.value).toBe('');
    expect(renderer.root.findByProps({ 'data-action': 'bot-defaults-modified-only' }).props['aria-pressed']).toBe(false);
  });

  it('keeps mounted drafts and reapplies the modified filter to the selected Bot', async () => {
    await mount();
    await click({ id: 'bd-tab-oncall' });
    const titleInput = { 'data-input': 'ownerGroupFollowRulePattern' };
    const pattern = () => renderer.root.findAllByProps(titleInput)[0]!;
    expect(pattern().props.value).toBe('Studio');
    await act(async () => { pattern().props.onChange({ currentTarget: { value: 'Studio Draft' } }); });
    await click({ id: 'bd-tab-common' });
    await input('missing query');
    expect(tile('working-dir').props.hidden).toBe(true);
    await click({ 'data-action': 'bot-defaults-clear-filter' });
    expect(pattern().props.value).toBe('Studio Draft');
    await click({ 'data-action': 'bot-defaults-modified-only' });
    expect(tile('working-dir').props.hidden).toBe(false);
    await act(async () => {
      renderer.root.findAllByType(DropdownMenu).find(node => node.props.id === 'bd-bot-selector')!.props.onChange(`lark:${maple.larkAppId}`);
    });
    expect(tile('working-dir').props.hidden).toBe(true);
    expect(renderer.root.findByProps({ 'data-action': 'bot-defaults-modified-only' }).props['aria-pressed']).toBe(true);
  });

  it('reveals the target tab and scrolls to the indexed setting when a summary item is clicked', async () => {
    const scrollIntoView = vi.fn();
    const sandbox = { scrollIntoView, style: {}, offsetWidth: 100, classList: { add: vi.fn(), remove: vi.fn() } };
    const getElementById = vi.fn(id => id === botDefaultsSectionDomId('sandbox') ? sandbox : null);
    let frame: FrameRequestCallback | undefined;
    vi.stubGlobal('window', {
      requestAnimationFrame: (callback: FrameRequestCallback) => { frame = callback; return 1; },
      cancelAnimationFrame: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(),
      setTimeout: vi.fn(), matchMedia: () => ({ matches: false }),
    });
    vi.stubGlobal('document', { getElementById, querySelector: () => null });
    await mount();
    await input('missing query');
    await click({ 'data-bd-summary': 'sandbox' });
    expect(renderer.root.findByProps({ id: 'bd-tab-security' }).props['aria-selected']).toBe(true);
    expect(tile('sandbox').props.hidden).toBeFalsy();
    expect(renderer.root.findByProps({ 'data-input': 'botDefaultsFilter' }).props.value).toBe('');
    expect(frame).toBeDefined();
    await act(async () => { frame!(0); });
    expect(getElementById).toHaveBeenCalledWith(botDefaultsSectionDomId('sandbox'));
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' });
  });
});
