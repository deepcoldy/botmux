import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { CardBehaviorSection, patchCardPrefsFromBody } from '../src/dashboard/web/bot-defaults-page.js';
import { botDefaultsPayload } from '../src/dashboard/bot-payload.js';
import { type BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';
import { botProfileCapabilities } from '../src/dashboard/web/providers/profile.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe('reasoning effort source display control', () => {
  it('opts into compact footers, rolls back failed writes and reflects a cleared preference', async () => {
    const putCardPref = vi.fn(async () => ({ ok: true, status: 200, body: {} }));
    const bot: BotDefaultsRow = { larkAppId: 'cli_compact', cliId: 'codex-app' };
    const element = (row: BotDefaultsRow) => React.createElement(CardBehaviorSection, { bot: row, putCardPref });
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(element(bot)); });
    const toggle = () => renderer.root.findByProps({ 'data-action': 'toggle-replyFooterCompact' });
    const set = async (checked: boolean) => act(async () => toggle().props.onChange({ currentTarget: { checked } }));
    try {
      expect(toggle().props.checked).toBe(false);
      await set(true);
      expect(putCardPref).toHaveBeenLastCalledWith({ replyFooterCompact: true });
      const saved = { ...bot, replyFooterCompact: true };
      expect(botDefaultsPayload(saved, saved).replyFooterCompact).toBe(true);
      await act(async () => renderer.update(element(saved)));
      putCardPref.mockResolvedValueOnce({ ok: false, status: 503, body: {} });
      await set(false);
      expect(toggle().props.checked).toBe(true);
      await act(async () => renderer.update(element(patchCardPrefsFromBody(saved, {}))));
      expect(toggle().props.checked).toBe(false);
    } finally { await act(async () => renderer.unmount()); }
  });

  it('saves independently, rolls back failures and reflects refreshed preferences', async () => {
    let fail = false;
    const putCardPref = vi.fn(async () => ({ ok: !fail, status: fail ? 503 : 200, body: {} }));
    const bot: BotDefaultsRow = { larkAppId: 'cli_source', cliId: 'codex' };
    const element = (row: BotDefaultsRow) => React.createElement(CardBehaviorSection, { bot: row, putCardPref });
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(element(bot)); });
    const toggle = () => renderer.root.findByProps({ 'data-action': 'toggle-replyFooterEffortSource' });
    const set = async (checked: boolean) => act(async () => toggle().props.onChange({ currentTarget: { checked } }));
    try {
      expect(toggle().props.checked).toBe(true);
      await set(false);
      expect(putCardPref).toHaveBeenLastCalledWith({ replyFooterEffortSource: false });
      expect(toggle().props.checked).toBe(false);
      fail = true;
      await set(true);
      expect(toggle().props.checked).toBe(false);
      await act(async () => renderer.update(element({ ...bot, replyFooterEffortSource: false, replyFooterModel: false })));
      expect(toggle().props.checked).toBe(false);
      expect(toggle().props.disabled).toBe(false);
      await act(async () => renderer.update(element({ ...bot, replyFooterEffortSource: false, replyFooterEnabled: false })));
      expect(toggle().props.checked).toBe(false);
      await act(async () => renderer.update(element({ ...bot, replyFooterEffortSource: true })));
      expect(toggle().props.checked).toBe(true);
    } finally { await act(async () => renderer.unmount()); }
  });

  it('carries the preference through payloads and default-restoring responses', () => {
    const base = { larkAppId: 'cli_source', replyFooterEffortSource: false };
    expect(botDefaultsPayload(base, base).replyFooterEffortSource).toBe(false);
    expect(patchCardPrefsFromBody(base, { replyFooterEffortSource: false }).replyFooterEffortSource).toBe(false);
    expect(patchCardPrefsFromBody(base, {}).replyFooterEffortSource).toBe(true);
  });

  it.each(['wecom', 'dingtalk'] as const)('does not offer an unused source control for %s', async provider => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(React.createElement(CardBehaviorSection, {
      bot: { larkAppId: 'cli_other', provider }, putCardPref: vi.fn(),
      supportedFields: botProfileCapabilities(provider).cardFields,
    })); });
    try {
      expect(renderer.root.findAllByProps({ 'data-action': 'toggle-replyFooterCompact' })).toHaveLength(0);
      expect(renderer.root.findAllByProps({ 'data-action': 'toggle-replyFooterEffortSource' })).toHaveLength(0); }
    finally { await act(async () => renderer.unmount()); }
  });
});
