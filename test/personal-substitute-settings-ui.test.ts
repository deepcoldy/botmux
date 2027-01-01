import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PersonalSubstituteSettingsEditor,
  parsePersonalSubstituteSettings,
  personalSubstituteConfigForSave,
  retargetPersonalSubstituteSettings,
  type PersonalSubstituteSettingsValue,
} from '../src/dashboard/web/personal-substitute-settings.js';
import { SettingsPage, parseSettings } from '../src/dashboard/web/settings-page.js';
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
      ownerBangChats: [],
      allowExternal: false,
      targets: [],
      replyMode: 'quote',
      replyFormat: 'post',
      disableControlCard: false,
      ownerDmStreamingCard: true,
      requireMention: true,
      triggerPrefixes: ['/ai', '!ai'],
      groupTriggerPrefixes: ['/ai', '!ai'],
      dmTriggerPrefixes: ['/ai', '!ai'],
      groupRequirePrefix: true,
      dmRequirePrefix: true,
      nativeP2pEnabled: false,
      nativeP2pReactionReceipts: true,
      nativeP2pReactionEmoji: 'Get',
      nativeP2pDoneReactionEmoji: 'DONE',
      trustedSenderOpenIds: [],
      ignoredSenderOpenIds: [],
      ignoreMentionsBetweenTargets: false,
      customPrompt: '',
      ownerSendSignature: DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE,
      readOnlyTools: true,
      botOptions: [],
      defaultOwnerTarget: null,
      legacyOwnerBotAppIds: [],
      revision: undefined,
    });
  });

  it('loads the legacy control-card opt-out and saves both fields from one owner-DM toggle', async () => {
    const legacy = parsePersonalSubstituteSettings({ disableControlCard: true });
    expect(legacy.ownerDmStreamingCard).toBe(false);
    expect(personalSubstituteConfigForSave(legacy)).toMatchObject({
      ownerDmStreamingCard: false,
      disableControlCard: true,
    });
    const { renderer, onSave } = await mountEditor(legacy);
    const toggle = () => renderer.root.findByProps({ 'data-action': 'personal-substitute-owner-dm-streaming-card' });
    expect(toggle().props.checked).toBe(false);
    expect(renderer.root.findAllByProps({ 'data-action': 'personal-substitute-disable-control-card' })).toHaveLength(0);

    act(() => toggle().props.onChange({ currentTarget: { checked: true } }));
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.onClick());
    expect(onSave.mock.calls[0][0]).toMatchObject({ ownerDmStreamingCard: true, disableControlCard: false });
  });

  it('uses the shared AI signature default while preserving an explicitly blank signature', () => {
    expect(parsePersonalSubstituteSettings({}).ownerSendSignature)
      .toBe(DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE);
    const blank = parsePersonalSubstituteSettings({ ownerSendSignature: '' });
    expect(blank.ownerSendSignature).toBe('');
    expect(personalSubstituteConfigForSave(blank).ownerSendSignature).toBe('');
  });

  it('preserves supported policy fields while silently dropping retired config keys', () => {
    const parsed = parseSettings({
      personalSubstitute: {
        enabled: true,
        dmScope: 'inherit',
        ownerCommandEnabled: true,
        ownerCommandChats: ['oc_retired'],
        ownerCommandPrefixes: ['!'],
        targetBotAppId: 'cli_target',
        enableGroup: false,
        enableDm: true,
        chatScope: 'blocklist',
        chats: ['oc_allow'],
        excludedChats: ['oc_block'],
        allowExternal: true,
        targets: [{ openId: 'ou_owner', name: 'Owner' }],
        replyMode: 'quote',
        replyFormat: 'card',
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
        progressReminderSec: 0,
        ownerPresencePauseMinutes: 15,
        explicitPrefixBypassesPresencePause: false,
        pauseCommand: '/owner-pause',
        resumeCommand: '/owner-resume',
        customPrompt: 'Be concise',
        ownerSendSignature: '— owner',
        readOnlyTools: false,
        tieredAccessEnabled: true,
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
      ownerBangChats: [],
      allowExternal: true,
      targets: [{ openId: 'ou_owner', name: 'Owner' }],
      replyMode: 'quote',
      replyFormat: 'card',
      disableControlCard: true,
      ownerDmStreamingCard: false,
      requireMention: false,
      triggerPrefixes: ['/owner'],
      groupTriggerPrefixes: ['/owner'],
      dmTriggerPrefixes: ['/owner'],
      groupRequirePrefix: false,
      dmRequirePrefix: true,
      nativeP2pEnabled: false,
      nativeP2pReactionReceipts: true,
      nativeP2pReactionEmoji: 'Get',
      nativeP2pDoneReactionEmoji: 'DONE',
      trustedSenderOpenIds: ['ou_trusted'],
      ignoredSenderOpenIds: ['ou_ignored'],
      ignoreMentionsBetweenTargets: true,
      customPrompt: 'Be concise',
      ownerSendSignature: '— owner',
      readOnlyTools: false,
    });
  });

  it('sends an explicit null target and preserves default trigger prefixes', () => {
    const config = personalSubstituteConfigForSave(parsePersonalSubstituteSettings({}));
    expect(config.targetBotAppId).toBeNull();
    expect(config.triggerPrefixes).toEqual(['/ai', '!ai']);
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

  it('shows a unique read-only bridge alongside platform sending and clears an override when following outbound', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => String(input).includes('platform-status')
      ? platformResponse({ readGroupAsUserSupported: true, readP2pAsUserSupported: true })
      : bridgeResponse([{ pluginId: 'reader', ready: true, authenticated: true, capabilities: ['status', 'inbound'] }])));
    const { renderer, onSave } = await mountEditor(value({
      enabled: true, enableDm: true, transport: 'platform', inboundTransport: 'auto',
      targets: [{ unionId: 'on_owner', openId: 'ou_owner' }],
    }));
    const field = () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-inbound' });
    expect(field().props.value).toBe('auto');
    expect(field().findByProps({ value: 'platform' }).props.disabled).toBe(true);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-bridge' }).props['data-bridge-state']).toBe('ready');
    for (const value of ['plugin', '']) {
      await act(async () => field().props.onChange({ currentTarget: { value } }));
      const save = renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' });
      expect(save.props.disabled).toBeFalsy();
      await act(async () => save.props.onClick());
      expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({
        transport: 'platform', inboundTransport: value || null, enableDm: true,
      }));
    }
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
    // Automatic follow appears once, inside the advanced reply section.
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-main-grid' })
      .findAllByProps({ 'data-testid': 'personal-substitute-owner-follow' })).toHaveLength(0);
    openAdvanced(renderer);
    const reply = renderer.root.findByProps({ 'data-group': 'reply' });
    expect(reply.findByProps({ 'data-testid': 'personal-substitute-owner-follow' }).props['data-enabled']).toBe(false);
    expect(reply.findByProps({ 'data-testid': 'personal-substitute-follow-open' }).props.href).toContain('section=oncall-owner-group-follow');
    closeAdvanced(renderer);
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
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/settings/personal-substitute/private-bot-p2p-status')) {
        return Response.json({ ok: true, ready: false, state: 'missing', requiredScopes: [], grantedScopes: [], missingScopes: [] });
      }
      return platformResponse({ userAuthorizedSendAsUser: false, larkUserScopesError: 'scope_unavailable' });
    });
    vi.stubGlobal('fetch', fetcher);
    const { renderer, onSave } = await mountEditor(value({
      enabled: true, transport: 'platform', targets: [{ unionId: 'on_owner', openId: 'ou_owner' }],
    }));
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-platform' }).props['data-platform-state']).toBe('degraded');
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.disabled).toBe(true);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-validation' }).props['data-validation']).toBe('platformAuthorization');
    expect(renderer.root.findByProps({
      'data-testid': 'personal-substitute-native-p2p-platform-unauthorized',
    })).toBeTruthy();
    const authorize = renderer.root.findByProps({ 'data-testid': 'personal-substitute-platform-authorize' });
    expect(authorize.props.href).toBe('https://platform.example/credentials?scope=im%3Amessage.send_as_user');
    expect(authorize.props.rel).toBe('noopener noreferrer');
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.onClick());
    expect(onSave).not.toHaveBeenCalled();
    expect(fetcher.mock.calls.every(call => {
      const url = String(call[0]);
      return url.startsWith('/api/settings/personal-substitute/platform-status')
        || url.startsWith('/api/settings/personal-substitute/private-bot-p2p-status');
    })).toBe(true);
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

  it.each([
    {
      label: 'unbound',
      patch: { bound: false, sendAsUserSupported: false, userAuthorizedSendAsUser: false, reason: 'unbound' },
      validation: 'platformUnavailable',
    },
    {
      label: 'missing the machine token',
      patch: { bound: true, sendAsUserSupported: false, userAuthorizedSendAsUser: false, reason: 'missing_machine_token' },
      validation: 'platformUnavailable',
    },
    {
      label: 'send_as_user unsupported',
      patch: { sendAsUserSupported: false, userAuthorizedSendAsUser: false },
      validation: 'platformUnsupported',
    },
  ])('offers an explicit Bot-identity group-reply route when the platform is $label', async ({ patch, validation }) => {
    vi.stubGlobal('fetch', vi.fn(async () => platformResponse(patch)));
    const { renderer, onSave } = await mountEditor(value({
      enabled: true, enableDm: false, transport: 'platform', targets: [{ unionId: 'on_owner', openId: 'ou_owner' }],
    }));

    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-group-reply-fallback' })).toBeTruthy();
    const open = renderer.root.findByProps({ 'data-testid': 'personal-substitute-group-reply-fallback-open' });
    expect(open.props.href).toBe('#/bot-defaults?bot=cli_target&section=substitute');
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-validation' }).props['data-validation']).toBe(validation);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-transport-platform' }).props.checked).toBe(true);
    expect(renderer.root.findByProps({ 'data-action': 'toggle-personal-substitute' }).props.checked).toBe(true);
    expect(onSave).not.toHaveBeenCalled();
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
    expect(renderer.root.findAllByProps({ 'data-testid': 'personal-substitute-group-reply-fallback' })).toHaveLength(0);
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
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/settings/personal-substitute/private-bot-p2p-status')) {
        return Response.json({ ok: true, ready: false, state: 'missing', requiredScopes: [], grantedScopes: [], missingScopes: [] });
      }
      if (url.startsWith('/api/settings/personal-substitute/platform-status')) {
        attempts += 1;
        return platformResponse({ userAuthorizedSendAsUser: attempts >= 4 });
      }
      return bridgeResponse([]);
    });
    vi.stubGlobal('fetch', fetcher);
    const windowListeners = new Map<string, () => void>();
    const documentListeners = new Map<string, () => void>();
    const removeWindowListener = vi.fn((event: string) => { windowListeners.delete(event); });
    const removeDocumentListener = vi.fn((event: string) => { documentListeners.delete(event); });
    vi.stubGlobal('window', {
      confirm: vi.fn(() => true),
      addEventListener: vi.fn((event: string, listener: () => void) => { windowListeners.set(event, listener); }),
      removeEventListener: removeWindowListener,
    });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: vi.fn((event: string, listener: () => void) => { documentListeners.set(event, listener); }),
      removeEventListener: removeDocumentListener,
    });
    const { renderer, onSave } = await mountEditor(value({
      enabled: false, transport: 'platform', targets: [{ unionId: 'on_owner', openId: 'ou_owner' }],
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
      enabled: true, enableDm: false, transport: 'platform', targetBotAppId: 'cli_a', targets: [{ unionId: 'on_owner', openId: 'ou_owner' }], botOptions,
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
    const summary = () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-advanced-summary' }).children.join(' ');
    const originalSummary = summary();

    openAdvanced(renderer);
    act(() => renderer.root.findByProps({ 'data-testid': 'personal-substitute-reply-mode' }).props.onChange({ currentTarget: { value: 'thread' } }));
    expect(summary()).not.toBe(originalSummary);
    act(() => renderer.root.findByProps({ 'data-testid': 'personal-substitute-custom-prompt' }).props.onChange({ currentTarget: { value: 'Advanced draft' } }));
    const preventDefault = vi.fn();
    act(() => dialog().props.onCancel({ preventDefault }));
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(dialog().props['data-state']).toBe('closed');

    openAdvanced(renderer);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-reply-mode' }).props.value).toBe('thread');
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-custom-prompt' }).props.value).toBe('Advanced draft');
    closeAdvanced(renderer);
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.onClick());
    expect(onSave.mock.calls[0][0]).toMatchObject({ replyMode: 'thread', customPrompt: 'Advanced draft' });
  });

  it('renders four layout rows and only the two supported advanced groups', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([])));
    const { renderer } = await mountEditor(value());
    const main = renderer.root.findByProps({ 'data-testid': 'personal-substitute-main-grid' });
    expect(main.findAll(node => node.type === 'fieldset' && node.parent === main)
      .map(node => node.props['data-group'])).toEqual(['target', 'group', 'dm', 'core', 'advanced']);
    expect(renderer.root.findByProps({ 'data-column': 'target' })).toBeTruthy();
    expect(renderer.root.findByProps({ 'data-column': 'transport' })).toBeTruthy();
    expect(renderer.root.findByProps({ 'data-column': 'reply-style' })).toBeTruthy();
    expect(renderer.root.findByProps({ 'data-column': 'active-hours' })).toBeTruthy();
    const dialog = renderer.root.findByType('dialog');
    expect(dialog.props['data-state']).toBe('closed');
    expect(dialog.findAllByType('fieldset').map(node => node.props['data-group'])).toEqual(['identities', 'reply']);
    for (const testId of [
      'personal-substitute-dm-scope', 'personal-substitute-ownerCommandChats',
      'personal-substitute-ownerCommandPrefixes', 'personal-substitute-chat-scope',
      'personal-substitute-chats', 'personal-substitute-excludedChats',
      'personal-substitute-alwaysOnChats', 'personal-substitute-keywords',
      'personal-substitute-progress-reminder', 'personal-substitute-duty-until',
      'personal-substitute-presence', 'personal-substitute-pause-command',
      'personal-substitute-resume-command',
    ]) expect(renderer.root.findAllByProps({ 'data-testid': testId })).toHaveLength(0);
    for (const action of [
      'personal-substitute-topic-groups', 'personal-substitute-topic-active',
      'personal-substitute-owner-commands', 'personal-substitute-duty-enabled',
      'personal-substitute-duty-mention-bypass', 'personal-substitute-duty-dm-bypass',
      'personal-substitute-presence-prefix-bypass',
    ]) expect(renderer.root.findAllByProps({ 'data-action': action })).toHaveLength(0);
  });

  it('silently ignores residual retired keys without legacy notices or save output', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => platformResponse()));
    const { renderer, onSave } = await mountEditor(value({
      enabled: false, transport: 'platform', dmScope: 'owner_self_only',
      ownerCommandEnabled: true, ownerCommandChats: ['oc_retired'], ownerCommandPrefixes: ['!'],
      topicGroups: false, topicActiveSessionTrigger: false,
      dutyMode: { enabled: true, until: 1_800_000_000_000, allowMentionWithoutPrefix: false, allowDmWithoutPrefix: true },
      ownerPresencePauseMinutes: 15, explicitPrefixBypassesPresencePause: false,
      pauseCommand: '/owner-pause', resumeCommand: '/owner-resume',
      keywords: ['urgent'], progressReminderSec: 30,
      chatScope: 'blocklist', chats: ['oc_allow'], excludedChats: ['oc_block'], alwaysOnChats: ['oc_always'],
    }));
    openAdvanced(renderer);
    for (const testId of [
      'personal-substitute-owner-commands-legacy', 'personal-substitute-owner-commands-disable',
      'personal-substitute-dm-legacy-scope', 'personal-substitute-dm-reset-default',
      'personal-substitute-chat-scope', 'personal-substitute-chats',
      'personal-substitute-excludedChats', 'personal-substitute-alwaysOnChats',
      'personal-substitute-keywords', 'personal-substitute-progress-reminder',
      'personal-substitute-duty-until', 'personal-substitute-presence',
      'personal-substitute-pause-command', 'personal-substitute-resume-command',
    ]) expect(renderer.root.findAllByProps({ 'data-testid': testId })).toHaveLength(0);
    act(() => renderer.root.findByProps({ 'data-testid': 'personal-substitute-signature' }).props.onChange({
      currentTarget: { value: 'Unrelated draft' },
    }));
    closeAdvanced(renderer);
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.onClick());
    const config = onSave.mock.calls[0][0];
    for (const key of [
      'dmScope', 'ownerCommandEnabled', 'ownerCommandChats', 'ownerCommandPrefixes',
      'topicGroups', 'topicActiveSessionTrigger', 'dutyMode', 'ownerPresencePauseMinutes',
      'explicitPrefixBypassesPresencePause', 'pauseCommand', 'resumeCommand', 'keywords',
      'progressReminderSec', 'chatScope', 'chats', 'excludedChats', 'alwaysOnChats',
    ]) expect(config).not.toHaveProperty(key);
  });

  it('does not revive a discarded sender edit when reset is followed by a late resolution', async () => {
    let completeLate!: (response: Response) => void;
    const late = new Promise<Response>(resolve => { completeLate = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/substitute-targets/resolve')) {
        const target = JSON.parse(String(init?.body)).target;
        if (target.name === 'Late Person') return late;
        return Response.json({ ok: true, resolution: {
          input: target.openId, ok: true, openId: target.openId, name: 'Existing sender',
        } });
      }
      return bridgeResponse([]);
    }));
    const { renderer, onSave } = await mountEditor(value({
      enabled: false, trustedSenderOpenIds: ['ou_keep'],
    }));
    openAdvanced(renderer);
    const input = () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-trustedSenderOpenIds-input' });
    act(() => input().props.onChange({ currentTarget: { value: 'ou_dirty' } }));
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-trustedSenderOpenIds-add' }).props.onClick());
    act(() => input().props.onChange({ currentTarget: { value: 'Late Person' } }));
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-trustedSenderOpenIds-add' }).props.onClick());
    closeAdvanced(renderer);

    act(() => renderer.root.findByProps({ 'data-action': 'reset-personal-substitute' }).props.onClick());
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props['data-save-state']).toBe('saved');
    await act(async () => {
      completeLate(Response.json({ ok: true, resolution: {
        input: 'Late Person', ok: true, openId: 'ou_late', name: 'Late Person',
      } }));
      await late;
    });

    openAdvanced(renderer);
    expect(renderer.root.findAllByProps({ 'data-testid': 'personal-substitute-trustedSenderOpenIds-chip-ou_late' })).toHaveLength(0);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-trustedSenderOpenIds-chip-ou_keep' })).toBeTruthy();
    expect(input().props.value).toBe('');
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props['data-save-state']).toBe('saved');
    expect(onSave).not.toHaveBeenCalled();
  });

  it('preserves an explicit empty prefix list while still defaulting a missing field', () => {
    expect(parsePersonalSubstituteSettings({ triggerPrefixes: [] }).triggerPrefixes).toEqual([]);
    expect(parsePersonalSubstituteSettings({}).triggerPrefixes).toEqual(['/ai', '!ai']);
    expect(personalSubstituteConfigForSave(
      parsePersonalSubstituteSettings({ triggerPrefixes: [] }),
    ).triggerPrefixes).toEqual([]);
  });

  it('saves explicit empty scene prefixes and dims the prefix toggles without losing preferences', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([])));
    const { renderer, onSave } = await mountEditor(value({
      enabled: true,
      targets: [{ openId: 'ou_owner' }],
    }));
    const groupPrefixInput = renderer.root.findByProps({ 'data-testid': 'personal-substitute-groupTriggerPrefixes' });
    const dmPrefixInput = renderer.root.findByProps({ 'data-testid': 'personal-substitute-dmTriggerPrefixes' });
    expect(groupPrefixInput.props.value).toBe('/ai\n!ai');
    expect(dmPrefixInput.props.value).toBe('/ai\n!ai');

    act(() => groupPrefixInput.props.onChange({ currentTarget: { value: '' } }));
    act(() => dmPrefixInput.props.onChange({ currentTarget: { value: '' } }));

    const save = renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' });
    expect(save.props.disabled).toBe(false);
    await act(async () => save.props.onClick());
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0][0]).toMatchObject({
      groupTriggerPrefixes: [],
      dmTriggerPrefixes: [],
      groupRequirePrefix: true,
      dmRequirePrefix: true,
    });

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
    act(() => groupPrefixInput.props.onChange({ currentTarget: { value: '/ai' } }));
    act(() => dmPrefixInput.props.onChange({ currentTarget: { value: '/ai' } }));
    expect(groupInput.props.checked).toBe(true);
    expect(groupInput.props.disabled).toBe(false);
    expect(dmInput.props.checked).toBe(true);
    expect(dmInput.props.disabled).toBe(false);
    expect(groupInput.parent.findAllByType('small')).toHaveLength(0);

    // Relaxing the Bot-WS preference exposes the native-group fail-closed hint;
    // restoring the requirement hides it again without changing the saved shape.
    act(() => groupInput.props.onChange({ currentTarget: { checked: false } }));
    expect(groupInput.parent.findAllByType('small')).toHaveLength(1);
    act(() => groupInput.props.onChange({ currentTarget: { checked: true } }));
    expect(groupInput.parent.findAllByType('small')).toHaveLength(0);

    await act(async () => save.props.onClick());
    expect(onSave.mock.calls[1][0]).toMatchObject({
      groupTriggerPrefixes: ['/ai'], dmTriggerPrefixes: ['/ai'],
    });
  });

  it.each([
    { label: 'native groups on the default inbound', patch: {}, locked: false },
    { label: 'native groups beside the plugin', patch: { inboundTransport: 'auto' }, locked: false },
    { label: 'plugin-only groups', patch: { inboundTransport: 'plugin' }, locked: true },
  ])('lets the mention switch follow the saved choice: $label', async ({ patch, locked }) => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => String(url).includes('platform-status')
      ? platformResponse() : bridgeResponse([])));
    const { renderer, onSave } = await mountEditor(value({
      enabled: true, targetBotAppId: 'cli_self', transport: 'platform', enableGroup: true,
      groupTriggerPrefixes: ['/bot'], groupRequirePrefix: false, requireMention: false,
      targets: [{ openId: 'ou_owner', unionId: 'on_owner' }], ...patch,
    }));
    const mention = () => renderer.root.findByProps({ 'data-action': 'personal-substitute-require-mention' });
    expect(mention().props).toMatchObject({ disabled: locked, checked: locked });
    if (locked) return;
    act(() => mention().props.onChange({ currentTarget: { checked: true } }));
    expect(mention().props.checked).toBe(true);
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.onClick());
    expect(onSave.mock.calls.at(-1)![0]).toMatchObject({ requireMention: true });
  });

  it('requires a fixed echo marker for bare plugin DMs in both the editor and strict configuration', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => String(url).includes('platform-status')
      ? platformResponse() : bridgeResponse([])));
    const current = { enabled: true, targetBotAppId: 'cli_self', transport: 'platform', inboundTransport: 'plugin',
      enableDm: true, dmTriggerPrefixes: [], ownerSendSignature: '',
      requireMention: false, groupRequirePrefix: false, targets: [{ openId: 'ou_owner', unionId: 'on_owner' }] };
    const { renderer } = await mountEditor(value(current));
    const field = (key: string) => renderer.root.findByProps({ 'data-testid': 'personal-substitute-' + key }).props;
    for (const ownerSendSignature of ['', '{{model}}', 'line\u2028break', 'line\u2029break']) {
      act(() => field('signature').onChange({ currentTarget: { value: ownerSendSignature } }));
      expect(field('save').disabled).toBe(true);
      expect(field('validation')['data-validation']).toBe('pluginError');
      expect(() => normalizePersonalSubstituteConfig({ ...current, ownerSendSignature }, { strict: true }))
        .toThrow('personalSubstitute_self_chat_signature_required');
    }
    const mention = renderer.root.findByProps({ 'data-action': 'personal-substitute-require-mention' });
    expect(mention.props).toMatchObject({ disabled: true, checked: true });
    act(() => field('signature').onChange({ currentTarget: { value: 'Automated reply' } }));
    expect(field('save').disabled).toBe(false);
    expect(normalizePersonalSubstituteConfig({ ...current, ownerSendSignature: 'Automated reply' }, { strict: true }))
      .toMatchObject({ dmTriggerPrefixes: [] });
    act(() => renderer.root.findByProps({ 'data-action': 'personal-substitute-allow-external' })
      .props.onChange({ currentTarget: { checked: true } }));
    expect(field('save').disabled).toBe(true);
    expect(() => normalizePersonalSubstituteConfig({ ...current, allowExternal: true }, { strict: true }))
      .toThrow('personalSubstitute_unprefixed_internal_required');
  });

  it('auto-expands native platform settings with independent P2P and group readiness', async () => {
    const requiredScopes = [
      'im:chat:read', 'im:message.p2p_msg:get_as_user', 'im:message.reactions:write_only',
    ];
    const groupRequiredScopes = [
      'im:chat:read', 'im:message.group_msg:get_as_user', 'im:message.reactions:write_only',
    ];
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/settings/personal-substitute/private-bot-p2p-status')) {
        return Response.json({
          ok: true, state: 'ready', ready: true,
          requiredScopes, grantedScopes: requiredScopes, missingScopes: [],
          group: {
            state: 'ready', ready: true, requiredScopes: groupRequiredScopes,
            grantedScopes: groupRequiredScopes, missingScopes: [],
          },
        });
      }
      if (url.startsWith('/api/settings/personal-substitute/platform-status')) return platformResponse();
      return bridgeResponse([]);
    });
    vi.stubGlobal('fetch', fetcher);
    const { renderer, onSave } = await mountEditor(value({
      enabled: true, transport: 'platform', nativeP2pEnabled: false, enableDm: true,
      targets: [{ openId: 'ou_owner', unionId: 'on_owner' }],
    }));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

    expect(renderer.root.findAllByProps({ 'data-action': 'personal-substitute-native-p2p' })).toHaveLength(0);
    expect(renderer.root.findByProps({ 'data-action': 'personal-substitute-enable-dm' }).props.checked).toBe(true);
    const status = renderer.root.findByProps({ 'data-testid': 'personal-substitute-native-p2p-status' });
    expect(status.props['data-native-p2p-state']).toBe('ready');
    const scopes = status.findAll(node => typeof node.props['data-scope'] === 'string');
    expect(scopes.map(node => node.props['data-scope'])).toEqual(requiredScopes);
    expect(scopes).toHaveLength(3);
    expect(scopes.some(node => node.props['data-scope'] === 'im:message.send_as_user')).toBe(false);
    const groupStatus = renderer.root.findByProps({ 'data-testid': 'personal-substitute-native-group-status' });
    expect(groupStatus.props['data-native-group-state']).toBe('ready');
    expect(groupStatus.findAll(node => typeof node.props['data-scope'] === 'string')
      .map(node => node.props['data-scope'])).toEqual(groupRequiredScopes);
    expect(groupStatus.findAll(node => typeof node.props['data-scope'] === 'string')).toHaveLength(3);

    act(() => renderer.root.findByProps({ 'data-testid': 'personal-substitute-native-p2p-emoji' })
      .props.onChange({ currentTarget: { value: 'THUMBSUP' } }));
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.onClick());
    // The historical field round-trips without becoming platform activation authority.
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      enabled: true, transport: 'platform', enableDm: true, nativeP2pEnabled: false,
    }));
  });

  it('keeps a legacy three-scope P2P grant ready while offering the missing group grant', async () => {
    const p2pScopes = ['im:chat:read', 'im:message.p2p_msg:get_as_user', 'im:message.reactions:write_only'];
    const groupScopes = ['im:chat:read', 'im:message.group_msg:get_as_user', 'im:message.reactions:write_only'];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/settings/personal-substitute/private-bot-p2p-status')) {
        return Response.json({
          ok: true, state: 'ready', ready: true,
          requiredScopes: p2pScopes, grantedScopes: p2pScopes, missingScopes: [],
          group: {
            state: 'missing', ready: false, requiredScopes: groupScopes,
            grantedScopes: ['im:chat:read', 'im:message.reactions:write_only'],
            missingScopes: ['im:message.group_msg:get_as_user'],
          },
        });
      }
      if (url.startsWith('/api/settings/personal-substitute/platform-status')) return platformResponse();
      return bridgeResponse([]);
    }));
    const { renderer } = await mountEditor(value({
      enabled: true, transport: 'platform', enableDm: true, enableGroup: true,
      targets: [{ openId: 'ou_owner', unionId: 'on_owner' }],
    }));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-native-p2p-status' })
      .props['data-native-p2p-state']).toBe('ready');
    const group = renderer.root.findByProps({ 'data-testid': 'personal-substitute-native-group-status' });
    expect(group.props['data-native-group-state']).toBe('missing');
    expect(group.findAllByProps({ 'data-scope': 'im:message.group_msg:get_as_user' })[0]!.props.className)
      .toBe('is-unavailable');

    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'personal-substitute-enable-group' })
        .props.onChange({ currentTarget: { checked: false } });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(renderer.root.findAllByProps({ 'data-testid': 'personal-substitute-native-group-status' })).toHaveLength(0);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-native-p2p-status' })
      .props['data-native-p2p-state']).toBe('ready');
  });

  it('shows group readiness without requiring an active or granted P2P reader', async () => {
    const p2pScopes = ['im:chat:read', 'im:message.p2p_msg:get_as_user', 'im:message.reactions:write_only'];
    const groupScopes = ['im:chat:read', 'im:message.group_msg:get_as_user', 'im:message.reactions:write_only'];
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/settings/personal-substitute/private-bot-p2p-status')) {
        return Response.json({
          ok: true, state: 'missing', ready: false,
          requiredScopes: p2pScopes, grantedScopes: ['im:chat:read', 'im:message.reactions:write_only'],
          missingScopes: ['im:message.p2p_msg:get_as_user'],
          group: { state: 'ready', ready: true, requiredScopes: groupScopes, grantedScopes: groupScopes, missingScopes: [] },
        });
      }
      if (url.startsWith('/api/settings/personal-substitute/platform-status')) return platformResponse();
      return bridgeResponse([]);
    });
    vi.stubGlobal('fetch', fetcher);
    const { renderer } = await mountEditor(value({
      enabled: true, transport: 'platform', enableDm: false, enableGroup: true,
      targets: [{ openId: 'ou_owner', unionId: 'on_owner' }],
    }));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

    expect(renderer.root.findAllByProps({ 'data-testid': 'personal-substitute-native-p2p-status' })).toHaveLength(0);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-native-group-status' })
      .props['data-native-group-state']).toBe('ready');
    expect(fetcher.mock.calls.some(([url]) => String(url)
      .startsWith('/api/settings/personal-substitute/private-bot-p2p-status'))).toBe(true);
  });

  it.each([
    { label: 'disabled substitute', overrides: { enabled: false, transport: 'platform' } },
    { label: 'plugin transport', overrides: { enabled: true, transport: 'plugin', nativeP2pEnabled: true } },
    { label: 'disabled group scene', overrides: { enabled: true, transport: 'platform', enableGroup: false } },
    { label: 'owner without a saved Open ID', overrides: { enabled: true, transport: 'platform', targets: [{ unionId: 'on_owner' }] } },
  ])('hides native group OAuth for $label', async ({ overrides }) => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/settings/personal-substitute/platform-status')) return platformResponse();
      if (url.startsWith('/api/settings/personal-substitute/private-bot-p2p-status')) {
        return Response.json({ ok: true, state: 'ready', ready: true, requiredScopes: [], grantedScopes: [], missingScopes: [] });
      }
      return bridgeResponse([]);
    }));
    const { renderer } = await mountEditor(value({
      targets: [{ openId: 'ou_owner', unionId: 'on_owner' }], ...overrides,
    }));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(renderer.root.findAllByProps({ 'data-testid': 'personal-substitute-native-group-status' })).toHaveLength(0);
  });

  it.each([
    { saved: 'plugin' as const, next: 'platform' as const, scopeCount: 4 },
    { saved: 'platform' as const, next: 'plugin' as const, scopeCount: 3 },
  ])('requires saving an unsaved $saved → $next transport change before native OAuth', async testCase => {
    const requiredScopes = [
      'im:chat:read', 'im:message.p2p_msg:get_as_user', 'im:message.reactions:write_only',
    ];
    if (testCase.saved === 'plugin') requiredScopes.splice(2, 0, 'im:message.send_as_user');
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/settings/personal-substitute/private-bot-p2p-authorize') {
        return Response.json({ ok: true, authUrl: 'https://platform.example/authorize?state=should-not-open' });
      }
      if (url.startsWith('/api/settings/personal-substitute/private-bot-p2p-status')) {
        return Response.json({
          ok: true, state: 'ready', ready: true,
          requiredScopes, grantedScopes: requiredScopes, missingScopes: [],
        });
      }
      if (url.startsWith('/api/settings/personal-substitute/platform-status')) return platformResponse();
      return bridgeResponse([]);
    });
    vi.stubGlobal('fetch', fetcher);
    const { renderer } = await mountEditor(value({
      enabled: true, transport: testCase.saved, nativeP2pEnabled: true, enableDm: true,
      targets: [{ openId: 'ou_owner', unionId: 'on_owner' }],
    }));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    const status = () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-native-p2p-status' });
    expect(status().props['data-native-p2p-state']).toBe('ready');
    expect(status().findAll(node => typeof node.props['data-scope'] === 'string')).toHaveLength(testCase.scopeCount);

    act(() => renderer.root.findByProps({ 'data-testid': `personal-substitute-transport-${testCase.next}` })
      .props.onChange({ currentTarget: { checked: true } }));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    const authorize = renderer.root.findByProps({ 'data-testid': 'personal-substitute-native-p2p-authorize' });
    expect(authorize.props.disabled).toBe(true);
    expect(status().props['data-native-p2p-state']).toBe('idle');
    expect(status().findAll(node => typeof node.props['data-scope'] === 'string')).toHaveLength(0);
    expect(renderer.root.findAllByProps({ 'data-testid': 'personal-substitute-native-group-status' })).toHaveLength(0);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-native-p2p-save-required' })).toBeTruthy();
    await act(async () => authorize.props.onClick());
    expect(fetcher.mock.calls.filter(([url]) => String(url)
      === '/api/settings/personal-substitute/private-bot-p2p-authorize')).toHaveLength(0);
  });

  it('turns native P2P off when DM replies are disabled', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([])));
    const { renderer, onSave } = await mountEditor(value({
      enabled: true,
      targets: [{ openId: 'ou_owner' }],
      enableDm: true,
      nativeP2pEnabled: true,
    }));
    const nativeToggle = renderer.root.findByProps({ 'data-action': 'personal-substitute-native-p2p' });
    expect(nativeToggle.props.checked).toBe(true);
    const dmToggle = renderer.root.findByProps({ 'data-action': 'personal-substitute-enable-dm' });
    act(() => dmToggle.props.onChange({ currentTarget: { checked: false } }));
    const save = renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' });
    await act(async () => save.props.onClick());
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      enableDm: false,
      nativeP2pEnabled: false,
    }));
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
    const prefixInput = renderer.root.findByProps({ 'data-testid': 'personal-substitute-groupTriggerPrefixes' });
    act(() => prefixInput.props.onChange({ currentTarget: { value: raw } }));

    const save = renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' });
    expect(save.props.disabled).toBe(true);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-validation' }).props['data-validation'])
      .toBe('commands');
    await act(async () => save.props.onClick());
    expect(onSave).not.toHaveBeenCalled();
  });

  it('limits the advanced summary to reply styles and identity targets', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([])));
    const { renderer } = await mountEditor(value({
      replyMode: 'thread',
      dmReplyMode: 'plain',
      targets: [{ openId: 'ou_owner' }, { unionId: 'on_second' }],
    }));
    const summary = renderer.root.findByProps({ 'data-testid': 'personal-substitute-advanced-summary' }).children.join(' ');
    const translate = createDashboardTranslator('zh');
    expect(summary).toContain(translate('settings.personalSubstituteReplyModeThread'));
    expect(summary).toContain(translate('settings.personalSubstituteDmPlain'));
    expect(summary).toContain('2');
    expect(summary).not.toContain('/ai');
  });

  it.each(['off', 'guarded', 'readonly'] as const)('shows exactly one $mode target-Bot policy with a security deep link while advanced is mounted', async mode => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([])));
    const { renderer } = await mountEditor(value({
      targets: [{ openId: 'ou_owner' }],
      botOptions: [{ larkAppId: 'cli_target', cliId: 'claude-code', readOnlySupported: true,
        guestToolPolicy: { mode, source: 'configured' } }],
    }));
    openAdvanced(renderer);
    const summaries = renderer.root.findAllByProps({ 'data-testid': 'personal-substitute-guest-policy' });
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.props['data-policy']).toBe(mode);
    expect(renderer.root.findAllByProps({ 'data-testid': 'personal-substitute-policy-capability' }))
      .toHaveLength(mode === 'readonly' ? 1 : 0);
    expect(renderer.root.findAllByProps({ 'data-action': 'personal-substitute-read-only' })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ 'data-testid': 'personal-substitute-guest-policy-open' })).toHaveLength(1);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-guest-policy-open' }).props.href)
      .toBe('#/bot-defaults?bot=cli_target&tab=security&section=guest-tool-policy');
  });

  it('keeps the inherited readonly policy stable and allows enabling DM replies', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([])));
    vi.stubGlobal('window', { confirm: vi.fn(() => true), addEventListener() {}, removeEventListener() {} });
    const { renderer, onSave } = await mountEditor(value({
      enabled: true,
      enableDm: false,
      targets: [{ openId: 'ou_owner' }],
      botOptions: [{ larkAppId: 'cli_target', cliId: 'claude-code', readOnlySupported: true,
        guestToolPolicy: { mode: 'readonly', source: 'legacy-substitute' } }],
    }));
    const summary = () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-guest-policy' });
    expect(summary().props['data-policy']).toBe('readonly');
    act(() => renderer.root.findByProps({ 'data-action': 'personal-substitute-enable-dm' }).props.onChange({
      currentTarget: { checked: true },
    }));
    expect(summary().props['data-policy']).toBe('readonly');
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-validation' }).props['data-validation']).toBe('valid');
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.onClick());
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ enableDm: true, confirmAccessExpansion: true }));
  });

  it('uses the legacy default-DM runtime projection for policy display and readonly support validation', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([])));
    const { renderer } = await mountEditor(value({
      enabled: true, enableDm: true, readOnlyTools: false,
      targets: [{ openId: 'ou_owner' }],
      botOptions: [{ larkAppId: 'cli_target', cliId: 'claude-code', readOnlySupported: false,
        guestToolPolicy: { mode: 'readonly', source: 'legacy-substitute' } }],
    }));
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-guest-policy' }).props['data-policy'])
      .toBe('readonly');
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-validation' }).props['data-validation'])
      .toBe('readOnly');
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.disabled).toBe(true);
  });

  it('requires informed confirmation before enabling an explicit off target', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([])));
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal('window', { confirm, addEventListener() {}, removeEventListener() {} });
    const { renderer, onSave } = await mountEditor(value({
      enabled: false, targets: [{ openId: 'ou_owner' }],
      botOptions: [{ larkAppId: 'cli_target', cliId: 'claude-code', readOnlySupported: true,
        guestToolPolicy: { mode: 'off', source: 'configured' } }],
    }));
    act(() => renderer.root.findByProps({ 'data-action': 'toggle-personal-substitute' }).props.onChange({ currentTarget: { checked: true } }));
    const save = () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.onClick();
    act(save);
    expect(onSave).not.toHaveBeenCalled();
    expect(confirm.mock.calls[0][0]).toContain(createDashboardTranslator('zh')('settings.personalSubstituteConfirmExpansion'));
    act(save);
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ confirmAccessExpansion: true }));
    expect(onSave.mock.calls[0][0]).not.toHaveProperty('tieredAccessEnabled');
  });

  it('allows unrelated saves with a legacy readonly file sandbox and an explicit readonly Bot policy', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([])));
    const { renderer, onSave } = await mountEditor(value({
      enabled: true, targets: [{ openId: 'ou_owner' }],
      botOptions: [{ larkAppId: 'cli_target', cliId: 'claude-code', sandbox: 'readonly',
        readOnlySupported: true, guestToolPolicy: { mode: 'readonly', source: 'configured' } }],
    }));
    act(() => renderer.root.findByProps({ 'data-testid': 'personal-substitute-signature' }).props.onChange({ currentTarget: { value: '— owner' } }));
    const save = renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' });
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-validation' }).props['data-validation']).toBe('valid');
    expect(save.props.disabled).toBe(false);
    await act(async () => save.props.onClick());
    expect(onSave).toHaveBeenCalledOnce();
  });

  it.each([true, false])('saves a target whose Bot asks for approval when its CLI can be guarded (%s)', async supported => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([])));
    const { renderer, onSave } = await mountEditor(value({
      enabled: true, targets: [{ openId: 'ou_owner' }],
      botOptions: [{ larkAppId: 'cli_target', cliId: 'codex', readOnlySupported: false, guestGuardSupported: supported,
        guestToolPolicy: { mode: 'guarded', source: 'configured' } }],
    }));
    act(() => renderer.root.findByProps({ 'data-testid': 'personal-substitute-signature' }).props.onChange({ currentTarget: { value: '— owner' } }));
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-validation' }).props['data-validation'])
      .toBe(supported ? 'valid' : 'guestGuard');
    const save = renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' });
    expect(save.props.disabled).toBe(!supported);
    if (supported) await act(async () => save.props.onClick());
    expect(onSave).toHaveBeenCalledTimes(supported ? 1 : 0);
  });

  it('localizes access-expansion settings save failures in both supported languages', () => {
    const key = 'settings.saveError.personalSubstitute_confirm_access_expansion';
    const zh = createDashboardTranslator('zh')(key);
    const en = createDashboardTranslator('en')(key);
    expect(zh).toMatch(/\p{Script=Han}/u);
    expect(en).not.toBe(key);
    expect(en).not.toBe(zh);
  });

  it('keeps the raw readonly field untouched when saving another field under an explicit off Bot policy', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([])));
    const confirm = vi.fn();
    vi.stubGlobal('window', { confirm, addEventListener() {}, removeEventListener() {} });
    const { renderer, onSave } = await mountEditor(value({
      targets: [{ openId: 'ou_owner' }], enabled: true, readOnlyTools: false,
      botOptions: [{ larkAppId: 'cli_target', cliId: 'claude-code', readOnlySupported: true,
        guestToolPolicy: { mode: 'off', source: 'configured' } }],
    }));
    openAdvanced(renderer);
    expect(renderer.root.findAllByProps({ 'data-action': 'personal-substitute-read-only' })).toHaveLength(0);
    act(() => renderer.root.findByProps({ 'data-testid': 'personal-substitute-custom-prompt' }).props.onChange({
      currentTarget: { value: 'Reply briefly' },
    }));
    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.onClick());
    expect(confirm).not.toHaveBeenCalled();
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      readOnlyTools: false, customPrompt: 'Reply briefly',
    }));
    expect(onSave.mock.calls[0][0]).not.toHaveProperty('confirmAccessExpansion');
    expect(onSave.mock.calls[0][0]).not.toHaveProperty('tieredAccessEnabled');
  });

  it('edits controlled fields locally and saves the complete known config once', async () => {
    const confirm = vi.fn(() => true);
    vi.stubGlobal('window', { confirm, addEventListener() {}, removeEventListener() {} });
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([])));
    const { renderer, onSave } = await mountEditor(value({ targets: [{ openId: 'ou_owner' }] }));

    act(() => renderer.root.findByProps({ 'data-action': 'toggle-personal-substitute' }).props.onChange({ currentTarget: { checked: true } }));
    act(() => renderer.root.findByProps({ 'data-testid': 'personal-substitute-groupTriggerPrefixes' }).props.onChange({ currentTarget: { value: '/owner\n!owner' } }));
    openAdvanced(renderer);
    act(() => renderer.root.findByProps({ 'data-testid': 'personal-substitute-custom-prompt' }).props.onChange({ currentTarget: { value: 'Reply briefly' } }));
    expect(onSave).not.toHaveBeenCalled();
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-custom-prompt' }).props.value).toBe('Reply briefly');
    closeAdvanced(renderer);

    await act(async () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.onClick());
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledOnce();
    const config = onSave.mock.calls[0][0];
    expect(config).toMatchObject({
      enabled: true,
      targetBotAppId: 'cli_target',
      enableGroup: true,
      enableDm: true,
      triggerPrefixes: ['/ai', '!ai'],
      groupTriggerPrefixes: ['/owner', '!owner'],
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

  it('gates invalid enable states, integrates sender chips, and disables controls for read-only or pending views', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([])));
    const invalid = await mountEditor(value({ targetBotAppId: null }));
    expect(invalid.renderer.root.findByProps({ 'data-testid': 'personal-substitute-group-reply-fallback-open' }).props.href)
      .toBe('#/bot-defaults?section=substitute');
    act(() => invalid.renderer.root.findByProps({ 'data-action': 'toggle-personal-substitute' }).props.onChange({ currentTarget: { checked: true } }));
    expect(invalid.renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.disabled).toBe(true);
    expect(invalid.renderer.root.findByProps({ 'data-testid': 'personal-substitute-validation' }).props['data-validation']).toBe('target');

    const senderPicker = await mountEditor(value());
    openAdvanced(senderPicker.renderer);
    act(() => senderPicker.renderer.root.findByProps({ 'data-testid': 'personal-substitute-trustedSenderOpenIds-input' }).props.onChange({
      currentTarget: { value: 'ou_trusted_new' },
    }));
    await act(async () => senderPicker.renderer.root.findByProps({ 'data-testid': 'personal-substitute-trustedSenderOpenIds-add' }).props.onClick());
    closeAdvanced(senderPicker.renderer);
    await act(async () => senderPicker.renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' }).props.onClick());
    expect(senderPicker.onSave).toHaveBeenCalledWith(expect.objectContaining({ trustedSenderOpenIds: ['ou_trusted_new'] }));

    const missingTargets = await mountEditor(value({ enabled: true, targets: [] }));
    expect(missingTargets.renderer.root.findByProps({ 'data-testid': 'personal-substitute-validation' }).props['data-validation']).toBe('targets');
    const unsupportedReadOnly = await mountEditor(value({
      enabled: true,
      enableDm: false,
      targets: [{ openId: 'ou_owner' }],
      botOptions: [{
        larkAppId: 'cli_target', botName: 'Owner Bot', cliId: 'unsupported', online: true,
        legacyReplyAsOwner: false, readOnlySupported: false,
      }],
    }));
    openAdvanced(unsupportedReadOnly.renderer);
    expect(unsupportedReadOnly.renderer.root.findByProps({ 'data-testid': 'personal-substitute-validation' }).props['data-validation']).toBe('readOnly');
    expect(unsupportedReadOnly.renderer.root.findAllByProps({ 'data-testid': 'personal-substitute-policy-capability' }).length).toBeGreaterThan(0);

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

  it('requires confirmation before one-click migration enables an off target', async () => {
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal('window', { confirm, addEventListener() {}, removeEventListener() {} });
    const migrate = vi.fn(async () => Response.json({
      ok: true, settings: { personalSubstitute: { enabled: true, targetBotAppId: 'cli_target' } }, failedBotAppIds: [],
    }));
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith('/api/im-user-bridge/status?')) return bridgeResponse([]);
      if (String(input) === '/api/settings/personal-substitute/migrate') {
        body = JSON.parse(String(init?.body));
        return migrate();
      }
      throw new Error(`unexpected fetch: ${String(input)}`);
    }));
    const { renderer, onMigrationComplete } = await mountEditor(value({
      enabled: false, readOnlyTools: true, targets: [{ openId: 'ou_owner' }], legacyOwnerBotAppIds: ['cli_target'],
      botOptions: [{ larkAppId: 'cli_target', cliId: 'claude-code', readOnlySupported: true,
        guestToolPolicy: { mode: 'off', source: 'configured' } }],
    }));
    const button = () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-migrate' });
    await act(async () => button().props.onClick());
    expect(migrate).not.toHaveBeenCalled();
    await act(async () => button().props.onClick());
    expect(migrate).toHaveBeenCalledOnce();
    expect(body).toMatchObject({ targetBotAppId: 'cli_target', confirmAccessExpansion: true });
    expect(onMigrationComplete).toHaveBeenCalledOnce();
  });

  it('posts the selected migration target, applies the response callback, and retains partial failures', async () => {
    vi.stubGlobal('window', { confirm: vi.fn(() => true), addEventListener() {}, removeEventListener() {} });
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
    vi.stubGlobal('window', { confirm: vi.fn(() => true), addEventListener() {}, removeEventListener() {} });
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
    expect(payload).toEqual({ targetBotAppId: 'cli_b', confirmAccessExpansion: true });
  });

  it('sends the full candidate only after an explicit migration policy edit', async () => {
    vi.stubGlobal('window', { confirm: vi.fn(() => true), addEventListener() {}, removeEventListener() {} });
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
      },
    });
  });

  it('locks controls while migration is pending and releases them after completion', async () => {
    vi.stubGlobal('window', { confirm: vi.fn(() => true), addEventListener() {}, removeEventListener() {} });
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
    vi.stubGlobal('window', { confirm: vi.fn(() => true), addEventListener() {}, removeEventListener() {} });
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
      confirm: vi.fn(() => true),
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
      confirm: vi.fn(() => true),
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
      allowExternal: false,
      targets: [{ openId: 'ou_owner' }],
      replyMode: 'quote',
      disableControlCard: false,
      ownerDmStreamingCard: true,
      requireMention: true,
      triggerPrefixes: ['/ai', '!ai'],
      groupTriggerPrefixes: ['/ai', '!ai'],
      dmTriggerPrefixes: ['/ai', '!ai'],
      groupRequirePrefix: true,
      dmRequirePrefix: true,
      nativeP2pEnabled: false,
      nativeP2pReactionReceipts: true,
      nativeP2pReactionEmoji: 'Get',
      nativeP2pDoneReactionEmoji: 'DONE',
      trustedSenderOpenIds: [],
      ignoredSenderOpenIds: [],
      ignoreMentionsBetweenTargets: false,
      customPrompt: '',
      ownerSendSignature: DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE,
      readOnlyTools: true,
    });
    for (const key of [
      'dutyMode', 'ownerPresencePauseMinutes', 'explicitPrefixBypassesPresencePause',
      'pauseCommand', 'resumeCommand', 'keywords', 'progressReminderSec',
      'chatScope', 'chats', 'excludedChats', 'alwaysOnChats',
    ]) expect(config).not.toHaveProperty(key);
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
  await act(async () => field('personal-substitute-save').onClick());
  expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ activeHours: { ...activeHours, end: '09:30' } }));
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

it('shows loaded scopes, warns about a narrower reader, and retains advanced reply modes', async () => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => String(input).includes('platform-status')
    ? platformResponse() : bridgeResponse([{ pluginId: 'reader', ready: true, authenticated: true,
      capabilities: ['status', 'inbound'], policy: { groupScope: 'all_internal', dmScope: 'owner_self_only',
        hasSelfChat: true, excludedCount: 0, triggerPrefixes: ['ask'] } }])));
  const config = { enabled: true, enableDm: true, transport: 'platform', inboundTransport: 'plugin',
    targets: [{ unionId: 'on_owner', openId: 'ou_owner' }], triggerPrefixes: ['ask'],
    replyMode: 'thread', dmReplyMode: 'thread' };
  const { renderer, onSave } = await mountEditor(value(config));
  const field = (key: string) => renderer.root.findByProps({ 'data-testid': 'personal-substitute-' + key });
  openAdvanced(renderer);
  for (const [key, expected] of Object.entries({
    'reply-mode': 'thread', 'dm-reply-mode': 'thread' })) expect(field(key).props.value).toBe(expected);
  expect(renderer.root.findAllByProps({ 'data-testid': 'personal-substitute-dm-scope' })).toHaveLength(0);
  expect(field('policy-warning').props.role).toBe('alert');
  const change = (fieldName: string, value: string) => act(() => field(fieldName).props.onChange({ currentTarget: { value } }));
  change('dm-reply-mode', 'plain');
  expect(field('reply-mode').props.value).toBe('thread');
  closeAdvanced(renderer);
  await act(async () => field('save').props.onClick());
  const plainSave = onSave.mock.calls.at(-1)![0] as Record<string, unknown>;
  openAdvanced(renderer);
  change('dm-reply-mode', '');
  closeAdvanced(renderer);
  await act(async () => field('save').props.onClick());
  expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ dmReplyMode: null, replyMode: 'thread' }));
  const reload = await mountEditor(value({ ...config, ...plainSave }));
  openAdvanced(reload.renderer);
  expect(reload.renderer.root.findByProps({ 'data-testid': 'personal-substitute-dm-reply-mode' }).props.value).toBe('plain');
});

it('round-trips owner-only command groups without retired chat-scope fields', () => {
  const draft = value({ transport: 'platform', ownerBangChats: ['all-internal'] });
  const config = personalSubstituteConfigForSave(draft);
  const stored = normalizePersonalSubstituteConfig({ ownerBangChats: config.ownerBangChats }, { strict: true });
  expect(stored?.ownerBangChats).toEqual(['all-internal']);
  expect(config).not.toHaveProperty('chatScope');
  expect(config).not.toHaveProperty('alwaysOnChats');
});

describe('personal substitute status reaction receipts UI', () => {
  it('defaults omitted done reaction emoji to DONE while preserving explicit empty string', () => {
    const defaulted = parsePersonalSubstituteSettings({});
    expect(defaulted.nativeP2pReactionEmoji).toBe('Get');
    expect(defaulted.nativeP2pDoneReactionEmoji).toBe('DONE');
    expect(personalSubstituteConfigForSave(defaulted)).toMatchObject({
      nativeP2pReactionEmoji: 'Get',
      nativeP2pDoneReactionEmoji: 'DONE',
    });

    const disabledDone = parsePersonalSubstituteSettings({ nativeP2pDoneReactionEmoji: '' });
    expect(disabledDone.nativeP2pDoneReactionEmoji).toBe('');
    expect(personalSubstituteConfigForSave(disabledDone).nativeP2pDoneReactionEmoji).toBe('');

    const clearedProcessing = personalSubstituteConfigForSave({
      ...defaulted,
      nativeP2pReactionEmoji: '   ',
    });
    expect(clearedProcessing.nativeP2pReactionEmoji).toBe('Get');
  });

  it.each([
    {
      label: 'single native group without DM',
      overrides: { enabled: true, transport: 'platform', enableGroup: true, enableDm: false, targets: [{ openId: 'ou_owner', unionId: 'on_owner' }] },
    },
    {
      label: 'plugin inbound without native P2P',
      overrides: { enabled: true, transport: 'plugin', nativeP2pEnabled: false, enableGroup: true, enableDm: true, targets: [{ openId: 'ou_owner' }] },
    },
    {
      label: 'platform with plugin inbound and group only',
      overrides: { enabled: true, transport: 'platform', inboundTransport: 'plugin', enableGroup: true, enableDm: false, targets: [{ openId: 'ou_owner', unionId: 'on_owner' }] },
    },
  ])('shows status reaction controls when personal substitute is enabled ($label)', async ({ overrides }) => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/settings/personal-substitute/platform-status')) return platformResponse();
      if (url.startsWith('/api/settings/personal-substitute/private-bot-p2p-status')) {
        return Response.json({ ok: true, state: 'ready', ready: true, requiredScopes: [], grantedScopes: [], missingScopes: [] });
      }
      return bridgeResponse([]);
    }));
    const { renderer } = await mountEditor(value(overrides));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

    expect(renderer.root.findAllByProps({ 'data-testid': 'personal-substitute-native-p2p-panel' })).toHaveLength(0);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-reaction-panel' })).toBeTruthy();
    expect(renderer.root.findByProps({ 'data-action': 'personal-substitute-native-p2p-reactions' }).props.checked).toBe(true);
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-native-p2p-emoji' }).props.value).toBe('Get');
    expect(renderer.root.findByProps({ 'data-testid': 'personal-substitute-native-p2p-done-emoji' }).props.value).toBe('DONE');
    const docs = renderer.root.findByProps({ 'data-testid': 'personal-substitute-reaction-docs' });
    expect(docs.props.href).toBe('https://open.feishu.cn/document/server-docs/im-v1/message-reaction/emojis-introduce?lang=zh-CN');
  });

  it('hides status reaction controls when personal substitute is disabled', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([])));
    const { renderer } = await mountEditor(value({ enabled: false }));
    expect(renderer.root.findAllByProps({ 'data-testid': 'personal-substitute-reaction-panel' })).toHaveLength(0);
  });

  it('round-trips done emoji disable ("") and restore default (DONE), and resets cleared processing emoji via null without conflict', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([])));
    const initial = value({
      revision: 'rev-1',
      enabled: true,
      transport: 'plugin',
      nativeP2pEnabled: false,
      nativeP2pReactionEmoji: 'OnIt',
      nativeP2pDoneReactionEmoji: 'THUMBSUP',
      targets: [{ openId: 'ou_owner' }],
    });
    const { renderer, onSave, onMigrationComplete } = await mountEditor(initial);

    const doneField = () => renderer.root.findByProps({ 'data-reaction-field': 'nativeP2pDoneReactionEmoji' });
    const doneInput = () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-native-p2p-done-emoji' });
    const processingInput = () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-native-p2p-emoji' });
    const saveBtn = () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' });

    // Disable done reaction via explicit button -> transmits empty string "".
    act(() => doneField().findByProps({ 'data-action': 'disable-nativeP2pDoneReactionEmoji' }).props.onClick());
    expect(doneInput().props.value).toBe('');
    expect(doneField().findByProps({ 'data-reaction-meaning': '' }).props['data-reaction-meaning-state']).toBe('disabled');
    expect(saveBtn().props.disabled).toBe(false);
    await act(async () => saveBtn().props.onClick());
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({
      nativeP2pReactionEmoji: 'OnIt',
      nativeP2pDoneReactionEmoji: '',
    }));

    // Apply backend echo with explicit "" -> settles cleanly and keeps done disabled.
    const afterDisable = value({
      revision: 'rev-2',
      enabled: true,
      transport: 'plugin',
      nativeP2pEnabled: false,
      nativeP2pReactionEmoji: 'OnIt',
      nativeP2pDoneReactionEmoji: '',
      targets: [{ openId: 'ou_owner' }],
    });
    await act(async () => renderer.update(React.createElement(PersonalSubstituteSettingsEditor, {
      value: afterDisable,
      disabled: false,
      saving: false,
      onSave,
      onMigrationComplete,
    })));
    expect(doneInput().props.value).toBe('');
    expect(saveBtn().props['data-save-state']).toBe('saved');

    // Restore done default (DONE) and clear processing emoji (sends null -> server echoes Get).
    act(() => doneField().findByProps({ 'data-action': 'restore-default-nativeP2pDoneReactionEmoji' }).props.onClick());
    expect(doneInput().props.value).toBe('DONE');
    act(() => processingInput().props.onChange({ currentTarget: { value: '' } }));
    expect(saveBtn().props.disabled).toBe(false);
    await act(async () => saveBtn().props.onClick());
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({
      nativeP2pReactionEmoji: null,
      nativeP2pDoneReactionEmoji: 'DONE',
    }));

    // Backend deletes nativeP2pReactionEmoji and returns default 'Get'; editor must accept without draft conflict.
    const afterReset = value({
      revision: 'rev-3',
      enabled: true,
      transport: 'plugin',
      nativeP2pEnabled: false,
      nativeP2pReactionEmoji: 'Get',
      nativeP2pDoneReactionEmoji: 'DONE',
      targets: [{ openId: 'ou_owner' }],
    });
    await act(async () => renderer.update(React.createElement(PersonalSubstituteSettingsEditor, {
      value: afterReset,
      disabled: false,
      saving: false,
      onSave,
      onMigrationComplete,
    })));
    expect(processingInput().props.value).toBe('Get');
    expect(doneInput().props.value).toBe('DONE');
    expect(saveBtn().props['data-save-state']).toBe('saved');
    expect(renderer.root.findAllByProps({ role: 'alert' })).toHaveLength(0);
  });

  it('validates processing and done emojis in plugin mode and offers one-click case correction', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([])));
    const { renderer } = await mountEditor(value({
      enabled: true,
      transport: 'plugin',
      nativeP2pEnabled: false,
      targets: [{ openId: 'ou_owner' }],
    }));

    const processingField = () => renderer.root.findByProps({ 'data-reaction-field': 'nativeP2pReactionEmoji' });
    const doneField = () => renderer.root.findByProps({ 'data-reaction-field': 'nativeP2pDoneReactionEmoji' });
    const processingInput = () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-native-p2p-emoji' });
    const doneInput = () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-native-p2p-done-emoji' });
    const saveBtn = () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' });
    const validation = () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-validation' }).props['data-validation'];

    // Case mismatch triggers suggestion + one-click fix without blocking custom codes.
    act(() => processingInput().props.onChange({ currentTarget: { value: 'onit' } }));
    expect(processingField().findByProps({ 'data-reaction-case-warning': 'OnIt' })).toBeTruthy();
    act(() => processingField().findByProps({ 'data-action': 'fix-case-nativeP2pReactionEmoji' }).props.onClick());
    expect(processingInput().props.value).toBe('OnIt');

    // Invalid done emoji blocks save even outside native P2P mode.
    act(() => doneInput().props.onChange({ currentTarget: { value: 'bad emoji!' } }));
    expect(validation()).toBe('nativeEmoji');
    expect(saveBtn().props.disabled).toBe(true);
    expect(doneInput().props['aria-invalid']).toBe(true);

    // Selecting a quick-pick chip fixes the invalid done emoji and re-enables save.
    act(() => doneField().findByProps({ 'data-reaction-chip': 'CheckMark' }).props.onClick());
    expect(doneInput().props.value).toBe('CheckMark');
    expect(validation()).toBe('valid');
    expect(saveBtn().props.disabled).toBe(false);
  });

  it('unblocks saving and drops hidden invalid emoji drafts when turning off reaction receipts or personal substitute', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => bridgeResponse([])));
    const { renderer, onSave } = await mountEditor(value({
      enabled: true,
      transport: 'plugin',
      nativeP2pEnabled: false,
      nativeP2pReactionReceipts: true,
      nativeP2pReactionEmoji: 'OnIt',
      nativeP2pDoneReactionEmoji: 'THUMBSUP',
      targets: [{ openId: 'ou_owner' }],
    }));

    const processingInput = () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-native-p2p-emoji' });
    const doneInput = () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-native-p2p-done-emoji' });
    const reactionsToggle = () => renderer.root.findByProps({ 'data-action': 'personal-substitute-native-p2p-reactions' });
    const enabledToggle = () => renderer.root.findByProps({ 'data-action': 'toggle-personal-substitute' });
    const saveBtn = () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-save' });
    const validation = () => renderer.root.findByProps({ 'data-testid': 'personal-substitute-validation' }).props['data-validation'];

    // Enter invalid values in both visible emoji inputs -> save is blocked.
    act(() => processingInput().props.onChange({ currentTarget: { value: 'bad emoji!' } }));
    act(() => doneInput().props.onChange({ currentTarget: { value: 'bad-done!' } }));
    expect(validation()).toBe('nativeEmoji');
    expect(saveBtn().props.disabled).toBe(true);

    // Turning off the status reaction toggle hides inputs, clears validation deadlock,
    // and submits the last valid persisted emoji values (accepted by strict normalizer).
    act(() => reactionsToggle().props.onChange({ currentTarget: { checked: false } }));
    expect(renderer.root.findAllByProps({ 'data-testid': 'personal-substitute-native-p2p-emoji' })).toHaveLength(0);
    expect(validation()).toBe('valid');
    expect(saveBtn().props.disabled).toBe(false);
    await act(async () => saveBtn().props.onClick());
    const offPayload = onSave.mock.calls.at(-1)![0] as Record<string, unknown>;
    expect(offPayload).toMatchObject({
      nativeP2pReactionReceipts: false,
      nativeP2pReactionEmoji: 'OnIt',
      nativeP2pDoneReactionEmoji: 'THUMBSUP',
    });
    expect(() => normalizePersonalSubstituteConfig(offPayload, { strict: true })).not.toThrow();

    // Re-enabling the toggle restores the valid saved emoji values instead of resurrecting stale invalid drafts.
    act(() => reactionsToggle().props.onChange({ currentTarget: { checked: true } }));
    expect(processingInput().props.value).toBe('OnIt');
    expect(doneInput().props.value).toBe('THUMBSUP');
    expect(validation()).toBe('valid');

    // Enter an invalid emoji again, then turn off personal substitute entirely -> save remains unblocked and valid.
    act(() => doneInput().props.onChange({ currentTarget: { value: '👍' } }));
    expect(validation()).toBe('nativeEmoji');
    expect(saveBtn().props.disabled).toBe(true);
    act(() => enabledToggle().props.onChange({ currentTarget: { checked: false } }));
    expect(renderer.root.findAllByProps({ 'data-testid': 'personal-substitute-reaction-panel' })).toHaveLength(0);
    expect(validation()).toBe('valid');
    expect(saveBtn().props.disabled).toBe(false);
    await act(async () => saveBtn().props.onClick());
    const disabledPayload = onSave.mock.calls.at(-1)![0] as Record<string, unknown>;
    expect(disabledPayload).toMatchObject({
      enabled: false,
      nativeP2pReactionEmoji: 'OnIt',
      nativeP2pDoneReactionEmoji: 'THUMBSUP',
    });
    expect(() => normalizePersonalSubstituteConfig(disabledPayload, { strict: true })).not.toThrow();
  });
});
