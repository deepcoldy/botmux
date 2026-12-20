import React from 'react';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HistoryModal } from '../src/dashboard/web/sessions-page.js';
import { store } from '../src/dashboard/web/store.js';
import type { HistoryState } from '../src/dashboard/web/session-history/types.js';

class FakeScrollBody {
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  style: { overflowAnchor?: string } = {};
  readonly content = {};
  readonly firstElementChild = this.content;
  private readonly listeners = new Map<string, Set<(event: any) => void>>();

  addEventListener(type: string, listener: (event: any) => void): void {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: (event: any) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  querySelector(selector: string): unknown {
    return selector === '.fh-view' ? this.content : null;
  }

  emit(type: string, event: any = {}): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener({ target: this, ...event });
  }
}

function state(sessionId: string, count = 1): HistoryState {
  return {
    sessionId,
    loading: false,
    hasMore: true,
    pageToken: `before-${sessionId}`,
    messages: Array.from({ length: count }, (_, index) => ({
      messageId: `om_${sessionId}_${index}`,
      senderId: 'ou_user',
      senderType: 'user',
      msgType: 'text',
      content: `message ${index}`,
      createTime: index + 1,
    })),
  };
}

describe('session history sticky bottom scrolling', () => {
  let renderer: ReactTestRenderer | undefined;
  let frames: Map<number, FrameRequestCallback>;
  let frameId: number;
  let resizeObservers: Array<{ callback: ResizeObserverCallback; observe: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }>;

  const flushFrames = () => {
    const pending = [...frames.values()];
    frames.clear();
    for (const callback of pending) callback(0);
  };

  beforeEach(() => {
    frames = new Map();
    frameId = 0;
    resizeObservers = [];
    vi.stubGlobal('window', {
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      setTimeout,
      clearTimeout,
      requestAnimationFrame: (callback: FrameRequestCallback) => {
        const id = ++frameId;
        frames.set(id, callback);
        return id;
      },
      cancelAnimationFrame: (id: number) => { frames.delete(id); },
    });
    vi.stubGlobal('ResizeObserver', class {
      readonly observe = vi.fn();
      readonly disconnect = vi.fn();
      constructor(readonly callback: ResizeObserverCallback) {
        resizeObservers.push(this);
      }
    });
    store.replaceSnapshot([
      { sessionId: 's-a', status: 'idle', larkAppId: 'cli_a', cliId: 'claude', title: 'A' },
      { sessionId: 's-b', status: 'idle', larkAppId: 'cli_a', cliId: 'claude', title: 'B' },
    ], null);
  });

  afterEach(async () => {
    if (renderer) await act(async () => renderer?.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
  });

  it('waits for showModal, blocks premature auto-pagination, follows growth, and releases on upward intent', async () => {
    const body = new FakeScrollBody();
    const loadMore = vi.fn();
    const dialog = {
      open: false,
      showModal: vi.fn(() => {
        dialog.open = true;
        body.clientHeight = 200;
        body.scrollHeight = 1000;
        // The browser can dispatch a scroll before a cached open reaches onOpen.
        body.scrollTop = 0;
        body.emit('scroll');
        flushFrames();
      }),
      close: vi.fn(() => { dialog.open = false; }),
    };
    const props = { onClose: vi.fn(), onLoadMore: loadMore };

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(HistoryModal, { ...props, state: state('s-a') }), {
        createNodeMock: element => {
          if (element.type === 'dialog') return dialog;
          if (element.props.className === 'history-body') return body;
          return null;
        },
      });
    });
    expect(dialog.showModal).toHaveBeenCalledTimes(1);
    expect(loadMore).not.toHaveBeenCalled();
    expect(body.scrollTop).toBe(1000);

    // A card/SWR React commit follows the newest content before paint.
    body.scrollHeight = 1250;
    await act(async () => {
      renderer!.update(React.createElement(HistoryModal, { ...props, state: state('s-a', 2) }));
    });
    expect(body.scrollTop).toBe(1250);
    await act(async () => flushFrames());

    // An image finishing later takes the captured load path; ResizeObserver is
    // exercised separately for card/layout-only growth.
    body.scrollHeight = 1450;
    body.emit('load');
    await act(async () => flushFrames());
    expect(body.scrollTop).toBe(1450);
    body.scrollHeight = 1600;
    await act(async () => resizeObservers[0]!.callback([], {} as ResizeObserver));
    await act(async () => flushFrames());
    expect(body.scrollTop).toBe(1600);

    body.emit('wheel', { deltaY: -120 });
    body.scrollTop = 900;
    body.scrollHeight = 1900;
    await act(async () => resizeObservers[0]!.callback([], {} as ResizeObserver));
    await act(async () => flushFrames());
    expect(body.scrollTop).toBe(900);

    // Switching the same mounted dialog to another cached session must neither
    // keep the old offset nor the old released/sticky state.
    body.scrollHeight = 2200;
    const switched = state('s-b', 3);
    await act(async () => {
      renderer!.update(React.createElement(HistoryModal, { ...props, state: switched }));
    });
    expect(body.scrollTop).toBe(2200);

    // Same-session close/reopen may be batched without a null render. A fresh
    // open generation must still reset a previously released sticky state even
    // when the cached messages array is reused verbatim.
    body.emit('wheel', { deltaY: -80 });
    body.scrollTop = 120;
    body.scrollHeight = 2500;
    const reopened: HistoryState = { ...switched, openGeneration: 2 };
    await act(async () => {
      renderer!.update(React.createElement(HistoryModal, { ...props, state: reopened }));
    });
    expect(body.scrollTop).toBe(2500);
  });

  it('restores bottom pin after a same-batch close+reopen that skips the null commit', async () => {
    const body = new FakeScrollBody();
    // Pre-measured sizes like the passing clamp case: the first pin layout effect
    // runs before the passive showModal effect in the initial commit.
    body.clientHeight = 200;
    body.scrollHeight = 1200;
    body.scrollTop = 0;
    const loadMore = vi.fn();
    const dialog = {
      open: false,
      showModal: vi.fn(() => {
        dialog.open = true;
        body.clientHeight = 200;
        body.scrollHeight = 1200;
        body.scrollTop = 0;
        body.emit('scroll');
      }),
      close: vi.fn(),
    };
    const props = { onClose: vi.fn(), onLoadMore: loadMore };

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(HistoryModal, { ...props, state: state('s-a') }), {
        createNodeMock: element => {
          if (element.type === 'dialog') return dialog;
          if (element.props.className === 'history-body') return body;
          return null;
        },
      });
    });
    await act(async () => flushFrames());
    expect(body.scrollTop).toBe(1200);
    expect(dialog.showModal).toHaveBeenCalledTimes(1);

    // Click close (local dialogVisible=false) and reopen with a new generation
    // in the same act, without ever committing a null props.state. The reopened
    // page carries more content and starts at top, as a fresh open layout does.
    const closeControl = renderer!.root.findAll(node => node.props && node.props.id === 'history-close')[0];
    expect(closeControl).toBeTruthy();
    await act(async () => {
      closeControl.props.onClick({ stopPropagation: () => {}, currentTarget: {} });
      body.scrollHeight = 1800;
      body.scrollTop = 0;
      renderer!.update(React.createElement(HistoryModal, {
        ...props,
        state: { ...state('s-a', 3), openGeneration: 2 },
      }));
    });
    await act(async () => flushFrames());
    await act(async () => flushFrames());
    // The native dialog never re-showed (open stayed true across the batch), so
    // the committed open generation must itself restore visibility and re-pin.
    expect(dialog.showModal).toHaveBeenCalledTimes(1);
    expect(dialog.close).not.toHaveBeenCalled();
    expect(body.scrollTop).toBe(1800);
  });

  it('keeps stickiness when a layout shrink clamps scrollTop to the new bottom maximum', async () => {
    const body = new FakeScrollBody();
    // Initial content fills the viewport: max scroll = 1200 - 200 = 1000.
    body.clientHeight = 200;
    body.scrollHeight = 1200;
    body.scrollTop = 0;
    const loadMore = vi.fn();
    const dialog = {
      open: false,
      showModal: vi.fn(() => { dialog.open = true; body.scrollTop = 0; body.emit('scroll'); }),
      close: vi.fn(),
    };
    const props = { onClose: vi.fn(), onLoadMore: loadMore };

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(HistoryModal, { ...props, state: state('s-a') }), {
        createNodeMock: element => {
          if (element.type === 'dialog') return dialog;
          if (element.props.className === 'history-body') return body;
          return null;
        },
      });
    });
    await act(async () => flushFrames());
    expect(body.scrollTop).toBe(1200); // fake pin assigns scrollHeight

    // Layout shrinks; the browser clamps scrollTop to the new bottom max (800)
    // and fires a scroll event. This must NOT be treated as a user scroll-up.
    body.scrollHeight = 1000; // max scroll = 800
    body.scrollTop = 800;
    await act(async () => body.emit('scroll'));

    // Content grows again; a load/layout event re-pins because stickiness held.
    body.scrollHeight = 1400; // max scroll = 1200
    await act(async () => { body.emit('load'); flushFrames(); });
    expect(body.scrollTop).toBe(1400);
  });

  it('auto-loads older messages after the initial pin on a short page that never scrolls', async () => {
    const body = new FakeScrollBody();
    // Content shorter than the viewport: pin lands at a small scrollTop and no
    // user/scroll event is emitted afterwards.
    body.clientHeight = 200;
    body.scrollHeight = 100;
    body.scrollTop = 0;
    const loadMore = vi.fn();
    const dialog = { open: false, showModal: vi.fn(() => { dialog.open = true; }), close: vi.fn() };
    const props = { onClose: vi.fn(), onLoadMore: loadMore };

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(HistoryModal, { ...props, state: state('s-a') }), {
        createNodeMock: element => {
          if (element.type === 'dialog') return dialog;
          if (element.props.className === 'history-body') return body;
          return null;
        },
      });
    });
    // Let the pin RAF and the post-pin re-check RAF run.
    await act(async () => flushFrames());
    await act(async () => flushFrames());

    expect(dialog.showModal).toHaveBeenCalledTimes(1);
    expect(loadMore).toHaveBeenCalledTimes(1);
  });
});
