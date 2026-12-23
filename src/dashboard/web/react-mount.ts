import { createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { PageErrorBoundary } from './page-error-boundary.js';

export type PageDisposer = () => void;

export function mountReactPage(root: HTMLElement, node: ReactNode): PageDisposer {
  const reactRoot = createRoot(root);
  // 统一包一层可恢复错误边界：任何页面在渲染/effect 期间抛错都退化为页面内
  // 错误面板，而不是被 React 卸载成永久白屏（见 #5110）。
  reactRoot.render(createElement(PageErrorBoundary, null, node));
  return () => reactRoot.unmount();
}
