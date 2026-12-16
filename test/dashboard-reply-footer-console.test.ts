import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { CardBehaviorSection, patchCardPrefsFromBody } from '../src/dashboard/web/bot-defaults-page.js';
import { botDefaultsPayload, sparseOverridesFromRawBotConfig } from '../src/dashboard/bot-payload.js';
import { botModifiedSectionIds, type BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';
import { botProfileCapabilities } from '../src/dashboard/web/providers/profile.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe('reply footer controls', () => {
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

  it.each(['wecom', 'dingtalk'] as const)('hides unsupported console and session controls for %s', async provider => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(React.createElement(CardBehaviorSection, {
      bot: { larkAppId: 'cli_other', provider }, putCardPref: vi.fn(),
      supportedFields: botProfileCapabilities(provider).cardFields,
    })); });
    try {
      expect(renderer.root.findAllByProps({ 'data-action': 'toggle-replyFooterConsole' })).toHaveLength(0);
      expect(renderer.root.findAllByProps({ 'data-action': 'toggle-replyFooterSession' })).toHaveLength(0);
    } finally { await act(async () => renderer.unmount()); }
  });
});
