import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AutoStartControls,
  BOT_PROFILE_SHARED_PARTS,
  BotDefaultsCard,
  BotDescriptionControl,
  OwnerGroupFollowControls,
  ReplyStyleSection,
  WorkingDirSection,
} from '../src/dashboard/web/bot-defaults-page.js';
import {
  DASHBOARD_MAX_TURN_TIMEOUT_MS,
  agentAdvancedModifiedCount,
  archiveCodexChoice,
  botDescriptionErrorText,
  botSandboxBlocksReplyCard,
  brandStateLabel,
  carriesAgentSwitchCloseSummary,
  cliSupportsReasoningEffort,
  effectiveAccess,
  herdrConfigVisible,
  herdrPlacementFromConfig,
  herdrSplitDirectionFromConfig,
  isBotDescriptionSnapshot,
  isBotListHash,
  mentionMode,
  nativePolicyModeFrom,
  networkPolicyTemplate,
  networkPolicyUnsupported,
  nonNegativeInteger,
  normTiers,
  normalizeDeepLinkForBot,
  normalizeP2pMode,
  normalizeSettingsSearch,
  normalizeSummaryMemoryPath,
  ownerGroupFollowDraft,
  parseAgentSwitchSummary,
  parseTurnTimeoutMinInput,
  positiveIntegerOrNull,
  quotaFallbackChainDraft,
  readOnlyToolSupportForCli,
  reasoningCatalogKey,
  regularGroupMode,
  residualIdText,
  resolveBotDefaultsSectionVisibility,
  runtimeDraftFromBot,
  sandboxSelectionOverride,
  selectedAgentCliId,
  sessionCapStateLabel,
  skillInjectionResolved,
  startupCommandsAgentDrift,
  statusClass,
  summaryMemoryPath,
  summaryRange,
  textToTiers,
  tiersEqual,
  tiersToText,
  turnTimeoutMinFromMs,
  wecomDeepLinkStep,
  wecomLinkSelection,
  wecomRosterStateText,
  zeroPromptSupportedFor,
  zeroPromptUnsupportedReasonFor,
} from '../src/dashboard/web/bot-defaults-model.js';
import {
  buildPolicyFromRules,
  buildSubstituteTarget,
  buildWorkingDirSavePayload,
  canonicalUiFormDisplay,
  cardPrefRequestFields,
  cleanRuleOverrides,
  countRuleOverrides,
  defaultOncallPolicy,
  emptyOncallBasicDraft,
  emptyOncallConnection,
  emptyOncallIdentity,
  formatImprovementProposal,
  formatImprovementRunError,
  formatImprovementRunStatus,
  formatSubstituteChats,
  hasReviewGrant,
  hasRuleOverrides,
  invalidDraftForPermission,
  isLoopbackAuthUrl,
  isWorkingDirDraftDirty,
  nextRuleId,
  oncallConnectionDirty,
  oncallConnectionValid,
  oncallIdentityDirty,
  oncallIdentityValid,
  oncallSecretDirty,
  oncallSecretStatusText,
  oncallTargetDirty,
  oncallTargetValid,
  onlineReactionEmojis,
  parseSubstituteChats,
  patchCardPrefsFromBody,
  rulesFromPolicy,
  runningLabel,
  sameOncallImprovementConfig,
  sameReviewPrompt,
  sameRunIdentity,
  scheduleMode,
  serializeCardPrefSave,
  skillRegistryJson,
  substituteTargetIdField,
  toggleWeekday,
  workingDirState,
} from '../src/dashboard/web/bot-defaults-payload.js';
import { findBotDefaultsSection, type BotDefaultsRow, type CliOptionsState } from '../src/dashboard/web/bot-defaults.js';
import { botProfileCapabilities } from '../src/dashboard/web/providers/profile.js';
import { t } from '../src/dashboard/web/ui.js';
import { DEFAULT_ONCALL_REVIEW_PROMPT } from '../src/services/oncall-improvement/review-prompt.js';
import type { OncallSelfImprovementConfig } from '../src/services/oncall-improvement/policy.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const activeRenderers: TestRenderer.ReactTestRenderer[] = [];
const echoTr = (key: string, params?: Record<string, string | number>) =>
  params ? `${key}:${JSON.stringify(params)}` : key;

const CLI_STATE: CliOptionsState = {
  options: [
    { id: 'codex', label: 'Codex' },
    { id: 'claude-code', label: 'Claude Code' },
    { id: 'riff', label: 'Riff' },
    { id: 'mojo', label: 'Mojo' },
  ],
  ttadkModelDefault: '',
  ttadkModelSuggestions: [],
};

afterEach(async () => {
  for (const r of activeRenderers.splice(0)) {
    await act(async () => r.unmount());
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Sandbox path text editor', () => {
  it('rejects the first malformed rule instead of returning a partial policy', () => {
    for (const rule of ['deny-/work/secret', 'deny  ', 'unknown /work/secret', 'rw:/work']) {
      expect(textToTiers(`# example\r\n\r\nrw /work\r\n${rule}\r\nro /docs`)).toEqual({ invalidLine: 4 });
    }
    expect(textToTiers('\t# intentionally empty\n')).toEqual({ readWrite: [], readOnly: [], deny: [] });
  });

  it('keeps invalid text out of the preview, tree and PUT until the line is corrected', async () => {
    const writes: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/fs/list') return Response.json({ ok: true, entries: [] });
      const sandboxPaths = JSON.parse(String(init?.body));
      writes.push({ url, method: init?.method, sandboxPaths });
      return Response.json({ ok: true, sandboxPaths });
    }));
    let renderer!: TestRenderer.ReactTestRenderer;
    const patchBot = vi.fn();
    await act(async () => {
      renderer = TestRenderer.create(createElement(BOT_PROFILE_SHARED_PARTS.SandboxPathsSection, {
        bot: { larkAppId: 'cli_demo', sandboxPaths: { readWrite: [], readOnly: [], deny: ['/old'] } }, patchBot,
      }));
    });
    activeRenderers.push(renderer);
    const { root } = renderer;
    const toggle = (key: string) => root.findByProps({ children: t(key) });
    const save = () => root.findByProps({ 'data-action': 'save-sandbox-paths' });
    const input = () => root.findByProps({ 'data-field': 'sandbox-paths-text' });
    const edit = async (value: string) => {
      await act(async () => { input().props.onChange({ target: { value } }); });
    };
    await act(async () => { toggle('botDefaults.sbxPathsTextMode').props.onClick(); });
    await act(async () => {
      root.findByProps({ 'data-field': 'sandbox-path-test' }).props.onChange({ target: { value: '/work/secret' } });
    });
    await edit('rw /work');
    expect(root.findAllByProps({ 'data-test-access': 'readWrite' })).toHaveLength(1);
    const broken = 'rw /work\ndeny-/work/secret';
    await edit(broken);
    // Even a programmatic invocation of the disabled action must not send a partial PUT.
    await act(async () => { save().props.onClick(); });
    expect(writes).toEqual([]);
    expect(patchBot).not.toHaveBeenCalled();
    expect(input().props.value).toBe(broken);
    expect(input().props['aria-invalid']).toBe(true);
    expect(root.findByProps({ role: 'alert' }).props.id).toBe(input().props['aria-describedby']);
    expect(save().props.disabled).toBe(true);
    expect(toggle('botDefaults.sbxPathsTreeMode').props.disabled).toBe(true);
    expect(root.findAllByProps({ 'data-test-access': 'readWrite' })).toHaveLength(0);

    await edit('rw /work\nDENY:\t/work/secret\nreadOnly /shared docs');
    expect(root.findAllByProps({ role: 'alert' })).toHaveLength(0);
    expect(root.findAllByProps({ 'data-test-access': 'deny' })).toHaveLength(1);
    expect(save().props.disabled).toBe(false);
    await act(async () => { toggle('botDefaults.sbxPathsTreeMode').props.onClick(); });
    await act(async () => { save().props.onClick(); });
    const sandboxPaths = { readWrite: ['/work'], readOnly: ['/shared docs'], deny: ['/work/secret'] };
    expect(writes).toEqual([{ url: '/api/bots/cli_demo/sandbox-paths', method: 'PUT', sandboxPaths }]);
    expect(patchBot).toHaveBeenCalledWith('cli_demo', { sandboxPaths });
  });
});

describe('readOnlyToolSupportForCli', () => {
  it('does not borrow the allowlist sandbox support matrix', () => {
    expect(readOnlyToolSupportForCli('claude-code')).toBe('full');
    expect(readOnlyToolSupportForCli('codex')).toBe('unknown');
    expect(readOnlyToolSupportForCli('codex-app')).toBe('partial');
    expect(readOnlyToolSupportForCli('antigravity')).toBe('unknown');
    expect(readOnlyToolSupportForCli(undefined)).toBe('unknown');
  });
});

describe('BotDefaultsSectionVisibility & remote CLI layout behavior', () => {
  const larkCaps = botProfileCapabilities('lark');

  it('keeps the path editor available for both active and preconfigured allowlists', () => {
    const visible = (row: Partial<BotDefaultsRow>) =>
      resolveBotDefaultsSectionVisibility({ cliId: 'codex', sandboxMode: 'off', ...row }, larkCaps).showSandboxPaths;
    expect(visible({ effectiveSandboxMode: 'oncall' })).toBe(true);
    // Saving the bot mode clears the daemon snapshot until the next reload.
    expect(visible({ effectiveSandboxMode: null, sandboxEnvForce: 'oncall' })).toBe(true);
    expect(visible({ readIsolation: true })).toBe(true);
    expect(visible({ sandboxMode: 'oncall', effectiveSandboxMode: 'scratch' })).toBe(true);
    expect(visible({ sandboxEnvForce: 'scratch', readIsolation: true })).toBe(false);
    expect(visible({ localSandboxApplies: false, sandboxEnvForce: 'oncall' })).toBe(false);
    expect(visible({ cliId: 'riff', sandboxMode: 'oncall' })).toBe(false);
  });

  it('hides backend selector for remote CLIs (riff/mojo) while keeping file sandbox for mojo', () => {
    const riffVis = resolveBotDefaultsSectionVisibility({ cliId: 'riff' }, larkCaps);
    expect(riffVis.showBackend).toBe(false);
    expect(riffVis.showSandbox).toBe(false);
    expect(riffVis.showSandboxPaths).toBe(false);

    const mojoVis = resolveBotDefaultsSectionVisibility({ cliId: 'mojo', sandboxMode: 'oncall' }, larkCaps);
    expect(mojoVis.showBackend).toBe(false);
    expect(mojoVis.showSandbox).toBe(true);
    expect(mojoVis.showSandboxPaths).toBe(true);

    const codexVis = resolveBotDefaultsSectionVisibility({ cliId: 'codex', sandboxMode: 'off' }, larkCaps);
    expect(codexVis.showBackend).toBe(true);
    expect(codexVis.showSandbox).toBe(true);
    expect(codexVis.showSandboxPaths).toBe(false);
    expect(codexVis.showCodexAuth).toBe(true);
    expect(codexVis.showCodexAppDisplay).toBe(true);
  });

  it('gates Claude prompt cache, Antigravity ACP provider recovery, and Oncall eligibility', () => {
    const claudeVis = resolveBotDefaultsSectionVisibility({ cliId: 'claude-code' }, larkCaps);
    expect(claudeVis.showPromptCache).toBe(true);
    expect(claudeVis.showProviderRecovery).toBe(true);

    const agTerminal = resolveBotDefaultsSectionVisibility(
      { cliId: 'antigravity', antigravityTransport: 'terminal' },
      larkCaps,
    );
    expect(agTerminal.showProviderRecovery).toBe(true);

    const agAcp = resolveBotDefaultsSectionVisibility(
      { cliId: 'antigravity', antigravityTransport: 'acp' },
      larkCaps,
    );
    expect(agAcp.showProviderRecovery).toBe(false);

    const larkBrand = resolveBotDefaultsSectionVisibility({ cliId: 'codex', brand: 'lark' }, larkCaps);
    expect(larkBrand.supportsOncall).toBe(false);
    expect(larkBrand.tabs).not.toContain('oncall');
    expect(larkBrand.showApprovalCompat).toBe(false);

    const apiOnly = resolveBotDefaultsSectionVisibility({ cliId: 'codex', apiOnly: true }, larkCaps);
    expect(apiOnly.supportsOncall).toBe(false);
    expect(apiOnly.showSubstituteRoutes).toBe(false);
    expect(apiOnly.showApprovalCompat).toBe(false);
  });

  it('renders BotDefaultsCard without backend tile for riff/mojo and keeps sandbox tile for mojo', () => {
    const baseProps = {
      bots: [] as BotDefaultsRow[],
      cliState: CLI_STATE,
      patchBot: vi.fn(),
      brandEnabled: false,
      onTabChange: vi.fn(),
      onLocate: vi.fn(),
      filterQuery: '',
      onFilterQuery: vi.fn(),
      modifiedOnly: false,
      onModifiedOnly: vi.fn(),
      onClearFilter: vi.fn(),
    };

    const riffAdvHtml = renderToStaticMarkup(createElement(BotDefaultsCard, {
      ...baseProps,
      bot: { larkAppId: 'cli_riff', cliId: 'riff' },
      activeTab: 'advanced',
    }));
    expect(riffAdvHtml).not.toContain('id="bd-section-backend"');

    const riffSecHtml = renderToStaticMarkup(createElement(BotDefaultsCard, {
      ...baseProps,
      bot: { larkAppId: 'cli_riff', cliId: 'riff' },
      activeTab: 'security',
    }));
    expect(riffSecHtml).not.toContain('id="bd-section-sandbox"');

    const mojoAdvHtml = renderToStaticMarkup(createElement(BotDefaultsCard, {
      ...baseProps,
      bot: { larkAppId: 'cli_mojo', cliId: 'mojo' },
      activeTab: 'advanced',
    }));
    expect(mojoAdvHtml).not.toContain('id="bd-section-backend"');

    const mojoSecHtml = renderToStaticMarkup(createElement(BotDefaultsCard, {
      ...baseProps,
      bot: { larkAppId: 'cli_mojo', cliId: 'mojo' },
      activeTab: 'security',
    }));
    expect(mojoSecHtml).toContain('id="bd-section-sandbox"');

    const codexAdvHtml = renderToStaticMarkup(createElement(BotDefaultsCard, {
      ...baseProps,
      bot: { larkAppId: 'cli_codex', cliId: 'codex' },
      activeTab: 'advanced',
    }));
    expect(codexAdvHtml).toContain('id="bd-section-backend"');
  });
});

describe('WorkingDirSection AgentManagedLock boundary & draft/payload model', () => {
  it('keeps AutoStartControls outside the inert workspace AgentManagedLock container', async () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(createElement(WorkingDirSection, {
        bot: { larkAppId: 'cli_locked', defaultWorkingDir: '/repo' },
        lock: { id: 'agent-1', name: 'Ops Agent', sections: ['workspace'] },
        patchBot: vi.fn(),
        putCardPref: vi.fn(async () => ({ ok: true, status: 200, body: { ok: true } })),
      }));
    });
    activeRenderers.push(renderer);

    const lockBody = renderer.root.findByProps({ className: 'bd-agent-lock-body' });
    expect(lockBody.props.inert).toBe(true);
    // AutoStartControls and OwnerGroupFollowControls stay outside the locked workspace body
    expect(lockBody.findAllByType(AutoStartControls)).toHaveLength(0);
    expect(lockBody.findAllByType(OwnerGroupFollowControls)).toHaveLength(0);
    expect(renderer.root.findAllByType(AutoStartControls)).toHaveLength(1);
    expect(renderer.root.findAllByType(OwnerGroupFollowControls)).toHaveLength(1);
  });

  it('computes workingDirState, dirty state, and omits unchanged topicStartConfirm from payload', () => {
    const bot: BotDefaultsRow = {
      larkAppId: 'cli_wd',
      defaultWorkingDir: '/workspace',
      defaultWorkingDirAutoWorktree: true,
      defaultWorkingDirAutoWorktreeNotify: true,
      defaultWorkingDirAutoWorktreeFailClosed: false,
      topicStartConfirm: false,
    };
    expect(workingDirState(bot)).toEqual({ mode: 'default', workingDir: '/workspace' });
    expect(workingDirState({ defaultOncall: { enabled: true, workingDir: '/oncall' } })).toEqual({
      mode: 'oncall',
      workingDir: '/oncall',
    });
    expect(workingDirState({})).toEqual({ mode: 'off', workingDir: '' });

    const cleanDraft = {
      mode: 'default' as const,
      workingDir: ' /workspace ',
      autoWorktree: true,
      autoWorktreeNotify: true,
      autoWorktreeFailClosed: false,
      topicStartConfirm: false,
      oncallTraceDir: '',
      oncallTraceBytedcli: false,
    };
    expect(isWorkingDirDraftDirty(bot, cleanDraft, { manageTopicStartConfirm: true, hasOncallEntry: false })).toBe(false);
    expect(isWorkingDirDraftDirty(bot, { ...cleanDraft, autoWorktreeFailClosed: true }, { manageTopicStartConfirm: true, hasOncallEntry: false })).toBe(true);
    expect(isWorkingDirDraftDirty(bot, { ...cleanDraft, topicStartConfirm: true }, { manageTopicStartConfirm: false, hasOncallEntry: false })).toBe(false);
    expect(isWorkingDirDraftDirty(bot, { ...cleanDraft, topicStartConfirm: true }, { manageTopicStartConfirm: true, hasOncallEntry: false })).toBe(true);

    const unchangedPayload = buildWorkingDirSavePayload(bot, cleanDraft, { manageTopicStartConfirm: true, hasOncallEntry: true });
    expect(unchangedPayload.topicStartConfirmChanged).toBe(false);
    expect(unchangedPayload.payload).not.toHaveProperty('topicStartConfirm');
    expect(unchangedPayload.payload).not.toHaveProperty('traceDir');

    const oncallPayload = buildWorkingDirSavePayload(
      bot,
      { ...cleanDraft, mode: 'oncall', workingDir: '/oncall', topicStartConfirm: true, oncallTraceDir: ' /traces ', oncallTraceBytedcli: true },
      { manageTopicStartConfirm: true, hasOncallEntry: false },
    );
    expect(oncallPayload.topicStartConfirmChanged).toBe(true);
    expect(oncallPayload.payload).toEqual({
      mode: 'oncall',
      workingDir: '/oncall',
      autoWorktree: false,
      autoWorktreeNotify: true,
      autoWorktreeFailClosed: false,
      topicStartConfirm: true,
      traceDir: '/traces',
      createTraceDir: true,
      traceBytedcli: true,
    });
  });
});

describe('ReplyStyleSection synthetic event safety & save behavior', () => {
  it('captures currentTarget.value before deferred setDraft updaters on recipePrompt and layoutTags', async () => {
    const patchBot = vi.fn();
    const fetchMock = vi.fn(async () => Response.json({
      ok: true,
      replyStyle: { recipePrompt: '优先风险', layoutTags: { result: '结论' } },
    }));
    vi.stubGlobal('fetch', fetchMock);

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(createElement(ReplyStyleSection, {
        bot: { larkAppId: 'cli_style' },
        patchBot,
      }));
    });
    activeRenderers.push(renderer);

    // Fire recipePrompt onChange and null currentTarget immediately after handler returns
    const textarea = renderer.root.findByProps({ 'data-input': 'replyStyle.recipePrompt' });
    await act(async () => {
      const event: { currentTarget: { value: string } | null } = { currentTarget: { value: '优先风险' } };
      textarea.props.onChange(event);
      event.currentTarget = null;
    });
    expect(renderer.root.findByProps({ 'data-input': 'replyStyle.recipePrompt' }).props.value).toBe('优先风险');

    // Switch result tag mode to custom, then fire layoutTags.result onChange and null currentTarget
    const tagModeField = renderer.root.findAll(n => n.props.dataInput === 'replyStyle.layoutTagModes.result')[0]!;
    await act(async () => {
      tagModeField.props.onChange('custom');
    });

    // Blank custom tag blocks save without calling fetch
    await act(async () => {
      await renderer.root.findByProps({ 'data-action': 'save-reply-style' }).props.onClick();
    });
    expect(fetchMock).not.toHaveBeenCalled();

    const tagInput = renderer.root.findByProps({ 'data-input': 'replyStyle.layoutTags.result' });
    await act(async () => {
      const event: { currentTarget: { value: string } | null } = { currentTarget: { value: '结论' } };
      tagInput.props.onChange(event);
      event.currentTarget = null;
    });
    expect(renderer.root.findByProps({ 'data-input': 'replyStyle.layoutTags.result' }).props.value).toBe('结论');

    await act(async () => {
      await renderer.root.findByProps({ 'data-action': 'save-reply-style' }).props.onClick();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(patchBot).toHaveBeenCalledWith('cli_style', {
      replyStyle: { recipePrompt: '优先风险', layoutTags: { result: '结论' } },
    });
  });
});

describe('BotDescriptionControl deferred GET /description & synthetic event safety', () => {
  it('loads descriptions lazily once on open and survives nulled currentTarget on textarea change', async () => {
    const fetchMock = vi.fn(async () => Response.json({
      primaryLang: 'zh_cn',
      languages: [{ lang: 'zh_cn', description: '原始简介' }],
    }));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('document', { body: { nodeType: 1, nodeName: 'BODY', children: [] } });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(createElement(BotDescriptionControl, {
        bot: { larkAppId: 'cli_desc' },
      }));
    });
    activeRenderers.push(renderer);

    // Deferred load: no GET /description on mount
    expect(fetchMock).toHaveBeenCalledTimes(0);

    // Opening editor fetches GET /description once
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'edit-bot-description' }).props.onClick();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toBe('/api/bots/cli_desc/description');

    // Textarea onChange must capture value synchronously before deferred updater
    const textarea = renderer.root.findByType('textarea');
    const longEmoji = '🧪'.repeat(125);
    await act(async () => {
      const event: { currentTarget: { value: string } | null } = { currentTarget: { value: longEmoji } };
      textarea.props.onChange(event);
      event.currentTarget = null;
    });
    expect(Array.from(renderer.root.findByType('textarea').props.value as string)).toHaveLength(120);

    // Closing and reopening does not trigger a second GET once snapshot is cached
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'close-bot-description' }).props.onClick();
    });
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'edit-bot-description' }).props.onClick();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('validates description snapshots and formats known/unknown error codes', () => {
    expect(isBotDescriptionSnapshot({ primaryLang: 'zh_cn', languages: [{ lang: 'zh_cn', description: 'ok' }] })).toBe(true);
    expect(isBotDescriptionSnapshot({ primaryLang: 'zh_cn', languages: [{ lang: 'zh_cn', description: 1 }] })).toBe(false);
    expect(isBotDescriptionSnapshot(null)).toBe(false);

    expect(botDescriptionErrorText(echoTr, { ok: false, status: 401, body: { error: 'no_session' } }))
      .toBe('botDefaults.descriptionWarn.no_session');
    expect(botDescriptionErrorText(echoTr, { ok: false, status: 500, body: { error: 'api_error', message: 'Upstream 502' } }))
      .toBe('Upstream 502');
    expect(botDescriptionErrorText(echoTr, { ok: false, status: 500, body: { error: 'api_error' } }))
      .toBe('botDefaults.descriptionWarn.api_error');
    expect(botDescriptionErrorText(echoTr, { ok: false, status: 400, body: { error: 'custom_code', message: 'Custom' } }))
      .toBe('Custom');
    expect(botDescriptionErrorText(echoTr, { ok: false, status: 503, body: {} }))
      .toBe('503');
  });
});

describe('integer settings', () => {
  it.each(['9007199254740992', '9007199254740993', '9'.repeat(400)])('rejects unsafe integer input %#', value => {
    expect([positiveIntegerOrNull(value), nonNegativeInteger(value, 50)]).toEqual(['invalid', null]);
  });

  it('accepts the largest safe integer', () => {
    expect(positiveIntegerOrNull('9007199254740991')).toBe(Number.MAX_SAFE_INTEGER);
    expect(nonNegativeInteger('9007199254740991', 50)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it.each([
    ['maxLiveWorkers', 'save-session-cap'],
    ['idleSuspendMinutes', 'save-idle-ttl'],
    ['summaryLimit', 'save-summary-trigger'],
    ['summarySinceHours', 'save-summary-trigger'],
  ])('does not reset %s when the browser reports badInput with an empty value', async (name, action) => {
    const request = vi.fn(async (_url: string, _init: RequestInit) => ({ ok: true, status: 200, json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', request);
    const validity = { badInput: true };
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(createElement(BotDefaultsCard, {
        bot: { larkAppId: 'cli_test', cliId: 'codex', maxLiveWorkers: 7, idleSuspendMinutes: 15 },
        bots: [], cliState: CLI_STATE, activeTab: 'sessions', patchBot: vi.fn(),
        brandEnabled: false, onTabChange: vi.fn(), onLocate: vi.fn(),
        filterQuery: '', onFilterQuery: vi.fn(), modifiedOnly: false, onModifiedOnly: vi.fn(), onClearFilter: vi.fn(),
      }), {
        createNodeMock: el => (el.props as { 'data-input'?: string })['data-input'] === name ? { validity } : null,
      });
    });
    activeRenderers.push(renderer);
    const field = renderer.root.findByProps({ 'data-input': name });
    const button = renderer.root.findByProps({ 'data-action': action });
    act(() => field.props.onChange({ currentTarget: { value: '' } }));
    request.mockClear();
    await act(async () => button.props.onClick());
    expect(request).not.toHaveBeenCalled();
    // Deleting the invalid text also produces ''. The next save is intentional.
    validity.badInput = false;
    await act(async () => button.props.onClick());
    expect(request).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(request.mock.calls[0]![1].body));
    expect(body).toEqual(action === 'save-summary-trigger' ? { limit: 50, sinceHours: 24 } : { [name]: null });
  });
});

describe('bot-defaults-model pure helpers', () => {
  it('resolves CLI selection keys for reasoning effort & runtime draft normalization', () => {
    expect(selectedAgentCliId('codex')).toBe('codex');
    expect(selectedAgentCliId('ttadk-x-claude')).toBe('claude-code');
    expect(reasoningCatalogKey('ttadk-x-claude')).toBe('claude-code');
    expect(cliSupportsReasoningEffort('codex')).toBe(true);
    expect(cliSupportsReasoningEffort('riff')).toBe(false);

    expect(nativePolicyModeFrom({ mode: 'custom' })).toBe('custom');
    expect(nativePolicyModeFrom({ mode: 'other' })).toBe('passthrough');
    expect(nativePolicyModeFrom(undefined)).toBe('passthrough');

    expect(runtimeDraftFromBot({})).toMatchObject({ mode: 'official', executable: '', legacyPath: '', updateProvider: 'auto' });
    expect(runtimeDraftFromBot({ cliPathOverride: ' /usr/local/bin/codex ' })).toMatchObject({
      mode: 'legacy',
      executable: '/usr/local/bin/codex',
      legacyPath: '/usr/local/bin/codex',
    });
    expect(runtimeDraftFromBot({
      cliRuntime: {
        id: 'corp',
        displayName: 'Corp',
        executable: '/opt/corp/cli',
        update: { provider: 'npm', packageName: '@corp/cli' },
      },
    })).toEqual({
      mode: 'custom',
      id: 'corp',
      displayName: 'Corp',
      executable: '/opt/corp/cli',
      legacyPath: '',
      updateProvider: 'npm',
      packageName: '@corp/cli',
    });
  });

  it('parses agent-switch close summaries fail-closed when residual ids are missing or blank', () => {
    expect(carriesAgentSwitchCloseSummary(null)).toBe(false);
    expect(carriesAgentSwitchCloseSummary({ closedMismatchedResidual: 1 })).toBe(true);

    expect(parseAgentSwitchSummary({ closedMismatchedSessions: 2, closedMismatchedResidual: 1 })).toEqual({
      closed: 2,
      failed: 0,
      residual: 1,
      residualIds: ['unknown'],
      hasResidual: true,
    });
    expect(parseAgentSwitchSummary({ closedMismatchedResidualTaskIds: ['task-1', '  '] })).toEqual({
      closed: 0,
      failed: 0,
      residual: 2,
      residualIds: ['task-1', 'unknown'],
      hasResidual: true,
    });
    expect(residualIdText({ residualIds: [] }, echoTr)).toBe('');
    expect(residualIdText({ residualIds: ['a', 'b'] }, echoTr)).toContain('a, b');
  });

  it('validates numeric, timeout, search, status and display helpers', () => {
    expect(positiveIntegerOrNull('')).toBeNull();
    expect(positiveIntegerOrNull(' 42 ')).toBe(42);
    expect(positiveIntegerOrNull('0')).toBe('invalid');
    expect(positiveIntegerOrNull('-3')).toBe('invalid');
    expect(positiveIntegerOrNull('1.5')).toBe('invalid');

    expect(nonNegativeInteger('', 10)).toBe(10);
    expect(nonNegativeInteger('0', 10)).toBe(0);
    expect(nonNegativeInteger('25', 10)).toBe(25);
    expect(nonNegativeInteger('-1', 10)).toBeNull();

    expect(normalizeSettingsSearch('  Hello   World \n ')).toBe('hello world');
    expect(statusClass(null, 'extra')).toBe('oncall-status extra');
    expect(statusClass({ text: 'ok', ok: true })).toBe('oncall-status hint-ok');
    expect(statusClass({ text: 'err', ok: false })).toBe('oncall-status hint-warn-inline');

    expect(brandStateLabel(null, echoTr)).toBe('botDefaults.brandStateDefault');
    expect(brandStateLabel('   ', echoTr)).toBe('botDefaults.brandStateOff');
    expect(brandStateLabel('Acme', echoTr)).toBe('botDefaults.brandStateCustom');
    expect(sessionCapStateLabel(null, echoTr)).toBe('botDefaults.maxLiveWorkersStateDefault');
    expect(sessionCapStateLabel(5, echoTr)).toContain('5');

    // Timeout round-trip
    expect(turnTimeoutMinFromMs(undefined)).toBe('');
    expect(turnTimeoutMinFromMs(0)).toBe('');
    expect(turnTimeoutMinFromMs(DASHBOARD_MAX_TURN_TIMEOUT_MS + 1)).toBe('');
    expect(turnTimeoutMinFromMs(120_000)).toBe('2');
    const decimalMin = turnTimeoutMinFromMs(90_001);
    expect(parseTurnTimeoutMinInput(decimalMin)).toBe(90_001);
    expect(parseTurnTimeoutMinInput('')).toBe('');
    expect(parseTurnTimeoutMinInput('0')).toBe('invalid');
    expect(parseTurnTimeoutMinInput('-1')).toBe('invalid');
    expect(parseTurnTimeoutMinInput('abc')).toBe('invalid');
    expect(parseTurnTimeoutMinInput(String(DASHBOARD_MAX_TURN_TIMEOUT_MS / 60_000 + 1))).toBe('invalid');
  });

  it('computes sandbox overrides, path tiers, reply-card/zero-prompt/herdr/network-policy predicates', () => {
    expect(sandboxSelectionOverride({ localSandboxApplies: false, sandboxEnvForce: 'oncall', readIsolation: true }, 'off')).toBeNull();
    expect(sandboxSelectionOverride({ sandboxEnvForce: 'oncall', readIsolation: false }, 'off')).toEqual({ envMode: 'oncall' });
    expect(sandboxSelectionOverride({ sandboxEnvForce: 'scratch', readIsolation: true }, 'scratch')).toEqual({ rejectsCombo: true });
    expect(sandboxSelectionOverride({ readIsolation: true }, 'off')).toEqual({ legacyReadIsolation: true });
    expect(sandboxSelectionOverride({ readIsolation: true }, 'oncall')).toBeNull();

    const parsed = textToTiers([
      '# comment',
      'rw  ~/work',
      'ro: ~/work/docs',
      '-   ~/work/docs/secret',
      'readWrite ~/work/docs/secret',
    ].join('\n'));
    if ('invalidLine' in parsed) throw new Error(`unexpected invalid line ${parsed.invalidLine}`);
    expect(parsed).toEqual({
      readWrite: ['~/work', '~/work/docs/secret'],
      readOnly: ['~/work/docs'],
      deny: ['~/work/docs/secret'],
    });
    expect(tiersEqual(parsed, normTiers({
      readWrite: ['~/work/docs/secret', '~/work'],
      readOnly: ['~/work/docs'],
      deny: ['~/work/docs/secret'],
    }))).toBe(true);
    expect(tiersToText(parsed)).toContain('rw  ~/work');
    // At equal depth, deny beats readWrite; deepest matching prefix wins
    expect(effectiveAccess(parsed, '/home/u/work/docs/secret/a.txt', '/home/u')).toEqual({
      access: 'deny',
      rule: '~/work/docs/secret',
    });
    expect(effectiveAccess(parsed, '/home/u/work/docs/readme.md', '/home/u')).toEqual({
      access: 'readOnly',
      rule: '~/work/docs',
    });
    expect(effectiveAccess(parsed, '/etc/hosts', '/home/u')).toEqual({ access: 'none' });

    expect(botSandboxBlocksReplyCard({ sandboxMode: 'off', readIsolation: false })).toBe(false);
    expect(botSandboxBlocksReplyCard({ sandboxMode: 'oncall' })).toBe(true);
    expect(botSandboxBlocksReplyCard({ sandbox: true })).toBe(true);
    expect(botSandboxBlocksReplyCard({ sandboxMode: 'off', readIsolation: true })).toBe(true);

    expect(herdrConfigVisible({ cliId: 'codex', backendType: 'herdr' })).toBe(true);
    expect(herdrConfigVisible({ cliId: 'riff', backendType: 'herdr' })).toBe(false);
    expect(herdrPlacementFromConfig('split')).toBe('split');
    expect(herdrPlacementFromConfig('other')).toBe('');
    expect(herdrSplitDirectionFromConfig('down')).toBe('down');
    expect(herdrSplitDirectionFromConfig('left')).toBe('');

    expect(zeroPromptSupportedFor({ cliId: 'codex', backendType: 'tmux', sandboxMode: 'off' })).toBe(true);
    expect(zeroPromptUnsupportedReasonFor({ cliId: 'riff', backendType: 'tmux', sandboxMode: 'off' })).toBe('cli_unsupported');

    expect(networkPolicyTemplate({
      sandboxNetworkHostDns: ['1.1.1.1'],
      sandboxNetworkProxyEnv: ['HTTP_PROXY'],
    })).toEqual({
      version: 1,
      public: { mode: 'allow' },
      private: { mode: 'block' },
      dnsServers: ['1.1.1.1'],
      proxyMode: 'trusted-egress',
    });
    expect(networkPolicyUnsupported({
      cliId: 'codex',
      sandboxNetworkPolicyPlatform: 'darwin',
      backendType: 'tmux',
      sandboxMode: 'oncall',
    })?.key).toBe('botDefaults.networkUnsupportedPlatform');
    expect(networkPolicyUnsupported({
      cliId: 'codex',
      sandboxNetworkPolicyPlatform: 'linux',
      backendType: 'herdr',
      sandboxMode: 'oncall',
    })?.key).toBe('botDefaults.networkUnsupportedBackend');
    expect(networkPolicyUnsupported({
      cliId: 'codex',
      sandboxNetworkPolicyPlatform: 'linux',
      backendType: 'tmux',
      sandboxMode: 'off',
    })?.key).toBe('botDefaults.networkUnsupportedMode');
    expect(networkPolicyUnsupported({
      cliId: 'codex',
      sandboxNetworkPolicyPlatform: 'linux',
      backendType: 'tmux',
      sandboxMode: 'oncall',
    })).toBeUndefined();
  });

  it('normalizes agent lock drift, advanced modified count, modes, deep links & wecom routing', () => {
    expect(startupCommandsAgentDrift(
      { id: 'a', name: 'A', sections: ['startup'], startup: { commands: ['/init', '/model'] } },
      '/init\n/other',
    )).toEqual({ agent: ['/init', '/model'], bot: ['/init', '/other'] });
    expect(startupCommandsAgentDrift(
      { id: 'a', name: 'A', sections: ['startup'], startup: { commands: ['/init'] } },
      '/init',
    )).toBeNull();

    expect(agentAdvancedModifiedCount({ larkAppId: 'x' })).toBe(0);
    expect(agentAdvancedModifiedCount({
      larkAppId: 'x',
      cliPathOverride: '/bin/x',
      dshRuntime: 'tui',
      turnTimeoutMs: 60_000,
      skillInjection: 'off',
      skillInjectionDefault: 'prompt',
    })).toBe(4);

    expect(skillInjectionResolved({ skillInjection: 'global', skillInjectionDefault: 'prompt' })).toBe('global');
    expect(skillInjectionResolved({ skillInjectionDefault: 'off' })).toBe('off');
    expect(archiveCodexChoice(true)).toBe('on');
    expect(archiveCodexChoice(false)).toBe('off');
    expect(archiveCodexChoice(null)).toBe('inherit');

    expect(normalizeSummaryMemoryPath('  ')).toBe('summary.md');
    expect(summaryMemoryPath({ summaryMemoryPath: 'notes/sum.md' })).toBe('notes/sum.md');
    expect(summaryRange({ summaryRange: { limit: -1, sinceHours: 12 } })).toEqual({ limit: 50, sinceHours: 12 });
    expect(normalizeP2pMode('thread')).toBe('thread');
    expect(normalizeP2pMode('group')).toBe('group');
    expect(normalizeP2pMode('other')).toBe('chat');
    expect(regularGroupMode({ regularGroupReplyMode: 'shared' })).toBe('shared');
    expect(regularGroupMode({})).toBe('chat-topic');
    expect(mentionMode({ regularGroupMentionMode: 'ambient' })).toBe('ambient');
    expect(mentionMode({})).toBe('always');

    expect(quotaFallbackChainDraft(undefined)).toEqual([{ cliId: '', model: '' }]);
    expect(quotaFallbackChainDraft({ enabled: true, kinds: ['usage'], steps: [{ cliId: 'codex' }] }))
      .toEqual([{ cliId: 'codex', model: '' }]);
    expect(ownerGroupFollowDraft(null)).toMatchObject({ filtered: false, includeRules: [], excludeRules: [], excluded: '' });

    expect(wecomLinkSelection(['w1', 'w2'], 'w2', 'w1')).toBe('w2');
    expect(wecomLinkSelection(['w1', 'w2'], 'missing', 'w2')).toBe('w2');
    expect(wecomLinkSelection(['w1', 'w2'], null, null)).toBe('w1');
    expect(wecomLinkSelection([], 'w1', null)).toBeNull();

    expect(wecomDeepLinkStep({ choosing: true, tabChanged: false, target: 'w1', shownWecomId: null, configSettled: false, larkShown: false })).toBe('wait');
    expect(wecomDeepLinkStep({ choosing: false, tabChanged: true, target: 'w1', shownWecomId: 'w1', configSettled: true, larkShown: false })).toBe('drop');
    expect(wecomDeepLinkStep({ choosing: false, tabChanged: false, target: null, shownWecomId: null, configSettled: false, larkShown: true })).toBe('land');
    expect(wecomDeepLinkStep({ choosing: false, tabChanged: false, target: 'w1', shownWecomId: 'w2', configSettled: true, larkShown: false })).toBe('drop');
    expect(wecomDeepLinkStep({ choosing: false, tabChanged: false, target: 'w1', shownWecomId: 'w1', configSettled: true, larkShown: false })).toBe('land');

    expect(isBotListHash('#/bot-defaults')).toBe(true);
    expect(isBotListHash('#/bot-defaults?foo=1')).toBe(true);
    expect(isBotListHash('#/bot-defaults?bot=cli_1')).toBe(false);
    expect(isBotListHash('#/sessions')).toBe(false);

    expect(wecomRosterStateText({ connection: 'connected', gateway: 'running', stateWriteFailure: 'err' }, echoTr))
      .toBe('botDefaults.wecomRosterStateWriteFailed');
    expect(wecomRosterStateText({ connection: 'connected', gateway: 'running' }, echoTr))
      .toBe('botDefaults.wecomRosterConnected');
    expect(wecomRosterStateText({ connection: 'disconnected', gateway: 'running' }, echoTr))
      .toBe('botDefaults.wecomRosterRunning');
    expect(wecomRosterStateText({ connection: 'disconnected', gateway: 'stopped' }, echoTr))
      .toBe('botDefaults.wecomRosterConfigured');

    // Deep-link normalization for non-oncall-workspace bots
    const oncallTraceSec = findBotDefaultsSection('oncall-traces')!;
    const downgraded = normalizeDeepLinkForBot(
      { tab: 'oncall', section: oncallTraceSec, field: 'ocTrace.scope' },
      { brand: 'lark' },
      'lark',
    );
    expect(downgraded.tab).toBe('common');
    expect(downgraded.section?.id).toBe('working-dir');
    expect(downgraded.field).toBe('ocTrace.scope');

    const bareDowngraded = normalizeDeepLinkForBot({ tab: 'oncall', section: null, field: null }, { apiOnly: true }, 'lark');
    expect(bareDowngraded.tab).toBe('common');
  });
});

describe('bot-defaults-payload serialization, diffing & Oncall builders', () => {
  it('serializes overlapping and companion card-pref lanes while allowing disjoint lanes in parallel', async () => {
    expect(cardPrefRequestFields({ replyCardMode: 'classic' })).toEqual(['cotEnabled', 'disableStreamingCard', 'replyCardMode']);
    expect(cardPrefRequestFields({ adaptiveReplies: true })).toEqual(['adaptiveReplies', 'cotEnabled']);
    expect(cardPrefRequestFields({ codexBrowser: true })).toEqual(['codexBrowser', 'codexBrowserAutoApproveOrigins']);

    const queues = new Map<string, Promise<void>>();
    const order: string[] = [];
    let releaseFirst!: () => void;

    const p1 = serializeCardPrefSave(queues, 'app1', { replyCardMode: 'unified' }, async () => {
      order.push('p1:start');
      await new Promise<void>(resolve => { releaseFirst = resolve; });
      order.push('p1:end');
      return 'one';
    });
    // Companion key disableStreamingCard overlaps with replyCardMode lane
    const p2 = serializeCardPrefSave(queues, 'app1', { disableStreamingCard: true }, async () => {
      order.push('p2:start');
      return 'two';
    });
    // Disjoint field runs immediately without waiting for p1
    const p3 = serializeCardPrefSave(queues, 'app1', { senderTag: true }, async () => {
      order.push('p3:run');
      return 'three';
    });

    expect(await p3).toBe('three');
    expect(order).toEqual(['p1:start', 'p3:run']);
    releaseFirst();
    expect(await p1).toBe('one');
    expect(await p2).toBe('two');
    expect(order).toEqual(['p1:start', 'p3:run', 'p1:end', 'p2:start']);
    expect(queues.size).toBe(0);
  });

  it('patches card prefs without rolling back concurrent unrelated fields while applying derived companions', () => {
    const current: BotDefaultsRow = {
      larkAppId: 'app1',
      costDisplay: 'usd',
      hideClosedCardWorkingDir: true,
      topicStartConfirm: true,
      disableStreamingCard: true,
      replyCardMode: 'legacy',
    };
    // Stale server snapshot for a replyCardMode write has old costDisplay/privacy values,
    // plus server-derived disableStreamingCard=false
    const next = patchCardPrefsFromBody(
      current,
      {
        costDisplay: 'off',
        hideClosedCardWorkingDir: false,
        topicStartConfirm: false,
        replyCardMode: 'unified',
        disableStreamingCard: false,
      },
      { replyCardMode: 'unified' },
    );
    expect(next.replyCardMode).toBe('unified');
    expect(next.disableStreamingCard).toBe(false);
    expect(next.costDisplay).toBe('usd');
    expect(next.hideClosedCardWorkingDir).toBe(true);
    expect(next.topicStartConfirm).toBe(true);

    expect(onlineReactionEmojis({ larkAppId: 'a', online: false, receivedReactionEmoji: 'OK', doneReactionEmoji: 'DONE' })).toBeNull();
    expect(onlineReactionEmojis({ larkAppId: 'a', online: true, receivedReactionEmoji: 'OK', doneReactionEmoji: null })).toEqual({
      receivedReactionEmoji: 'OK',
      doneReactionEmoji: null,
    });
  });

  it('parses substitute chats and strips stale resolved ids when target id changes', () => {
    expect(parseSubstituteChats('oc_1, oc_2；oc_1\noc_3')).toEqual(['oc_1', 'oc_2', 'oc_3']);
    expect(formatSubstituteChats(['oc_1', 'oc_2'])).toBe('oc_1\noc_2');
    expect(substituteTargetIdField({ openId: 'ou_1', email: 'a@b.com' })).toBe('email');
    expect(substituteTargetIdField(undefined)).toBe('email');

    // Unedited email keeps previously resolved openId
    expect(buildSubstituteTarget({
      idField: 'email',
      idValue: 'alice@example.com',
      name: 'Alice',
      persisted: { email: 'alice@example.com', openId: 'ou_alice' },
      originalIdField: 'email',
    })).toEqual({ email: 'alice@example.com', openId: 'ou_alice', name: 'Alice' });

    // Edited email drops stale openId so server re-resolves
    expect(buildSubstituteTarget({
      idField: 'email',
      idValue: 'bob@example.com',
      name: '  ',
      persisted: { email: 'alice@example.com', openId: 'ou_alice', name: 'Alice' },
      originalIdField: 'email',
    })).toEqual({ email: 'bob@example.com' });

    expect(buildSubstituteTarget({
      idField: 'appId',
      idValue: 'cli_bot',
      name: 'Ignored',
      persisted: {},
    })).toEqual({ appId: 'cli_bot' });

    expect(buildSubstituteTarget({
      idField: 'email',
      idValue: '   ',
      name: '',
      persisted: {},
    })).toBeNull();
  });

  it('validates Oncall basic/connection/identity drafts and round-trips multi-route policies', () => {
    const basic = emptyOncallBasicDraft();
    expect(oncallTargetValid({ tenantId: 10 }, false)).toBe(true);
    expect(oncallTargetValid({ tenantId: 10 }, true)).toBe(false);
    expect(oncallTargetValid({ tenantId: 10, region: 'cn', typeId: 2 }, true)).toBe(true);
    expect(oncallTargetDirty(basic)).toBe(false);
    expect(oncallTargetDirty({ ...basic, target: { tenantId: 1 } })).toBe(true);
    expect(oncallSecretDirty({ ...basic, savedSecret: '', secret: 'abc' })).toBe(true);
    expect(oncallSecretStatusText({ ...basic, savedSecret: '', secret: 'abc' })).toBe('待保存');
    expect(oncallSecretStatusText({ ...basic, credentialActive: true })).toBe('已配置 · 当前可用');
    expect(oncallSecretStatusText({ ...basic, secretConfigured: true })).toBe('已保存 · 待加载');
    expect(oncallSecretStatusText({ ...basic, secretConfigured: false })).toBe('尚未配置');

    const conn = emptyOncallConnection();
    expect(oncallConnectionValid({ endpoint: 'https://api.example.com/hook', emailDomain: 'example.com' })).toBe(true);
    expect(oncallConnectionValid({ endpoint: 'http://api.example.com/hook', emailDomain: 'example.com' })).toBe(false);
    expect(oncallConnectionValid({ endpoint: 'https://api.example.com/hook?q=1', emailDomain: 'example.com' })).toBe(false);
    expect(oncallConnectionDirty({ ...conn, saved: { endpoint: 'https://a.com', emailDomain: 'a.com' }, endpoint: 'https://b.com', emailDomain: 'a.com' })).toBe(true);

    const ident = emptyOncallIdentity();
    expect(oncallIdentityValid({
      ...ident,
      saved: { appId: 'cli_123', brand: 'feishu', appSecretConfigured: true },
      appId: 'cli_123',
      brand: 'feishu',
      appSecretConfigured: true,
    })).toBe(true);
    expect(oncallIdentityDirty({
      ...ident,
      saved: { appId: 'cli_123', brand: 'feishu', appSecretConfigured: true },
      appId: 'cli_123',
      brand: 'lark',
    })).toBe(true);

    expect(canonicalUiFormDisplay('private_card')).toBe('thread_card');
    expect(hasRuleOverrides({ formDisplay: 'thread_card' })).toBe(true);
    expect(countRuleOverrides({ forwardMode: 'manual', button: { timing: 'first', minTurns: 2 } })).toBe(3);
    expect(cleanRuleOverrides({ formDisplay: 'private_card' as any })).toEqual({ formDisplay: 'thread_card' });
    expect(cleanRuleOverrides({})).toBeUndefined();

    const policy = defaultOncallPolicy({
      enabled: true,
      chatIds: ['oc_1'],
      flowMode: 'classify',
      formDisplay: 'private_card' as any,
    });
    expect(policy.formDisplay).toBe('thread_card');
    const rules = rulesFromPolicy(policy, { tenantId: 7 });
    expect(rules).toHaveLength(1);
    expect(nextRuleId(rules)).toBe('rule_2');

    // Single rule without overrides collapses back to legacy shape without routes
    const collapsed = buildPolicyFromRules(policy, rules);
    expect(collapsed.routes).toBeUndefined();
    expect(collapsed.chatIds).toEqual(['oc_1']);

    // Multiple rules materialize routes and deduplicate chatIds
    const multi = buildPolicyFromRules(policy, [
      { ...rules[0]!, name: ' R1 ', chatIds: ['oc_1', 'oc_2'], privateIntakeChatIds: ['oc_p1'] },
      { id: 'rule_2', name: 'R2', chatIds: ['oc_2', 'oc_3'], privateIntakeChatIds: ['oc_p1'], target: { tenantId: 8, region: 'us', typeId: 3 }, flowMode: 'direct', overrides: { formDisplay: 'private_card' as any } },
    ]);
    expect(multi.routes).toHaveLength(2);
    expect(multi.routes![0]!.name).toBe('R1');
    expect(multi.routes![1]!.overrides).toEqual({ formDisplay: 'thread_card' });
    expect(multi.chatIds).toEqual(['oc_1', 'oc_2', 'oc_3']);
    expect(multi.privateIntakeChatIds).toEqual(['oc_p1']);
  });

  it('handles self-improvement formatters, loopback check, schedule toggles & config diffing', () => {
    expect(isLoopbackAuthUrl('https://auth.example.com?redirect_uri=http%3A%2F%2F127.0.0.1%3A3000%2Fcb')).toBe(true);
    expect(isLoopbackAuthUrl('https://auth.example.com?redirect_uri=https%3A%2F%2Fapp.example.com%2Fcb')).toBe(false);
    expect(isLoopbackAuthUrl('https://auth.example.com', 'http://localhost:8080', 'platform')).toBe(false);

    expect(formatImprovementRunStatus(echoTr, 'claimed')).toBe('botDefaults.oncallImproveRunStatus.claimed');
    expect(formatImprovementRunStatus(echoTr, 'toString')).toContain('oncallImproveRunResult');
    expect(formatImprovementRunError(echoTr, 'analyzer_timeout')).toBe('botDefaults.oncallImproveRunError.analyzer_timeout');
    expect(formatImprovementRunError(echoTr, 'unknown_err')).toContain('unknown_err');
    expect(formatImprovementProposal(echoTr, 'applied')).toBe('botDefaults.oncallImproveApplied');
    expect(formatImprovementProposal(echoTr, '__proto__')).toBe('__proto__');

    expect(runningLabel(echoTr, { startedAt: 100_000, progress: { stage: 'analyzing', done: 2, total: 5 } }, 220_000))
      .toContain('"done":2,"total":5');
    expect(sameRunIdentity({ id: 'r1', state: 'running' }, { id: 'r1', state: 'done' })).toBe(true);
    expect(sameRunIdentity({ state: 'running', date: '2026-01-01' }, { state: 'running', date: '2026-01-01' })).toBe(true);
    expect(sameRunIdentity(null, { id: 'r1', state: 'running' })).toBe(false);

    expect(hasReviewGrant('ready')).toBe(true);
    expect(hasReviewGrant('disabled')).toBe(false);
    expect(sameReviewPrompt('', DEFAULT_ONCALL_REVIEW_PROMPT)).toBe(true);
    expect(sameReviewPrompt('custom', DEFAULT_ONCALL_REVIEW_PROMPT)).toBe(false);

    expect(scheduleMode(undefined, false)).toBe('daily');
    expect(scheduleMode([1, 2, 3, 4, 5], false)).toBe('workdays');
    expect(scheduleMode([1, 2, 3, 4, 5], true)).toBe('custom');
    expect(toggleWeekday([1], 1)).toEqual([1]); // never empties the last weekday
    expect(toggleWeekday([0, 1, 2, 3, 4, 5], 6)).toBeUndefined(); // all 7 -> undefined (daily)

    expect(skillRegistryJson(undefined)).toBe('');
    expect(skillRegistryJson({ demo: { latest: 'echo 1', publish: 'echo 2' } })).toContain('"demo"');

    const cfg: OncallSelfImprovementConfig = {
      enabled: true,
      time: '09:00',
      timezone: 'Asia/Shanghai',
      teamRole: 'sre',
      analyzer: { kind: 'bot-cli' },
      skillPaths: ['/a', '/b'],
      reviewPrompt: '',
    };
    expect(sameOncallImprovementConfig(cfg, { ...cfg, skillPaths: ['/b', '/a'], reviewPrompt: DEFAULT_ONCALL_REVIEW_PROMPT })).toBe(true);
    expect(sameOncallImprovementConfig(cfg, { ...cfg, wikiInboxEnabled: true })).toBe(false);

    expect(invalidDraftForPermission({ ...cfg, playbookSkillName: 'BAD NAME!' }, { larkAppId: 'x' })).toBe(true);
    expect(invalidDraftForPermission({ ...cfg, playbookSkillName: 'good-skill-1' }, { larkAppId: 'x' })).toBe(false);
  });
});
