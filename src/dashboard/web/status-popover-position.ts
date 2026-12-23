/**
 * 「会话概览」弹层的视口定位纯函数。
 *
 * 弹层通过 createPortal 挂到 document.body 并使用 position: fixed，因此位置只
 * 依赖触发按钮的 getBoundingClientRect() 与当前视口尺寸，不再受顶栏 / 侧栏的
 * 堆叠上下文与 overflow 裁切影响。这里把夹紧逻辑抽成纯函数，便于在没有 DOM 的
 * 单测里覆盖 360–430px 窄视口与桌面宽屏。
 */

export interface StatusPopoverAnchorRect {
  top: number;
  left: number;
  width: number;
  height: number;
  bottom: number;
}

export interface StatusPopoverViewport {
  width: number;
  height: number;
}

export interface StatusPopoverPlacement {
  /** fixed 定位的 top（px，相对视口）。 */
  top: number;
  /** fixed 定位的 left（px，相对视口），已做左右边缘夹紧。 */
  left: number;
  /** 弹层宽度（px）：桌面 300，窄屏收窄到视口减两侧安全边距。 */
  width: number;
  /** 最大高度（px）：超出时弹层内部滚动，保证底部不溢出视口。 */
  maxHeight: number;
}

/** 弹层桌面宽度；与历史 `.topbar-status-pop` 的 width:300px 保持一致。 */
export const STATUS_POPOVER_WIDTH = 300;
/** 弹层与视口左右边缘、底部之间保留的安全间距。 */
export const STATUS_POPOVER_EDGE_MARGIN = 12;
/** 弹层与触发按钮之间的垂直间距。 */
export const STATUS_POPOVER_GAP = 10;

function roundPx(value: number): number {
  return Math.round(value);
}

/**
 * 以触发按钮为锚点计算弹层位置：
 * - 水平优先与按钮中心对齐，再夹紧到 [margin, viewportWidth - margin - width]，
 *   360–430px 手机窄屏下不会偏出左右边缘；
 * - 垂直放在按钮下方 gap 处，maxHeight 收到视口底部安全边距内，内容超高时滚动。
 */
export function computeStatusPopoverPlacement(
  anchor: StatusPopoverAnchorRect,
  viewport: StatusPopoverViewport,
): StatusPopoverPlacement {
  const margin = STATUS_POPOVER_EDGE_MARGIN;
  const width = Math.max(0, Math.min(STATUS_POPOVER_WIDTH, viewport.width - margin * 2));

  const idealLeft = anchor.left + anchor.width / 2 - width / 2;
  const minLeft = margin;
  // 极窄视口下右边界可能小于左边界，此时退回左安全边距（宽度本身已收窄到不越界）。
  const maxLeft = Math.max(minLeft, viewport.width - margin - width);
  const left = Math.min(Math.max(idealLeft, minLeft), maxLeft);

  const top = anchor.bottom + STATUS_POPOVER_GAP;
  const maxHeight = Math.max(0, viewport.height - top - margin);

  return {
    top: roundPx(top),
    left: roundPx(left),
    width: roundPx(width),
    maxHeight: roundPx(maxHeight),
  };
}
