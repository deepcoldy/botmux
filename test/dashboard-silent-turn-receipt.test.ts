import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import { CardBehaviorSection, patchCardPrefsFromBody } from '../src/dashboard/web/bot-defaults-page.js';
import type { BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock('../src/dashboard/web/toast.js', () => ({ toast: vi.fn() }));

it('renders the silent-turn receipt switch from bot config, saves it, and maps the response', async () => {
  const putCardPref = vi.fn(async () => ({ ok: true, status: 200, body: { silentTurnReceipt: false } }));
  const bot: BotDefaultsRow = { larkAppId: 'cli_silent_receipt_ui', silentTurnReceipt: true };
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(React.createElement(CardBehaviorSection, { bot, putCardPref }));
  });
  const toggle = () => renderer.root.findByProps({ 'data-action': 'toggle-silent-turn-receipt' });
  try {
    // Default-on payload (absent key) renders checked.
    expect(toggle().props.checked).toBe(true);

    await act(async () => toggle().props.onChange({ currentTarget: { checked: false } }));
    expect(putCardPref).toHaveBeenLastCalledWith({ silentTurnReceipt: false });
    expect(toggle().props.checked).toBe(false);

    await act(async () => renderer.update(React.createElement(CardBehaviorSection, {
      bot: { ...bot, silentTurnReceipt: false },
      putCardPref,
    })));
    expect(toggle().props.checked).toBe(false);

    await act(async () => toggle().props.onChange({ currentTarget: { checked: true } }));
    expect(putCardPref).toHaveBeenLastCalledWith({ silentTurnReceipt: true });

    expect(
      patchCardPrefsFromBody({ ...bot, silentTurnReceipt: true }, { silentTurnReceipt: false })
        .silentTurnReceipt,
    ).toBe(false);
  } finally {
    await act(async () => renderer.unmount());
  }
});
