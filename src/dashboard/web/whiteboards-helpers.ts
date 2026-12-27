export type WhiteboardLocale = 'zh' | 'en';

export interface WhiteboardHighlightSegment {
  text: string;
  match: boolean;
}

export interface WhiteboardLocalCopy {
  refresh: string;
  refreshing: string;
  refreshAria: string;
  refreshFailed(error: string): string;
  clearSearch: string;
  clearFilters: string;
  listCount(total: number): string;
  filteredCount(shown: number, total: number): string;
  searchPlaceholder: string;
  filterEmptyHint: string;
  sourceSession: string;
  openSession: string;
  bodyMatchLabel: string;
}

const ZH_COPY: WhiteboardLocalCopy = {
  refresh: '刷新',
  refreshing: '刷新中…',
  refreshAria: '手动刷新白板列表',
  refreshFailed: error => `刷新失败：${error}`,
  clearSearch: '清空搜索',
  clearFilters: '清空筛选',
  listCount: total => `共 ${total} 个白板`,
  filteredCount: (shown, total) => `匹配 ${shown} / ${total}`,
  searchPlaceholder: '搜索标题、ID、群、目录或完整正文…',
  filterEmptyHint: '没有匹配当前筛选条件的白板，可尝试更换关键词或清空筛选。',
  sourceSession: '来源会话',
  openSession: '打开会话',
  bodyMatchLabel: '正文命中',
};

const EN_COPY: WhiteboardLocalCopy = {
  refresh: 'Refresh',
  refreshing: 'Refreshing…',
  refreshAria: 'Refresh whiteboards',
  refreshFailed: error => `Refresh failed: ${error}`,
  clearSearch: 'Clear search',
  clearFilters: 'Clear filters',
  listCount: total => (total === 1 ? '1 whiteboard' : `${total} whiteboards`),
  filteredCount: (shown, total) => `Showing ${shown} of ${total}`,
  searchPlaceholder: 'Search title, ID, group, directory, or full content…',
  filterEmptyHint: 'No whiteboards match the current filters. Try another keyword or clear filters.',
  sourceSession: 'Source session',
  openSession: 'Open session',
  bodyMatchLabel: 'Content match',
};

export function getWhiteboardLocalCopy(locale: string): WhiteboardLocalCopy {
  return locale === 'en' ? EN_COPY : ZH_COPY;
}

export function buildWhiteboardSessionHref(sessionId?: string): string | null {
  const clean = sessionId?.trim();
  if (!clean) return null;
  return `#/sessions?session=${encodeURIComponent(clean)}`;
}

export function resolveWhiteboardSearchBody(
  row: { preview?: string; searchText?: string },
  loadedContent?: string,
): string {
  if (loadedContent && loadedContent.trim().length > 0) return loadedContent;
  if (row.searchText && row.searchText.trim().length > 0) return row.searchText;
  return row.preview ?? '';
}

export function findWhiteboardRowSnippet(
  row: { preview?: string; searchText?: string },
  query: string,
  loadedContent?: string,
  maxLength = 96,
): string | null {
  for (const candidate of [loadedContent, row.searchText, row.preview]) {
    const snippet = findWhiteboardBodySnippet(candidate, query, maxLength);
    if (snippet) return snippet;
  }
  return null;
}

export function findWhiteboardBodySnippet(
  body: string | undefined,
  query: string,
  maxLength = 96,
): string | null {
  const q = query.trim().toLowerCase();
  if (!q || !body) return null;
  const normalized = body.replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  const matchIdx = normalized.toLowerCase().indexOf(q);
  if (matchIdx < 0) return null;
  const budget = Math.max(q.length + 12, maxLength);
  const contextBefore = Math.floor((budget - q.length) / 2);
  const start = Math.max(0, matchIdx - contextBefore);
  const end = Math.min(normalized.length, start + budget);
  const adjustedStart = Math.max(0, end - budget);
  const prefix = adjustedStart > 0 ? '…' : '';
  const suffix = end < normalized.length ? '…' : '';
  return `${prefix}${normalized.slice(adjustedStart, end)}${suffix}`;
}

export function splitHighlightSegments(text: string, query: string): WhiteboardHighlightSegment[] {
  if (!text) return [];
  const q = query.trim().toLowerCase();
  if (!q) return [{ text, match: false }];
  const lower = text.toLowerCase();
  const segments: WhiteboardHighlightSegment[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const idx = lower.indexOf(q, cursor);
    if (idx < 0) {
      segments.push({ text: text.slice(cursor), match: false });
      break;
    }
    if (idx > cursor) {
      segments.push({ text: text.slice(cursor, idx), match: false });
    }
    const nextCursor = Math.min(text.length, idx + q.length);
    segments.push({ text: text.slice(idx, nextCursor), match: true });
    cursor = nextCursor > idx ? nextCursor : idx + 1;
  }
  return segments;
}
