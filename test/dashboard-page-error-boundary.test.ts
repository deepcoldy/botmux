import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PageErrorBoundary } from '../src/dashboard/web/page-error-boundary.js';
import { isPageErrorActive, resetPageErrorActiveForTests } from '../src/dashboard/web/page-error-state.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const h = React.createElement;
type Instance = TestRenderer.ReactTestInstance;

function hasClass(node: Instance, name: string): boolean {
  return typeof node.type === 'string' && String(node.props.className ?? '').split(/\s+/).includes(name);
}

function byClass(root: TestRenderer.ReactTestRenderer, name: string): Instance[] {
  return root.root.findAll(node => hasClass(node, name));
}

function text(node: Instance): string {
  const visit = (value: unknown): string => {
    if (typeof value === 'string' || typeof value === 'number') return String(value);
    if (Array.isArray(value)) return value.map(visit).join('');
    if (value && typeof value === 'object' && 'children' in value) return visit((value as Instance).children);
    return '';
  };
  return visit(node.children);
}

// 由测试控制是否抛错的子组件，模拟页面在渲染期抛异常（#5110）。
let shouldThrow: boolean;
let renderCount: number;
function Boom(): React.ReactElement {
  renderCount += 1;
  if (shouldThrow) throw new Error('boom-from-page');
  return h('div', { className: 'ok-marker' }, 'OK');
}

// 抛出不可 JSON 序列化的值（循环引用）：边界的 getDerivedStateFromError
// 自身也不能因此再抛，否则会退回白屏。
function CircularBoom(): React.ReactElement {
  const cyclic: Record<string, unknown> = { kind: 'cyclic' };
  cyclic.self = cyclic;
  throw cyclic;
}

// 抛出任意指定值，用于覆盖 undefined / 非标准 Error 等归一化路径。
function ThrowValue({ value }: { value: unknown }): React.ReactElement {
  throw value;
}

const renderers: TestRenderer.ReactTestRenderer[] = [];
function mount(node: React.ReactElement = h(Boom)): TestRenderer.ReactTestRenderer {
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(h(PageErrorBoundary, null, node));
  });
  renderers.push(renderer);
  return renderer;
}

describe('PageErrorBoundary', () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    shouldThrow = false;
    renderCount = 0;
    resetPageErrorActiveForTests();
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    // 卸载会触发 componentWillUnmount 清信号；再兜底重置，避免跨用例泄漏。
    for (const renderer of renderers.splice(0)) {
      try { act(() => { renderer.unmount(); }); } catch { /* 用例内已卸载 */ }
    }
    resetPageErrorActiveForTests();
    consoleError.mockRestore();
  });

  it('正常渲染子页面且不置错误信号', () => {
    const root = mount();
    expect(byClass(root, 'ok-marker')).toHaveLength(1);
    expect(byClass(root, 'page-error')).toHaveLength(0);
    expect(isPageErrorActive()).toBe(false);
  });

  it('子页面抛错时显示可恢复错误面板，而不是白屏，并置错误信号', () => {
    shouldThrow = true;
    const root = mount();
    expect(byClass(root, 'ok-marker')).toHaveLength(0);
    const panel = byClass(root, 'page-error-card');
    expect(panel).toHaveLength(1);
    // 错误文本透出，桌面端拿不到控制台时可复制反馈。
    expect(text(panel[0])).toContain('boom-from-page');
    expect(isPageErrorActive()).toBe(true);
  });

  it('抛出循环引用等不可序列化的值时仍显示面板，不被边界自身打回白屏', () => {
    let root!: TestRenderer.ReactTestRenderer;
    expect(() => {
      act(() => {
        root = TestRenderer.create(h(PageErrorBoundary, null, h(CircularBoom)));
      });
    }).not.toThrow();
    renderers.push(root);
    expect(byClass(root, 'page-error-card')).toHaveLength(1);
    expect(isPageErrorActive()).toBe(true);
  });

  it('抛出 undefined 时仍回收得到原始抛出信息，不丢失诊断文本', () => {
    const root = mount(h(ThrowValue, { value: undefined }));
    const panel = byClass(root, 'page-error-card');
    expect(panel).toHaveLength(1);
    expect(text(panel[0])).toContain('undefined');
  });

  it('error.stack 被改写成非字符串时格式化不抛错，仍显示面板', () => {
    const weird = new Error('bad-stack');
    (weird as unknown as { stack: number }).stack = 42;
    const root = mount(h(ThrowValue, { value: weird }));
    const panel = byClass(root, 'page-error-card');
    expect(panel).toHaveLength(1);
    expect(text(panel[0])).toContain('bad-stack');
  });

  it('stack/message 的 getter 自身抛错时，详情格式化也不向边界外抛错', () => {
    const throwingStack = new Error('getter-boom');
    Object.defineProperty(throwingStack, 'stack', {
      configurable: true,
      get() { throw new Error('stack-getter-threw'); },
    });
    let root!: TestRenderer.ReactTestRenderer;
    expect(() => {
      act(() => { root = TestRenderer.create(h(PageErrorBoundary, null, h(ThrowValue, { value: throwingStack }))); });
    }).not.toThrow();
    renderers.push(root);
    expect(byClass(root, 'page-error-card')).toHaveLength(1);
    // stack getter 抛错不应抹掉仍可读的 message，诊断文本要保留。
    expect(text(byClass(root, 'page-error-detail')[0])).toContain('getter-boom');

    const throwingMessage = new Error('msg-getter-boom');
    Object.defineProperty(throwingMessage, 'message', {
      configurable: true,
      get() { throw new Error('message-getter-threw'); },
    });
    let root2!: TestRenderer.ReactTestRenderer;
    expect(() => {
      act(() => { root2 = TestRenderer.create(h(PageErrorBoundary, null, h(ThrowValue, { value: throwingMessage }))); });
    }).not.toThrow();
    renderers.push(root2);
    expect(byClass(root2, 'page-error-card')).toHaveLength(1);
  });

  it('错误文本不重复表头：stack 首行已含 name/message 时只保留一份', () => {
    shouldThrow = true;
    const root = mount();
    const detail = byClass(root, 'page-error-detail')[0];
    const full = text(detail);
    // Node(V8) 的 stack 首行是 `Error: boom-from-page`；修复前表头又拼了一次，
    // 同一行会出现两遍。
    expect(full.match(/boom-from-page/g)?.length ?? 0).toBeGreaterThanOrEqual(1);
    expect(full.indexOf('Error: boom-from-page')).toBe(full.lastIndexOf('Error: boom-from-page'));
  });

  it('点击重试会重新挂载页面子树；错误消失后恢复内容并清信号', () => {
    shouldThrow = true;
    const root = mount();
    const before = renderCount;
    expect(byClass(root, 'page-error-card')).toHaveLength(1);
    expect(isPageErrorActive()).toBe(true);

    shouldThrow = false;
    const retry = root.root.findAllByType('button')[0];
    act(() => { retry.props.onClick(); });

    expect(byClass(root, 'ok-marker')).toHaveLength(1);
    expect(byClass(root, 'page-error-card')).toHaveLength(0);
    expect(renderCount).toBeGreaterThan(before);
    expect(isPageErrorActive()).toBe(false);
  });

  it('错误为确定性时重试不会无限循环，仍停留在错误面板且信号保持', () => {
    shouldThrow = true;
    const root = mount();
    act(() => { root.root.findAllByType('button')[0].props.onClick(); });
    act(() => { root.root.findAllByType('button')[0].props.onClick(); });
    expect(byClass(root, 'page-error-card')).toHaveLength(1);
    expect(byClass(root, 'ok-marker')).toHaveLength(0);
    expect(isPageErrorActive()).toBe(true);
  });

  it('卸载仍处于错误面板的边界时清除信号', () => {
    shouldThrow = true;
    const root = mount();
    expect(isPageErrorActive()).toBe(true);
    act(() => { root.unmount(); });
    expect(isPageErrorActive()).toBe(false);
  });
});
