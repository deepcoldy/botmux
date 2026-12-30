import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { CardBehaviorSection, patchCardPrefsFromBody } from '../src/dashboard/web/bot-defaults-page.js';
import { botDefaultsPayload, sparseOverridesFromRawBotConfig } from '../src/dashboard/bot-payload.js';
import { botModifiedSectionIds, type BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';
import { botProfileCapabilities } from '../src/dashboard/web/providers/profile.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe('reply footer controls', () => {
  it('previews independent detail and total preferences, rolling back an unsuccessful save', async () => {
    const putCardPref = vi.fn(async () => ({ ok: true, status: 200, body: {} }));
    const bot: BotDefaultsRow = { larkAppId: 'app_example', cliId: 'pi', replyFooterCostSupported: true };
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(React.createElement(CardBehaviorSection, { bot, putCardPref })); });
    const toggle = (name: string) => renderer.root.findByProps({ 'data-action': 'toggle-' + name });
    const check = (name: string) => act(async () => toggle(name).props.onChange({ currentTarget: { checked: true } }));
    const preview = () => renderer.root.findByType('output').children.join('');
    try {
      expect(toggle('replyFooterCost').props.checked).toBe(false);
      await check('replyFooterCost');
      const compact = { enabled: true, mode: 'compact', currency: 'usd', showSessionTotal: false } as const;
      expect(putCardPref).toHaveBeenLastCalledWith({ replyFooterCost: compact });
      expect(preview().match(/\$/g)).toHaveLength(1);
      expect(preview()).not.toContain('%');
      await check('turn-total');
      expect(preview().match(/\$/g)).toHaveLength(2);
      const select = (field: string, value: string) => act(async () => renderer.root
        .findByProps({ 'data-input': field }).props.onChange({ currentTarget: { value } }));
      await select('turn-mode', 'detailed');
      expect(preview()).toContain('75%');
      expect(preview().match(/\$/g)).toHaveLength(2);
      putCardPref.mockResolvedValueOnce({ ok: false, status: 503, body: {} });
      await select('turn-currency', 'cny');
      expect(preview()).not.toContain('¥');
      expect(patchCardPrefsFromBody({ ...bot, replyFooterCost: compact }, {}, { replyFooterBrand: true })
        .replyFooterCost).toEqual(compact);
    } finally {
      await act(async () => renderer.unmount());
    }
  });

  it('saves independently, rolls back failures and reflects refreshed preferences', async () => {
    let fail = false;
    const putCardPref = vi.fn(async () => ({ ok: !fail, status: fail ? 503 : 200, body: {} }));
    const bot: BotDefaultsRow = { larkAppId: 'cli_console', cliId: 'codex' };
    const element = (row: BotDefaultsRow) => React.createElement(CardBehaviorSection, { bot: row, putCardPref });
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(element(bot)); });
    const toggle = () => renderer.root.findByProps({ 'data-action': 'toggle-replyFooterConsole' });
    const set = async (checked: boolean) => act(async () => toggle().props.onChange({ currentTarget: { checked } }));
    try {
      expect(toggle().props.checked).toBe(true);
      await set(false);
      expect(putCardPref).toHaveBeenLastCalledWith({ replyFooterConsole: false });
      expect(toggle().props.checked).toBe(false);
      fail = true;
      await set(true);
      expect(toggle().props.checked).toBe(false);
      await act(async () => renderer.update(element({ ...bot, replyFooterConsole: false, replyFooterBrand: false })));
      expect(toggle().props.checked).toBe(false);
      expect(toggle().props.disabled).toBe(false);
      await act(async () => renderer.update(element({ ...bot, replyFooterConsole: false, replyFooterEnabled: false })));
      expect(toggle().props.checked).toBe(false);
      await act(async () => renderer.update(element({ ...bot, replyFooterConsole: true })));
      expect(toggle().props.checked).toBe(true);
    } finally { await act(async () => renderer.unmount()); }
  });

  it('defaults the short session ID to off and tracks saves, refreshes and resets', async () => {
    const bot = { larkAppId: 'cli_session' };
    const putCardPref = vi.fn(async () => ({ ok: true, status: 200, body: {} }));
    const element = (row: BotDefaultsRow) => React.createElement(CardBehaviorSection, { bot: row, putCardPref });
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(element(bot)); });
    const toggle = () => renderer.root.findByProps({ 'data-action': 'toggle-replyFooterSession' });
    try {
      expect(toggle().props.checked).toBe(false);
      await act(async () => toggle().props.onChange({ currentTarget: { checked: true } }));
      expect(putCardPref).toHaveBeenCalledWith({ replyFooterSession: true });
      expect(toggle().props.checked).toBe(true);
      const saved = { ...bot, replyFooterSession: true };
      const payload = botDefaultsPayload(saved, saved);
      expect(payload.replyFooterSession).toBe(true);
      const enabled = patchCardPrefsFromBody(bot, payload);
      expect(botModifiedSectionIds(enabled).has('card-behavior')).toBe(true);
      await act(async () => renderer.update(element(enabled)));
      const reset = patchCardPrefsFromBody(enabled, {});
      expect(botModifiedSectionIds(reset).has('card-behavior')).toBe(false);
      await act(async () => renderer.update(element(reset)));
      expect(toggle().props.checked).toBe(false);
    } finally { await act(async () => renderer.unmount()); }
  });

  it('keeps offline footer overrides and ignores stale fields from unrelated saves', () => {
    const saved = { larkAppId: 'cli_session', replyFooterSession: true, replyFooterBrand: false };
    expect(botDefaultsPayload(saved, sparseOverridesFromRawBotConfig(saved))).toMatchObject(saved);
    const late = patchCardPrefsFromBody(saved, { replyFooterBrand: true }, { disableStreamingCard: true });
    expect(late).toMatchObject(saved);
    const reset = patchCardPrefsFromBody(late, { replyFooterBrand: true }, { replyFooterSession: false });
    expect(reset).toMatchObject({ replyFooterSession: false, replyFooterBrand: false });
  });

  it('carries the preference through payloads and default-restoring responses', () => {
    const base = { larkAppId: 'cli_console', replyFooterConsole: false };
    expect(botDefaultsPayload(base, base).replyFooterConsole).toBe(false);
    expect(patchCardPrefsFromBody(base, { replyFooterConsole: false }).replyFooterConsole).toBe(false);
    expect(patchCardPrefsFromBody(base, {}).replyFooterConsole).toBe(true);
  });

  it('toggles replyFooterTokens and saves/clears replyFooterTemplate with stale-patch isolation', async () => {
    const bot: BotDefaultsRow = { larkAppId: 'cli_tpl', cliId: 'codex' };
    const putCardPref = vi.fn(async () => ({ ok: true, status: 200, body: {} }));
    const element = (row: BotDefaultsRow) => React.createElement(CardBehaviorSection, { bot: row, putCardPref });
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(element(bot)); });
    try {
      const tokensToggle = () => renderer.root.findByProps({ 'data-action': 'toggle-replyFooterTokens' });
      expect(tokensToggle().props.checked).toBe(false);
      await act(async () => tokensToggle().props.onChange({ currentTarget: { checked: true } }));
      expect(putCardPref).toHaveBeenLastCalledWith({ replyFooterTokens: true });

      const input = () => renderer.root.findByProps({ 'data-input': 'replyFooterTemplate' });
      const saveBtn = () => renderer.root.findByProps({ 'data-action': 'save-replyFooterTemplate' });
      await act(async () => input().props.onChange({ currentTarget: { value: '{model} · {cost} · {extra}' } }));
      await act(async () => saveBtn().props.onClick());
      expect(putCardPref).toHaveBeenLastCalledWith({ replyFooterTemplate: '{model} · {cost} · {extra}' });

      const clearBtn = () => renderer.root.findByProps({ 'data-action': 'clear-replyFooterTemplate' });
      await act(async () => clearBtn().props.onClick());
      expect(putCardPref).toHaveBeenLastCalledWith({ replyFooterTemplate: null });

      const saved: BotDefaultsRow = { larkAppId: 'cli_tpl', replyFooterTokens: true, replyFooterTemplate: '{model} · {cost}' };
      expect(botModifiedSectionIds(saved).has('card-behavior')).toBe(true);
      const late = patchCardPrefsFromBody(saved, {}, { disableStreamingCard: true });
      expect(late.replyFooterTemplate).toBe('{model} · {cost}');
      expect(late.replyFooterTokens).toBe(true);
      const cleared = patchCardPrefsFromBody(late, {}, { replyFooterTemplate: null });
      expect(cleared.replyFooterTemplate).toBeUndefined();
    } finally { await act(async () => renderer.unmount()); }
  });

  it('keeps an unsaved template draft when an unrelated footer toggle refreshes the row', async () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    const bot: BotDefaultsRow = { larkAppId: 'cli_draft', cliId: 'codex' };
    const element = (row: BotDefaultsRow) => React.createElement(CardBehaviorSection, { bot: row, putCardPref: vi.fn(async () => ({ ok: true, status: 200, body: {} })) });
    await act(async () => { renderer = TestRenderer.create(element(bot)); });
    try {
      const input = () => renderer.root.findByProps({ 'data-input': 'replyFooterTemplate' });
      await act(async () => input().props.onChange({ currentTarget: { value: '{model} · unsaved-draft' } }));
      expect(input().props.value).toBe('{model} · unsaved-draft');

      // Another footer switch is saved and the parent refreshes the row (new
      // boolean value, saved template still absent). The draft must survive.
      await act(async () => renderer.update(element({ ...bot, replyFooterTokens: true })));
      expect(input().props.value).toBe('{model} · unsaved-draft');

      // A refresh that carries a newly-saved template does sync the draft.
      await act(async () => renderer.update(element({ ...bot, replyFooterTokens: true, replyFooterTemplate: '{model} · {cost}' })));
      expect(input().props.value).toBe('{model} · {cost}');
    } finally { await act(async () => renderer.unmount()); }
  });

  it.each(['wecom', 'dingtalk'] as const)('hides unsupported console and session controls for %s', async provider => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(React.createElement(CardBehaviorSection, {
      bot: { larkAppId: 'cli_other', provider }, putCardPref: vi.fn(),
      supportedFields: botProfileCapabilities(provider).cardFields,
    })); });
    try {
      expect(renderer.root.findAllByProps({ 'data-action': 'toggle-replyFooterConsole' })).toHaveLength(0);
      expect(renderer.root.findAllByProps({ 'data-action': 'toggle-replyFooterSession' })).toHaveLength(0);
      expect(renderer.root.findAllByProps({ 'data-action': 'toggle-replyFooterTokens' })).toHaveLength(0);
      expect(renderer.root.findAllByProps({ 'data-input': 'replyFooterTemplate' })).toHaveLength(0);
    } finally { await act(async () => renderer.unmount()); }
  });
});
