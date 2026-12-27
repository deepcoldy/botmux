import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import { CardBehaviorSection, patchCardPrefsFromBody } from '../src/dashboard/web/bot-defaults-page.js';
import type { BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock('../src/dashboard/web/toast.js', () => ({ toast: vi.fn() }));

function renderSection(bot: BotDefaultsRow, putCardPref: ReturnType<typeof vi.fn>) {
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(React.createElement(CardBehaviorSection, { bot, putCardPref }));
  });
  return renderer;
}

it('offers the final reply format only for Lark default-mode bots and saves it', async () => {
  const putCardPref = vi.fn(async () => ({ ok: true, status: 200, body: {} }));
  const bot: BotDefaultsRow = { larkAppId: 'cli_final_reply', replyCardMode: 'legacy', finalReplyFormat: 'card' };
  const renderer = renderSection(bot, putCardPref);
  try {
    const field = renderer.root.findByProps({ 'data-input': 'finalReplyFormat' });
    const menu = renderer.root.findByProps({ id: 'bd-menu-finalReplyFormat' });
    expect(field.props.value).toBe('card');
    expect(menu.props.disabled).toBe(false);
    await act(async () => menu.props.onChange('post'));
    expect(putCardPref).toHaveBeenLastCalledWith({ finalReplyFormat: 'post' });

    await act(async () => renderer.update(React.createElement(CardBehaviorSection, {
      bot: { ...bot, replyCardMode: 'unified', finalReplyFormat: 'post' },
      putCardPref,
    })));
    const unifiedMenu = renderer.root.findByProps({ id: 'bd-menu-finalReplyFormat' });
    expect(unifiedMenu.props.disabled).toBe(true);
  } finally {
    await act(async () => renderer.unmount());
  }
});

it('hides the Lark-only format control for WeCom and API-only bots', async () => {
  const putCardPref = vi.fn(async () => ({ ok: true, status: 200, body: {} }));
  for (const bot of [
    { larkAppId: 'wecom_final_reply', provider: 'wecom', replyCardMode: 'legacy' },
    { larkAppId: 'api_final_reply', apiOnly: true, replyCardMode: 'legacy' },
  ] as BotDefaultsRow[]) {
    const renderer = renderSection(bot, putCardPref);
    try {
      expect(renderer.root.findAllByProps({ 'data-input': 'finalReplyFormat' })).toHaveLength(0);
    } finally {
      await act(async () => renderer.unmount());
    }
  }
});

it('preserves the saved format when an unrelated card preference response arrives', () => {
  const bot: BotDefaultsRow = { larkAppId: 'cli_final_reply', finalReplyFormat: 'post' };
  const patched = patchCardPrefsFromBody(
    { ...bot, finalReplyFormat: 'post' },
    { ok: true, replyCardMode: 'legacy' },
    { replyCardMode: 'legacy' },
  );
  expect(patched.finalReplyFormat).toBe('post');
  const echoed = patchCardPrefsFromBody(bot, { finalReplyFormat: 'card' }, { finalReplyFormat: 'card' });
  expect(echoed.finalReplyFormat).toBe('card');
});
