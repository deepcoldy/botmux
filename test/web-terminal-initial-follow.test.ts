import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// 非文本断言：执行页面实际下发的消息处理与滚动脚本，保留模板转义和异步写入顺序。
const source = readFileSync(join(process.cwd(), 'src/worker.ts'), 'utf8');
function section(from: string, to: string, pipe = true) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(from);
  return new Function('isTmuxMode', 'isPipeMode', 'return `' + source.slice(start, end) + '`')(true, pipe);
}
const script = [
  section('var _WB_THEME_KEYS=', '// ── OSC 52 clipboard'),
  section('function _followFixedGridBottom()', 'function _scrollFixedGrid('),
  section('(function connect(){', '// ── Wheel / touch scroll handling'),
].join('\n');

type Handler = (event: Record<string, unknown>) => void;

function eventTarget() {
  const listeners = new Map<string, Handler[]>();
  return {
    addEventListener(type: string, fn: Handler) {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
    fire(type: string, event: Record<string, unknown> = {}) {
      for (const fn of listeners.get(type) ?? []) fn(event);
    },
  };
}

function boot(fixedSize = false, pipe = true) {
  const root = { ...eventTarget(), scrollHeight: 300, clientHeight: 100, scrollTop: 200 };
  const viewport = { scrollHeight: 500, clientHeight: 100, scrollTop: 400 };
  const win = { ...eventTarget(), parent: {} };
  const active = { viewportY: 100, baseY: 100 };
  const frames: Array<() => void> = [];
  const writes: Array<() => void> = [];
  const term = {
    buffer: { active, normal: active }, options: {}, element: { querySelector: () => viewport },
    scrollToBottom() { active.viewportY = active.baseY; },
    scrollToLine(y: number) { active.viewportY = y; },
    reset() { active.viewportY = 0; },
    clear() {},
    write(_data: string, done: () => void) { writes.push(done); },
  };
  const noop = () => {};
  const scope = {
    term, fixedSize, window: { ...win, removeEventListener: noop }, document: { getElementById: () => root, querySelector: () => viewport },
    requestAnimationFrame: (fn: () => void) => frames.push(fn),
    WebSocket: class {}, location: { pathname: '/' }, el: {}, setTimeout: noop, clearTimeout: noop,
    _wbResetBytes: noop, _wbSetWsWrite: noop, _wbConnectionStatus: noop, _wbBootstrapError: noop,
    _wbDecodeWriteFrame: () => null, _wbRecordOutput: noop, _wbQuickReply: noop, _wbMimRegex: /never/,
    hasToken: true, _canScrollLocal: () => true, _endScrollBurst: noop,
    _fixedTouch: { x: 10, y: 10 }, _setFixedGrid: noop, sendResize: noop, _wbReconnect: (_code: number, connect: () => void) => connect(),
    _wbHideBytes: noop, _wbQuickAbort: noop, _wbApplyAutoFontSize: noop, fit: { fit: noop },
  };
  const socket = new Function(...Object.keys(scope), `
    var ws_,_motionT,_motionPend,_wbKeyData,_wbPasteEvent,_wbFirstFrame,_lastC,_lastR,_wbParentOrigin,_wbLineHeightBase;
    ${script}
    ${section('// Single-finger touch scrolling:', '// ── Mobile input bar', pipe)}
    return () => ws_;
  `)(...Object.values(scope));
  return {
    root, viewport, win, active,
    frame() {
      let batch = frames.splice(0);
      let guard = 0;
      // Reader recheck waits for xterm's own next animation-frame sync.
      while (batch.length && guard < 20) {
        for (const fn of batch) fn();
        batch = frames.splice(0);
        guard += 1;
      }
    },
    finish() { writes.splice(0).forEach(done => done()); },
    send(data = 'output') { socket().onmessage({ data }); },
    reconnect() { socket().onclose({ code: 1006 }); socket().onopen(); },
  };
}

const history = (added = 0) => `\x1b]1989;history;${added}\x07screen`;

describe('web terminal bottom follow', () => {
  it('repairs buffer and native drift on later output, reconnect and fixed-grid rebase', () => {
    const p = boot(true);
    for (const data of ['seed', 'redraw', history()]) {
      p.send(data);
      p.finish();
      p.active.viewportY = 98;
      p.viewport.scrollTop = 390;
      p.root.scrollTop = 120;
      p.frame();
      expect(p.active.viewportY).toBe(100);
      expect(p.viewport.scrollTop).toBeGreaterThanOrEqual(400);
      expect(p.root.scrollTop).toBeGreaterThanOrEqual(200);
    }
    p.root.fire('pointerdown', { pointerType: 'touch', target: p.viewport });
    p.root.fire('touchstart', { touches: [{ clientY: 10 }] });
    p.root.fire('touchmove', { touches: [{ clientX: 90, clientY: 10 }], preventDefault() {}, stopPropagation() {} });
    p.root.fire('touchmove', { touches: [{}, {}] });
    p.win.fire('pointerup');
    p.send('\x1b]1989;follower;80;24\x07');
    p.active.viewportY = 90;
    p.frame();
    expect(p.active.viewportY).toBe(100);
    p.active.viewportY = 0;
    p.reconnect();
    p.frame();
    expect(p.active.viewportY).toBe(100);
  });

  it('leaves attach gestures to xterm and tmux copy-mode', () => {
    const p = boot(false, false);
    p.root.fire('touchstart', { touches: [{ clientY: 10 }] });
    p.root.fire('touchmove', { touches: [{ clientX: 10, clientY: 30 }] });
    expect(p.viewport.scrollTop).toBe(400);
  });

  it('drives pipe scrollback directly and resumes after a swipe back', () => {
    const p = boot();
    const swipe = (y: number) => {
      p.root.fire('touchstart', { touches: [{ clientY: 10 }] });
      p.root.fire('touchmove', { touches: [{ clientX: 10, clientY: y }], preventDefault() {}, stopPropagation() {} });
      p.root.fire('touchend');
      p.frame();
    };
    swipe(30);
    p.reconnect();
    p.send('replay');
    p.finish();
    p.frame();
    expect(p.viewport.scrollTop).toBe(380);
    swipe(-10);
    p.active.viewportY = 98;
    p.reconnect();
    p.frame();
    expect(p.active.viewportY).toBe(100);
  });

  it.each(['wheel', 'touchmove', 'Home', 'PageUp', 'scrollbar'])('respects a one-row %s scroll even during a queued paint', input => {
    const p = boot();
    p.send();
    p.finish();
    if (input === 'scrollbar') p.root.fire('pointerdown', { target: p.viewport });
    else if (input === 'wheel' || input === 'touchmove') p.root.fire(input, { deltaY: -1, touches: [{ clientX: 10, clientY: 30 }] });
    else p.win.fire('keydown', { key: input });
    p.active.viewportY = 99;
    p.frame();
    p.win.fire('pointerup');
    p.frame();
    p.reconnect();
    p.send(history());
    p.finish();
    p.frame();
    expect(p.active.viewportY).toBe(99);
    p.root.fire('wheel', { deltaY: 1 });
    p.active.viewportY = 100;
    p.frame();
    p.active.viewportY = 98;
    p.send();
    p.finish();
    p.frame();
    expect(p.active.viewportY).toBe(100);
  });

  it('keeps outer history until both axes return, then follows appearance changes', () => {
    const p = boot(true);
    const appearance = () => p.win.fire('message', {
      source: p.win.parent, data: { type: 'botmux:wb-appearance', theme: new Proxy({}, { get: () => '#fff' }) },
    });
    p.root.fire('wheel', { deltaY: -10 });
    p.root.scrollTop = 190;
    p.frame();
    appearance();
    p.frame();
    expect(p.root.scrollTop).toBe(190);
    p.root.fire('wheel', { deltaY: 10 });
    p.root.scrollTop = 200;
    p.frame();
    p.root.scrollHeight += 50;
    appearance();
    p.frame();
    expect(p.root.scrollTop).toBeGreaterThanOrEqual(250);
  });

  it.each([NaN, Infinity, -1, 2.5, Number.MAX_SAFE_INTEGER + 1])('bounds invalid history row %s before restoring', row => {
    const p = boot();
    p.root.fire('wheel', { deltaY: -1 });
    p.active.viewportY = row;
    p.send(history());
    p.finish();
    expect(p.active.viewportY).toBe(0);
  });

  it('clamps a prepended anchor to the new end and rejects overflowing prefix counts', () => {
    const p = boot();
    p.active.viewportY = 95;
    p.send(history(20));
    p.finish();
    expect(p.active.viewportY).toBe(100);
    p.active.viewportY = 25;
    p.send('\x1b]1989;history;' + '9'.repeat(400) + '\x07screen');
    p.finish();
    expect(p.active.viewportY).toBe(25);
  });

  it('preserves prepended rows through a second snapshot', () => {
    const p = boot();
    p.active.viewportY = 12;
    p.send(history(8));
    p.send(history());
    p.finish();
    p.frame();
    expect(p.active.viewportY).toBe(20);
  });
});
