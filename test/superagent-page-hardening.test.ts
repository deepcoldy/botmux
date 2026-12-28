import { isValidElement } from 'react';
import TestRenderer, { act, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import * as reactMount from '../src/dashboard/web/react-mount.js';
import { FeishuHistoryView } from '../src/dashboard/web/session-history/FeishuHistoryView.js';
import { sessionHistoryLruCache } from '../src/dashboard/web/session-history/history-cache.js';
import * as sessionHistoryHook from '../src/dashboard/web/session-history/useSessionHistoryState.js';
import type { SuperAgentDashboardTicket, SuperAgentOverviewResponse } from '../src/dashboard/web/superagent-api.js';
import {
  MAX_SUBSCRIPTION_CHAT_ID_LEN,
  MAX_SUBSCRIPTION_REF_ID_LEN,
  formatTime,
  isAuthFailureError,
  renderSuperAgentPage,
  sanitizeExternalJumpUrl,
  ticketCompositeKey,
  validateSubscriptionInput,
} from '../src/dashboard/web/superagent-page.js';

const tr = createDashboardTranslator('zh');

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTicket(overrides: Partial<SuperAgentDashboardTicket> = {}): SuperAgentDashboardTicket {
  return {
    routerAppId: 'cli_bot_a',
    ticketId: 'T-1',
    seq: 1,
    title: 'Bot A Ticket 1',
    status: 'open',
    originChatId: 'oc_origin_a',
    summary: 'Sensitive summary A',
    subscriptions: [],
    activeWorkerGeneration: 0,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    lastRoutedAt: 1_700_000_000_000,
    handbackCount: 0,
    ...overrides,
  };
}

function makeOverview(overrides: Partial<SuperAgentOverviewResponse> = {}): SuperAgentOverviewResponse {
  const bots = overrides.bots ?? [
    { larkAppId: 'cli_bot_a', botName: 'Router A', brand: 'feishu', online: true, superAgent: null },
    { larkAppId: 'cli_bot_b', botName: 'Router B', brand: 'feishu', online: true, superAgent: null },
  ];
  const tickets = overrides.tickets ?? [makeTicket()];
  const events = overrides.events ?? [];
  return {
    ok: true,
    bots,
    selectedAppId: overrides.selectedAppId ?? bots[0]?.larkAppId ?? null,
    tickets,
    events,
    stats: overrides.stats ?? {
      activeTickets: tickets.filter(t => t.status !== 'done' && t.status !== 'closed').length,
      totalTickets: tickets.length,
      activeSubscriptions: 0,
      fastPathEvents: 0,
      handbackEvents: 0,
      failedEvents: 0,
    },
  };
}

function textOf(node: ReactTestInstance): string {
  return node.children
    .map(child => (typeof child === 'string' ? child : textOf(child)))
    .join('');
}

let view: ReactTestRenderer | undefined;
let disposer: (() => void) | undefined;

async function mountPage(): Promise<ReactTestRenderer> {
  let rendered: ReactTestRenderer | undefined;
  vi.spyOn(reactMount, 'mountReactPage').mockImplementation((_root, node) => {
    if (!isValidElement(node)) throw new Error('expected React element');
    rendered = TestRenderer.create(node);
    view = rendered;
    return () => rendered?.unmount();
  });
  await act(async () => {
    disposer = renderSuperAgentPage({} as HTMLElement);
  });
  return rendered!;
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

beforeEach(() => {
  sessionHistoryLruCache.clear();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => undefined,
  });
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
});

afterEach(() => {
  act(() => {
    disposer?.();
  });
  disposer = undefined;
  view = undefined;
  sessionHistoryLruCache.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('sanitizeExternalJumpUrl 纯函数与详情外链渲染安全', () => {
  it.each([
    ['javascript:', 'javascript:alert(1)'],
    ['JAVASCRIPT 大写', 'JAVASCRIPT:alert(1)'],
    ['data:text/html', 'data:text/html,<script>alert(1)</script>'],
    ['vbscript:', 'vbscript:msgbox(1)'],
    ['file:', 'file:///etc/passwd'],
    ['协议相对 URL', '//evil.example/phish'],
    ['站内相对路径', '/api/superagent/overview'],
    ['userinfo 伪装域名', 'https://feishu.cn@evil.example/login'],
    ['含密码 userinfo', 'https://user:secret@evil.example/chat'],
    ['含 CRLF 控制字符', 'https://applink.feishu.cn/client/chat\r\nInjected'],
    ['协议内嵌换行', 'javascript\n:alert(1)'],
    ['含 NUL 控制字符', 'https://applink.feishu.cn/\u0000'],
    ['空字符串', '   '],
    ['null', null],
    ['undefined', undefined],
  ])('拒绝非法或高危外链：%s', (_label, input) => {
    expect(sanitizeExternalJumpUrl(input)).toBeNull();
  });

  it('仅放行规范化 http/https 外链', () => {
    expect(sanitizeExternalJumpUrl('  https://applink.feishu.cn/client/chat/open?openChatId=oc_1  '))
      .toBe('https://applink.feishu.cn/client/chat/open?openChatId=oc_1');
    expect(sanitizeExternalJumpUrl('http://localhost:8080/thread/1'))
      .toBe('http://localhost:8080/thread/1');
  });

  it.each([
    'data:text/html,<script>alert(1)</script>',
    'javascript:alert(1)',
    '//evil.example/hijack',
    'https://feishu.cn@evil.example/phish',
  ])('恶意 jumpUrl (%s) 不得渲染 target="_blank" 外链 <a>', async (badUrl) => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/superagent/overview')) {
        return Response.json(makeOverview({ tickets: [makeTicket({ jumpUrl: badUrl })] }));
      }
      if (url === '/api/groups') return Response.json({ chats: [] });
      throw new Error(`unexpected fetch: ${url}`);
    }));

    const renderer = await mountPage();
    const blankLinks = renderer.root.findAll(node => node.type === 'a' && node.props.target === '_blank');
    expect(blankLinks).toHaveLength(0);
  });

  it('合法 https jumpUrl 渲染安全外链并补全 rel="noopener noreferrer"', async () => {
    const validUrl = 'https://applink.feishu.cn/client/chat/open?openChatId=oc_safe';
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/superagent/overview')) {
        return Response.json(makeOverview({ tickets: [makeTicket({ jumpUrl: validUrl })] }));
      }
      if (url === '/api/groups') return Response.json({ chats: [] });
      throw new Error(`unexpected fetch: ${url}`);
    }));

    const renderer = await mountPage();
    const blankLinks = renderer.root.findAll(node => node.type === 'a' && node.props.target === '_blank');
    expect(blankLinks).toHaveLength(1);
    expect(blankLinks[0]!.props.href).toBe(validUrl);
    expect(blankLinks[0]!.props.rel).toBe('noopener noreferrer');
  });
});

describe('异步竞态、并发防重入与卸载清理', () => {
  it('首屏加载与切换 Bot 各自只发 1 次 overview 请求', async () => {
    const overviewUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/superagent/overview')) {
        overviewUrls.push(url);
        const appId = new URL(url, 'http://localhost').searchParams.get('appId');
        return Response.json(makeOverview({
          selectedAppId: appId ?? 'cli_bot_a',
          tickets: [makeTicket({ routerAppId: appId ?? 'cli_bot_a', title: appId === 'cli_bot_b' ? 'Bot B Ticket' : 'Bot A Ticket' })],
        }));
      }
      if (url === '/api/groups') return Response.json({ chats: [] });
      throw new Error(`unexpected fetch: ${url}`);
    }));

    const renderer = await mountPage();
    await flushMicrotasks();
    expect(overviewUrls).toHaveLength(1);

    const select = renderer.root.findByProps({ className: 'sa-bot-select' });
    await act(async () => {
      select.props.onChange({ currentTarget: { value: 'cli_bot_b' } });
    });
    await flushMicrotasks();
    expect(overviewUrls).toHaveLength(2);
    expect(overviewUrls[1]).toContain('appId=cli_bot_b');
  });

  it('Bot A 变更未返回时切到 Bot B，旧变更落地不得回写 Bot A 也不得重拉 Bot A overview', async () => {
    const closeGate = createDeferred<Response>();
    const requestedOverviewApps: Array<string | null> = [];

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/superagent/overview')) {
        const appId = new URL(url, 'http://localhost').searchParams.get('appId');
        requestedOverviewApps.push(appId);
        if (appId === 'cli_bot_b') {
          return Response.json(makeOverview({
            selectedAppId: 'cli_bot_b',
            tickets: [makeTicket({ routerAppId: 'cli_bot_b', ticketId: 'T-9', title: 'Bot B Active Ticket' })],
          }));
        }
        return Response.json(makeOverview({
          selectedAppId: 'cli_bot_a',
          tickets: [makeTicket({ routerAppId: 'cli_bot_a', ticketId: 'T-1', title: 'Bot A Active Ticket' })],
        }));
      }
      if (url === '/api/groups') return Response.json({ chats: [] });
      if (url.includes('/cli_bot_a/T-1/close') && init?.method === 'POST') {
        return closeGate.promise;
      }
      throw new Error(`unexpected fetch: ${url}`);
    }));

    const renderer = await mountPage();
    expect(requestedOverviewApps).toEqual([null]);

    // 触发 Bot A 关闭工单（挂起中）
    const closeBtn = renderer.root.findAllByType('button')
      .find(b => b.children.join('') === tr('superAgent.closeTicket'))!;
    act(() => {
      closeBtn.props.onClick();
    });

    // 立刻切到 Bot B
    const botSelect = renderer.root.findByProps({ className: 'sa-bot-select' });
    await act(async () => {
      botSelect.props.onChange({ currentTarget: { value: 'cli_bot_b' } });
    });
    await flushMicrotasks();

    expect(renderer.root.findByType('h2').children.join('')).toBe('Bot B Active Ticket');
    expect(requestedOverviewApps).toEqual([null, 'cli_bot_b']);

    // 旧 Bot A 的关闭请求此时才落地
    await act(async () => {
      closeGate.resolve(Response.json({ ok: true }));
      await Promise.resolve();
    });
    await flushMicrotasks();

    // 绝不能重拉 cli_bot_a，绝不能显示 Bot A 的 notice，页面仍停留在 Bot B
    expect(requestedOverviewApps).toEqual([null, 'cli_bot_b']);
    expect(renderer.root.findByType('h2').children.join('')).toBe('Bot B Active Ticket');
    expect(renderer.root.findAllByProps({ className: 'sa-banner is-ok' })).toHaveLength(0);
  });

  it('同 tick 并发双击仅发 1 次 POST 请求', async () => {
    const closeGate = createDeferred<Response>();
    let closeCalls = 0;

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/superagent/overview')) {
        return Response.json(makeOverview());
      }
      if (url === '/api/groups') return Response.json({ chats: [] });
      if (url.includes('/close') && init?.method === 'POST') {
        closeCalls += 1;
        return closeGate.promise;
      }
      throw new Error(`unexpected fetch: ${url}`);
    }));

    const renderer = await mountPage();
    const markDoneBtn = renderer.root.findAllByType('button')
      .find(b => b.children.join('') === tr('superAgent.markDone'))!;

    // 同一 tick 连续点击两次（React busy 状态尚未提交）
    act(() => {
      markDoneBtn.props.onClick();
      markDoneBtn.props.onClick();
    });
    expect(closeCalls).toBe(1);

    await act(async () => {
      closeGate.resolve(Response.json({ ok: true }));
    });
    await flushMicrotasks();
    expect(closeCalls).toBe(1);
  });

  it('卸载后挂起的变更落地不得触发后续 overview 请求', async () => {
    const closeGate = createDeferred<Response>();
    let overviewCalls = 0;

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/superagent/overview')) {
        overviewCalls += 1;
        return Response.json(makeOverview());
      }
      if (url === '/api/groups') return Response.json({ chats: [] });
      if (url.includes('/close') && init?.method === 'POST') {
        return closeGate.promise;
      }
      throw new Error(`unexpected fetch: ${url}`);
    }));

    const renderer = await mountPage();
    expect(overviewCalls).toBe(1);

    const closeBtn = renderer.root.findAllByType('button')
      .find(b => b.children.join('') === tr('superAgent.closeTicket'))!;
    act(() => {
      closeBtn.props.onClick();
    });

    // 卸载页面后再完成旧变更
    act(() => {
      disposer?.();
    });
    disposer = undefined;

    await act(async () => {
      closeGate.resolve(Response.json({ ok: true }));
    });
    await flushMicrotasks();
    expect(overviewCalls).toBe(1);
  });

  it('订阅提交期间切换工单后，原工单提交成功不得误清新工单草稿', async () => {
    const subGate = createDeferred<Response>();
    const t1 = makeTicket({ ticketId: 'T-1', title: 'Ticket One' });
    const t2 = makeTicket({ ticketId: 'T-2', seq: 2, title: 'Ticket Two' });

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/superagent/overview')) {
        return Response.json(makeOverview({ tickets: [t1, t2] }));
      }
      if (url === '/api/groups') return Response.json({ chats: [] });
      if (url.includes('/T-1/subscriptions') && init?.method === 'POST') {
        return subGate.promise;
      }
      throw new Error(`unexpected fetch: ${url}`);
    }));

    const renderer = await mountPage();
    const form = () => renderer.root.findByProps({ className: 'sa-sub-form' });
    const refInput = () => form().findAllByType('input')[1]!;

    // 在 T-1 输入并提交订阅
    act(() => {
      refInput().props.onChange({ currentTarget: { value: 'om_sub_t1' } });
    });
    act(() => {
      form().props.onSubmit({ preventDefault: () => {} });
    });

    // 切换到 T-2 并键入 T-2 草稿
    const t2Row = renderer.root.findAllByType('li').find(li =>
      li.findByProps({ className: 'sa-ticket-id' }).children[0] === 'T-2')!;
    act(() => {
      t2Row.props.onClick();
    });
    act(() => {
      refInput().props.onChange({ currentTarget: { value: 'om_draft_t2' } });
    });
    expect(refInput().props.value).toBe('om_draft_t2');

    // T-1 订阅落地
    await act(async () => {
      subGate.resolve(Response.json({ ok: true }));
    });
    await flushMicrotasks();

    expect(refInput().props.value).toBe('om_draft_t2');
  });
});

describe('401/403 Fail-Closed 鉴权清空与非鉴权错误容错', () => {
  it('isAuthFailureError 精确识别鉴权错误且不误判普通业务/网络错误', () => {
    expect(isAuthFailureError(new Error('HTTP 401'))).toBe(true);
    expect(isAuthFailureError(new Error('HTTP 403'))).toBe(true);
    expect(isAuthFailureError(new Error('forbidden'))).toBe(true);
    expect(isAuthFailureError(new Error('Unauthorized'))).toBe(true);
    expect(isAuthFailureError(new Error('unauthenticated'))).toBe(true);
    expect(isAuthFailureError(new Error('auth_required'))).toBe(true);
    expect(isAuthFailureError({ status: 401 })).toBe(true);
    expect(isAuthFailureError({ statusCode: 403 })).toBe(true);

    expect(isAuthFailureError(new Error('HTTP 500'))).toBe(false);
    expect(isAuthFailureError(new Error('HTTP 404'))).toBe(false);
    expect(isAuthFailureError(new Error('ticket_not_found'))).toBe(false);
    expect(isAuthFailureError(new Error('ticket_4012_failed'))).toBe(false);
    expect(isAuthFailureError(new Error('Failed to fetch'))).toBe(false);
    expect(isAuthFailureError(null)).toBe(false);
  });

  it.each([
    [401, { ok: false, error: 'unauthorized' }],
    [403, { ok: false, error: 'forbidden' }],
  ])('已加载敏感工单后刷新返回 %d 时 fail-closed 清空工单、会话窗格、Bot 下拉框、群名与草稿，且迟到 /api/groups 不得回填', async (status, errBody) => {
    const groupsGate = createDeferred<Response>();
    let overviewCalls = 0;

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/superagent/overview')) {
        overviewCalls += 1;
        if (overviewCalls === 1) {
          return Response.json(makeOverview({
            tickets: [makeTicket({
              title: 'Top Secret Ticket',
              summary: 'Confidential payroll details',
              originChatId: 'oc_secret_group',
              workerSessionId: 'sess_secret_1',
            })],
          }));
        }
        return Response.json(errBody, { status });
      }
      if (url === '/api/groups') {
        return groupsGate.promise;
      }
      if (url.includes('/api/sessions/sess_secret_1/history')) {
        return Response.json({
          ok: true,
          hasMore: false,
          messages: [{
            messageId: 'om_secret_1',
            msgType: 'text',
            senderType: 'user',
            content: 'PRIVATE_CONVERSATION_BODY',
            createTime: 1_700_000_000_000,
          }],
        });
      }
      return Response.json({ ok: true });
    }));

    const renderer = await mountPage();
    await flushMicrotasks();

    // 验证初始敏感内容已加载并键入订阅草稿
    expect(textOf(renderer.root)).toContain('Top Secret Ticket');
    expect(renderer.root.findAllByType(FeishuHistoryView)).toHaveLength(1);
    const refInput = renderer.root.findByProps({ className: 'sa-sub-form' }).findAllByType('input')[1]!;
    act(() => {
      refInput.props.onChange({ currentTarget: { value: 'om_sensitive_draft' } });
    });

    // 刷新触发 401/403
    const refreshBtn = renderer.root.findAllByType('button')
      .find(b => b.children.join('') === tr('superAgent.refresh'))!;
    await act(async () => {
      refreshBtn.props.onClick();
    });
    await flushMicrotasks();

    // 迟到的 /api/groups 响应此时落地，也不得回填群名
    await act(async () => {
      groupsGate.resolve(Response.json({
        chats: [{ chatId: 'oc_secret_group', name: 'Executive Secret Room', memberBots: [] }],
      }));
    });
    await flushMicrotasks();

    const fullText = textOf(renderer.root);
    expect(renderer.root.findAllByProps({ className: 'sa-banner is-error' })).toHaveLength(1);
    expect(renderer.root.findAllByProps({ className: 'sa-bot-select' })).toHaveLength(0);
    expect(renderer.root.findAllByType(FeishuHistoryView)).toHaveLength(0);
    expect(fullText).not.toContain('Top Secret Ticket');
    expect(fullText).not.toContain('Confidential payroll details');
    expect(fullText).not.toContain('PRIVATE_CONVERSATION_BODY');
    expect(fullText).not.toContain('Executive Secret Room');
    expect(fullText).not.toContain('om_sensitive_draft');
  });

  it('切 Bot 遇到普通 500 故障时保留 Bot 切换器以允许切回，同时清空旧 Bot 工单与提示', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/superagent/overview')) {
        const appId = new URL(url, 'http://localhost').searchParams.get('appId');
        if (appId === 'cli_bot_b') {
          return Response.json({ ok: false, error: 'superagent_overview_failed' }, { status: 500 });
        }
        return Response.json(makeOverview({
          selectedAppId: 'cli_bot_a',
          tickets: [makeTicket({ routerAppId: 'cli_bot_a', title: 'Bot A Only Ticket' })],
        }));
      }
      if (url === '/api/groups') return Response.json({ chats: [] });
      throw new Error(`unexpected fetch: ${url}`);
    }));

    const renderer = await mountPage();
    expect(textOf(renderer.root)).toContain('Bot A Only Ticket');

    // 切到 Bot B 触发 500
    const botSelect = renderer.root.findByProps({ className: 'sa-bot-select' });
    await act(async () => {
      botSelect.props.onChange({ currentTarget: { value: 'cli_bot_b' } });
    });
    await flushMicrotasks();

    // 报错时旧 Bot A 工单已清，但 Bot 切换器仍可用
    expect(renderer.root.findAllByProps({ className: 'sa-banner is-error' })).toHaveLength(1);
    expect(textOf(renderer.root)).not.toContain('Bot A Only Ticket');
    const selectAfterError = renderer.root.findByProps({ className: 'sa-bot-select' });
    expect(selectAfterError.findAllByType('option')).toHaveLength(2);

    // 切回 Bot A 恢复正常
    await act(async () => {
      selectAfterError.props.onChange({ currentTarget: { value: 'cli_bot_a' } });
    });
    await flushMicrotasks();
    expect(textOf(renderer.root)).toContain('Bot A Only Ticket');
  });
});

describe('跨工单会话隔离 (TicketConversationPane)', () => {
  it('工单 A 会话加载完毕后切到历史请求挂起的工单 B，工单 A 私密消息与计数不得出现在工单 B 下且旧会话被立即清理', async () => {
    const historyBGate = createDeferred<Response>();
    const abortedSignals: boolean[] = [];

    const ticketA = makeTicket({ ticketId: 'T-1', title: 'Ticket A', workerSessionId: 'sess_a' });
    const ticketB = makeTicket({ ticketId: 'T-2', seq: 2, title: 'Ticket B', workerSessionId: 'sess_b' });

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/superagent/overview')) {
        return Response.json(makeOverview({ tickets: [ticketA, ticketB] }));
      }
      if (url === '/api/groups') return Response.json({ chats: [] });
      if (url.includes('/api/sessions/sess_a/history/reactions')) {
        init?.signal?.addEventListener('abort', () => abortedSignals.push(true));
        return new Promise<Response>(() => {});
      }
      if (url.includes('/api/sessions/sess_a/history')) {
        return Response.json({
          ok: true,
          hasMore: false,
          messages: [{
            messageId: 'om_a_secret',
            msgType: 'text',
            senderType: 'user',
            content: 'SECRET_TICKET_A_CONVERSATION',
            createTime: 1_700_000_000_000,
          }],
        });
      }
      if (url.includes('/api/sessions/sess_b/history')) {
        return historyBGate.promise;
      }
      return Response.json({ ok: true });
    }));

    const renderer = await mountPage();
    await flushMicrotasks();

    // 确认工单 A 会话和消息计数已渲染
    const historySection = () => renderer.root.findByProps({ className: 'sa-history-section' });
    expect(renderer.root.findAllByType(FeishuHistoryView)).toHaveLength(1);
    expect(renderer.root.findByType(FeishuHistoryView).props.sessionId).toBe('sess_a');
    expect(textOf(historySection())).toContain('SECRET_TICKET_A_CONVERSATION');
    expect(historySection().findAllByProps({ className: 'sa-chip' })).toHaveLength(1);

    // 切换到历史请求挂起的工单 B
    const rowB = renderer.root.findAllByType('li').find(li =>
      li.findByProps({ className: 'sa-ticket-id' }).children[0] === 'T-2')!;
    act(() => {
      rowB.props.onClick();
    });

    // 立即断言：工单 B 下不得暴露工单 A 的 FeishuHistoryView、私密内容或消息计数，且旧会话的挂起请求已中止
    expect(renderer.root.findByType('h2').children.join('')).toBe('Ticket B');
    expect(renderer.root.findAllByType(FeishuHistoryView)).toHaveLength(0);
    expect(historySection().findAllByProps({ className: 'sa-chip' })).toHaveLength(0);
    expect(textOf(historySection())).not.toContain('SECRET_TICKET_A_CONVERSATION');
    expect(textOf(historySection())).toContain(tr('superAgent.conversationLoading'));
    expect(abortedSignals.length).toBeGreaterThan(0);

    // 工单 B 历史落地后正确渲染工单 B 内容
    await act(async () => {
      historyBGate.resolve(Response.json({
        ok: true,
        hasMore: false,
        messages: [{
          messageId: 'om_b_1',
          msgType: 'text',
          senderType: 'user',
          content: 'TICKET_B_CONVERSATION',
          createTime: 1_700_000_001_000,
        }],
      }));
    });
    await flushMicrotasks();

    expect(renderer.root.findByType(FeishuHistoryView).props.sessionId).toBe('sess_b');
    expect(textOf(historySection())).toContain('TICKET_B_CONVERSATION');
    expect(textOf(historySection())).not.toContain('SECRET_TICKET_A_CONVERSATION');
  });

  it('状态滞后窗口内（historyState 仍为工单 A 但已切到工单 B）不得渲染工单 A 消息、计数徽章或向工单 A 回写表情', async () => {
    const closeHistoryModal = vi.fn();
    const openHistoryById = vi.fn();
    const updateHistoryReactions = vi.fn();
    const staleStateA = {
      sessionId: 'sess_a',
      openGeneration: 1,
      loading: false,
      messages: [{
        messageId: 'om_a_secret',
        msgType: 'text',
        senderType: 'user' as const,
        content: 'SECRET_STALE_A_MESSAGE',
        createTime: 1_700_000_000_000,
      }],
    };
    vi.spyOn(sessionHistoryHook, 'useSessionHistoryState').mockReturnValue({
      historyState: staleStateA,
      openHistoryById,
      closeHistoryModal,
      loadMoreSessionHistory: vi.fn(),
      updateHistoryReactions,
      refreshHistoryModal: vi.fn(async () => {}),
      openHistoryModal: vi.fn(),
      appendHistoryOptimisticMessage: vi.fn(),
      preloadHistory: vi.fn(),
    } as ReturnType<typeof sessionHistoryHook.useSessionHistoryState>);

    const ticketA = makeTicket({ ticketId: 'T-1', title: 'Ticket A', workerSessionId: 'sess_a' });
    const ticketB = makeTicket({ ticketId: 'T-2', seq: 2, title: 'Ticket B', workerSessionId: 'sess_b' });

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/superagent/overview')) {
        return Response.json(makeOverview({ tickets: [ticketA, ticketB] }));
      }
      if (url === '/api/groups') return Response.json({ chats: [] });
      throw new Error(`unexpected fetch: ${url}`);
    }));

    const renderer = await mountPage();
    const historySection = () => renderer.root.findByProps({ className: 'sa-history-section' });

    // 工单 A 正常展示
    expect(renderer.root.findAllByType(FeishuHistoryView)).toHaveLength(1);
    expect(textOf(historySection())).toContain('SECRET_STALE_A_MESSAGE');
    expect(historySection().findAllByProps({ className: 'sa-chip' })).toHaveLength(1);

    // 切换到工单 B（mock 模拟 historyState 仍滞留在 sess_a 的渲染窗口）
    const rowB = renderer.root.findAllByType('li').find(li =>
      li.findByProps({ className: 'sa-ticket-id' }).children[0] === 'T-2')!;
    act(() => {
      rowB.props.onClick();
    });

    // 切会话时必须触发旧会话清理，且滞后的 sess_a 消息、徽章与 FeishuHistoryView 不得渲染在工单 B 下
    expect(closeHistoryModal).toHaveBeenCalled();
    expect(openHistoryById).toHaveBeenCalledWith('sess_b');
    expect(renderer.root.findAllByType(FeishuHistoryView)).toHaveLength(0);
    expect(historySection().findAllByProps({ className: 'sa-chip' })).toHaveLength(0);
    expect(textOf(historySection())).not.toContain('SECRET_STALE_A_MESSAGE');
    expect(textOf(historySection())).toContain(tr('superAgent.conversationLoading'));
  });
});

describe('订阅表单运行时边界校验', () => {
  it('validateSubscriptionInput 校验枚举白名单、长度、控制字符与空白字符', () => {
    expect(validateSubscriptionInput({ kind: 'invalid_kind', chatId: 'oc_1', refId: 'om_1' }).ok).toBe(false);
    expect(validateSubscriptionInput({ kind: 'thread', chatId: '   ', refId: 'om_1' }).ok).toBe(false);
    expect(validateSubscriptionInput({ kind: 'thread', chatId: 'oc_1', refId: '   ' }).ok).toBe(false);
    expect(validateSubscriptionInput({ kind: 'thread', chatId: 'oc_1\r\n', refId: 'om_1' }).ok).toBe(false);
    expect(validateSubscriptionInput({ kind: 'thread', chatId: 'oc_1', refId: 'om_1\r\ninject' }).ok).toBe(false);
    expect(validateSubscriptionInput({ kind: 'thread', chatId: 'oc_1\u007f', refId: 'om_1' }).ok).toBe(false);
    expect(validateSubscriptionInput({ kind: 'thread', chatId: 'oc_1 oc_2', refId: 'om_1' }).ok).toBe(false);
    expect(validateSubscriptionInput({ kind: 'thread', chatId: 'oc_1', refId: 'om_1 om_2' }).ok).toBe(false);
    expect(validateSubscriptionInput({
      kind: 'thread',
      chatId: 'c'.repeat(MAX_SUBSCRIPTION_CHAT_ID_LEN + 1),
      refId: 'om_1',
    }).ok).toBe(false);
    expect(validateSubscriptionInput({
      kind: 'thread',
      chatId: 'oc_1',
      refId: 'r'.repeat(MAX_SUBSCRIPTION_REF_ID_LEN + 1),
    }).ok).toBe(false);

    expect(validateSubscriptionInput({
      kind: 'anchor_msg',
      chatId: '  oc_valid_1  ',
      refId: '  om_valid_1  ',
    })).toEqual({
      ok: true,
      kind: 'anchor_msg',
      chatId: 'oc_valid_1',
      refId: 'om_valid_1',
    });
  });

  it('提交含 CRLF、超长 refId、含空白 chatId 或非法 subKind 时 fail-closed 报错且不发 POST', async () => {
    let postCalls = 0;
    const postedBodies: Array<Record<string, unknown>> = [];

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/superagent/overview')) {
        return Response.json(makeOverview({
          tickets: [makeTicket({ originChatId: '  oc_origin_trimmed  ' })],
        }));
      }
      if (url === '/api/groups') return Response.json({ chats: [] });
      if (url.includes('/subscriptions') && init?.method === 'POST') {
        postCalls += 1;
        postedBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return Response.json({ ok: true });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }));

    const renderer = await mountPage();
    const form = () => renderer.root.findByProps({ className: 'sa-sub-form' });
    const select = () => form().findByType('select');
    const chatInput = () => form().findAllByType('input')[0]!;
    const refInput = () => form().findAllByType('input')[1]!;

    expect(chatInput().props.maxLength).toBe(MAX_SUBSCRIPTION_CHAT_ID_LEN);
    expect(refInput().props.maxLength).toBe(MAX_SUBSCRIPTION_REF_ID_LEN);

    // 尝试注入非法 subKind：select onChange 拒绝更新，保持合法值
    act(() => {
      select().props.onChange({ currentTarget: { value: 'evil_kind' } });
    });
    expect(select().props.value).toBe('thread');

    // 1) 含 \r\n 的 refId
    act(() => {
      refInput().props.onChange({ currentTarget: { value: 'om_123\r\nforged' } });
    });
    act(() => {
      form().props.onSubmit({ preventDefault: () => {} });
    });
    expect(postCalls).toBe(0);
    expect(renderer.root.findAllByProps({ className: 'sa-banner is-error' })).toHaveLength(1);

    // 2) 超 256 字符的 refId
    act(() => {
      refInput().props.onChange({ currentTarget: { value: 'x'.repeat(MAX_SUBSCRIPTION_REF_ID_LEN + 1) } });
    });
    act(() => {
      form().props.onSubmit({ preventDefault: () => {} });
    });
    expect(postCalls).toBe(0);
    expect(renderer.root.findAllByProps({ className: 'sa-banner is-error' })).toHaveLength(1);

    // 3) 含空白字符的 chatId
    act(() => {
      chatInput().props.onChange({ currentTarget: { value: 'oc_1 oc_2' } });
      refInput().props.onChange({ currentTarget: { value: 'om_ok_1' } });
    });
    act(() => {
      form().props.onSubmit({ preventDefault: () => {} });
    });
    expect(postCalls).toBe(0);
    expect(renderer.root.findAllByProps({ className: 'sa-banner is-error' })).toHaveLength(1);

    // 4) 合法输入（留空 chatId 走 trimmed originChatId）正常提交
    act(() => {
      chatInput().props.onChange({ currentTarget: { value: '' } });
      refInput().props.onChange({ currentTarget: { value: '  om_ok_2  ' } });
    });
    await act(async () => {
      form().props.onSubmit({ preventDefault: () => {} });
    });
    await flushMicrotasks();

    expect(postCalls).toBe(1);
    expect(postedBodies[0]).toEqual({
      kind: 'thread',
      chatId: 'oc_origin_trimmed',
      refId: 'om_ok_2',
    });
  });

  it('busy 期间直接触发 onSubmit（回车提交）被拦截，不发出并发 POST', async () => {
    const subGate = createDeferred<Response>();
    let postCalls = 0;

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/superagent/overview')) {
        return Response.json(makeOverview());
      }
      if (url === '/api/groups') return Response.json({ chats: [] });
      if (url.includes('/subscriptions') && init?.method === 'POST') {
        postCalls += 1;
        return subGate.promise;
      }
      throw new Error(`unexpected fetch: ${url}`);
    }));

    const renderer = await mountPage();
    const form = () => renderer.root.findByProps({ className: 'sa-sub-form' });
    const refInput = () => form().findAllByType('input')[1]!;

    act(() => {
      refInput().props.onChange({ currentTarget: { value: 'om_once' } });
    });
    act(() => {
      form().props.onSubmit({ preventDefault: () => {} });
      form().props.onSubmit({ preventDefault: () => {} });
    });

    expect(postCalls).toBe(1);
    await act(async () => {
      subGate.resolve(Response.json({ ok: true }));
    });
    await flushMicrotasks();
    expect(postCalls).toBe(1);
  });
});

describe('多 Bot 同号工单复合键隔离与时间戳边界', () => {
  it('formatTime 过滤非法、<=0 与溢出 Date 范围的时间戳', () => {
    expect(formatTime(undefined)).toBe('-');
    expect(formatTime(0)).toBe('-');
    expect(formatTime(-1)).toBe('-');
    expect(formatTime(Number.NaN)).toBe('-');
    expect(formatTime(Number.POSITIVE_INFINITY)).toBe('-');
    expect(formatTime(1e20)).toBe('-');
    expect(formatTime(1_700_000_000_000)).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(ticketCompositeKey('cli_a', 'T-1')).toBe('cli_a:T-1');
  });

  it('双 Bot 同号 T-1 审计表标题互不覆盖、列表仅精确高亮选中项，且溢出/负数时间戳渲染 "-" 而非 NaN', async () => {
    const ticketA = makeTicket({
      routerAppId: 'cli_bot_a',
      ticketId: 'T-1',
      title: 'Alpha From Bot A',
      lastRoutedAt: 1e20,
    });
    const ticketB = makeTicket({
      routerAppId: 'cli_bot_b',
      ticketId: 'T-1',
      title: 'Beta From Bot B',
      lastRoutedAt: -1,
    });

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/superagent/overview')) {
        return Response.json(makeOverview({
          tickets: [ticketA, ticketB],
          events: [
            {
              eventId: 101,
              routerAppId: 'cli_bot_a',
              sourceChatId: 'oc_1',
              sourceMessageId: 'om_1',
              path: 'passthrough_thread',
              ticketId: 'T-1',
              status: 'delivered',
              createdAt: 1_700_000_000_000,
              updatedAt: 1e20,
              handbackCount: 0,
            },
            {
              eventId: 102,
              routerAppId: 'cli_bot_b',
              sourceChatId: 'oc_2',
              sourceMessageId: 'om_2',
              path: 'passthrough_thread',
              ticketId: 'T-1',
              status: 'delivered',
              createdAt: 1_700_000_000_000,
              updatedAt: -1,
              handbackCount: 0,
            },
          ],
        }));
      }
      if (url === '/api/groups') return Response.json({ chats: [] });
      throw new Error(`unexpected fetch: ${url}`);
    }));

    const renderer = await mountPage();

    // 列表仅精确匹配 (routerAppId, ticketId) 高亮 1 行，而非两行同时 is-selected
    const selectedRows = renderer.root.findAllByProps({ className: 'sa-ticket-item is-selected' });
    expect(selectedRows).toHaveLength(1);
    expect(textOf(selectedRows[0]!)).toContain('Alpha From Bot A');

    // 审计表两条同号 T-1 事件分别展示各自 Bot 的工单标题
    const eventTitles = renderer.root.findAllByProps({ className: 'sa-event-ticket-title' })
      .map(node => textOf(node));
    expect(eventTitles).toEqual(['Alpha From Bot A', 'Beta From Bot B']);

    // 溢出与负数时间戳均渲染为 '-'，页面无任何 NaN
    expect(textOf(renderer.root)).not.toContain('NaN');
    const eventRows = renderer.root.findByProps({ className: 'sa-panel sa-events-panel' })
      .findByType('tbody')
      .findAllByType('tr');
    expect(textOf(eventRows[0]!.findAllByType('td')[0]!)).toBe('-');
    expect(textOf(eventRows[1]!.findAllByType('td')[0]!)).toBe('-');
  });
});
