import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SubstituteModeSection } from '../src/dashboard/web/bot-defaults-page.js';
import { sendJson } from '../src/dashboard/web/dashboard-api.js';
import type { BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';
import { zh } from '../src/dashboard/web/i18n-zh.js';

vi.mock('../src/dashboard/web/dashboard-api.js', () => ({
  sendJson: vi.fn(),
  requestJson: vi.fn(),
  controlCsrfHeaders: vi.fn(() => ({})),
}));
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const classifierPlugins = [
  { id: 'intent-demo', displayName: 'Intent Demo', contributions: { substituteIntent: { schemaVersion: 1, endpoint: '/classify' } } },
  { id: 'intent-off', displayName: 'Intent Not Enabled', contributions: { substituteIntent: { schemaVersion: 1, endpoint: '/classify' } } },
  { id: 'card-only', displayName: 'Card Only', contributions: { cardActions: { endpoint: '/cb' } } },
];

function stubPluginsPayload() {
  const fetchMock = vi.fn(async (url: string) => {
    if (url === '/api/plugins') {
      return {
        ok: true,
        json: async () => ({
          plugins: classifierPlugins,
          bots: [{ id: 'app_test', plugins: ['intent-demo'] }],
        }),
      } as Response;
    }
    if (url.startsWith('/api/im-user-bridge/status?')) {
      return {
        ok: true,
        json: async () => ({
          ok: true,
          available: true,
          bridges: [{ pluginId: 'bridge-demo', ready: true, authenticated: true, capabilities: ['status', 'send'] }],
        }),
      } as Response;
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const baseBot = {
  larkAppId: 'app_test',
  substituteMode: {
    enabled: true,
    disclosure: 'prefix',
    targets: [{ openId: 'ou_sub', name: 'Substitute' }],
  },
} as BotDefaultsRow;

describe('substitute intent config controls', () => {
  let renderer: TestRenderer.ReactTestRenderer;

  afterEach(() => {
    act(() => renderer?.unmount());
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  async function render(bot: BotDefaultsRow = baseBot) {
    const patchBot = vi.fn();
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(SubstituteModeSection, { bot, patchBot }));
    });
    // Flush the /api/plugins effect and its state update.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    return patchBot;
  }

  it('lists only classifier plugins, marks bot enablement, and saves both new settings', async () => {
    const fetchMock = stubPluginsPayload();
    vi.mocked(sendJson).mockResolvedValue({
      ok: true, status: 200,
      body: { ok: true, substituteMode: baseBot.substituteMode },
    } as any);

    await render();
    expect(fetchMock).toHaveBeenCalledWith('/api/plugins');
    expect(renderer.root.findAllByProps({ 'data-action': 'toggle-substitute-topic-groups' })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ 'data-action': 'toggle-substitute-topic-active' })).toHaveLength(0);

    const select = renderer.root.findByProps({ 'data-input': 'substituteIntentPlugin' });
    const optionValues = renderer.root.findAllByType('option').map(option => option.props.value);
    expect(optionValues).toContain('intent-demo');
    expect(optionValues).toContain('intent-off');
    expect(optionValues).not.toContain('card-only');
    // The not-enabled classifier is labelled in its option text (locale-independent check).
    const offOption = renderer.root.findAllByType('option').find(option => option.props.value === 'intent-off');
    expect(String(offOption?.props.children)).toMatch(/not enabled for this bot|未在本 Bot 启用/);

    await act(async () => select.props.onChange({ currentTarget: { value: 'intent-demo' } }));
    const topicToggle = renderer.root.findByProps({ 'data-action': 'toggle-substitute-topic-sessions' });
    const steer = renderer.root.findByProps({ 'data-action': 'toggle-codex-app-substitute-steer' });
    expect(topicToggle.props.checked).toBe(false);
    await act(async () => topicToggle.props.onChange({ currentTarget: { checked: true } }));
    expect(steer.props.checked).toBe(false);
    await act(async () => steer.props.onChange({ currentTarget: { checked: true } }));
    const mixed = renderer.root.findByProps({ 'data-action': 'toggle-codex-app-mixed-substitute-steer' });
    expect(mixed.props.checked).toBe(false);
    await act(async () => mixed.props.onChange({ currentTarget: { checked: true } }));

    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'save-substitute-mode' }).props.onClick();
    });

    expect(sendJson).toHaveBeenCalledWith(
      'PUT',
      '/api/bots/app_test/substitute-mode',
      expect.objectContaining({
        substituteIntentPlugin: 'intent-demo',
        substituteTopicSessions: true,
        codexAppSubstituteSteer: true,
        codexAppMixedSubstituteSteer: true,
      }),
    );
    const payload = vi.mocked(sendJson).mock.calls.at(-1)?.[2] as Record<string, unknown>;
    expect(payload).not.toHaveProperty('topicGroups');
    expect(payload).not.toHaveProperty('topicActiveSessionTrigger');
    expect(payload).not.toHaveProperty('replyAsOwner');
    expect(payload).not.toHaveProperty('readOnlyTools');
    expect(payload).not.toHaveProperty('ownerSendSignature');
  });

  it.each([false, true])('edits the public conversation switch independently of group auto-reply (initial %s)', async initial => {
    stubPluginsPayload();
    vi.mocked(sendJson).mockResolvedValue({ ok: true, status: 200, body: { ok: true, substituteMode: null } } as any);
    await render({
      ...baseBot, cliId: 'codex-app', substituteMode: null,
      ...(initial ? { codexAppPublicConversation: true } : {}),
    });
    const control = renderer.root.findByProps({ 'data-action': 'toggle-public-conversation' });
    expect(control.props.checked).toBe(initial);
    await act(async () => control.props.onChange({ currentTarget: { checked: !initial } }));
    await act(async () => renderer.root.findByProps({ 'data-action': 'save-substitute-mode' }).props.onClick());
    expect(sendJson).toHaveBeenCalledWith('PUT', '/api/bots/app_test/substitute-mode',
      expect.objectContaining({ enabled: false, codexAppPublicConversation: !initial }));
  });

  it('omits unchanged consent when saving another setting after undoing an edit', async () => {
    stubPluginsPayload();
    vi.mocked(sendJson).mockResolvedValue({ ok: true, status: 200, body: { ok: true, substituteMode: null } } as any);
    await render({ ...baseBot, cliId: 'codex-app', substituteMode: null, codexAppPublicConversation: true });
    const toggle = async (action: string, checked: boolean) => {
      await act(async () => renderer.root.findByProps({ 'data-action': action }).props.onChange({ currentTarget: { checked } }));
    };
    await toggle('toggle-public-conversation', false);
    await toggle('toggle-public-conversation', true);
    await toggle('toggle-substitute-topic-sessions', true);
    await act(async () => renderer.root.findByProps({ 'data-action': 'save-substitute-mode' }).props.onClick());
    const payload = vi.mocked(sendJson).mock.calls.at(-1)?.[2];
    expect(payload).toMatchObject({ substituteTopicSessions: true });
    expect(payload).not.toHaveProperty('codexAppPublicConversation');
  });

  it('does not expose a public conversation switch on unsupported bots', async () => {
    stubPluginsPayload();
    await render({ ...baseBot, cliId: 'claude-code' });
    expect(renderer.root.findAllByProps({ 'data-action': 'toggle-public-conversation' })).toHaveLength(0);
  });

  it('shows a persisted classifier id even when the plugin list no longer contains it', async () => {
    stubPluginsPayload();
    vi.mocked(sendJson).mockResolvedValue({
      ok: true, status: 200,
      body: { ok: true, substituteMode: baseBot.substituteMode },
    } as any);

    await render({
      ...baseBot,
      substituteIntentPlugin: 'intent-removed',
      substituteTopicSessions: true,
    } as BotDefaultsRow);

    const select = renderer.root.findByProps({ 'data-input': 'substituteIntentPlugin' });
    expect(select.props.value).toBe('intent-removed');
    const orphanOption = renderer.root.findAllByType('option').find(option => option.props.value === 'intent-removed');
    expect(orphanOption).toBeTruthy();
    const topicToggle = renderer.root.findByProps({ 'data-action': 'toggle-substitute-topic-sessions' });
    expect(topicToggle.props.checked).toBe(true);
  });

  it('shows read-only legacy migration guidance and leaves legacy values out of group auto-reply saves', async () => {
    const fetchMock = stubPluginsPayload();
    const legacyBot = {
      ...baseBot,
      substituteMode: {
        ...baseBot.substituteMode!,
        replyAsOwner: true,
        readOnlyTools: true,
        ownerSendSignature: '— owner',
      },
    } as BotDefaultsRow;
    vi.mocked(sendJson).mockResolvedValue({
      ok: true, status: 200,
      body: { ok: true, substituteMode: legacyBot.substituteMode },
    } as any);
    await render(legacyBot);

    for (const action of ['toggle-substitute-reply-as-owner', 'toggle-substitute-read-only-tools']) {
      expect(renderer.root.findAllByProps({ 'data-action': action })).toHaveLength(0);
    }
    expect(renderer.root.findAllByProps({ 'data-input': 'substituteOwnerSendSignature' })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ 'data-substitute-bridge-status': 'ready' })).toHaveLength(0);
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/api/im-user-bridge/status?'))).toBe(false);
    const warning = renderer.root.findByProps({ 'data-testid': 'legacy-reply-as-owner-warning' });
    expect(warning.props.role).toBe('note');
    const link = warning.findByProps({ 'data-action': 'open-personal-substitute-settings' });
    expect(link.props.href).toBe('#/settings?section=settings-personal-substitute');
    expect(renderer.root.findByProps({ 'data-testid': 'substitute-guest-tool-policy' }).findByType('a').props.href)
      .toBe('#/bot-defaults?bot=app_test&tab=security&section=guest-tool-policy');

    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'save-substitute-mode' }).props.onClick();
    });
    expect(sendJson).toHaveBeenLastCalledWith('PUT', '/api/bots/app_test/substitute-mode', expect.objectContaining({
      enabled: true,
    }));
    const payload = vi.mocked(sendJson).mock.calls.at(-1)?.[2] as Record<string, unknown>;
    expect(payload).not.toHaveProperty('replyAsOwner');
    expect(payload).not.toHaveProperty('readOnlyTools');
    expect(payload).not.toHaveProperty('ownerSendSignature');
  });

  it('preserves an edited draft across an external migration refresh and reloads only on request', async () => {
    stubPluginsPayload();
    const legacyBot = {
      ...baseBot,
      substituteMode: {
        ...baseBot.substituteMode!, keywords: ['saved'], replyAsOwner: true, readOnlyTools: true,
      },
    } as BotDefaultsRow;
    await render(legacyBot);
    const keywords = () => renderer.root.findByProps({ 'data-input': 'substituteKeywords' });
    act(() => keywords().props.onChange({ currentTarget: { value: 'unsaved-edit' } }));

    const { replyAsOwner: _cleared, ...migratedMode } = legacyBot.substituteMode!;
    const migrated = {
      ...legacyBot,
      substituteMode: { ...migratedMode, keywords: ['external-update'] },
    } as BotDefaultsRow;
    await act(async () => renderer.update(React.createElement(SubstituteModeSection, { bot: migrated, patchBot: vi.fn() })));

    expect(keywords().props.value).toBe('unsaved-edit');
    const conflict = renderer.root.findByProps({ 'data-testid': 'substitute-draft-conflict' });
    expect(conflict.findByType('p').props.children).toBe(zh['botDefaults.substituteDraftConflict' as keyof typeof zh]);
    expect(renderer.root.findAllByProps({ 'data-testid': 'legacy-reply-as-owner-warning' })).toHaveLength(0);
    expect(sendJson).not.toHaveBeenCalled();

    await act(async () => renderer.root.findByProps({ 'data-action': 'reload-substitute-mode' }).props.onClick());
    expect(keywords().props.value).toBe('external-update');
    expect(renderer.root.findAllByProps({ 'data-testid': 'substitute-draft-conflict' })).toHaveLength(0);
  });

  it('keeps a rejected target input dirty across roster refreshes after a partial save', async () => {
    stubPluginsPayload();
    vi.mocked(sendJson).mockResolvedValue({
      ok: true, status: 200,
      body: {
        ok: true, substituteMode: baseBot.substituteMode,
        resolution: [
          { input: 'ou_sub', ok: true, openId: 'ou_sub', name: 'Substitute' },
          { input: 'rejected@example.invalid', ok: false, reason: 'unresolvable' },
        ],
      },
    } as any);
    await render();
    await act(async () => renderer.root.findByProps({ 'data-action': 'add-substitute-target' }).props.onClick());
    const rejected = () => renderer.root.findAllByProps({ className: 'bd-substitute-target-row' }).at(-1)!
      .findAllByType('input')
      .find(input => String(input.props['data-input']).startsWith('substituteTargetId-'))!;
    act(() => rejected().props.onChange({ currentTarget: { value: 'rejected@example.invalid' } }));
    await act(async () => renderer.root.findByProps({ 'data-action': 'save-substitute-mode' }).props.onClick());
    expect(rejected().props.value).toBe('rejected@example.invalid');

    // Repeat with fresh object identities: the save-specific skip must neither
    // delete the rejected row nor promote it into the synchronized baseline.
    for (let index = 0; index < 2; index += 1) {
      const refreshed = { ...baseBot, substituteMode: { ...baseBot.substituteMode! } } as BotDefaultsRow;
      await act(async () => renderer.update(React.createElement(SubstituteModeSection, { bot: refreshed, patchBot: vi.fn() })));
      expect(rejected().props.value).toBe('rejected@example.invalid');
      expect(renderer.root.findByProps({ 'data-testid': 'substitute-draft-conflict' })).toBeTruthy();
    }
  });

  it('does not report a draft conflict after every target resolves successfully', async () => {
    stubPluginsPayload();
    const resolvedMode = {
      ...baseBot.substituteMode!, targets: [{ openId: 'ou_sub', name: 'Resolved Owner' }],
    };
    vi.mocked(sendJson).mockResolvedValue({
      ok: true, status: 200,
      body: {
        ok: true, substituteMode: resolvedMode,
        resolution: [{ input: 'ou_sub', ok: true, openId: 'ou_sub', name: 'Resolved Owner' }],
      },
    } as any);
    await render();
    await act(async () => renderer.root.findByProps({ 'data-action': 'save-substitute-mode' }).props.onClick());

    for (let index = 0; index < 2; index += 1) {
      const refreshed = { ...baseBot, substituteMode: { ...resolvedMode } } as BotDefaultsRow;
      await act(async () => renderer.update(React.createElement(SubstituteModeSection, { bot: refreshed, patchBot: vi.fn() })));
      expect(renderer.root.findAllByProps({ 'data-testid': 'substitute-draft-conflict' })).toHaveLength(0);
    }
  });

  it('adopts normalized saved targets instead of retaining union IDs or stale avatars', async () => {
    stubPluginsPayload();
    const unionBot = {
      ...baseBot,
      substituteMode: {
        ...baseBot.substituteMode!,
        targets: [{ unionId: 'on_sub', name: 'Substitute', avatarUrl: 'https://example.invalid/old-avatar.png' }],
      },
    } as BotDefaultsRow;
    const resolvedMode = {
      ...baseBot.substituteMode!, targets: [{ openId: 'ou_sub', name: 'Resolved Owner' }],
    };
    vi.mocked(sendJson)
      .mockResolvedValueOnce({
        ok: true, status: 200,
        body: {
          ok: true, substituteMode: resolvedMode,
          resolution: [{ input: 'on_sub', ok: true, openId: 'ou_sub', name: 'Resolved Owner' }],
        },
      } as any)
      .mockResolvedValueOnce({
        ok: true, status: 200,
        body: {
          ok: true, substituteMode: resolvedMode,
          resolution: [{ input: 'ou_sub', ok: true, openId: 'ou_sub', name: 'Resolved Owner' }],
        },
      } as any);
    await render(unionBot);
    await act(async () => renderer.root.findByProps({ 'data-action': 'save-substitute-mode' }).props.onClick());
    expect(renderer.root.findByProps({ className: 'bd-substitute-target-id' }).props.value).toBe('ou_sub');

    const refreshed = { ...unionBot, substituteMode: { ...resolvedMode } } as BotDefaultsRow;
    await act(async () => renderer.update(React.createElement(SubstituteModeSection, { bot: refreshed, patchBot: vi.fn() })));
    expect(renderer.root.findAllByProps({ 'data-testid': 'substitute-draft-conflict' })).toHaveLength(0);

    await act(async () => renderer.root.findByProps({ 'data-action': 'save-substitute-mode' }).props.onClick());
    const secondSave = vi.mocked(sendJson).mock.calls.at(-1)?.[2] as Record<string, unknown>;
    expect(secondSave.targets).toEqual(resolvedMode.targets);
    expect(renderer.root.findAllByProps({ 'data-testid': 'substitute-draft-conflict' })).toHaveLength(0);
  });
});
