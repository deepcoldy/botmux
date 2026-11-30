import { createElement } from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { ui } from '../src/dashboard/web/ui.js';
import { BotAgentSection } from '../src/dashboard/web/bot-defaults-page.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe('Bot Defaults agent save state patch', () => {
  it.each([
    ['zh', { error: 'zero_prompt_unsupported' }, '不支持零注入'],
    ['en', { error: 'zero_prompt_unsupported' }, 'does not support zero injection'],
    ['zh', { error: 'reply_delivery_unsupported' }, '无法从会话记录自动转发最终回复'],
    ['en', { error: 'reply_delivery_unsupported' }, 'cannot automatically forward final replies from the session record'],
    ['zh', { error: 'reply_delivery_unsupported', message: 'Server-supplied explanation' }, 'Server-supplied explanation'],
    ['zh', { error: 'unexpected_failure', reason: 'specific_reason', manualCommand: 'botmux help' }, 'specific_reason（botmux help）'],
    ['zh', { error: 'unexpected_failure', reason: 'constructor', manualCommand: 'botmux help' }, 'constructor（botmux help）'],
    ['zh', { error: 'zero_prompt_unsupported', reason: '' }, '不支持零注入'],
  ] as const)('shows actionable save feedback (%s, %j)', async (locale, response, expected) => {
    const previousLocale = ui.locale;
    vi.stubGlobal('window', { localStorage: { getItem: () => null, setItem: () => {} } });
    vi.stubGlobal('document', { documentElement: {}, addEventListener: () => {}, removeEventListener: () => {} });
    ui.setLocale(locale);
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => new Response(
      JSON.stringify(init?.method === 'PUT' ? { ok: false, ...response } : { models: [], source: 'static', profiles: [] }),
      { status: init?.method === 'PUT' ? 400 : 200 },
    ));
    vi.stubGlobal('fetch', fetch);
    const patchBot = vi.fn();
    let renderer: TestRenderer.ReactTestRenderer | undefined;
    try {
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
      await act(async () => { renderer!.root.findByProps({ 'data-action': 'save-agent' }).props.onClick(); });
      const status = renderer!.root.findAll(node => node.props['data-agent-status'] !== undefined)[0];
      expect(status.props.children).toContain(expected);
      expect(patchBot).not.toHaveBeenCalled();
      expect(renderer!.root.findByProps({ 'data-action': 'save-agent' }).props.disabled).toBe(false);
    } finally {
      if (renderer) act(() => renderer!.unmount());
      ui.setLocale(previousLocale);
      vi.unstubAllGlobals();
    }
  });


  it('patches Forge launch mode and read-isolation capability from the save response', async () => {
    const previousFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (_url: string, init?: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => (init?.method === 'PUT'
        ? { ok: true, cliId: 'traex', selectionKey: 'forge-x-traex', cliLaunchMode: 'forge-traex', model: '',
          readIsolation: true, readIsolationSupported: true }
        : { models: [], source: 'static', profiles: [] }),
    })) as unknown as typeof fetch;
    const patchBot = vi.fn();
    let renderer: TestRenderer.ReactTestRenderer | undefined;
    try {
      act(() => {
        renderer = TestRenderer.create(createElement(BotAgentSection, {
          bot: { larkAppId: 'cli_forge', cliId: 'traex', model: '', agentSelectionKey: 'forge-x-traex' },
          sessionFallback: 'traex',
          cliState: {
            options: [{ id: 'forge-x-traex', label: 'Forge x TraeX', cliLaunchMode: 'forge-traex' as const }],
            ttadkModelDefault: '',
            ttadkModelSuggestions: [],
          },
          patchBot,
        }));
      });
      await act(async () => { renderer!.root.findByProps({ 'data-action': 'save-agent' }).props.onClick(); });
      expect(patchBot).toHaveBeenLastCalledWith('cli_forge', expect.objectContaining({
        cliLaunchMode: 'forge-traex',
        agentSelectionKey: 'forge-x-traex',
        readIsolation: true,
        readIsolationSupported: true,
      }));
    } finally {
      if (renderer) act(() => renderer!.unmount());
      globalThis.fetch = previousFetch;
    }
  });
});
