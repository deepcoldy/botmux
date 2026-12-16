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
  // 点击关闭后指针仍停在按钮上时，抑制 hover 立刻重开，直到指针离开再复位。
  const [hoverSuppressed, setHoverSuppressed] = useState(false);
  const [placement, setPlacement] = useState<StatusPopoverPlacement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const ctaRef = useRef<HTMLAnchorElement | null>(null);
  const hoverCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const open = pinned || (hover && !hoverSuppressed);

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

  const scheduleHoverClose = useCallback((coords?: { clientX: number; clientY: number }) => {
    clearHoverCloseTimer();
    hoverCloseTimerRef.current = setTimeout(() => {
      hoverCloseTimerRef.current = null;
      setHover(false);
      // 只有在指针「真正离开」触发区 + 弹层后才解除点击/Escape 关闭后的抑制。
      // 关闭瞬间弹层变为 pointer-events:none 会合成一次 leave，其坐标仍在弹层
      // 矩形内，这种情况不能解除抑制，否则指针移回按钮会立刻重开（portal 后
      // 按钮与弹层已是两个 DOM 子树，跨越边界会重新触发 enter）。
      const hasCoords = !!coords
        && typeof coords.clientX === 'number'
        && typeof coords.clientY === 'number';
      if (!hasCoords || !pointInsideSurface(coords!.clientX, coords!.clientY)) {
        setHoverSuppressed(false);
      }
    }, HOVER_CLOSE_DELAY_MS);
  }, [clearHoverCloseTimer, pointInsideSurface]);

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

  const closeAndFocusTrigger = useCallback(() => {
    setPinned(false);
    setHover(false);
    setHoverSuppressed(true);
    triggerRef.current?.focus();
  }, []);

  // Portal 之后弹层不在 rootRef 子树内，外部点击 / Escape 判定要同时纳入 popRef。
  useEffect(() => {
    if (!open) return undefined;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node
        && (rootRef.current?.contains(target) || popRef.current?.contains(target))) {
        return;
      }
      setPinned(false);
      setHover(false);
      setHoverSuppressed(true);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      closeAndFocusTrigger();
    };
    document.addEventListener('pointerdown', closeOnOutsidePointer);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [open, closeAndFocusTrigger]);

  const toggle = () => {
    closeThemeMenuFromStatus();
    // 以 pinned 为准而不是派生的 open：鼠标悬停预览时 pinned 仍为 false，
    // 此时点击应当把弹层「钉住」（与历史纯 CSS hover + React 点击的行为一致），
    // 而不是把悬停预览关掉。只有已钉住时再点才关闭并抑制随后的 hover 重开。
    if (pinned) {
      setPinned(false);
      setHover(false);
      setHoverSuppressed(true);
      return;
    }
    setHoverSuppressed(false);
    setPinned(true);
  };

  const handleRootPointerEnter = (event: React.PointerEvent<HTMLDivElement>) => {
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
  };

  // Portal 把弹层放到 body 末尾后，Tab 顺序不再紧接触发按钮：打开状态下在
  // 按钮上按 Tab，显式把焦点送进弹层的主操作（「立即处理」），否则落到容器。
  const handleTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'Tab' || event.shiftKey || !open) return;
    event.preventDefault();
    if (ctaRef.current) ctaRef.current.focus();
    else popRef.current?.focus();
  };

  // 在弹层内 Shift+Tab 回到触发按钮；正向 Tab 放行，焦点离开弹层时由 blur 关闭。
  const handlePopKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab' || !event.shiftKey) return;
    event.preventDefault();
    triggerRef.current?.focus();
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
      onPointerEnter={() => { clearHoverCloseTimer(); setHover(true); }}
      onPointerLeave={scheduleHoverClose}
      onBlur={handleFocusBlur}
      onKeyDown={handlePopKeyDown}
    >
      {summary.attentionNotice ? (
        <a
          ref={ctaRef}
          className="topbar-attention-notice"
          href="#/sessions"
          onClick={() => { setPinned(false); setHover(false); }}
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
      onFocusCapture={closeThemeMenuFromStatus}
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
