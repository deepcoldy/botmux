import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { CardBehaviorSection, patchCardPrefsFromBody } from '../src/dashboard/web/bot-defaults-page.js';
import { botModifiedSectionIds, type BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock('../src/dashboard/web/toast.js', () => ({ toast: vi.fn() }));

describe('foldBackgroundUpdates Dashboard toggle', () => {
  it.each([[undefined, true], [true, true], [false, false]] as const)('renders the configured value on the first frame before effects run', (value, expected) => {
    const html = renderToStaticMarkup(React.createElement(CardBehaviorSection, {
      bot: { larkAppId: 'cli_fold_ssr', foldBackgroundUpdates: value },
      putCardPref: vi.fn(),
    }));
    const input = html.split('<input').find(part => part.includes('data-action="toggle-fold-background-updates"'))?.split('>')[0];
    expect(input).toBeDefined();
    expect(input!.includes('checked=""')).toBe(expected);
  });

  it('defaults on, marks only explicit off as modified, saves, rolls back, and syncs across bot switches', async () => {
    expect(botModifiedSectionIds({ larkAppId: 'app' }).has('card-behavior')).toBe(false);
    expect(botModifiedSectionIds({ larkAppId: 'app', foldBackgroundUpdates: true }).has('card-behavior')).toBe(false);
    expect(botModifiedSectionIds({ larkAppId: 'app', foldBackgroundUpdates: false }).has('card-behavior')).toBe(true);

    let fail = false;
    const putCardPref = vi.fn(async () => ({ ok: !fail, status: fail ? 503 : 200, body: {} }));
    const bot: BotDefaultsRow = { larkAppId: 'cli_fold_ui' };
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(CardBehaviorSection, { bot, putCardPref }));
    });
    const toggle = () => renderer.root.findByProps({ 'data-action': 'toggle-fold-background-updates' });
    try {
      expect(toggle().props.checked).toBe(true);
      await act(async () => toggle().props.onChange({ currentTarget: { checked: false } }));
      expect(putCardPref).toHaveBeenLastCalledWith({ foldBackgroundUpdates: false });
      expect(toggle().props.checked).toBe(false);

      fail = true;
      await act(async () => toggle().props.onChange({ currentTarget: { checked: true } }));
      expect(putCardPref).toHaveBeenLastCalledWith({ foldBackgroundUpdates: true });
      expect(toggle().props.checked).toBe(false);

      for (const [value, expected] of [[true, true], [false, false], [undefined, true]] as const) {
        await act(async () => renderer.update(React.createElement(CardBehaviorSection, {
          bot: { ...bot, foldBackgroundUpdates: value },
          putCardPref,
        })));
        expect(toggle().props.checked).toBe(expected);
      }

      expect(patchCardPrefsFromBody({ ...bot, foldBackgroundUpdates: false }, { foldBackgroundUpdates: true }).foldBackgroundUpdates).toBe(true);
    } finally {
      await act(async () => renderer.unmount());
    }
  });
});
