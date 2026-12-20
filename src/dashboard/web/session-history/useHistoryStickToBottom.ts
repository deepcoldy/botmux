import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';

export interface HistoryStickToBottomOptions {
  containerRef: RefObject<HTMLDivElement | null>;
  sessionId?: string;
  /** Explicit open identity, distinct from message/SWR state updates. */
  openGeneration?: number;
  active: boolean;
  /** Native dialogs become measurable only after showModal(). */
  visible?: boolean;
  messages: readonly unknown[];
}

/**
 * Initial bottom pinning plus a deliberately one-way sticky state. React commits,
 * ResizeObserver and captured media load/error events all share the same pin
 * routine. Any intentional upward navigation releases it; older-page prepends then
 * keep using FeishuHistoryView's scroll-height anchor without fighting this hook.
 */
export function useHistoryStickToBottom(options: HistoryStickToBottomOptions): {
  initialPinCompleteRef: RefObject<boolean>;
  /** Monotonic bump when the initial pin first completes; lets consumers react
   *  to pin completion (a ref mutation alone does not trigger effects). */
  initialPinVersion: number;
  releaseStickiness: () => void;
} {
  const { containerRef, sessionId, active, messages, openGeneration } = options;
  const visible = options.visible ?? true;
  const enabled = active && visible && Boolean(sessionId);
  const hasMessages = messages.length > 0;
  const stickyRef = useRef(true);
  const initialPinCompleteRef = useRef(false);
  const [initialPinVersion, setInitialPinVersion] = useState(0);
  const lastScrollTopRef = useRef(0);
  const lifecycleRef = useRef<string | null>(null);
  const frameRef = useRef<number | null>(null);
  const restoreOverflowRef = useRef<(() => void) | null>(null);

  // Reset during render so a reopened cached session cannot observe the previous
  // session's completed-pin bit in a child layout effect or scroll listener.
  const lifecycleKey = enabled ? `${sessionId!}:${openGeneration ?? 0}` : null;
  if (lifecycleRef.current !== lifecycleKey) {
    lifecycleRef.current = lifecycleKey;
    stickyRef.current = true;
    initialPinCompleteRef.current = false;
    setInitialPinVersion(0);
    lastScrollTopRef.current = 0;
  }

  const restoreOverflow = useCallback(() => {
    restoreOverflowRef.current?.();
    restoreOverflowRef.current = null;
  }, []);

  const releaseStickiness = useCallback(() => {
    // Interaction before a hidden dialog's first measurable layout is not a
    // reading gesture. Keep the pending initial pin and automatic-page gate.
    if (!initialPinCompleteRef.current) return;
    stickyRef.current = false;
    restoreOverflow();
  }, [restoreOverflow]);

  const pin = useCallback((): boolean => {
    if (!stickyRef.current) return false;
    const body = containerRef.current;
    if (!body || (body.scrollHeight === 0 && body.clientHeight === 0)) return false;
    body.scrollTop = body.scrollHeight;
    lastScrollTopRef.current = body.scrollTop;
    const wasComplete = initialPinCompleteRef.current;
    initialPinCompleteRef.current = true;
    if (!wasComplete) setInitialPinVersion(version => version + 1);
    return true;
  }, [containerRef]);

  const schedulePin = useCallback(() => {
    if (!stickyRef.current || frameRef.current !== null) return;
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = null;
      pin();
    });
  }, [pin]);

  useLayoutEffect(() => {
    if (!enabled) return undefined;
    const body = containerRef.current;
    if (!body) return undefined;

    // A persistent Super-Agent container may still hold the previous ticket's
    // offset. Clear it before the first new-page pin, including zero-message loads.
    body.scrollTop = 0;
    lastScrollTopRef.current = 0;
    const previousOverflowAnchor = body.style.overflowAnchor;
    body.style.overflowAnchor = 'none';
    restoreOverflowRef.current = () => {
      body.style.overflowAnchor = previousOverflowAnchor;
    };

    let touchStartY: number | null = null;
    const onScroll = () => {
      if (!stickyRef.current || !initialPinCompleteRef.current) return;
      const current = body.scrollTop;
      if (current < lastScrollTopRef.current - 1) {
        // A layout shrink (image/resource collapse, viewport resize) makes the
        // browser clamp scrollTop down to the new bottom maximum and fires a
        // scroll event. That is a programmatic clamp, not a reading gesture:
        // stay pinned so later content growth follows the bottom. A genuine
        // upward scroll lands strictly above the bottom maximum.
        const maxScrollTop = Math.max(0, body.scrollHeight - body.clientHeight);
        const clampedToBottom = current >= maxScrollTop - 1;
        if (!clampedToBottom) releaseStickiness();
      }
      lastScrollTopRef.current = current;
    };
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) releaseStickiness();
    };
    const onPointerDown = (event: PointerEvent) => {
      // Do not release for links/buttons inside bubbles. A press on the container
      // itself covers scrollbar dragging and intentional panning surface gestures.
      if (event.target === body) releaseStickiness();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'ArrowUp' || event.key === 'PageUp' || event.key === 'Home') {
        releaseStickiness();
      }
    };
    const onTouchStart = (event: TouchEvent) => {
      touchStartY = event.touches[0]?.clientY ?? null;
    };
    const onTouchMove = (event: TouchEvent) => {
      const currentY = event.touches[0]?.clientY;
      if (touchStartY !== null && currentY !== undefined && currentY > touchStartY + 1) {
        releaseStickiness();
      }
    };
    const onContentLayout = () => schedulePin();

    body.addEventListener('scroll', onScroll, { passive: true });
    body.addEventListener('wheel', onWheel, { passive: true });
    body.addEventListener('pointerdown', onPointerDown, { passive: true });
    body.addEventListener('keydown', onKeyDown);
    body.addEventListener('touchstart', onTouchStart, { passive: true });
    body.addEventListener('touchmove', onTouchMove, { passive: true });
    body.addEventListener('load', onContentLayout, true);
    body.addEventListener('error', onContentLayout, true);

    const observer = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(onContentLayout)
      : null;
    const content = body.querySelector('.fh-view') ?? body.firstElementChild;
    if (content) observer?.observe(content);
    // Footer/composer and viewport changes alter clientHeight without necessarily
    // resizing the message list itself.
    observer?.observe(body);

    return () => {
      body.removeEventListener('scroll', onScroll);
      body.removeEventListener('wheel', onWheel);
      body.removeEventListener('pointerdown', onPointerDown);
      body.removeEventListener('keydown', onKeyDown);
      body.removeEventListener('touchstart', onTouchStart);
      body.removeEventListener('touchmove', onTouchMove);
      body.removeEventListener('load', onContentLayout, true);
      body.removeEventListener('error', onContentLayout, true);
      observer?.disconnect();
      if (frameRef.current !== null) {
        window.cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
      restoreOverflow();
    };
  }, [containerRef, enabled, sessionId, openGeneration, hasMessages, releaseStickiness, restoreOverflow, schedulePin]);

  useLayoutEffect(() => {
    if (!enabled || !hasMessages) return;
    // Pin before paint for React/SWR/card commits, then once more after layout.
    // Releasing stickiness before that frame makes the queued callback a no-op.
    pin();
    schedulePin();
  }, [containerRef, enabled, hasMessages, messages, openGeneration, pin, schedulePin, sessionId]);

  return { initialPinCompleteRef, initialPinVersion, releaseStickiness };
}
