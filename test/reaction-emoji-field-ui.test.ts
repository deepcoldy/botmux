import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { zh } from '../src/dashboard/web/i18n-zh.js';
import { en } from '../src/dashboard/web/i18n-en.js';
import { registerDashboardDictionary } from '../src/dashboard/web/i18n.js';
import { ui } from '../src/dashboard/web/ui.js';
import { ReactionEmojiField } from '../src/dashboard/web/reaction-emoji-field.js';
import { CardBehaviorSection } from '../src/dashboard/web/bot-defaults-page.js';
import { PERSONAL_SUBSTITUTE_REACTION_EMOJI_RE } from '../src/core/personal-substitute-config.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
registerDashboardDictionary('zh', zh);
registerDashboardDictionary('en', en);

const activeRenderers: TestRenderer.ReactTestRenderer[] = [];

function stubBrowserLocaleGlobals(): void {
  vi.stubGlobal('window', {
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  vi.stubGlobal('document', { documentElement: { lang: '' } });
}

function textOf(node: TestRenderer.ReactTestInstance): string {
  return node.children
    .map(child => (typeof child === 'string' ? child : textOf(child)))
    .join('');
}

beforeEach(() => {
  stubBrowserLocaleGlobals();
  act(() => ui.setLocale('zh'));
});

afterEach(() => {
  for (const renderer of activeRenderers.splice(0)) act(() => renderer.unmount());
  stubBrowserLocaleGlobals();
  act(() => ui.setLocale('zh'));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mount(element: React.ReactElement): TestRenderer.ReactTestRenderer {
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(element);
  });
  activeRenderers.push(renderer);
  return renderer;
}

describe('ReactionEmojiField shared component', () => {
  it('renders localized meaning preview, case correction, quick picks, expandable catalog, and default reset in bot-defaults save mode', async () => {
    const onSave = vi.fn(async () => true);
    const renderer = mount(React.createElement(ReactionEmojiField, {
      field: 'receivedReactionEmoji',
      role: 'processing',
      title: '已收到表情',
      value: null,
      disabled: false,
      onSave,
    }));

    const input = () => renderer.root.findByProps({ 'data-input': 'receivedReactionEmoji' });
    const meaning = () => renderer.root.findByProps({ 'data-reaction-meaning': '' });
    const saveBtn = () => renderer.root.findByProps({ 'data-action': 'save-receivedReactionEmoji' });

    // Empty saved value previews the GoGoGo default in zh and highlights GoGoGo chip.
    expect(meaning().props['data-reaction-meaning-state']).toBe('default');
    expect(textOf(meaning())).toContain('GoGoGo');
    expect(textOf(meaning())).toContain('冲鸭');
    expect(renderer.root.findByProps({ 'data-reaction-chip': 'GoGoGo' }).props['data-selected']).toBe('true');

    // Switching locale updates the preview and chip labels to English.
    act(() => ui.setLocale('en'));
    expect(textOf(meaning())).toContain('GoGoGo');
    expect(textOf(meaning())).toContain('Go go go');
    act(() => ui.setLocale('zh'));

    // Wrong case input triggers a case-sensitivity hint with one-click correction.
    act(() => input().props.onChange({ currentTarget: { value: 'get' } }));
    const warning = renderer.root.findByProps({ 'data-reaction-case-warning': 'Get' });
    expect(textOf(warning)).toContain('Get');
    expect(textOf(warning)).toContain('收到');
    act(() => renderer.root.findByProps({ 'data-action': 'fix-case-receivedReactionEmoji' }).props.onClick());
    expect(input().props.value).toBe('Get');
    expect(meaning().props['data-reaction-meaning-state']).toBe('known');
    expect(textOf(meaning())).toContain('收到');

    // Expanding more emojis allows picking an item outside the primary 6 chips.
    expect(renderer.root.findAllByProps({ 'data-reaction-more': 'receivedReactionEmoji' })).toHaveLength(0);
    act(() => renderer.root.findByProps({ 'data-action': 'toggle-more-receivedReactionEmoji' }).props.onClick());
    expect(renderer.root.findByProps({ 'data-reaction-more': 'receivedReactionEmoji' })).toBeTruthy();
    act(() => renderer.root.findByProps({ 'data-reaction-chip': 'Fire' }).props.onClick());
    expect(input().props.value).toBe('Fire');
    expect(textOf(meaning())).toContain('火');

    // Unknown valid code stays saveable (free-text, not whitelist-locked).
    act(() => input().props.onChange({ currentTarget: { value: 'FutureReaction' } }));
    expect(meaning().props['data-reaction-meaning-state']).toBe('custom');
    expect(saveBtn().props.disabled).toBe(false);
    await act(async () => saveBtn().props.onClick());
    expect(onSave).toHaveBeenCalledWith('FutureReaction');

    // Restore default clears draft so saving sends null.
    act(() => renderer.root.findByProps({ 'data-action': 'restore-default-receivedReactionEmoji' }).props.onClick());
    expect(input().props.value).toBe('');
    expect(meaning().props['data-reaction-meaning-state']).toBe('default');
  });

  it('distinguishes empty-disable from restore-default in controlled allowDisableEmpty mode and switches docs link locale', () => {
    function Harness() {
      const [val, setVal] = React.useState('DONE');
      return React.createElement(ReactionEmojiField, {
        field: 'nativeP2pDoneReactionEmoji',
        role: 'done',
        title: '完成表情',
        value: val,
        defaultCode: 'DONE',
        allowDisableEmpty: true,
        disabled: false,
        showDocsLink: true,
        validate: raw => PERSONAL_SUBSTITUTE_REACTION_EMOJI_RE.test(raw),
        onChange: setVal,
      });
    }

    const renderer = mount(React.createElement(Harness));
    const input = () => renderer.root.findByProps({ 'data-input': 'nativeP2pDoneReactionEmoji' });
    const meaning = () => renderer.root.findByProps({ 'data-reaction-meaning': '' });
    const docs = () => renderer.root.findByProps({ 'data-reaction-emoji-docs': true });

    expect(docs().props.href).toContain('lang=zh-CN');
    expect(input().props.value).toBe('DONE');
    expect(textOf(meaning())).toContain('完成');

    // Disable done reaction explicitly -> empty string, no chip selected.
    act(() => renderer.root.findByProps({ 'data-action': 'disable-nativeP2pDoneReactionEmoji' }).props.onClick());
    expect(input().props.value).toBe('');
    expect(meaning().props['data-reaction-meaning-state']).toBe('disabled');
    expect(renderer.root.findByProps({ 'data-reaction-chip': 'DONE' }).props['data-selected']).toBe('false');

    // Restore default restores DONE.
    act(() => renderer.root.findByProps({ 'data-action': 'restore-default-nativeP2pDoneReactionEmoji' }).props.onClick());
    expect(input().props.value).toBe('DONE');
    expect(meaning().props['data-reaction-meaning-state']).toBe('known');

    // English locale switches docs URL to en-US.
    act(() => ui.setLocale('en'));
    expect(docs().props.href).toContain('lang=en-US');
    expect(textOf(meaning())).toContain('Done');
  });

  it('wires both ordinary bot reaction fields in CardBehaviorSection with role-appropriate quick picks and localized docs link', () => {
    const saveReactionEmojis = vi.fn(async () => true);
    const renderer = mount(React.createElement(CardBehaviorSection, {
      bot: {
        larkAppId: 'cli_bot_defaults',
        cliId: 'codex',
        disableStreamingCard: true,
        silentTurnReactions: false,
        receivedReactionEmoji: null,
        doneReactionEmoji: 'THUMBSUP',
      } as any,
      putCardPref: vi.fn(async () => ({ ok: true, status: 200, body: {} })),
      saveReactionEmojis,
    }));

    const received = renderer.root.findByProps({ 'data-reaction-field': 'receivedReactionEmoji' });
    const done = renderer.root.findByProps({ 'data-reaction-field': 'doneReactionEmoji' });

    expect(received.props['data-reaction-role']).toBe('processing');
    expect(done.props['data-reaction-role']).toBe('done');
    expect(received.findByProps({ 'data-reaction-chip': 'GoGoGo' }).props['data-selected']).toBe('true');
    expect(received.findByProps({ 'data-reaction-chip': 'OnIt' })).toBeTruthy();
    expect(done.findByProps({ 'data-reaction-chip': 'THUMBSUP' }).props['data-selected']).toBe('true');
    expect(done.findByProps({ 'data-reaction-chip': 'CheckMark' })).toBeTruthy();
    expect(textOf(done.findByProps({ 'data-reaction-meaning': '' }))).toContain('赞');

    const docsLink = () => renderer.root.findByProps({ 'data-reaction-emoji-docs': true });
    expect(docsLink().props.href).toBe(
      'https://open.feishu.cn/document/server-docs/im-v1/message-reaction/emojis-introduce?lang=zh-CN',
    );
    act(() => ui.setLocale('en'));
    expect(docsLink().props.href).toBe(
      'https://open.feishu.cn/document/server-docs/im-v1/message-reaction/emojis-introduce?lang=en-US',
    );
    expect(textOf(done.findByProps({ 'data-reaction-meaning': '' }))).toContain('Thumbs up');
  });
});

describe('reaction emoji i18n parity', () => {
  const placeholderNames = (text: string): string[] =>
    [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();

  it('defines matching zh and en keys and interpolation placeholders for all reaction emoji copy', () => {
    const relevant = (dict: Record<string, string>) =>
      Object.keys(dict)
        .filter(key =>
          key.startsWith('reactionEmoji.')
          || key.startsWith('settings.personalSubstituteNativeP2p')
          || key.startsWith('settings.saveError.invalid_personalSubstitute_nativeP2p'))
        .sort();

    const zhKeys = relevant(zh);
    const enKeys = relevant(en);
    expect(zhKeys).toEqual(enKeys);

    for (const key of zhKeys) {
      expect(zh[key]?.trim().length, `empty zh value for ${key}`).toBeGreaterThan(0);
      expect(en[key]?.trim().length, `empty en value for ${key}`).toBeGreaterThan(0);
      expect(placeholderNames(zh[key]!), `placeholder mismatch for ${key}`).toEqual(placeholderNames(en[key]!));
    }
  });
});
