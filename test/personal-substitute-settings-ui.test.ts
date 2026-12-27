import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PersonalSubstituteSettingsEditor,
  parsePersonalSubstitutePlatformProbe,
  parsePersonalSubstituteSettings,
  personalSubstituteConfigForSave,
  retargetPersonalSubstituteSettings,
  safeHttpUrl,
  type PersonalSubstituteSettingsValue,
} from '../src/dashboard/web/personal-substitute-settings.js';
import { SettingsPage, parseSettings } from '../src/dashboard/web/settings-page.js';
import { acceptDashboardSettingsSnapshot, getDashboardPersonalSubstituteTargetEpoch } from '../src/dashboard/web/settings-snapshot.js';
import { botPersonalSubstituteOwnerTarget } from '../src/dashboard/personal-substitute-owner-defaults.js';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import {
  DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE,
  normalizePersonalSubstituteConfig,
} from '../src/core/personal-substitute-config.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const activeRenderers: TestRenderer.ReactTestRenderer[] = [];

afterEach(() => {
  for (const renderer of activeRenderers.splice(0)) act(() => renderer.unmount());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function value(overrides: Record<string, unknown> = {}): PersonalSubstituteSettingsValue {
  return parsePersonalSubstituteSettings({
    targetBotAppId: 'cli_target',
    botOptions: [{
      larkAppId: 'cli_target',
      botName: 'Owner Bot',
      cliId: 'claude-code',
      online: true,
      legacyReplyAsOwner: true,
      readOnlySupported: true,
    }],
    ...overrides,
  });
}

async function mountEditor(
  initial: PersonalSubstituteSettingsValue = value(),
  overrides: Partial<React.ComponentProps<typeof PersonalSubstituteSettingsEditor>> = {},
) {
  const onSave = vi.fn(async () => undefined);
  const onMigrationComplete = vi.fn();
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(React.createElement(PersonalSubstituteSettingsEditor, {
      value: initial,
      disabled: false,
      saving: false,
      onSave,
      onMigrationComplete,
      ...overrides,
    }));
  });
  activeRenderers.push(renderer);
  return { renderer, onSave, onMigrationComplete };
}

function bridgeResponse(bridges: Array<Record<string, unknown>>): Response {
  return Response.json({ ok: true, bridges });
}

function platformResponse(patch: Record<string, unknown> = {}, ownerIdentityComplete = true): Response {
  return Response.json({
    ok: true,
    ownerIdentityComplete,
    platform: {
      bound: true, endpointDeployed: true, sendAsUserSupported: true,
      larkUserScopesStatus: 'known', userAuthorizedSendAsUser: true,
      readGroupAsUserSupported: false, readP2pAsUserSupported: false,
      platformCredentialsUrl: 'https://platform.example/credentials?scope=im%3Amessage.send_as_user',
      ...patch,
    },
  });
}

function openAdvanced(renderer: TestRenderer.ReactTestRenderer): void {
  act(() => renderer.root.findByProps({ 'data-testid': 'personal-substitute-advanced-open' }).props.onClick());
  expect(renderer.root.findByType('dialog').props['data-state']).toBe('open');
}

function closeAdvanced(renderer: TestRenderer.ReactTestRenderer): void {
  act(() => renderer.root.findByProps({ 'data-testid': 'personal-substitute-advanced-close' }).props.onClick());
  expect(renderer.root.findByType('dialog').props['data-state']).toBe('closed');
}

function automaticOwnerValue(owner: string | null = 'ou_revoked', online = true): PersonalSubstituteSettingsValue {
  return value({
    enabled: true,
    targets: [],
    defaultOwnerTarget: null,
    botOptions: [{
      larkAppId: 'cli_target', botName: 'Owner Bot', cliId: 'claude-code', online,
      legacyReplyAsOwner: false, readOnlySupported: true,
      ...(owner ? { defaultOwnerTarget: { openId: owner } } : {}),
    }],
  });
}

describe('personal substitute settings projection', () => {
  it('supplies every friendly UI default through parseSettings', () => {
    expect(parseSettings({}).personalSubstitute).toEqual({
      enabled: false,
      transport: 'plugin',
      targetBotAppId: null,
      enableGroup: true,
      enableDm: true,
      chatScope: 'all',
      chats: [],
      alwaysOnChats: [],
      ownerCommandChats: [],
      ownerCommandEnabled: false,
      ownerCommandPrefixes: ['!', '！', '!!', '！！'],
      excludedChats: [],
      allowExternal: false,
      targets: [],
      replyMode: 'quote',
      topicGroups: true,
      topicActiveSessionTrigger: true,
      disableControlCard: false,
      requireMention: true,
      triggerPrefixes: ['/ai', '!ai'],
      groupRequirePrefix: true,
      dmRequirePrefix: true,
      keywords: [],
      trustedSenderOpenIds: [],
      ignoredSenderOpenIds: [],
      ignoreMentionsBetweenTargets: false,
      dutyMode: {
        enabled: false,
        allowMentionWithoutPrefix: true,
        allowDmWithoutPrefix: false,
      },
      ownerPresencePauseMinutes: 0,
      explicitPrefixBypassesPresencePause: true,
      pauseCommand: '',
      resumeCommand: '',
      customPrompt: '',
      ownerSendSignature: DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE,
      readOnlyTools: true,
      botOptions: [],
      defaultOwnerTarget: null,
      legacyOwnerBotAppIds: [],
    });
  });

  it('uses the shared AI signature default while preserving an explicitly blank signature', () => {
    expect(parsePersonalSubstituteSettings({}).ownerSendSignature)
      .toBe(DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE);
    const blank = parsePersonalSubstituteSettings({ ownerSendSignature: '' });
    expect(blank.ownerSendSignature).toBe('');
    expect(personalSubstituteConfigForSave(blank).ownerSendSignature).toBe('');
  });

  it('preserves every persisted policy field while excluding UI metadata from the save payload', () => {
    const parsed = parseSettings({
      personalSubstitute: {
        enabled: true,
        targetBotAppId: 'cli_target',
        enableGroup: false,
        enableDm: true,
        chatScope: 'blocklist',
        chats: ['oc_allow'],
        excludedChats: ['oc_block'],
        allowExternal: true,
        targets: [{ openId: 'ou_owner', name: 'Owner' }],
        replyMode: 'quote',
        topicGroups: false,
        topicActiveSessionTrigger: false,
        disableControlCard: true,
        requireMention: false,
        triggerPrefixes: ['/owner'],
        groupRequirePrefix: false,
        dmRequirePrefix: true,
        keywords: ['urgent'],
        trustedSenderOpenIds: ['ou_trusted'],
        ignoredSenderOpenIds: ['ou_ignored'],
        ignoreMentionsBetweenTargets: true,
        dutyMode: { enabled: true, until: 1_800_000_000_000, allowMentionWithoutPrefix: false, allowDmWithoutPrefix: true },
        ownerPresencePauseMinutes: 15,
        explicitPrefixBypassesPresencePause: false,
        pauseCommand: '/owner-pause',
        resumeCommand: '/owner-resume',
        customPrompt: 'Be concise',
        ownerSendSignature: '— owner',
        readOnlyTools: false,
        botOptions: [{ larkAppId: 'cli_target', botName: null, cliId: 'codex', online: false, legacyReplyAsOwner: true, readOnlySupported: false }],
        legacyOwnerBotAppIds: ['cli_old'],
      },
    }).personalSubstitute;

    expect(personalSubstituteConfigForSave(parsed)).toEqual({
      enabled: true,
      transport: 'plugin',
      targetBotAppId: 'cli_target',
      enableGroup: false,
      enableDm: true,
      chatScope: 'blocklist',
      chats: ['oc_allow'],
      alwaysOnChats: [],
      ownerCommandChats: [],
      ownerCommandEnabled: false,
      ownerCommandPrefixes: ['!', '！', '!!', '！！'],
      excludedChats: ['oc_block'],
      allowExternal: true,
      targets: [{ openId: 'ou_owner', name: 'Owner' }],
      replyMode: 'quote',
      topicGroups: false,
      topicActiveSessionTrigger: false,
      disableControlCard: true,
      requireMention: false,
      triggerPrefixes: ['/owner'],
      groupRequirePrefix: false,
      dmRequirePrefix: true,
      keywords: ['urgent'],
      trustedSenderOpenIds: ['ou_trusted'],
      ignoredSenderOpenIds: ['ou_ignored'],
      ignoreMentionsBetweenTargets: true,
      dutyMode: { enabled: true, until: 1_800_000_000_000, allowMentionWithoutPrefix: false, allowDmWithoutPrefix: true },
      ownerPresencePauseMinutes: 15,
      explicitPrefixBypassesPresencePause: false,
      pauseCommand: '/owner-pause',
      resumeCommand: '/owner-resume',
      customPrompt: 'Be concise',
      ownerSendSignature: '— owner',
      readOnlyTools: false,
    });
  });

  it('sends explicit null/blank values so the writer can clear persisted target and commands', () => {
    const config = personalSubstituteConfigForSave(parsePersonalSubstituteSettings({}));
    expect(config.targetBotAppId).toBeNull();
    expect(config.pauseCommand).toBe('');
    expect(config.resumeCommand).toBe('');
    expect(config.triggerPrefixes).toEqual(['/ai', '!ai']);
    expect(config.dutyMode).toEqual({ enabled: false, allowMentionWithoutPrefix: true, allowDmWithoutPrefix: false });
  });
  it('drops app-scoped identities on retarget while preserving portable identity fields', () => {
    const result = retargetPersonalSubstituteSettings(value({
      targets: [
        { openId: 'ou_owner_a', name: 'old app only' },
        { openId: 'ou_shared_a', unionId: 'on_owner', name: 'portable' },
        { email: 'owner@example.com' },
      ],
      trustedSenderOpenIds: ['ou_trusted_a'],
      ignoredSenderOpenIds: ['ou_ignored_a'],
    }), 'cli_b');
    expect(result.targetBotAppId).toBe('cli_b');
    expect(result.targets).toEqual([
      { unionId: 'on_owner', name: 'portable' },
      { email: 'owner@example.com' },
    ]);
    expect(result.trustedSenderOpenIds).toEqual([]);
    expect(result.ignoredSenderOpenIds).toEqual([]);
  });

  it('parses safe owner suggestions as UI metadata and never includes them out of band in saves', () => {
    const parsed = value({
      targets: [],
      defaultOwnerTarget: { unionId: 'on_dashboard', name: 'Dashboard Owner' },
      botOptions: [{
        larkAppId: 'cli_target', botName: 'Owner Bot', cliId: 'claude-code', online: true,
        legacyReplyAsOwner: false, readOnlySupported: true,
        defaultOwnerTarget: { openId: 'ou_bot_owner', unionId: 'on_bot_owner', name: 'Bot Owner' },
      }],
    });
    expect(parsed.defaultOwnerTarget).toEqual({ unionId: 'on_dashboard', name: 'Dashboard Owner' });
    expect(parsed.botOptions[0]?.defaultOwnerTarget).toEqual({
      openId: 'ou_bot_owner', unionId: 'on_bot_owner', name: 'Bot Owner',
    });
    const saved = personalSubstituteConfigForSave(parsed);
    expect(saved).not.toHaveProperty('defaultOwnerTarget');
    expect(saved).not.toHaveProperty('botOptions');
  });

  it('replaces an automatic owner on retarget and falls back when cleanup empties the list', () => {
    const botOptions = [
      {
        larkAppId: 'cli_a', botName: 'A', cliId: 'claude-code', online: true,
        legacyReplyAsOwner: false, readOnlySupported: true,
        defaultOwnerTarget: { openId: 'ou_owner_a', unionId: 'on_shared_owner', name: 'Owner A' },
      },
      {
        larkAppId: 'cli_b', botName: 'B', cliId: 'claude-code', online: true,
        legacyReplyAsOwner: false, readOnlySupported: true,
        defaultOwnerTarget: { openId: 'ou_owner_b', name: 'Owner B' },
      },
    ];
    const automatic = value({ targetBotAppId: 'cli_a', targets: [botOptions[0]!.defaultOwnerTarget], botOptions });
    expect(retargetPersonalSubstituteSettings(automatic, 'cli_b').targets).toEqual([
      { openId: 'ou_owner_b', name: 'Owner B' },
    ]);

    const mixed = value({
      targetBotAppId: 'cli_a',
      targets: [botOptions[0]!.defaultOwnerTarget, { unionId: 'on_additional_person', name: 'Additional' }],
      botOptions,
    });
    expect(retargetPersonalSubstituteSettings(mixed, 'cli_b').targets).toEqual([
      { openId: 'ou_owner_b', name: 'Owner B' },
      { unionId: 'on_additional_person', name: 'Additional' },
    ]);

    const empty = value({ targetBotAppId: 'cli_a', targets: [], botOptions });
    expect(retargetPersonalSubstituteSettings(empty, 'cli_b').targets).toEqual([
      { openId: 'ou_owner_b', name: 'Owner B' },
    ]);
    const cleanedEmpty = value({ targetBotAppId: 'cli_a', targets: [{ openId: 'ou_manual_old_app' }], botOptions });
    expect(retargetPersonalSubstituteSettings(cleanedEmpty, 'cli_b').targets).toEqual([
      { openId: 'ou_owner_b', name: 'Owner B' },
    ]);

    const enrichedAutomatic = value({
      targetBotAppId: 'cli_a',
      targets: [{ openId: 'ou_owner_a', unionId: 'on_resolved_same_owner', name: 'Owner A' }],
      botOptions: [
        { ...botOptions[0]!, defaultOwnerTarget: { openId: 'ou_owner_a', name: 'Owner A' } },
        botOptions[1]!,
      ],
    });
    expect(retargetPersonalSubstituteSettings(enrichedAutomatic, 'cli_b').targets).toEqual([
      { openId: 'ou_owner_b', name: 'Owner B' },
    ]);

    const resolvedAutomatic = value({
      targetBotAppId: 'cli_a',
      targets: [{ openId: 'ou_owner_a', unionId: 'on_shared_owner', name: 'Owner A' }],
      botOptions: [{ ...botOptions[0]!, defaultOwnerTarget: { unionId: 'on_shared_owner', name: 'Owner A' } }, botOptions[1]!],
    });
    expect(retargetPersonalSubstituteSettings(resolvedAutomatic, 'cli_b').targets).toEqual([
      { openId: 'ou_owner_b', name: 'Owner B' },
    ]);

    const conflicting = value({
      targetBotAppId: 'cli_a', targets: [{ openId: 'ou_owner_a', unionId: 'on_someone_else' }], botOptions,
    });
    expect(retargetPersonalSubstituteSettings(conflicting, 'cli_b').targets).toEqual([{ unionId: 'on_someone_else' }]);

    const manual = value({ targetBotAppId: 'cli_a', targets: [{ openId: 'ou_other_a', unionId: 'on_manual' }], botOptions });
    expect(retargetPersonalSubstituteSettings(manual, 'cli_b').targets).toEqual([{ unionId: 'on_manual' }]);
  });
});

describe('PersonalSubstituteSettingsEditor', () => {
  it('keeps target selection available while disabled and tracks ready send and inbound bridges separately', async () => {
    const fetcher = vi.fn(async () => bridgeResponse([
      { ready: true, authenticated: true, capabilities: ['send', 'inbound'] },
      { ready: true, authenticated: true, capabilities: ['send'] },
      { ready: true, authenticated: true, capabilities: ['status'] },
      { ready: true, authenticated: false, capabilities: ['send'] },
      { ready: false, authenticated: true, capabilities: ['send'] },
    ]));
    vi.stubGlobal('fetch', fetcher);
    const { renderer } = await mountEditor(value({ enabled: false }));

    const selector = renderer.root.findByProps({ 'data-testid': 'personal-substitute-target' });
    expect(selector.props.disabled).toBe(false);
    expect(selector.props.value).toBe('cli_target');
    expect(fetcher).toHaveBeenCalledWith(
      '/api/im-user-bridge/status?platform=lark&appId=cli_target',
      expect.objectContaining({ cache: 'no-store' }),
    );
    const status = renderer.root.findByProps({ 'data-testid': 'personal-substitute-bridge' });
    expect(status.props['data-bridge-state']).toBe('ready');
    expect(status.props['data-bridge-count']).toBe(2);
    expect(status.props['data-bridge-inbound-count']).toBe(1);
  });

  it('marks send-capable legacy plugins degraded when inbound listening is absent', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([
      { ready: true, authenticated: true, capabilities: ['send', 'status'] },
    ])));
    const { renderer } = await mountEditor(value());
    const status = renderer.root.findByProps({ 'data-testid': 'personal-substitute-bridge' });
    expect(status.props['data-bridge-state']).toBe('degraded');
    expect(status.props['data-bridge-count']).toBe(1);
    expect(status.props['data-bridge-inbound-count']).toBe(0);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-bridge-inbound-warning' })).toBeTruthy();
  });

  it('lets the user explicitly select and save platform transport with a live probe and follow guidance', async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL) => String(input).startsWith('/api/settings/personal-substitute/platform-status')
      ? platformResponse()
      : bridgeResponse([]));
    vi.stubGlobal('fetch', fetcher);
    const { renderer, onSave } = await mountEditor(value({
      enabled: false,
      targets: [{ unionId: 'on_owner' }],
      botOptions: [{
        larkAppId: 'cli_target', botName: 'Owner Bot', cliId: 'claude-code', online: true,
        legacyReplyAsOwner: false, readOnlySupported: true, ownerGroupFollow: { enabled: false },
      }],
    }));
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-transport-plugin' }).props.checked).toBe(true);
    expect(fetcher.mock.calls.filter(call => String(call[0]).startsWith('/api/settings/personal-substitute/platform-status'))).toHaveLength(0);

    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-transport-platform' }).props.onChange());
    const platform = renderer.root.findByProps({ 'data-testid': 'personal-substitute-platform' });
    expect(platform.props['data-platform-state']).toBe('ready');
    expect(platform.props['data-platform-bound']).toBe(true);
    expect(platform.props['data-user-authorized']).toBe(true);
    // The platform panel must disclose the oversized-answer delivery limit.
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-platform-long-text-warning' })).toBeTruthy();
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-owner-follow' }).props['data-enabled']).toBe(false);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-follow-open' }).props.href).toContain('section=oncall-owner-group-follow');
    expect(fetcher.mock.calls.map(call => String(call[0]))).toContain(
      '/api/settings/personal-substitute/platform-status?appId=cli_target&unionId=on_owner',
    );
    // Selecting platform stops the plugin probe from being refreshed.
    expect(fetcher.mock.calls.filter(call => String(call[0]).startsWith('/api/im-user-bridge/status'))).toHaveLength(1);

    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.onClick());
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ transport: 'platform', enabled: false }));
  });

  it('keeps the platform probe ready across a parent value refresh after save', async () => {
    // Regression: the props.value reset effect used to clear platform to a
    // keyless `idle`, which the key-matched view rendered as a perpetual
    // `checking` with no re-probe, blocking further saves.
    const fetcher = vi.fn(async (input: RequestInfo | URL) => String(input).startsWith('/api/settings/personal-substitute/platform-status')
      ? platformResponse()
      : bridgeResponse([]));
    vi.stubGlobal('fetch', fetcher);
    const { renderer, onSave } = await mountEditor(value({
      enabled: false,
      targets: [{ unionId: 'on_owner' }],
      botOptions: [{
        larkAppId: 'cli_target', botName: 'Owner Bot', cliId: 'claude-code', online: true,
        legacyReplyAsOwner: false, readOnlySupported: true, ownerGroupFollow: { enabled: false },
      }],
    }));

    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-transport-platform' }).props.onChange());
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-platform' }).props['data-platform-state']).toBe('ready');

    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.onClick());
    expect(onSave).toHaveBeenCalledOnce();

    // The parent re-fetches settings and supplies a fresh parsed value object
    // with the same persisted content (new identity every fetch).
    const refreshed = value({
      enabled: false,
      transport: 'platform',
      targets: [{ unionId: 'on_owner' }],
      botOptions: [{
        larkAppId: 'cli_target', botName: 'Owner Bot', cliId: 'claude-code', online: true,
        legacyReplyAsOwner: false, readOnlySupported: true, ownerGroupFollow: { enabled: false },
      }],
    });
    await act(async () => {
      renderer.update(React.createElement(PersonalSubstituteSettingsEditor, {
        value: refreshed, disabled: false, saving: false, onSave, onMigrationComplete: vi.fn(),
      }));
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });

    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-platform' }).props['data-platform-state']).toBe('ready');
    // The stuck `checking` state used to surface as platformChecking and block
    // save; with the probe settled the validation row is clear.
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-validation' }).props['data-validation']).toBe('valid');
  });

  it('blocks enabling platform while owner authorization is missing and offers the audited link', async () => {
    const fetcher = vi.fn(async () => platformResponse({ userAuthorizedSendAsUser: false, larkUserScopesError: 'scope_unavailable' }));
    vi.stubGlobal('fetch', fetcher);
    const { renderer, onSave } = await mountEditor(value({
      enabled: true, transport: 'platform', targets: [{ unionId: 'on_owner' }],
    }));
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-platform' }).props['data-platform-state']).toBe('degraded');
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.disabled).toBe(true);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-validation' }).props['data-validation']).toBe('platformAuthorization');
    const authorize = renderer.root.findByProps({ 'data-testid': 'personal-substitute-platform-authorize' });
    expect(authorize.props.href).toBe('https://platform.example/credentials?scope=im%3Amessage.send_as_user');
    expect(authorize.props.rel).toBe('noopener noreferrer');
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.onClick());
    expect(onSave).not.toHaveBeenCalled();
    expect(fetcher.mock.calls.every(call => String(call[0]).startsWith('/api/settings/personal-substitute/platform-status'))).toBe(true);
  });

  it('blocks platform enablement when any reachable owner lacks a tenant-stable identity and offers direct actions', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => platformResponse({ userAuthorizedSendAsUser: false }, false)));
    const { renderer, onSave } = await mountEditor(value({
      enabled: true, transport: 'platform', targets: [{ openId: 'ou_owner_without_union' }],
    }));
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-platform' }).props['data-owner-identity-complete']).toBe(false);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-platform' }).props['data-platform-state']).toBe('degraded');
    expect(fetch).toHaveBeenCalledWith(
      '/api/settings/personal-substitute/platform-status?appId=cli_target&unionId=',
      expect.objectContaining({ cache: 'no-store' }),
    );
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-validation' }).props['data-validation']).toBe('platformIdentity');
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.disabled).toBe(true);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-owner-identify' })).toBeTruthy();
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-owner-advanced' })).toBeTruthy();
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-platform-authorize' }).props.href)
      .toBe('https://platform.example/credentials?scope=im%3Amessage.send_as_user');
    expect(onSave).not.toHaveBeenCalled();
  });

  it('automatically fills the automatic owner Union ID through the target Bot and re-probes authorization', async () => {
    const platformUrls: string[] = [];
    const resolutions: unknown[] = [];
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/api/settings/personal-substitute/platform-status')) {
        platformUrls.push(url);
        const complete = url.includes('unionId=on_owner');
        return platformResponse(complete ? {} : { userAuthorizedSendAsUser: false }, complete);
      }
      if (url.endsWith('/substitute-targets/resolve')) {
        resolutions.push(JSON.parse(String(init?.body)));
        return Response.json({ ok: true, resolution: {
          input: 'ou_owner', ok: true, openId: 'ou_owner', unionId: 'on_owner', name: 'Owner',
        } });
      }
      return bridgeResponse([]);
    });
    vi.stubGlobal('fetch', fetcher);
    const { renderer, onSave } = await mountEditor(value({
      enabled: true,
      transport: 'platform',
      targets: [],
      defaultOwnerTarget: null,
      botOptions: [{
        larkAppId: 'cli_target', botName: 'Owner Bot', cliId: 'claude-code', online: true,
        legacyReplyAsOwner: false, readOnlySupported: true,
        defaultOwnerTarget: { openId: 'ou_owner' },
      }],
    }));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });

    expect(resolutions).toEqual([{ target: { openId: 'ou_owner' } }]);
    expect(platformUrls, JSON.stringify(platformUrls)).toContain('/api/settings/personal-substitute/platform-status?appId=cli_target&unionId=');
    expect(platformUrls, JSON.stringify(platformUrls)).toContain('/api/settings/personal-substitute/platform-status?appId=cli_target&unionId=on_owner');
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-platform' }).props['data-platform-state']).toBe('ready');
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.disabled).toBe(false);
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.onClick());
    expect(onSave.mock.calls[0][0].targets).toEqual([{ openId: 'ou_owner', unionId: 'on_owner', name: 'Owner' }]);
  });

  it('preserves a manual display-name edit when automatic Union ID resolution finishes late', async () => {
    let completeResolution!: (response: Response) => void;
    const resolutionResponse = new Promise<Response>(resolve => { completeResolution = resolve; });
    let resolutionCalls = 0;
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/substitute-targets/resolve')) {
        resolutionCalls += 1;
        return resolutionResponse;
      }
      if (url.startsWith('/api/settings/personal-substitute/platform-status')) {
        const complete = url.includes('unionId=on_owner');
        return platformResponse(complete ? {} : { userAuthorizedSendAsUser: false }, complete);
      }
      return bridgeResponse([]);
    });
    vi.stubGlobal('fetch', fetcher);
    const { renderer, onSave } = await mountEditor(value({
      enabled: true,
      transport: 'platform',
      targets: [],
      defaultOwnerTarget: null,
      botOptions: [{
        larkAppId: 'cli_target', botName: 'Owner Bot', cliId: 'claude-code', online: true,
        legacyReplyAsOwner: false, readOnlySupported: true,
        defaultOwnerTarget: { openId: 'ou_owner', name: 'Original name' },
      }],
    }));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(resolutionCalls).toBe(1);
    openAdvanced(renderer);
    await act(async () => renderer.root.findByProps({ 'data-input': 'personalSubstitute.targets.0.name' }).props.onChange({
      currentTarget: { value: 'Manual name' },
    }));
    await act(async () => {
      completeResolution(Response.json({ ok: true, resolution: {
        input: 'ou_owner', ok: true, openId: 'ou_owner', unionId: 'on_owner', name: 'Server name',
      } }));
      await resolutionResponse;
      await new Promise(resolve => setTimeout(resolve, 20));
    });

    expect(renderer.root.findByProps({ 'data-input': 'personalSubstitute.targets.0.name' }).props.value).toBe('Manual name');
    closeAdvanced(renderer);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-platform' }).props['data-platform-state']).toBe('ready');
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.onClick());
    expect(onSave.mock.calls[0][0].targets).toEqual([{ openId: 'ou_owner', unionId: 'on_owner', name: 'Manual name' }]);
  });

  it.each([
    ['conflicting', { unionId: 'on_new' }],
    ['missing', {}],
  ])('keeps the existing Union ID when same Open ID resolution is %s', async (_label, resolutionExtra) => {
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/settings/personal-substitute/platform-status')) {
        return platformResponse();
      }
      if (url.endsWith('/substitute-targets/resolve')) {
        return Response.json({ ok: true, resolution: {
          input: 'ou_owner', ok: true, openId: 'ou_owner', name: 'Server name', ...resolutionExtra,
        } });
      }
      return bridgeResponse([]);
    });
    vi.stubGlobal('fetch', fetcher);
    const { renderer, onSave } = await mountEditor(value({
      enabled: true,
      transport: 'platform',
      targets: [{ openId: 'ou_owner', unionId: 'on_old', name: 'Owner' }],
    }));
    openAdvanced(renderer);
    await act(async () => {
      await renderer.root.findByProps({ 'data-testid': 'personal-substitute-target-resolve-0' }).props.onClick();
    });
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.disabled).toBe(false);
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.onClick());
    expect(onSave.mock.calls[0][0].targets).toEqual([
      { openId: 'ou_owner', unionId: 'on_old', name: 'Server name' },
    ]);
  });

  it('retries automatic Union ID resolution after owner refresh and after the Bot returns online', async () => {
    const resolveCalls: unknown[] = [];
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/substitute-targets/resolve')) {
        resolveCalls.push(url);
        return Response.json({ ok: true, resolution: {
          input: 'ou_owner', ok: false, reason: 'resolve_failed',
        } });
      }
      if (url === '/api/settings') {
        return Response.json({ settings: { personalSubstitute: automaticOwnerValue('ou_owner') } });
      }
      if (url.startsWith('/api/settings/personal-substitute/platform-status')) {
        return platformResponse({ userAuthorizedSendAsUser: false }, false);
      }
      return bridgeResponse([]);
    });
    vi.stubGlobal('fetch', fetcher);
    const { renderer } = await mountEditor(value({
      enabled: true,
      transport: 'platform',
      targets: [],
      defaultOwnerTarget: null,
      botOptions: [{
        larkAppId: 'cli_target', botName: 'Owner Bot', cliId: 'claude-code', online: true,
        legacyReplyAsOwner: false, readOnlySupported: true,
        defaultOwnerTarget: { openId: 'ou_owner' },
      }],
    }));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(resolveCalls).toHaveLength(1);

    openAdvanced(renderer);
    await act(async () => {
      await renderer.root.findByProps({ 'data-action': 'refresh-personal-substitute-owner' }).props.onClick();
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(resolveCalls).toHaveLength(2);

    const offlineValue = { ...automaticOwnerValue('ou_owner', false), transport: 'platform' as const };
    await act(async () => {
      renderer.update(React.createElement(PersonalSubstituteSettingsEditor, {
        value: offlineValue, disabled: false, saving: false, onSave: vi.fn(), onMigrationComplete: vi.fn(),
      }));
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    const onlineValue = { ...automaticOwnerValue('ou_owner', true), transport: 'platform' as const };
    await act(async () => {
      renderer.update(React.createElement(PersonalSubstituteSettingsEditor, {
        value: onlineValue, disabled: false, saving: false, onSave: vi.fn(), onMigrationComplete: vi.fn(),
      }));
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(resolveCalls).toHaveLength(3);
  });

  it('reports a failed probe as unknown rather than unsupported and retries to readiness', async () => {
    let attempts = 0;
    const fetcher = vi.fn(async () => {
      attempts += 1;
      return attempts === 1
        ? platformResponse({ reason: 'timeout', sendAsUserSupported: false, userAuthorizedSendAsUser: false })
        : platformResponse();
    });
    vi.stubGlobal('fetch', fetcher);
    const { renderer } = await mountEditor(value({
      enabled: true, transport: 'platform', targets: [{ unionId: 'on_owner' }],
    }));
    const failed = renderer.root.findByProps({ 'data-testid': 'personal-substitute-platform' });
    expect(failed.props['data-platform-state']).toBe('degraded');
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-platform-error' }).children.join(''))
      .toContain('timeout');
    expect(JSON.stringify(renderer.toJSON())).not.toContain('平台授权应用未开通 im:message.send_as_user');
    expect(renderer.root.findByProps({ 'data-probe': 'send' }).findByProps({
      className: 'personal-substitute-platform-badge',
    }).children.join('')).toBe('探测失败');

    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-platform-retry' }).props.onClick());
    expect(attempts).toBe(2);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-platform' }).props['data-platform-state']).toBe('ready');
    expect(renderer.root.findAllByProps({ 'data-testid': 'personal-substitute-platform-error' })).toHaveLength(0);
  });

  it('rechecks authorization manually and on throttled focus/visibility return until save unlocks', async () => {
    let now = 10_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let attempts = 0;
    const fetcher = vi.fn(async () => {
      attempts += 1;
      return platformResponse({ userAuthorizedSendAsUser: attempts >= 4 });
    });
    vi.stubGlobal('fetch', fetcher);
    const windowListeners = new Map<string, () => void>();
    const documentListeners = new Map<string, () => void>();
    const removeWindowListener = vi.fn((event: string) => { windowListeners.delete(event); });
    const removeDocumentListener = vi.fn((event: string) => { documentListeners.delete(event); });
    vi.stubGlobal('window', {
      addEventListener: vi.fn((event: string, listener: () => void) => { windowListeners.set(event, listener); }),
      removeEventListener: removeWindowListener,
    });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: vi.fn((event: string, listener: () => void) => { documentListeners.set(event, listener); }),
      removeEventListener: removeDocumentListener,
    });
    const { renderer, onSave } = await mountEditor(value({
      enabled: false, transport: 'platform', targets: [{ unionId: 'on_owner' }],
    }));
    expect(attempts).toBe(1);
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-platform-recheck' }).props.onClick());
    expect(attempts).toBe(2);
    await act(async () => renderer.root.findByProps({ 'data-action': 'toggle-personal-substitute' }).props.onChange({ currentTarget: { checked: true } }));
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.disabled).toBe(true);

    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-platform-authorize' }).props.onClick());
    expect(windowListeners.has('focus')).toBe(true);
    expect(documentListeners.has('visibilitychange')).toBe(true);
    await act(async () => documentListeners.get('visibilitychange')?.());
    expect(attempts).toBe(3);
    await act(async () => windowListeners.get('focus')?.());
    expect(attempts).toBe(3); // Same return burst is throttled.

    now += 501;
    await act(async () => windowListeners.get('focus')?.());
    expect(attempts).toBe(4);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-platform' }).props['data-platform-state']).toBe('ready');
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.disabled).toBe(false);
    expect(removeWindowListener).toHaveBeenCalledWith('focus', expect.any(Function));
    expect(removeDocumentListener).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.onClick());
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ enabled: true, transport: 'platform' }));
  });

  it('drops late A-B-A authorization responses so an old success cannot replace the latest denial', async () => {
    const pending: Array<{
      url: string;
      signal: AbortSignal | null;
      resolve(response: Response): void;
    }> = [];
    const fetcher = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/api/settings/personal-substitute/platform-status')) {
        return new Promise<Response>(resolve => pending.push({
          url, signal: init?.signal ?? null, resolve,
        }));
      }
      return Promise.resolve(bridgeResponse([]));
    });
    vi.stubGlobal('fetch', fetcher);
    const botOptions = [
      { larkAppId: 'cli_a', botName: 'A', cliId: 'claude-code', online: true, legacyReplyAsOwner: false, readOnlySupported: true },
      { larkAppId: 'cli_b', botName: 'B', cliId: 'codex', online: true, legacyReplyAsOwner: false, readOnlySupported: true },
    ];
    const { renderer } = await mountEditor(value({
      enabled: true, transport: 'platform', targetBotAppId: 'cli_a', targets: [{ unionId: 'on_owner' }], botOptions,
    }));
    const finish = async (index: number, response: Response) => {
      await act(async () => {
        pending[index]!.resolve(response);
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    };
    expect(pending.map(request => request.url)).toEqual([
      '/api/settings/personal-substitute/platform-status?appId=cli_a&unionId=on_owner',
    ]);
    const selector = renderer.root.findByProps({ 'data-testid': 'personal-substitute-target' });
    await act(async () => selector.props.onChange({ currentTarget: { value: 'cli_b' } }));
    await act(async () => selector.props.onChange({ currentTarget: { value: 'cli_a' } }));
    expect(pending.map(request => request.url)).toEqual([
      '/api/settings/personal-substitute/platform-status?appId=cli_a&unionId=on_owner',
      '/api/settings/personal-substitute/platform-status?appId=cli_b&unionId=on_owner',
      '/api/settings/personal-substitute/platform-status?appId=cli_a&unionId=on_owner',
    ]);
    expect(pending[0]?.signal?.aborted).toBe(true);
    expect(pending[1]?.signal?.aborted).toBe(true);
    expect(pending[2]?.signal?.aborted).toBe(false);

    await finish(2, platformResponse({ userAuthorizedSendAsUser: false }));
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-platform' }).props['data-platform-state']).toBe('degraded');
    await finish(1, platformResponse({ userAuthorizedSendAsUser: true }));
    await finish(0, platformResponse({ userAuthorizedSendAsUser: true }));

    const current = renderer.root.findByProps({ 'data-testid': 'personal-substitute-platform' });
    expect(current.props['data-platform-state']).toBe('degraded');
    expect(current.props['data-user-authorized']).toBe(false);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-validation' }).props['data-validation']).toBe('platformAuthorization');
  });

  it('renders capability-probed plugin readiness and sign-in details without baking in a plugin id', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([
      {
        pluginId: 'capability-fixture', displayName: 'Example bridge', ready: true, authenticated: true,
        capabilities: ['send', 'inbound'], user: { name: 'Owner fixture' },
      },
      {
        pluginId: 'offline-fixture', displayName: 'Offline bridge', ready: false, authenticated: false,
        capabilities: ['send'], detail: 'sign-in required',
      },
    ])));
    const { renderer } = await mountEditor(value());
    const entries = renderer.root.findAllByProps({ 'data-testid': 'personal-substitute-plugin-entry' });
    expect(entries).toHaveLength(2);
    const textOf = (node: TestRenderer.ReactTestInstance): string => node.children
      .map(child => typeof child === 'string' ? child : textOf(child)).join('');
    const text = entries.map(textOf).join('\n');
    expect(text).toContain('Example bridge');
    expect(text).toContain('账号已登录');
    expect(text).toContain('Offline bridge');
    expect(text).toContain('账号未登录');
    expect(text).toContain('sign-in required');
  });

  it('clears app-scoped Open IDs when the selected Bot changes', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([])));
    const botOptions = [
      { larkAppId: 'cli_a', botName: 'A', cliId: 'claude-code', online: true, legacyReplyAsOwner: false, readOnlySupported: true },
      { larkAppId: 'cli_b', botName: 'B', cliId: 'claude-code', online: true, legacyReplyAsOwner: false, readOnlySupported: true },
    ];
    const { renderer } = await mountEditor(value({ targetBotAppId: 'cli_a', targets: [{ openId: 'ou_owner_a' }], botOptions }));
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-target' }).props.onChange({ currentTarget: { value: 'cli_b' } }));
    openAdvanced(renderer);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-target' }).props.value).toBe('cli_b');
    expect(renderer.root.findAllByProps({ 'data-testid': 'personal-substitute-target-row-0' })).toHaveLength(0);
  });

  it('saves only the verified current person without a hidden raw union companion', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([])));
    const defaultOwnerTarget = botPersonalSubstituteOwnerTarget(
      { ownerOpenId: 'ou_alice', ownerUnionId: 'on_bob' },
      { resolvedAllowedUsers: ['ou_alice', 'ou_bob'] },
    );
    expect(defaultOwnerTarget).toEqual({ openId: 'ou_alice' });
    const { renderer, onSave } = await mountEditor(value({
      targets: [],
      botOptions: [{
        larkAppId: 'cli_target', botName: 'Owner Bot', cliId: 'claude-code', online: true,
        legacyReplyAsOwner: false, readOnlySupported: true, defaultOwnerTarget: defaultOwnerTarget!,
      }],
    }));

    openAdvanced(renderer);
    expect(renderer.root.findByProps({ 'data-input': 'personalSubstitute.targets.0.type' }).props.value).toBe('openId');
    expect(renderer.root.findByProps({ 'data-input': 'personalSubstitute.targets.0.id' }).props.value).toBe('ou_alice');
    closeAdvanced(renderer);
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.onClick());

    expect(onSave).toHaveBeenCalledTimes(1);
    const config = onSave.mock.calls[0][0];
    expect(config.targets).toEqual([{ openId: 'ou_alice' }]);
    expect(JSON.stringify(config.targets)).not.toContain('on_bob');
    expect(JSON.stringify(config.targets)).not.toContain('ou_bob');
  });

  it('blocks saving an old automatic owner while refresh is pending, then saves the fresh owner', async () => {
    let completeRefresh!: (response: Response) => void;
    const refresh = new Promise<Response>(resolve => { completeRefresh = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/settings') return refresh;
      return bridgeResponse([]);
    }));
    const { renderer, onSave } = await mountEditor(automaticOwnerValue());
    openAdvanced(renderer);
    await act(async () => renderer.root.findByProps({ 'data-action': 'refresh-personal-substitute-owner' }).props.onClick());

    const pendingSave = renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' });
    expect(pendingSave.props.disabled).toBe(true);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-validation' }).props['data-validation']).toBe('ownerRefresh');
    await act(async () => pendingSave.props.onClick());
    expect(onSave).not.toHaveBeenCalled();

    await act(async () => {
      completeRefresh(Response.json({ settings: { personalSubstitute: automaticOwnerValue('ou_current') } }));
      await refresh;
    });
    expect(renderer.root.findByProps({ 'data-input': 'personalSubstitute.targets.0.id' }).props.value).toBe('ou_current');
    closeAdvanced(renderer);
    const freshSave = renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' });
    expect(freshSave.props.disabled).toBe(false);
    await act(async () => freshSave.props.onClick());
    expect(onSave.mock.calls[0][0].targets).toEqual([{ openId: 'ou_current' }]);
  });

  it('keeps a failed automatic-owner refresh unsaveable until the identity is manually replaced', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/settings') {
        return Response.json({ settings: { personalSubstitute: automaticOwnerValue(null, false) } });
      }
      return bridgeResponse([]);
    }));
    const { renderer, onSave } = await mountEditor(automaticOwnerValue());
    openAdvanced(renderer);
    await act(async () => renderer.root.findByProps({ 'data-action': 'refresh-personal-substitute-owner' }).props.onClick());

    const failedSave = renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' });
    expect(failedSave.props.disabled).toBe(true);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-validation' }).props['data-validation']).toBe('ownerRefresh');
    expect(renderer.root.findByProps({ 'data-input': 'personalSubstitute.targets.0.id' }).props.value).toBe('ou_revoked');
    await act(async () => failedSave.props.onClick());
    expect(onSave).not.toHaveBeenCalled();

    await act(async () => renderer.root.findByProps({ 'data-input': 'personalSubstitute.targets.0.name' }).props.onChange({
      currentTarget: { value: 'Display name only' },
    }));
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.disabled).toBe(true);

    await act(async () => renderer.root.findByProps({ 'data-input': 'personalSubstitute.targets.0.id' }).props.onChange({
      currentTarget: { value: 'ou_manual' },
    }));
    const manualSave = renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' });
    expect(manualSave.props.disabled).toBe(false);
    closeAdvanced(renderer);
    await act(async () => manualSave.props.onClick());
    expect(onSave.mock.calls[0][0].targets).toEqual([{ openId: 'ou_manual', name: 'Display name only' }]);
  });

  it('does not clear the unconfirmed automatic owner when reset cancels an in-flight refresh', async () => {
    let completeRefresh!: (response: Response) => void;
    const refresh = new Promise<Response>(resolve => { completeRefresh = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/settings') return refresh;
      return bridgeResponse([]);
    }));
    const { renderer, onSave } = await mountEditor(automaticOwnerValue());
    openAdvanced(renderer);
    await act(async () => renderer.root.findByProps({ 'data-action': 'refresh-personal-substitute-owner' }).props.onClick());
    closeAdvanced(renderer);
    await act(async () => renderer.root.findByProps({ 'data-action': 'reset-personal-substitute' }).props.onClick());

    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-validation' }).props['data-validation']).toBe('ownerRefresh');
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.disabled).toBe(true);
    await act(async () => {
      completeRefresh(Response.json({ settings: { personalSubstitute: automaticOwnerValue('ou_current') } }));
      await refresh;
    });
    expect(renderer.root.findByProps({ 'data-input': 'personalSubstitute.targets.0.id' }).props.value).toBe('ou_revoked');
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.disabled).toBe(true);
    expect(onSave).not.toHaveBeenCalled();
  });

  it('keeps a failed automatic owner invalid after A-B-A retargeting', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/settings') {
        return Response.json({ settings: { personalSubstitute: automaticOwnerValue(null, false) } });
      }
      return bridgeResponse([]);
    }));
    const initial = automaticOwnerValue();
    initial.botOptions.push({
      larkAppId: 'cli_b', botName: 'B', cliId: 'claude-code', online: true,
      legacyReplyAsOwner: false, readOnlySupported: true,
      defaultOwnerTarget: { openId: 'ou_b' },
    });
    const { renderer, onSave } = await mountEditor(initial);
    openAdvanced(renderer);
    await act(async () => renderer.root.findByProps({ 'data-action': 'refresh-personal-substitute-owner' }).props.onClick());
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.disabled).toBe(true);

    closeAdvanced(renderer);
    const selector = renderer.root.findByProps({ 'data-testid': 'personal-substitute-target' });
    await act(async () => selector.props.onChange({ currentTarget: { value: 'cli_b' } }));
    expect(renderer.root.findByProps({ 'data-input': 'personalSubstitute.targets.0.id' }).props.value).toBe('ou_b');
    await act(async () => selector.props.onChange({ currentTarget: { value: 'cli_target' } }));

    expect(renderer.root.findByProps({ 'data-input': 'personalSubstitute.targets.0.id' }).props.value).toBe('ou_revoked');
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-validation' }).props['data-validation']).toBe('ownerRefresh');
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.disabled).toBe(true);
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.onClick());
    expect(onSave).not.toHaveBeenCalled();
  });

  it('keeps a pending automatic owner invalid after A-B-A and drops the cancelled response', async () => {
    let completeRefresh!: (response: Response) => void;
    const refresh = new Promise<Response>(resolve => { completeRefresh = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/settings') return refresh;
      return bridgeResponse([]);
    }));
    const initial = automaticOwnerValue();
    initial.botOptions.push({
      larkAppId: 'cli_b', botName: 'B', cliId: 'claude-code', online: true,
      legacyReplyAsOwner: false, readOnlySupported: true,
      defaultOwnerTarget: { openId: 'ou_b' },
    });
    const { renderer, onSave } = await mountEditor(initial);
    openAdvanced(renderer);
    await act(async () => renderer.root.findByProps({ 'data-action': 'refresh-personal-substitute-owner' }).props.onClick());
    closeAdvanced(renderer);
    const selector = renderer.root.findByProps({ 'data-testid': 'personal-substitute-target' });
    await act(async () => selector.props.onChange({ currentTarget: { value: 'cli_b' } }));
    await act(async () => selector.props.onChange({ currentTarget: { value: 'cli_target' } }));
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.disabled).toBe(true);

    await act(async () => {
      completeRefresh(Response.json({ settings: { personalSubstitute: automaticOwnerValue('ou_current') } }));
      await refresh;
    });
    expect(renderer.root.findByProps({ 'data-input': 'personalSubstitute.targets.0.id' }).props.value).toBe('ou_revoked');
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-validation' }).props['data-validation']).toBe('ownerRefresh');
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.disabled).toBe(true);
    expect(onSave).not.toHaveBeenCalled();
  });

  it('refreshes a clean signature and protects a draft until explicit reload', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([])));
    const { renderer, onSave } = await mountEditor(value({ revision: 'a' }));
    const refresh = async (revision: string) => {
      await act(async () => renderer.update(React.createElement(PersonalSubstituteSettingsEditor, {
        value: value({ revision, ownerSendSignature: revision }), disabled: false, saving: false,
        onSave, onMigrationComplete: vi.fn(),
      })));
    };
    const signature = () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-signature' }).props;
    await refresh('b');
    expect(signature().value).toBe('b');
    act(() => signature().onChange({ currentTarget: { value: 'draft' } }));
    await refresh('c');
    expect(signature().value).toBe('draft');
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.disabled).toBe(true);
    act(() => renderer.root.findByProps({ 'data-action': 'reset-personal-substitute' }).props.onClick());
    expect(signature().value).toBe('c');
  });

  it('opens an accessible advanced dialog, preserves one draft across close/reopen, and saves on the main panel', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([
      { ready: true, authenticated: true, capabilities: ['send', 'inbound'] },
    ])));
    const { renderer, onSave } = await mountEditor(value({ targets: [{ openId: 'ou_owner' }] }));
    const dialog = () => renderer.root.findByType('dialog');
    expect(dialog().props['data-state']).toBe('closed');
    expect(dialog().props['aria-modal']).toBe('true');
    expect(dialog().props['aria-labelledby']).toBe(renderer.root.findByType('h2').props.id);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-signature' }).props.value)
      .toBe(DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-advanced-summary' }).children.join(' '))
      .toContain('引用回复 · 全部群聊 · @ + 前缀 · 只读');

    openAdvanced(renderer);
    act(() => renderer.root.findByProps({ 'data-testid': 'personal-substitute-chat-scope' }).props.onChange({ currentTarget: { value: 'blocklist' } }));
    act(() => renderer.root.findByProps({ 'data-testid': 'personal-substitute-custom-prompt' }).props.onChange({ currentTarget: { value: 'Advanced draft' } }));
    const preventDefault = vi.fn();
    act(() => dialog().props.onCancel({ preventDefault }));
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(dialog().props['data-state']).toBe('closed');

    openAdvanced(renderer);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-chat-scope' }).props.value).toBe('blocklist');
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-custom-prompt' }).props.value).toBe('Advanced draft');
    closeAdvanced(renderer);
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.onClick());
    expect(onSave.mock.calls[0][0]).toMatchObject({ chatScope: 'blocklist', customPrompt: 'Advanced draft' });
  });

  it('preserves an explicit empty prefix list while still defaulting a missing field', () => {
    expect(parsePersonalSubstituteSettings({ triggerPrefixes: [] }).triggerPrefixes).toEqual([]);
    expect(parsePersonalSubstituteSettings({}).triggerPrefixes).toEqual(['/ai', '!ai']);
    expect(personalSubstituteConfigForSave(
      parsePersonalSubstituteSettings({ triggerPrefixes: [] }),
    ).triggerPrefixes).toEqual([]);
  });

  it('saves an explicit empty prefix list, summarizes "@ only", and dims the prefix toggles without losing preferences', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([])));
    const { renderer, onSave } = await mountEditor(value({
      enabled: true,
      targets: [{ openId: 'ou_owner' }],
    }));
    const prefixInput = renderer.root.findByProps({ 'data-testid': 'personal-substitute-triggerPrefixes' });
    expect(prefixInput.props.value).toBe('/ai\n!ai');

    act(() => prefixInput.props.onChange({ currentTarget: { value: '' } }));
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-advanced-summary' }).children.join(' '))
      .toContain('仅 @');

    const save = renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' });
    expect(save.props.disabled).toBe(false);
    await act(async () => save.props.onClick());
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0][0]).toMatchObject({
      triggerPrefixes: [],
      groupRequirePrefix: true,
      dmRequirePrefix: true,
    });

    openAdvanced(renderer);
    const groupInput = renderer.root.findByProps({ 'data-action': 'personal-substitute-group-prefix' });
    const dmInput = renderer.root.findByProps({ 'data-action': 'personal-substitute-dm-prefix' });
    expect(groupInput.props.checked).toBe(false);
    expect(groupInput.props.disabled).toBe(true);
    expect(dmInput.props.checked).toBe(false);
    expect(dmInput.props.disabled).toBe(true);
    const hint = groupInput.parent.findAllByType('small')
      .map(node => node.children.join('')).join(' ');
    expect(hint).toContain('尚未填写触发前缀');

    // Re-entering a prefix re-enables both switches with their stored preference.
    act(() => prefixInput.props.onChange({ currentTarget: { value: '/ai' } }));
    expect(groupInput.props.checked).toBe(true);
    expect(groupInput.props.disabled).toBe(false);
    expect(dmInput.props.checked).toBe(true);
    expect(dmInput.props.disabled).toBe(false);
    expect(groupInput.parent.findAllByType('small')).toHaveLength(0);

    closeAdvanced(renderer);
    await act(async () => save.props.onClick());
    expect(onSave.mock.calls[1][0]).toMatchObject({ triggerPrefixes: ['/ai'] });
  });

  it.each([
    { label: 'a single invalid token', raw: 'x'.repeat(33) },
    { label: 'an invalid token mixed with a valid prefix', raw: `/ai\n${'x'.repeat(33)}` },
  ])('rejects $label instead of silently saving a different prefix policy', async ({ raw }) => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([])));
    const { renderer, onSave } = await mountEditor(value({
      enabled: true,
      targets: [{ openId: 'ou_owner' }],
    }));
    const prefixInput = renderer.root.findByProps({ 'data-testid': 'personal-substitute-triggerPrefixes' });
    act(() => prefixInput.props.onChange({ currentTarget: { value: raw } }));

    const save = renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' });
    expect(save.props.disabled).toBe(true);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-validation' }).props['data-validation'])
      .toBe('commands');
    await act(async () => save.props.onClick());
    expect(onSave).not.toHaveBeenCalled();
  });

  it('summarizes no @ or prefix requirement when mention is off and the prefix list is empty', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([])));
    const { renderer } = await mountEditor(value({
      enabled: true,
      targets: [{ openId: 'ou_owner' }],
      requireMention: false,
      triggerPrefixes: [],
    }));
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-advanced-summary' }).children.join(' '))
      .toContain('无需 @/前缀');
  });

  it('edits controlled fields locally and saves the complete known config once', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([])));
    const { renderer, onSave } = await mountEditor(value({ targets: [{ openId: 'ou_owner' }] }));

    act(() => renderer.root.findByProps({ 'data-action': 'toggle-personal-substitute' }).props.onChange({ currentTarget: { checked: true } }));
    act(() => renderer.root.findByProps({ 'data-testid': 'personal-substitute-triggerPrefixes' }).props.onChange({ currentTarget: { value: '/owner\n!owner' } }));
    openAdvanced(renderer);
    act(() => renderer.root.findByProps({ 'data-testid': 'personal-substitute-custom-prompt' }).props.onChange({ currentTarget: { value: 'Reply briefly' } }));
    expect(onSave).not.toHaveBeenCalled();
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-custom-prompt' }).props.value).toBe('Reply briefly');
    closeAdvanced(renderer);

    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.onClick());
    expect(onSave).toHaveBeenCalledTimes(1);
    const config = onSave.mock.calls[0][0];
    expect(config).toMatchObject({
      enabled: true,
      targetBotAppId: 'cli_target',
      enableGroup: true,
      enableDm: true,
      chatScope: 'all',
      triggerPrefixes: ['/owner', '!owner'],
      customPrompt: 'Reply briefly',
      readOnlyTools: true,
      targets: [{ openId: 'ou_owner' }],
    });
    expect(config).not.toHaveProperty('botOptions');
    expect(config).not.toHaveProperty('legacyOwnerBotAppIds');
  });

  it('shows an unavailable bridge as a warning without blocking an otherwise valid save', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([])));
    const { renderer, onSave } = await mountEditor(value({ targets: [{ openId: 'ou_owner' }] }));
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-bridge' }).props['data-bridge-state']).toBe('unavailable');

    act(() => renderer.root.findByProps({ 'data-testid': 'personal-substitute-signature' }).props.onChange({ currentTarget: { value: '— owner' } }));
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.disabled).toBe(false);
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.onClick());
    expect(onSave).toHaveBeenCalledOnce();
  });

  it('gates invalid enable/presence/Open ID states and disables policy controls for read-only or pending views', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([])));
    const invalid = await mountEditor(value({ targetBotAppId: null }));
    act(() => invalid.renderer.root.findByProps({ 'data-action': 'toggle-personal-substitute' }).props.onChange({ currentTarget: { checked: true } }));
    expect(invalid.renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.disabled).toBe(true);
    expect(invalid.renderer.root.findByProps({ 'data-testid': 'personal-substitute-validation' }).props['data-validation']).toBe('target');

    const invalidPresence = await mountEditor(value());
    openAdvanced(invalidPresence.renderer);
    act(() => invalidPresence.renderer.root.findByProps({ 'data-testid': 'personal-substitute-presence' }).props.onChange({ currentTarget: { value: '-1' } }));
    expect(invalidPresence.renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.disabled).toBe(true);

    const invalidIds = await mountEditor(value());
    openAdvanced(invalidIds.renderer);
    act(() => invalidIds.renderer.root.findByProps({ 'data-testid': 'personal-substitute-trustedSenderOpenIds' }).props.onChange({ currentTarget: { value: 'person@example.com' } }));
    expect(invalidIds.renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.disabled).toBe(true);

    const missingTargets = await mountEditor(value({ enabled: true, targets: [] }));
    expect(missingTargets.renderer.root.findByProps({ 'data-testid': 'personal-substitute-validation' }).props['data-validation']).toBe('targets');
    const unsupportedReadOnly = await mountEditor(value({
      enabled: true,
      targets: [{ openId: 'ou_owner' }],
      botOptions: [{
        larkAppId: 'cli_target', botName: 'Owner Bot', cliId: 'unsupported', online: true,
        legacyReplyAsOwner: false, readOnlySupported: false,
      }],
    }));
    openAdvanced(unsupportedReadOnly.renderer);
    expect(unsupportedReadOnly.renderer.root.findByProps({ 'data-testid': 'personal-substitute-validation' }).props['data-validation']).toBe('readOnly');
    expect(unsupportedReadOnly.renderer.root.findByProps({ 'data-testid': 'personal-substitute-read-only-warning' })).toBeTruthy();

    for (const state of [{ disabled: true, saving: false }, { disabled: false, saving: true }]) {
      const view = await mountEditor(value(), state);
      for (const control of view.renderer.root.findAll(node => ['input', 'select', 'textarea', 'button'].includes(String(node.type)))) {
        const action = String(control.props['data-action'] ?? '');
        if (action.startsWith('close-personal-substitute-advanced')) expect(control.props.disabled).not.toBe(true);
        else expect(control.props.disabled).toBe(true);
      }
      if (state.saving) {
        expect(view.renderer.root.findByProps({ 'data-testid': 'personal-substitute-settings' }).props['aria-busy']).toBe(true);
        expect(view.renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props['data-save-state']).toBe('saving');
      }
    }
  });

  it('posts the selected migration target, applies the response callback, and retains partial failures', async () => {
    const returnedSettings = { personalSubstitute: { enabled: true, targetBotAppId: 'cli_target' } };
    let migrationCalls = 0;
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith('/api/im-user-bridge/status?')) return bridgeResponse([]);
      if (String(input) === '/api/settings/personal-substitute/migrate') {
        migrationCalls += 1;
        const payload = JSON.parse(String(init?.body));
        expect(payload).toMatchObject({ targetBotAppId: 'cli_target' });
        expect(payload).not.toHaveProperty('config');
        if (migrationCalls === 2) expect(payload.retryBotAppIds).toEqual(['cli_failed']);
        return Response.json(migrationCalls === 1
          ? { ok: true, settings: returnedSettings, failedBotAppIds: ['cli_failed'] }
          : { ok: true, settings: returnedSettings, failedBotAppIds: [] });
      }
      throw new Error(`unexpected fetch: ${String(input)}`);
    });
    vi.stubGlobal('fetch', fetcher);
    const { renderer, onMigrationComplete } = await mountEditor(value({ legacyOwnerBotAppIds: ['cli_old', 'cli_failed'] }));

    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-migrate' }).props.onClick());
    expect(onMigrationComplete).toHaveBeenCalledExactlyOnceWith(returnedSettings);
    expect(JSON.stringify(renderer.toJSON())).toContain('cli_failed');
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-migration-partial' })).toBeTruthy();

    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-migrate' }).props.onClick());
    expect(migrationCalls).toBe(2);
    expect(onMigrationComplete).toHaveBeenCalledTimes(2);
  });

  it('does not mistake automatic retarget identity cleanup for a migration policy edit', async () => {
    let payload: Record<string, unknown> | undefined;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith('/api/im-user-bridge/status?')) return bridgeResponse([]);
      if (String(input) === '/api/settings/personal-substitute/migrate') {
        payload = JSON.parse(String(init?.body));
        return Response.json({ ok: true, settings: { personalSubstitute: {} }, failedBotAppIds: [] });
      }
      throw new Error(`unexpected fetch: ${String(input)}`);
    }));
    const botOptions = [
      { larkAppId: 'cli_a', botName: 'A', cliId: 'claude-code', online: true, legacyReplyAsOwner: false, readOnlySupported: true },
      { larkAppId: 'cli_b', botName: 'B', cliId: 'claude-code', online: true, legacyReplyAsOwner: true, readOnlySupported: true },
    ];
    const { renderer } = await mountEditor(value({
      targetBotAppId: 'cli_a', targets: [{ openId: 'ou_owner_a' }], botOptions, legacyOwnerBotAppIds: ['cli_b'],
    }));
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-target' }).props.onChange({ currentTarget: { value: 'cli_b' } }));
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-migrate' }).props.onClick());
    expect(payload).toEqual({ targetBotAppId: 'cli_b' });
  });

  it('sends the full candidate only after an explicit migration policy edit', async () => {
    let payload: Record<string, unknown> | undefined;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith('/api/im-user-bridge/status?')) return bridgeResponse([]);
      if (String(input) === '/api/settings/personal-substitute/migrate') {
        payload = JSON.parse(String(init?.body));
        return Response.json({ ok: true, settings: { personalSubstitute: {} }, failedBotAppIds: [] });
      }
      throw new Error(`unexpected fetch: ${String(input)}`);
    }));
    const { renderer } = await mountEditor(value({ legacyOwnerBotAppIds: ['cli_old'] }));
    openAdvanced(renderer);
    act(() => renderer.root.findByProps({ 'data-testid': 'personal-substitute-custom-prompt' }).props.onChange({
      currentTarget: { value: 'Use the edited policy' },
    }));
    closeAdvanced(renderer);
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-migrate' }).props.onClick());
    expect(payload).toMatchObject({
      targetBotAppId: 'cli_target',
      config: {
        targetBotAppId: 'cli_target',
        customPrompt: 'Use the edited policy',
        pauseCommand: '',
        resumeCommand: '',
      },
    });
  });

  it('locks controls while migration is pending and releases them after completion', async () => {
    let resolveMigration!: (response: Response) => void;
    const migrationResponse = new Promise<Response>(resolve => { resolveMigration = resolve; });
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      if (String(input).startsWith('/api/im-user-bridge/status?')) return Promise.resolve(bridgeResponse([]));
      if (String(input) === '/api/settings/personal-substitute/migrate') return migrationResponse;
      return Promise.reject(new Error(`unexpected fetch: ${String(input)}`));
    }));
    const { renderer, onMigrationComplete } = await mountEditor(value({ legacyOwnerBotAppIds: ['cli_old'] }));

    act(() => renderer.root.findByProps({ 'data-testid': 'personal-substitute-migrate' }).props.onClick());
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-settings' }).props['aria-busy']).toBe(true);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-migrate' }).props.disabled).toBe(true);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-target' }).props.disabled).toBe(true);
    expect(onMigrationComplete).not.toHaveBeenCalled();

    const returnedSettings = { personalSubstitute: { enabled: false, targetBotAppId: 'cli_target' } };
    await act(async () => {
      resolveMigration(Response.json({ ok: true, settings: returnedSettings }));
      await migrationResponse;
    });
    expect(onMigrationComplete).toHaveBeenCalledExactlyOnceWith(returnedSettings);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-settings' }).props['aria-busy']).toBe(false);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-target' }).props.disabled).toBe(false);
  });

  it('does not apply a failed migration response', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).startsWith('/api/im-user-bridge/status?')) return bridgeResponse([]);
      return Response.json({ ok: false, error: 'target_unavailable' }, { status: 409 });
    }));
    const { renderer, onMigrationComplete } = await mountEditor(value({ legacyOwnerBotAppIds: ['cli_old'] }));
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-migrate' }).props.onClick());
    expect(onMigrationComplete).not.toHaveBeenCalled();
    expect(JSON.stringify(renderer.toJSON())).toContain('target_unavailable');
  });

  it('localizes every dynamically selected target identity type', () => {
    for (const locale of ['zh', 'en'] as const) {
      const translate = createDashboardTranslator(locale);
      for (const field of ['openId', 'userId', 'unionId', 'email', 'appId']) {
        const key = `settings.personalSubstituteTargetType.${field}`;
        expect(translate(key), `${locale}:${key}`).not.toBe(key);
      }
    }
  });
});

describe('SettingsPage personal substitute integration', () => {
  it('replaces settings from migration without reload and keeps partial failure visible', async () => {
    const botOptions = [{
      larkAppId: 'cli_target', botName: 'Owner Bot', cliId: 'claude-code', online: true,
      legacyReplyAsOwner: true, readOnlySupported: true,
    }];
    const initialPersonal = {
      enabled: false,
      targetBotAppId: 'cli_target',
      botOptions,
      legacyOwnerBotAppIds: ['cli_target'],
    };
    const reload = vi.fn();
    vi.stubGlobal('location', { hash: '#/settings', reload });
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      requestAnimationFrame: () => 1,
      addEventListener: () => {},
      removeEventListener: () => {},
      location: { hash: '#/settings', reload },
    });
    let migrationCalls = 0;
    const migrationPayloads: Array<Record<string, unknown>> = [];
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/settings') {
        return Response.json({ settings: { personalSubstitute: initialPersonal }, authed: true, bound: false });
      }
      if (url.startsWith('/api/im-user-bridge/status?')) return bridgeResponse([]);
      if (url === '/api/settings/personal-substitute/migrate' && init?.method === 'POST') {
        migrationCalls += 1;
        migrationPayloads.push(JSON.parse(String(init.body)));
        return Response.json({
          ok: true,
          settings: { personalSubstitute: { ...initialPersonal, enabled: true, targets: [{ openId: 'ou_owner' }], legacyOwnerBotAppIds: [] } },
          failedBotAppIds: migrationCalls === 1 ? ['cli_target'] : [],
        });
      }
      return Response.json({ error: 'not_available' }, { status: 503 });
    });
    vi.stubGlobal('fetch', fetcher);

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(React.createElement(SettingsPage)); });
    activeRenderers.push(renderer);
    expect(renderer.root.findByProps({ 'data-action': 'toggle-personal-substitute' }).props.checked).toBe(false);

    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-migrate' }).props.onClick());
    expect(renderer.root.findByProps({ 'data-action': 'toggle-personal-substitute' }).props.checked).toBe(true);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-migration-partial' })).toBeTruthy();
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-migrate' })).toBeTruthy();
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-migrate' }).props.onClick());
    expect(migrationCalls).toBe(2);
    expect(migrationPayloads[1]).toMatchObject({ targetBotAppId: 'cli_target', retryBotAppIds: ['cli_target'] });
    expect(renderer.root.findAllByProps({ 'data-testid': 'personal-substitute-migration-partial' })).toHaveLength(0);
    expect(reload).not.toHaveBeenCalled();
  });

  it('rejects a stale migration after a focus snapshot changes the parent target before effects', async () => {
    const botOptions = [
      { larkAppId: 'cli_a', botName: 'A', cliId: 'claude-code', online: true, legacyReplyAsOwner: false, readOnlySupported: true },
      { larkAppId: 'cli_b', botName: 'B', cliId: 'claude-code', online: true, legacyReplyAsOwner: false, readOnlySupported: true },
    ];
    const initialPersonal = {
      enabled: false, revision: 'r1', targetBotAppId: 'cli_a', botOptions, legacyOwnerBotAppIds: ['cli_old'],
    };
    const incomingPersonal = {
      ...initialPersonal, revision: 'r2', targetBotAppId: 'cli_b',
    };
    let resolveMigration!: (response: Response) => void;
    const migrationPromise = new Promise<Response>(resolve => { resolveMigration = resolve; });
    let resolveFocus!: (response: Response) => void;
    const focusResponse = new Promise<Response>(resolve => { resolveFocus = resolve; });
    let migrationSignal: AbortSignal | undefined;
    let settingsReads = 0;
    const focusListeners = new Set<() => unknown>();
    const TestElement = class Element {};
    const TestHTMLElement = class HTMLElement {};
    const testWindow = {
      Element: TestElement,
      HTMLElement: TestHTMLElement,
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      requestAnimationFrame: () => 1,
      addEventListener: (event: string, listener: () => unknown) => {
        if (event === 'focus') focusListeners.add(listener);
      },
      removeEventListener: (event: string, listener: () => unknown) => {
        if (event === 'focus') focusListeners.delete(listener);
      },
      location: { hash: '#/settings' },
    };
    vi.stubGlobal('location', { hash: '#/settings' });
    vi.stubGlobal('window', testWindow);
    vi.stubGlobal('document', {
      hidden: false,
      visibilityState: 'visible',
      defaultView: testWindow,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    vi.stubGlobal('Element', TestElement);
    vi.stubGlobal('HTMLElement', TestHTMLElement);
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/settings') {
        settingsReads += 1;
        if (settingsReads === 1) {
          return Promise.resolve(Response.json({
            settings: { personalSubstitute: initialPersonal }, authed: true, bound: false,
          }));
        }
        return focusResponse;
      }
      if (url === '/api/settings/personal-substitute/migrate' && init?.method === 'POST') {
        migrationSignal = init.signal ?? undefined;
        return migrationPromise;
      }
      if (url.startsWith('/api/im-user-bridge/status?')) return Promise.resolve(bridgeResponse([]));
      return Promise.resolve(Response.json({ error: 'not_available' }, { status: 503 }));
    }));

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(React.createElement(SettingsPage)); });
    activeRenderers.push(renderer);
    act(() => renderer.root.findByProps({ 'data-testid': 'personal-substitute-advanced-open' }).props.onClick());
    act(() => renderer.root.findByProps({ 'data-testid': 'personal-substitute-custom-prompt' }).props.onChange({
      currentTarget: { value: 'Local conflict edit' },
    }));
    act(() => { void renderer.root.findByProps({ 'data-testid': 'personal-substitute-migrate' }).props.onClick(); });
    expect(migrationSignal?.aborted).toBe(false);
    expect(focusListeners.size).toBe(1);

    let acceptedParentEpoch = -1;
    await act(async () => {
      const focused = [...focusListeners][0]!();
      resolveFocus(Response.json({
        settings: { personalSubstitute: incomingPersonal }, authed: true, bound: false,
      }));
      await focused;
      acceptedParentEpoch = getDashboardPersonalSubstituteTargetEpoch();
      // Complete the old A response before React flushes the B passive effect.
      resolveMigration(Response.json({
        ok: true,
        settings: { personalSubstitute: { ...initialPersonal, customPrompt: 'stale A' } },
        failedBotAppIds: [],
      }));
      await migrationPromise;
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    expect(acceptedParentEpoch).not.toBe(-1);
    expect(getDashboardPersonalSubstituteTargetEpoch()).toBe(acceptedParentEpoch);
    expect(migrationSignal?.aborted).toBe(true);
  });

  it('saves the complete known policy through the existing settings PUT flow', async () => {
    const botOptions = [{
      larkAppId: 'cli_target', botName: 'Owner Bot', cliId: 'claude-code', online: true,
      legacyReplyAsOwner: false, readOnlySupported: true,
    }];
    const initialPersonal = {
      enabled: false,
      targetBotAppId: 'cli_target',
      targets: [{ openId: 'ou_owner' }],
      botOptions,
      legacyOwnerBotAppIds: [],
    };
    vi.stubGlobal('location', { hash: '#/settings' });
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      requestAnimationFrame: () => 1,
      addEventListener: () => {},
      removeEventListener: () => {},
      location: { hash: '#/settings' },
    });
    let putBody: Record<string, unknown> | undefined;
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/settings' && init?.method === 'PUT') {
        putBody = JSON.parse(String(init.body));
        return Response.json({
          ok: true,
          settings: { personalSubstitute: { ...initialPersonal, enabled: true } },
        });
      }
      if (url === '/api/settings') {
        return Response.json({ settings: { personalSubstitute: initialPersonal }, authed: true, bound: false });
      }
      if (url.startsWith('/api/im-user-bridge/status?')) return bridgeResponse([]);
      return Response.json({ error: 'not_available' }, { status: 503 });
    });
    vi.stubGlobal('fetch', fetcher);

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(React.createElement(SettingsPage)); });
    activeRenderers.push(renderer);
    await act(async () => renderer.root.findByProps({ 'data-action': 'toggle-personal-substitute' }).props.onChange({ currentTarget: { checked: true } }));
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.onClick());

    expect(putBody).toBeDefined();
    const config = putBody?.personalSubstitute as Record<string, unknown>;
    expect(config).toMatchObject({
      enabled: true,
      targetBotAppId: 'cli_target',
      enableGroup: true,
      enableDm: true,
      chatScope: 'all',
      chats: [],
      excludedChats: [],
      allowExternal: false,
      targets: [{ openId: 'ou_owner' }],
      replyMode: 'quote',
      topicGroups: true,
      topicActiveSessionTrigger: true,
      disableControlCard: false,
      requireMention: true,
      triggerPrefixes: ['/ai', '!ai'],
      groupRequirePrefix: true,
      dmRequirePrefix: true,
      keywords: [],
      trustedSenderOpenIds: [],
      ignoredSenderOpenIds: [],
      ignoreMentionsBetweenTargets: false,
      dutyMode: { enabled: false, allowMentionWithoutPrefix: true, allowDmWithoutPrefix: false },
      ownerPresencePauseMinutes: 0,
      explicitPrefixBypassesPresencePause: true,
      pauseCommand: '',
      resumeCommand: '',
      customPrompt: '',
      ownerSendSignature: DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE,
      readOnlyTools: true,
    });
    expect(config).not.toHaveProperty('botOptions');
    expect(config).not.toHaveProperty('legacyOwnerBotAppIds');
    expect(renderer.root.findByProps({ 'data-action': 'toggle-personal-substitute' }).props.checked).toBe(true);
  });
});

it('edits a saved overnight window and prevents ambiguous all-day saves', async () => {
  const activeHours = { enabled: true, start: '21:00', end: '10:00' };
  const { renderer, onSave } = await mountEditor(value({ enabled: false, activeHours }));
  const field = (id: string) => renderer.root.findByProps({ 'data-testid': id }).props;
  expect(field('personal-hours-start').value).toBe('21:00');
  const change = async (value: string) => act(async () => {
    field('personal-hours-end').onChange({ currentTarget: { value } });
  });
  await change('21:00');
  expect(field('personal-substitute-save').disabled).toBe(true);
  await change('09:30');
  await act(async () => field('personal-substitute-alwaysOnChats').onChange({ currentTarget: { value: 'oc_one\noc_two' } }));
  await act(async () => field('personal-substitute-save').onClick());
  expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ alwaysOnChats: ['oc_one', 'oc_two'], activeHours: { ...activeHours, end: '09:30' } }));
});

it('adds a second time window and promotes it after removing the first', async () => {
  const activeHours = { enabled: true, start: '12:00', end: '14:00' };
  const { renderer, onSave } = await mountEditor(value({ enabled: false, activeHours }));
  const field = (id: string) => renderer.root.findByProps({ 'data-testid': id }).props;
  const toggle = () => renderer.root.findByProps({ 'data-action': 'personal-substitute-weekend-all-day' }).props;
  expect(toggle().checked).toBe(false);
  await act(async () => toggle().onChange({ currentTarget: { checked: true } }));
  await act(async () => field('personal-hours-add').onClick());
  expect(field('personal-substitute-save').disabled).toBe(true);
  await act(async () => field('personal-hours-start-1').onChange({ currentTarget: { value: '22:00' } }));
  await act(async () => field('personal-hours-end-1').onChange({ currentTarget: { value: '10:30' } }));
  await act(async () => field('personal-hours-remove-0').onClick());
  await act(async () => field('personal-substitute-save').onClick());
  expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ activeHours: { enabled: true, weekendAllDay: true, start: '22:00', end: '10:30' } }));
});

it('clears the saved state after a weekend toggle is persisted alongside extra windows', async () => {
  const activeHours = {
    enabled: true,
    start: '12:00',
    end: '14:00',
    additional: [{ start: '18:00', end: '19:00' }],
  };
  const { renderer, onSave, onMigrationComplete } = await mountEditor(value({
    revision: 'r1',
    enabled: true,
    targets: [{ openId: 'ou_owner' }],
    activeHours,
  }));
  const toggle = () => renderer.root.findByProps({ 'data-action': 'personal-substitute-weekend-all-day' }).props;
  const saveButton = () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props;
  await act(async () => toggle().onChange({ currentTarget: { checked: true } }));
  expect(saveButton()['data-save-state']).toBe('dirty');
  await act(async () => saveButton().onClick());

  const persisted = normalizePersonalSubstituteConfig(onSave.mock.calls[0]![0], { strict: false })!;
  const next = value({ ...persisted, revision: 'r2' });
  await act(async () => renderer.update(React.createElement(PersonalSubstituteSettingsEditor, {
    value: next,
    disabled: false,
    saving: false,
    onSave,
    onMigrationComplete,
  })));

  expect(saveButton()['data-save-state']).toBe('saved');
  expect(renderer.root.findAllByProps({ role: 'alert' })).toHaveLength(0);
});

describe('personal substitute URL protocol sanitization', () => {
  it('validates http/https URLs and rejects unsafe schemes and control characters', () => {
    expect(safeHttpUrl('https://platform.example/credentials?scope=im%3Amessage.send_as_user', true))
      .toBe('https://platform.example/credentials?scope=im%3Amessage.send_as_user');
    expect(safeHttpUrl('  https://cdn.example/avatar.png  ')).toBe('https://cdn.example/avatar.png');
    expect(safeHttpUrl('http://cdn.example/avatar.png')).toBe('http://cdn.example/avatar.png');
    expect(safeHttpUrl('http://platform.example/credentials', true)).toBeUndefined();

    for (const unsafe of [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'java\tscript:alert(1)',
      'data:image/svg+xml,<svg/>',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      '/relative/path',
      '//evil.example/path',
      'https://example.com/a\r\nb',
      'https://example.com/a\u0000b',
      'https://example.com/a\u007fb',
      '\nhttps://example.com/a',
      '',
      '   ',
      null,
      undefined,
      123,
    ]) {
      expect(safeHttpUrl(unsafe), `http/https should reject ${JSON.stringify(unsafe)}`).toBeUndefined();
      expect(safeHttpUrl(unsafe, true), `https-only should reject ${JSON.stringify(unsafe)}`).toBeUndefined();
    }
  });

  it('strips unsafe platformCredentialsUrl from platform probes and omits the authorize link', async () => {
    const baseProbe = {
      bound: true,
      endpointDeployed: true,
      sendAsUserSupported: true,
      larkUserScopesStatus: 'known',
      userAuthorizedSendAsUser: false,
    };
    for (const unsafeUrl of [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'http://platform.example/credentials',
      'https://platform.example/credentials\r\nX-Injected: 1',
    ]) {
      expect(parsePersonalSubstitutePlatformProbe({ ...baseProbe, platformCredentialsUrl: unsafeUrl })?.platformCredentialsUrl)
        .toBeUndefined();
    }
    expect(parsePersonalSubstitutePlatformProbe({
      ...baseProbe,
      platformCredentialsUrl: 'https://platform.example/credentials?scope=im%3Amessage.send_as_user',
    })?.platformCredentialsUrl).toBe('https://platform.example/credentials?scope=im%3Amessage.send_as_user');

    vi.stubGlobal('fetch', vi.fn(async () => platformResponse({
      userAuthorizedSendAsUser: false,
      platformCredentialsUrl: 'javascript:alert(1)',
    })));
    const { renderer } = await mountEditor(value({
      enabled: true,
      transport: 'platform',
      targets: [{ unionId: 'on_owner' }],
    }));
    expect(renderer.root.findAllByProps({ 'data-testid': 'personal-substitute-platform-authorize' })).toHaveLength(0);
  });

  it('strips unsafe avatarUrl in parsed settings and target resolution while keeping safe http/https avatars', async () => {
    const parsed = parsePersonalSubstituteSettings({
      targets: [
        { openId: 'ou_bad_js', avatarUrl: 'javascript:alert(1)' },
        { openId: 'ou_bad_data', avatarUrl: 'data:image/svg+xml,<svg/>' },
        { openId: 'ou_bad_ctrl', avatarUrl: 'https://cdn.example/a\n.png' },
        { openId: 'ou_good_http', avatarUrl: 'http://cdn.example/a.png' },
        { openId: 'ou_good_https', avatarUrl: 'https://cdn.example/b.png' },
      ],
      defaultOwnerTarget: { unionId: 'on_owner', avatarUrl: 'vbscript:msgbox(1)' },
    });
    expect(parsed.targets).toEqual([
      { openId: 'ou_bad_js' },
      { openId: 'ou_bad_data' },
      { openId: 'ou_bad_ctrl' },
      { openId: 'ou_good_http', avatarUrl: 'http://cdn.example/a.png' },
      { openId: 'ou_good_https', avatarUrl: 'https://cdn.example/b.png' },
    ]);
    expect(parsed.defaultOwnerTarget).toEqual({ unionId: 'on_owner' });

    let call = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/substitute-targets/resolve')) {
        call += 1;
        return Response.json({
          ok: true,
          resolution: call === 1
            ? { input: 'unsafe@example.com', ok: true, openId: 'ou_unsafe', name: 'Unsafe', avatarUrl: 'javascript:alert(1)' }
            : { input: 'safe@example.com', ok: true, openId: 'ou_safe', name: 'Safe', avatarUrl: 'https://cdn.example/safe.png' },
        });
      }
      return bridgeResponse([]);
    }));
    const { renderer, onSave } = await mountEditor(value({
      targets: [{ email: 'unsafe@example.com' }, { email: 'safe@example.com' }],
    }));
    openAdvanced(renderer);
    await act(async () => {
      await renderer.root.findByProps({ 'data-testid': 'personal-substitute-target-resolve-0' }).props.onClick();
    });
    await act(async () => {
      await renderer.root.findByProps({ 'data-testid': 'personal-substitute-target-resolve-1' }).props.onClick();
    });
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-target-resolution-0' }).findAllByType('img'))
      .toHaveLength(0);
    const safeImgs = renderer.root.findByProps({ 'data-testid': 'personal-substitute-target-resolution-1' }).findAllByType('img');
    expect(safeImgs).toHaveLength(1);
    expect(safeImgs[0]!.props.src).toBe('https://cdn.example/safe.png');

    closeAdvanced(renderer);
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.onClick());
    expect(onSave.mock.calls[0]![0].targets).toEqual([
      { email: 'unsafe@example.com', openId: 'ou_unsafe', name: 'Unsafe' },
      { email: 'safe@example.com', openId: 'ou_safe', name: 'Safe', avatarUrl: 'https://cdn.example/safe.png' },
    ]);
  });
});

describe('personal substitute concurrency and lifecycle guards', () => {
  it('reads latest row state from targetRowsRef when auto Union ID resolution fires after a display-name edit', async () => {
    const scheduled = new Map<number, () => void>();
    let nextTimerId = 1;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: TimerHandler) => {
      const id = nextTimerId++;
      if (typeof fn === 'function') scheduled.set(id, fn as () => void);
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
    vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((id: ReturnType<typeof setTimeout>) => {
      scheduled.delete(id as unknown as number);
    }) as typeof clearTimeout);

    const resolvePayloads: Array<{ target?: Record<string, unknown> }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/substitute-targets/resolve')) {
        resolvePayloads.push(JSON.parse(String(init?.body)));
        return Response.json({
          ok: true,
          resolution: { input: 'ou_owner', ok: true, openId: 'ou_owner', unionId: 'on_owner', name: 'Server Name' },
        });
      }
      if (url.startsWith('/api/settings/personal-substitute/platform-status')) {
        const complete = url.includes('unionId=on_owner');
        return platformResponse(complete ? {} : { userAuthorizedSendAsUser: false }, complete);
      }
      return bridgeResponse([]);
    }));

    const { renderer } = await mountEditor(value({
      enabled: true,
      transport: 'platform',
      targets: [],
      defaultOwnerTarget: null,
      botOptions: [{
        larkAppId: 'cli_target', botName: 'Owner Bot', cliId: 'claude-code', online: true,
        legacyReplyAsOwner: false, readOnlySupported: true,
        defaultOwnerTarget: { openId: 'ou_owner', name: 'Original Name' },
      }],
    }));
    expect(scheduled.size).toBe(1);
    // Update the row's display name before the scheduled setTimeout(0) auto-resolution runs.
    // automaticOwnerResolutionKey excludes name, so the original timer callback runs against
    // the render-1 resolveTargetRow closure and must read the latest row from targetRowsRef.
    openAdvanced(renderer);
    act(() => renderer.root.findByProps({ 'data-input': 'personalSubstitute.targets.0.name' }).props.onChange({
      currentTarget: { value: 'Updated Name' },
    }));
    expect(scheduled.size).toBe(1);
    await act(async () => {
      const callbacks = [...scheduled.values()];
      scheduled.clear();
      for (const callback of callbacks) callback();
    });

    expect(resolvePayloads).toEqual([{ target: { openId: 'ou_owner', name: 'Updated Name' } }]);
  });

  it('cancels in-flight target resolution on reset so a late response cannot overwrite rows or mark policy edited', async () => {
    let finishResolve!: (response: Response) => void;
    const pendingResolve = new Promise<Response>(resolve => { finishResolve = resolve; });
    let migratePayload: Record<string, unknown> | undefined;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/substitute-targets/resolve')) return pendingResolve;
      if (url === '/api/settings/personal-substitute/migrate') {
        migratePayload = JSON.parse(String(init?.body));
        return Response.json({ ok: true, settings: { personalSubstitute: {} }, failedBotAppIds: [] });
      }
      return bridgeResponse([]);
    }));

    const initial = value({
      revision: 'r1',
      targets: [],
      defaultOwnerTarget: null,
      legacyOwnerBotAppIds: ['cli_old'],
      botOptions: [{
        larkAppId: 'cli_target', botName: 'Owner Bot', cliId: 'claude-code', online: true,
        legacyReplyAsOwner: false, readOnlySupported: true,
        defaultOwnerTarget: { openId: 'ou_owner' },
      }],
    });
    const { renderer, onSave, onMigrationComplete } = await mountEditor(initial);
    openAdvanced(renderer);
    act(() => {
      void renderer.root.findByProps({ 'data-testid': 'personal-substitute-target-resolve-0' }).props.onClick();
    });
    closeAdvanced(renderer);

    // Click Reset and let the in-flight resolution settle in the same turn before React commits the new row keys.
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'reset-personal-substitute' }).props.onClick();
      finishResolve(Response.json({
        ok: true,
        resolution: { input: 'ou_owner', ok: true, openId: 'ou_owner', unionId: 'on_late', name: 'Late Owner' },
      }));
      await pendingResolve;
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    openAdvanced(renderer);
    expect(renderer.root.findByProps({ 'data-input': 'personalSubstitute.targets.0.name' }).props.value).toBe('');
    closeAdvanced(renderer);

    // A background revision update must not trigger a false conflict after Reset.
    await act(async () => renderer.update(React.createElement(PersonalSubstituteSettingsEditor, {
      value: value({
        revision: 'r2',
        targets: [],
        defaultOwnerTarget: null,
        legacyOwnerBotAppIds: ['cli_old'],
        botOptions: initial.botOptions,
      }),
      disabled: false,
      saving: false,
      onSave,
      onMigrationComplete,
    })));
    expect(renderer.root.findAllByProps({ role: 'alert' })).toHaveLength(0);

    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-migrate' }).props.onClick());
    expect(migratePayload).toEqual({ targetBotAppId: 'cli_target', revision: 'r2' });
  });

  it('cancels in-flight target resolution on A-B-A bot switch and allows a fresh resolution after switching back', async () => {
    const deferred: Array<(response: Response) => void> = [];
    let migratePayload: Record<string, unknown> | undefined;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/substitute-targets/resolve')) {
        return new Promise<Response>(resolve => { deferred.push(resolve); });
      }
      if (url === '/api/settings/personal-substitute/migrate') {
        migratePayload = JSON.parse(String(init?.body));
        return Promise.resolve(Response.json({ ok: true, settings: { personalSubstitute: {} }, failedBotAppIds: [] }));
      }
      return Promise.resolve(bridgeResponse([]));
    }));

    const botOptions = [
      { larkAppId: 'cli_a', botName: 'A', cliId: 'claude-code', online: true, legacyReplyAsOwner: false, readOnlySupported: true },
      { larkAppId: 'cli_b', botName: 'B', cliId: 'claude-code', online: true, legacyReplyAsOwner: false, readOnlySupported: true },
    ];
    const { renderer } = await mountEditor(value({
      targetBotAppId: 'cli_a',
      targets: [{ email: 'owner@example.com', openId: 'ou_old_a' }],
      botOptions,
      legacyOwnerBotAppIds: ['cli_old'],
    }));
    openAdvanced(renderer);
    act(() => {
      void renderer.root.findByProps({ 'data-testid': 'personal-substitute-target-resolve-0' }).props.onClick();
    });
    expect(deferred).toHaveLength(1);
    closeAdvanced(renderer);

    const selector = renderer.root.findByProps({ 'data-testid': 'personal-substitute-target' });
    await act(async () => {
      selector.props.onChange({ currentTarget: { value: 'cli_b' } });
      selector.props.onChange({ currentTarget: { value: 'cli_a' } });
      deferred[0]!(Response.json({
        ok: true,
        resolution: { input: 'owner@example.com', ok: true, openId: 'ou_stale_a', name: 'Stale A' },
      }));
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    // The cancelled A-B-A resolution must not have flipped migrationPolicyEdited to true.
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-migrate' }).props.onClick());
    expect(migratePayload).toEqual({ targetBotAppId: 'cli_a' });

    openAdvanced(renderer);
    expect(renderer.root.findByProps({ 'data-input': 'personalSubstitute.targets.0.name' }).props.value).toBe('');
    // Switching back to A must not be locked out by resolutionInFlight from the cancelled request.
    act(() => {
      void renderer.root.findByProps({ 'data-testid': 'personal-substitute-target-resolve-0' }).props.onClick();
    });
    expect(deferred).toHaveLength(2);
    await act(async () => {
      deferred[1]!(Response.json({
        ok: true,
        resolution: { input: 'owner@example.com', ok: true, openId: 'ou_fresh_a', name: 'Fresh A' },
      }));
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(renderer.root.findByProps({ 'data-input': 'personalSubstitute.targets.0.name' }).props.value).toBe('Fresh A');
    closeAdvanced(renderer);
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-migrate' }).props.onClick());
    expect(migratePayload).toMatchObject({
      targetBotAppId: 'cli_a',
      config: expect.objectContaining({
        targets: [{ email: 'owner@example.com', openId: 'ou_fresh_a', name: 'Fresh A' }],
      }),
    });
  });

  it('cancels in-flight target resolution when props.value syncs a clean revision', async () => {
    let finishResolve!: (response: Response) => void;
    const pendingResolve = new Promise<Response>(resolve => { finishResolve = resolve; });
    let migratePayload: Record<string, unknown> | undefined;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/substitute-targets/resolve')) return pendingResolve;
      if (url === '/api/settings/personal-substitute/migrate') {
        migratePayload = JSON.parse(String(init?.body));
        return Response.json({ ok: true, settings: { personalSubstitute: {} }, failedBotAppIds: [] });
      }
      return bridgeResponse([]);
    }));

    const { renderer, onSave, onMigrationComplete } = await mountEditor(value({
      revision: 'r1',
      targets: [{ email: 'owner@example.com' }],
      legacyOwnerBotAppIds: ['cli_old'],
    }));
    openAdvanced(renderer);
    act(() => {
      void renderer.root.findByProps({ 'data-testid': 'personal-substitute-target-resolve-0' }).props.onClick();
    });
    closeAdvanced(renderer);

    await act(async () => {
      renderer.update(React.createElement(PersonalSubstituteSettingsEditor, {
        value: value({
          revision: 'r2',
          targets: [{ email: 'owner@example.com' }],
          legacyOwnerBotAppIds: ['cli_old'],
        }),
        disabled: false,
        saving: false,
        onSave,
        onMigrationComplete,
      }));
    });
    await act(async () => {
      finishResolve(Response.json({
        ok: true,
        resolution: { input: 'owner@example.com', ok: true, openId: 'ou_stale', name: 'Stale Sync' },
      }));
      await pendingResolve;
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    openAdvanced(renderer);
    expect(renderer.root.findByProps({ 'data-input': 'personalSubstitute.targets.0.name' }).props.value).toBe('');
    closeAdvanced(renderer);
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-migrate' }).props.onClick());
    expect(migratePayload).toEqual({ targetBotAppId: 'cli_target', revision: 'r2' });
  });

  it('does not mark migrationPolicyEdited or trigger false conflict when refreshOwnerIdentity updates automatic owner', async () => {
    const migratePayloads: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/settings') {
        return Response.json({
          settings: {
            personalSubstitute: automaticOwnerValue('ou_fresh'),
          },
        });
      }
      if (url === '/api/settings/personal-substitute/migrate') {
        migratePayloads.push(JSON.parse(String(init?.body)));
        return Response.json({ ok: true, settings: { personalSubstitute: {} }, failedBotAppIds: [] });
      }
      return bridgeResponse([]);
    }));

    const initial = value({
      revision: 'r1',
      enabled: false,
      targets: [],
      defaultOwnerTarget: null,
      legacyOwnerBotAppIds: ['cli_old'],
      botOptions: [{
        larkAppId: 'cli_target', botName: 'Owner Bot', cliId: 'claude-code', online: true,
        legacyReplyAsOwner: false, readOnlySupported: true,
        defaultOwnerTarget: { openId: 'ou_old' },
      }],
    });
    const { renderer, onSave, onMigrationComplete } = await mountEditor(initial);
    openAdvanced(renderer);
    await act(async () => {
      await renderer.root.findByProps({ 'data-action': 'refresh-personal-substitute-owner' }).props.onClick();
    });
    expect(renderer.root.findByProps({ 'data-input': 'personalSubstitute.targets.0.id' }).props.value).toBe('ou_fresh');
    closeAdvanced(renderer);

    // Clicking migrate right after owner refresh must NOT include config.
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-migrate' }).props.onClick());
    expect(migratePayloads[0]).toEqual({ targetBotAppId: 'cli_target', revision: 'r1' });

    // Receiving a fresh revision after owner refresh must NOT trigger a false conflict alert.
    await act(async () => renderer.update(React.createElement(PersonalSubstituteSettingsEditor, {
      value: { ...initial, revision: 'r2' },
      disabled: false,
      saving: false,
      onSave,
      onMigrationComplete,
    })));
    expect(renderer.root.findAllByProps({ role: 'alert' })).toHaveLength(0);

    // An explicit policy edit before owner refresh is still preserved for migration.
    openAdvanced(renderer);
    act(() => renderer.root.findByProps({ 'data-testid': 'personal-substitute-custom-prompt' }).props.onChange({
      currentTarget: { value: 'Explicit user edit' },
    }));
    await act(async () => {
      await renderer.root.findByProps({ 'data-action': 'refresh-personal-substitute-owner' }).props.onClick();
    });
    closeAdvanced(renderer);
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-migrate' }).props.onClick());
    expect(migratePayloads[1]).toMatchObject({
      targetBotAppId: 'cli_target',
      revision: 'r2',
      config: expect.objectContaining({ customPrompt: 'Explicit user edit' }),
    });
  });

  it('aborts and ignores late migrateLegacy responses when the editor unmounts', async () => {
    let resolveMigration!: (response: Response) => void;
    let capturedSignal: AbortSignal | undefined;
    const migrationPromise = new Promise<Response>(resolve => { resolveMigration = resolve; });
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/settings/personal-substitute/migrate') {
        capturedSignal = init?.signal ?? undefined;
        return migrationPromise;
      }
      return Promise.resolve(bridgeResponse([]));
    }));

    const { renderer, onMigrationComplete } = await mountEditor(value({ legacyOwnerBotAppIds: ['cli_old'] }));
    act(() => {
      void renderer.root.findByProps({ 'data-testid': 'personal-substitute-migrate' }).props.onClick();
    });
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    act(() => renderer.unmount());
    // Remove from activeRenderers cleanup list since already unmounted.
    activeRenderers.splice(activeRenderers.indexOf(renderer), 1);
    expect(capturedSignal?.aborted).toBe(true);

    await act(async () => {
      resolveMigration(Response.json({
        ok: true,
        settings: { personalSubstitute: { enabled: true, targetBotAppId: 'cli_target' } },
      }));
      await migrationPromise;
    });
    expect(onMigrationComplete).not.toHaveBeenCalled();
  });

  it('aborts and drops late migrateLegacy responses when the target Bot changes mid-flight', async () => {
    let resolveMigration!: (response: Response) => void;
    let capturedSignal: AbortSignal | undefined;
    const migrationPromise = new Promise<Response>(resolve => { resolveMigration = resolve; });
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/settings/personal-substitute/migrate') {
        capturedSignal = init?.signal ?? undefined;
        return migrationPromise;
      }
      return Promise.resolve(bridgeResponse([]));
    }));

    const botOptions = [
      { larkAppId: 'cli_a', botName: 'A', cliId: 'claude-code', online: true, legacyReplyAsOwner: false, readOnlySupported: true },
      { larkAppId: 'cli_b', botName: 'B', cliId: 'claude-code', online: true, legacyReplyAsOwner: false, readOnlySupported: true },
    ];
    const { renderer, onSave, onMigrationComplete } = await mountEditor(value({
      targetBotAppId: 'cli_a',
      botOptions,
      legacyOwnerBotAppIds: ['cli_old'],
    }));
    act(() => {
      void renderer.root.findByProps({ 'data-testid': 'personal-substitute-migrate' }).props.onClick();
    });
    expect(capturedSignal?.aborted).toBe(false);

    // Parent updates targetBotAppId to cli_b while cli_a migration is still pending.
    await act(async () => renderer.update(React.createElement(PersonalSubstituteSettingsEditor, {
      value: value({
        targetBotAppId: 'cli_b',
        botOptions,
        legacyOwnerBotAppIds: ['cli_old'],
      }),
      disabled: false,
      saving: false,
      onSave,
      onMigrationComplete,
    })));
    expect(capturedSignal?.aborted).toBe(true);

    await act(async () => {
      resolveMigration(Response.json({
        ok: true,
        settings: { personalSubstitute: { enabled: true, targetBotAppId: 'cli_a' } },
        failedBotAppIds: ['cli_stale_failed'],
      }));
      await migrationPromise;
    });
    expect(onMigrationComplete).not.toHaveBeenCalled();
    expect(renderer.root.findAllByProps({ 'data-testid': 'personal-substitute-migration-partial' })).toHaveLength(0);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-settings' }).props['aria-busy']).toBe(false);
  });

  it('aborts a pending migration when the parent switches Bot despite a local conflict edit', async () => {
    let resolveMigration!: (response: Response) => void;
    let capturedSignal: AbortSignal | undefined;
    const migrationPromise = new Promise<Response>(resolve => { resolveMigration = resolve; });
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/settings/personal-substitute/migrate') {
        capturedSignal = init?.signal ?? undefined;
        return migrationPromise;
      }
      return Promise.resolve(bridgeResponse([]));
    }));

    const botOptions = [
      { larkAppId: 'cli_a', botName: 'A', cliId: 'claude-code', online: true, legacyReplyAsOwner: false, readOnlySupported: true },
      { larkAppId: 'cli_b', botName: 'B', cliId: 'claude-code', online: true, legacyReplyAsOwner: false, readOnlySupported: true },
    ];
    const initial = value({
      revision: 'r1',
      targetBotAppId: 'cli_a',
      botOptions,
      legacyOwnerBotAppIds: ['cli_old'],
    });
    acceptDashboardSettingsSnapshot({ personalSubstitute: initial });
    const { renderer, onSave, onMigrationComplete } = await mountEditor(initial);
    openAdvanced(renderer);
    act(() => renderer.root.findByProps({ 'data-testid': 'personal-substitute-custom-prompt' }).props.onChange({
      currentTarget: { value: 'Local conflict edit' },
    }));

    await act(async () => {
      void renderer.root.findByProps({ 'data-testid': 'personal-substitute-migrate' }).props.onClick();
    });
    expect(capturedSignal?.aborted).toBe(false);

    // Parent switches target to cli_b with a fresh revision while the local edit
    // makes the conflict-preservation branch early-return.
    await act(async () => {
      const incoming = value({
        revision: 'r2',
        targetBotAppId: 'cli_b',
        botOptions,
        legacyOwnerBotAppIds: ['cli_old'],
      });
      // The real parent accepts the snapshot synchronously before React commits it.
      acceptDashboardSettingsSnapshot({ personalSubstitute: incoming });
      renderer.update(React.createElement(PersonalSubstituteSettingsEditor, {
        value: incoming,
        disabled: false,
        saving: false,
        onSave,
        onMigrationComplete,
      }));
    });
    expect(capturedSignal?.aborted).toBe(true);

    await act(async () => {
      resolveMigration(Response.json({
        ok: true,
        settings: { personalSubstitute: { enabled: true, targetBotAppId: 'cli_a' } },
        failedBotAppIds: [],
      }));
      await migrationPromise;
    });
    expect(onMigrationComplete).not.toHaveBeenCalled();
    // The conflicting draft edit is still preserved for the user to resolve.
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-custom-prompt' }).props.value)
      .toBe('Local conflict edit');
  });

  it('keeps a local B migration alive when refreshed parent props still say A', async () => {
    let resolveMigration!: (response: Response) => void;
    const migrationPromise = new Promise<Response>(resolve => { resolveMigration = resolve; });
    let capturedSignal: AbortSignal | undefined;
    let migrationPayload: Record<string, unknown> | undefined;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/settings/personal-substitute/migrate') {
        capturedSignal = init?.signal ?? undefined;
        migrationPayload = JSON.parse(String(init?.body));
        return migrationPromise;
      }
      return Promise.resolve(bridgeResponse([]));
    }));
    const botOptions = [
      { larkAppId: 'cli_a', botName: 'A', cliId: 'claude-code', online: true, legacyReplyAsOwner: false, readOnlySupported: true },
      { larkAppId: 'cli_b', botName: 'B', cliId: 'claude-code', online: true, legacyReplyAsOwner: false, readOnlySupported: true },
    ];
    const initial = value({
      revision: 'r1', targetBotAppId: 'cli_a', botOptions, legacyOwnerBotAppIds: ['cli_old'],
    });
    acceptDashboardSettingsSnapshot({ personalSubstitute: initial });
    const { renderer, onSave, onMigrationComplete } = await mountEditor(initial);
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-target' }).props.onChange({
      currentTarget: { value: 'cli_b' },
    }));
    act(() => { void renderer.root.findByProps({ 'data-testid': 'personal-substitute-migrate' }).props.onClick(); });
    expect(migrationPayload?.targetBotAppId).toBe('cli_b');

    const incoming = value({
      revision: 'r2', targetBotAppId: 'cli_a', botOptions, legacyOwnerBotAppIds: ['cli_old'],
    });
    await act(async () => {
      acceptDashboardSettingsSnapshot({ personalSubstitute: incoming });
      renderer.update(React.createElement(PersonalSubstituteSettingsEditor, {
        value: incoming, disabled: false, saving: false, onSave, onMigrationComplete,
      }));
    });
    await act(async () => {
      resolveMigration(Response.json({
        ok: true,
        settings: { personalSubstitute: { targetBotAppId: 'cli_b', customPrompt: 'completed B' } },
        failedBotAppIds: [],
      }));
      await migrationPromise;
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(capturedSignal?.aborted).toBe(false);
    expect(onMigrationComplete).toHaveBeenCalledTimes(1);
  });

  it('drops a stale migration response before the parent-switch passive effect runs', async () => {
    let resolveMigration!: (response: Response) => void;
    const migrationPromise = new Promise<Response>(resolve => { resolveMigration = resolve; });
    let capturedSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/settings/personal-substitute/migrate') {
        capturedSignal = init?.signal ?? undefined;
        return migrationPromise;
      }
      return Promise.resolve(bridgeResponse([]));
    }));
    const botOptions = [
      { larkAppId: 'cli_a', botName: 'A', cliId: 'claude-code', online: true, legacyReplyAsOwner: false, readOnlySupported: true },
      { larkAppId: 'cli_b', botName: 'B', cliId: 'claude-code', online: true, legacyReplyAsOwner: false, readOnlySupported: true },
    ];
    const initial = value({
      revision: 'r1', targetBotAppId: 'cli_a', botOptions, legacyOwnerBotAppIds: ['cli_old'],
    });
    acceptDashboardSettingsSnapshot({ personalSubstitute: initial });
    const { renderer, onSave, onMigrationComplete } = await mountEditor(initial);
    openAdvanced(renderer);
    act(() => renderer.root.findByProps({ 'data-testid': 'personal-substitute-custom-prompt' }).props.onChange({
      currentTarget: { value: 'Local conflict edit' },
    }));
    act(() => { void renderer.root.findByProps({ 'data-testid': 'personal-substitute-migrate' }).props.onClick(); });
    expect(capturedSignal?.aborted).toBe(false);

    let callbacksBeforeEffect = -1;
    await act(async () => {
      const incoming = value({
        revision: 'r2', targetBotAppId: 'cli_b', botOptions, legacyOwnerBotAppIds: ['cli_old'],
      });
      acceptDashboardSettingsSnapshot({ personalSubstitute: incoming });
      renderer.update(React.createElement(PersonalSubstituteSettingsEditor, {
        value: incoming, disabled: false, saving: false, onSave, onMigrationComplete,
      }));
      resolveMigration(Response.json({
        ok: true,
        settings: { personalSubstitute: { targetBotAppId: 'cli_a', customPrompt: 'stale A' } },
        failedBotAppIds: [],
      }));
      await migrationPromise;
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      callbacksBeforeEffect = onMigrationComplete.mock.calls.length;
    });
    expect(callbacksBeforeEffect).toBe(0);
    expect(capturedSignal?.aborted).toBe(true);
  });
});
