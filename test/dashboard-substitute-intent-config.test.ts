import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SubstituteModeSection } from '../src/dashboard/web/bot-defaults-page.js';
import { sendJson } from '../src/dashboard/web/dashboard-api.js';
import type { BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';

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

  it('keeps legacy owner replies readable, redirects management globally, and preserves them when saving other fields', async () => {
    stubPluginsPayload();
    const legacyBot = {
      ...baseBot,
      substituteMode: {
        ...baseBot.substituteMode!,
        replyAsOwner: true,
        readOnlyTools: true,
      },
    } as BotDefaultsRow;
    vi.mocked(sendJson).mockResolvedValue({
      ok: true, status: 200,
      body: {
        ok: true,
        substituteMode: {
          ...legacyBot.substituteMode,
          ownerSendSignature: '— owner',
        },
      },
    } as any);
    await render(legacyBot);

    const ownerToggle = renderer.root.findByProps({ 'data-action': 'toggle-substitute-reply-as-owner' });
    expect(ownerToggle.props.checked).toBe(true);
    expect(ownerToggle.props.disabled).toBe(false);
    const warning = renderer.root.findByProps({ 'data-testid': 'legacy-reply-as-owner-warning' });
    const link = warning.findByProps({ 'data-action': 'open-personal-substitute-settings' });
    expect(link.props.href).toBe('#/settings?section=settings-personal-substitute');
    expect(renderer.root.findByProps({ 'data-action': 'toggle-substitute-read-only-tools' }).props.checked).toBe(true);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(renderer.root.findByProps({ 'data-substitute-bridge-status': 'ready' })).toBeTruthy();
    expect(renderer.root.findByProps({ 'data-substitute-external-policy': '' })).toBeTruthy();

    const signature = renderer.root.findByProps({ 'data-input': 'substituteOwnerSendSignature' });
    await act(async () => signature.props.onChange({ currentTarget: { value: '— owner' } }));
    await act(async () => {
      renderer.root.findByProps({ 'data-action': 'save-substitute-mode' }).props.onClick();
    });
    expect(sendJson).toHaveBeenCalledWith('PUT', '/api/bots/app_test/substitute-mode', expect.objectContaining({
      replyAsOwner: true,
      readOnlyTools: true,
      ownerSendSignature: '— owner',
    }));

    await act(async () => ownerToggle.props.onChange({ currentTarget: { checked: false } }));
    expect(ownerToggle.props.checked).toBe(false);
    expect(ownerToggle.props.disabled).toBe(true);
  });
});
