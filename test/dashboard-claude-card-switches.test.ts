/**
 * The two Claude Code switches in the Dashboard's card section: effort changes
 * applying at once (claudeEffortApplyNow) and the Advisor picker
 * (claudeAdvisorButton). Both are off unless saved as true and only shown for
 * Claude Code bots.
 */
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { botDefaultsPayload } from '../src/dashboard/bot-payload.js';
import { CardBehaviorSection, patchCardPrefsFromBody } from '../src/dashboard/web/bot-defaults-page.js';
import { botModifiedSectionIds, type BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock('../src/dashboard/web/toast.js', () => ({ toast: vi.fn() }));

describe.each([
  ['claudeEffortApplyNow', 'toggle-claude-effort-apply-now'],
  ['claudeAdvisorButton', 'toggle-claude-advisor-button'],
] as const)('Dashboard switch %s', (key, action) => {
  it('is off unless saved as true; on marks the card section as changed', () => {
    expect(botDefaultsPayload({ larkAppId: 'app' }, {})[key]).toBe(false);
    expect(botDefaultsPayload({ larkAppId: 'app' }, { [key]: 'yes' })[key]).toBe(false);
    expect(botDefaultsPayload({ larkAppId: 'app' }, { [key]: true })[key]).toBe(true);
    expect(botModifiedSectionIds({ larkAppId: 'app' }).has('card-behavior')).toBe(false);
    expect(botModifiedSectionIds({ larkAppId: 'app', [key]: true }).has('card-behavior')).toBe(true);
  });

  it('shows the saved value for Claude Code, saves a flip, rolls back a failed save, and is absent for Codex', async () => {
    let fail = false;
    const putCardPref = vi.fn(async () => ({ ok: !fail, status: fail ? 503 : 200, body: {} }));
    const bot: BotDefaultsRow = { larkAppId: 'cli_claude_switch', cliId: 'claude-code', [key]: true };
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(React.createElement(CardBehaviorSection, { bot, putCardPref })); });
    const toggle = () => renderer.root.findByProps({ 'data-action': action });
    try {
      expect(toggle().props.checked).toBe(true);
      await act(async () => toggle().props.onChange({ currentTarget: { checked: false } }));
      expect(putCardPref).toHaveBeenLastCalledWith({ [key]: false });
      expect(toggle().props.checked).toBe(false);
      fail = true;
      await act(async () => toggle().props.onChange({ currentTarget: { checked: true } }));
      expect(putCardPref).toHaveBeenLastCalledWith({ [key]: true });
      expect(toggle().props.checked).toBe(false);
      expect(patchCardPrefsFromBody({ ...bot, [key]: false }, { [key]: true })[key]).toBe(true);
      // A value saved elsewhere (another tab, /botconfig) shows when the row refreshes.
      await act(async () => renderer.update(React.createElement(CardBehaviorSection, { bot: { ...bot, [key]: false }, putCardPref })));
      await act(async () => renderer.update(React.createElement(CardBehaviorSection, { bot: { ...bot, [key]: true }, putCardPref })));
      expect(toggle().props.checked).toBe(true);

      await act(async () => renderer.update(React.createElement(CardBehaviorSection, { bot: { ...bot, cliId: 'codex' }, putCardPref })));
      expect(renderer.root.findAllByProps({ 'data-action': action })).toHaveLength(0);
    } finally { await act(async () => renderer.unmount()); }
  });
});

describe('replyCardNextStep / replyCardRecap default-ON Dashboard state', () => {
  it('marks the card-behavior section customized only by an explicit false, not by the default-on value', () => {
    // The payload projects absent/true to true; the dirty marker must treat
    // that as default (no badge), and only === false as a saved override.
    expect(botModifiedSectionIds({ larkAppId: 'app' } as BotDefaultsRow).has('card-behavior')).toBe(false);
    expect(botModifiedSectionIds({ larkAppId: 'app', replyCardNextStep: true, replyCardRecap: true } as BotDefaultsRow).has('card-behavior')).toBe(false);
    expect(botModifiedSectionIds({ larkAppId: 'app', replyCardNextStep: false } as BotDefaultsRow).has('card-behavior')).toBe(true);
    expect(botModifiedSectionIds({ larkAppId: 'app', replyCardRecap: false } as BotDefaultsRow).has('card-behavior')).toBe(true);
  });

  it('renders both toggles on for an absent/true row and off for explicit false', async () => {
    const putCardPref = vi.fn(async () => ({ ok: true }));
    const cases: Array<{ bot: Partial<BotDefaultsRow>; expected: boolean }> = [
      { bot: { larkAppId: 'app' }, expected: true },
      { bot: { larkAppId: 'app', replyCardNextStep: true, replyCardRecap: true }, expected: true },
      { bot: { larkAppId: 'app', replyCardNextStep: false, replyCardRecap: false }, expected: false },
    ];
    for (const c of cases) {
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(React.createElement(CardBehaviorSection, { bot: c.bot as BotDefaultsRow, putCardPref }));
      });
      try {
        expect(renderer.root.findByProps({ 'data-action': 'toggle-reply-card-next-step' }).props.checked).toBe(c.expected);
        expect(renderer.root.findByProps({ 'data-action': 'toggle-reply-card-recap' }).props.checked).toBe(c.expected);
      } finally {
        await act(async () => renderer.unmount());
      }
    }
  });
});
