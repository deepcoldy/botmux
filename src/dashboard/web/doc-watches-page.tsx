import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { copyText } from './clipboard.js';
import { DropdownMenu, LoadingState, OverflowText, RefreshIconButton } from './dashboard-components.js';
import { confirm } from './confirm-modal.js';
import type { DashboardLocale } from './i18n.js';
import { mountReactPage, type PageDisposer } from './react-mount.js';
import { useDashboardLocale, useT } from './react-hooks.js';
import { toast } from './toast.js';
import {
  docWatchDiagnosticCopy,
  isAttentionDocWatch,
  resolveDocWatchDiagnosticText,
  sortDocWatchesForDisplay,
} from './doc-watches-helpers.js';
import {
  createDocWatch,
  deleteDocWatch,
  docWatchUrl,
  filterDocWatches,
  buildWatchModeOptions,
  isPollingMode,
  loadDocWatchResults,
  outcomeMeta,
  relTime,
  setDocWatchMode,
  watchModeErrorMessage,
  type DocWatchBotResult,
  type DocWatchMode,
  type DocWatchRow,
  type DocWatchTranslator,
} from './doc-watches.js';

interface BotRow { larkAppId: string; botName?: string | null }

const FILTER_ALL = '__all__';

export function docWatchModeOptions(tr: DocWatchTranslator): Array<{ value: DocWatchMode; label: string }> {
  return [
    { value: 'mention-only', label: tr('docWatches.modeMentionOnly') },
    { value: 'owner-mention', label: tr('docWatches.modeOwnerMention') },
    { value: 'all', label: tr('docWatches.modeAll') },
  ];
}

/** 判断一条订阅是不是文档原生 watch 会话（旧 `doc:<token>` 或新 `doc:<token>:watch`）。
 *  与后端 isDocNativeWatchSubscription 的 anchor 形状保持同构；UI 只需要 anchor。 */
function isDocNativeAnchor(row: DocWatchRow): boolean {
  return row.sessionAnchor === `doc:${row.fileToken}`
    || row.sessionAnchor === `doc:${row.fileToken}:watch`;
}

function OutcomeBadge(props: { row: DocWatchRow; tr: DocWatchTranslator }) {
  const meta = outcomeMeta(props.row.lastOutcome, props.tr);
  const title = props.row.lastError ? `${meta.hint}\n\n${props.row.lastError}` : meta.hint;
  return (
    <span className={`dw-outcome dw-outcome-${meta.kind}`} title={title}>
      {meta.label}
    </span>
  );
}

const COPY_FEEDBACK_MS = 1800;

function WatchCard(props: {
  row: DocWatchRow;
  botName: string;
  busy: boolean;
  locale: DashboardLocale;
  tr: DocWatchTranslator;
  onMode: (mode: DocWatchMode) => void;
  onDelete: () => void;
}) {
  const { row, tr, locale } = props;
  const [copied, setCopied] = useState(false);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 每行按自己的 owner / managedBy 能力禁用不可用模式（后端 PUT 同步硬拒）。
  const modeOptions = buildWatchModeOptions(tr, row);
  const href = docWatchUrl(row);
  const title = row.docTitle?.trim() || row.fileToken;
  const boundToRealChat = !!row.sessionAnchor && !isDocNativeAnchor(row);
  const autoCreatedTitle = tr('docWatches.autoCreatedTitleBase', {
    by: row.autoCreatedBy ? tr('docWatches.autoCreatedBy', { user: row.autoCreatedBy }) : '',
    at: row.autoCreatedAt ? tr('docWatches.autoCreatedAt', { time: relTime(row.autoCreatedAt, tr) }) : '',
  });
  const meta = outcomeMeta(row.lastOutcome, tr);
  const attention = isAttentionDocWatch(row);
  const diagnosticText = resolveDocWatchDiagnosticText(row, meta.hint);
  const hasRawError = Boolean(row.lastError?.trim());
  const isErrorTone = meta.kind === 'error' || hasRawError;
  const copyStrings = docWatchDiagnosticCopy(locale);

  const clearCopyTimer = useCallback(() => {
    if (copyTimerRef.current === null) return;
    const cancel = typeof window !== 'undefined' && typeof window.clearTimeout === 'function'
      ? window.clearTimeout.bind(window)
      : clearTimeout;
    cancel(copyTimerRef.current);
    copyTimerRef.current = null;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearCopyTimer();
    };
  }, [clearCopyTimer]);

  useEffect(() => {
    setCopied(false);
  }, [diagnosticText]);

  async function handleCopyDiagnostic(anchor: HTMLButtonElement | null): Promise<void> {
    if (!diagnosticText) return;
    const ok = await copyText(diagnosticText, copyStrings.copyPrompt, anchor);
    if (!mountedRef.current) return;
    if (!ok) {
      toast(copyStrings.copyFailed, { kind: 'error' });
      return;
    }
    setCopied(true);
    clearCopyTimer();
    const schedule = typeof window !== 'undefined' && typeof window.setTimeout === 'function'
      ? window.setTimeout.bind(window)
      : setTimeout;
    copyTimerRef.current = schedule(() => {
      copyTimerRef.current = null;
      if (mountedRef.current) setCopied(false);
    }, COPY_FEEDBACK_MS);
  }

  return (
    <div
      className="dw-card"
      data-doc-watch={row.fileToken}
      data-dw-attention={attention ? 'true' : undefined}
      style={attention
        ? {
            borderColor: isErrorTone
              ? 'color-mix(in srgb, var(--danger) 34%, var(--border-soft))'
              : 'color-mix(in srgb, var(--warning) 34%, var(--border-soft))',
          }
        : undefined}
    >
      <div className="dw-card-head">
        <span className="dw-title">
          {href
            ? <a href={href} target="_blank" rel="noreferrer">{title}</a>
            : <OverflowText text={title} />}
        </span>
        {row.autoCreated ? (
          <span className="dw-pill dw-pill-auto" title={autoCreatedTitle}>
            {tr('docWatches.autoCreated')}
          </span>
        ) : null}
        {row.managedBy !== 'watch-comment' ? (
          <span className="dw-pill" title={tr('docWatches.legacySubTitle')}>
            {tr('docWatches.legacySub')}
          </span>
        ) : null}
        {boundToRealChat ? (
          <span
            className="dw-pill"
            title={row.scope === 'thread' ? tr('docWatches.boundThreadTitle') : tr('docWatches.boundChatTitle')}
          >
            {row.scope === 'thread' ? tr('docWatches.boundThread') : tr('docWatches.boundChat')}
          </span>
        ) : null}
      </div>

      <div className="dw-meta">
        <span title={tr('docWatches.fileTokenTitle')}><code>{row.fileToken.slice(0, 16)}</code></span>
        <span>{row.fileType}</span>
        <span className="dw-bot" title={tr('docWatches.botTitle')}>{props.botName}</span>
        {row.workingDir
          ? <span className="dw-wd" title={tr('docWatches.workingDirTitle', { dir: row.workingDir })}>📂 {row.workingDir}</span>
          : <span className="dw-wd dw-muted" title={tr('docWatches.workingDirUnboundTitle')}>📂 {tr('docWatches.workingDirUnbound')}</span>}
      </div>

      <div className="dw-runtime">
        <OutcomeBadge row={row} tr={tr} />
        <span title={tr('docWatches.lastActivityTitle')}>
          {tr('docWatches.lastActivity', { time: relTime(row.lastActivityAt, tr) })}
        </span>
        <span title={tr('docWatches.lastDispatchTitle')}>
          {tr('docWatches.lastDispatch', { time: relTime(row.lastDispatchAt, tr) })}
        </span>
        <span title={tr('docWatches.dispatchCountTitle')}>
          {tr('docWatches.dispatchCount', { count: row.dispatchCount ?? 0 })}
        </span>
        {/* 轮询徽标只对 poller 真正会选的 watch-comment 行有意义；旧式订阅切到轮询
            模式也不会被 poller 处理，不能显示「待建基线」误导操作者。 */}
        {isPollingMode(row.commentTriggerMode) && row.managedBy === 'watch-comment' ? (
          <span
            className={row.pollBaselineReady === true ? '' : 'dw-warn'}
            title={row.pollBaselineReady === true
              ? tr('docWatches.pollReadyTitle')
              : tr('docWatches.pollPendingTitle')}
          >
            {row.pollBaselineReady === true ? tr('docWatches.pollReady') : tr('docWatches.pollPending')}
          </span>
        ) : null}
      </div>

      {diagnosticText ? (
        <div
          className="dw-diagnostic"
          data-dw-diagnostic
          role={isErrorTone ? 'alert' : 'status'}
          aria-label={copyStrings.diagnosticLabel}
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: '10px',
            padding: '8px 10px',
            borderRadius: 'var(--radius-md, 8px)',
            border: isErrorTone
              ? '1px solid color-mix(in srgb, var(--danger) 28%, var(--border-soft))'
              : '1px solid color-mix(in srgb, var(--warning) 30%, var(--border-soft))',
            background: isErrorTone
              ? 'color-mix(in srgb, var(--danger) 6%, var(--surface))'
              : 'color-mix(in srgb, var(--warning) 7%, var(--surface))',
            minWidth: 0,
          }}
        >
          <p
            className="dw-error"
            data-dw-diagnostic-text
            title={diagnosticText}
            style={{
              margin: 0,
              flex: '1 1 auto',
              minWidth: 0,
              overflow: 'visible',
              textOverflow: 'clip',
              whiteSpace: 'pre-wrap',
              overflowWrap: 'anywhere',
              wordBreak: 'break-word',
              lineHeight: 'var(--lh-body, 1.55)',
              color: isErrorTone ? 'var(--danger)' : 'var(--warning)',
              fontFamily: hasRawError ? 'var(--font-mono)' : 'inherit',
              fontSize: 'var(--fs-12)',
              userSelect: 'text',
            }}
          >
            {diagnosticText}
          </p>
          <button
            type="button"
            data-dw-copy-error
            aria-label={copied ? copyStrings.copied : copyStrings.copyError}
            onClick={ev => { void handleCopyDiagnostic(ev.currentTarget ?? null); }}
            style={{
              flex: '0 0 auto',
              padding: '3px 8px',
              borderRadius: 'var(--radius-sm, 6px)',
              border: copied
                ? '1px solid color-mix(in srgb, var(--success) 40%, var(--border-soft))'
                : '1px solid var(--border-soft)',
              background: 'var(--surface)',
              color: copied ? 'var(--success)' : 'var(--fg-2)',
              fontSize: 'var(--fs-11)',
              lineHeight: 1.4,
              whiteSpace: 'nowrap',
              cursor: 'pointer',
            }}
          >
            {copied ? copyStrings.copied : copyStrings.copyError}
          </button>
        </div>
      ) : null}

      <div className="dw-actions">
        <DropdownMenu<DocWatchMode>
          className="dw-mode"
          ariaLabel={tr('docWatches.triggerMode')}
          disabled={props.busy}
          label={modeOptions.find(o => o.value === row.commentTriggerMode)?.label ?? row.commentTriggerMode}
          value={row.commentTriggerMode}
          options={modeOptions}
          onChange={props.onMode}
        />
        <button type="button" className="danger" disabled={props.busy} onClick={props.onDelete}>
          {tr('docWatches.stopWatching')}
        </button>
      </div>
    </div>
  );
}

function AddForm(props: {
  bots: BotRow[];
  selectedBot: string;
  onBot: (id: string) => void;
  submitting: boolean;
  rosterUnavailable: boolean;
  modeOptions: Array<{ value: DocWatchMode; label: string }>;
  tr: DocWatchTranslator;
  onSubmit: (input: { docRef: string; commentTriggerMode: DocWatchMode; workingDir?: string }) => void;
}) {
  const { tr, modeOptions } = props;
  const [docRef, setDocRef] = useState('');
  const [mode, setMode] = useState<DocWatchMode>('mention-only');
  const [workingDir, setWorkingDir] = useState('');
  const blocked = props.submitting || props.rosterUnavailable;
  const canSubmit = !blocked && docRef.trim().length > 0 && props.selectedBot.length > 0;
  return (
    <div className="dw-add">
      <div className="dw-add-row">
        {/* 包 DropdownMenu 的容器必须用 div 不能用 label：label 会隐式关联第一个可
            labelable 后代（选项是 button），点字段标题会静默选中第 1 个选项。 */}
        <div className="dw-field">
          <span>{tr('docWatches.botLabel')}</span>
          <DropdownMenu<string>
            className="dw-bot-select"
            ariaLabel={tr('docWatches.selectBot')}
            disabled={blocked || props.bots.length === 0}
            label={props.bots.find(b => b.larkAppId === props.selectedBot)?.botName || props.selectedBot || tr('docWatches.selectBot')}
            value={props.selectedBot}
            options={props.bots.map(b => ({ value: b.larkAppId, label: b.botName || b.larkAppId }))}
            onChange={props.onBot}
            searchable
            searchPlaceholder={tr('docWatches.searchBotPlaceholder')}
          />
        </div>
        <div className="dw-field">
          <span>{tr('docWatches.triggerMode')}</span>
          <DropdownMenu<DocWatchMode>
            className="dw-mode"
            ariaLabel={tr('docWatches.triggerMode')}
            disabled={props.submitting}
            label={modeOptions.find(o => o.value === mode)?.label ?? mode}
            value={mode}
            options={modeOptions}
            onChange={setMode}
          />
        </div>
      </div>
      <label className="dw-field dw-field-wide">
        <span>{tr('docWatches.docRefLabel')}</span>
        <input
          type="text"
          value={docRef}
          disabled={props.submitting}
          placeholder={tr('docWatches.docRefPlaceholder')}
          onChange={e => setDocRef(e.currentTarget.value)}
        />
      </label>
      <label className="dw-field dw-field-wide">
        <span>{tr('docWatches.workingDirLabel')}</span>
        <input
          type="text"
          value={workingDir}
          disabled={props.submitting}
          placeholder={tr('docWatches.workingDirPlaceholder')}
          onChange={e => setWorkingDir(e.currentTarget.value)}
        />
      </label>
      <div className="actions">
        <button
          type="button"
          className="primary"
          disabled={!canSubmit}
          onClick={() => props.onSubmit({
            docRef: docRef.trim(),
            commentTriggerMode: mode,
            ...(workingDir.trim() ? { workingDir: workingDir.trim() } : {}),
          })}
        >
          {props.submitting ? tr('docWatches.submitting') : tr('docWatches.startWatching')}
        </button>
      </div>
      <p className="hint">
        {tr('docWatches.hintIntro')}
        <br />
        {tr('docWatches.hintMentionOnly')}
        <br />
        {tr('docWatches.hintOwnerMention')}
        <br />
        {tr('docWatches.hintAll')}
      </p>
    </div>
  );
}

export function DocWatchesPage() {
  const tr = useT();
  // tr 是模块级稳定函数，切换语言后引用不变；memo 必须显式依赖 locale 才会重算文案。
  const locale = useDashboardLocale();
  const mountedRef = useRef(false);
  const loadGeneration = useRef(0);
  const [results, setResults] = useState<DocWatchBotResult[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyToken, setBusyToken] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [selectedBot, setSelectedBot] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [botFilter, setBotFilter] = useState(FILTER_ALL);
  const [onlyAttention, setOnlyAttention] = useState(false);

  const modeOptions = useMemo(() => docWatchModeOptions(tr), [tr, locale]);

  const reload = useCallback(async (): Promise<void> => {
    const generation = ++loadGeneration.current;
    setLoading(true);
    try {
      const current = await loadDocWatchResults(tr);
      if (generation !== loadGeneration.current) return;
      setResults(current);
      setSelectedBot(selected => current.some(bot => bot.larkAppId === selected) ? selected : current[0]?.larkAppId ?? '');
      setBotFilter(currentFilter => (
        currentFilter === FILTER_ALL || current.some(bot => bot.larkAppId === currentFilter)
          ? currentFilter
          : FILTER_ALL
      ));
      setError(null);
    } catch (err) {
      if (generation === loadGeneration.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (generation === loadGeneration.current) setLoading(false);
    }
  }, [tr]);

  useEffect(() => {
    mountedRef.current = true;
    void reload();
    return () => {
      mountedRef.current = false;
      loadGeneration.current += 1;
    };
  }, [reload]);

  const botName = useCallback((larkAppId: string): string => (
    results?.find(b => b.larkAppId === larkAppId)?.botName || larkAppId
  ), [results]);

  const flat = useMemo(() => (
    results?.flatMap(r => r.watches.map(w => ({ ...w, larkAppId: w.larkAppId ?? r.larkAppId }))) ?? []
  ), [results]);

  const botErrors = useMemo(() => results?.filter(r => r.error) ?? [], [results]);

  const attention = useMemo(() => flat.filter(isAttentionDocWatch), [flat]);

  const botFilterOptions = useMemo(() => [
    { value: FILTER_ALL, label: tr('docWatches.allBots') },
    ...(results ?? []).map(b => ({ value: b.larkAppId, label: b.botName || b.larkAppId })),
  ], [results, tr, locale]);

  const filtered = useMemo(() => {
    const matched = filterDocWatches(
      flat,
      { query: searchQuery, botId: botFilter, onlyAttention: false },
      botName,
      tr,
    );
    const visible = onlyAttention ? matched.filter(isAttentionDocWatch) : matched;
    return sortDocWatchesForDisplay(visible);
  }, [flat, searchQuery, botFilter, onlyAttention, botName, tr, locale]);

  const hasActiveFilter = searchQuery.trim().length > 0 || botFilter !== FILTER_ALL || onlyAttention;

  function resetFilters(): void {
    setSearchQuery('');
    setBotFilter(FILTER_ALL);
    setOnlyAttention(false);
  }

  async function changeMode(row: DocWatchRow, mode: DocWatchMode): Promise<void> {
    if (mode === row.commentTriggerMode) return;
    const appId = row.larkAppId;
    if (!appId) return;
    setBusyToken(row.fileToken);
    const r = await setDocWatchMode(appId, row.fileToken, mode);
    if (!mountedRef.current) return;
    setBusyToken(null);
    if (!r.ok) {
      toast(tr('docWatches.modeSwitchFailed', { error: watchModeErrorMessage(r.error, tr) }), { kind: 'error' });
      return;
    }
    toast(isPollingMode(mode)
      ? (mode === 'owner-mention'
          ? tr('docWatches.modeSwitchedOwnerMention')
          : tr('docWatches.modeSwitchedAll'))
      : tr('docWatches.modeSwitchedMentionOnly'));
    await reload();
  }

  async function removeWatch(row: DocWatchRow): Promise<void> {
    const appId = row.larkAppId;
    if (!appId) return;
    const label = row.docTitle?.trim() || row.fileToken.slice(0, 16);
    const ok = await confirm({
      title: tr('docWatches.stopConfirmTitle'),
      message: tr('docWatches.stopConfirmMessage', { label }),
      danger: true,
      confirmLabel: tr('docWatches.stopWatching'),
    });
    if (!ok) return;
    setBusyToken(row.fileToken);
    const r = await deleteDocWatch(appId, row.fileToken);
    if (!mountedRef.current) return;
    setBusyToken(null);
    if (!r.ok) {
      toast(tr('docWatches.stopFailed', { error: r.error ?? '' }), { kind: 'error' });
      return;
    }
    toast(tr('docWatches.stopped'));
    await reload();
  }

  async function addWatch(input: { docRef: string; commentTriggerMode: DocWatchMode; workingDir?: string }): Promise<void> {
    if (!selectedBot) return;
    setAdding(true);
    const r = await createDocWatch(selectedBot, input);
    if (!mountedRef.current) return;
    setAdding(false);
    if (!r.ok) {
      // 已知能力闸码本地化；其余错误（unresolvable_doc / invalid_working_dir 等）
      // 继续优先用后端给出的详细 message，避免退化成裸错误码。
      const detail = r.error === 'owner_required' || r.error === 'legacy_polling_unsupported'
        ? watchModeErrorMessage(r.error, tr)
        : (r.message || r.error || '');
      toast(tr('docWatches.addFailed', { error: detail }), { kind: 'error' });
      return;
    }
    toast(r.keptBinding ? tr('docWatches.addedKeptBinding') : tr('docWatches.added'));
    await reload();
  }

  const heading = (
    <div className="page-heading">
      <div>
        <p className="eyebrow">{tr('nav.docWatches')}</p>
        <h1>{tr('nav.docWatches')}</h1>
      </div>
      <RefreshIconButton
        label={tr('docWatches.refresh')}
        busy={loading}
        disabled={loading || busyToken !== null}
        onClick={() => { void reload(); }}
      />
    </div>
  );

  if (!results && error) {
    return (
      <section className="page dw-page">
        {heading}
        <p className="hint-warn">{tr('docWatches.loadFailed', { error })}</p>
      </section>
    );
  }
  if (!results) {
    return (
      <section className="page dw-page">
        {heading}
        <LoadingState label={tr('common.loading')} />
      </section>
    );
  }

  const countText = hasActiveFilter
    ? tr('docWatches.countFiltered', { shown: filtered.length, total: flat.length })
    : `${botErrors.length > 0 ? tr('docWatches.countPartialPrefix') : ''}${tr('docWatches.countTotal', { count: flat.length })}`;

  return (
    <section className="page dw-page">
      {heading}
      {error ? (
        <p className="hint-warn" role="status">{tr('docWatches.loadFailedStale', { error })}</p>
      ) : null}

      <section className="overview-block">
        <h2>{tr('docWatches.addSectionTitle')}</h2>
        <AddForm
          bots={results}
          selectedBot={selectedBot}
          onBot={setSelectedBot}
          submitting={adding}
          rosterUnavailable={loading || !!error}
          modeOptions={modeOptions}
          tr={tr}
          onSubmit={input => { void addWatch(input); }}
        />
      </section>

      {botErrors.length > 0 ? (
        <section className="overview-block">
          <h2>{tr('docWatches.partialBotErrorTitle')}</h2>
          <ul className="dw-bot-errors">
            {botErrors.map(b => (
              <li key={b.larkAppId}>
                <strong>{b.botName || b.larkAppId}</strong>{tr('docWatches.botErrorSeparator')}{b.error}
              </li>
            ))}
          </ul>
          <p className="hint">{tr('docWatches.partialBotErrorHint')}</p>
        </section>
      ) : null}

      <section className="overview-block">
        <h2>
          {tr('docWatches.listTitle')}
          <small className="dw-count">
            {countText}
            {attention.length > 0 ? tr('docWatches.countAttention', { count: attention.length }) : ''}
          </small>
        </h2>
        {flat.length > 0 ? (
          <div className="dw-filters dashboard-toolbar">
            <input
              type="search"
              className="dw-search-input"
              data-dw-search
              value={searchQuery}
              placeholder={tr('docWatches.searchPlaceholder')}
              aria-label={tr('docWatches.searchAria')}
              onChange={ev => setSearchQuery(ev.currentTarget.value)}
            />
            <DropdownMenu<string>
              className="dw-bot-select dw-bot-filter"
              ariaLabel={tr('docWatches.filterBotAria')}
              label={botFilterOptions.find(o => o.value === botFilter)?.label ?? tr('docWatches.allBots')}
              value={botFilter}
              options={botFilterOptions}
              onChange={setBotFilter}
              searchable
              searchPlaceholder={tr('docWatches.searchBotPlaceholder')}
            />
            <button
              type="button"
              className={`dw-attention-toggle${onlyAttention ? ' is-active' : ''}${attention.length > 0 ? ' has-attention' : ''}`}
              aria-pressed={onlyAttention}
              data-dw-attention-toggle
              onClick={() => setOnlyAttention(cur => !cur)}
            >
              {attention.length > 0
                ? tr('docWatches.onlyAttentionWithCount', { count: attention.length })
                : tr('docWatches.onlyAttention')}
            </button>
            {hasActiveFilter ? (
              <button type="button" className="dw-filter-reset" data-dw-reset-filters onClick={resetFilters}>
                {tr('docWatches.resetFilters')}
              </button>
            ) : null}
          </div>
        ) : null}
        {flat.length === 0 ? (
          botErrors.length > 0
            ? <p className="empty">{tr('docWatches.emptyPartialError')}</p>
            : <p className="empty">{tr('docWatches.emptyList')}</p>
        ) : filtered.length === 0 ? (
          <div className="dw-empty-filtered">
            <p className="empty">{tr('docWatches.filterEmpty')}</p>
            <button type="button" className="dw-filter-reset" onClick={resetFilters}>
              {tr('docWatches.resetFilters')}
            </button>
          </div>
        ) : (
          <div className="dw-list">
            {filtered.map(row => (
              <WatchCard
                key={`${row.larkAppId}:${row.fileToken}`}
                row={row}
                botName={botName(row.larkAppId ?? '')}
                busy={loading || !!error || busyToken === row.fileToken}
                locale={locale}
                tr={tr}
                onMode={mode => { void changeMode(row, mode); }}
                onDelete={() => { void removeWatch(row); }}
              />
            ))}
          </div>
        )}
      </section>
    </section>
  );
}

export function renderDocWatchesPage(root: HTMLElement): PageDisposer {
  return mountReactPage(root, <DocWatchesPage />);
}
