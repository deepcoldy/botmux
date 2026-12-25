import { DropdownField } from './field-controls.js';
import { confirm } from './confirm-modal.js';
import { Html } from './dashboard-components.js';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { BotDefaultsRow } from './bot-defaults.js';
import type { BotDefaultsDeepLink, ImprovementView } from './bot-defaults-page.js';
import { fetchGroupsSnapshot, type GroupsSnapshot } from './groups-api.js';
import { ModalDialog } from './modal-dialog.js';
import { StartupBlockedNotice } from './bot-profile-ui.js';
import { useT } from './react-hooks.js';
import { botAvatarHtml, ownLabel } from './ui.js';

type Proposal = ImprovementView['proposals'][number];
export interface OncallReviewPanel {
  editor: ReactNode;
  history: ReactNode;
  view: ImprovementView | null;
  saved: BotDefaultsRow['oncallSelfImprovement'];
  pendingCount: number;
  loading: boolean;
  accessNeeded: boolean;
  accessReason: string;
  failure?: string;
  runReason: string;
  run(): void;
  notice: string;
  running: boolean;
  busy: boolean;
  runNotice: string;
  schedule: string;
  proposalLabel(state: Proposal['state']): string;
  firstPage(): void;
  preview(proposal: Proposal): ReactNode;
}

const pages = ['home', 'groups', 'automation', 'traces', 'review', 'feedback'] as const;
export type OncallWorkbenchPage = typeof pages[number];
type Page = OncallWorkbenchPage;
const icons = {
  traces: 'M2 12h5l3-8 4 16 3-8h5',
  folder: 'M3 5h6l2 2h10v12H3z',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0 M15 15l6 6',
  back: 'M20 12H4m7-7-7 7 7 7',
  home: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  groups: 'M2 21v-2a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v2 M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M17 4a4 4 0 0 1 0 7 M18 14q4 1 4 6',
  automation: 'M14 2 3 14h8l-1 8 11-13h-8z',
  review: 'M10 3Q9 11 2 12q7 1 8 9 1-8 8-9-7-1-8-9Z M19 2v6M16 5h6 M19 17v5m-2.5-2.5h5',
  feedback: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M8 14q4 5 8 0 M9 9v1 M15 9v1',
  settings: 'M3 5h5m4 0h9 M3 12h12m4 0h2 M3 19h3m4 0h11 M8 3h4v4H8z M15 10h4v4h-4z M6 17h4v4H6z',
  clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M12 6v6l4 2',
  chat: 'M21 11a9 9 0 0 1-13 8L3 21l1-5A9 9 0 1 1 21 11Z M8 11h.1m4 0h.1m4 0h.1',
  inbox: 'M3 13l4-9h10l4 9v7H3z M3 13h5l2 3h4l2-3h5',
  check: 'M4 12l5 5L20 6', play: 'M6 3v18l14-9Z', arrow: 'm9 6 6 6-6 6', plus: 'M12 4v16M4 12h16',
  close: 'm6 6 12 12M18 6 6 18',
};

function icon(name: keyof typeof icons) {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.65"
    strokeLinecap="round" strokeLinejoin="round" fill="none"><path d={icons[name]} /></svg>;
}

export function OncallSheet({ title, children, close }: { title: string; children: ReactNode; close(): void }) {
  const tr = useT();
  return <ModalDialog className="oc-sheet" open aria-label={title} onRequestClose={close}>
    <div><header><h3>{title}</h3><button type="button" className="oc-link" aria-label={tr('oncallBoard.close')} onClick={close}>{icon('close')}</button></header>
      {children}</div>
  </ModalDialog>;
}

export function OncallGroups({ bot, refreshBot }: { bot: BotDefaultsRow; refreshBot?(): void }) {
  const tr = useT();
  const [snapshot, setSnapshot] = useState<GroupsSnapshot>();
  const [limit, setLimit] = useState(8);
  const [query, setQuery] = useState('');
  const [edit, setEdit] = useState<{ id: string; name: string; bound: boolean; dir: string }>();
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const appId = bot.larkAppId;
  const confirmAbortRef = useRef<AbortController | null>(null);
  const scopeRef = useRef(0);

  useEffect(() => {
    scopeRef.current += 1;
    confirmAbortRef.current?.abort();
    confirmAbortRef.current = null;
    return () => {
      scopeRef.current += 1;
      confirmAbortRef.current?.abort();
      confirmAbortRef.current = null;
    };
  }, [appId, edit?.id]);

  useEffect(() => {
    let current = true;
    setSnapshot(undefined);
    setError('');
    void fetchGroupsSnapshot({ force: revision > 0 }).then(data => {
      if (!current) return;
      if (data.unavailableBotIds?.includes(appId)) setError(tr('oncallBoard.loadError'));
      else setSnapshot(data);
    }, () => { if (current) setError(tr('oncallBoard.loadError')); });
    return () => { current = false; };
  }, [appId, revision, tr]);

  const groups = (snapshot?.chats ?? []).flatMap(chat => {
    const member = chat.memberBots.find(item => item.larkAppId === appId && item.inChat && !item.error);
    if (!member || chat.sessionGroup || chat.chatMode === 'p2p') return [];
    const name = chat.name || chat.chatId;
    if (!(name + ' ' + chat.chatId).toLowerCase().includes(query.trim().toLowerCase())) return [];
    return [{ id: chat.chatId, name, bound: !!member.oncallChat, dir: member.oncallChat?.workingDir ?? bot.defaultOncall?.workingDir ?? '' }];
  }).sort((a, b) => Number(b.bound) - Number(a.bound));

  async function save(unbind: boolean) {
    if (!edit || saving || (!unbind && !edit.dir.trim())) return;
    setSaving(true);
    setError('');
    try {
      const url = '/api/groups/' + encodeURIComponent(edit.id) + '/oncall/' + encodeURIComponent(appId);
      const res = await fetch(url, unbind ? { method: 'DELETE' } : {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workingDir: edit.dir.trim() }),
      });
      const body = await res.json();
      if (!res.ok || !body.ok) throw new Error(body.error || String(res.status));
      setMessage(edit.name + ' · ' + tr(unbind ? 'oncallBoard.removed' : 'oncallBoard.bound'));
      setEdit(undefined);
      setSnapshot(undefined);
      setRevision(r => r + 1);
      refreshBot?.();
    } catch (err) {
      setError(tr('botDefaults.oncallImproveActionFailed', { reason: String(err) }));
    } finally { setSaving(false); }
  }

  return <section className="oc-card">
    <header><h3>{tr('oncallBoard.groups')}{snapshot && <span className="oc-badge">{groups.length}</span>}</h3><button type="button" className="oc-link" onClick={() => setRevision(r => r + 1)}>{tr('oncallBoard.refresh')}</button></header>
    <input type="search" aria-label={tr('oncallBoard.search')} placeholder={tr('oncallBoard.search')} value={query} onChange={e => { setQuery(e.target.value); setLimit(8); }} />
    {message && <p role="status">{message}</p>}
    {!edit && error && <p role="alert">{error}</p>}
    {!snapshot && !error && <p role="status">{tr('oncallBoard.loading')}</p>}
    {snapshot && !groups.length && <p className="oc-blank">{tr(query ? 'oncallBoard.noMatch' : 'oncallBoard.join')}</p>}
    {groups.slice(0, limit).map(group => <button type="button" key={group.id} className="oc-row" onClick={() => { setMessage(''); setEdit(group); }}>
      <span className="oc-symbol">{icon('groups')}</span>
      <span><strong>{group.name}</strong><small>{group.bound ? group.dir : group.id}</small></span>
      <span>{tr(group.bound ? 'oncallBoard.bound' : 'oncallBoard.bind')}</span>{icon('arrow')}
    </button>)}
    {groups.length > limit && <button type="button" className="btn-sm" onClick={() => setLimit(groups.length)}>{tr('oncallBoard.all')}</button>}
    {edit && <OncallSheet title={edit.name} close={() => { if (!saving) { setEdit(undefined); setError(''); } }}>
      <p>{tr('oncallBoard.bindHelp')}</p>
      <label>{tr('botDefaults.oncallV2Directory')}<input value={edit.dir} disabled={saving} placeholder={tr('groups.needWorkingDir')}
        onChange={e => setEdit({ ...edit, dir: e.target.value })} /></label>
      {error && <p role="alert">{error}</p>}
      <div className="oc-actions">
        {edit.bound && <button type="button" className="btn-sm" disabled={saving} onClick={() => {
          void (async () => {
            const scope = scopeRef.current;
            confirmAbortRef.current?.abort();
            const controller = new AbortController();
            confirmAbortRef.current = controller;
            const accepted = await confirm({
              title: tr('oncallBoard.confirmRemoveTitle'),
              message: tr('oncallBoard.confirmRemove', { name: edit.name }),
              danger: true,
              signal: controller.signal,
            });
            if (confirmAbortRef.current === controller) confirmAbortRef.current = null;
            if (!accepted || controller.signal.aborted || scopeRef.current !== scope) return;
            await save(true);
          })();
        }}>{tr('oncallBoard.remove')}</button>}
        <button type="button" className="btn-sm btn-primary" disabled={saving || !edit.dir.trim()} onClick={() => void save(false)}>
          {tr(edit.bound ? 'oncallBoard.save' : 'oncallBoard.confirmBind')}
        </button>
      </div>
    </OncallSheet>}
  </section>;
}

const automation = ['follow', 'filters', 'test', 'reply', 'greeting', 'command', 'exclusions'] as const;
const reviewSections = ['history', 'schedule', 'scope', 'targets', 'advanced', 'access'] as const;
type Pane = typeof automation[number] | typeof reviewSections[number];

// Complete literal keys for dynamic labels so the dashboard i18n guard can
// verify them and an unknown enum value cannot silently render a raw key.
const BOARD_STATUS_KEY = { off: 'oncallBoard.off', waiting: 'oncallBoard.waiting', on: 'oncallBoard.on' } as const;
const BOARD_PAGE_KEY: Record<Page, string> = {
  home: 'oncallBoard.home', groups: 'oncallBoard.groups', automation: 'oncallBoard.automation',
  traces: 'oncallBoard.traces', review: 'oncallBoard.review', feedback: 'oncallBoard.feedback',
};
const BOARD_PANE_KEY: Record<Pane, string> = {
  follow: 'oncallBoard.follow', filters: 'oncallBoard.filters', test: 'oncallBoard.test', reply: 'oncallBoard.reply',
  greeting: 'oncallBoard.greeting', command: 'oncallBoard.command', exclusions: 'oncallBoard.exclusions',
  history: 'oncallBoard.history', schedule: 'oncallBoard.schedule', scope: 'oncallBoard.scope',
  targets: 'oncallBoard.targets', advanced: 'oncallBoard.advanced', access: 'oncallBoard.access',
};
const BOARD_METRIC_KEY = {
  groups: 'oncallBoard.groups', chats: 'oncallBoard.chats', sessions: 'oncallBoard.sessions', pending: 'oncallBoard.pending',
  follow: 'oncallBoard.follow', reply: 'oncallBoard.reply', schedule: 'oncallBoard.schedule', scope: 'oncallBoard.scope',
} as const;
const SCOPE_LABEL_KEY = { All: 'botDefaults.oncallV2All', Rules: 'botDefaults.oncallV2Rules', Only: 'botDefaults.oncallV2Only' } as const;
const RUN_STATE_KEY: Record<'running' | 'done' | 'failed' | 'superseded', string> = {
  running: 'botDefaults.oncallImproveRunState.running',
  done: 'botDefaults.oncallImproveRunState.done',
  failed: 'botDefaults.oncallImproveRunState.failed',
  superseded: 'botDefaults.oncallImproveRunState.superseded',
};
/** Use one native scroll surface. The menu follows the section at the reading line. */
function useSectionNavigation(page: Page | 'search', active: boolean, enabled: boolean) {
  const root = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<Pane>();
  const requested = useRef<Pane | null>(null);

  const jump = (key: Pane, smooth = true) => {
    const section = root.current?.querySelector<HTMLElement>('[data-oc-section="' + key + '"]');
    if (!section) return;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    section.scrollIntoView({ block: 'start', behavior: smooth && !reduced ? 'smooth' : 'instant' });
  };

  useLayoutEffect(() => {
    const board = root.current;
    if (!board || !active) return;
    const detail = board.closest<HTMLElement>('.bd-detail');
    if (!detail) return;
    const top = board.querySelector<HTMLElement>('.oc-top')!;
    const menu = board.querySelector<HTMLElement>('.oc-menu');
    const body = board.querySelector<HTMLElement>('.oc-content');
    const sections = Array.from(board.querySelectorAll<HTMLElement>('.oc-layout [data-oc-section]'))
      .filter(section => !section.closest('[hidden]'));
    let scroller: HTMLElement;
    let frame = 0;
    const update = () => {
      frame = 0;
      if (!sections.length) return;
      const line = Math.max(top.getBoundingClientRect().bottom, menu && getComputedStyle(menu).flexDirection === 'row'
        ? menu.getBoundingClientRect().bottom : 0);
      const bottom = scroller.getBoundingClientRect().bottom;
      const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2;
      const threshold = atBottom ? bottom : line + Math.min(100, Math.max(38, (bottom - line) * 0.25));
      const current = sections.filter(section => section.getBoundingClientRect().top <= threshold).at(-1) ?? sections[0];
      setSelected(current.dataset.ocSection as Pane);
    };
    let previous = detail.scrollTop;
    let direction = 0;
    const onScroll = () => {
      if (previous !== detail.scrollTop) {
        direction = Math.sign(detail.scrollTop - previous);
        previous = detail.scrollTop;
      }
      if (!frame) frame = requestAnimationFrame(update);
    };
    // CSS scroll snap can trap a mouse wheel between widely spaced sections.
    // Finish a short approach in the same direction, never undo a small scroll.
    const alignHeading = () => {
      if (!direction || !menu || scroller !== detail || detail.scrollTop === 0 ||
        detail.scrollTop + detail.clientHeight >= detail.scrollHeight - 1 ||
        window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ||
        document.activeElement?.matches('textarea, input, select, [contenteditable]')) return;
      const origin = detail.getBoundingClientRect().top;
      for (const section of sections) {
        const delta = section.getBoundingClientRect().top - origin - parseFloat(getComputedStyle(section).scrollMarginTop);
        if (delta * direction > 2 && delta * direction < 48) {
          detail.scrollBy({ top: delta, behavior: 'smooth' });
          break;
        }
      }
    };
    const measure = () => {
      const desktop = getComputedStyle(detail).overflowY === 'auto';
      scroller = desktop ? detail : board.closest('main') ?? detail;
      const compact = !!menu && getComputedStyle(menu).flexDirection === 'row';
      const header = top.offsetHeight;
      const inset = header + (compact ? menu.offsetHeight : 0);
      board.style.setProperty('--oc-head-height', header + 'px');
      board.style.setProperty('--oc-inset', inset + 'px');
      // Leave enough room to bring the last short section into the reading area.
      const last = sections.at(-1);
      if (body && last) {
        const content = body.firstElementChild!;
        const tail = content.getBoundingClientRect().bottom - last.getBoundingClientRect().top;
        body.style.paddingBottom = Math.max(0, scroller.clientHeight - inset - 130 - tail) + 'px';
      }
      onScroll();
    };
    measure();
    if (requested.current) {
      jump(requested.current, false);
      requested.current = null;
    } else if (page !== 'search') scroller!.scrollTo({ top: 0, behavior: 'instant' });
    const observer = new ResizeObserver(measure);
    for (const el of [detail, top, menu, body?.firstElementChild]) if (el) observer.observe(el);
    document.addEventListener('scroll', onScroll, { passive: true, capture: true });
    detail.addEventListener('scrollend', alignHeading);
    return () => {
      detail.removeEventListener('scrollend', alignHeading);
      document.removeEventListener('scroll', onScroll, true);
      observer.disconnect();
      cancelAnimationFrame(frame);
      if (body) body.style.paddingBottom = '';
    };
  }, [active, page, enabled]);

  useEffect(() => {
    const menu = root.current?.querySelector<HTMLElement>('.oc-menu');
    const button = menu?.querySelector<HTMLElement>('[aria-current="location"]');
    if (!menu || !button || menu.scrollWidth <= menu.clientWidth) return;
    const left = button.getBoundingClientRect().left - menu.getBoundingClientRect().left;
    if (left < 0 || left + button.clientWidth > menu.clientWidth) {
      menu.scrollLeft += left - (menu.clientWidth - button.clientWidth) / 2;
    }
  }, [selected]);

  return { root, selected, jump, requested };
}

export function OncallWorkbench(props: {
  filterBar?: ReactNode; bots?: BotDefaultsRow[]; selectBot?(id: string, page?: Page): void; back?(): void;
  bot: BotDefaultsRow; review: OncallReviewPanel; target?: BotDefaultsDeepLink | null;
  active: boolean; filtering: boolean; onClear(): void; onAdjustDirectory(): void; onOpenMemory?(): void; refreshBot?(): void;
  children(page: Page | 'search'): ReactNode;
}) {
  const tr = useT();
  const { bot, review, target, active } = props;
  const { view, saved, pendingCount, runReason } = review;
  const [tab, setTab] = useState<Page>('home');
  const [search, setSearch] = useState(false);
  const [detail, setDetail] = useState<string>();
  const page = props.filtering ? 'search' : tab;
  const on = bot.defaultOncall?.enabled === true;
  const standaloneTraces = !on && page === 'traces';
  const navigation = useSectionNavigation(page, active, on);
  useLayoutEffect(() => {
    if (!active || target?.tab !== 'oncall') return;
    const section = target.section?.id;

    setTab(section === 'oncall-traces' ? 'traces' : section === 'oncall-feedback' ? 'feedback' : section === 'oncall-self-improve' ? 'review'
      : section ? 'automation' : 'home');
    setDetail(undefined);
  }, [target, active]);
  useLayoutEffect(() => {
    if (standaloneTraces && search) setSearch(false);
  }, [standaloneTraces, search]);

  const open = (next: Page, choice?: Pane) => {
    const destination = choice ?? null;
    if (next === page && destination) navigation.jump(destination);
    else navigation.requested.current = destination;
    if (props.filtering) props.onClear();
    setSearch(false);
    if (next === 'home') review.firstPage();
    setDetail(undefined);
    setTab(next);
  };
  const unbound = on && bot.oncallChatCount === 0;
  const { running, busy, runNotice } = review;
  const pending = view?.proposals.filter(item => item.state === 'pending') ?? [];
  const proposal = view?.proposals.find(item => item.id === detail);
  const coverage = view?.run?.coverage;
  const status = !on ? 'off' : unbound ? 'waiting' : 'on';
  const scope = saved?.expansion?.kind === 'all' ? 'All' : saved?.expansion ? 'Rules' : 'Only';
  const metrics = [
    ['groups', 'groups', bot.oncallChatCount, 'groups'],
    ['chat', 'chats', coverage?.chatsRead, 'review'],
    ['review', 'sessions', coverage?.sessionsRead, 'review'],
    ['inbox', 'pending', view ? pendingCount : undefined, 'review'],
  ] as const;
  const rules = [
    ['groups', 'follow', bot.ownerGroupFollow?.enabled ? tr('botDefaults.summaryOn') : tr('botDefaults.summaryOff'), 'automation'],
    ['automation', 'reply', tr(bot.autoStartOnNewTopic ? 'oncallBoard.topic' : bot.autoStartOnGroupJoin ? 'oncallBoard.welcome' : 'oncallBoard.manual'), 'automation'],
    ['clock', 'schedule', review.schedule, 'review'],
    ['inbox', 'scope', tr(SCOPE_LABEL_KEY[scope]), 'review'],
  ] as const;
  const events = (view?.proposals ?? []).map(item => ({
    date: item.createdAt, title: review.proposalLabel(item.state), id: item.id,
    text: item.wikiNotes?.length
      ? tr('botDefaults.oncallV2EditAndWikiCount', { edits: item.edits.length, notes: item.wikiNotes.length })
      : tr('botDefaults.oncallV2EditCount', { count: item.edits.length }),
  }));
  if (view?.run?.startedAt) {
    const runStateKey = ownLabel(RUN_STATE_KEY, view.run.state);
    events.push({
      date: view.run.startedAt,
      title: runStateKey ? tr(runStateKey) : tr('botDefaults.oncallImproveRunResult', { state: view.run.state }),
      id: '',
      text: review.failure ?? (coverage ? tr('botDefaults.oncallImproveRunDoneCoverage', { chats: coverage.chatsRead, sessions: coverage.sessionsRead }) : ''),
    });
  }
  events.sort((a, b) => b.date - a.date);
  const showReview = () => open('review');
  const badge = view && pendingCount > 0 ? <span className="oc-badge">{pendingCount}</span> : null;
  const setup = !on || unbound;
  const choices = page === 'automation' ? automation : page === 'review' && on ? reviewSections : [];
  const roster = props.bots?.filter(b => !b.apiOnly && b.brand !== 'lark' && !b.error) ?? [];
  return <div ref={navigation.root} className="oc-board" data-oc-page={page} data-standalone-traces={standaloneTraces ? 'true' : undefined}>
    <div className="oc-top">
      <div className="oc-crumb">
        <button className="oc-link" type="button" onClick={props.back}>{icon('back')}{tr('botDefaults.title')}</button>
        <span>/</span>
        {props.selectBot && roster.length > 1 ? <DropdownField dataInput="oncallBot" className="oncall-bot-menu" ariaLabel={tr('botDefaults.search')} value={bot.larkAppId}
          options={roster.map(b => {
            const name = b.botName || b.larkAppId;
            const avatar = botAvatarHtml({ name, larkAppId: b.larkAppId, size: 'sm' });
            return { value: b.larkAppId, label: name, hint: b.larkAppId, leading: <Html html={avatar} /> };
          })}
          searchable={roster.length > 6} onChange={id => props.selectBot?.(id, page === 'search' ? undefined : page)} /> : <b>{bot.botName || bot.larkAppId}</b>}
        {!standaloneTraces && <button className="oc-link oc-find" type="button" data-action="oncall-search" aria-label={tr('oncallBoard.searchSettings')} aria-expanded={search || props.filtering}
          onClick={() => { if (props.filtering) props.onClear(); setSearch(!search && !props.filtering); }}>
          {icon('search')}{tr('oncallBoard.searchSettings')}
        </button>}
      </div>
      {standaloneTraces ? <div className="oc-head">
        <h2>{tr('oncallBoard.traces')}</h2>
        <div className="oc-actions">
          {props.onOpenMemory && <button type="button" className="btn-sm" data-action="open-memory" onClick={props.onOpenMemory}>
            {icon('folder')}{tr('ocTrace.memorySettings')}
          </button>}
          <button type="button" className="oc-link" data-action="open-oncall" onClick={() => open('home')}>
            {tr('ocTrace.viewOncall')}{icon('arrow')}
          </button>
        </div>
      </div> : <>
      <div className="oc-head">
        <h2>{tr('oncallBoard.title')} <span className={'oc-status is-' + status}>{tr(BOARD_STATUS_KEY[status])}</span></h2>
        <div className="oc-actions">
          {runNotice && <small role="status" className="oc-run-notice">{runNotice}</small>}
          {on && (!runReason || running || busy) && <button type="button" data-action="oncall-run" className="btn-sm btn-primary" disabled={!!runReason || running || busy}
            title={runReason} onClick={review.run}>
            {icon('play')}{tr(running ? 'oncallBoard.running' : 'oncallBoard.run')}
          </button>}
          {on && runReason && !busy && !running && !setup && !review.loading && page !== 'review' && page !== 'traces' &&
            <button type="button" className="btn-sm" onClick={() => open('review', review.accessNeeded ? 'access' : 'schedule')}>
              {icon('settings')}{tr('oncallBoard.configure')}</button>}
        </div>
      </div>
    <nav aria-label={tr('oncallBoard.title')}>{pages.map(key =>
      <button key={key} type="button" data-oncall-page={key} aria-current={page === key ? 'page' : undefined} onClick={() => open(key)}>
        {icon(key)}{tr(BOARD_PAGE_KEY[key])}{key === 'review' && badge}
      </button>)}</nav>
      </>}
    </div>
    {/* 启动阻断是 Bot 级硬状态：Oncall 隐藏了档案横幅，这里在工作台内保留同一条告警与修复指引；
        切换到受阻 Bot 时随 bot 属性更新，不会因留在 Oncall 页签而消失。 */}
    {bot.startupBlocked ? <StartupBlockedNotice block={bot.startupBlocked} className="oc-startup-blocked" /> : null}
    {active && !standaloneTraces && (search || props.filtering) && props.filterBar}
    {page === 'home' && <>
      {setup && <section className="oc-card oc-welcome">
        <div>
          <h3>{tr(on ? 'oncallBoard.noGroups' : 'botDefaults.oncallV2ModeOff')}</h3>
          <p>{tr(on ? 'oncallBoard.bindHelp' : 'botDefaults.oncallV2ModeHelp')}</p>
          <div className="oc-actions">
            <button type="button" className="btn-sm btn-primary" onClick={() => on ? open('groups') : props.onAdjustDirectory()}>
              {icon('plus')}{tr(on ? 'oncallBoard.bind' : 'botDefaults.oncallV2ChooseDirectory')}
            </button>
          </div>
        </div>
        <div className="oc-diagram" aria-hidden="true">
          <span>{icon('groups')}</span><i /><span>{icon('chat')}</span><i /><span>{icon('review')}</span>
        </div>
      </section>}
      {!setup && <section className="oc-card oc-metrics">
        {metrics.map(([symbol, name, value, dest]) => <button key={name} type="button" onClick={() => dest === 'review' ? showReview() : open(dest)}>
          <span>{icon(symbol)}{tr(BOARD_METRIC_KEY[name])}</span><strong>{value ?? '—'}</strong>
        </button>)}
      </section>}
      <div className="oc-split">
        {pendingCount > 0 && <section className="oc-card">
          <header><h3>{tr('oncallBoard.pending')} {badge}</h3>
            <button type="button" className="oc-link" onClick={showReview}>{tr('oncallBoard.view')}{icon('arrow')}</button>
          </header>
          {pending.length ? pending.slice(0, 3).map(item => <button type="button" key={item.id} className="oc-row" onClick={() => setDetail(item.id)}>
            <span className="oc-symbol">{icon('review')}</span>
            <span><strong>{item.edits[0]?.rationale || item.wikiNotes?.[0]?.title || tr('botDefaults.oncallV2Proposal')}</strong>
              <small>{new Date(item.createdAt).toLocaleString()} · {item.wikiNotes?.length
                ? tr('botDefaults.oncallV2EditAndWikiCount', { edits: item.edits.length, notes: item.wikiNotes.length })
                : tr('botDefaults.oncallV2EditCount', { count: item.edits.length })}</small></span>
            {icon('arrow')}
          </button>) : <div className="oc-blank">
            <span className={'oc-symbol' + (view && !pendingCount ? ' is-ok' : '')}>{icon(view && !pendingCount ? 'check' : 'inbox')}</span>
            <strong>{tr(review.loading ? 'oncallBoard.loadingReview' : !view ? 'oncallBoard.unavailable' : pendingCount ? 'oncallBoard.more' : 'oncallBoard.empty')}</strong>
            {!review.loading && <small>{view && !pendingCount ? tr('oncallBoard.emptyHint') : runReason}</small>}
          </div>}
        </section>}
        <section className="oc-card">
          <header><h3>{tr('oncallBoard.rules')}</h3></header>
          {rules.map(([symbol, name, value, dest]) => <button type="button" className="oc-rule" key={name} onClick={() => open(dest, name)}>
            {icon(symbol)}{tr(BOARD_METRIC_KEY[name])}<strong>{value}</strong>{icon('arrow')}</button>)}
          <button type="button" className="oc-rule" onClick={props.onAdjustDirectory}>
            {icon('folder')}{tr('oncallBoard.directory')}<strong title={bot.defaultOncall?.workingDir}>{bot.defaultOncall?.workingDir || '—'}</strong>{icon('arrow')}
          </button>
        </section>
        <section className="oc-card oc-events">
          <header><h3>{tr('oncallBoard.recent')}</h3><button type="button" className="oc-link" onClick={showReview}>{tr('oncallBoard.all')}{icon('arrow')}</button></header>
          {events.length ? events.slice(0, 4).map(event => <button type="button" className="oc-row" key={event.id || 'run'} onClick={() => event.id ? setDetail(event.id) : showReview()}>
            <span className={review.failure && !event.id ? 'oc-symbol is-warning' : 'oc-symbol'}>{icon(event.id ? 'review' : 'clock')}</span>
            <span><strong>{event.title}</strong><small>{new Date(event.date).toLocaleString()}</small>
              {event.text && <small>{event.text}</small>}</span>{icon('arrow')}
          </button>) : <p>{tr('oncallBoard.noEvents')}</p>}
        </section>
      </div>
      {active && proposal && <OncallSheet title={tr('botDefaults.oncallV2Proposal')} close={() => setDetail(undefined)}>
        {review.notice && <p role="status">{review.notice}</p>}
        <div className="oncall-v2">{review.preview(proposal)}</div>
      </OncallSheet>}
    </>}
    {active && page === 'groups' && <OncallGroups bot={bot} refreshBot={props.refreshBot} />}
    {page === 'review' && !on && <section className="oc-card oc-welcome">
      <h3>{tr('botDefaults.oncallV2ModeOff')}</h3>
      <button type="button" className="btn-sm" onClick={props.onAdjustDirectory}>{tr('botDefaults.oncallV2ChooseDirectory')}</button>
    </section>}
    <div hidden={page === 'home' || page === 'groups'} className={choices.length ? 'oc-layout' : undefined}>
      {choices.length > 0 && <div className="oc-menu">
        {choices.map(key => <button key={key} type="button" data-oc-option={key} aria-current={navigation.selected === key ? 'location' : undefined}
          onClick={() => navigation.jump(key)}>{tr(BOARD_PANE_KEY[key])}
          {key === 'access' && review.accessNeeded && <i className="oncall-v2-dot is-warn" />}</button>)}
      </div>}
      <div className="oc-content">
        {page === 'review' && on && review.accessNeeded && !review.loading &&
          <button className="oc-link oc-warning" type="button" onClick={() => navigation.jump('access')}>{review.accessReason}{icon('arrow')}</button>}
        {props.children(page)}
      </div>
    </div>
  </div>;
}
