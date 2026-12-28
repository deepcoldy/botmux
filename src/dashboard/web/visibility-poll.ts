import { useEffect, useRef } from 'react';

export interface VisibilityDocumentLike {
  readonly visibilityState?: string;
  readonly hidden?: boolean;
  addEventListener?(type: 'visibilitychange', listener: () => void): void;
  removeEventListener?(type: 'visibilitychange', listener: () => void): void;
}

export type PollTimerHandle = ReturnType<typeof setInterval> | number;

export interface VisibilityPollingOptions {
  /**
   * 页面从后台切回前台时是否立即补拉一次最新数据（默认 true）。
   * 设为 false 时切回前台仅重新启动周期定时器。
   */
  refreshOnVisible?: boolean;
  /**
   * 切回前台触发立即补拉的最小间隔（毫秒，默认 0）。
   * 若距上次执行不足该阈值，则跳过补拉仅重启周期定时器。
   */
  minResumeGapMs?: number;
  /**
   * 启动时若当前页面可见，是否立即执行一次回调（默认 false）。
   * 若启动时页面处于 hidden，将推迟到首次切回 visible 时再触发。
   */
  immediate?: boolean;
  /**
   * 可注入的 document 对象（测试 / SSR 环境用）。
   * 显式传入 null 可模拟无 document 的 SSR 环境。
   */
  doc?: VisibilityDocumentLike | null;
  setInterval?: (fn: () => void, ms: number) => PollTimerHandle;
  clearInterval?: (id: PollTimerHandle) => void;
  now?: () => number;
}

export type UseVisibilityAwareIntervalOptions = VisibilityPollingOptions;

/**
 * 判断文档当前是否处于后台不可见态。
 * 优先使用标准 `visibilityState`，兼容仅桩了 `hidden` 的测试环境；无 document 时按可见降级。
 */
export function isDocumentHidden(doc?: VisibilityDocumentLike | null): boolean {
  const target = arguments.length > 0 ? doc : (typeof document !== 'undefined' ? document : null);
  if (!target) return false;
  if (typeof target.visibilityState === 'string') {
    return target.visibilityState === 'hidden';
  }
  return Boolean(target.hidden);
}

function defaultSetInterval(fn: () => void, ms: number): PollTimerHandle {
  if (typeof window !== 'undefined' && typeof window.setInterval === 'function') {
    return window.setInterval(fn, ms);
  }
  return globalThis.setInterval(fn, ms);
}

function defaultClearInterval(id: PollTimerHandle): void {
  if (typeof window !== 'undefined' && typeof window.clearInterval === 'function') {
    window.clearInterval(id as number);
    return;
  }
  globalThis.clearInterval(id as ReturnType<typeof setInterval>);
}

/**
 * 启动页面可见性感知的周期轮询，返回清理函数 `stop()`：
 * - 页面可见时按 `intervalMs` 正常轮询；
 * - 页面切入后台（`hidden`）时立即 `clearInterval`，后台 0 唤醒、0 请求；
 * - 切回前台（`visible`）时按需立即补拉一次并重新启动定时器；
 * - 异步回调未 settle（in-flight）时跳过重入，防止慢请求雪崩；
 * - SSR / 无 `document` 环境安全降级。
 */
export function startVisibilityAwarePolling(
  callback: (stop: () => void) => void | Promise<unknown>,
  intervalMs: number,
  options?: VisibilityPollingOptions,
): () => void {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    return () => {};
  }

  const refreshOnVisible = options?.refreshOnVisible ?? true;
  const minResumeGapMs = Math.max(0, options?.minResumeGapMs ?? 0);
  const immediate = options?.immediate ?? false;
  const doc: VisibilityDocumentLike | null = options && 'doc' in options
    ? (options.doc ?? null)
    : (typeof document !== 'undefined' ? document : null);
  const setIntervalFn = options?.setInterval ?? defaultSetInterval;
  const clearIntervalFn = options?.clearInterval ?? defaultClearInterval;
  const nowFn = options?.now ?? (() => Date.now());

  let stopped = false;
  let timerId: PollTimerHandle | null = null;
  let inFlight = false;
  let lastStartedAt: number | null = null;
  let wasHidden = isDocumentHidden(doc);

  const stopTimer = (): void => {
    if (timerId !== null) {
      clearIntervalFn(timerId);
      timerId = null;
    }
  };

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    stopTimer();
    if (doc && typeof doc.removeEventListener === 'function') {
      doc.removeEventListener('visibilitychange', onVisibilityChange);
    }
  };

  const invoke = (): void => {
    if (stopped || inFlight) return;
    if (isDocumentHidden(doc)) {
      wasHidden = true;
      stopTimer();
      return;
    }
    inFlight = true;
    lastStartedAt = nowFn();
    let result: unknown;
    try {
      result = callback(stop);
    } catch {
      inFlight = false;
      return;
    }
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      Promise.resolve(result).then(
        () => { inFlight = false; },
        () => { inFlight = false; },
      );
    } else {
      inFlight = false;
    }
  };

  const startTimer = (): void => {
    if (stopped || timerId !== null) return;
    timerId = setIntervalFn(() => {
      invoke();
    }, intervalMs);
  };

  const onVisibilityChange = (): void => {
    if (stopped) return;
    if (isDocumentHidden(doc)) {
      wasHidden = true;
      stopTimer();
      return;
    }
    const returningFromHidden = wasHidden;
    wasHidden = false;
    if (returningFromHidden || timerId === null) {
      stopTimer();
      const elapsedOk = lastStartedAt === null || (nowFn() - lastStartedAt) >= minResumeGapMs;
      const shouldRefresh = (refreshOnVisible || (immediate && lastStartedAt === null)) && elapsedOk;
      if (shouldRefresh) {
        invoke();
      }
      if (!stopped) {
        startTimer();
      }
    }
  };

  if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('visibilitychange', onVisibilityChange);
  }

  if (!wasHidden) {
    if (immediate) {
      invoke();
    }
    if (!stopped) {
      startTimer();
    }
  }

  return stop;
}

/**
 * React Hook 封装：页面可见性感知的周期轮询。
 * - 使用 ref 持有最新 `callback`，避免因闭包变更反复重建定时器；
 * - `intervalMs == null || intervalMs <= 0` 时暂停轮询。
 */
export function useVisibilityAwareInterval(
  callback: (stop: () => void) => void | Promise<unknown>,
  intervalMs: number | null | undefined,
  options?: UseVisibilityAwareIntervalOptions,
): void {
  const callbackRef = useRef(callback);
  callbackRef.current = callback;

  const refreshOnVisible = options?.refreshOnVisible;
  const minResumeGapMs = options?.minResumeGapMs;
  const immediate = options?.immediate;
  const hasExplicitDoc = Boolean(options && 'doc' in options);
  const doc = options?.doc;
  const setIntervalFn = options?.setInterval;
  const clearIntervalFn = options?.clearInterval;
  const nowFn = options?.now;

  useEffect(() => {
    if (intervalMs == null || !Number.isFinite(intervalMs) || intervalMs <= 0) {
      return undefined;
    }
    const pollOptions: VisibilityPollingOptions = {
      ...(refreshOnVisible !== undefined ? { refreshOnVisible } : {}),
      ...(minResumeGapMs !== undefined ? { minResumeGapMs } : {}),
      ...(immediate !== undefined ? { immediate } : {}),
      ...(hasExplicitDoc ? { doc } : {}),
      ...(setIntervalFn !== undefined ? { setInterval: setIntervalFn } : {}),
      ...(clearIntervalFn !== undefined ? { clearInterval: clearIntervalFn } : {}),
      ...(nowFn !== undefined ? { now: nowFn } : {}),
    };
    return startVisibilityAwarePolling(stop => callbackRef.current(stop), intervalMs, pollOptions);
  }, [
    intervalMs,
    refreshOnVisible,
    minResumeGapMs,
    immediate,
    hasExplicitDoc,
    doc,
    setIntervalFn,
    clearIntervalFn,
    nowFn,
  ]);
}
