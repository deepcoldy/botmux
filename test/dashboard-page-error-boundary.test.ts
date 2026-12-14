import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PageErrorBoundary } from '../src/dashboard/web/page-error-boundary.js';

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

function mount(): TestRenderer.ReactTestRenderer {
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(h(PageErrorBoundary, null, h(Boom)));
  });
  return renderer;
}

describe('PageErrorBoundary', () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    shouldThrow = false;
    renderCount = 0;
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleError.mockRestore();
  });

  it('正常渲染子页面', () => {
    const root = mount();
    expect(byClass(root, 'ok-marker')).toHaveLength(1);
    expect(byClass(root, 'page-error')).toHaveLength(0);
  });

  it('子页面抛错时显示可恢复错误面板，而不是白屏', () => {
    shouldThrow = true;
    const root = mount();
    expect(byClass(root, 'ok-marker')).toHaveLength(0);
    const panel = byClass(root, 'page-error-card');
    expect(panel).toHaveLength(1);
    // 错误文本透出，桌面端拿不到控制台时可复制反馈。
    expect(text(panel[0])).toContain('boom-from-page');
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

  it('点击重试会重新挂载页面子树；错误消失后恢复内容', () => {
    shouldThrow = true;
    const root = mount();
    const before = renderCount;
    expect(byClass(root, 'page-error-card')).toHaveLength(1);

    shouldThrow = false;
    const retry = root.root.findAllByType('button')[0];
    act(() => { retry.props.onClick(); });

    expect(byClass(root, 'ok-marker')).toHaveLength(1);
    expect(byClass(root, 'page-error-card')).toHaveLength(0);
    expect(renderCount).toBeGreaterThan(before);
  });

  it('错误为确定性时重试不会无限循环，仍停留在错误面板', () => {
    shouldThrow = true;
    const root = mount();
    act(() => { root.root.findAllByType('button')[0].props.onClick(); });
    act(() => { root.root.findAllByType('button')[0].props.onClick(); });
    expect(byClass(root, 'page-error-card')).toHaveLength(1);
    expect(byClass(root, 'ok-marker')).toHaveLength(0);
  });
});
