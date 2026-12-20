/**
 * 「会话概览」弹层视口定位纯函数测试。
 *
 * 重点是移动端 360–430px 窄视口：水平夹紧不越界、底部 maxHeight 不为负且
 * 不溢出；桌面宽屏保持以按钮中心对齐。
 */
import { describe, expect, it } from 'vitest';
import {
  computeStatusPopoverPlacement,
  STATUS_POPOVER_EDGE_MARGIN,
  STATUS_POPOVER_GAP,
  STATUS_POPOVER_WIDTH,
  type StatusPopoverAnchorRect,
} from '../src/dashboard/web/status-popover-position.js';

function anchor(overrides: Partial<StatusPopoverAnchorRect> = {}): StatusPopoverAnchorRect {
  const top = overrides.top ?? 96;
  const height = overrides.height ?? 36;
  return {
    top,
    left: overrides.left ?? 16,
    width: overrides.width ?? 118,
    height,
    bottom: overrides.bottom ?? top + height,
  };
}

describe('computeStatusPopoverPlacement — narrow phone viewports', () => {
  for (const viewportWidth of [360, 375, 390, 414, 430]) {
    it(`keeps the pop inside both horizontal edges at ${viewportWidth}px`, () => {
      const placement = computeStatusPopoverPlacement(anchor(), { width: viewportWidth, height: 844 });
      expect(placement.width).toBe(STATUS_POPOVER_WIDTH);
      expect(placement.left).toBeGreaterThanOrEqual(STATUS_POPOVER_EDGE_MARGIN);
      expect(placement.left + placement.width)
        .toBeLessThanOrEqual(viewportWidth - STATUS_POPOVER_EDGE_MARGIN + 0.001);
    });
  }

  it('clamps a left-aligned trigger so a 300px pop does not hang off the right edge', () => {
    // 移动端顶栏换行后「会话概览」在操作行最左侧（left≈16），中心对齐会得到负 left。
    const placement = computeStatusPopoverPlacement(anchor({ left: 16, width: 120 }), { width: 360, height: 640 });
    expect(placement.left).toBe(STATUS_POPOVER_EDGE_MARGIN);
    expect(placement.left + placement.width).toBe(312);
  });

  it('clamps a right-edge trigger symmetrically', () => {
    // 按钮贴右（桌面/窄屏右对齐场景）：理想 left 会超出右边界。
    const rect = anchor({ left: 300, width: 44, top: 120, height: 36 });
    const placement = computeStatusPopoverPlacement(rect, { width: 360, height: 640 });
    expect(placement.left + placement.width).toBe(348);
    expect(placement.left).toBe(48);
  });

  it('shrinks width below 300px on very narrow viewports instead of overflowing', () => {
    const placement = computeStatusPopoverPlacement(anchor(), { width: 320, height: 568 });
    expect(placement.width).toBe(296);
    expect(placement.left).toBe(12);
    expect(placement.left + placement.width).toBe(308);
  });
});

describe('computeStatusPopoverPlacement — vertical placement', () => {
  it('sits exactly GAP below the trigger and caps maxHeight to the bottom margin', () => {
    const rect = anchor({ top: 128, bottom: 164 });
    const placement = computeStatusPopoverPlacement(rect, { width: 390, height: 844 });
    expect(placement.top).toBe(164 + STATUS_POPOVER_GAP);
    expect(placement.maxHeight).toBe(844 - (164 + STATUS_POPOVER_GAP) - STATUS_POPOVER_EDGE_MARGIN);
  });

  it('keeps maxHeight non-negative on short landscape viewports (content scrolls)', () => {
    const placement = computeStatusPopoverPlacement(anchor({ top: 180, bottom: 216 }), { width: 667, height: 320 });
    expect(placement.maxHeight).toBe(320 - 216 - STATUS_POPOVER_GAP - STATUS_POPOVER_EDGE_MARGIN);
    expect(placement.maxHeight).toBeGreaterThanOrEqual(0);
    expect(placement.top + placement.maxHeight).toBeLessThanOrEqual(320 - STATUS_POPOVER_EDGE_MARGIN + 0.001);
  });
});

describe('computeStatusPopoverPlacement — desktop', () => {
  it('centers on the trigger when there is room and stays in bounds', () => {
    // 1440 宽，按钮在中部：center=720 → 理想 left=570，两侧都不触边。
    const rect = anchor({ left: 665, width: 110, top: 16, bottom: 48 });
    const placement = computeStatusPopoverPlacement(rect, { width: 1440, height: 900 });
    expect(placement.width).toBe(300);
    expect(placement.left).toBe(570);
    expect(placement.left + placement.width).toBe(870);
  });

  it('clamps a right-edge trigger to the right margin', () => {
    // 1440 宽，右侧操作区按钮：left=1292 width=110 → center=1347。
    const rect = anchor({ left: 1292, width: 110, top: 16, bottom: 48 });
    const placement = computeStatusPopoverPlacement(rect, { width: 1440, height: 900 });
    // 理想居中 left=1197，但右边界夹紧上限 1128，故贴右安全边距。
    expect(placement.left).toBe(1128);
    expect(placement.left + placement.width).toBe(1428);
  });
});

describe('computeStatusPopoverPlacement — invariant sweep', () => {
  it('never leaves the viewport for any anchor position across phone widths', () => {
    for (const width of [320, 360, 375, 390, 414, 430, 768, 1024, 1440]) {
      for (const height of [320, 568, 640, 740, 844, 900]) {
        for (const left of [0, 8, 16, 120, 200, width - 140, width - 60]) {
          for (const top of [0, 16, 64, 96, 200, Math.max(0, height - 60)]) {
            const safeLeft = Math.max(0, Math.min(left, width - 40));
            const safeTop = Math.max(0, Math.min(top, height - 20));
            const rect = anchor({ left: safeLeft, top: safeTop, bottom: safeTop + 36 });
            const p = computeStatusPopoverPlacement(rect, { width, height });
            expect(p.left).toBeGreaterThanOrEqual(0);
            expect(p.left + p.width).toBeLessThanOrEqual(width + 0.001);
            expect(p.top).toBeGreaterThanOrEqual(0);
            expect(p.maxHeight).toBeGreaterThanOrEqual(0);
            expect(p.top + p.maxHeight).toBeLessThanOrEqual(height + 0.001);
          }
        }
      }
    }
  });
});
