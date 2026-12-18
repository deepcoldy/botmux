import React from 'react';
import { ui } from './ui.js';
import { createDashboardTranslator } from './i18n.js';
import { copyText } from './clipboard.js';
import { setPageErrorActive } from './page-error-state.js';

interface PageErrorBoundaryProps {
  children: React.ReactNode;
}

interface PageErrorBoundaryState {
  error: Error | null;
  resetKey: number;
  copied: boolean;
}

const ERROR_DETAIL_LIMIT = 2000;

function toErrorMessage(error: unknown): string {
  if (typeof error === 'string') return error;
  // JSON.stringify 对循环引用 / BigInt 会抛，对 undefined / function / symbol 会
  // 合法地返回 undefined；两种情况都要回退到 String，边界自身绝不能再抛，否则依旧白屏。
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(error) as string | undefined;
  } catch {
    serialized = undefined;
  }
  if (typeof serialized === 'string') return serialized;
  return safeString(error);
}

function safeString(value: unknown): string {
  try {
    return String(value);
  } catch {
    return 'Unserializable error';
  }
}

// 读取 Error 字段时 getter 本身可能抛错（如被污染的 stack/message）；逐字段兜底。
function readErrorField(error: unknown, field: 'name' | 'message' | 'stack'): unknown {
  try {
    return (error as Record<string, unknown> | null | undefined)?.[field];
  } catch {
    return undefined;
  }
}

/**
 * 路由页统一错误边界。
 *
 * 背景：Dashboard 各页面直接经 createRoot().render() 挂载，此前没有任何边界。
 * 页面在渲染或 effect 期间一旦抛错（桌面端 WKWebView 上偶发的环境差异尤其常见），
 * React 18 会把整棵页面树卸载成永久白屏；而侧栏是原生 <a href="#/...">，停在
 * 当前路由再点同一菜单项不会触发 hashchange，壳层不会重新挂载，于是表现为
 * 「点一下闪一下，再点多少次都不显示」（#5110）。
 *
 * 这里把每个页面包进可恢复的边界：抛错时主区域改为错误面板，提供「重试」（就地
 * 重新挂载页面子树）、「重新加载」和「复制错误信息」，桌面端拿不到控制台时也能
 * 把根因文本反馈出来，而不是白屏。
 */
export class PageErrorBoundary extends React.Component<PageErrorBoundaryProps, PageErrorBoundaryState> {
  override state: PageErrorBoundaryState = { error: null, resetKey: 0, copied: false };

  static getDerivedStateFromError(error: unknown): Partial<PageErrorBoundaryState> {
    return {
      error: error instanceof Error ? error : new Error(toErrorMessage(error)),
      copied: false,
    };
  }

  override componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    setPageErrorActive(true);
    // 桌面端 WKWebView 默认看不到控制台：保留 console.error，便于经 Safari 开发
    // 菜单或 BOTMUX_DESKTOP_DEBUG=1 抓到首个抛出点与组件栈。
    console.error('[dashboard] page render failed:', error, info?.componentStack ?? '');
  }

  override componentWillUnmount(): void {
    // 路由切换会 dispose 旧 root 并卸载本边界；若仍在错误面板，也要清掉信号。
    if (this.state.error) setPageErrorActive(false);
  }

  private errorText(): string {
    // 最外层兜底：详情格式化在任何情况下都不能再向边界外抛错，否则错误面板自己
    // 渲染失败会把整棵树再次打回白屏。
    try {
      const error = this.state.error;
      if (!error) return '';
      const nameRaw = readErrorField(error, 'name');
      const messageRaw = readErrorField(error, 'message');
      const stackRaw = readErrorField(error, 'stack');
      // 抛出值可能把 name/message/stack 改写成非字符串或带抛错 getter，逐字段归一化。
      const name = typeof nameRaw === 'string' && nameRaw ? nameRaw : 'Error';
      const message = typeof messageRaw === 'string' ? messageRaw : safeString(messageRaw);
      const header = `${name}: ${message}`;
      const stack = typeof stackRaw === 'string' ? stackRaw.trim() : '';
      if (!stack) return header.slice(0, ERROR_DETAIL_LIMIT);
      // V8 系 stack 首行通常就是 `name: message`，JSC 部分版本首行只有 message；
      // 都不要再拼一次表头，避免重复占用 2000 字预算、挤掉真正的栈帧。
      if (stack.startsWith(header) || (message && stack.startsWith(message))) {
        return stack.slice(0, ERROR_DETAIL_LIMIT);
      }
      return `${header}\n${stack}`.slice(0, ERROR_DETAIL_LIMIT);
    } catch {
      return 'An error occurred, but its details could not be read.';
    }
  }

  private handleRetry = (): void => {
    // 改 key 强制重新挂载页面子树（重跑数据拉取与 effect）；若错误是确定性的，
    // 会再次被本边界捕获并回到面板，不会无限重试。
    setPageErrorActive(false);
    this.setState(current => ({ error: null, copied: false, resetKey: current.resetKey + 1 }));
  };

  private handleReload = (): void => {
    try {
      window.location.reload();
    } catch {
      /* ignore */
    }
  };

  private handleCopy = async (): Promise<void> => {
    // 复用全站复制助手：async clipboard 不可用/被拒时回退 execCommand，
    // 仍失败则返回 false（<pre> 文本可手动选择）。只在确认真正复制成功后置「已复制」。
    const ok = await copyText(this.errorText());
    if (ok) this.setState({ copied: true });
  };

  override render(): React.ReactNode {
    const { error, resetKey, copied } = this.state;
    if (error) {
      const t = createDashboardTranslator(ui.locale);
      return (
        <section className="page page-error" role="alert">
          <div className="page-error-card">
            <h1 className="page-error-title">{t('pageError.title')}</h1>
            <p className="page-error-desc">{t('pageError.desc')}</p>
            <pre className="page-error-detail">{this.errorText()}</pre>
            <div className="page-error-actions">
              <button type="button" className="btn-link primary" onClick={this.handleRetry}>
                {t('pageError.retry')}
              </button>
              <button type="button" className="btn-link" onClick={this.handleReload}>
                {t('pageError.reload')}
              </button>
              <button type="button" className="btn-link" onClick={() => { void this.handleCopy(); }}>
                {copied ? t('pageError.copied') : t('pageError.copy')}
              </button>
            </div>
          </div>
        </section>
      );
    }
    // key 变化时整棵页面子树重新挂载，等价于路由壳层重新 render 了一次该页。
    return <React.Fragment key={resetKey}>{this.props.children}</React.Fragment>;
  }
}
