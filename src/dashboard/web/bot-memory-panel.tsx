import { useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import { isCurrentBotCliFailure } from '../../services/oncall-improvement/cli-diagnostics.js';
import type { BotDefaultsRow } from './bot-defaults.js';
import type { PatchBot } from './bot-defaults-page.js';
import { providerBotKey } from './providers/registry.js';
import { WIKI_L1_HARD_MAX_BYTES, WIKI_L1_HARD_MAX_LINES } from '../../core/wiki/types.js';
import { setLeaveGuard } from './leave-guard.js';
import { useT } from './react-hooks.js';
import { ui } from './ui.js';
import { controlCsrfHeaders } from './control-csrf.js';
import { DashboardRequestError, requestJson } from './dashboard-api.js';
import { ModalDialog } from './modal-dialog.js';
import { confirm } from './confirm-modal.js';
import { toast } from './toast.js';
import { previewMarkdownHtml } from './preview-markdown.js';
import {
  memoryErrorKey,
  type BotMemoryApprovalMode,
  type BotMemoryAutoCompileConfig,
  type BotMemoryCategory,
  type BotMemoryOverview,
  type BotMemoryPageDetail,
  type BotMemoryEntrySummary,
  type BotMemoryHistoryResult,
  type BotMemoryProposal,
  type BotMemoryScheduleMode,
  type CompileBotMemoryResponse,
  type BotMemoryCompilerStatus,
  type LintBotMemoryResult,
  type ResolveBotMemoryProposalResponse,
  type UpdateBotMemorySettingsRequest,
  type EnableBotMemoryRequest,
  type AddBotMemoryNoteRequest,
  type SaveBotMemoryPageRequest,
} from './bot-memory-types.js';

type Props = {
  bot: BotDefaultsRow;
  active: boolean;
  patchBot: PatchBot;
  refreshBot?(): void;
  dirtyRef?: { current: boolean };
  /** 高级页折叠条展示真实生效状态（含继承全局记忆），不是只看本 Bot 是否有目录覆盖。 */
  onEnabledChange?(enabled: boolean): void;
};
type ConfigResult = BotMemoryOverview & Pick<BotDefaultsRow, 'compiledWiki'>;
type Draft = { title: string; body: string; category: BotMemoryCategory };
type ObservedRun = Pick<BotMemoryCompilerStatus, 'runId' | 'runSeq'>;
const categories: BotMemoryCategory[] = ['topic', 'preference', 'decision', 'entity', 'pattern'];
const groups = ['inbox', 'preference', 'topic', 'decision', 'entity', 'pattern'] as const;
const group = (e: BotMemoryEntrySummary) => (e.kind === 'page' ? (e.category ?? 'topic') : e.kind);
const blank: Draft = { title: '', body: '', category: 'topic' };
const valid = (d: Draft) => !!d.title.trim() && !!d.body.trim();
const idleCompiler: BotMemoryCompilerStatus = {
  mode: 'bot-cli',
  available: true,
  status: 'idle',
  runSeq: 0,
  startedAt: null,
  lastError: null,
  lastErrorAt: null,
  lastResult: null,
};
function isCompilerRunning(status?: BotMemoryCompilerStatus) {
  return status?.running ?? (status?.status === undefined ? undefined : status.status === 'running');
}
function hasSettled(status: BotMemoryCompilerStatus | undefined, run: ObservedRun): status is BotMemoryCompilerStatus {
  return !!status && isCompilerRunning(status) === false && (
    (!!run.runId && status.runId === run.runId) ||
    (run.runSeq !== undefined && status.runSeq !== undefined && status.runSeq > run.runSeq)
  );
}
function reasonKey(reason?: string) {
  switch (reason) {
    case 'isolated_cli_adapter':
      return 'unsupported';
    case 'isolated_cli_login_required':
      return 'login';
    case 'analyzer_network_policy_unsupported':
      return 'network';
    default:
      if (reason && (isCurrentBotCliFailure(reason) || reason === 'isolated_cli_unsupported'
        || reason === 'isolated_cli_unavailable' || reason === 'isolated_cli_no_tool_mode_unverified')) {
        return `reason.${reason}`;
      }
      return 'error.compiler_unavailable';
  }
}
const weekdayOrder = [1, 2, 3, 4, 5, 6, 0] as const;
const defaultTimeZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
};
function effectiveScheduleMode(ac: BotMemoryAutoCompileConfig): BotMemoryScheduleMode {
  return ac.scheduleMode ?? 'interval';
}
function effectiveWeekdays(ac: BotMemoryAutoCompileConfig): number[] {
  return ac.weekdays?.length ? ac.weekdays : [1, 3, 5];
}
function effectiveTime(ac: BotMemoryAutoCompileConfig): string {
  return ac.time && /^\d{2}:\d{2}$/.test(ac.time) ? ac.time : '22:00';
}
function effectiveTimeZone(ac: BotMemoryAutoCompileConfig): string {
  return ac.timezone || defaultTimeZone();
}
function effectiveApprovalMode(ac: BotMemoryAutoCompileConfig): BotMemoryApprovalMode {
  return ac.approvalMode ?? 'manual';
}
function intervalLabel(n: number, t: ReturnType<typeof useMemoryText>) {
  if (n === 1440) return t('daily');
  return n === 60 ? t('hour') : n % 60 ? t('minutes', { n }) : t('hours', { n: n / 60 });
}
function scheduleBadgeLabel(ac: BotMemoryAutoCompileConfig, t: ReturnType<typeof useMemoryText>) {
  const mode = effectiveScheduleMode(ac);
  if (mode === 'daily') return t('scheduleDailyBadge', { time: effectiveTime(ac) });
  if (mode === 'weekly') {
    const order = new Map<number, number>(weekdayOrder.map((d, i) => [d, i]));
    const days = [...new Set(effectiveWeekdays(ac))]
      .sort((a, b) => (order.get(a) ?? 7) - (order.get(b) ?? 7))
      .map((d) => t(`weekday.${d}`))
      .join('、');
    return t('scheduleWeeklyBadge', { days, time: effectiveTime(ac) });
  }
  return t('schedule', { interval: intervalLabel(ac.intervalMinutes, t) });
}
function diffLineClass(line: string): string {
  if (line.startsWith('@@')) return 'bm-mem-diff-line bm-mem-diff-hunk';
  if (line.startsWith('+') && !line.startsWith('+++')) return 'bm-mem-diff-line bm-mem-diff-add';
  if (line.startsWith('-') && !line.startsWith('---')) return 'bm-mem-diff-line bm-mem-diff-del';
  return 'bm-mem-diff-line bm-mem-diff-ctx';
}
function useMemoryText() {
  const tr = useT();
  return (key: string, args?: Record<string, string | number>) => tr(`botMemory.${key}`, args);
}

export function BotMemoryPanel(props: Props) {
  const t = useMemoryText();
  return props.bot.apiOnly ? (
    <div className="bm-mem-empty">{t('api')}</div>
  ) : (
    <Notebook key={props.bot.larkAppId} {...props} />
  );
}

function Notebook({ bot, active, patchBot, refreshBot, dirtyRef, onEnabledChange }: Props) {
  const tr = useT(),
    t = useMemoryText();
  const [overview, setOverview] = useState<BotMemoryOverview>();
  const compiler = overview?.compiler ?? idleCompiler;
  const [observedRun, setObservedRun] = useState<ObservedRun>();
  const running = !!observedRun || isCompilerRunning(compiler) === true;
  const compilerError = compiler.lastErrorCode ?? compiler.lastError;
  const [error, setError] = useState('');
  const [pageError, setPageError] = useState('');
  const [page, setPage] = useState<BotMemoryPageDetail>();
  const [path, setPath] = useState('');
  const [edit, setEdit] = useState<Draft>();
  const [adding, setAdding] = useState<Draft>();
  const [later, setLater] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [includePrivate, setPrivate] = useState(false);
  const privateHintId = useId();
  const [query, setQuery] = useState('');
  const [system, setSystem] = useState(false);
  const [history, setHistory] = useState<BotMemoryHistoryResult>();
  const [lint, setLint] = useState<LintBotMemoryResult>();
  const [busy, setBusy] = useState('');
  const [actionError, setActionError] = useState('');
  const overviewSeqRef = useRef(0);
  const selectSeqRef = useRef(0);
  const controller = useRef(new AbortController());
  const tab = useRef(new AbortController());
  const renewed = useRef('');
  const locked = useRef(false);
  const base = '/api/bots/' + encodeURIComponent(bot.larkAppId) + '/memory';
  const dirty =
    !!(adding?.title.trim() || adding?.body.trim()) ||
    (!!edit && !!page &&
      (edit.body !== page.body || edit.title !== page.title || edit.category !== (page.category ?? 'topic')));
  function message(e: unknown) {
    if (e instanceof DashboardRequestError && e.body?.error === 'compiler_unavailable')
      return t(reasonKey(e.body.reason));
    return tr(e instanceof DashboardRequestError ? memoryErrorKey(e.body?.error, e.status) : memoryErrorKey(undefined));
  }
  async function request<T extends { ok: true }>(
    route: string,
    method = 'GET',
    payload?: unknown,
    signal = controller.current.signal,
  ): Promise<T> {
    const send = () =>
      requestJson<T>(base + route, {
        method,
        signal,
        headers:
          method === 'GET'
            ? undefined
            : renewed.current
              ? { 'x-botmux-csrf': renewed.current }
              : controlCsrfHeaders(),
        body: payload === undefined ? undefined : JSON.stringify(payload),
      });
    // As in useOncallWrite, only a pre-dispatch CSRF rejection can be retried.
    const result = await send().catch((e) => {
      const token = e instanceof DashboardRequestError ? e.body?.renewedCsrf : undefined;
      if (
        signal.aborted ||
        method === 'GET' ||
        e.status !== 403 ||
        e.body?.error !== 'control_csrf_invalid' ||
        typeof token !== 'string' ||
        !/^[A-Za-z0-9_-]{1,512}$/.test(token)
      )
        throw e;
      renewed.current = token;
      return send();
    });
    signal.throwIfAborted();
    if (result?.ok !== true) throw new Error();
    return result;
  }
  function ask(title: string, description: string, name = '') {
    return confirm({
      title: t(title),
      message: t(description, { name }),
      danger: true,
      confirmLabel: t(title),
      cancelLabel: t('cancel'),
      signal: controller.current.signal,
    });
  }
  async function leave() {
    if (dirty && !(await ask('discard', 'discardHint'))) return false;
    setEdit(undefined);
    setAdding(undefined);
    setActionError('');
    return true;
  }
  function closeDraft() {
    if (!busy) return leave();
  }
  async function select(next: string) {
    const seq = ++selectSeqRef.current;
    setPath(next);
    setPage(undefined);
    setPageError('');
    if (!next) return;
    try {
      const data = await request<BotMemoryPageDetail>('/page?path=' + encodeURIComponent(next));
      if (seq === selectSeqRef.current) setPage(data);
    } catch (e) {
      if (seq === selectSeqRef.current) setPageError(message(e));
    }
  }
  function announce(status: BotMemoryCompilerStatus) {
    const code = status.lastErrorCode ?? status.lastError;
    if (code) {
      toast(tr(memoryErrorKey(code)), { kind: 'error' });
      return;
    }
    const result = status.lastResult;
    if (!result) return;
    const summary = !result.changed && (result.processedTraces > 0 || result.skippedTraces > 0)
      ? t('checked')
      : t('compiled', { n: result.processedInbox, m: result.processedTraces, pages: result.touchedPages.length });
    toast(summary, { kind: 'success' });
  }
  function apply(data: BotMemoryOverview, preferred = '', preservePage = false, run = observedRun) {
    if (!Array.isArray(data.entries) || !data.stats || !data.autoCompile) throw new Error();
    setOverview(data);
    onEnabledChange?.(data.enabled);
    setError('');
    const status = data.compiler;
    if (status && isCompilerRunning(status)) {
      run = { runSeq: run?.runSeq ?? status.runSeq, runId: run?.runId ?? status.runId };
    } else if (run && hasSettled(status, run)) {
      run = undefined;
      setLint(undefined);
      if (active) announce(status);
    } else if (!run) {
      setLint(undefined);
    }
    setObservedRun(run);
    if (preservePage) return;
    const entries = data.entries;
    const next =
      entries.find((e) => e.path === preferred) ??
      groups.map((g) => entries.find((e) => group(e) === g)).find(Boolean) ??
      entries.find((e) => e.path === 'index.md');
    void select(data.enabled ? (next?.path ?? '') : '');
    if (!data.enabled) {
      setAdvanced(false);
      setQuery('');
      setSystem(false);
      setPrivate(false);
    }
  }
  async function load(preferred = '', preservePage = false) {
    setError('');
    const { signal } = controller.current;
    const seq = ++overviewSeqRef.current;
    try {
      const data = await request<BotMemoryOverview>('');
      if (seq === overviewSeqRef.current) apply(data, preferred, preservePage);
    } catch (e) {
      if (!signal.aborted && seq === overviewSeqRef.current) setError(message(e));
    }
  }
  useEffect(() => {
    controller.current = new AbortController();
    return () => {
      controller.current.abort();
      selectSeqRef.current++;
    };
  }, []);
  useEffect(() => {
    if (!active) {
      setObservedRun(undefined);
      return;
    }
    tab.current = new AbortController();
    if (!edit && !adding && (!locked.current || busy === 'compile')) {
      setOverview(undefined);
      void load(path);
    }
    return () => {
      tab.current.abort();
      overviewSeqRef.current++;
      selectSeqRef.current++;
    };
  }, [active]);
  // 记忆目录覆盖和原生记忆现在同在「高级」页：在相邻折叠区保存/清除覆盖后，生效配置
  // （根目录与 L1 行数/字节上限，含继承全局记忆）会变，而 active 不变，不会触发上面的加载。
  // 按完整覆盖签名变化重新拉取，刷新徽章、列表与「高级设置」表单；有未保存草稿时保留当前页，
  // 只更新概览/状态。只监听 root 会漏掉同 root 改上限：旧表单仍显示旧上限，下次保存会回写覆盖新值。
  const overrideSignature = JSON.stringify([
    bot.compiledWiki?.root ?? null,
    bot.compiledWiki?.maxIndexLines ?? null,
    bot.compiledWiki?.maxIndexBytes ?? null,
  ]);
  const overrideSignatureRef = useRef(overrideSignature);
  useEffect(() => {
    if (!active || overrideSignatureRef.current === overrideSignature) return;
    overrideSignatureRef.current = overrideSignature;
    void load(path, Boolean(edit || adding));
    // load/path/edit/adding 均为该次渲染的闭包值；只需在 active 或覆盖签名变化时重跑。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, overrideSignature]);
  // Read the selection and draft at response time, even if the user switched pages mid-request.
  const receivePoll = useEffectEvent((data: BotMemoryOverview) => {
    if (!active || !running || locked.current) return;
    const waiting = observedRun ? !hasSettled(data.compiler, observedRun) : isCompilerRunning(data.compiler) !== false;
    apply(data, path, !!edit || !!adding || waiting);
  });
  useEffect(() => {
    if (!active || !running || busy) return;
    const poll = new AbortController();
    const { signal } = poll;
    let timer: ReturnType<typeof setTimeout>;
    async function tick() {
      try {
        const data = await request<BotMemoryOverview>('', 'GET', undefined, signal);
        if (!signal.aborted) receivePoll(data);
      } catch {
        // A transient read failure says nothing about the background job. Retry on the next tick.
      }
      if (!signal.aborted) timer = setTimeout(tick, 2500);
    }
    timer = setTimeout(tick, 2500);
    return () => {
      clearTimeout(timer);
      poll.abort();
    };
  }, [active, running, busy, base]);
  useEffect(() => {
    if (!dirty) return;
    return setLeaveGuard(() => ({
      title: t('discard'),
      message: t('discardHint'),
      confirmLabel: t('discard'),
    }));
  }, [dirty]);
  useEffect(() => {
    if (!dirtyRef) return;
    dirtyRef.current = dirty;
    return () => {
      dirtyRef.current = false;
    };
  }, [dirty, dirtyRef]);
  useEffect(() => {
    if (!dirty || typeof window === 'undefined') return;
    function warn(e: BeforeUnloadEvent) {
      e.preventDefault();
      e.returnValue = true;
    }
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  async function run(key: string, work: () => Promise<void>) {
    if (locked.current || controller.current.signal.aborted) return;
    const signal = key === 'compile' ? tab.current.signal : controller.current.signal;
    locked.current = true;
    setBusy(key);
    setActionError('');
    try {
      await work();
    } catch (e) {
      if (!signal.aborted) {
        setActionError(message(e));
        toast(message(e), { kind: 'error' });
      }
    } finally {
      locked.current = false;
      setBusy('');
    }
  }
  async function configure(
    action: 'enable' | 'disable' | 'settings',
    body: UpdateBotMemorySettingsRequest | EnableBotMemoryRequest,
  ) {
    await run(action, async () => {
      const data = await request<ConfigResult>('/' + action, action === 'settings' ? 'PUT' : 'POST', body);
      if (data.compiledWiki !== undefined) patchBot(providerBotKey(bot), { compiledWiki: data.compiledWiki });
      apply(data, path);
      if (action === 'settings') toast(t('updated'), { kind: 'success' });
      if (action !== 'settings') refreshBot?.();
    });
  }
  async function disable() {
    if (await ask(disableLabel, useSharedMemory ? 'useSharedMemoryHint' : 'disableHint'))
      await configure('disable', {});
  }
  function save(d: Draft, original?: BotMemoryPageDetail) {
    if (!valid(d)) return;
    void run('save', async () => {
      const result =
        !original && later
          ? await request<{ ok: true; path: string; entry: BotMemoryEntrySummary }>('/notes', 'POST', {
              title: d.title,
              body: d.body,
              kind: d.category,
            } satisfies AddBotMemoryNoteRequest)
          : await request<BotMemoryPageDetail>('/page', 'PUT', {
              ...d,
              ...(original ? { path: original.path, expectedEtag: original.etag } : {}),
              ...(original && d.body === original.body && d.title === original.title
                ? { summary: original.summary }
                : {}),
            } satisfies SaveBotMemoryPageRequest);
      setAdding(undefined);
      setEdit(undefined);
      setQuery('');
      await load(result.path);
      toast(t('saved'), { kind: 'success' });
    });
  }
  useEffect(() => {
    if (!active || !edit || !page || typeof window === 'undefined') return;
    const shortcut = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        save(edit, page);
      }
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  });
  function relative(date: string) {
    const minutes = Math.floor((Date.now() - Date.parse(date)) / 60000);
    if (!Number.isFinite(minutes) || minutes < 1) return t('now');
    const unit = minutes < 60 ? 'minute' : minutes < 1440 ? 'hour' : 'day';
    return new Intl.RelativeTimeFormat(ui.locale).format(
      -Math.floor(minutes / (unit === 'day' ? 1440 : unit === 'hour' ? 60 : 1)),
      unit,
    );
  }
  const problem = actionError && (
    <div className="bm-mem-error" role="alert">
      {actionError}
    </div>
  );
  if (error)
    return (
      <div className="bm-mem-empty" role="alert">
        {error}
        <button onClick={() => void load(path)}>{t('retry')}</button>
      </div>
    );
  if (!overview)
    return (
      <div className="bm-mem-empty" role="status">
        <span className="bm-mem-spinner" />
        {t('loading')}
      </div>
    );
  const o = overview;
  const pendingProposal = o.pendingProposal?.status === 'pending' ? o.pendingProposal : null;
  const proposalStoreCorrupted = o.issueCode === 'proposal_store_corrupted';
  const useSharedMemory = o.source === 'bot' && !!o.inheritedGlobalRoot;
  const disableLabel = useSharedMemory ? 'useSharedMemory' : o.needsRepair ? 'unbind' : 'disable';
  const blocked = !!busy || !!edit;
  const reason = t(reasonKey(compiler.unavailableReason));
  const notice = !compiler.available && (
    <div className="bm-mem-notice" role="status">{reason}{t(o.enabled ? 'manual' : 'manualIntro')}</div>
  );
  function resolveProposal(proposal: BotMemoryProposal, decision: 'approve' | 'reject', choices?: Array<'write' | 'skip' | 'never'>) {
    return run(`proposal-${decision}`, async () => {
      try {
        const result = await request<ResolveBotMemoryProposalResponse>(
          `/proposals/${encodeURIComponent(proposal.id)}/${decision}`,
          'POST',
          choices ? { choices } : {},
        );
        apply(result.overview, path);
        const resolvedChoices = result.proposal.submittedChoices ?? choices ?? proposal.submittedChoices;
        const message = result.proposal.status === 'rejected'
          ? resolvedChoices?.length && resolvedChoices.every((choice) => choice === 'never') ? 'proposalNeverRecorded'
            : resolvedChoices?.some((choice) => choice === 'never') ? 'proposalRejectedMixed' : 'proposalRejected'
          : result.proposal.status === 'applied'
            ? resolvedChoices?.some((choice) => choice !== 'write') ? 'proposalPartiallyApplied' : 'proposalApproved'
            : 'unchanged';
        toast(t(message), { kind: 'success' });
      } catch (e) {
        // A failed write may have completed rollback and released saved choices.
        // Refresh so a proposal loaded during recovery becomes editable again.
        await load(path);
        throw e;
      }
    });
  }
  function compile() {
    return run('compile', async () => {
      const baseline = overview?.compiler?.runSeq;
      const result = await request<CompileBotMemoryResponse>('/compile', 'POST', {}, tab.current.signal);
      const status = result.overview.compiler;
      if (result.started) {
        apply(result.overview, path, true, {
          runSeq: baseline,
          runId: isCompilerRunning(status) || status?.runId !== compiler.runId ? status?.runId : undefined,
        });
      } else {
        apply(result.overview, path, true);
        if (isCompilerRunning(status) !== true) toast(t('unchanged'), { kind: 'success' });
      }
    });
  }
  if (!o.enabled || o.needsRepair) {
    const repair = o.needsRepair;
    const offer = o.traceSupported && !o.traceEnabled && !o.hasSavedTracePolicy;
    return (
      <div className="bm-mem-onboarding">
        <div className="bm-mem-book" data-repair={repair}>
          <svg
            width="25"
            height="25"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14" />
          </svg>
        </div>
        <h2>{repair ? t('repair') : t('start', { name: bot.botName || bot.larkAppId })}</h2>
        {(repair || compiler.available) && <p>{t(repair ? 'repairHint' : 'intro')}</p>}
        {notice}
        {o.traceSupported &&
          (offer ? (
            <div className="bm-mem-toggle-field">
              <label>
                <input
                  type="checkbox"
                  checked={includePrivate}
                  disabled={blocked}
                  aria-describedby={privateHintId}
                  onChange={(e) => setPrivate(e.target.checked)}
                />
                {t('private')}
              </label>
              <small id={privateHintId} className="bm-mem-field-hint">{t('privateHint')}</small>
            </div>
          ) : (
            <span>{t('preserve')}</span>
          ))}
        {o.globalConfigUnreadable && (
          <div role="alert" className="bm-mem-error">
            {t('error.global_config_unreadable')}
          </div>
        )}
        {problem}
        <div className="bm-mem-row">
          <button
            className="bm-mem-primary"
            disabled={blocked || o.globalConfigUnreadable}
            onClick={() => void configure('enable', offer ? { includePrivate } : {})}
          >
            {t(busy === 'enable' ? 'enabling' : repair ? 'rebuild' : 'enable')}
          </button>
          {repair && o.source === 'bot' && (
            <button disabled={blocked || running} onClick={disable}>
              {t(disableLabel)}
            </button>
          )}
        </div>
        <small>{t(repair && o.source === 'global' ? 'global' : 'hint')}</small>
      </div>
    );
  }
  const pending = o.stats.inboxCount + o.stats.pendingTraceCount;
  const search = query.trim().toLowerCase();
  const matches = o.entries.filter((e) =>
    [e.title, e.summary, e.path === 'index.md' ? t('index') : ''].some((s) => s.toLowerCase().includes(search)),
  );
  const visible = matches.filter((e) => e.kind !== 'meta');
  const index = matches.find((e) => e.path === 'index.md');
  const files = matches.filter((e) => e.kind === 'meta' && e.path !== 'index.md');
  const item = (e: BotMemoryEntrySummary) => (
    <button
      key={e.path}
      className="bm-mem-item"
      aria-current={e.path === path}
      disabled={!!busy && busy !== 'compile'}
      onClick={async () => {
        if (await leave()) void select(e.path);
      }}
    >
      <span>{e.path === 'index.md' ? t('index') : e.title}</span>
      {e.kind !== 'meta' && <small>{e.summary || relative(e.updatedAt)}</small>}
    </button>
  );
  return (
    <>
      <header className="bm-mem-header">
        <div className="bm-mem-row">
          <span className="bm-mem-enabled">{t('enabled')}</span>
          {o.autoCompile.enabled && compiler.available && (
            <span className="bm-mem-badge">{scheduleBadgeLabel(o.autoCompile, t)}</span>
          )}
          {running && (
            <span className="bm-mem-running" role="status">
              <span className="bm-mem-spinner" aria-hidden="true" />{t('running')}
            </span>
          )}
          {o.source === 'global' && <span className="bm-mem-badge">{t('shared')}</span>}
          <span>{t('count', { n: o.stats.pageCount })}</span>
          <span aria-hidden="true">·</span>
          <span className={pending ? 'bm-mem-highlight' : ''}>{t('pending', { n: pending })}</span>
          <span aria-hidden="true">·</span>
          <span className="bm-mem-last">
            {o.stats.lastCompiledAt
              ? t('last', { time: relative(o.stats.lastCompiledAt) })
              : t('neverCompiled')}
          </span>
        </div>
        <div className="bm-mem-row">
          <button
            className="bm-mem-primary"
            disabled={blocked}
            onClick={() => {
              setLater(false);
              setAdding(blank);
              setActionError('');
            }}
          >
            {t('add')}
          </button>
          <button
            disabled={blocked || running || !compiler.available || !!pendingProposal || proposalStoreCorrupted}
            title={
              !compiler.available
                ? reason
                : proposalStoreCorrupted
                  ? tr(memoryErrorKey('proposal_store_corrupted'))
                  : pendingProposal
                    ? t('proposalPendingHint')
                    : undefined
            }
            onClick={compile}
          >
            {t(running || busy === 'compile' ? 'compiling' : 'compile')}
            {pending > 0 && <span className="bm-mem-count">{pending}</span>}
          </button>
          <button type="button" aria-expanded={advanced} data-action="memory-advanced-settings" onClick={() => setAdvanced(!advanced)}>
            {t('advanced')}
          </button>
        </div>
      </header>
      {notice}
      {proposalStoreCorrupted && (
        <div className="bm-mem-notice" role="alert">
          <span>{tr(memoryErrorKey('proposal_store_corrupted'))}</span>
        </div>
      )}
      {compiler.available && !running && compilerError && (
        <div className="bm-mem-notice" role="alert">
          <span>{tr(memoryErrorKey(compilerError))}</span>
          <button disabled={blocked} onClick={compile}>{t('retry')}</button>
        </div>
      )}
      {!adding && !history && problem}
      {pendingProposal && (
        <ProposalCard
          key={pendingProposal.id}
          proposal={pendingProposal}
          blocked={blocked}
          relative={relative}
          onApprove={() => void resolveProposal(pendingProposal, 'approve')}
          onReject={() => void resolveProposal(pendingProposal, 'reject')}
          onSubmit={(choices) => void resolveProposal(pendingProposal, 'approve', choices)}
        />
      )}
      {advanced && (
        <Settings
          key={JSON.stringify([o.root, o.maxIndexLines, o.maxIndexBytes])}
          o={o}
          blocked={blocked}
          save={(body) => configure('settings', body)}
          disable={disable}
          disableLabel={disableLabel}
          history={() => run('history', async () => setHistory(await request<BotMemoryHistoryResult>('/history')))}
          check={() => run('lint', async () => setLint(await request<LintBotMemoryResult>('/lint', 'POST', {})))}
          lint={lint}
        />
      )}
      <div className="bm-mem-workspace">
        <aside className="bm-mem-sidebar">
          <div className="bm-mem-search">
            <input
              aria-label={t('search')}
              placeholder={t('search')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <button aria-label={t('clear')} onClick={() => setQuery('')}>
                ×
              </button>
            )}
          </div>
          <div className="bm-mem-list">
            {!visible.length && <p>{t(search ? 'noMatch' : 'empty')}</p>}
            {groups.map((g) => {
              const rows = visible.filter((e) => group(e) === g);
              return rows.length ? (
                <div key={g}>
                  <h3>{t(g)}</h3>
                  {rows.map(item)}
                </div>
              ) : null;
            })}
            <div className="bm-mem-meta">
              {index && item(index)}
              {files.length > 0 && (
                <button className="bm-mem-link" onClick={() => setSystem(!system)}>
                  {t(system ? 'hide' : 'show')}
                </button>
              )}
              {system && files.map(item)}
            </div>
          </div>
        </aside>
        <div className="bm-mem-editor-pane">
          {pageError ? (
            <div className="bm-mem-empty" role="alert">
              {pageError}
              <button onClick={() => select(path)}>{t('retry')}</button>
            </div>
          ) : !page ? (
            <div className="bm-mem-empty">{t(path ? 'loading' : 'select')}</div>
          ) : edit ? (
            <fieldset disabled={!!busy} className="bm-mem-edit">
              <div className="bm-mem-row">
                <input
                  required
                  aria-label={t('name')}
                  value={edit.title}
                  onChange={(e) => setEdit({ ...edit, title: e.target.value })}
                />
                <select
                  aria-label={t('category')}
                  value={edit.category}
                  onChange={(e) => setEdit({ ...edit, category: e.target.value as BotMemoryCategory })}
                >
                  {categories.map((c) => (
                    <option key={c} value={c}>
                      {t(c)}
                    </option>
                  ))}
                </select>
                <button onClick={() => void leave()}>{t('cancel')}</button>
                <button disabled={!valid(edit)} className="bm-mem-primary" onClick={() => save(edit, page)}>
                  {t('save')}
                </button>
              </div>
              <textarea
                aria-label={t('body')}
                value={edit.body}
                onChange={(e) => setEdit({ ...edit, body: e.target.value })}
              />
            </fieldset>
          ) : (
            <>
              <div className="bm-mem-heading">
                <div>
                  <h2>{page.path === 'index.md' ? t('index') : page.title}</h2>
                  <div className="bm-mem-row">
                    <span className="bm-mem-badge">{t(group(page))}</span>
                    {t('pageUpdated', { time: relative(page.updatedAt), n: page.lineCount })}
                  </div>
                </div>
                <div className="bm-mem-row">
                  {page.editable && (
                    <button
                      disabled={blocked}
                      onClick={() => {
                        setActionError('');
                        setEdit({ title: page.title, body: page.body, category: page.category ?? 'topic' });
                      }}
                    >
                      {t('edit')}
                    </button>
                  )}
                  {page.deletable && (
                    <button
                      disabled={blocked}
                      className="bm-mem-danger"
                      onClick={async () => {
                        if (await ask('delete', 'deleteHint', page.title))
                          void run('delete', async () => {
                            await request(
                              '/page?path=' +
                                encodeURIComponent(page.path) +
                                '&etag=' +
                                encodeURIComponent(page.etag),
                              'DELETE',
                            );
                            await load();
                          });
                      }}
                    >
                      {t('delete')}
                    </button>
                  )}
                </div>
              </div>
              <article
                className="bm-mem-body"
                key={page.path}
                dangerouslySetInnerHTML={{ __html: previewMarkdownHtml(page.body) }}
              />
            </>
          )}
        </div>
      </div>
      {adding && (
        <ModalDialog
          className="bm-mem-dialog"
          open={active}
          aria-label={t('new')}
          onRequestClose={closeDraft}
        >
          <fieldset className="bm-mem-stack" disabled={!!busy}>
            <h2>{t('new')}</h2>
            <label>
              {t('name')}
              <input
                autoFocus
                required
                value={adding.title}
                placeholder={t('example')}
                onChange={(e) => setAdding({ ...adding, title: e.target.value })}
              />
            </label>
            <label>
              {t('body')}
              <textarea
                rows={6}
                required
                placeholder={t('placeholder')}
                value={adding.body}
                onChange={(e) => setAdding({ ...adding, body: e.target.value })}
              />
            </label>
            <div role="group" aria-label={t('category')} className="bm-mem-row">
              {categories.map((c) => (
                <button
                  key={c}
                  aria-pressed={adding.category === c}
                  onClick={() => setAdding({ ...adding, category: c })}
                >
                  {t(c)}
                </button>
              ))}
            </div>
            <label>
              <input type="checkbox" checked={later} onChange={(e) => setLater(e.target.checked)} />
              {t('later')}
            </label>
            {problem}
            <footer className="bm-mem-row">
              <button onClick={closeDraft}>
                {t('cancel')}
              </button>
              <button className="bm-mem-primary" disabled={!valid(adding)} onClick={() => save(adding)}>
                {t('saveNew')}
              </button>
            </footer>
          </fieldset>
        </ModalDialog>
      )}
      {history && (
        <ModalDialog
          className="bm-mem-dialog"
          open={active}
          aria-label={t('history')}
          onRequestClose={() => {
            if (!busy) setHistory(undefined);
          }}
        >
          <div className="bm-mem-stack">
            <h2>{t('history')}</h2>
            {problem}
            {!history.commits.length && t('emptyHistory')}
            {history.commits.slice(0, 30).map((c) => (
              <div className="bm-mem-version" key={c.sha}>
                <div>
                  <small>{new Date(c.date).toLocaleString(ui.locale)}</small>
                  <div>{c.message}</div>
                </div>
                <button
                  disabled={blocked || running}
                  onClick={async () => {
                    if (await ask('restore', 'restoreHint'))
                      void run('rollback', async () => {
                        const result = await request<{
                          ok: true;
                          overview: BotMemoryOverview;
                          restoredSha: string;
                          newCommitSha: string;
                        }>('/rollback', 'POST', { sha: c.sha });
                        setHistory(undefined);
                        apply(result.overview, path);
                      });
                  }}
                >
                  {t('restore')}
                </button>
              </div>
            ))}
            <button disabled={blocked} onClick={() => setHistory(undefined)}>
              {t('close')}
            </button>
          </div>
        </ModalDialog>
      )}
    </>
  );
}

function ProposalCard({
  proposal,
  blocked,
  relative,
  onApprove,
  onReject,
  onSubmit,
}: {
  proposal: BotMemoryProposal;
  blocked: boolean;
  relative(date: string): string;
  onApprove(): void;
  onReject(): void;
  onSubmit(choices: Array<'write' | 'skip' | 'never'>): void;
}) {
  const t = useMemoryText();
  const [expanded, setExpanded] = useState<Record<number, boolean>>(() => {
    const init: Record<number, boolean> = {};
    proposal.changes.forEach((_, idx) => {
      if (idx < 2) init[idx] = true;
    });
    return init;
  });
  const [choices, setChoices] = useState<Array<'write' | 'skip' | 'never'>>(
    () => proposal.submittedChoices ?? proposal.changes.map(() => 'write'),
  );
  useEffect(() => {
    if (proposal.submittedChoices) setChoices([...proposal.submittedChoices]);
  }, [proposal.submittedChoices]);
  const savedChoices = proposal.submittedChoices;
  const visibleChoices = savedChoices ?? choices;
  const createdCount = proposal.changes.filter((c) => c.action === 'create').length;
  const updatedCount = proposal.changes.filter((c) => c.action === 'update').length;
  return (
    <section className="bm-mem-proposal" aria-label={t('proposalTitle')}>
      <div className="bm-mem-proposal-header">
        <div>
          <h3 className="bm-mem-proposal-title">{t('proposalTitle')}</h3>
          <div className="bm-mem-row">
            <span>
              {t('proposalSummary', {
                created: createdCount,
                updated: updatedCount,
                traces: proposal.processedTraceSessionIds.length,
                inbox: proposal.processedInboxPaths.length,
              })}
            </span>
            <span aria-hidden="true">·</span>
            <small>{relative(proposal.createdAt)}</small>
            {proposal.cardMessageId && (
              <span className="bm-mem-badge">{t('proposalCardSent')}</span>
            )}
          </div>
        </div>
        <div className="bm-mem-row">
          {proposal.changes.length > 0 && <button type="button" className="bm-mem-primary" disabled={blocked} onClick={() => onSubmit(visibleChoices)}>{t('submitChoices')}</button>}
          <button
            type="button"
            disabled={blocked || !!savedChoices?.some((choice) => choice !== 'write')}
            onClick={onApprove}
          >
            {t('allWrite')}
          </button>
          {proposal.changes.length > 0 ? <button type="button" disabled={blocked || !!savedChoices?.some((choice) => choice !== 'never')}
            onClick={() => onSubmit(proposal.changes.map(() => 'never'))}>
            {t('allSkip')}
          </button> : <button type="button" disabled={blocked || !!savedChoices} onClick={onReject}>{t('choiceSkip')}</button>}
        </div>
      </div>
      <p>{t('choiceNeverHint')}</p>
      {(proposal.suppressed?.length ?? 0) > 0 && <div>
        <strong>{t('suppressedCount', { n: proposal.suppressed!.length })}</strong>
        {proposal.suppressed!.flatMap((item, index) => item.matches.map((match, matchIndex) => <p key={`${index}-${matchIndex}`}>
          {t('suppressionReason', { title: item.title, rejection: match.rejectionTitle })}
        </p>))}
      </div>}
      <div className="bm-mem-proposal-list">
        {proposal.changes.map((change, idx) => {
          const isOpen = !!expanded[idx];
          const diffLines = change.diffPreview ? change.diffPreview.split('\n') : [];
          return (
            <div className="bm-mem-proposal-item" key={`${change.path}-${idx}`}>
              <div className="bm-mem-proposal-item-head">
                <div className="bm-mem-proposal-item-meta">
                  <span
                    className={`bm-mem-badge ${
                      change.action === 'create' ? 'bm-mem-diff-badge-create' : 'bm-mem-diff-badge-update'
                    }`}
                  >
                    {t(change.action === 'create' ? 'proposalCreate' : 'proposalUpdate')}
                  </span>
                  <span>{t(change.category)}</span>
                  <strong>{change.title}</strong>
                  <code>{change.path}</code>
                  <span className="bm-mem-diff-stats">
                    (+{change.addedLines} / -{change.removedLines})
                  </span>
                </div>
                <button
                  type="button"
                  aria-expanded={isOpen}
                  onClick={() => setExpanded((prev) => ({ ...prev, [idx]: !prev[idx] }))}
                >
                  {t(isOpen ? 'proposalCollapseDiff' : 'proposalExpandDiff')}
                </button>
              </div>
              {change.summary && <p className="bm-mem-proposal-summary">{change.summary}</p>}
              <label className="bm-mem-proposal-choice">{t('choiceLabel')}
                <select value={visibleChoices[idx]} disabled={blocked || !!savedChoices} onChange={(event) => {
                  const value = event.target.value as 'write' | 'skip' | 'never';
                  setChoices((current) => current.map((choice, index) => index === idx ? value : choice));
                }}>
                  <option value="write">{t('choiceWrite')}</option>
                  {savedChoices?.[idx] === 'skip' && <option value="skip">{t('choiceSkip')}</option>}
                  <option value="never">{t('choiceNever')}</option>
                </select>
              </label>
              {isOpen && (
                diffLines.length > 0 ? (
                  <pre className="bm-mem-diff">
                    {diffLines.map((line, lineIdx) => (
                      <span key={lineIdx} className={diffLineClass(line)}>
                        {line}
                      </span>
                    ))}
                  </pre>
                ) : (
                  <div className="bm-mem-proposal-empty-diff">{t('proposalEmptyDiff')}</div>
                )
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function Settings({
  o,
  blocked,
  save,
  disable,
  disableLabel,
  history,
  check,
  lint,
}: {
  o: BotMemoryOverview;
  blocked: boolean;
  save(body: UpdateBotMemorySettingsRequest): void;
  disable(): void;
  disableLabel: string;
  history(): void;
  check(): void;
  lint?: LintBotMemoryResult;
}) {
  const t = useMemoryText();
  const privateHintId = useId();
  const [root, setRoot] = useState(o.root ?? '');
  const [lines, setLines] = useState(String(o.maxIndexLines ?? ''));
  const [bytes, setBytes] = useState(String(o.maxIndexBytes ?? ''));
  const [rules, setRules] = useState(o.extractionRules ?? '');
  useEffect(() => { setRules(o.extractionRules ?? ''); }, [o.extractionRules]);
  const ruleBytes = new TextEncoder().encode(rules).length;
  const ruleError = !rules.trim() ? t('rulesEmpty') : ruleBytes > 16_000 ? t('rulesTooLong') : '';
  const ac = o.autoCompile;
  const scheduleMode = effectiveScheduleMode(ac);
  const weekdays = effectiveWeekdays(ac);
  const time = effectiveTime(ac);
  const timezone = effectiveTimeZone(ac);
  const approvalMode = effectiveApprovalMode(ac);
  const [timeDraft, setTimeDraft] = useState(time);
  useEffect(() => {
    setTimeDraft(time);
  }, [time]);
  const trimmedRoot = root.trim();
  const canSaveStorage = !!trimmedRoot && (
    trimmedRoot !== (o.root ?? '') ||
    lines !== String(o.maxIndexLines ?? '') ||
    bytes !== String(o.maxIndexBytes ?? '')
  );
  const intervals = [...new Set([15, 30, 60, 180, 360, 720, 1440, ac.intervalMinutes])].sort((a, b) => a - b);
  function updateAutoCompile(patch: Partial<BotMemoryAutoCompileConfig>) {
    save({ autoCompile: { ...ac, ...patch } });
  }
  function toggleWeekday(day: number) {
    const exists = weekdays.includes(day);
    if (exists && weekdays.length <= 1) return;
    const next = exists ? weekdays.filter((d) => d !== day) : [...weekdays, day].sort((a, b) => a - b);
    updateAutoCompile({ scheduleMode: 'weekly', weekdays: next, time, timezone });
  }
  return (
    <fieldset className="bm-mem-advanced" disabled={blocked}>
      <div className="bm-mem-schedule-group">
        <div className="bm-mem-row">
          <label>
            <input
              type="checkbox"
              role="switch"
              checked={ac.enabled}
              onChange={(e) => updateAutoCompile({ enabled: e.target.checked })}
            />
            {t('auto')}
          </label>
          {o.compiler?.available === false && <small>{t(reasonKey(o.compiler.unavailableReason))}</small>}
        </div>
        <div className="bm-mem-row">
          <span>{t('scheduleMode')}</span>
          <div className="bm-mem-segmented" role="group" aria-label={t('scheduleMode')}>
            {(['daily', 'weekly', 'interval'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                aria-pressed={scheduleMode === mode}
                onClick={() => {
                  if (mode === scheduleMode) return;
                  if (mode === 'daily') {
                    updateAutoCompile({ scheduleMode: 'daily', time, timezone });
                  } else if (mode === 'weekly') {
                    updateAutoCompile({ scheduleMode: 'weekly', weekdays, time, timezone });
                  } else {
                    updateAutoCompile({ scheduleMode: 'interval', intervalMinutes: ac.intervalMinutes });
                  }
                }}
              >
                {t(mode === 'daily' ? 'scheduleDaily' : mode === 'weekly' ? 'scheduleWeekly' : 'scheduleInterval')}
              </button>
            ))}
          </div>
        </div>
        {scheduleMode === 'interval' ? (
          <div className="bm-mem-row">
            <span className="bm-mem-interval">
              <select
                aria-label={t('auto')}
                value={ac.intervalMinutes}
                onChange={(e) => updateAutoCompile({ intervalMinutes: Number(e.target.value) })}
              >
                {intervals.map((n) => (
                  <option key={n} value={n}>
                    {intervalLabel(n, t)}
                  </option>
                ))}
              </select>
            </span>
          </div>
        ) : (
          <>
            {scheduleMode === 'weekly' && (
              <div className="bm-mem-weekdays" role="group" aria-label={t('weekdays')}>
                {weekdayOrder.map((day) => {
                  const selected = weekdays.includes(day);
                  return (
                    <button
                      key={day}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => toggleWeekday(day)}
                    >
                      {t(`weekday.${day}`)}
                    </button>
                  );
                })}
                <small>{t('weekdaysMin')}</small>
              </div>
            )}
            <div className="bm-mem-time-row">
              <label>
                {t('scheduleTime')}
                <input
                  type="time"
                  value={timeDraft}
                  onChange={(e) => {
                    const next = e.target.value;
                    setTimeDraft(next);
                    if (/^\d{2}:\d{2}$/.test(next)) {
                      updateAutoCompile({ scheduleMode, time: next, timezone, ...(scheduleMode === 'weekly' ? { weekdays } : {}) });
                    }
                  }}
                />
              </label>
              <span>{t('scheduleTimezone', { tz: timezone })}</span>
            </div>
          </>
        )}
        <div className="bm-mem-row">
          <span>{t('approvalMode')}</span>
          <div className="bm-mem-approval-options" role="group" aria-label={t('approvalMode')}>
            {(['manual', 'auto'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                aria-pressed={approvalMode === mode}
                onClick={() => {
                  if (mode !== approvalMode) updateAutoCompile({ approvalMode: mode });
                }}
              >
                {t(mode === 'manual' ? 'approvalManual' : 'approvalAuto')}
              </button>
            ))}
          </div>
        </div>
      </div>
      <details data-section="memory-rules">
        <summary>{t('extractionRules')}</summary>
        <form onSubmit={(e) => { e.preventDefault(); if (!ruleError) save({ extractionRules: rules }); }}>
          <label>
            {t('extractionRules')}
            <textarea value={rules} onChange={(e) => setRules(e.target.value)} rows={10} />
          </label>
          {ruleError && <p role="alert">{ruleError}</p>}
          <div className="bm-mem-row">
            <button type="submit" disabled={!!ruleError || rules === o.extractionRules}>{t('save')}</button>
            <button type="button" disabled={!o.extractionRulesCustomized} onClick={() => save({ extractionRules: null })}>{t('rulesReset')}</button>
          </div>
        </form>
        <details><summary>{t('fixedRules')}</summary><pre style={{ whiteSpace: 'pre-wrap' }}>{o.fixedExtractionRules}</pre></details>
      </details>
      <section data-section="memory-rejections">
        <h3>{t('rejections')}</h3>
        {(o.rejections ?? []).length === 0 && <p>{t('rejectionsEmpty')}</p>}
        {(o.rejections ?? []).map((entry) => (
          <div className="bm-mem-row" key={entry.id}>
            <span>{entry.title} · {entry.summary}</span>
            <button type="button" onClick={() => save({ removeRejectionId: entry.id })}>{t('removeRejection')}</button>
          </div>
        ))}
        {(o.lastSuppressed?.length ?? 0) > 0 && <div>
          <strong>{t('suppressedCount', { n: o.lastSuppressed.length })}</strong>
          {o.lastSuppressed.flatMap((item, index) => item.matches.map((match, matchIndex) => <p key={`${index}-${matchIndex}`}>
            {t('suppressionReason', { title: item.title, rejection: match.rejectionTitle })}
          </p>))}
        </div>}
      </section>
      {o.traceSupported && (
        <div className="bm-mem-toggle-field">
          <label>
            <input
              type="checkbox"
              role="switch"
              checked={o.traceIncludePrivate}
              aria-describedby={privateHintId}
              onChange={(e) => save({ traceIncludePrivate: e.target.checked })}
            />
            {t('private')}
          </label>
          <small id={privateHintId} className="bm-mem-field-hint">{t('privateHint')}</small>
        </div>
      )}
      <details data-section="memory-storage">
        <summary>{t('custom')}</summary>
        <div className="bm-mem-root-row">
          <span>{t('currentRoot')}</span>
          <code>{o.root}</code>
          <button
            type="button"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(o.root ?? '');
                toast(t('copied'));
              } catch {
                toast(t('copyError'), { kind: 'error' });
              }
            }}
          >
            {t('copy')}
          </button>
        </div>
        <form
          className="bm-mem-row"
          onSubmit={(e) => {
            e.preventDefault();
            if (canSaveStorage)
              save({
                compiledWiki: {
                  root: trimmedRoot,
                  maxIndexLines: lines ? Number(lines) : undefined,
                  maxIndexBytes: bytes ? Number(bytes) : undefined,
                },
              });
          }}
        >
          <label>
            {t('root')}
            <input required value={root} onChange={(e) => setRoot(e.target.value)} />
          </label>
          <label>
            {t('lines')}
            <input
              type="number"
              min={1}
              max={WIKI_L1_HARD_MAX_LINES}
              value={lines}
              data-input="memorySettingsMaxLines"
              onChange={(e) => setLines(e.target.value)}
            />
          </label>
          <label>
            {t('bytes')}
            <input
              type="number"
              min={1024}
              max={WIKI_L1_HARD_MAX_BYTES}
              value={bytes}
              onChange={(e) => setBytes(e.target.value)}
            />
          </label>
          <button type="submit" disabled={!canSaveStorage}>{t('save')}</button>
        </form>
      </details>
      <div className="bm-mem-row">
        <button onClick={history}>{t('history')}</button>
        <button onClick={check}>{t('lint')}</button>
        {o.source === 'bot' ? (
          <button className="bm-mem-danger" disabled={o.compiler?.status === 'running'} onClick={disable}>
            {t(disableLabel)}
          </button>
        ) : (
          t('global')
        )}
      </div>
      {lint && (
        <div role="status">
          {lint.passed
            ? t('pass', { n: lint.warnings.length })
            : t('fail', { n: lint.errors.length, m: lint.warnings.length })}
          {[...lint.errors, ...lint.warnings].map((issue, i) => (
            <div key={i}>
              {issue.file} {issue.message}
            </div>
          ))}
        </div>
      )}
    </fieldset>
  );
}
