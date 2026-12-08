import React from 'react';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/dashboard/web/modal-dialog.js', () => ({
  ModalDialog: ({ children }: { children: React.ReactNode }) => React.createElement('div', {}, children),
}));

import { SessionDetailsDrawer } from '../src/dashboard/web/sessions-page.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let renderer: TestRenderer.ReactTestRenderer | undefined;

afterEach(async () => {
  if (renderer) await act(async () => renderer!.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

const callbacks = {
  onClose: vi.fn(), locateSession: vi.fn(), openHistory: vi.fn(), resumeSession: vi.fn(), restartSession: vi.fn(),
  closeSession: vi.fn(), setSessionLocked: vi.fn(), startSession: vi.fn(), onTakeover: vi.fn(), onOpenTerminal: vi.fn(),
};

/** 抽屉底部主操作区里渲染出来的按钮 id（没有 id 的按钮不参与比较）。 */
async function footActionIds(row: Record<string, unknown>): Promise<string[]> {
  vi.stubGlobal('window', { location: { protocol: 'https:', origin: 'https://fixture.invalid', hostname: 'fixture.invalid' } });
  await act(async () => {
    renderer = TestRenderer.create(React.createElement(SessionDetailsDrawer, { ...callbacks, row }));
  });
  return renderer!.root
    .findByProps({ className: 'drawer-foot-actions' })
    .findAllByType('button')
    .map(node => node.props.id)
    .filter((id): id is string => typeof id === 'string');
}

const larkRow = {
  sessionId: 'lark-session', larkAppId: 'cli_app', botName: '飞书助理', cliId: 'claude', title: 'work',
  chatId: 'oc_chat', rootMessageId: 'om_root', webPort: 12345, workingDir: '/workspace',
};

describe('session drawer primary actions', () => {
  it('keeps the live actions for a dormant Feishu session, which is not closed underneath', async () => {
    const ids = await footActionIds({ ...larkRow, status: 'dormant' });
    expect(ids).not.toContain('resume-btn');
    expect(ids).toEqual(expect.arrayContaining(['takeover-btn', 'restart-btn', 'close-btn']));
  });

  it('offers only resume for a closed Feishu session', async () => {
    expect(await footActionIds({ ...larkRow, status: 'closed' })).toEqual(['resume-btn']);
  });

  it('offers only resume for a dormant WeCom session that advertises it', async () => {
    const ids = await footActionIds({
      sessionId: 'wecom:cfg:core:1', provider: 'wecom', providerBotId: 'cfg', status: 'dormant', cliId: 'codex',
      capabilities: { resume: true, close: true, restart: true },
    });
    expect(ids).toEqual(['resume-btn']);
  });

  it('shows the advertised live actions for a dormant WeCom session that cannot resume', async () => {
    const ids = await footActionIds({
      sessionId: 'wecom:cfg:core:2', provider: 'wecom', providerBotId: 'cfg', status: 'dormant', cliId: 'codex',
      capabilities: { resume: false, close: true },
    });
    expect(ids).toEqual(['close-btn']);
  });

  it('offers nothing for a closed WeCom session without resume', async () => {
    const ids = await footActionIds({
      sessionId: 'wecom:cfg:core:3', provider: 'wecom', providerBotId: 'cfg', status: 'closed', cliId: 'codex',
      capabilities: { resume: false, close: false },
    });
    expect(ids).toEqual([]);
  });
});

describe('session drawer "more" menu item alignment contract', () => {
  async function renderDrawerMenu(row: Record<string, unknown>): Promise<TestRenderer.ReactTestRenderer> {
    vi.stubGlobal('window', { location: { protocol: 'https:', origin: 'https://fixture.invalid', hostname: 'fixture.invalid' } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(SessionDetailsDrawer, { ...callbacks, row }));
    });
    return renderer!;
  }

  const popOf = (r: TestRenderer.ReactTestRenderer): ReactTestInstance =>
    r.root.find(node => node.type === 'div'
      && node.props.role === 'menu'
      && String(node.props.className ?? '').includes('drawer-more-pop'));

  // 按 ARIA role 收集真正的菜单行元素：react-test-renderer 树里 IconTip/LocateButton
  // 是复合节点，但浏览器 DOM 中它们不产生包裹元素（Base UI Trigger 直接渲染子 button）。
  const menuItems = (pop: ReactTestInstance): ReactTestInstance[] =>
    pop.findAll(node => node.props.role === 'menuitem');

  it('gives every rendered menu row the shared drawer-more-item class (open-chat link variant)', async () => {
    const r = await renderDrawerMenu({
      ...larkRow,
      scope: 'chat',
      feishuChatLink: 'https://chat.fixture.invalid/oc_fixture',
      capabilities: { history: true, locate: true, lock: true, environment: true },
    });
    const pop = popOf(r);
    const items = menuItems(pop);
    // 历史 / 锁定 / 打开群聊链接 / 查看会话环境（复制命令项取决于登录态，不在此断言）。
    const ids = items.map(node => node.props.id ?? node.type);
    expect(ids).toEqual(expect.arrayContaining(['history-drawer-btn', 'lock-btn', 'session-env-btn', 'a']));
    expect(items.length).toBeGreaterThanOrEqual(4);
    for (const item of items) {
      expect(String(item.props.className ?? '')).toContain('drawer-more-item');
    }
    const link = pop.find(node => node.type === 'a' && String(node.props.className ?? '').includes('drawer-more-link'));
    expect(link.props.role).toBe('menuitem');
    expect(link.props.href).toBe('https://chat.fixture.invalid/oc_fixture');
    expect(link.props.target).toBe('_blank');
    expect(link.props.rel).toBe('noopener');
  });

  it('puts the shared class and menuitem role on LocateButton own button without a wrapper span', async () => {
    const r = await renderDrawerMenu({
      ...larkRow,
      capabilities: { history: true, locate: true, lock: true },
    });
    const pop = popOf(r);
    const locate = pop.find(node => node.props.id === 'locate-btn');
    expect(locate.type).toBe('button');
    expect(locate.props.role).toBe('menuitem');
    expect(String(locate.props.className ?? '')).toContain('drawer-more-item');
    // 不再有 <span class="drawer-more-item"> 包裹层：弹层子树里不应出现该 span。
    expect(pop.findAll(node => node.type === 'span' && String(node.props.className ?? '').includes('drawer-more-item'))).toHaveLength(0);
    const items = menuItems(pop);
    expect(items.map(node => node.props.id)).toEqual(expect.arrayContaining(['history-drawer-btn', 'lock-btn', 'locate-btn']));
    for (const item of items) {
      expect(String(item.props.className ?? '')).toContain('drawer-more-item');
    }
  });

  // 源码结构护栏(K4)：菜单项的对齐契约只存在于 style.css（react-test-renderer 不计算样式），
  // TSX 侧只能保证每个行元素带同一个 class；两侧是否守同一份契约只能读样式表机器比对。
  // 守的不变量：所有菜单项左对齐、padding 0 10px，且旧的 .drawer-more-item{padding:0}
  // 清零规则与 #locate-btn 包裹层规则不得回来（线上「打开群聊」贴边的根因）。
  it('styles the unified drawer-more-item contract left-aligned with 0 10px padding', () => {
    const css = readFileSync(join(process.cwd(), 'src/dashboard/web/style.css'), 'utf8');
    const contract = /\.drawer-more-pop\s*>\s*\.drawer-more-item\s*\{([^{}]*)\}/.exec(css)?.[1] ?? '';
    expect(contract).not.toBe('');
    expect(contract).toContain('justify-content: flex-start');
    expect(contract).toContain('text-align: left');
    expect(contract).toMatch(/padding:\s*0\s+10px/);
    expect(contract).toMatch(/min-height:\s*32px/);
    expect(contract).toContain('border-radius: var(--radius-sm)');
    expect(css).not.toMatch(/\.drawer-more-item\s*\{[^}]*padding:\s*0\s*;/);
    expect(css).not.toContain('.drawer-more-item > #locate-btn');
  });
});
