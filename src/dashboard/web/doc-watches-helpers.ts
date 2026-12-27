/**
 * 文档评论监听（doc-watches）展示策略与诊断纯函数模块。
 *
 * 刻意与页面视图解耦，保持零 Node / DOM 依赖，便于纯行为单测直接覆盖：
 * - 异常/告警态判定与默认列表置顶稳定排序；
 * - 报错与状态诊断文本提取（无 lastError 时自动回退状态提示）；
 * - 局部双语文案（避免跨 PR 争抢全局 i18n 文件）。
 */

import type { DashboardLocale } from './i18n.js';
import { outcomeMeta, type DocWatchRow } from './doc-watches.js';

export type DocWatchAttentionRow = Pick<DocWatchRow, 'lastOutcome' | 'lastError'>;

export type DocWatchSortableRow = Pick<
  DocWatchRow,
  'lastOutcome' | 'lastError' | 'lastActivityAt' | 'lastDispatchAt' | 'createdAt'
>;

export interface DocWatchDiagnosticCopy {
  diagnosticLabel: string;
  copyError: string;
  copied: string;
  copyFailed: string;
  copyPrompt: string;
}

function normalizedErrorText(lastError: string | undefined): string {
  return typeof lastError === 'string' ? lastError.trim() : '';
}

function finiteTimestamp(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * 判断一条文档监听是否处于需要关注的异常/告警态：
 * - outcome 为 error（poll-failed / poll-circuit-open / no-comment / audit-rejected 等）；
 * - outcome 为 warn（trigger-missing / empty-text 等）；
 * - 或记录本身带有非空 lastError。
 */
export function isAttentionDocWatch(row: DocWatchAttentionRow): boolean {
  const kind = outcomeMeta(row.lastOutcome).kind;
  return kind === 'error' || kind === 'warn' || normalizedErrorText(row.lastError).length > 0;
}

/**
 * 计算展示优先级分组：
 * - 0: error 态或带具体报错文本的非 warn 项（最严重，优先置顶）
 * - 1: warn 告警态
 * - 2: 其余正常项
 */
function attentionPriorityRank(row: DocWatchAttentionRow): number {
  const kind = outcomeMeta(row.lastOutcome).kind;
  if (kind === 'error') return 0;
  if (kind === 'warn') return 1;
  if (normalizedErrorText(row.lastError).length > 0) return 0;
  return 2;
}

/** 提取用于同组排序的最近活跃/更新时间戳（缺失或非法时回落为 0）。 */
function recencyTimestamp(row: Pick<DocWatchRow, 'lastActivityAt' | 'lastDispatchAt' | 'createdAt'>): number {
  return finiteTimestamp(row.lastActivityAt)
    ?? finiteTimestamp(row.lastDispatchAt)
    ?? finiteTimestamp(row.createdAt)
    ?? 0;
}

/**
 * 列表展示排序（不修改入参数组）：
 * 1. 异常/告警项自动置顶（error 优先于 warn，再排正常监听）；
 * 2. 同组内按最近活跃/更新时间倒序排列；
 * 3. 分组与时间均相同时严格保持原输入顺序（稳定排序）。
 */
export function sortDocWatchesForDisplay<T extends DocWatchSortableRow>(rows: readonly T[]): T[] {
  return rows
    .map((row, index) => ({
      row,
      index,
      rank: attentionPriorityRank(row),
      recency: recencyTimestamp(row),
    }))
    .sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      if (a.recency !== b.recency) return b.recency - a.recency;
      return a.index - b.index;
    })
    .map(entry => entry.row);
}

/**
 * 提取卡片需要直接展示的完整报错/诊断文本：
 * - 存在非空 lastError 时完整返回（保留多行与错误码）；
 * - 处于异常/告警态但 lastError 为空时，自动回退展示状态诊断提示（优先 metaHint，
 *   未传时回退 outcomeMeta(row.lastOutcome).hint），避免异常卡片留白隐藏原因；
 * - 正常态且无 lastError 时返回 null。
 */
export function resolveDocWatchDiagnosticText(
  row: DocWatchAttentionRow,
  metaHint?: string,
): string | null {
  const errorText = normalizedErrorText(row.lastError);
  if (errorText.length > 0) return errorText;
  if (!isAttentionDocWatch(row)) return null;
  const fallback = typeof metaHint === 'string' && metaHint.trim().length > 0
    ? metaHint.trim()
    : outcomeMeta(row.lastOutcome).hint.trim();
  return fallback.length > 0 ? fallback : null;
}

/** 局部中英文双语诊断文案（不依赖额外全局 i18n 键）。 */
export function docWatchDiagnosticCopy(locale: DashboardLocale): DocWatchDiagnosticCopy {
  if (locale === 'en') {
    return {
      diagnosticLabel: 'Diagnostic details',
      copyError: 'Copy error',
      copied: 'Copied',
      copyFailed: 'Copy failed',
      copyPrompt: 'Copy diagnostic details',
    };
  }
  return {
    diagnosticLabel: '异常诊断',
    copyError: '复制错误',
    copied: '已复制',
    copyFailed: '复制失败',
    copyPrompt: '复制异常诊断',
  };
}
