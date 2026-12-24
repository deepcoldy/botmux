import { useEffect, useMemo, useRef, useState } from 'react';
import { copyText } from './clipboard.js';
import { DropdownMenu, LoadingState, OverflowText } from './dashboard-components.js';
import { previewMarkdownHtml } from './preview-markdown.js';
import { mountReactPage, type PageDisposer } from './react-mount.js';
import { useDashboardLocale, useT } from './react-hooks.js';
import { toast } from './toast.js';

export interface WhiteboardRow {
  id: string;
  title: string;
  scope: string;
  larkAppId?: string;
  chatId?: string;
  workingDir?: string;
  updatedAt: string;
  path: string;
  preview: string;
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
interface SelectedBoard { id: string; content: string; row?: WhiteboardRow }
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
      row.preview,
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
  return { id, content: sb.content, row: rows.find(r => r.id === id) };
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
  tr: WhiteboardTranslator;
  onSelect(id: string): void;
}) {
  const { row: r, tr } = props;
  const title = r.title || r.id;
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
  tr: WhiteboardTranslator;
  onViewMode(mode: BoardViewMode): void;
  onDelete(): void;
}) {
  const { selected, tr, viewMode } = props;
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
  const mountedRef = useRef(false);
  const selectionSeqRef = useRef(0);
  const [enabled, setEnabled] = useState(false);
  const [rows, setRows] = useState<WhiteboardRow[]>([]);
  const [groupNames, setGroupNames] = useState<GroupNameMap>(() => new Map());
  const [selected, setSelected] = useState<SelectedBoard | undefined>();
  const [selection, setSelection] = useState<{ id: string; loading: boolean } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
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
    () => filterWhiteboards(rows, groupNames, { query: searchQuery, scope: scopeFilter, group: groupFilter }, localGroupLabel),
    [rows, groupNames, searchQuery, scopeFilter, groupFilter, localGroupLabel],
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

  useEffect(() => {
    mountedRef.current = true;
    const initialSelectedId = selectedIdFromHash();

    async function load(): Promise<void> {
      setLoading(true);
      try {
        const [whiteboardsRes, groupsRes] = await Promise.all([
          fetch('/api/whiteboards'),
          fetch('/api/groups').catch(() => null),
        ]);
        const body = await whiteboardsRes.json().catch(() => ({}));
        if (!whiteboardsRes.ok) throw new Error(body?.error ?? `HTTP ${whiteboardsRes.status}`);
        const nextGroupNames = await loadGroupNames(groupsRes);
        const nextRows: WhiteboardRow[] = Array.isArray(body.whiteboards) ? body.whiteboards : [];
        if (!mountedRef.current) return;
        setEnabled(body.enabled === true);
        setRows(nextRows);
        setGroupNames(nextGroupNames);
        if (initialSelectedId) void selectBoard(initialSelectedId, nextRows);
        setError(null);
      } catch (err) {
        if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (mountedRef.current) setLoading(false);
      }
    }

    void load();
    return () => {
      mountedRef.current = false;
      selectionSeqRef.current += 1;
    };
  }, []);

  async function selectBoard(id: string, knownRows = rows): Promise<void> {
    const seq = ++selectionSeqRef.current;
    setSelected(undefined);
    setSelection({ id, loading: true });
    window.history.replaceState(null, '', `#/whiteboards/${encodeURIComponent(id)}`);
    try {
      const next = await loadSelectedBoard(id, knownRows);
      if (mountedRef.current && selectionSeqRef.current === seq) {
        setSelected(next);
        setSelection(null);
      }
    } catch {
      if (mountedRef.current && selectionSeqRef.current === seq) setSelection({ id, loading: false });
    }
  }

  async function deleteBoard(): Promise<void> {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const r = await fetch(`/api/whiteboards/${encodeURIComponent(deleteTarget.id)}`, { method: 'DELETE' });
      const body = await r.json().catch(() => ({}));
      if (!r.ok || body.ok === false) throw new Error(body?.error ?? `HTTP ${r.status}`);
      if (!mountedRef.current) return;
      setRows(cur => cur.filter(r => r.id !== deleteTarget.id));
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
        <p className="hint-warn">{tr('whiteboard.loadFailed', { error })}</p>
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
            {rows.length > 0 ? (
              <div className="wb-list-filters">
                <input
                  type="search"
                  className="wb-search-input"
                  data-wb-search
                  value={searchQuery}
                  placeholder={tr('whiteboard.searchPlaceholder')}
                  aria-label={tr('whiteboard.searchAria')}
                  onChange={ev => setSearchQuery(ev.currentTarget.value)}
                />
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
                      {tr('whiteboard.resetFilters')}
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}
            {rows.length === 0 ? (
              <p className="empty wb-empty">{tr('whiteboard.emptyList')}</p>
            ) : groups.length === 0 ? (
              <div className="wb-empty-filtered">
                <p className="empty wb-empty">{tr('whiteboard.filterEmpty')}</p>
                <button type="button" className="wb-filter-reset" onClick={resetFilters}>
                  {tr('whiteboard.resetFilters')}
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
