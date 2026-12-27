import {
  workbenchListItemHeight,
  type VirtualWindow,
  type WorkbenchListItem,
} from './agent-workbench-model.js';

export const WORKBENCH_VIRTUAL_OVERSCAN_PX = 240;

export interface VirtualPositions {
  readonly count: number;
  readonly totalHeight: number;
  readonly positions: readonly number[];
}

export interface VirtualRange {
  readonly start: number;
  readonly end: number;
  readonly offsetTop: number;
}

/**
 * 预计算虚拟列表每一项的累计纵向偏移（前缀和数组）。
 * 仅在列表项数组或行高模式（touch / stacked）变化时重新计算，避免滚动时逐帧 O(N) 扫描。
 */
export function buildVirtualPositions(
  items: readonly WorkbenchListItem[],
  touch = false,
  stacked = false,
): VirtualPositions {
  const count = items.length;
  const positions = new Array<number>(count + 1);
  positions[0] = 0;
  for (let index = 0; index < count; index += 1) {
    positions[index + 1] = positions[index] + workbenchListItemHeight(items[index], touch, stacked);
  }
  return {
    count,
    totalHeight: positions[count] ?? 0,
    positions,
  };
}

/**
 * 基于已缓存的前缀和数组，以 O(log N) 二分查找定位可见切片 `[start, end)`。
 * 边界语义与 `agent-workbench-model.ts` 中的线性 `computeVirtualWindow` 完全等价：
 * - `start` 为满足 `positions[idx + 1] >= from` 的最小索引；
 * - `end` 为 `>= start` 且满足 `positions[idx] > to` 的最小索引。
 */
export function computeVirtualRange(
  layout: VirtualPositions,
  scrollTop: number,
  viewportHeight: number,
  overscanPx = WORKBENCH_VIRTUAL_OVERSCAN_PX,
): VirtualRange {
  const { count, totalHeight, positions } = layout;
  const from = Math.max(0, Number.isFinite(scrollTop) ? scrollTop - overscanPx : 0);
  const to = Math.min(totalHeight, Math.max(0, scrollTop) + Math.max(0, viewportHeight) + overscanPx);

  let lo = 0;
  let hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (positions[mid + 1] < from) lo = mid + 1;
    else hi = mid;
  }
  const start = lo;

  let end = start;
  if (start < count && positions[start] <= to) {
    let endLo = start;
    let endHi = count;
    while (endLo < endHi) {
      const mid = (endLo + endHi) >>> 1;
      if (positions[mid] <= to) endLo = mid + 1;
      else endHi = mid;
    }
    end = endLo;
  }

  return {
    start,
    end,
    offsetTop: positions[start] ?? 0,
  };
}

export function virtualRangeEqual(a: VirtualRange, b: VirtualRange): boolean {
  return a.start === b.start && a.end === b.end;
}

/** 一步完成前缀和与二分窗口计算，返回结构与 `computeVirtualWindow` 一致。 */
export function computeVirtualWindowBinary(
  items: readonly WorkbenchListItem[],
  scrollTop: number,
  viewportHeight: number,
  overscanPx = WORKBENCH_VIRTUAL_OVERSCAN_PX,
  touch = false,
  stacked = false,
): VirtualWindow {
  const layout = buildVirtualPositions(items, touch, stacked);
  const range = computeVirtualRange(layout, scrollTop, viewportHeight, overscanPx);
  return {
    start: range.start,
    end: range.end,
    offsetTop: range.offsetTop,
    totalHeight: layout.totalHeight,
    positions: layout.positions as number[],
  };
}

const RELATIVE_TIME_UNITS: ReadonlyArray<readonly [Intl.RelativeTimeFormatUnit, number]> = [
  ['year', 365 * 24 * 60 * 60],
  ['month', 30 * 24 * 60 * 60],
  ['day', 24 * 60 * 60],
  ['hour', 60 * 60],
  ['minute', 60],
];

const MAX_RELATIVE_TIME_FORMATTER_CACHE = 32;
const relativeTimeFormatters = new Map<string, Intl.RelativeTimeFormat>();

/**
 * 按 locale 模块级缓存 `Intl.RelativeTimeFormat` 实例，避免列表每行渲染都新建 ICU 格式化器。
 */
export function getRelativeTimeFormatter(locale: string): Intl.RelativeTimeFormat {
  const key = locale || 'en';
  const cached = relativeTimeFormatters.get(key);
  if (cached) return cached;
  const created = new Intl.RelativeTimeFormat(key, { numeric: 'auto', style: 'short' });
  if (relativeTimeFormatters.size >= MAX_RELATIVE_TIME_FORMATTER_CACHE) {
    const oldest = relativeTimeFormatters.keys().next().value;
    if (oldest !== undefined) relativeTimeFormatters.delete(oldest);
  }
  relativeTimeFormatters.set(key, created);
  return created;
}

export function resetRelativeTimeFormatterCacheForTests(): void {
  relativeTimeFormatters.clear();
}

export function formatWorkbenchRelativeTimeCached(
  epochMs: number,
  nowMs = Date.now(),
  locale = 'en',
): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return '—';
  const deltaSeconds = Math.round((epochMs - nowMs) / 1000);
  const absolute = Math.abs(deltaSeconds);
  if (absolute < 45) return locale.toLowerCase().startsWith('zh') ? '刚刚' : 'just now';
  const [unit, seconds] = RELATIVE_TIME_UNITS.find(([, threshold]) => absolute >= threshold) ?? ['minute', 60];
  return getRelativeTimeFormatter(locale).format(Math.round(deltaSeconds / seconds), unit);
}
