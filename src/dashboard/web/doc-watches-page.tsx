import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DropdownMenu, LoadingState, OverflowText, RefreshIconButton } from './dashboard-components.js';
import { confirm } from './confirm-modal.js';
import { mountReactPage, type PageDisposer } from './react-mount.js';
import { useT } from './react-hooks.js';
import { toast } from './toast.js';
import {
  createDocWatch,
  deleteDocWatch,
  docWatchUrl,
  loadDocWatchResults,
  outcomeMeta,
  relTime,
  setDocWatchMode,
  type DocWatchBotResult,
  type DocWatchMode,
  type DocWatchRow,
} from './doc-watches.js';

interface BotRow { larkAppId: string; botName?: string | null }

const MODE_OPTION_KEYS: Array<{ value: DocWatchMode; labelKey: 'docWatches.mode.mentionOnly' | 'docWatches.mode.all' }> = [
  { value: 'mention-only', labelKey: 'docWatches.mode.mentionOnly' },
  { value: 'all', labelKey: 'docWatches.mode.all' },
];

/** 判断一条订阅是不是文档原生 watch 会话（旧 `doc:<token>` 或新 `doc:<token>:watch`）。
 *  与后端 isDocNativeWatchSubscription 的 anchor 形状保持同构；UI 只需要 anchor。 */
function isDocNativeAnchor(row: DocWatchRow): boolean {
  return row.sessionAnchor === `doc:${row.fileToken}`
    || row.sessionAnchor === `doc:${row.fileToken}:watch`;
}

function OutcomeBadge(props: { row: DocWatchRow }) {
  const meta = outcomeMeta(props.row.lastOutcome);
  const title = props.row.lastError ? `${meta.hint}\n\n${props.row.lastError}` : meta.hint;
  return (
    <span className={`dw-outcome dw-outcome-${meta.kind}`} title={title}>
      {meta.label}
    </span>
  );
}

function WatchCard(props: {
  row: DocWatchRow;
  botName: string;
  busy: boolean;
  onMode: (mode: DocWatchMode) => void;
  onDelete: () => void;
}) {
  const tr = useT();
  const modeOptions = useMemo(() => MODE_OPTION_KEYS.map(o => ({ value: o.value, label: tr(o.labelKey) })), [tr]);
  const { row } = props;
  const href = docWatchUrl(row);
  const title = row.docTitle?.trim() || row.fileToken;
  const boundToRealChat = !!row.sessionAnchor && !isDocNativeAnchor(row);
  return (
    <div className="dw-card" data-doc-watch={row.fileToken}>
      <div className="dw-card-head">
        <span className="dw-title">
          {href
            ? <a href={href} target="_blank" rel="noreferrer">{title}</a>
            : <OverflowText text={title} />}
        </span>
        {row.autoCreated ? (
          <span
            className="dw-pill dw-pill-auto"
            title={`由文档里的 @bot 自动创建${row.autoCreatedBy ? `，触发者 ${row.autoCreatedBy}` : ''}${row.autoCreatedAt ? `（${relTime(row.autoCreatedAt)}）` : ''}。owner 当时收到过一条私信通知。`}
          >自动创建</span>
        ) : null}
        {row.managedBy !== 'watch-comment' ? (
          <span className="dw-pill" title="旧 /subscribe-lark-doc 族：飞书侧有逐文件订阅">旧式订阅</span>
        ) : null}
        {boundToRealChat ? (
          <span
            className="dw-pill"
            title={`绑定在飞书${row.scope === 'thread' ? '话题' : '群会话'}上：评论会回到那里，而不是独立的文档会话。在这里保存只会改触发范围/工作目录，不会改绑。`}
          >{row.scope === 'thread' ? '绑定话题' : '绑定群'}</span>
        ) : null}
      </div>

      <div className="dw-meta">
        <span title="飞书文档 token（订阅表主键）"><code>{row.fileToken.slice(0, 16)}</code></span>
        <span>{row.fileType}</span>
        <span className="dw-bot" title="所属机器人">{props.botName}</span>
        {row.workingDir
          ? <span className="dw-wd" title={`agent 工作目录：${row.workingDir}`}>📂 {row.workingDir}</span>
          : <span className="dw-wd dw-muted" title="没绑目录：触发时按 bot 的默认工作目录建会话">📂 未绑定目录</span>}
      </div>

      <div className="dw-runtime">
        <OutcomeBadge row={row} />
        <span title="最近一次评论事件/轮询尝试处理这篇文档的时间">最近活动 {relTime(row.lastActivityAt)}</span>
        <span title="最近一次真正把评论喂进会话的时间">最近投递 {relTime(row.lastDispatchAt)}</span>
        <span title="累计投递成功次数。0 = 配好了但从未真正触发过">投递 {row.dispatchCount ?? 0} 次</span>
        {row.commentTriggerMode === 'all' ? (
          <span
            className={row.pollBaselineReady === true ? '' : 'dw-warn'}
            title={row.pollBaselineReady === true
              ? '轮询基线已建立，只处理基线之后的新评论'
              : '轮询基线尚未建立：下一轮 poll 会先建基线（只建基线、不重放历史评论）'}
          >
            {row.pollBaselineReady === true ? '轮询就绪' : '待建基线'}
          </span>
        ) : null}
      </div>

      {row.lastError ? <p className="dw-error" title={row.lastError}>{row.lastError}</p> : null}

      <div className="dw-actions">
        <DropdownMenu<DocWatchMode>
          className="dw-mode"
          ariaLabel="触发范围"
          disabled={props.busy}
          label={modeOptions.find(o => o.value === row.commentTriggerMode)?.label ?? row.commentTriggerMode}
          value={row.commentTriggerMode}
          options={modeOptions}
          onChange={props.onMode}
        />
        <button type="button" className="danger" disabled={props.busy} onClick={props.onDelete}>
          {tr('docWatches.stopAction')}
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
  onSubmit: (input: { docRef: string; commentTriggerMode: DocWatchMode; workingDir?: string }) => void;
}) {
  const tr = useT();
  const modeOptions = useMemo(() => MODE_OPTION_KEYS.map(o => ({ value: o.value, label: tr(o.labelKey) })), [tr]);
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
          <span>机器人</span>
          <DropdownMenu<string>
            className="dw-bot-select"
            ariaLabel="选择机器人"
            disabled={blocked || props.bots.length === 0}
            label={props.bots.find(b => b.larkAppId === props.selectedBot)?.botName || props.selectedBot || '选择机器人'}
            value={props.selectedBot}
            options={props.bots.map(b => ({ value: b.larkAppId, label: b.botName || b.larkAppId }))}
            onChange={props.onBot}
            searchable
            searchPlaceholder="搜索机器人"
          />
        </div>
        <div className="dw-field">
          <span>触发范围</span>
          <DropdownMenu<DocWatchMode>
            className="dw-mode"
            ariaLabel="触发范围"
            disabled={props.submitting}
            label={modeOptions.find(o => o.value === mode)?.label ?? mode}
            value={mode}
            options={modeOptions}
            onChange={setMode}
          />
        </div>
      </div>
      <label className="dw-field dw-field-wide">
        <span>文档链接或 token</span>
        <input
          type="text"
          value={docRef}
          disabled={props.submitting}
          placeholder="https://…feishu.cn/docx/<token>  或直接粘贴 token"
          onChange={e => setDocRef(e.currentTarget.value)}
        />
      </label>
      <label className="dw-field dw-field-wide">
        <span>工作目录（可选）</span>
        <input
          type="text"
          value={workingDir}
          disabled={props.submitting}
          placeholder="留空则用该 bot 的默认工作目录"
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
          {props.submitting ? '登记中…' : '开始监听'}
        </button>
      </div>
      <p className="hint">
        {tr('docWatches.helpIntro')}
        <br />
        {tr('docWatches.helpMentionOnly')}
        <br />
        {tr('docWatches.helpAll')}
      </p>
    </div>
  );
}

export function DocWatchesPage() {
  const tr = useT();
  const mountedRef = useRef(false);
  const loadGeneration = useRef(0);
  const [results, setResults] = useState<DocWatchBotResult[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyToken, setBusyToken] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [selectedBot, setSelectedBot] = useState('');

  const reload = useCallback(async (): Promise<void> => {
    const generation = ++loadGeneration.current;
    setLoading(true);
    try {
      const current = await loadDocWatchResults();
      if (generation !== loadGeneration.current) return;
      setResults(current);
      setSelectedBot(selected => current.some(bot => bot.larkAppId === selected) ? selected : current[0]?.larkAppId ?? '');
      setError(null);
    } catch (err) {
      if (generation === loadGeneration.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (generation === loadGeneration.current) setLoading(false);
    }
  }, []);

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

  const attention = useMemo(() => flat.filter(w => {
    const kind = outcomeMeta(w.lastOutcome).kind;
    return kind === 'error' || kind === 'warn';
  }), [flat]);

  async function changeMode(row: DocWatchRow, mode: DocWatchMode): Promise<void> {
    if (mode === row.commentTriggerMode) return;
    const appId = row.larkAppId;
    if (!appId) return;
    setBusyToken(row.fileToken);
    const r = await setDocWatchMode(appId, row.fileToken, mode);
    if (!mountedRef.current) return;
    setBusyToken(null);
    if (!r.ok) { toast(tr('docWatches.modeChangeFailed', { error: r.error ?? '' }), { kind: 'error' }); return; }
    toast(tr(mode === 'all' ? 'docWatches.modeChangedAll' : 'docWatches.modeChangedMentionOnly'));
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
      confirmLabel: tr('docWatches.stopAction'),
    });
    if (!ok) return;
    setBusyToken(row.fileToken);
    const r = await deleteDocWatch(appId, row.fileToken);
    if (!mountedRef.current) return;
    setBusyToken(null);
    if (!r.ok) { toast(tr('docWatches.stopFailed', { error: r.error ?? '' }), { kind: 'error' }); return; }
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
      toast(`登记失败：${r.message || r.error}`, { kind: 'error' });
      return;
    }
    toast(r.keptBinding
      ? '已保存。这篇文档原本绑在某个飞书话题上，本次只更新了触发范围/工作目录，评论仍回到原话题'
      : '已开始监听');
    await reload();
  }

  const heading = (
    <div className="page-heading">
      <div>
        <p className="eyebrow">{tr('nav.docWatches')}</p>
        <h1>{tr('nav.docWatches')}</h1>
      </div>
      <RefreshIconButton
        label="刷新"
        busy={loading}
        disabled={loading || busyToken !== null}
        onClick={() => { void reload(); }}
      />
    </div>
  );

  if (!results && error) {
    return <section className="page dw-page">{heading}<p className="hint-warn">加载失败：{error}</p></section>;
  }
  if (!results) {
    return <section className="page dw-page">{heading}<LoadingState label={tr('common.loading')} /></section>;
  }

  return (
    <section className="page dw-page">
      {heading}
      {error ? <p className="hint-warn" role="status">加载失败：{error}。下方显示上次读取的结果。</p> : null}

      <section className="overview-block">
        <h2>开始监听一篇文档</h2>
        <AddForm
          bots={results}
          selectedBot={selectedBot}
          onBot={setSelectedBot}
          submitting={adding}
          rosterUnavailable={loading || !!error}
          onSubmit={input => { void addWatch(input); }}
        />
      </section>

      {botErrors.length > 0 ? (
        <section className="overview-block">
          <h2>部分机器人读取失败</h2>
          <ul className="dw-bot-errors">
            {botErrors.map(b => (
              <li key={b.larkAppId}>
                <strong>{b.botName || b.larkAppId}</strong>：{b.error}
              </li>
            ))}
          </ul>
          <p className="hint">daemon 离线时该 bot 的监听读不到 —— 这不代表监听已丢，重启后会恢复。</p>
        </section>
      ) : null}

      <section className="overview-block">
        <h2>
          监听中的文档
          <small className="dw-count">
            {botErrors.length > 0 ? '已读取 ' : ''}{flat.length} 条{attention.length > 0 ? ` · ${attention.length} 条需要注意` : ''}
          </small>
        </h2>
        {flat.length === 0 ? (
          botErrors.length > 0 ? <p className="empty">部分机器人的监听暂不可查看，刷新后可重试。</p> : <p className="empty">
            还没有任何文档监听。上面贴一个文档链接即可开始；
            也可以直接在飞书文档里 @ 机器人 —— 那会自动创建一条「@ 本机器人才回复」的监听，并在这里显示为「自动创建」。
          </p>
        ) : (
          <div className="dw-list">
            {flat.map(row => (
              <WatchCard
                key={`${row.larkAppId}:${row.fileToken}`}
                row={row}
                botName={botName(row.larkAppId ?? '')}
                busy={loading || !!error || busyToken === row.fileToken}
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
