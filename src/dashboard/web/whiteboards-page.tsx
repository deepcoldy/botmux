import { useEffect, useMemo, useRef, useState } from 'react';
import { copyText } from './clipboard.js';
import { DropdownMenu, LoadingState, OverflowText } from './dashboard-components.js';
import { previewMarkdownHtml } from './preview-markdown.js';
import { mountReactPage, type PageDisposer } from './react-mount.js';
import { useDashboardLocale, useT } from './react-hooks.js';
import { toast } from './toast.js';
import {
  buildWhiteboardSessionHref,
  findWhiteboardRowSnippet,
  getWhiteboardLocalCopy,
  splitHighlightSegments,
  type WhiteboardLocalCopy,
} from './whiteboards-helpers.js';

export interface WhiteboardRow {
  id: string;
  title: string;
  scope: string;
  larkAppId?: string;
  chatId?: string;
  workingDir?: string;
  createdFromSessionId?: string;
  updatedAt: string;
  path: string;
  preview: string;
  searchText?: string;
  logCount: number;
}

export interface WhiteboardFilterOptions {
  query?: string;
  scope?: string;
  group?: string;
}

export type WhiteboardTranslator = (key: string, params?: Record<string, string | number>) => string;
type BoardViewMode = 'preview' | 'raw';

interface GroupRow { chatId?: string; name?: string }
interface SelectedBoard { id: string; content: string; row?: WhiteboardRow; createdFromSessionId?: string }
type GroupNameMap = Map<string, string>;

const FILTER_ALL = '__all__';
const LOCAL_GROUP_KEY = '__local__';

export function formatWhiteboardRelTime(ts: string, tr: WhiteboardTranslator, now = Date.now()): string {
  const t = Date.parse(ts);
  if (!t) return ts || '-';
  const sec = Math.max(0, Math.floor((now - t) / 1000));
  if (sec < 60) return tr('whiteboard.relSeconds', { count: sec });
  const min = Math.floor(sec / 60);
  if (min < 60) return tr('whiteboard.relMinutes', { count: min });
  const h = Math.floor(min / 60);
  if (h < 24) return tr('whiteboard.relHours', { count: h });
  return tr('whiteboard.relDays', { count: Math.floor(h / 24) });
}

export function whiteboardGroupKey(r: Pick<WhiteboardRow, 'chatId'>): string {
  return r.chatId?.trim() || LOCAL_GROUP_KEY;
}

export function whiteboardGroupLabel(chatId: string, names: GroupNameMap, localLabel: string): string {
  if (chatId === LOCAL_GROUP_KEY) return localLabel;
  const name = names.get(chatId);
  return name && name !== chatId ? `${name} (${chatId})` : chatId;
}

export function filterWhiteboards(
  rows: readonly WhiteboardRow[],
  names: GroupNameMap,
  filters: WhiteboardFilterOptions,
  localLabel: string,
  loadedContents?: ReadonlyMap<string, string>,
): WhiteboardRow[] {
  const query = (filters.query ?? '').trim().toLowerCase();
  const scope = filters.scope && filters.scope !== FILTER_ALL ? filters.scope : '';
  const group = filters.group && filters.group !== FILTER_ALL ? filters.group : '';
  return rows.filter(row => {
    if (scope && row.scope !== scope) return false;
    const gKey = whiteboardGroupKey(row);
    if (group && gKey !== group) return false;
    if (!query) return true;
    const gLabel = whiteboardGroupLabel(gKey, names, localLabel);
    const haystack = [
      row.title,
      row.id,
      row.scope,
      row.workingDir,
      row.chatId,
      row.createdFromSessionId,
      row.preview,
      row.searchText,
      loadedContents?.get(row.id),
      gLabel,
    ].filter(Boolean).join('\n').toLowerCase();
    return haystack.includes(query);
  });
}

function groupedRows(
  rows: readonly WhiteboardRow[],
  names: GroupNameMap,
  localLabel: string,
): Array<{ chatId: string; label: string; rows: WhiteboardRow[] }> {
  const map = new Map<string, WhiteboardRow[]>();
  for (const r of rows) {
    const key = whiteboardGroupKey(r);
    const list = map.get(key) ?? [];
    list.push(r);
    map.set(key, list);
  }
  return [...map.entries()]
    .map(([chatId, list]) => ({
      chatId,
      label: whiteboardGroupLabel(chatId, names, localLabel),
      rows: [...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

function selectedIdFromHash(): string {
  return decodeURIComponent((location.hash.match(/^#\/whiteboards\/([^/]+)/)?.[1] ?? '').trim());
}

async function loadSelectedBoard(id: string, rows: WhiteboardRow[]): Promise<SelectedBoard> {
  const sr = await fetch(`/api/whiteboards/${encodeURIComponent(id)}`);
  const sb = await sr.json().catch(() => ({}));
  if (!sr.ok || typeof sb?.content !== 'string' || (sb.id != null && sb.id !== id)) {
    throw new Error('whiteboard_unavailable');
  }
  const row = rows.find(r => r.id === id);
  const createdFromSessionId = typeof sb?.createdFromSessionId === 'string' && sb.createdFromSessionId.trim()
    ? sb.createdFromSessionId.trim()
    : typeof sb?.meta?.createdFromSessionId === 'string' && sb.meta.createdFromSessionId.trim()
      ? sb.meta.createdFromSessionId.trim()
      : row?.createdFromSessionId;
  return { id, content: sb.content, row, createdFromSessionId };
}

async function loadGroupNames(res: Response | null): Promise<GroupNameMap> {
  const map = new Map<string, string>();
  if (!res?.ok) return map;
  const body = await res.json().catch(() => ({}));
  const chats: GroupRow[] = Array.isArray(body.chats) ? body.chats : [];
  for (const c of chats) {
    if (c.chatId) map.set(String(c.chatId), String(c.name || c.chatId));
  }
  return map;
}

function BoardItem(props: {
  row: WhiteboardRow;
  active: boolean;
  searchQuery: string;
  loadedContent?: string;
  copy: WhiteboardLocalCopy;
  tr: WhiteboardTranslator;
  onSelect(id: string): void;
}) {
  const { row: r, tr, copy } = props;
  const title = r.title || r.id;
  const snippet = props.searchQuery.trim()
    ? findWhiteboardRowSnippet(r, props.searchQuery, props.loadedContent)
    : null;
  return (
    <a
      className={`wb-item${props.active ? ' active' : ''}`}
      data-whiteboard-id={r.id}
      href={`#/whiteboards/${encodeURIComponent(r.id)}`}
      onClick={ev => {
        ev.preventDefault();
        props.onSelect(r.id);
      }}
    >
      <div className="wb-item-head">
        <div className="wb-item-main">
          <strong>
            <OverflowText text={title} textClassName="wb-title-scroll" />
          </strong>
          <span className="wb-id-text" title={r.id}>{r.id}</span>
        </div>
      </div>
      {snippet ? (
        <div
          data-wb-match-snippet
          style={{
            fontSize: '11px',
            lineHeight: 1.4,
            color: 'var(--muted)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          <span style={{ fontWeight: 650, marginRight: '4px' }}>{copy.bodyMatchLabel}:</span>
          {splitHighlightSegments(snippet, props.searchQuery).map((seg, idx) => (
            seg.match ? (
              <mark
                key={idx}
                style={{
                  background: 'color-mix(in srgb, var(--accent) 20%, transparent)',
                  color: 'inherit',
                  borderRadius: '3px',
                  padding: '0 2px',
                }}
              >
                {seg.text}
              </mark>
            ) : (
              <span key={idx}>{seg.text}</span>
            )
          ))}
        </div>
      ) : null}
      <div className="wb-item-foot">
        <div className="wb-item-meta">
          <span>{formatWhiteboardRelTime(r.updatedAt, tr)}</span>
          <span>·</span>
          <span>{tr('whiteboard.logCount', { count: r.logCount })}</span>
        </div>
        <span className="wb-scope" title={r.scope}>{r.scope}</span>
      </div>
    </a>
  );
}

function MetaCard(props: { label: string; value: string }) {
  const value = props.value || '-';
  return (
    <div className="wb-meta-card" title={value}>
      <span>{props.label}</span>
      <strong>{value}</strong>
    </div>
  );
}

function Detail(props: {
  selected?: SelectedBoard;
  groupNames: GroupNameMap;
  viewMode: BoardViewMode;
  copy: WhiteboardLocalCopy;
  tr: WhiteboardTranslator;
  onViewMode(mode: BoardViewMode): void;
  onDelete(): void;
}) {
  const { selected, tr, viewMode, copy } = props;
  const renderedHtml = useMemo(
    () => (selected?.content ? previewMarkdownHtml(selected.content) : ''),
    [selected?.content],
  );

  if (!selected) return <p className="empty">{tr('whiteboard.selectPrompt')}</p>;

  const selectedRow = selected.row;
  const localLabel = tr('whiteboard.localGroup');
  const selectedChat = selectedRow?.chatId
    ? whiteboardGroupLabel(selectedRow.chatId, props.groupNames, localLabel)
    : localLabel;
  const selectedTitle = selectedRow?.title || selected.id;
  const hasContent = selected.content.length > 0;
  const sourceSessionId = (selected.createdFromSessionId ?? selectedRow?.createdFromSessionId ?? '').trim();
  const sourceSessionHref = buildWhiteboardSessionHref(sourceSessionId);

  async function handleCopy(anchor: HTMLButtonElement): Promise<void> {
    if (!selected?.content) return;
    const ok = await copyText(selected.content, tr('whiteboard.copyPrompt'), anchor);
    toast(tr(ok ? 'whiteboard.copySuccess' : 'whiteboard.copyFailed'), { kind: ok ? 'success' : 'error' });
  }

  return (
    <>
      <div className="wb-detail-head">
        <div className="wb-detail-title">
          <p className="eyebrow">{tr('whiteboard.eyebrow')}</p>
          <h2 title={selectedTitle}>{selectedTitle}</h2>
          <code title={selected.id}>{selected.id}</code>
        </div>
        <button type="button" className="danger" data-delete-whiteboard onClick={props.onDelete}>
          {tr('whiteboard.delete')}
        </button>
      </div>
      <div className="wb-meta-grid">
        <MetaCard label={tr('whiteboard.metaGroup')} value={selectedChat} />
        <MetaCard label={tr('whiteboard.metaScope')} value={selectedRow?.scope ?? '-'} />
        <MetaCard
          label={tr('whiteboard.metaUpdated')}
          value={selectedRow?.updatedAt ? formatWhiteboardRelTime(selectedRow.updatedAt, tr) : '-'}
        />
        <MetaCard label={tr('whiteboard.metaWorkingDir')} value={selectedRow?.workingDir ?? '-'} />
        {sourceSessionHref ? (
          <div className="wb-meta-card" title={sourceSessionId} style={{ gridColumn: '1 / -1' }}>
            <span>{copy.sourceSession}</span>
            <a
              data-wb-session-link
              href={sourceSessionHref}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                minWidth: 0,
                color: 'var(--accent-strong, var(--accent))',
                fontSize: '12.5px',
                fontWeight: 680,
                textDecoration: 'none',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              <span>{copy.openSession}</span>
              <code style={{ fontFamily: 'var(--mono)', fontSize: '11.5px', opacity: 0.85 }}>{sourceSessionId}</code>
            </a>
          </div>
        ) : null}
      </div>
      <details className="wb-admin-info">
        <summary>{tr('whiteboard.adminInfo')}</summary>
        <code>{selectedRow?.path ?? ''}</code>
      </details>
      <section className="wb-board-panel">
        <div className="wb-board-panel-head">
          <strong>board.md</strong>
          <div className="wb-board-panel-actions">
            <div className="wb-view-toggle" role="group" aria-label={tr('whiteboard.viewModeAria')}>
              <button
                type="button"
                className={viewMode === 'preview' ? 'active' : undefined}
                aria-pressed={viewMode === 'preview'}
                data-wb-view="preview"
                onClick={() => props.onViewMode('preview')}
              >
                {tr('whiteboard.viewPreview')}
              </button>
              <button
                type="button"
                className={viewMode === 'raw' ? 'active' : undefined}
                aria-pressed={viewMode === 'raw'}
                data-wb-view="raw"
                onClick={() => props.onViewMode('raw')}
              >
                {tr('whiteboard.viewRaw')}
              </button>
            </div>
            <button
              type="button"
              className="wb-copy-btn"
              data-wb-copy
              disabled={!hasContent}
              onClick={ev => { void handleCopy(ev.currentTarget); }}
            >
              {tr('whiteboard.copyMarkdown')}
            </button>
          </div>
        </div>
        {!hasContent ? (
          <pre className="wb-board-raw wb-board-empty">{tr('whiteboard.emptyContent')}</pre>
        ) : viewMode === 'preview' ? (
          <div
            className="wb-markdown-body"
            data-wb-markdown-preview
            dangerouslySetInnerHTML={{ __html: renderedHtml }}
          />
        ) : (
          <pre className="wb-board-raw" data-wb-markdown-raw>{selected.content}</pre>
        )}
      </section>
    </>
  );
}

function DeleteModal(props: {
  selected: SelectedBoard;
  deleting: boolean;
  tr: WhiteboardTranslator;
  onCancel(): void;
  onConfirm(): void;
}) {
  const { tr } = props;
  const title = props.selected.row?.title || props.selected.id;
  return (
    <div
      className="wb-delete-backdrop"
      data-delete-modal
      onClick={ev => { if (ev.target === ev.currentTarget) props.onCancel(); }}
    >
      <div className="wb-delete-dialog" role="dialog" aria-modal="true" aria-labelledby="wb-delete-title">
        <div className="wb-delete-body">
          <div className="wb-delete-mark" aria-hidden="true">!</div>
          <div>
            <h3 id="wb-delete-title">{tr('whiteboard.deleteTitle')}</h3>
            <p>{tr('whiteboard.deleteConfirm', { title, id: props.selected.id })}</p>
          </div>
        </div>
        <div className="actions wb-delete-actions">
          <button type="button" data-delete-cancel onClick={props.onCancel} disabled={props.deleting}>
            {tr('whiteboard.deleteCancel')}
          </button>
          <button type="button" className="danger" data-delete-confirm onClick={props.onConfirm} disabled={props.deleting}>
            {props.deleting ? tr('whiteboard.deleting') : tr('whiteboard.deleteConfirmBtn')}
          </button>
        </div>
      </div>
    </div>
  );
}

export function WhiteboardsPage() {
  const tr = useT();
  // tr 是模块级稳定函数，切换语言后引用不变；memo 必须显式依赖 locale 才会重算文案。
  const locale = useDashboardLocale();
  const copy = useMemo(() => getWhiteboardLocalCopy(locale), [locale]);
  const mountedRef = useRef(false);
  const loadSeqRef = useRef(0);
  const selectionSeqRef = useRef(0);
  const [enabled, setEnabled] = useState(false);
  const [rows, setRows] = useState<WhiteboardRow[]>([]);
  const [groupNames, setGroupNames] = useState<GroupNameMap>(() => new Map());
  const [loadedContents, setLoadedContents] = useState<Map<string, string>>(() => new Map());
  const [selected, setSelected] = useState<SelectedBoard | undefined>();
  const [selection, setSelection] = useState<{ id: string; loading: boolean } | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SelectedBoard | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [scopeFilter, setScopeFilter] = useState(FILTER_ALL);
  const [groupFilter, setGroupFilter] = useState(FILTER_ALL);
  const [viewMode, setViewMode] = useState<BoardViewMode>('preview');

  const localGroupLabel = tr('whiteboard.localGroup');

  const scopeOptions = useMemo(() => {
    const scopes = [...new Set(rows.map(r => r.scope).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    return [
      { value: FILTER_ALL, label: tr('whiteboard.allScopes') },
      ...scopes.map(scope => ({ value: scope, label: scope })),
    ];
  }, [rows, tr, locale]);

  const groupOptions = useMemo(() => {
    const keys = [...new Set(rows.map(whiteboardGroupKey))];
    const labeled = keys
      .map(key => ({ value: key, label: whiteboardGroupLabel(key, groupNames, localGroupLabel) }))
      .sort((a, b) => a.label.localeCompare(b.label));
    return [
      { value: FILTER_ALL, label: tr('whiteboard.allGroups') },
      ...labeled,
    ];
  }, [rows, groupNames, localGroupLabel, tr]);

  const filteredRows = useMemo(
    () => filterWhiteboards(
      rows,
      groupNames,
      { query: searchQuery, scope: scopeFilter, group: groupFilter },
      localGroupLabel,
      loadedContents,
    ),
    [rows, groupNames, searchQuery, scopeFilter, groupFilter, localGroupLabel, loadedContents],
  );

  const groups = useMemo(
    () => groupedRows(filteredRows, groupNames, localGroupLabel),
    [filteredRows, groupNames, localGroupLabel],
  );

  const hasActiveFilter = searchQuery.trim().length > 0 || scopeFilter !== FILTER_ALL || groupFilter !== FILTER_ALL;

  function resetFilters(): void {
    setSearchQuery('');
    setScopeFilter(FILTER_ALL);
    setGroupFilter(FILTER_ALL);
  }

  function rememberLoadedContent(id: string, content: string): void {
    setLoadedContents(prev => {
      if (prev.get(id) === content) return prev;
      const next = new Map(prev);
      next.set(id, content);
      return next;
    });
  }

  async function selectBoard(id: string, knownRows = rows, opts?: { preserveCurrent?: boolean }): Promise<void> {
    const seq = ++selectionSeqRef.current;
    if (!opts?.preserveCurrent) {
      setSelected(undefined);
      setSelection({ id, loading: true });
      window.history.replaceState(null, '', `#/whiteboards/${encodeURIComponent(id)}`);
    }
    try {
      const next = await loadSelectedBoard(id, knownRows);
      if (mountedRef.current && selectionSeqRef.current === seq) {
        setSelected(next);
        setSelection(null);
        rememberLoadedContent(id, next.content);
      }
    } catch {
      if (mountedRef.current && selectionSeqRef.current === seq) {
        if (opts?.preserveCurrent) throw new Error('whiteboard_unavailable');
        setSelection({ id, loading: false });
      }
    }
  }

  async function loadBoards(opts?: { initial?: boolean; targetSelectedId?: string }): Promise<void> {
    const seq = ++loadSeqRef.current;
    const isInitial = opts?.initial === true;
    if (isInitial) {
      setLoading(true);
    } else {
      setRefreshing(true);
      setRefreshError(null);
    }
    try {
      const [whiteboardsRes, groupsRes] = await Promise.all([
        fetch('/api/whiteboards'),
        fetch('/api/groups').catch(() => null),
      ]);
      const body = await whiteboardsRes.json().catch(() => ({}));
      if (!whiteboardsRes.ok) throw new Error(body?.error ?? `HTTP ${whiteboardsRes.status}`);
      const nextGroupNames = await loadGroupNames(groupsRes);
      const nextRows: WhiteboardRow[] = Array.isArray(body.whiteboards) ? body.whiteboards : [];
      if (!mountedRef.current || loadSeqRef.current !== seq) return;
      setEnabled(body.enabled === true);
      setRows(nextRows);
      setGroupNames(nextGroupNames);
      setError(null);
      setRefreshError(null);
      const activeId = opts?.targetSelectedId ?? selection?.id ?? selected?.id;
      if (activeId) {
        if (isInitial) {
          void selectBoard(activeId, nextRows);
        } else if (nextRows.some(r => r.id === activeId)) {
          try {
            await selectBoard(activeId, nextRows, { preserveCurrent: Boolean(selected && selected.id === activeId) });
          } catch (detailErr) {
            if (mountedRef.current && loadSeqRef.current === seq) {
              const detailMsg = detailErr instanceof Error ? detailErr.message : String(detailErr);
              const errText = copy.refreshFailed(detailMsg);
              setRefreshError(errText);
              toast(errText, { kind: 'error' });
            }
          }
        } else {
          setSelected(undefined);
          setSelection(null);
          window.history.replaceState(null, '', '#/whiteboards');
        }
      }
    } catch (err) {
      if (!mountedRef.current || loadSeqRef.current !== seq) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (isInitial || error !== null) {
        setError(msg);
      } else {
        const errText = copy.refreshFailed(msg);
        setRefreshError(errText);
        toast(errText, { kind: 'error' });
      }
    } finally {
      if (mountedRef.current && loadSeqRef.current === seq) {
        if (isInitial) setLoading(false);
        else setRefreshing(false);
      }
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    const initialSelectedId = selectedIdFromHash();
    void loadBoards({ initial: true, targetSelectedId: initialSelectedId });
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
      selectionSeqRef.current += 1;
    };
  }, []);

  async function deleteBoard(): Promise<void> {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const r = await fetch(`/api/whiteboards/${encodeURIComponent(deleteTarget.id)}`, { method: 'DELETE' });
      const body = await r.json().catch(() => ({}));
      if (!r.ok || body.ok === false) throw new Error(body?.error ?? `HTTP ${r.status}`);
      if (!mountedRef.current) return;
      setRows(cur => cur.filter(r => r.id !== deleteTarget.id));
      setLoadedContents(prev => {
        if (!prev.has(deleteTarget.id)) return prev;
        const next = new Map(prev);
        next.delete(deleteTarget.id);
        return next;
      });
      if (selected?.id === deleteTarget.id) {
        setSelected(undefined);
        window.history.replaceState(null, '', '#/whiteboards');
      }
      setDeleteTarget(null);
    } catch (err) {
      if (mountedRef.current) {
        toast(tr('whiteboard.deleteFailed', { error: err instanceof Error ? err.message : String(err) }), { kind: 'error' });
      }
    } finally {
      if (mountedRef.current) setDeleting(false);
    }
  }

  const disabledNotice = tr('whiteboard.disabledNotice');
  const heading = (showDisabledNotice = false) => (
    <div className="page-heading">
      <div>
        <p className="eyebrow">{tr('nav.whiteboards')}</p>
        <h1>{tr('nav.whiteboards')}</h1>
        {showDisabledNotice ? (
          <span className="wb-disabled-pill" title={disabledNotice} aria-label={disabledNotice}>
            {disabledNotice}
          </span>
        ) : null}
      </div>
    </div>
  );

  if (error) {
    return (
      <section className="page whiteboards-page">
        {heading()}
        <div style={{ display: 'grid', gap: '10px', justifyItems: 'start' }}>
          <p className="hint-warn">{tr('whiteboard.loadFailed', { error })}</p>
          <button
            type="button"
            className="wb-copy-btn"
            data-wb-refresh
            disabled={refreshing}
            aria-busy={refreshing}
            aria-label={copy.refreshAria}
            onClick={() => void loadBoards({ initial: true, targetSelectedId: selectedIdFromHash() })}
          >
            {refreshing ? copy.refreshing : copy.refresh}
          </button>
        </div>
      </section>
    );
  }

  if (loading) {
    return (
      <section className="page whiteboards-page" data-whiteboards-host>
        {heading()}
        <LoadingState label={tr('common.loading')} />
      </section>
    );
  }

  return (
    <section className="page whiteboards-page">
      {heading(!enabled)}
      <div className="wb-split">
        <section className="overview-block wb-list-block">
          <div className="wb-list-panel">
            <div className="wb-list-filters">
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '8px',
                }}
              >
                <span
                  data-wb-result-count
                  style={{ color: 'var(--muted)', fontSize: '11.5px', fontWeight: 600 }}
                >
                  {hasActiveFilter
                    ? copy.filteredCount(filteredRows.length, rows.length)
                    : copy.listCount(rows.length)}
                </span>
                <button
                  type="button"
                  className="wb-filter-reset"
                  data-wb-refresh
                  disabled={refreshing}
                  aria-busy={refreshing}
                  aria-label={copy.refreshAria}
                  onClick={() => void loadBoards()}
                >
                  {refreshing ? copy.refreshing : copy.refresh}
                </button>
              </div>
              {refreshError ? (
                <p className="hint-warn" data-wb-refresh-error role="alert">
                  {refreshError}
                </p>
              ) : null}
              {rows.length > 0 ? (
                <>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
                    <input
                      type="search"
                      className="wb-search-input"
                      data-wb-search
                      value={searchQuery}
                      placeholder={copy.searchPlaceholder}
                      aria-label={tr('whiteboard.searchAria')}
                      style={{ flex: '1 1 auto' }}
                      onChange={ev => setSearchQuery(ev.currentTarget.value)}
                      onKeyDown={ev => {
                        if (ev.key === 'Escape' && searchQuery) setSearchQuery('');
                      }}
                    />
                    {searchQuery.length > 0 ? (
                      <button
                        type="button"
                        className="wb-filter-reset"
                        data-wb-search-clear
                        aria-label={copy.clearSearch}
                        title={copy.clearSearch}
                        onClick={() => setSearchQuery('')}
                      >
                        ×
                      </button>
                    ) : null}
                  </div>
                  <div className="wb-filter-row">
                    <DropdownMenu<string>
                      className="wb-filter-dropdown"
                      ariaLabel={tr('whiteboard.filterScopeAria')}
                      label={scopeOptions.find(o => o.value === scopeFilter)?.label ?? tr('whiteboard.allScopes')}
                      value={scopeFilter}
                      options={scopeOptions}
                      onChange={setScopeFilter}
                    />
                    <DropdownMenu<string>
                      className="wb-filter-dropdown"
                      ariaLabel={tr('whiteboard.filterGroupAria')}
                      label={groupOptions.find(o => o.value === groupFilter)?.label ?? tr('whiteboard.allGroups')}
                      value={groupFilter}
                      options={groupOptions}
                      onChange={setGroupFilter}
                      searchable
                      searchPlaceholder={tr('whiteboard.searchGroupPlaceholder')}
                    />
                  </div>
                  {hasActiveFilter ? (
                    <div className="wb-filter-meta">
                      <span>{tr('whiteboard.filterSummary', { shown: filteredRows.length, total: rows.length })}</span>
                      <button type="button" className="wb-filter-reset" data-wb-reset-filters onClick={resetFilters}>
                        {copy.clearFilters}
                      </button>
                    </div>
                  ) : null}
                </>
              ) : null}
            </div>
            {rows.length === 0 ? (
              <p className="empty wb-empty">{tr('whiteboard.emptyList')}</p>
            ) : groups.length === 0 ? (
              <div className="wb-empty-filtered" data-wb-empty-filtered>
                <p className="empty wb-empty">{copy.filterEmptyHint}</p>
                <button type="button" className="wb-filter-reset" data-wb-empty-reset onClick={resetFilters}>
                  {copy.clearFilters}
                </button>
              </div>
            ) : groups.map(g => (
              <details className="wb-group" open key={g.chatId}>
                <summary>
                  <span className="wb-group-title">
                    <OverflowText text={g.label} textClassName="wb-group-title-scroll" />
                  </span>
                  <small>{g.rows.length}</small>
                </summary>
                <div className="wb-group-items">
                  {g.rows.map(r => (
                    <BoardItem
                      key={r.id}
                      row={r}
                      active={(selection?.id ?? selected?.id) === r.id}
                      searchQuery={searchQuery}
                      loadedContent={loadedContents.get(r.id)}
                      copy={copy}
                      tr={tr}
                      onSelect={id => void selectBoard(id)}
                    />
                  ))}
                </div>
              </details>
            ))}
          </div>
        </section>
        <section className="overview-block wb-detail-block">
          <div className="wb-detail-panel" id="whiteboard-detail">
            {selection ? selection.loading ? <LoadingState label={tr('common.loading')} /> : (
              <div className="wb-detail-error" role="alert">
                <p>{tr('whiteboard.detailUnreadable', { title: rows.find(row => row.id === selection.id)?.title || selection.id })}</p>
                <button type="button" onClick={() => void selectBoard(selection.id)}>{tr('whiteboard.retryDetail')}</button>
              </div>
            ) : (
              <Detail
                selected={selected}
                groupNames={groupNames}
                viewMode={viewMode}
                copy={copy}
                tr={tr}
                onViewMode={setViewMode}
                onDelete={() => { if (selected) setDeleteTarget(selected); }}
              />
            )}
          </div>
        </section>
      </div>
      {deleteTarget ? (
        <DeleteModal
          selected={deleteTarget}
          deleting={deleting}
          tr={tr}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={() => void deleteBoard()}
        />
      ) : null}
    </section>
  );
}

export function renderWhiteboardsPage(root: HTMLElement): PageDisposer {
  return mountReactPage(root, <WhiteboardsPage />);
}
