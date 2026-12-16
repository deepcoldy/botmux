/**
 * TopbarStatusMenu 交互契约（单测环境无 jsdom）：
 *
 * - attention 0 → 3 重渲染绝不自动弹出（本次需求的核心回归）；
 * - 点击触发开关；Escape / 外部 pointerdown / 「立即处理」链接关闭；
 * - hover 仅对精确指针生效，触摸 tap 不会被 pointerenter 预开；
 * - 弹层经 createPortal 挂到 document.body，且行内 fixed 定位使用
 *   getBoundingClientRect 的夹紧结果（390px 窄视口不越界）。
 *
 * 定位数学本身在 dashboard-status-popover-position.test.ts 覆盖；这里验证
 * 组件接线与开合状态机。
 */
import React from 'react';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

// react-dom 的 createPortal 在无 DOM 的测试渲染器里改成内联渲染，同时记录
// portal 目标容器，供断言「挂到 document.body」。工厂不引用外部可变绑定，
// 以保持 Bun 测试腿兼容（不使用 importOriginal / hoisted）。
const portalCalls: Array<{ container: unknown }> = [];
vi.mock('react-dom', () => ({
  createPortal: (node: unknown, container: unknown) => {
    portalCalls.push({ container });
    return node;
  },
}));

type Listener = (event: Record<string, unknown>) => void;
const docListeners: Record<string, Listener[]> = {};
const winListeners: Record<string, Listener[]> = {};
const bodyStub = { tagName: 'BODY' };
// 被 root / pop mock 的 contains 认作「在各自子树内」的事件目标。
// 分开两个集合：portal 出去的弹层不在 root DOM 子树，必须靠 popRef 认亲。
const rootInsideTargets = new Set<object>();
const popInsideTargets = new Set<object>();
const triggerFocus = vi.fn();
const nextTopbarFocus = vi.fn();
type FocusableMock = { focus: () => void };
let activeElement: object | null = null;
let triggerDomNode: FocusableMock | null = null;
let ctaDomNode: FocusableMock | null = null;
let popDomNode: FocusableMock | null = null;
let nextTopbarDomNode: FocusableMock | null = null;

function setDocumentFocus(node: object | null): void {
  activeElement = node;
}

function installDomStubs(viewport: { width: number; height: number }) {
  for (const key of Object.keys(docListeners)) delete docListeners[key];
  for (const key of Object.keys(winListeners)) delete winListeners[key];
  rootInsideTargets.clear();
  popInsideTargets.clear();
  triggerFocus.mockClear();
  nextTopbarFocus.mockClear();
  ctaFocus.mockClear();
  popFocus.mockClear();
  activeElement = null;
  triggerDomNode = null;
  ctaDomNode = null;
  popDomNode = null;
  nextTopbarDomNode = null;
  class NodeStub {}
  nextTopbarDomNode = Object.assign(new NodeStub(), {
    focus: () => {
      activeElement = nextTopbarDomNode;
      nextTopbarFocus();
    },
    getClientRects: () => [{ width: 32, height: 32 }],
  });
  vi.stubGlobal('Node', NodeStub);
  vi.stubGlobal('document', {
    body: bodyStub,
    get activeElement() { return activeElement; },
    addEventListener: (type: string, fn: Listener) => { (docListeners[type] ??= []).push(fn); },
    removeEventListener: (type: string, fn: Listener) => {
      docListeners[type] = (docListeners[type] ?? []).filter(f => f !== fn);
    },
  });
  vi.stubGlobal('window', {
    innerWidth: viewport.width,
    innerHeight: viewport.height,
    addEventListener: (type: string, fn: Listener) => { (winListeners[type] ??= []).push(fn); },
    removeEventListener: (type: string, fn: Listener) => {
      winListeners[type] = (winListeners[type] ?? []).filter(f => f !== fn);
    },
    dispatchEvent: () => true,
  });
}

function dispatchDoc(type: string, event: Record<string, unknown>): void {
  for (const fn of docListeners[type] ?? []) fn(event);
}

const RECT = { top: 96, left: 16, width: 118, height: 36, bottom: 132, right: 134 };
// 与弹层 / 触发区的几何矩形，用于坐标感知的「真正离开表面」判定。
const ROOT_RECT = { top: 90, left: 16, width: 150, height: 40, bottom: 130, right: 166 };
const POP_RECT = { top: 140, left: 12, width: 300, height: 220, bottom: 360, right: 312 };

const ctaFocus = vi.fn();
const popFocus = vi.fn();

function fakeNodeMock(element: { type?: unknown; props?: Record<string, unknown> }) {
  const props = element.props ?? {};
  const className = typeof props.className === 'string' ? props.className : '';
  if (props.id === 'status') {
    const node = {
      getBoundingClientRect: () => ({ ...RECT }),
      focus: () => {
        activeElement = node;
        triggerFocus();
      },
      contains: (target: unknown) => target === node,
      closest: (selector: string) => selector === '.topbar-actions'
        ? { querySelectorAll: () => [triggerDomNode, nextTopbarDomNode].filter(Boolean) }
        : null,
    };
    triggerDomNode = node;
    return node;
  }
  if (className.includes('topbar-attention-notice')) {
    const node = {
      focus: () => {
        activeElement = node;
        ctaFocus();
      },
      getBoundingClientRect: () => ({ ...POP_RECT }),
    };
    ctaDomNode = node;
    return node;
  }
  if (className.includes('topbar-status-pop')) {
    const node = {
      focus: () => {
        activeElement = node;
        popFocus();
      },
      getBoundingClientRect: () => ({ ...POP_RECT }),
      contains: (target: unknown) => target === node || target === ctaDomNode || popInsideTargets.has(target as object),
      closest: () => null,
    };
    popDomNode = node;
    return node;
  }
  if (className.includes('topbar-status-menu')) {
    return {
      getBoundingClientRect: () => ({ ...ROOT_RECT }),
      contains: (target: unknown) => target === triggerDomNode || rootInsideTargets.has(target as object),
      closest: () => null,
    };
  }
  return null;
}

function summary(attention: number, withNotice = false) {
  return {
    working: 2,
    attention,
    idle: 5,
    onlineBots: 4,
    attentionNotice: withNotice && attention > 0
      ? { count: attention, time: '3 分钟前', bot: 'Alpha', reason: '等待确认' }
      : null,
  };
}

let renderer: TestRenderer.ReactTestRenderer | null = null;

function mount(attention = 0, withNotice = false) {
  portalCalls.length = 0;
  let created!: TestRenderer.ReactTestRenderer;
  act(() => {
    created = TestRenderer.create(
      React.createElement(TopbarStatusMenu, { summary: summary(attention, withNotice) }),
      { createNodeMock: fakeNodeMock },
    );
  });
  renderer = created;
  return created;
}

function triggerButton(root: ReactTestInstance): ReactTestInstance {
  return root.findByProps({ id: 'status' });
}

function popNode(root: ReactTestInstance): ReactTestInstance {
  return root.find((node: ReactTestInstance) =>
    typeof node.props.className === 'string'
    && node.props.className.includes('topbar-status-pop'));
}

function rootNode(root: ReactTestInstance): ReactTestInstance {
  return root.find((node: ReactTestInstance) =>
    typeof node.props.className === 'string'
    && node.props.className.includes('topbar-status-menu'));
}

function isOpen(root: ReactTestInstance): boolean {
  return triggerButton(root).props['aria-expanded'] === true;
}

function makeNode(): object {
  return new (globalThis as unknown as { Node: new () => object }).Node();
}

afterEach(() => {
  if (renderer) act(() => renderer?.unmount());
  renderer = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  installDomStubs({ width: 390, height: 844 });
});

// 延迟 import，确保 vi.mock 先注册。
const { TopbarStatusMenu } = await import('../src/dashboard/web/topbar-status-menu.js');

describe('TopbarStatusMenu — no auto open', () => {
  it('stays closed when attention goes 0 → 3 without interaction', () => {
    const r = mount(0);
    expect(isOpen(r.root)).toBe(false);
    expect(popNode(r.root).props.className).toBe('topbar-status-pop');

    act(() => {
      r.update(React.createElement(TopbarStatusMenu, { summary: summary(3, true) }));
    });

    expect(isOpen(r.root)).toBe(false);
    expect(popNode(r.root).props.className).toBe('topbar-status-pop');
    // 无打扰指示点出现，但弹层不打开；数量进入 aria-label 供读屏感知。
    const dots = r.root.findAll((n: ReactTestInstance) => n.props.className === 'topbar-status-attention-dot');
    expect(dots.length).toBe(1);
    const label = triggerButton(r.root).props['aria-label'] as string | undefined;
    expect(label).toBeTruthy();
    expect(label).toContain('3');
  });

  it('does not open on mount even with attention already positive', () => {
    const r = mount(3, true);
    expect(isOpen(r.root)).toBe(false);
    expect(popNode(r.root).props.className).not.toContain('is-open');
  });

  it('marks the closed pop inert so its CTA is not a phantom tab stop', () => {
    const r = mount(3, true);
    expect(popNode(r.root).props.inert).toBe(true);
    act(() => triggerButton(r.root).props.onClick());
    expect(popNode(r.root).props.inert).toBeUndefined();
  });
});

describe('TopbarStatusMenu — click / Escape / outside', () => {
  it('toggles open on click and closes on second click', () => {
    const r = mount(3);
    act(() => triggerButton(r.root).props.onClick());
    expect(isOpen(r.root)).toBe(true);
    expect(popNode(r.root).props.className).toContain('is-open');

    act(() => triggerButton(r.root).props.onClick());
    expect(isOpen(r.root)).toBe(false);
  });

  it('closes on Escape and returns focus to the trigger', () => {
    const r = mount(3);
    act(() => triggerButton(r.root).props.onClick());
    expect(isOpen(r.root)).toBe(true);
    act(() => triggerDomNode?.focus());
    triggerFocus.mockClear();

    act(() => dispatchDoc('keydown', { key: 'Escape', defaultPrevented: false }));
    expect(isOpen(r.root)).toBe(false);
    expect(triggerFocus).toHaveBeenCalledTimes(1);
  });

  it('keeps open for pointerdown inside root or portal pop, closes outside', () => {
    const r = mount(3, true);
    act(() => triggerButton(r.root).props.onClick());
    expect(isOpen(r.root)).toBe(true);

    // 仅在 portal 弹层内（root 子树外）的目标：必须靠 popRef 判定为内部。
    const popTarget = makeNode();
    popInsideTargets.add(popTarget);
    act(() => dispatchDoc('pointerdown', { target: popTarget }));
    expect(isOpen(r.root)).toBe(true);

    const rootTarget = makeNode();
    rootInsideTargets.add(rootTarget);
    act(() => dispatchDoc('pointerdown', { target: rootTarget }));
    expect(isOpen(r.root)).toBe(true);

    const outside = makeNode();
    act(() => dispatchDoc('pointerdown', { target: outside }));
    expect(isOpen(r.root)).toBe(false);
  });

  it('keeps open when focus moves into the portaled link, closes when it leaves', () => {
    const r = mount(3, true);
    act(() => triggerButton(r.root).props.onClick());
    const root = rootNode(r.root);

    // relatedTarget 是 Portal 出去的链接节点：root DOM 不含它，但 popRef 认亲。
    const linkTarget = makeNode();
    popInsideTargets.add(linkTarget);
    act(() => root.props.onBlur({ relatedTarget: linkTarget }));
    expect(isOpen(r.root)).toBe(true);

    // 焦点移到弹层/根之外（非内部 Node）：关闭。
    const outsideTarget = makeNode();
    act(() => root.props.onBlur({ relatedTarget: outsideTarget }));
    expect(isOpen(r.root)).toBe(false);
  });

  it('does not close on a blur with relatedTarget=null (pointer tap on neutral content)', () => {
    const r = mount(3, true);
    act(() => triggerButton(r.root).props.onClick());
    const root = rootNode(r.root);
    // 触屏点按弹层内非交互区域时焦点落到 body，relatedTarget 为 null；
    // 外部点击已由 pointerdown 判定负责，这里不应误关。
    act(() => root.props.onBlur({ relatedTarget: null }));
    expect(isOpen(r.root)).toBe(true);
  });

  it('closes after clicking the 立即处理 link', () => {
    const r = mount(3, true);
    act(() => triggerButton(r.root).props.onClick());
    const link = r.root.findByType('a');
    expect(link.props.href).toBe('#/sessions');
    act(() => link.props.onClick());
    expect(isOpen(r.root)).toBe(false);
  });
});

describe('TopbarStatusMenu — hover vs touch', () => {
  it('opens on mouse enter and closes after the hover delay on leave', () => {
    vi.useFakeTimers();
    const r = mount(0);
    const root = rootNode(r.root);
    act(() => root.props.onPointerEnter({ pointerType: 'mouse' }));
    expect(isOpen(r.root)).toBe(true);
    act(() => root.props.onPointerLeave({ pointerType: 'mouse' }));
    act(() => vi.advanceTimersByTime(120));
    expect(isOpen(r.root)).toBe(false);
  });

  it('does not pre-open for touch pointerenter; the following tap toggles normally', () => {
    const r = mount(0);
    const root = rootNode(r.root);
    act(() => root.props.onPointerEnter({ pointerType: 'touch' }));
    expect(isOpen(r.root)).toBe(false);
    act(() => triggerButton(r.root).props.onClick());
    expect(isOpen(r.root)).toBe(true);
  });

  it('pins a hover preview on click instead of closing it, then a second click closes', () => {
    vi.useFakeTimers();
    const r = mount(0);
    const root = rootNode(r.root);
    act(() => root.props.onPointerEnter({ pointerType: 'mouse' }));
    expect(isOpen(r.root)).toBe(true);
    // Click while only hover-previewing (pinned still false): must stay open & pin.
    act(() => triggerButton(r.root).props.onClick());
    expect(isOpen(r.root)).toBe(true);
    // Hover leave must not close a pinned popover.
    act(() => root.props.onPointerLeave({ pointerType: 'mouse' }));
    act(() => vi.advanceTimersByTime(200));
    expect(isOpen(r.root)).toBe(true);
    // Next click closes.
    act(() => triggerButton(r.root).props.onClick());
    expect(isOpen(r.root)).toBe(false);
  });

  it('does not reopen after Escape when the pointer crosses the portal boundary back to the trigger', () => {
    vi.useFakeTimers();
    const r = mount(3, true);
    const root = rootNode(r.root);
    const pop = popNode(r.root);

    act(() => root.props.onPointerEnter({ pointerType: 'mouse', clientX: 60, clientY: 100 }));
    expect(isOpen(r.root)).toBe(true);
    act(() => pop.props.onPointerEnter({ pointerType: 'mouse', clientX: 200, clientY: 200 }));
    act(() => triggerDomNode?.focus());

    // Escape 关闭（指针此时在弹层上，焦点在触发区内）。
    act(() => dispatchDoc('keydown', { key: 'Escape', defaultPrevented: false }));
    expect(isOpen(r.root)).toBe(false);

    // 关闭使弹层 pointer-events:none，浏览器合成一次 leave，坐标仍在弹层矩形内：
    // 这不是「真正离开」，不得解除抑制。
    act(() => pop.props.onPointerLeave({ clientX: 200, clientY: 200 }));
    act(() => vi.advanceTimersByTime(120));

    // 直接快速移回按钮即使穿过表面外的间隙，也不能把这段路径当成完整离开；
    // enter 会取消待确认的重新武装。
    act(() => dispatchDoc('pointermove', { clientX: 200, clientY: 400 }));
    act(() => root.props.onPointerEnter({ pointerType: 'mouse', clientX: 60, clientY: 100 }));
    expect(isOpen(r.root)).toBe(false);

    // 真正离开整个表面（坐标在两个矩形之外）后，抑制解除。
    act(() => root.props.onPointerLeave({ pointerType: 'mouse', clientX: 5, clientY: 600 }));
    act(() => vi.advanceTimersByTime(120));
    act(() => root.props.onPointerEnter({ pointerType: 'mouse' }));
    expect(isOpen(r.root)).toBe(true);
  });
});

describe('TopbarStatusMenu — portal and positioning', () => {
  it('portals to document.body with fixed clamped placement at 390px', () => {
    const r = mount(3);
    act(() => triggerButton(r.root).props.onClick());

    expect(portalCalls.length).toBeGreaterThan(0);
    expect(portalCalls[portalCalls.length - 1].container).toBe(bodyStub);

    const style = popNode(r.root).props.style as Record<string, number | string>;
    expect(style.position).toBe('fixed');
    // RECT: left=16 width=118 → center 75 → ideal left=-75，夹紧到 12；
    // top=132+10=142；maxHeight=844-142-12=690；width=300。
    expect(style.left).toBe(12);
    expect(style.top).toBe(142);
    expect(style.width).toBe(300);
    expect(style.maxHeight).toBe(690);
    expect(Number(style.left) + Number(style.width)).toBeLessThanOrEqual(390 - 12);
  });

  it('registers resize/scroll reposition listeners while open and removes them on close', () => {
    const r = mount(3);
    act(() => triggerButton(r.root).props.onClick());
    expect(winListeners.resize?.length ?? 0).toBeGreaterThan(0);
    expect(winListeners.scroll?.length ?? 0).toBeGreaterThan(0);
    act(() => triggerButton(r.root).props.onClick());
    expect(winListeners.resize ?? []).toHaveLength(0);
    expect(winListeners.scroll ?? []).toHaveLength(0);
  });
});

describe('TopbarStatusMenu — keyboard focus routing (portal tab order)', () => {
  it('forwards Tab from the trigger to the CTA link when a notice is present', () => {
    const r = mount(3, true);
    act(() => triggerButton(r.root).props.onClick());
    const preventDefault = vi.fn();
    act(() => triggerButton(r.root).props.onKeyDown({ key: 'Tab', shiftKey: false, preventDefault }));
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(ctaFocus).toHaveBeenCalledTimes(1);
  });

  it('focuses the pop container when there is no CTA', () => {
    const r = mount(0, false);
    act(() => triggerButton(r.root).props.onClick());
    const preventDefault = vi.fn();
    act(() => triggerButton(r.root).props.onKeyDown({ key: 'Tab', shiftKey: false, preventDefault }));
    expect(preventDefault).toHaveBeenCalled();
    expect(popFocus).toHaveBeenCalledTimes(1);
  });

  it('does not intercept Shift+Tab on the trigger or Tab while closed', () => {
    const r = mount(3, true);
    const preventDefault = vi.fn();
    act(() => triggerButton(r.root).props.onKeyDown({ key: 'Tab', shiftKey: true, preventDefault }));
    expect(preventDefault).not.toHaveBeenCalled();

    act(() => triggerButton(r.root).props.onClick());
    preventDefault.mockClear();
    act(() => triggerButton(r.root).props.onKeyDown({ key: 'Tab', shiftKey: true, preventDefault }));
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it('routes Shift+Tab from the pop back to the trigger', () => {
    const r = mount(3, true);
    act(() => triggerButton(r.root).props.onClick());
    const pop = popNode(r.root);
    const preventDefault = vi.fn();
    act(() => pop.props.onKeyDown({ key: 'Tab', shiftKey: true, preventDefault }));
    expect(preventDefault).toHaveBeenCalled();
    expect(triggerFocus).toHaveBeenCalled();
  });
});

describe('TopbarStatusMenu — close and focus regressions', () => {
  it('re-arms the very first hover after an outside pointerdown closes a pinned menu', () => {
    vi.useFakeTimers();
    const r = mount(3, true);
    const root = rootNode(r.root);
    act(() => root.props.onPointerEnter({ pointerType: 'mouse', clientX: 60, clientY: 100 }));
    act(() => triggerButton(r.root).props.onClick());
    expect(isOpen(r.root)).toBe(true);

    act(() => root.props.onPointerLeave({ pointerType: 'mouse', clientX: 5, clientY: 600 }));
    act(() => vi.advanceTimersByTime(120));
    act(() => dispatchDoc('pointerdown', { target: makeNode(), clientX: 5, clientY: 600 }));
    expect(isOpen(r.root)).toBe(false);

    act(() => root.props.onPointerEnter({ pointerType: 'mouse', clientX: 60, clientY: 100 }));
    expect(isOpen(r.root)).toBe(true);
  });

  it('re-arms Escape suppression from a later pointer position, not the closing leave snapshot', () => {
    vi.useFakeTimers();
    const r = mount(3, true);
    const root = rootNode(r.root);
    const pop = popNode(r.root);
    act(() => root.props.onPointerEnter({ pointerType: 'mouse', clientX: 60, clientY: 100 }));
    act(() => pop.props.onPointerEnter({ pointerType: 'mouse', clientX: 200, clientY: 200 }));
    act(() => triggerDomNode?.focus());
    act(() => dispatchDoc('keydown', { key: 'Escape', defaultPrevented: false }));
    expect(isOpen(r.root)).toBe(false);

    // 关闭时的合成 leave 仍落在旧弹层矩形内；真正离开由后续 pointermove 证明。
    act(() => pop.props.onPointerLeave({ pointerType: 'mouse', clientX: 200, clientY: 200 }));
    act(() => vi.advanceTimersByTime(120));
    act(() => dispatchDoc('pointermove', { clientX: 5, clientY: 600 }));
    act(() => vi.advanceTimersByTime(120));
    act(() => root.props.onPointerEnter({ pointerType: 'mouse', clientX: 60, clientY: 100 }));
    expect(isOpen(r.root)).toBe(true);
  });

  it('moves forward Tab from the CTA to the next topbar control and closes', () => {
    const r = mount(3, true);
    act(() => triggerButton(r.root).props.onClick());
    const preventDefault = vi.fn();
    act(() => popNode(r.root).props.onKeyDown({ key: 'Tab', shiftKey: false, preventDefault }));
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(nextTopbarFocus).toHaveBeenCalledTimes(1);
    expect(isOpen(r.root)).toBe(false);
  });

  it('gives forward Tab the same exit when the no-CTA pop container has focus', () => {
    const r = mount(0, false);
    act(() => triggerButton(r.root).props.onClick());
    act(() => popDomNode?.focus());
    const preventDefault = vi.fn();
    act(() => popNode(r.root).props.onKeyDown({ key: 'Tab', shiftKey: false, preventDefault }));
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(nextTopbarFocus).toHaveBeenCalledTimes(1);
    expect(isOpen(r.root)).toBe(false);
  });

  it('keeps a hover-open menu visible and active while keyboard focus is inside', () => {
    vi.useFakeTimers();
    const r = mount(3, true);
    const root = rootNode(r.root);
    act(() => root.props.onPointerEnter({ pointerType: 'mouse', clientX: 60, clientY: 100 }));
    act(() => root.props.onFocusCapture());
    act(() => triggerButton(r.root).props.onKeyDown({ key: 'Tab', shiftKey: false, preventDefault: vi.fn() }));
    expect(activeElement).toBe(ctaDomNode);

    act(() => root.props.onPointerLeave({ pointerType: 'mouse', clientX: 5, clientY: 600 }));
    act(() => vi.advanceTimersByTime(120));
    expect(isOpen(r.root)).toBe(true);
    expect(popNode(r.root).props.inert).toBeUndefined();
    expect(activeElement).toBe(ctaDomNode);
  });

  it('closes on Escape without stealing focus from an external input', () => {
    const r = mount(3, true);
    const external = makeNode();
    act(() => rootNode(r.root).props.onPointerEnter({ pointerType: 'mouse', clientX: 60, clientY: 100 }));
    setDocumentFocus(external);
    triggerFocus.mockClear();
    act(() => dispatchDoc('keydown', { key: 'Escape', defaultPrevented: false }));
    expect(isOpen(r.root)).toBe(false);
    expect(activeElement).toBe(external);
    expect(triggerFocus).not.toHaveBeenCalled();
  });

  it('leaves an already-handled Escape to the owning control', () => {
    const r = mount(3, true);
    const external = makeNode();
    act(() => rootNode(r.root).props.onPointerEnter({ pointerType: 'mouse', clientX: 60, clientY: 100 }));
    setDocumentFocus(external);
    act(() => dispatchDoc('keydown', { key: 'Escape', defaultPrevented: true }));
    expect(isOpen(r.root)).toBe(true);
    expect(activeElement).toBe(external);
  });
});
