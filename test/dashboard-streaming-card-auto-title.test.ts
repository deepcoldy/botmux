import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { CardBehaviorSection, patchCardPrefsFromBody } from '../src/dashboard/web/bot-defaults-page.js';
import type { BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock('../src/dashboard/web/toast.js', () => ({ toast: vi.fn() }));

describe('streamingCardAutoTitle Dashboard toggle', () => {
  it('shows the switch with the bot value, saves it, rolls back failed saves, and syncs across bot switches', async () => {
    let fail = false;
    const putCardPref = vi.fn(async () => ({ ok: !fail, status: fail ? 503 : 200, body: {} }));
    const bot: BotDefaultsRow = { larkAppId: 'cli_auto_title_ui' };
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(CardBehaviorSection, { bot, putCardPref }));
    });
    const toggle = () => renderer.root.findByProps({ 'data-action': 'toggle-streaming-card-auto-title' });
    try {
      expect(toggle().props.checked).toBe(false);
      await act(async () => toggle().props.onChange({ currentTarget: { checked: true } }));
      expect(putCardPref).toHaveBeenLastCalledWith({ streamingCardAutoTitle: true });
      expect(toggle().props.checked).toBe(true);

      fail = true;
      await act(async () => toggle().props.onChange({ currentTarget: { checked: false } }));
      expect(putCardPref).toHaveBeenLastCalledWith({ streamingCardAutoTitle: false });
      expect(toggle().props.checked).toBe(true);

      await act(async () => renderer.update(React.createElement(CardBehaviorSection, {
        bot: { ...bot, streamingCardAutoTitle: false },
        putCardPref,
      })));
      expect(toggle().props.checked).toBe(false);

      await act(async () => renderer.update(React.createElement(CardBehaviorSection, {
        bot: { ...bot, streamingCardAutoTitle: true },
        putCardPref,
      })));
      expect(toggle().props.checked).toBe(true);

      expect(patchCardPrefsFromBody({ ...bot, streamingCardAutoTitle: false }, { streamingCardAutoTitle: true }).streamingCardAutoTitle).toBe(true);
      expect(patchCardPrefsFromBody(
        { ...bot, streamingCardSharedTopicAiTitle: false },
        { streamingCardSharedTopicAiTitle: true },
      ).streamingCardSharedTopicAiTitle).toBe(true);
    } finally {
      await act(async () => renderer.unmount());
    }
  });

  it('reveals and persists streamingCardSharedTopicAiTitle when streamingCardAutoTitle is on', async () => {
    let fail = false;
    const putCardPref = vi.fn(async () => ({ ok: !fail, status: fail ? 503 : 200, body: {} }));
    const bot: BotDefaultsRow = {
      larkAppId: 'cli_shared_topic_ai_ui',
      streamingCardAutoTitle: false,
      streamingCardSharedTopicAiTitle: false,
    };
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(CardBehaviorSection, { bot, putCardPref }));
    });
    const findSubToggle = () => renderer.root.findAllByProps({ 'data-action': 'toggle-streaming-card-shared-topic-ai-title' });
    try {
      // The dependent row stays mounted (disabled) so the ⌘K field deep link
      // always lands on it; it is only operable once auto title is enabled.
      expect(findSubToggle()).toHaveLength(1);
      expect(findSubToggle()[0].props.disabled).toBe(true);

      await act(async () => renderer.update(React.createElement(CardBehaviorSection, {
        bot: { ...bot, streamingCardAutoTitle: true },
        putCardPref,
      })));
      expect(findSubToggle()).toHaveLength(1);
      expect(findSubToggle()[0].props.checked).toBe(false);
      expect(findSubToggle()[0].props.disabled).toBe(false);

      await act(async () => findSubToggle()[0].props.onChange({ currentTarget: { checked: true } }));
      expect(putCardPref).toHaveBeenLastCalledWith({ streamingCardSharedTopicAiTitle: true });
      expect(findSubToggle()[0].props.checked).toBe(true);

      fail = true;
      await act(async () => findSubToggle()[0].props.onChange({ currentTarget: { checked: false } }));
      expect(putCardPref).toHaveBeenLastCalledWith({ streamingCardSharedTopicAiTitle: false });
      expect(findSubToggle()[0].props.checked).toBe(true);
    } finally {
      await act(async () => renderer.unmount());
    }
  });
});
