import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { formatSessionTime } from '../src/dashboard/web/sessions.js';
import { SessionsTableBase, compareRows } from '../src/dashboard/web/sessions-page.js';
import { t } from '../src/dashboard/web/ui.js';

function renderTable(rows: Array<Record<string, unknown>>): string {
  return renderToStaticMarkup(createElement(SessionsTableBase, {
    rows,
    limit: 50,
    onShowMore: () => {},
    selected: new Set<string>(),
    hidden: false,
    sortKey: 'lastMessageAt',
    sortDir: 'desc',
    selectAllChecked: false,
    selectAllIndeterminate: false,
    selectAllDisabled: false,
    hiddenColumns: new Set<string>(),
    onToggleColumn: () => {},
    onResetColumns: () => {},
    onOpen: () => {},
    onSelect: () => {},
    onSelectAll: () => {},
    onSort: () => {},
  }));
}

function cellContent(html: string, label: string): string {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = html.match(new RegExp(`<td data-label="${escaped}"[^>]*>([\\s\\S]*?)</td>`));
  return match?.[1] ?? '<missing>';
}

describe('formatSessionTime (browser-local minute precision)', () => {
  it('formats local wall-clock components and truncates seconds', () => {
    // 用本地分量构造，期望也按本地分量写出：任何 TZ 下结果都相同。
    const ms = new Date(2026, 11, 11, 8, 17, 45, 0).getTime();
    expect(formatSessionTime(ms)).toBe('2026-12-11 08:17');
  });

  it('renders the same local wall time for a fixed UTC instant as the platform Date', () => {
    const ms = Date.UTC(2026, 11, 11, 0, 17, 45);
    const d = new Date(ms);
    const pad = (part: number) => String(part).padStart(2, '0');
    const expected = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    expect(formatSessionTime(ms)).toBe(expected);
  });

  it('accepts numeric strings and ISO strings', () => {
    const ms = new Date(2026, 11, 11, 8, 17, 0).getTime();
    expect(formatSessionTime(String(ms))).toBe('2026-12-11 08:17');
    expect(formatSessionTime('2026-12-11T08:17:30')).toBe('2026-12-11 08:17');
  });

  it.each([null, undefined, '', 'not-a-date', 0, -1, '   '])('shows - for invalid/empty value %p', value => {
    expect(formatSessionTime(value as number | string | null | undefined)).toBe('-');
  });
});

describe('SessionsTableBase local-time columns', () => {
  it('adds both column headers alongside the relative-time columns', () => {
    const html = renderTable([{ sessionId: 's1', spawnedAt: 1, lastMessageAt: 2 }]);
    expect(html).toContain(t('sessions.created'));
    expect(html).toContain(t('sessions.createdTime'));
    expect(html).toContain(t('sessions.last'));
    expect(html).toContain(t('sessions.lastActivityTime'));
  });

  it('renders exact local times for spawnedAt and latest activity', () => {
    const spawned = new Date(2026, 11, 11, 8, 7, 0).getTime();
    const activity = new Date(2026, 11, 11, 8, 25, 0).getTime();
    const html = renderTable([
      { sessionId: 's1', spawnedAt: spawned, lastActivityAt: activity, lastMessageAt: activity - 60_000 },
    ]);
    expect(cellContent(html, t('sessions.createdTime'))).toContain('2026-12-11 08:07');
    expect(cellContent(html, t('sessions.lastActivityTime'))).toContain('2026-12-11 08:25');
    expect(html).toContain('<time class="session-table-time">2026-12-11 08:07</time>');
  });

  it('falls back to - when a row has no usable timestamps', () => {
    const html = renderTable([{ sessionId: 's-empty' }]);
    expect(cellContent(html, t('sessions.createdTime'))).toContain('>-</time>');
    expect(cellContent(html, t('sessions.lastActivityTime'))).toContain('>-</time>');
  });

  it('does not render hidden local-time columns', () => {
    const shown = renderTable([{ sessionId: 's1', spawnedAt: 1 }]);
    const hidden = renderToStaticMarkup(createElement(SessionsTableBase, {
      rows: [{ sessionId: 's1', spawnedAt: 1 }],
      limit: 50,
      onShowMore: () => {},
      selected: new Set<string>(),
      hidden: false,
      sortKey: 'spawnedAtLocal',
      sortDir: 'desc',
      selectAllChecked: false,
      selectAllIndeterminate: false,
      selectAllDisabled: false,
      hiddenColumns: new Set(['spawnedAtLocal', 'lastActivityAtLocal']),
      onToggleColumn: () => {},
      onResetColumns: () => {},
      onOpen: () => {},
      onSelect: () => {},
      onSelectAll: () => {},
      onSort: () => {},
    }));
    // 显隐菜单仍列出所有列；隐藏只影响表头与单元格，因此按 data-label 精确断言单元格缺席。
    expect(cellContent(shown, t('sessions.createdTime'))).not.toBe('<missing>');
    expect(cellContent(hidden, t('sessions.createdTime'))).toBe('<missing>');
    expect(cellContent(hidden, t('sessions.lastActivityTime'))).toBe('<missing>');
  });
});

describe('compareRows local-time sort keys', () => {
  it('orders spawnedAtLocal by spawnedAt epoch in both directions', () => {
    const older = { sessionId: 'a', spawnedAt: 1000 };
    const newer = { sessionId: 'b', spawnedAt: 2000 };
    expect(compareRows(older, newer, 'spawnedAtLocal', 'asc')).toBeLessThan(0);
    expect(compareRows(older, newer, 'spawnedAtLocal', 'desc')).toBeGreaterThan(0);
  });

  it('parses ISO/string spawnedAt for sorting', () => {
    const older = { sessionId: 'a', spawnedAt: '2026-12-11T08:00:00' };
    const newer = { sessionId: 'b', spawnedAt: '2026-12-11T09:00:00' };
    expect(compareRows(older, newer, 'spawnedAtLocal', 'asc')).toBeLessThan(0);
  });

  it('orders lastActivityAtLocal by the max of lastActivityAt and lastMessageAt', () => {
    const viaActivity = { sessionId: 'a', lastActivityAt: 5000, lastMessageAt: 1000 };
    const viaMessage = { sessionId: 'b', lastActivityAt: 1000, lastMessageAt: 9000 };
    expect(compareRows(viaActivity, viaMessage, 'lastActivityAtLocal', 'asc')).toBeLessThan(0);
    expect(compareRows(viaActivity, viaMessage, 'lastActivityAtLocal', 'desc')).toBeGreaterThan(0);
  });

  it('treats missing timestamps as the oldest sort value', () => {
    const missing = { sessionId: 'a' };
    const present = { sessionId: 'b', lastActivityAt: 1000 };
    expect(compareRows(missing, present, 'lastActivityAtLocal', 'asc')).toBeLessThan(0);
  });
});
