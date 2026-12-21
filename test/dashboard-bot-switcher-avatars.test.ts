import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BotDefaultsPage } from '../src/dashboard/web/bot-defaults-page.js';
import { DropdownMenu } from '../src/dashboard/web/dashboard-components.js';
import { OncallWorkbench, type OncallReviewPanel } from '../src/dashboard/web/oncall-workbench.js';
import { botAvatarHtml } from '../src/dashboard/web/ui.js';
import type { BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const larkBots: BotDefaultsRow[] = [
  { larkAppId: 'cli_alpha', botName: 'Alpha Bot', cliId: 'claude-code' },
  { larkAppId: 'cli_beta', botName: 'Beta Bot', cliId: 'codex' },
];

function avatarMarkup(leading: unknown): string {
  return renderToStaticMarkup(leading as React.ReactElement);
}

function headerAvatarMarkup(root: ReactTestRenderer['root']): string {
  const slot = root.find(node => node.type === 'div' && node.props.className === 'bd-avatar-slot');
  const htmlNode = slot.find(node => typeof node.props.dangerouslySetInnerHTML?.__html === 'string');
  return htmlNode.props.dangerouslySetInnerHTML.__html as string;
}

describe('bot switcher avatars', () => {
  let renderer: ReactTestRenderer | undefined;

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path === '/api/bots') return Response.json({ bots: larkBots });
      if (path === '/api/agents') return Response.json({ agents: [], links: {} });
      return Response.json({ ok: true });
    }));
  });

  afterEach(async () => {
    if (renderer) await act(async () => renderer!.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
  });

  it('gives every #bd-bot-selector option a fallback orb avatar and renders the selected avatar in .bd-avatar-slot', async () => {
    await act(async () => { renderer = TestRenderer.create(createElement(BotDefaultsPage)); });
    const selector = renderer!.root.findAllByType(DropdownMenu)
      .find(node => node.props.id === 'bd-bot-selector')!;

    const options = selector.props.options as Array<{ value: string; leading?: unknown }>;
    const larkOptions = options.filter(option => option.value.startsWith('lark:'));
    expect(larkOptions.map(option => option.value).sort()).toEqual(['lark:cli_alpha', 'lark:cli_beta']);

    for (const option of larkOptions) {
      // 没有注册头像 URL 的测试环境里，头像走渐变球回退：orb-avatar-sm 存在、
      // 不渲染 <img>（真实头像路径由 botAvatarHtml 单测覆盖）。
      expect(option.leading, option.value).toBeTruthy();
      const markup = avatarMarkup(option.leading);
      expect(markup).toContain('orb-avatar orb-avatar-sm');
      expect(markup).not.toContain('orb-img');
      const bot = larkBots.find(item => `lark:${item.larkAppId}` === option.value)!;
      expect(markup).toContain(botAvatarHtml({ name: bot.botName, larkAppId: bot.larkAppId, size: 'sm' }));
    }

    // 融合顶栏下收起态触发按钮使用纯文本「切换」，当前选中 Bot 的头像展示在 .bd-avatar-slot 中。
    expect(renderToStaticMarkup(selector.props.label)).toBe('切换');
    const alphaAvatar = headerAvatarMarkup(renderer!.root);
    expect(alphaAvatar).toBe(botAvatarHtml({ name: 'Alpha Bot', larkAppId: 'cli_alpha', dot: 'ok' }));
    expect(alphaAvatar).toContain('orb-avatar');
    expect(alphaAvatar).not.toContain('orb-img');

    await act(async () => { await selector.props.onChange('lark:cli_beta'); });
    const betaAvatar = headerAvatarMarkup(renderer!.root);
    expect(betaAvatar).toBe(botAvatarHtml({ name: 'Beta Bot', larkAppId: 'cli_beta', dot: 'ok' }));
    expect(betaAvatar).not.toBe(alphaAvatar);
  });

  it('leaves avatar-less dropdown options without a leading node', async () => {
    await act(async () => { renderer = TestRenderer.create(createElement(BotDefaultsPage)); });
    const menus = renderer!.root.findAllByType(DropdownMenu);
    const cloneMenu = menus.find(node => node.props.className === 'clone-bot-menu');
    expect(cloneMenu).toBeDefined();
    for (const option of cloneMenu!.props.options as Array<{ leading?: unknown }>) {
      expect(option.leading).toBeUndefined();
    }
  });

  it('renders the real image avatar path with the orb fallback wrapper', () => {
    const withUrl = botAvatarHtml({ name: 'Alpha Bot', larkAppId: 'cli_alpha', avatarUrl: 'https://cdn.example/a.png', size: 'sm' });
    expect(withUrl).toContain('orb-avatar orb-avatar-sm orb-has-img');
    expect(withUrl).toContain('<img class="orb-img" src="https://cdn.example/a.png"');

    const fallback = botAvatarHtml({ name: 'Alpha Bot', larkAppId: 'cli_alpha', size: 'sm' });
    expect(fallback).toContain('orb-avatar orb-avatar-sm');
    expect(fallback).not.toContain('orb-img');
  });

  it('passes avatars into the Oncall workbench bot switcher options and trigger', async () => {
    const review: OncallReviewPanel = {
      view: null, editor: null, history: null, run: vi.fn(), pendingCount: 0, notice: '', busy: false,
      running: false, runNotice: '', accessNeeded: false, accessReason: '', loading: false,
      runReason: 'disabled', saved: null, schedule: '', preview: vi.fn(), firstPage: vi.fn(),
      proposalLabel: vi.fn(),
    };
    const bots: BotDefaultsRow[] = [
      { larkAppId: 'cli_one', botName: 'One', cliId: 'codex', defaultOncall: { enabled: true } },
      { larkAppId: 'cli_two', botName: 'Two', cliId: 'codex', defaultOncall: { enabled: true } },
    ];
    await act(async () => {
      renderer = TestRenderer.create(createElement(OncallWorkbench, {
        bot: bots[0], review, bots, selectBot: vi.fn(), active: true, filtering: false,
        onClear: vi.fn(), onAdjustDirectory: vi.fn(), children: () => null,
      }));
    });

    const menu = renderer!.root.findAllByType(DropdownMenu)
      .find(node => node.props.id === 'bd-menu-oncallBot')!;
    const options = menu.props.options as Array<{ value: string; leading?: unknown }>;
    expect(options.map(option => option.value).sort()).toEqual(['cli_one', 'cli_two']);
    for (const option of options) {
      expect(option.leading, option.value).toBeTruthy();
      expect(avatarMarkup(option.leading)).toContain('orb-avatar orb-avatar-sm');
    }
    // 顶栏收起态也显示选中 bot 的同一颗头像。
    expect(renderToStaticMarkup(menu.props.label)).toContain('orb-avatar');
  });

  it('does not render the Oncall switcher when only one bot is available', async () => {
    const review: OncallReviewPanel = {
      view: null, editor: null, history: null, run: vi.fn(), pendingCount: 0, notice: '', busy: false,
      running: false, runNotice: '', accessNeeded: false, accessReason: '', loading: false,
      runReason: 'disabled', saved: null, schedule: '', preview: vi.fn(), firstPage: vi.fn(),
      proposalLabel: vi.fn(),
    };
    const only: BotDefaultsRow = { larkAppId: 'cli_solo', botName: 'Solo', cliId: 'codex' };
    await act(async () => {
      renderer = TestRenderer.create(createElement(OncallWorkbench, {
        bot: only, review, bots: [only], selectBot: vi.fn(), active: true, filtering: false,
        onClear: vi.fn(), onAdjustDirectory: vi.fn(), children: () => null,
      }));
    });
    expect(renderer!.root.findAllByType(DropdownMenu).some(node => node.props.id === 'bd-menu-oncallBot')).toBe(false);
  });
});
