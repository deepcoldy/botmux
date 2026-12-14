import { isValidElement } from 'react';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import * as reactMount from '../src/dashboard/web/react-mount.js';
import type { SuperAgentDashboardTicket, SuperAgentOverviewResponse } from '../src/dashboard/web/superagent-api.js';
import { renderSuperAgentPage } from '../src/dashboard/web/superagent-page.js';

const tr = createDashboardTranslator('zh');
const appId = 'cli_router';
const ticketDefaults = {
  routerAppId: appId, originChatId: 'oc_source', summary: '', subscriptions: [],
  activeWorkerGeneration: 0, createdAt: 1, updatedAt: 1, lastRoutedAt: 1, handbackCount: 0,
};
const alpha: SuperAgentDashboardTicket = { ...ticketDefaults, ticketId: 'T-1', seq: 1, title: 'Alpha', status: 'open' };
const beta: SuperAgentDashboardTicket = { ...ticketDefaults, ticketId: 'T-2', seq: 2, title: 'Beta', status: 'closed' };
const overview: SuperAgentOverviewResponse = {
  ok: true,
  bots: [{ larkAppId: appId, botName: 'Router', brand: 'feishu', online: true, superAgent: null }],
  selectedAppId: appId,
  tickets: [alpha, beta],
  events: [{
    eventId: 1, routerAppId: appId, sourceChatId: 'oc_source', sourceMessageId: 'om_source',
    path: 'passthrough_thread', ticketId: beta.ticketId, status: 'delivered',
    createdAt: 1, updatedAt: 1, handbackCount: 0,
  }],
  stats: { activeTickets: 1, totalTickets: 2, activeSubscriptions: 0, fastPathEvents: 1, handbackEvents: 0, failedEvents: 0 },
};

let view: TestRenderer.ReactTestRenderer | undefined;

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('/api/superagent/overview?')) return Response.json(overview);
    if (url === '/api/groups') return Response.json({ chats: [] });
    throw new Error(`unexpected fetch: ${url}`);
  }));
  vi.spyOn(reactMount, 'mountReactPage').mockImplementation((_root, node) => {
    if (!isValidElement(node)) throw new Error('expected a page element');
    const renderer = TestRenderer.create(node);
    view = renderer;
    return () => renderer.unmount();
  });
  await act(async () => { renderSuperAgentPage({} as HTMLElement); });
});

afterEach(() => {
  act(() => { view?.unmount(); });
  view = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const detail = () => view!.root.findByProps({ className: 'sa-panel sa-detail-panel' });
const list = () => view!.root.findByProps({ className: 'sa-panel sa-ticket-list-panel' });
const titles = () => list().findAllByProps({ className: 'sa-ticket-title' }).map(node => node.children.join(''));
const detailTitle = () => detail().findAllByType('h2')[0]?.children.join('');
const enabledActions = () => detail().findAllByType('button')
  .filter(button => button.props.className === 'secondary' || button.props.className === 'primary')
  .filter(button => !button.props.disabled)
  .map(button => button.children.join(''));
const openActions = [tr('superAgent.markDone'), tr('superAgent.closeTicket')];

function click(button: ReactTestInstance) {
  act(() => { button.props.onClick(); });
}

function selectTab(tab: 'all' | 'closed') {
  click(list().find(node => node.props.role === 'tab' && node.children[0] === tr(`superAgent.filter.${tab}`)));
}

function search(value: string) {
  act(() => { list().findByProps({ type: 'search' }).props.onChange({ currentTarget: { value } }); });
}

async function refresh() {
  const button = view!.root.findAll(node => node.type === 'button' && node.children.join('') === tr('superAgent.refresh'))[0];
  await act(async () => { button.props.onClick(); });
}

function selectAlpha() {
  click(list().findAllByType('li').find(row =>
    row.findByProps({ className: 'sa-ticket-id' }).children[0] === alpha.ticketId)!);
  expect(detailTitle()).toBe(alpha.title);
  expect(enabledActions()).toEqual(openActions);
}

describe('Super-Agent 工单筛选', () => {
  it('搜索隐藏当前工单后，详情及操作切换到首条匹配工单', () => {
    selectTab('all');
    selectAlpha();

    search('Beta');

    expect(titles()).toEqual([beta.title]);
    expect(detailTitle()).toBe(beta.title);
    expect(enabledActions()).toEqual([tr('superAgent.reopenTicket')]);
  });

  it('搜索无匹配时显示空态提示，不保留隐藏工单的操作', () => {
    selectAlpha();

    search('no-match-zz873');

    expect(list().findByProps({ className: 'sa-empty' }).children).toEqual([tr('superAgent.emptyTickets')]);
    expect(enabledActions()).toEqual([]);
    expect(detail().findByProps({ className: 'sa-empty' }).children).toEqual([tr('superAgent.selectTicketHint')]);
  });

  it('切换状态页签后，详情及操作跟随筛选结果', () => {
    selectAlpha();

    selectTab('closed');

    expect(titles()).toEqual([beta.title]);
    expect(detailTitle()).toBe(beta.title);
    expect(enabledActions()).toEqual([tr('superAgent.reopenTicket')]);
  });

  it('近期路由记录可打开筛选之外的工单，直到再次手动筛选', () => {
    search('Alpha');
    const eventLink = view!.root.findByProps({ className: 'sa-ticket-link-btn' });
    expect(eventLink.children).toEqual([beta.ticketId]);
    click(eventLink);

    expect(titles()).toEqual([alpha.title]);
    expect(detailTitle()).toBe(beta.title);
    expect(enabledActions()).toEqual([tr('superAgent.reopenTicket')]);

    search('T-1');
    expect(detailTitle()).toBe(alpha.title);

    click(eventLink);
    expect(detailTitle()).toBe(beta.title);
    selectTab('all');
    expect(titles()).toEqual([alpha.title]);
    expect(detailTitle()).toBe(alpha.title);
  });

  it('重复点击当前已激活的状态页签不解除置顶工单', () => {
    // 默认「进行中」页签只含 alpha；从近期记录置顶 closed 的 beta。
    const eventLink = view!.root.findByProps({ className: 'sa-ticket-link-btn' });
    click(eventLink);
    expect(detailTitle()).toBe(beta.title);
    expect(enabledActions()).toEqual([tr('superAgent.reopenTicket')]);

    // 点击当前已激活的「进行中」页签不改变筛选，置顶的 beta 应继续留在详情。
    const activeTab = list().find(node =>
      node.props.role === 'tab' && node.children[0] === tr('superAgent.filter.active'));
    click(activeTab);
    expect(detailTitle()).toBe(beta.title);
    expect(enabledActions()).toEqual([tr('superAgent.reopenTicket')]);
  });

  it('标记完成后仍显示该工单，可直接重新打开', async () => {
    let alphaStatus: SuperAgentDashboardTicket['status'] = 'open';
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/superagent/overview?')) {
        return Response.json({ ...overview, tickets: [{ ...alpha, status: alphaStatus }, beta] });
      }
      if (url === '/api/groups') return Response.json({ chats: [] });
      if (url.endsWith(`/${alpha.ticketId}/close`) && init?.method === 'POST') {
        alphaStatus = 'done';
        return Response.json({ ok: true });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    selectAlpha();

    const markDone = detail().findAllByType('button').find(button => button.children.join('') === tr('superAgent.markDone'))!;
    await act(async () => { markDone.props.onClick(); });

    expect(titles()).toEqual([]);
    expect(detailTitle()).toBe(alpha.title);
    expect(enabledActions()).toEqual([tr('superAgent.reopenTicket')]);
  });

  it('筛选切换工单时清空未提交的订阅草稿', () => {
    selectTab('all');
    selectAlpha();
    const refInput = () => detail().findAll(node => node.type === 'input' && node.props.required === true)[0];
    act(() => { refInput().props.onChange({ currentTarget: { value: 'om_draft_for_alpha' } }); });
    expect(refInput().props.value).toBe('om_draft_for_alpha');

    search('Beta');
    expect(detailTitle()).toBe(beta.title);
    expect(refInput().props.value).toBe('');
  });

  it('详情切换工单时重建操作按钮，避免沿用上一张工单的按钮', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/superagent/overview?')) return Response.json({ ...overview, tickets: [alpha, { ...beta, status: 'open' }] });
      if (url === '/api/groups') return Response.json({ chats: [] });
      throw new Error(`unexpected fetch: ${url}`);
    }));
    await refresh();
    selectAlpha();
    const closeButton = () => detail().findAllByType('button').find(button => button.children.join('') === tr('superAgent.closeTicket'))!;
    const alphaClose = closeButton();
    search('Beta');
    expect(detailTitle()).toBe(beta.title);
    expect(closeButton()).not.toBe(alphaClose);
  });

  it('切换到另一个 Router Bot 后不沿用同号工单的选取', async () => {
    const eventLink = view!.root.findByProps({ className: 'sa-ticket-link-btn' });
    click(eventLink);
    expect(detailTitle()).toBe(beta.title);

    const otherApp = 'cli_other';
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/superagent/overview?')) {
        return Response.json({
          ...overview,
          bots: [{ larkAppId: otherApp, botName: 'Other', brand: 'feishu', online: true, superAgent: null }],
          selectedAppId: otherApp,
          tickets: [{ ...alpha, routerAppId: otherApp, title: 'Other Alpha' }, { ...beta, routerAppId: otherApp, title: 'Other Beta' }],
          events: [],
        });
      }
      if (url === '/api/groups') return Response.json({ chats: [] });
      throw new Error(`unexpected fetch: ${url}`);
    }));
    await refresh();

    expect(titles()).toEqual(['Other Alpha']);
    expect(detailTitle()).toBe('Other Alpha');
  });
});
