import type React from 'react';
import { createPortal } from 'react-dom';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { t } from './ui.js';
import { CLOSE_THEME_MENU_EVENT } from './theme-menu.js';
import { computeStatusPopoverPlacement, type StatusPopoverPlacement } from './status-popover-position.js';

export type TopbarAttentionNotice = { count: number; time: string; bot: string; reason: string };
export type TopbarStatusSummary = {
  working: number;
  attention: number;
  idle: number;
  onlineBots: number;
  attentionNotice: TopbarAttentionNotice | null;
};

/**
 * 鼠标从触发按钮移到弹层（跨过 10px 间隙）时的悬停关闭延迟，与主题菜单的
 * 70ms 同量级；留一点余量覆盖慢移动。触摸设备不参与 hover 开合。
 */
const HOVER_CLOSE_DELAY_MS = 120;

function closeThemeMenuFromStatus(): void {
  window.dispatchEvent(new Event(CLOSE_THEME_MENU_EVENT));
}

function TopbarStatusRow(props: { label: string; value: number; hot?: boolean }): React.JSX.Element {
  return (
    <div className={`topbar-status-row${props.hot ? ' topbar-status-row-hot' : ''}`}>
      <span>{props.label}</span>
      <b className={props.value > 0 ? 'status-count-on' : undefined}>{props.value}</b>
    </div>
  );
}

function TopbarStatusDonut(props: { summary: TopbarStatusSummary }): React.JSX.Element {
  const { attention, idle, working } = props.summary;
  const total = working + attention + idle;
  const background = total === 0
    ? 'conic-gradient(var(--border) 0 360deg)'
    : (() => {
        const workingDeg = (working / total) * 360;
        const attentionDeg = workingDeg + (attention / total) * 360;
        return `conic-gradient(var(--accent) 0 ${workingDeg}deg, var(--warning) ${workingDeg}deg ${attentionDeg}deg, var(--success) ${attentionDeg}deg 360deg)`;
      })();
  return (
    <div className="topbar-status-donut-wrap" aria-hidden="true">
      <div className="topbar-status-donut" style={{ background }} />
      <div className="topbar-status-donut-center">
        <b>{total}</b>
        <span>{t('overview.openSessions')}</span>
      </div>
    </div>
  );
}

function samePlacement(a: StatusPopoverPlacement | null, b: StatusPopoverPlacement): boolean {
  return !!a
    && a.top === b.top
    && a.left === b.left
    && a.width === b.width
    && a.maxHeight === b.maxHeight;
}

/**
 * 顶栏「会话概览」入口。
 *
 * 历史上这里会在 attention 从 0 变为 >0 时自动弹出 4 秒（首屏拉到状态就必触发，
 * 属于打扰），现已彻底移除：弹层只由用户点击 / 鼠标悬停主动打开。
 *
 * 弹层 portal 到 document.body + position:fixed，位置按触发按钮的
 * getBoundingClientRect() 计算并夹紧视口边界，避免移动端被顶栏下方两排导航栏的
 * 堆叠上下文遮挡或偏出窄屏边缘。
 */
export function TopbarStatusMenu(props: { summary: TopbarStatusSummary }): React.JSX.Element {
  const { summary } = props;
  // pinned：点击触发的固定展开；hover：鼠标悬停（仅精确指针）。
  const [pinned, setPinned] = useState(false);
  const [hover, setHover] = useState(false);
  // 键盘焦点已经进入一个已展开的菜单后，独立保持展开；hover 关闭不能
  // 把仍获焦点的弹层变成 inert。焦点本身不会在关闭态自动打开菜单。
  const [focusHeld, setFocusHeld] = useState(false);
  // 点击关闭后指针仍停在按钮上时，抑制 hover 立刻重开，直到指针离开再复位。
  const [hoverSuppressed, setHoverSuppressed] = useState(false);
  const [placement, setPlacement] = useState<StatusPopoverPlacement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const ctaRef = useRef<HTMLAnchorElement | null>(null);
  const hoverCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const blockFocusHoldRef = useRef(false);

  const open = pinned || focusHeld || (hover && !hoverSuppressed);

  const clearHoverCloseTimer = useCallback(() => {
    if (hoverCloseTimerRef.current === null) return;
    clearTimeout(hoverCloseTimerRef.current);
    hoverCloseTimerRef.current = null;
  }, []);

  /** 坐标是否仍落在触发区或弹层的几何矩形内（与 pointer-events 无关）。 */
  const pointInsideSurface = useCallback((x: number, y: number): boolean => {
    const inside = (el: HTMLElement | null): boolean => {
      if (!el || typeof el.getBoundingClientRect !== 'function') return false;
      const rect = el.getBoundingClientRect();
      return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
    };
    return inside(rootRef.current) || inside(popRef.current);
  }, []);

  const rememberPointer = useCallback((event: { clientX?: number; clientY?: number }) => {
    if (typeof event.clientX !== 'number' || typeof event.clientY !== 'number') return;
    lastPointerRef.current = { x: event.clientX, y: event.clientY };
  }, []);

  const scheduleHoverClose = useCallback((coords?: { clientX: number; clientY: number }) => {
    clearHoverCloseTimer();
    if (coords) rememberPointer(coords);
    hoverCloseTimerRef.current = setTimeout(() => {
      hoverCloseTimerRef.current = null;
      setHover(false);
      // 读取定时器触发时的最新指针位置，而不是 leave 发生时的坐标快照。
      // document 的捕获阶段 pointermove 在没有可靠 leave 时也会安排这次确认；
      // 避免一次落在旧弹层矩形内的坐标永久卡住抑制。
      const current = lastPointerRef.current;
      if (!current || !pointInsideSurface(current.x, current.y)) {
        setHoverSuppressed(false);
      }
    }, HOVER_CLOSE_DELAY_MS);
  }, [clearHoverCloseTimer, pointInsideSurface, rememberPointer]);

  // 打开时持续跟踪指针；显式关闭后保留监听直到抑制解除。只有后续事件证明
  // 指针已在触发区 + 弹层之外才重新武装，直接跨 portal 回按钮仍不会误开。
  useEffect(() => {
    if ((!open && !hoverSuppressed) || typeof document === 'undefined') return undefined;
    const trackPointer = (event: PointerEvent) => {
      rememberPointer(event);
      if (hoverSuppressed
        && !pointInsideSurface(event.clientX, event.clientY)
        && hoverCloseTimerRef.current === null) {
        // 与普通的 hover 关闭共用延迟：直接跨空隙回按钮会被 enter 取消，
        // 真正在外部停留后才依据最新位置重新武装。
        scheduleHoverClose();
      }
    };
    document.addEventListener('pointermove', trackPointer, true);
    if (hoverSuppressed) {
      const current = lastPointerRef.current;
      // 键盘关闭或指针本来就在外面时，不应给下一次 hover 留下无事件可清的抑制。
      if (!current || !pointInsideSurface(current.x, current.y)) {
        setHoverSuppressed(false);
      }
    }
    return () => document.removeEventListener('pointermove', trackPointer, true);
  }, [open, hoverSuppressed, pointInsideSurface, rememberPointer, scheduleHoverClose]);

  useEffect(() => () => clearHoverCloseTimer(), [clearHoverCloseTimer]);

  const measure = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger || typeof window === 'undefined') return;
    const rect = trigger.getBoundingClientRect();
    if (!rect) return;
    const next = computeStatusPopoverPlacement(
      { top: rect.top, left: rect.left, width: rect.width, height: rect.height, bottom: rect.bottom },
      { width: window.innerWidth, height: window.innerHeight },
    );
    setPlacement(prev => (samePlacement(prev, next) ? prev : next));
  }, []);

  // 打开瞬间在绘制前完成定位，避免弹层先落在默认位置闪一下。
  // attention 变化会让按钮里的指示点出现 / 消失、宽度微调，顺带重算对齐。
  useLayoutEffect(() => {
    if (open) measure();
  }, [open, measure, summary.attention]);

  // resize / 滚动（捕获阶段，含内部滚动容器）时同步重算，保持与按钮对齐。
  useLayoutEffect(() => {
    if (!open || typeof window === 'undefined') return undefined;
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    return () => {
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
    };
  }, [open, measure]);

  const clearOpenState = useCallback((suppressHover: boolean) => {
    clearHoverCloseTimer();
    setPinned(false);
    setHover(false);
    setFocusHeld(false);
    setHoverSuppressed(suppressHover);
  }, [clearHoverCloseTimer]);

  const closeAndFocusTrigger = useCallback(() => {
    clearOpenState(true);
    // focus() 会同步触发 focus capture；这次还焦是关闭的一部分，不能重新
    // 锁存 focusHeld 把菜单立刻打开。
    blockFocusHoldRef.current = true;
    try {
      triggerRef.current?.focus();
    } finally {
      blockFocusHoldRef.current = false;
    }
  }, [clearOpenState]);

  const handleFocusCapture = () => {
    closeThemeMenuFromStatus();
    if (open && !blockFocusHoldRef.current) setFocusHeld(true);
  };

  // Portal 之后弹层不在 rootRef 子树内，外部点击 / Escape 判定要同时纳入 popRef。
  useEffect(() => {
    if (!open) return undefined;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      rememberPointer(event);
      const target = event.target;
      if (target instanceof Node
        && (rootRef.current?.contains(target) || popRef.current?.contains(target))) {
        return;
      }
      // 指针已经在外部，不需要也不应留下等待 leave 才能清除的 hover 抑制。
      clearOpenState(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const active = document.activeElement;
      const focusInside = !!active
        && !!(rootRef.current?.contains(active) || popRef.current?.contains(active));
      if (focusInside) closeAndFocusTrigger();
      else clearOpenState(true);
    };
    document.addEventListener('pointerdown', closeOnOutsidePointer);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [open, clearOpenState, closeAndFocusTrigger, rememberPointer]);

  const toggle = (event?: React.MouseEvent<HTMLButtonElement>) => {
    if (event && event.detail > 0) rememberPointer(event);
    closeThemeMenuFromStatus();
    // 以 pinned 为准而不是派生的 open：鼠标悬停预览时 pinned 仍为 false，
    // 此时点击应当把弹层「钉住」（与历史纯 CSS hover + React 点击的行为一致），
    // 而不是把悬停预览关掉。只有已钉住时再点才关闭并抑制随后的 hover 重开。
    if (pinned) {
      clearOpenState(true);
      return;
    }
    setHoverSuppressed(false);
    setPinned(true);
  };

  const handleRootPointerEnter = (event: React.PointerEvent<HTMLDivElement>) => {
    rememberPointer(event);
    // 与主题菜单互斥：指针进入状态菜单即收起主题菜单（触摸轻点也一样）。
    closeThemeMenuFromStatus();
    // 触摸设备的 tap 会先派发 pointerenter 再派发 click；若据此开 hover，
    // 紧接的 click 会立刻把弹层关掉。hover 只服务精确指针。
    if (event.pointerType === 'touch') return;
    clearHoverCloseTimer();
    // 注意：这里不能清除 hoverSuppressed。portal 后按钮与弹层是两个 DOM 子树，
    // 从弹层回到按钮会重新触发 enter；抑制只在「真正离开整个表面」后解除。
    setHover(true);
  };

  const handleRootPointerLeave = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'touch') return;
    scheduleHoverClose(event);
  };

  const handlePopPointerEnter = (event: React.PointerEvent<HTMLDivElement>) => {
    rememberPointer(event);
    if (event.pointerType === 'touch') return;
    clearHoverCloseTimer();
    setHover(true);
  };

  const handleFocusBlur = (event: React.FocusEvent<HTMLElement>) => {
    const next = event.relatedTarget;
    // relatedTarget 为 null 通常是鼠标点在非可聚焦内容上 / 焦点落到 body；
    // 这种情况交给 pointerdown 的外部点击判定处理，不在此关闭，避免触屏点按
    // 弹层内非交互区域时误关。真实的键盘 Tab 目标一定是 Node。
    if (!(next instanceof Node)) return;
    // 焦点移到弹层内（Portal 出去的「立即处理」链接）不算离开。
    if (rootRef.current?.contains(next) || popRef.current?.contains(next)) return;
    setPinned(false);
    setHover(false);
    setFocusHeld(false);
  };

  // Portal 把弹层放到 body 末尾后，Tab 顺序不再紧接触发按钮：打开状态下在
  // 按钮上按 Tab，显式把焦点送进弹层的主操作（「立即处理」），否则落到容器。
  const handleTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'Tab' || event.shiftKey || !open) return;
    event.preventDefault();
    if (ctaRef.current) ctaRef.current.focus();
    else popRef.current?.focus();
  };

  const focusNextTopbarControl = (): boolean => {
    const trigger = triggerRef.current;
    const actions = trigger?.closest('.topbar-actions');
    if (!trigger || !actions) return false;
    const candidates = Array.from(actions.querySelectorAll<HTMLElement>(
      'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
    )).filter(element => typeof element.getClientRects !== 'function' || element.getClientRects().length > 0);
    const index = candidates.indexOf(trigger);
    const next = index >= 0 ? candidates[index + 1] : undefined;
    if (!next) return false;
    next.focus();
    return true;
  };

  // 弹层目前只有一个自然 Tab 站（CTA）；无 CTA 时焦点落在 tabIndex=-1 的容器。
  // Shift+Tab 回触发按钮，正向 Tab 关闭并进入 DOM 顺序上的下一个顶栏控件，
  // 不能从 body 末尾的 portal 跳出文档后再绕回触发按钮。
  const handlePopKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return;
    event.preventDefault();
    if (event.shiftKey) {
      triggerRef.current?.focus();
      return;
    }
    clearOpenState(false);
    if (!focusNextTopbarControl()) closeAndFocusTrigger();
  };

  const popStyle: React.CSSProperties = { position: 'fixed' };
  if (placement) {
    popStyle.top = placement.top;
    popStyle.left = placement.left;
    popStyle.width = placement.width;
    popStyle.maxHeight = placement.maxHeight;
  }

  const pop = (
    <div
      ref={popRef}
      className={`topbar-status-pop${open ? ' is-open' : ''}`}
      style={popStyle}
      tabIndex={-1}
      // 关闭时整体 inert：opacity:0 + pointer-events:none 并不会移出 Tab 序，
      // Portal 到 body 末尾后这个「看不见的链接」尤其容易成为幽灵焦点站。
      // 打开时移除 inert，主操作才可被键盘到达。
      {...(open ? {} : { inert: true })}
      onPointerEnter={handlePopPointerEnter}
      onPointerLeave={scheduleHoverClose}
      onFocusCapture={handleFocusCapture}
      onBlur={handleFocusBlur}
      onKeyDown={handlePopKeyDown}
    >
      {summary.attentionNotice ? (
        <a
          ref={ctaRef}
          className="topbar-attention-notice"
          href="#/sessions"
          onClick={() => clearOpenState(false)}
        >
          <span className="topbar-attention-dot" aria-hidden="true" />
          <span className="topbar-attention-copy">
            <b>{t('strip.pending', { count: summary.attentionNotice.count })}</b>
            <small>{t('strip.longestCompact', {
              time: summary.attentionNotice.time,
              bot: summary.attentionNotice.bot,
              reason: summary.attentionNotice.reason,
            })}</small>
          </span>
          <span className="topbar-attention-action">{t('strip.handle')}</span>
        </a>
      ) : null}
      <div className="topbar-status-list">
        <TopbarStatusRow label={t('overview.workingSessions')} value={summary.working} />
        <TopbarStatusRow label={t('overview.idleSessions')} value={summary.idle} />
        <TopbarStatusRow label={t('overview.attention')} value={summary.attention} hot={summary.attention > 0} />
        <TopbarStatusRow label={t('overview.onlineBots')} value={summary.onlineBots} />
      </div>
      <TopbarStatusDonut summary={summary} />
    </div>
  );

  return (
    <div
      ref={rootRef}
      className={`topbar-status-menu${open ? ' is-open' : ''}`}
      onPointerEnter={handleRootPointerEnter}
      onPointerLeave={handleRootPointerLeave}
      onFocusCapture={handleFocusCapture}
      onBlur={handleFocusBlur}
    >
      <button
        ref={triggerRef}
        type="button"
        id="status"
        className="connection-status"
        aria-haspopup="true"
        aria-expanded={open}
        aria-label={summary.attention > 0
          ? `${t('overview.sessionOverview')} · ${t('strip.pending', { count: summary.attention })}`
          : undefined}
        onClick={toggle}
        onKeyDown={handleTriggerKeyDown}
      >
        {t('overview.sessionOverview')}
        {summary.attention > 0 ? (
          <span className="topbar-status-attention-dot" aria-hidden="true" />
        ) : null}
      </button>
      {typeof document !== 'undefined' ? createPortal(pop, document.body) : pop}
    </div>
  );
}
