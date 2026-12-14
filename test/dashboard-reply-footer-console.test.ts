import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { CardBehaviorSection, patchCardPrefsFromBody } from '../src/dashboard/web/bot-defaults-page.js';
import { botDefaultsPayload } from '../src/dashboard/bot-payload.js';
import { type BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';
import { botProfileCapabilities } from '../src/dashboard/web/providers/profile.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe('reply footer console link control', () => {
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

  it('carries the preference through payloads and default-restoring responses', () => {
    const base = { larkAppId: 'cli_console', replyFooterConsole: false };
    expect(botDefaultsPayload(base, base).replyFooterConsole).toBe(false);
    expect(patchCardPrefsFromBody(base, { replyFooterConsole: false }).replyFooterConsole).toBe(false);
    expect(patchCardPrefsFromBody(base, {}).replyFooterConsole).toBe(true);
  });

  it.each(['wecom', 'dingtalk'] as const)('does not offer an unused console link control for %s', async provider => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(React.createElement(CardBehaviorSection, {
      bot: { larkAppId: 'cli_other', provider }, putCardPref: vi.fn(),
      supportedFields: botProfileCapabilities(provider).cardFields,
    })); });
    try { expect(renderer.root.findAllByProps({ 'data-action': 'toggle-replyFooterConsole' })).toHaveLength(0); }
    finally { await act(async () => renderer.unmount()); }
  });
});
