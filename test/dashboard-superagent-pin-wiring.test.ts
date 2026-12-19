import { isValidElement } from 'react';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as reactMount from '../src/dashboard/web/react-mount.js';
import { renderSuperAgentPage } from '../src/dashboard/web/superagent-page.js';
import { FeishuHistoryView } from '../src/dashboard/web/session-history/FeishuHistoryView.js';

class FakeScrollBody {
  scrollTop = 0;
  scrollHeight = 100;
  clientHeight = 200;
  style: Record<string, unknown> = {};
  readonly content = {};
  readonly firstElementChild = this.content;
  private listeners = new Map<string, Set<(e: any) => void>>();
  addEventListener(type: string, listener: (e: any) => void) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: (e: any) => void) {
    this.listeners.get(type)?.delete(listener);
  }
  querySelector(selector: string) {
    return selector === '.fh-view' ? this.content : null;
  }
  emit(type: string, event: any = {}) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener({ target: this, ...event });
  }
}

describe('Super-Agent short-page initial pin wiring', () => {
  let view: ReactTestRenderer | undefined;
  let frames: Map<number, FrameRequestCallback>;
  let frameId: number;
  let body: FakeScrollBody;

  beforeEach(() => {
    frames = new Map();
    frameId = 0;
    body = new FakeScrollBody();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('window', {
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      setTimeout,
      clearTimeout,
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        const id = ++frameId;
        frames.set(id, cb);
        return id;
      },
      cancelAnimationFrame: (id: number) => { frames.delete(id); },
    });
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
      constructor(readonly callback: ResizeObserverCallback) {}
    });

    const ticket = {
      ticketId: 'T-1', seq: 1, title: 'Short', status: 'open',
      routerAppId: 'cli_router', originChatId: 'oc_source', summary: '', subscriptions: [],
      activeWorkerGeneration: 0, createdAt: 1, updatedAt: 1, lastRoutedAt: 1, handbackCount: 0,
      workerSessionId: 's-sa-short',
    };
    const overview = {
      ok: true,
      bots: [{ larkAppId: 'cli_router', botName: 'Router', brand: 'feishu', online: true, superAgent: null }],
      selectedAppId: 'cli_router',
      tickets: [ticket],
      events: [],
      stats: { activeTickets: 1, totalTickets: 1, activeSubscriptions: 0, fastPathEvents: 0, handbackEvents: 0, failedEvents: 0 },
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/superagent/overview')) return Response.json(overview);
      if (url === '/api/groups') return Response.json({ chats: [] });
      if (url.includes('/api/sessions/s-sa-short/history')) {
        return Response.json({
          ok: true, hasMore: true, pageToken: 'older',
          messages: [{
            messageId: 'om_sa_1', msgType: 'text', senderType: 'user',
            content: 'short ticket', createTime: 1,
          }],
        });
      }
      return new Response('{}', { status: 200 });
    }));

    vi.spyOn(reactMount, 'mountReactPage').mockImplementation((_root, node) => {
      if (!isValidElement(node)) throw new Error('expected a page element');
      const renderer = TestRenderer.create(node, {
        createNodeMock: element => {
          if (element.props?.className === 'sa-history-body') return body;
          return null;
        },
      });
      view = renderer;
      return () => renderer.unmount();
    });
  });

  afterEach(() => {
    act(() => { view?.unmount(); });
    view = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const flushFrames = () => {
    const pending = [...frames.values()];
    frames.clear();
    for (const cb of pending) cb(0);
  };

  it('forwards the reactive initialPinVersion so the shared view can re-check after pin', async () => {
    await act(async () => { renderSuperAgentPage({} as HTMLElement); });
    // Select the only ticket to mount its conversation pane.
    await act(async () => {
      const row = view!.root.findAllByType('li').find(node =>
        node.findByProps({ className: 'sa-ticket-id' })?.children[0] === 'T-1');
      row?.props.onClick();
    });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    await act(async () => flushFrames());
    await act(async () => flushFrames());

    const views = view!.root.findAllByType(FeishuHistoryView);
    expect(views.length).toBeGreaterThan(0);
    // The R9 reactive signal must be wired through (a number), not undefined.
    expect(typeof views[0]!.props.initialPinVersion).toBe('number');
  });
});
