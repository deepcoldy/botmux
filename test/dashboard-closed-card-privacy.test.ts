import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { BotDefaultsPage, CardBehaviorSection, patchCardPrefsFromBody } from '../src/dashboard/web/bot-defaults-page.js';
import type { BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';
import { botDefaultsPayload, sparseOverridesFromRawBotConfig } from '../src/dashboard/bot-payload.js';
import { store } from '../src/dashboard/web/store.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock('../src/dashboard/web/toast.js', () => ({ toast: vi.fn() }));

describe('closed card privacy Dashboard options', () => {
  const draftCases = (['hideClosedCardWorkingDir', 'hideClosedCardResumeCommand'] as const)
    .flatMap(field => (['ok', '400', '503', 'network', 'other_saved'] as const).map(outcome => ({ field, outcome })));
  it.each(draftCases)('$field preserves other drafts during a delayed $outcome save, reading back only uncertain results', async ({ field, outcome }) => {
    const appId = 'cli_privacy_preserve_draft';
    let server = { larkAppId: appId, cliId: 'codex', disableStreamingCard: false,
      brandLabel: 'Saved label', cardVisibilityWritePending: false, hideClosedCardWorkingDir: false, hideClosedCardResumeCommand: false };
    let reads = 0;
    let captured!: () => void;
    let release!: () => void;
    const reached = new Promise<void>(resolve => { captured = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/bots') { reads++; return Response.json({ bots: [{ ...server }] }); }
      if (url === `/api/bots/${appId}/card-prefs` && init?.method === 'PUT') {
        const response = { ...server, ...JSON.parse(String(init.body)) };
        captured(); await blocked;
        if (outcome === '400') return Response.json({}, { status: 400 });
        if (outcome === '503') return Response.json({}, { status: 503 });
        if (outcome === 'network') throw new Error('fixture save network failure');
        server = { ...server, [field]: response[field] };
        return Response.json({ ok: true, ...response });
      }
      if (url === `/api/bots/${appId}/brand-label` && init?.method === 'PUT') {
        server = { ...server, ...JSON.parse(String(init.body)) };
        return Response.json({ ok: true, brandLabel: server.brandLabel });
      }
      return Response.json({}, { status: 404 });
    });
    let renderer!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => { renderer = TestRenderer.create(React.createElement(BotDefaultsPage)); });
      await act(async () => renderer.root.findByProps({ id: 'bd-tab-cards' }).props.onClick());
      const draft = () => renderer.root.findByProps({ 'data-input': 'brandLabel' });
      await act(async () => draft().props.onChange({ currentTarget: { value: 'Unsaved label' } }));
      const action = field === 'hideClosedCardWorkingDir' ? 'toggle-hide-closed-card-working-dir' : 'toggle-hide-closed-card-resume-command';
      await act(async () => {
        renderer.root.findByProps({ 'data-action': action }).props.onChange({ currentTarget: { checked: true } });
        await reached;
      });
      expect(draft().props.value).toBe('Unsaved label');
      if (outcome === 'other_saved') {
        await act(async () => renderer.root.findByProps({ 'data-action': 'save-brand' }).props.onClick());
        expect(server.brandLabel).toBe('Unsaved label');
      }
      await act(async () => release());
      const saved = outcome === 'ok' || outcome === 'other_saved';
      expect(server[field]).toBe(saved);
      expect(renderer.root.findByProps({ 'data-action': action }).props.checked).toBe(saved);
      expect(renderer.root.findByProps({ 'data-action': action }).props.disabled).toBe(!saved && outcome !== '400');
      expect(draft().props.value).toBe('Unsaved label');
      expect(reads).toBe(saved || outcome === '400' ? 1 : 2);
    } finally {
      release();
      if (renderer) await act(async () => renderer.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('applies a submitted privacy field without replacing its unsubmitted peer', () => {
    const bot: BotDefaultsRow = { larkAppId: 'cli_partial_privacy', hideClosedCardWorkingDir: true, hideClosedCardResumeCommand: true };
    const response = { hideClosedCardWorkingDir: false, hideClosedCardResumeCommand: false };
    expect(patchCardPrefsFromBody(bot, response, { hideClosedCardWorkingDir: false }))
      .toMatchObject({ hideClosedCardWorkingDir: false, hideClosedCardResumeCommand: true });
    expect(patchCardPrefsFromBody(bot, response, { hideClosedCardResumeCommand: false }))
      .toMatchObject({ hideClosedCardWorkingDir: true, hideClosedCardResumeCommand: false });
  });

  it.each(['unrelated', 'privacy', 'privacy_same_snapshot', 'privacy_auto_503_cwd', 'privacy_auto_network_cwd', 'privacy_auto_503_resume', 'privacy_auto_network_resume'] as const)('keeps newer privacy choices when a delayed %s save response arrives after a refresh', async kind => {
    const appId = 'cli_privacy_late_response';
    const automatic = kind.includes('_auto_');
    const action = kind === 'unrelated' ? 'toggle-quiet-resume-notice'
      : kind.endsWith('_resume') ? 'toggle-hide-closed-card-resume-command' : 'toggle-hide-closed-card-working-dir';
    const expectedDir = kind === 'unrelated' || automatic;
    const expectedPeer = kind !== 'privacy_same_snapshot';
    let server = { larkAppId: appId, cliId: 'codex', disableStreamingCard: false,
      hideClosedCardWorkingDir: false, hideClosedCardResumeCommand: false, cardVisibilityWritePending: false, suppressResumeSuccessNotice: false };
    let now = Date.parse('2026-12-05T00:00:00Z');
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let captured!: () => void;
    let release!: () => void;
    const reached = new Promise<void>(resolve => { captured = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/bots') return Response.json({ bots: [{ ...server }] });
      if (url === `/api/bots/${appId}/card-prefs` && init?.method === 'PUT') {
        server = { ...server, ...JSON.parse(String(init.body)) };
        const response = { ...server };
        captured();
        await blocked;
        if (kind.includes('_503')) return Response.json({ error: 'fixture late save failure' }, { status: 503 });
        if (kind.includes('_network')) throw new Error('fixture late network failure');
        return Response.json({ ok: true, ...response });
      }
      return Response.json({}, { status: 404 });
    });
    let renderer!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => { renderer = TestRenderer.create(React.createElement(BotDefaultsPage)); });
      await act(async () => renderer.root.findByProps({ id: 'bd-tab-cards' }).props.onClick());
      const toggle = (action: string) => renderer.root.findByProps({ 'data-action': action });
      await act(async () => {
        toggle(action).props.onChange({ currentTarget: { checked: true } });
        await reached;
      });
      now += 1_000;
      server = { ...server, hideClosedCardWorkingDir: expectedDir, hideClosedCardResumeCommand: expectedPeer };
      {
        await act(async () => {
          if (automatic) store.applySse('bots.changed', { digest: kind });
          else await renderer.root.findByProps({ id: 'bd-refresh', type: 'button' }).props.onClick();
        });
      }
      if (kind !== 'privacy_same_snapshot') expect(toggle('toggle-hide-closed-card-working-dir').props.checked).toBe(expectedDir);
      await act(async () => { release(); });
      expect(toggle(action).props.disabled).toBe(false);
      expect(toggle('toggle-hide-closed-card-working-dir').props.checked).toBe(expectedDir);
      expect(toggle('toggle-hide-closed-card-resume-command').props.checked).toBe(expectedPeer);
    } finally {
      release();
      if (renderer) await act(async () => renderer.unmount());
      vi.unstubAllGlobals();
      clock.mockRestore();
    }
  });

  it.each([
    { raw: { disableStreamingCard: true }, disabled: true, mode: 'legacy' },
    { raw: { replyCardMode: 'final-only', disableStreamingCard: false }, disabled: true, mode: 'unified' },
    { raw: { disableStreamingCard: false }, disabled: false, mode: 'legacy' },
    { raw: { disableStreamingCard: 'true' }, disabled: false, mode: 'legacy' },
    { raw: { replyCardMode: 'unified', disableStreamingCard: false }, disabled: false, mode: 'unified' },
    { raw: { replyCardMode: 'invalid' }, disabled: false, mode: 'legacy' },
  ])('keeps offline option visibility aligned with saved status-card settings: $raw', async ({ raw, disabled, mode }) => {
    const bot = botDefaultsPayload({ larkAppId: 'cli_offline' }, sparseOverridesFromRawBotConfig({
      ...raw, hideClosedCardWorkingDir: true, hideClosedCardResumeCommand: true,
    })) as BotDefaultsRow;
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(CardBehaviorSection, {
        bot, putCardPref: vi.fn(),
      }));
    });
    try {
      expect(renderer.root.findAllByProps({ 'data-closed-card-options': true })).toHaveLength(disabled ? 0 : 1);
      expect(bot).toMatchObject({ disableStreamingCard: disabled, replyCardMode: mode, hideClosedCardWorkingDir: true, hideClosedCardResumeCommand: true });
    } finally { await act(async () => renderer.unmount()); }
  });

  it('shows options only with separate status on, retains choices across mode switches, and rolls back failed saves', async () => {
    let fail = false;
    const putCardPref = vi.fn(async () => ({ ok: !fail, status: fail ? 503 : 200, body: {} }));
    const bot: BotDefaultsRow = { larkAppId: 'cli_privacy_ui', disableStreamingCard: true };
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(React.createElement(CardBehaviorSection, { bot, putCardPref })); });
    const options = () => renderer.root.findAllByProps({ 'data-closed-card-options': true });
    const toggle = (name: string) => renderer.root.findByProps({ 'data-action': name });
    const setStatus = async (checked: boolean) => act(async () => toggle('toggle-disable-streaming').props.onChange({ currentTarget: { checked } }));
    try {
      expect(options()).toHaveLength(0);
      await setStatus(true);
      expect(options()).toHaveLength(1);
      for (const [field, action] of [
        ['hideClosedCardWorkingDir', 'toggle-hide-closed-card-working-dir'],
        ['hideClosedCardResumeCommand', 'toggle-hide-closed-card-resume-command'],
      ]) {
        expect(toggle(action).props.checked).toBe(false);
        await act(async () => toggle(action).props.onChange({ currentTarget: { checked: true } }));
        expect(putCardPref).toHaveBeenLastCalledWith({ [field]: true });
        expect(toggle(action).props.checked).toBe(true);
        fail = true;
        await act(async () => toggle(action).props.onChange({ currentTarget: { checked: false } }));
        expect(toggle(action).props.checked).toBe(true);
        fail = false;
      }
      await setStatus(false);
      expect(options()).toHaveLength(0);
      expect(putCardPref).toHaveBeenLastCalledWith({ disableStreamingCard: true });
      await setStatus(true);
      expect(toggle('toggle-hide-closed-card-working-dir').props.checked).toBe(true);
      expect(toggle('toggle-hide-closed-card-resume-command').props.checked).toBe(true);
      await act(async () => renderer.update(React.createElement(CardBehaviorSection, { bot: { ...bot, disableStreamingCard: false, hideClosedCardWorkingDir: false, hideClosedCardResumeCommand: false }, putCardPref })));
      expect(toggle('toggle-hide-closed-card-working-dir').props.checked).toBe(false);
      expect(toggle('toggle-hide-closed-card-resume-command').props.checked).toBe(false);
      const patch = { hideClosedCardWorkingDir: true, hideClosedCardResumeCommand: true };
      expect(patchCardPrefsFromBody(bot, patch)).toMatchObject(patch);
      for (const provider of ['wecom', 'dingtalk'] as const) {
        await act(async () => renderer.update(React.createElement(CardBehaviorSection, { bot: { ...bot, disableStreamingCard: false, provider }, putCardPref })));
        expect(options()).toHaveLength(0);
      }
    } finally { await act(async () => renderer.unmount()); }
  });
});
