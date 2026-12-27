import { listenerPreflightProblem, MAX_LISTENER_PREFLIGHT_PROMPT_BYTES } from '../../services/message-listener-preflight-config.js';
import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { Html, LoadingState } from './dashboard-components.js';
import { mountReactPage, type PageDisposer } from './react-mount.js';
import { useT } from './react-hooks.js';
import { confirm } from './confirm-modal.js';
import { setLeaveGuard } from './leave-guard.js';
import { toast } from './toast.js';
import { cloneListener, LISTENER_MESSAGE_TYPES, MessageListenerEditor, type FlashState, type ListenerPreviewStatus } from './roles-page.js';
import {
  buildListenerSavePayload, describeListenerWidening, listenerDraftKey, patchListenerContentPolicy, patchListenerMessagePolicy,
  patchListenerSenderPolicy, toggleListenerMsgType, toggleListenerSenderType,
} from './listener-draft.js';
import { botAvatarHtml } from './ui.js';
import { buildGroupLabelMap, formatDisambiguatedGroupLabel, resolveGroupLabelParts } from './group-disambiguation.js';
import { renderGroupLabel } from './group-label.js';
import {
  DEFAULT_MESSAGE_LISTENER_PREVIEW_LIMIT, loadGroups, loadGroupMemberDisplays, loadMessageListenerRunPreviewStatus,
  MAX_MESSAGE_LISTENER_PROMPT_BYTES, normalizeListenerPreviewLimit, previewMessageListener, runMessageListenerPreview,
  type DashboardBot, type GroupInfo, type MessageListenerData,
} from './roles.js';
import type { GroupMemberDisplay, MessageListenerRunPreviewResult } from './roles.js';

type Translator = ReturnType<typeof useT>;
type GroupMode = 'inherit' | 'disabled' | 'custom';
type ListenerGroup = { chatId: string; name?: string; mode: GroupMode; listener: MessageListenerData | null };

export const MAX_RUN_POLL_ATTEMPTS = 60;
const RUN_POLL_INTERVAL_MS = 1500;

export function isAbortError(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as { name?: unknown }).name === 'AbortError';
}

export async function parseApiResponse(
  response: Pick<Response, 'ok' | 'status' | 'json'>,
  options: { allowEmpty?: boolean } = {},
): Promise<Record<string, any>> {
  if (response.ok && options.allowEmpty && response.status === 204) {
    return {};
  }
  let parsed: unknown;
  let jsonFailed = false;
  try {
    parsed = await response.json();
  } catch {
    jsonFailed = true;
  }
  const isObject = !jsonFailed && parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
  if (!response.ok) {
    const errorMessage = isObject
      && typeof (parsed as { error?: unknown }).error === 'string'
      && (parsed as { error: string }).error.trim()
      ? (parsed as { error: string }).error
      : `HTTP ${response.status}`;
    throw new Error(errorMessage);
  }
  if (!isObject) {
    throw new Error('invalid_response');
  }
  const record = parsed as Record<string, any>;
  if (record.ok === false) {
    const errorMessage = typeof record.error === 'string' && record.error.trim()
      ? record.error
      : 'invalid_response';
    throw new Error(errorMessage);
  }
  return record;
}

async function api(
  path: string,
  init?: RequestInit,
  options?: { allowEmpty?: boolean },
): Promise<Record<string, any>> {
  const response = await fetch(path, init);
  return parseApiResponse(response, options);
}

export function clampPreviewLimit(limit: number): number {
  return normalizeListenerPreviewLimit(limit);
}

export interface ConfirmContextSnapshot {
  contextGeneration: number;
  botId: string;
  chatId?: string;
  previewGeneration?: number;
  draftKey?: string;
}

export function shouldProceedAfterConfirm(
  before: ConfirmContextSnapshot,
  after: ConfirmContextSnapshot,
): boolean {
  if (before.contextGeneration !== after.contextGeneration) return false;
  if (before.botId !== after.botId) return false;
  if (before.chatId !== undefined && before.chatId !== after.chatId) return false;
  if (before.previewGeneration !== undefined && before.previewGeneration !== after.previewGeneration) return false;
  if (before.draftKey !== undefined && before.draftKey !== after.draftKey) return false;
  return true;
}

export function shouldApplyChatMutation(
  expectedContextGen: number,
  currentContextGen: number,
  expectedChatGen: number,
  currentChatGen: number | undefined,
): boolean {
  return expectedContextGen === currentContextGen && currentChatGen === expectedChatGen;
}

function scheduleTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
  const host = typeof window !== 'undefined' ? window : globalThis;
  return host.setTimeout(fn, ms);
}

function clearTimer(id: ReturnType<typeof setTimeout>): void {
  const host = typeof window !== 'undefined' ? window : globalThis;
  host.clearTimeout(id);
}

type EditorScope = 'global' | 'group';
// A save result belongs to the editor (and group chat, when scoped to a group)
// that produced it; with both editors kept mounted behind tabs, it must not
// surface in another editor or another group.
type PageFlash = (NonNullable<FlashState> & { scope: EditorScope; chatId?: string }) | null;

// Group settings come first: picking how each chat behaves is the everyday
// task, while the global rule is set up once and then inherited.
type ListenerTab = 'groups' | 'global';
const LISTENER_TABS: readonly ListenerTab[] = ['groups', 'global'];

const MODE_LABEL_KEY: Record<GroupMode, string> = {
  inherit: 'listeners.modeInherit',
  disabled: 'listeners.modeDisabled',
  custom: 'listeners.modeCustom',
};

// The custom rule being edited for one group of one Bot, and what it was when
// loaded or last saved. `persisted: false` is a group switched to custom in
// this tab and never saved: until it is, the group list keeps showing the
// group's real (saved) mode.
type CustomEdit = { botId: string; chatId: string; persisted: boolean; base: MessageListenerData; draft: MessageListenerData };

// Whether the group handles messages right now, from what is saved.
function isListening(group: ListenerGroup, savedGlobal: MessageListenerData): boolean {
  if (group.mode === 'disabled') return false;
  if (group.mode === 'custom') return group.listener?.enabled === true;
  return savedGlobal.enabled;
}

function hasNonEmptyOpenId(ids: readonly string[] | undefined): boolean {
  return (ids ?? []).some(id => typeof id === 'string' && id.trim().length > 0);
}

// Mirrors the daemon's validateMessageListenerUpdate, so a rule it would
// reject is stopped before the round trip and explained in words.
export function listenerProblem(listener: MessageListenerData): string | null {
  // The size limit applies to disabled drafts too; the rest only to enabled rules.
  if (new TextEncoder().encode(listener.prompt.trim()).length > MAX_MESSAGE_LISTENER_PROMPT_BYTES) return 'prompt_too_large';
  const preflight = listenerPreflightProblem(listener.preflight);
  if (preflight) return preflight;
  if (!listener.enabled) return null;
  if (!listener.prompt.trim()) return 'prompt_required';
  if (listener.contentPolicy?.includeMentionedOpenIds !== undefined && !hasNonEmptyOpenId(listener.contentPolicy.includeMentionedOpenIds)) return 'keyword_identity_required';
  if (listener.senderPolicy?.mode !== 'all_except_excluded' && !hasNonEmptyOpenId(listener.senderPolicy?.includeSenderOpenIds)) return 'sender_required';
  return null;
}

// Save and preview failures arrive as daemon reason codes.
function listenerErrorText(error: unknown, tr: Translator): string {
  const reason = error instanceof Error ? error.message : String(error);
  switch (reason) {
    case 'prompt_required': return tr('roles.listenerPromptRequired');
    case 'sender_required': return tr('roles.listenerSenderRequired');
    case 'keyword_identity_required': return tr('roles.listenerIdentityKeywordRequired');
    case 'prompt_too_large': return tr('listeners.errorPromptTooLarge', { max: MAX_MESSAGE_LISTENER_PROMPT_BYTES });
    case 'preflight_prompt_required': return tr('listeners.preflightPromptRequired');
    case 'preflight_prompt_too_large': return tr('listeners.errorPromptTooLarge', { max: MAX_LISTENER_PREFLIGHT_PROMPT_BYTES });
    case 'preflight_codex_required': return tr('listeners.preflightCodexRequired');
    case 'invalid_listener': return tr('listeners.errorInvalid');
    default: return reason;
  }
}

function ListenerTabs(props: {
  active: ListenerTab;
  groupCount: number;
  globalEnabled: boolean;
  globalDirty: boolean;
  onChange(tab: ListenerTab): void;
}) {
  const tr = useT();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const selectAt = (index: number) => {
    const nextIndex = (index + LISTENER_TABS.length) % LISTENER_TABS.length;
    props.onChange(LISTENER_TABS[nextIndex]!);
    tabRefs.current[nextIndex]?.focus();
  };
  return (
    <nav className="message-listener-tab-bar" aria-label={tr('listeners.tabsLabel')}>
      <div className="message-listener-tabs" role="tablist">
        {LISTENER_TABS.map((tab, index) => (
          <button
            ref={node => { tabRefs.current[index] = node; }}
            key={tab}
            id={`message-listener-tab-${tab}`}
            type="button"
            role="tab"
            className={`message-listener-tab${props.active === tab ? ' active' : ''}`}
            aria-selected={props.active === tab}
            aria-controls={`message-listener-panel-${tab}`}
            tabIndex={props.active === tab ? 0 : -1}
            data-listener-tab={tab}
            onClick={() => props.onChange(tab)}
            onKeyDown={event => {
              if (event.key === 'ArrowRight') { event.preventDefault(); selectAt(index + 1); }
              else if (event.key === 'ArrowLeft') { event.preventDefault(); selectAt(index - 1); }
              else if (event.key === 'Home') { event.preventDefault(); selectAt(0); }
              else if (event.key === 'End') { event.preventDefault(); selectAt(LISTENER_TABS.length - 1); }
            }}
          >
            {tab === 'groups' ? <>
              <span>{tr('listeners.tabGroups')}</span>
              <span className="message-listener-tab-count">{props.groupCount}</span>
            </> : <>
              <span>{tr('listeners.tabGlobal')}</span>
              <span className={`message-listener-tab-state ${props.globalEnabled ? 'on' : 'off'}`}>{tr(props.globalEnabled ? 'listeners.globalOn' : 'listeners.globalOff')}</span>
              {props.globalDirty ? <span className="message-listener-tab-dirty" title={tr('listeners.unsavedChanges')} aria-label={tr('listeners.unsavedChanges')} /> : null}
            </>}
          </button>
        ))}
      </div>
    </nav>
  );
}

const RUN_STATES = new Set(['triggered', 'running', 'replied', 'completed', 'failed']);

function mergeRunReceipt(
  admitted: readonly MessageListenerRunPreviewResult[],
  results: readonly MessageListenerRunPreviewResult[],
  runId: string,
): MessageListenerRunPreviewResult[] | undefined {
  // The run-status endpoint returns a full snapshot of the original batch.
  const byMessage = new Map(admitted.map(row => [row.messageId, row]));
  if (results.length !== byMessage.size) return undefined;
  const merged: MessageListenerRunPreviewResult[] = [];
  for (const row of results) {
    const original = row && byMessage.get(row.messageId);
    if (!original || (row.runId !== undefined && row.runId !== runId)
      || typeof row.ok !== 'boolean' || !RUN_STATES.has(row.state ?? '')) return undefined;
    byMessage.delete(row.messageId);
    merged.push({ ...original, ...row });
  }
  return merged;
}

export function MessageListenersPage() {
  const tr = useT();
  const [groups, setGroups] = useState<GroupInfo[]>([]);
  const [bots, setBots] = useState<DashboardBot[]>([]);
  const [botId, setBotId] = useState<string>();
  // Which Bot the listener state below belongs to. Until it matches `botId`
  // the workspace shows a loader: a just-switched Bot must never show (and
  // save) the previous Bot's rules.
  const [loadState, setLoadState] = useState<{ botId?: string; error?: string }>({});
  const [global, setGlobal] = useState<MessageListenerData>(() => cloneListener(null));
  // Last persisted global rule. Inherit summaries, the tab badge and new custom
  // drafts describe what groups actually run, never an unsaved global draft.
  const [savedGlobal, setSavedGlobal] = useState<MessageListenerData>(() => cloneListener(null));
  const [tab, setTab] = useState<ListenerTab>('groups');
  const [listenerGroups, setListenerGroups] = useState<ListenerGroup[]>([]);
  const [expanded, setExpanded] = useState<string>();
  const [customEdit, setCustomEdit] = useState<CustomEdit | null>(null);
  // open_id belongs to a Bot application. Never offer a previous roster while
  // the selected Bot / preview group's members are still loading.
  type MemberSnapshot = { botId: string; chatId: string; members: GroupMemberDisplay[] };
  const [globalMemberSnapshot, setGlobalMemberSnapshot] = useState<MemberSnapshot>();
  const [groupMemberSnapshot, setGroupMemberSnapshot] = useState<MemberSnapshot>();
  const [globalSaving, setGlobalSaving] = useState(false);
  const [savingChatId, setSavingChatId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [flash, setFlash] = useState<PageFlash>(null);
  const [sampleChatId, setSampleChatId] = useState<string>();
  const [globalPreviewStatus, setGlobalPreviewStatus] = useState<ListenerPreviewStatus>({ kind: 'idle' });
  const [groupPreviewStatus, setGroupPreviewStatus] = useState<ListenerPreviewStatus>({ kind: 'idle' });
  const [globalPreviewLimit, setGlobalPreviewLimit] = useState(DEFAULT_MESSAGE_LISTENER_PREVIEW_LIMIT);
  const [groupPreviewLimit, setGroupPreviewLimit] = useState(DEFAULT_MESSAGE_LISTENER_PREVIEW_LIMIT);
  const [groupQuery, setGroupQuery] = useState('');
  const [botQuery, setBotQuery] = useState('');
  const mountedRef = useRef(true);
  const fullRefreshGenRef = useRef(0);
  const groupsRefreshGenRef = useRef(0);
  const refreshAbortRef = useRef<AbortController | null>(null);
  const initialLoadGenRef = useRef(0);
  const initialLoadingRef = useRef(false);
  const contextGeneration = useRef(0);
  const globalSavingRef = useRef(false);
  const savingChatIdRef = useRef<string | null>(null);
  const botSwitchGenRef = useRef(0);
  const groupSwitchGenRef = useRef(0);
  const chatWriteGenRef = useRef<Map<string, number>>(new Map());
  const globalPreviewGeneration = useRef(0);
  const groupPreviewGeneration = useRef(0);
  const globalRunTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const groupRunTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const botIdRef = useRef<string | undefined>(botId);
  botIdRef.current = botId;
  const groupsRef = useRef<GroupInfo[]>(groups);
  groupsRef.current = groups;
  const expandedRef = useRef<string | undefined>(expanded);
  expandedRef.current = expanded;
  const sampleChatIdRef = useRef<string | undefined>(sampleChatId);
  sampleChatIdRef.current = sampleChatId;
  const globalDraftKeyRef = useRef('');
  globalDraftKeyRef.current = listenerDraftKey(global);
  const customDraftKeyRef = useRef<string | undefined>(undefined);
  customDraftKeyRef.current = customEdit ? listenerDraftKey(customEdit.draft) : undefined;

  const nextChatWriteGen = (chatId: string): number => {
    const next = (chatWriteGenRef.current.get(chatId) ?? 0) + 1;
    chatWriteGenRef.current.set(chatId, next);
    return next;
  };

  const loadInitial = async () => {
    if (initialLoadingRef.current) return;
    initialLoadingRef.current = true;
    const generation = ++initialLoadGenRef.current;
    setLoadState({});
    setLoading(true);
    try {
      const snapshot = await loadGroups();
      if (!mountedRef.current || generation !== initialLoadGenRef.current) return;
      const unique = new Map<string, DashboardBot>();
      snapshot.bots.forEach(bot => unique.set(bot.larkAppId, bot));
      snapshot.groups.forEach(group => group.memberBots.filter(bot => bot.inChat).forEach(bot => {
        if (!unique.has(bot.larkAppId)) unique.set(bot.larkAppId, { larkAppId: bot.larkAppId, botName: bot.botName });
      }));
      const allBots = [...unique.values()];
      const botWithMostChats = allBots.slice().sort((a, b) => {
        const count = (id: string) => snapshot.groups.filter(group => group.memberBots.some(member => member.inChat && member.larkAppId === id)).length;
        return count(b.larkAppId) - count(a.larkAppId);
      })[0];
      setLoadState({});
      setGroups(snapshot.groups); setBots(allBots); setBotId(botWithMostChats?.larkAppId);
    } catch (error) {
      if (!mountedRef.current || generation !== initialLoadGenRef.current) return;
      setLoadState({ error: listenerErrorText(error, tr) });
    } finally {
      if (generation === initialLoadGenRef.current) {
        initialLoadingRef.current = false;
        if (mountedRef.current) setLoading(false);
      }
    }
  };
  useEffect(() => { void loadInitial(); }, []);

  // `groupsOnly` re-reads group state without touching the global rule, so
  // saving one group never discards an unsaved global draft in the other tab.
  // Full and groups-only refreshes use separate generations so a background
  // group re-sync can never cancel an in-flight full load and stall on Loading.
  const refresh = async (id = botId, options: { groupsOnly?: boolean } = {}) => {
    if (!id) return;
    const groupsOnly = options.groupsOnly === true;
    const expectedContextGen = contextGeneration.current;
    let fullGen = fullRefreshGenRef.current;
    let groupsGen = groupsRefreshGenRef.current;
    let controller: AbortController | null = null;
    if (groupsOnly) {
      groupsGen = ++groupsRefreshGenRef.current;
    } else {
      fullGen = ++fullRefreshGenRef.current;
      groupsGen = ++groupsRefreshGenRef.current;
      refreshAbortRef.current?.abort();
      controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      refreshAbortRef.current = controller;
      setLoadState(current => current.error ? {} : current);
    }
    const init = controller ? { signal: controller.signal } : undefined;
    let globalData: Record<string, any> | null = null;
    let groupData: Record<string, any>;
    try {
      [globalData, groupData] = await Promise.all([
        groupsOnly ? Promise.resolve(null) : api(`/api/global-message-listener/${encodeURIComponent(id)}`, init),
        api(`/api/group-message-listeners/${encodeURIComponent(id)}`, init),
      ]);
      if (globalData && globalData.listener !== undefined && globalData.listener !== null
        && (typeof globalData.listener !== 'object' || Array.isArray(globalData.listener))) {
        throw new Error('invalid_response');
      }
      if (!Array.isArray(groupData.groups)) {
        throw new Error('invalid_response');
      }
    } catch (error) {
      if (!mountedRef.current || expectedContextGen !== contextGeneration.current || isAbortError(error)) return;
      if (groupsOnly) {
        if (groupsGen === groupsRefreshGenRef.current) {
          toast(tr('listeners.loadFailed', { reason: listenerErrorText(error, tr) }), { kind: 'error' });
        }
        return;
      }
      if (fullGen === fullRefreshGenRef.current) setLoadState({ botId: id, error: listenerErrorText(error, tr) });
      return;
    } finally {
      if (controller && refreshAbortRef.current === controller) {
        refreshAbortRef.current = null;
      }
    }
    if (!mountedRef.current || expectedContextGen !== contextGeneration.current) return;
    if (groupsOnly ? groupsGen !== groupsRefreshGenRef.current : fullGen !== fullRefreshGenRef.current) return;
    if (globalData) {
      setGlobal(cloneListener(globalData.listener));
      setSavedGlobal(cloneListener(globalData.listener));
    }
    if (groupsGen === groupsRefreshGenRef.current) {
      // The dashboard's aggregate groups matrix is the authority for which chats
      // this Bot currently belongs to. The daemon endpoint only supplies each
      // chat's listener state; it must not make a transient Feishu list failure
      // turn the management list empty.
      const modes = new Map<string, ListenerGroup>(groupData.groups.map((group: ListenerGroup) => [group.chatId, group]));
      const dashboardJoined = groupsRef.current
        .filter(group => group.memberBots.some(member => member.inChat && member.larkAppId === id))
        .map(group => ({ chatId: group.chatId, name: group.name, mode: modes.get(group.chatId)?.mode ?? 'inherit', listener: modes.get(group.chatId)?.listener ?? null }));
      // Lark's group matrix can lag after invites/restores; retain any directly
      // listed bot chat as well, then enrich it with the Dashboard display name.
      const joinedById = new Map<string, ListenerGroup>(dashboardJoined.map(group => [group.chatId, group]));
      for (const group of modes.values()) {
        if (!joinedById.has(group.chatId)) joinedById.set(group.chatId, group);
      }
      const joined = [...joinedById.values()];
      setListenerGroups(joined);
      setSampleChatId(previous => previous && joined.some(group => group.chatId === previous) ? previous : joined[0]?.chatId);
    }
    if (!groupsOnly) setLoadState({ botId: id });
  };
  useEffect(() => {
    contextGeneration.current += 1;
    globalSavingRef.current = false;
    savingChatIdRef.current = null;
    setGlobalSaving(false);
    setSavingChatId(null);
  }, [botId]);
  useEffect(() => { void refresh(); }, [botId, groups]);
  useEffect(() => {
    // A split workspace without a selected chat has no useful right-hand
    // state. Keep selection valid across refreshes and Bot switches, and clear
    // it when the active Bot has no groups so old chat IDs never leak.
    if (listenerGroups.length === 0) {
      if (expanded !== undefined) setExpanded(undefined);
      return;
    }
    if (!listenerGroups.some(group => group.chatId === expanded)) {
      setExpanded(listenerGroups[0]!.chatId);
    }
  }, [expanded, listenerGroups]);

  const ready = !!botId && loadState.botId === botId && !loadState.error;
  const selected = listenerGroups.find(group => group.chatId === expanded);
  const groupLabelMap = useMemo(() => buildGroupLabelMap(listenerGroups), [listenerGroups]);
  // Keep custom rules (including paused ones) easy to find. Stable sorting
  // preserves /api/groups' newest-first firstSeenAt order within each tier;
  // daemon-only fallback chats retain their existing order at the end.
  const visibleGroups = listenerGroups.filter(group => {
    const query = groupQuery.trim().toLowerCase();
    const label = formatDisambiguatedGroupLabel(groupLabelMap, group.chatId, group.name);
    return !query || (group.name ?? group.chatId).toLowerCase().includes(query) || label.toLowerCase().includes(query) || group.chatId.toLowerCase().includes(query);
  }).sort((a, b) => Number(b.mode === 'custom') - Number(a.mode === 'custom'));
  const visibleBots = bots.filter(bot => {
    const query = botQuery.trim().toLowerCase();
    return !query || bot.botName.toLowerCase().includes(query) || bot.larkAppId.toLowerCase().includes(query);
  });
  const groupName = (chatId: string) => formatDisambiguatedGroupLabel(
    groupLabelMap,
    chatId,
    listenerGroups.find(group => group.chatId === chatId)?.name,
  );
  // Load the selected group's saved custom rule, but never replace an edit in
  // progress for the same Bot and group (including an unsaved switch to custom).
  useEffect(() => {
    setCustomEdit(current => {
      if (!ready || !botId || !selected) return null;
      if (current && current.botId === botId && current.chatId === selected.chatId && (!current.persisted || selected.mode === 'custom')) return current;
      if (selected.mode !== 'custom') return null;
      const base = cloneListener(selected.listener);
      return { botId, chatId: selected.chatId, persisted: true, base, draft: cloneListener(base) };
    });
  }, [ready, botId, selected?.chatId, selected?.mode]);
  useEffect(() => {
    let active = true;
    if (!ready || !botId || !sampleChatId) return () => { active = false; };
    const store = (members: GroupMemberDisplay[]) => { if (active) setGlobalMemberSnapshot({ botId, chatId: sampleChatId, members }); };
    void loadGroupMemberDisplays(botId, sampleChatId).then(store).catch(() => store([]));
    return () => { active = false; };
  }, [ready, botId, sampleChatId]);
  useEffect(() => {
    let active = true;
    if (!ready || !botId || !expanded) return () => { active = false; };
    const store = (members: GroupMemberDisplay[]) => { if (active) setGroupMemberSnapshot({ botId, chatId: expanded, members }); };
    void loadGroupMemberDisplays(botId, expanded).then(store).catch(() => store([]));
    return () => { active = false; };
  }, [ready, botId, expanded]);
  const globalMembersReady = !!globalMemberSnapshot && globalMemberSnapshot.botId === botId && globalMemberSnapshot.chatId === sampleChatId;
  const groupMembersReady = !!groupMemberSnapshot && groupMemberSnapshot.botId === botId && groupMemberSnapshot.chatId === expanded;
  const globalMembers = useMemo(() => globalMembersReady ? globalMemberSnapshot!.members : [], [globalMembersReady, globalMemberSnapshot]);
  const groupMembers = useMemo(() => groupMembersReady ? groupMemberSnapshot!.members : [], [groupMembersReady, groupMemberSnapshot]);
  const globalMemberById = useMemo(() => new Map(globalMembers.map(member => [member.openId, member])), [globalMembers]);
  const groupMemberById = useMemo(() => new Map(groupMembers.map(member => [member.openId, member])), [groupMembers]);
  const globalDirty = useMemo(() => listenerDraftKey(global) !== listenerDraftKey(savedGlobal), [global, savedGlobal]);
  const customEdited = useMemo(() => !!customEdit && listenerDraftKey(customEdit.draft) !== listenerDraftKey(customEdit.base), [customEdit]);
  const customDirty = !!customEdit && (!customEdit.persisted || customEdited);
  const modeCounts = useMemo(() => {
    const counts: Record<GroupMode | 'listening', number> = { inherit: 0, disabled: 0, custom: 0, listening: 0 };
    listenerGroups.forEach(group => {
      counts[group.mode] += 1;
      if (isListening(group, savedGlobal)) counts.listening += 1;
    });
    return counts;
  }, [listenerGroups, savedGlobal]);
  const payloadFor = (scope: EditorScope, listener: MessageListenerData) => {
    const memberById = scope === 'global' ? globalMemberById : groupMemberById;
    return buildListenerSavePayload(listener, openId => memberById.get(openId)?.memberType);
  };
  const setCustomDraft: Dispatch<SetStateAction<MessageListenerData>> = action => setCustomEdit(current => current && {
    ...current,
    draft: typeof action === 'function' ? action(current.draft) : action,
  });
  const confirmDiscard = (message: string) => confirm({ title: tr('listeners.discardTitle'), message, confirmLabel: tr('listeners.discardConfirm'), danger: true });

  // Unsaved edits survive tab switches; leaving the page, switching Bot or
  // switching group asks first.
  const dirtyRef = useRef(false);
  dirtyRef.current = ready && (globalDirty || customDirty);
  useEffect(() => setLeaveGuard(() => dirtyRef.current
    ? { title: tr('listeners.discardTitle'), message: tr('listeners.discardLeave'), confirmLabel: tr('listeners.discardConfirm') }
    : null), [tr]);
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!dirtyRef.current) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  const invalidatePreview = (scope: EditorScope) => {
    const generation = scope === 'global' ? globalPreviewGeneration : groupPreviewGeneration;
    generation.current += 1;
    const timer = scope === 'global' ? globalRunTimer : groupRunTimer;
    if (timer.current !== undefined) { clearTimer(timer.current); timer.current = undefined; }
    (scope === 'global' ? setGlobalPreviewStatus : setGroupPreviewStatus)({ kind: 'idle' });
  };
  const selectBot = async (id: string) => {
    if (id === botIdRef.current) return;
    const switchGen = ++botSwitchGenRef.current;
    const expectedContextGen = contextGeneration.current;
    const fromBotId = botIdRef.current;
    if (dirtyRef.current) {
      const ok = await confirmDiscard(tr('listeners.discardBot'));
      if (!ok || !mountedRef.current) return;
      if (switchGen !== botSwitchGenRef.current
        || expectedContextGen !== contextGeneration.current
        || botIdRef.current !== fromBotId) return;
    }
    // Invalidate synchronously, rather than waiting for the effect after the
    // render. A just-resolved preview/save promise must not get even one frame
    // to write its old Bot's result into the new Bot's editor, and no stale
    // chat IDs may trigger member fetches against the new Bot.
    contextGeneration.current += 1;
    fullRefreshGenRef.current += 1;
    groupsRefreshGenRef.current += 1;
    groupSwitchGenRef.current += 1;
    chatWriteGenRef.current.clear();
    refreshAbortRef.current?.abort();
    refreshAbortRef.current = null;
    invalidatePreview('global');
    invalidatePreview('group');
    globalSavingRef.current = false;
    savingChatIdRef.current = null;
    setGlobalSaving(false);
    setSavingChatId(null);
    setCustomEdit(null);
    setExpanded(undefined);
    setSampleChatId(undefined);
    setListenerGroups([]);
    setFlash(null);
    setGlobalMemberSnapshot(undefined);
    setGroupMemberSnapshot(undefined);
    setLoadState({});
    botIdRef.current = id;
    setBotId(id);
  };
  const selectSampleChat = (id: string) => {
    invalidatePreview('global');
    setSampleChatId(id);
  };
  const selectGroup = async (id: string) => {
    if (id === expandedRef.current) return;
    const switchGen = ++groupSwitchGenRef.current;
    const expectedContextGen = contextGeneration.current;
    const expectedBotId = botIdRef.current ?? '';
    const fromChatId = expandedRef.current;
    if (customDirty && customEdit) {
      const ok = await confirmDiscard(tr('listeners.discardGroup', { name: groupName(customEdit.chatId) }));
      if (!ok || !mountedRef.current) return;
      if (switchGen !== groupSwitchGenRef.current
        || expectedContextGen !== contextGeneration.current
        || botIdRef.current !== expectedBotId
        || expandedRef.current !== fromChatId) return;
    }
    invalidatePreview('group');
    setCustomEdit(null);
    setFlash(current => current?.scope === 'group' ? null : current);
    expandedRef.current = id;
    setExpanded(id);
  };
  useEffect(() => { invalidatePreview('global'); }, [botId, sampleChatId]);
  useEffect(() => { invalidatePreview('group'); }, [botId, expanded]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      refreshAbortRef.current?.abort();
      refreshAbortRef.current = null;
      globalPreviewGeneration.current += 1;
      groupPreviewGeneration.current += 1;
      if (globalRunTimer.current !== undefined) { clearTimer(globalRunTimer.current); globalRunTimer.current = undefined; }
      if (groupRunTimer.current !== undefined) { clearTimer(groupRunTimer.current); groupRunTimer.current = undefined; }
    };
  }, []);

  const saveGlobal = async () => {
    if (!botId || globalSavingRef.current) return;
    const snapshot = global;
    const problem = listenerProblem(snapshot);
    if (problem) { setFlash({ text: listenerErrorText(problem, tr), isError: true, id: Date.now(), scope: 'global' }); return; }
    const requestBotId = botId;
    const expectedContextGen = contextGeneration.current;
    const expectedDraftKey = listenerDraftKey(snapshot);
    globalSavingRef.current = true;
    let startedRequest = false;
    try {
      // The global rule runs in every inheriting group at once: say how far a
      // change that makes it fire more (or reply more visibly) reaches.
      const widening = describeListenerWidening(savedGlobal, snapshot, LISTENER_MESSAGE_TYPES);
      if (modeCounts.inherit > 0 && widening.length > 0) {
        const ok = await confirm({
          title: tr('listeners.confirmGlobalTitle'),
          message: tr('listeners.confirmGlobal', { count: modeCounts.inherit, changes: widening.map(reason => tr(`listeners.widen.${reason}`)).join(tr('listeners.listSeparator')) }),
          confirmLabel: tr('roles.save'),
        });
        if (!ok || !mountedRef.current) return;
        if (!shouldProceedAfterConfirm(
          { contextGeneration: expectedContextGen, botId: requestBotId, draftKey: expectedDraftKey },
          { contextGeneration: contextGeneration.current, botId: botIdRef.current ?? '', draftKey: globalDraftKeyRef.current },
        )) return;
      }
      startedRequest = true;
      setGlobalSaving(true);
      await api(
        `/api/global-message-listener/${encodeURIComponent(requestBotId)}`,
        { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payloadFor('global', snapshot)) },
        { allowEmpty: true },
      );
      if (!mountedRef.current || expectedContextGen !== contextGeneration.current || botIdRef.current !== requestBotId) return;
      setSavedGlobal(snapshot);
      setFlash({ text: tr('roles.saved'), id: Date.now(), scope: 'global' });
    } catch (error) {
      if (mountedRef.current && expectedContextGen === contextGeneration.current && botIdRef.current === requestBotId && !isAbortError(error)) {
        setFlash({ text: tr('listeners.saveFailed', { reason: listenerErrorText(error, tr) }), isError: true, id: Date.now(), scope: 'global' });
      }
    } finally {
      if (expectedContextGen === contextGeneration.current) {
        globalSavingRef.current = false;
        if (startedRequest && mountedRef.current) setGlobalSaving(false);
      }
    }
  };
  const setMode = async (group: ListenerGroup, mode: GroupMode) => {
    if (!botId) return;
    if (savingChatIdRef.current === group.chatId) return;
    const pending = customEdit?.chatId === group.chatId && !customEdit.persisted ? customEdit : null;
    if (mode === (pending ? 'custom' : group.mode)) return;
    if (mode === 'custom') {
      // Only a local draft until saved: the group keeps running its saved mode.
      invalidatePreview('group');
      const base = cloneListener(group.listener ?? savedGlobal);
      setCustomEdit({ botId, chatId: group.chatId, persisted: false, base, draft: cloneListener(base) });
      return;
    }
    const requestBotId = botId;
    const expectedContextGen = contextGeneration.current;
    const expectedChatWriteGen = chatWriteGenRef.current.get(group.chatId) ?? 0;
    if (pending) {
      if (customEdited) {
        const ok = await confirmDiscard(tr('listeners.discardGroup', { name: groupName(group.chatId) }));
        if (!ok || !mountedRef.current) return;
        if (!shouldProceedAfterConfirm(
          { contextGeneration: expectedContextGen, botId: requestBotId, chatId: group.chatId },
          { contextGeneration: contextGeneration.current, botId: botIdRef.current ?? '', chatId: expandedRef.current ?? '' },
        ) || (chatWriteGenRef.current.get(group.chatId) ?? 0) !== expectedChatWriteGen) return;
      }
      invalidatePreview('group');
      setCustomEdit(null);
      // Backing out of an unsaved switch to custom needs no write.
      if (mode === group.mode) return;
    } else if (group.mode === 'custom') {
      const ok = await confirm({ title: tr('listeners.confirmDeleteCustomTitle'), message: tr('listeners.confirmDeleteCustom'), danger: true });
      if (!ok || !mountedRef.current) return;
      if (!shouldProceedAfterConfirm(
        { contextGeneration: expectedContextGen, botId: requestBotId, chatId: group.chatId },
        { contextGeneration: contextGeneration.current, botId: botIdRef.current ?? '', chatId: expandedRef.current ?? '' },
      ) || (chatWriteGenRef.current.get(group.chatId) ?? 0) !== expectedChatWriteGen) return;
    }
    if (savingChatIdRef.current === group.chatId) return;
    const chatWriteGen = nextChatWriteGen(group.chatId);
    const previous = group;
    invalidatePreview('group');
    // Switching policy should feel instantaneous. Persist in the background;
    // only restore the previous state when this write is still the latest for
    // the chat and actually fails.
    setListenerGroups(current => current.map(item => item.chatId === group.chatId ? { ...item, mode, listener: null } : item));
    try {
      await api(
        `/api/group-message-listeners/${encodeURIComponent(requestBotId)}/${encodeURIComponent(group.chatId)}`,
        { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode }) },
        { allowEmpty: true },
      );
    } catch (error) {
      if (mountedRef.current
        && shouldApplyChatMutation(expectedContextGen, contextGeneration.current, chatWriteGen, chatWriteGenRef.current.get(group.chatId))
        && !isAbortError(error)) {
        setListenerGroups(current => current.map(item => item.chatId === previous.chatId ? previous : item));
        // inherit / disabled render no editor, so there is no inline flash slot.
        toast(tr('listeners.switchFailed', { reason: listenerErrorText(error, tr) }), { kind: 'error' });
      }
    }
  };
  const saveCustom = async () => {
    if (!botId || !customEdit) return;
    const { chatId: requestChatId, draft: snapshot } = customEdit;
    if (savingChatIdRef.current === requestChatId) return;
    const problem = listenerProblem(snapshot);
    if (problem) { setFlash({ text: listenerErrorText(problem, tr), isError: true, id: Date.now(), scope: 'group', chatId: requestChatId }); return; }
    const requestBotId = botId;
    const expectedContextGen = contextGeneration.current;
    const chatWriteGen = nextChatWriteGen(requestChatId);
    const payload = payloadFor('group', snapshot);
    savingChatIdRef.current = requestChatId;
    setSavingChatId(requestChatId);
    try {
      const saved = await api(
        `/api/group-message-listeners/${encodeURIComponent(requestBotId)}/${encodeURIComponent(requestChatId)}`,
        { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'custom', listener: payload }) },
      );
      if (!mountedRef.current || !shouldApplyChatMutation(expectedContextGen, contextGeneration.current, chatWriteGen, chatWriteGenRef.current.get(requestChatId))) return;
      // The daemon's answer is what the group now runs; a rule it did not keep
      // must not read as saved. The editor may be gone after the re-read, so toast.
      if (saved?.mode !== 'custom' || !saved.listener) {
        toast(tr('listeners.customNotKept', { name: groupName(requestChatId) }), { kind: 'error' });
        void refresh(requestBotId, { groupsOnly: true });
        return;
      }
      setCustomEdit(current => current && current.botId === requestBotId && current.chatId === requestChatId ? { ...current, persisted: true, base: snapshot } : current);
      setListenerGroups(current => current.map(item => item.chatId === requestChatId ? { ...item, mode: 'custom', listener: payload } : item));
      if (expandedRef.current === requestChatId) {
        setFlash({ text: tr('roles.saved'), id: Date.now(), scope: 'group', chatId: requestChatId });
      }
      // Re-sync from the daemon; the local update above already reflects the save.
      void refresh(requestBotId, { groupsOnly: true });
    } catch (error) {
      if (mountedRef.current
        && shouldApplyChatMutation(expectedContextGen, contextGeneration.current, chatWriteGen, chatWriteGenRef.current.get(requestChatId))
        && !isAbortError(error)
        && expandedRef.current === requestChatId) {
        setFlash({ text: tr('listeners.saveFailed', { reason: listenerErrorText(error, tr) }), isError: true, id: Date.now(), scope: 'group', chatId: requestChatId });
      }
    } finally {
      if (expectedContextGen === contextGeneration.current && savingChatIdRef.current === requestChatId) {
        savingChatIdRef.current = null;
        if (mountedRef.current) setSavingChatId(null);
      }
    }
  };
  const patch = (scope: EditorScope, setter: Dispatch<SetStateAction<MessageListenerData>>) => (value: Partial<MessageListenerData>) => {
    invalidatePreview(scope);
    setter(current => ({ ...current, ...value }));
  };
  const setTargets = (setter: Dispatch<SetStateAction<MessageListenerData>>, ids: string[], listening: boolean) => setter(current => {
    const mode = current.senderPolicy?.mode === 'all_except_excluded' ? 'all_except_excluded' : 'include_only';
    const key = mode === 'include_only' ? 'includeSenderOpenIds' : 'excludeSenderOpenIds';
    const previous = new Set(current.senderPolicy?.[key] ?? []);
    ids.forEach(id => listening === (mode === 'include_only') ? previous.add(id) : previous.delete(id));
    return { ...current, senderPolicy: { ...current.senderPolicy, [key]: [...previous] } };
  });
  const previewFor = async (scope: EditorScope, mode: 'preview' | 'run' | 'preflight', listener: MessageListenerData) => {
    const run = mode === 'run';
    const chatId = scope === 'global' ? sampleChatId : expanded;
    const limit = clampPreviewLimit(scope === 'global' ? globalPreviewLimit : groupPreviewLimit);
    const generationRef = scope === 'global' ? globalPreviewGeneration : groupPreviewGeneration;
    const timerRef = scope === 'global' ? globalRunTimer : groupRunTimer;
    const setStatus = scope === 'global' ? setGlobalPreviewStatus : setGroupPreviewStatus;
    if (!botId || !chatId) return;
    // Preview always evaluates the rule as enabled.
    const problem = listenerProblem({ ...listener, enabled: true });
    if (problem) { setStatus({ kind: 'error', text: listenerErrorText(problem, tr) }); return; }
    const requestBotId = botId;
    const expectedContextGen = contextGeneration.current;
    const expectedPreviewGen = generationRef.current;
    const expectedDraftKey = listenerDraftKey(listener);
    // A test run posts real replies into the group.
    if (run) {
      const ok = await confirm({
        title: tr('listeners.confirmRunTitle'),
        message: tr('listeners.confirmRun', { group: groupName(chatId), count: limit }),
        confirmLabel: tr('listeners.confirmRunLabel'),
      });
      if (!ok || !mountedRef.current) return;
      const currentChatId = scope === 'global' ? sampleChatIdRef.current : expandedRef.current;
      const currentDraftKey = scope === 'global' ? globalDraftKeyRef.current : customDraftKeyRef.current;
      if (!shouldProceedAfterConfirm(
        {
          contextGeneration: expectedContextGen,
          botId: requestBotId,
          chatId,
          previewGeneration: expectedPreviewGen,
          draftKey: expectedDraftKey,
        },
        {
          contextGeneration: contextGeneration.current,
          botId: botIdRef.current ?? '',
          chatId: currentChatId ?? '',
          previewGeneration: generationRef.current,
          draftKey: currentDraftKey ?? '',
        },
      )) return;
    }
    if (timerRef.current !== undefined) {
      clearTimer(timerRef.current);
      timerRef.current = undefined;
    }
    const generation = ++generationRef.current;
    setStatus({ kind: 'loading', mode });
    try {
      const payload = payloadFor(scope, listener);
      const response = run
        ? await runMessageListenerPreview(requestBotId, chatId, payload, limit)
        : await previewMessageListener(requestBotId, chatId, payload, mode === 'preflight' ? 1 : limit, mode === 'preflight');
      if (!mountedRef.current || generation !== generationRef.current || expectedContextGen !== contextGeneration.current) return;
      const runId = run ? response.runId : undefined;
      const rows = response.results;
      // A run may have admitted some messages even when another message failed.
      // The daemon returns their individual receipts together with the run ID.
      const tracked = runId && Array.isArray(rows) && rows.length > 0;
      if (!response.ok && !tracked) {
        setStatus({ kind: 'error', text: response.error ? listenerErrorText(response.error, tr) : tr('roles.listenerPreviewFailed') });
        return;
      }
      setStatus({ kind: 'result', response, mode });
      const pending = (row: MessageListenerRunPreviewResult) => row.state === 'triggered' || row.state === 'running';
      if (!tracked || !rows.some(pending)) return;

      let reading = false;
      let pollAttempts = 0;
      const schedulePoll = (fn: () => Promise<void>) => {
        timerRef.current = scheduleTimer(() => { void fn(); }, RUN_POLL_INTERVAL_MS);
      };
      const poll = async (manualRetry = false): Promise<void> => {
        if (!mountedRef.current || generation !== generationRef.current || expectedContextGen !== contextGeneration.current || reading) return;
        if (manualRetry) pollAttempts = 0;
        reading = true;
        if (timerRef.current !== undefined) {
          clearTimer(timerRef.current);
          timerRef.current = undefined;
        }
        try {
          const status = await loadMessageListenerRunPreviewStatus(requestBotId, chatId, runId);
          if (!mountedRef.current || generation !== generationRef.current || expectedContextGen !== contextGeneration.current) return;
          const merged = status.ok && status.results ? mergeRunReceipt(rows, status.results, runId) : undefined;
          if (!merged) throw new Error('run_status_unavailable');
          pollAttempts += 1;
          const stillPending = merged.some(pending);
          const reachedLimit = stillPending && pollAttempts >= MAX_RUN_POLL_ATTEMPTS;
          setStatus(previous => previous.kind === 'result' && previous.response.runId === runId
            ? { ...previous, retryStatus: reachedLimit ? () => void poll(true) : undefined, response: { ...previous.response, results: merged } }
            : previous);
          if (stillPending && !reachedLimit) schedulePoll(() => poll(false));
        } catch {
          if (mountedRef.current && generation === generationRef.current && expectedContextGen === contextGeneration.current) {
            setStatus(previous => previous.kind === 'result' && previous.response.runId === runId
              ? { ...previous, retryStatus: () => void poll(true) }
              : previous);
          }
        } finally { reading = false; }
      };
      schedulePoll(() => poll(false));
    } catch (error) {
      if (mountedRef.current && generation === generationRef.current && expectedContextGen === contextGeneration.current) {
        setStatus({ kind: 'error', text: listenerErrorText(error, tr) });
      }
    }
  };
  const editor = (scope: EditorScope, listener: MessageListenerData, setter: Dispatch<SetStateAction<MessageListenerData>>) => {
    const isGlobal = scope === 'global';
    const members = isGlobal ? globalMembers : groupMembers;
    const memberById = isGlobal ? globalMemberById : groupMemberById;
    const previewLimit = isGlobal ? globalPreviewLimit : groupPreviewLimit;
    const previewStatus = isGlobal ? globalPreviewStatus : groupPreviewStatus;
    // Every policy edit goes through a functional update that MERGES into the
    // current draft (see listener-draft.ts): the editor reports partial patches.
    const update = (next: (current: MessageListenerData) => MessageListenerData) => { invalidatePreview(scope); setter(next); };
    const setTargetsForScope = (ids: string[], listening: boolean) => { invalidatePreview(scope); setTargets(setter, ids, listening); };
    const scopedFlash = flash?.scope === scope && (isGlobal || flash.chatId === expanded) ? flash : null;
    return <MessageListenerEditor listener={listener} members={members} memberById={memberById} promptByteLen={new TextEncoder().encode(listener.prompt).length} loading={false} membersLoading={isGlobal ? !globalMembersReady : !groupMembersReady} flash={scopedFlash} tr={tr} previewLimit={previewLimit} previewStatus={previewStatus} previewScope={scope} onPatch={patch(scope, setter)} onSenderPolicyPatch={senderPolicy => update(current => patchListenerSenderPolicy(current, senderPolicy))} onMessagePolicyPatch={messagePolicy => update(current => patchListenerMessagePolicy(current, messagePolicy))} onContentPolicyPatch={contentPolicy => update(current => patchListenerContentPolicy(current, contentPolicy))} onToggleSenderType={(type, checked) => update(current => toggleListenerSenderType(current, type, checked))} onToggleMsgType={(type, checked) => update(current => toggleListenerMsgType(current, type, checked))} onSetTargetPolicy={(id, listening) => setTargetsForScope([id], listening)} onSetTargetsPolicy={setTargetsForScope} onSetSenderMode={mode => update(current => patchListenerSenderPolicy(current, { mode }))} onPreview={() => void previewFor(scope, 'preview', listener)} onRunPreview={() => void previewFor(scope, 'run', listener)} onPreflightPreview={isGlobal ? undefined : () => void previewFor(scope, 'preflight', listener)} onPreviewLimitChange={limit => { invalidatePreview(scope); (isGlobal ? setGlobalPreviewLimit : setGroupPreviewLimit)(clampPreviewLimit(limit)); }} />;
  };

  const selectedPending = !!selected && customEdit?.chatId === selected.chatId && !customEdit.persisted;
  const selectedMode: GroupMode | undefined = selectedPending ? 'custom' : selected?.mode;
  const isSelectedSaving = !!selected && savingChatId === selected.chatId;
  const selectedDescription = !selected ? '' : selectedPending
    ? tr('listeners.descPendingCustom')
    : selected.mode === 'inherit' ? tr('listeners.descInherit')
      : selected.mode === 'disabled' ? tr('listeners.descDisabled')
        : selected.listener?.enabled ? tr('listeners.descCustom') : tr('listeners.descCustomOff');
  const workspace = () => {
    if (loadState.error && loadState.botId === botId) {
      return <div className="roles-empty message-listener-load-error">
        <p>{tr('listeners.loadFailed', { reason: loadState.error })}</p>
        <button type="button" onClick={() => void (botId ? refresh() : loadInitial())}>{tr('listeners.retry')}</button>
      </div>;
    }
    if (!botId) return <div className="roles-empty">{tr('listeners.noBots')}</div>;
    if (!ready) return <LoadingState label={tr('common.loading')} />;
    return <>
      <ListenerTabs active={tab} groupCount={listenerGroups.length} globalEnabled={savedGlobal.enabled} globalDirty={globalDirty} onChange={setTab} />
      <section id="message-listener-panel-groups" role="tabpanel" aria-labelledby="message-listener-tab-groups" className="message-listener-panel message-listener-groups" hidden={tab !== 'groups'}>
        <div className="message-listener-panel-head">
          <p>{tr('listeners.groupsHint')}</p>
          {listenerGroups.length > 0 ? <span className="message-listener-mode-counts">{tr('listeners.groupCounts', { listening: modeCounts.listening, inherit: modeCounts.inherit, custom: modeCounts.custom, disabled: modeCounts.disabled })}</span> : null}
        </div>
        {!savedGlobal.enabled && modeCounts.inherit > 0 ? <div className="message-listener-banner" role="status">
          <span>{tr('listeners.globalOffBanner', { count: modeCounts.inherit })}</span>
          <button type="button" className="message-listener-link" onClick={() => setTab('global')}>{tr('listeners.enableGlobal')} →</button>
        </div> : null}
        {listenerGroups.length === 0 ? <div className="roles-empty">{tr('listeners.noGroups')}</div> : (
          <div className="message-listener-split">
            <nav className="message-listener-group-list" aria-label={tr('listeners.joinedGroups')}>
              <div className="message-listener-list-head"><strong>{tr('listeners.groupsHead')}</strong><span>{listenerGroups.length}</span></div>
              <input className="message-listener-group-search" type="search" value={groupQuery} onChange={event => setGroupQuery(event.currentTarget.value)} placeholder={tr('listeners.searchGroups')} aria-label={tr('listeners.searchGroups')} />
              <div className="message-listener-group-scroll">
              {visibleGroups.map(group => {
                const listening = isListening(group, savedGlobal);
                const unsaved = customDirty && customEdit?.chatId === group.chatId;
                const parts = resolveGroupLabelParts(groupLabelMap, group.chatId, group.name);
                return <button key={group.chatId} className={`message-listener-group-item ${expanded === group.chatId ? 'selected' : ''}`} aria-pressed={expanded === group.chatId} title={parts.tooltip} onClick={() => void selectGroup(group.chatId)}>
                  <strong>{renderGroupLabel(parts)}</strong>
                  <span className="message-listener-group-meta">
                    <span className={`message-listener-group-status ${group.mode}`}>{tr(MODE_LABEL_KEY[group.mode])}</span>
                    <span className={`message-listener-effective ${listening ? 'on' : 'off'}`}>{tr(listening ? 'listeners.listening' : 'listeners.notListening')}</span>
                    {unsaved ? <span className="message-listener-unsaved-tag">{tr('listeners.unsaved')}</span> : null}
                  </span>
                </button>;
              })}
              {visibleGroups.length === 0 ? <div className="message-listener-no-match">{tr('listeners.noGroupMatch')}</div> : null}
              </div>
            </nav>
            <div className="message-listener-group-detail">
              {selected && selectedMode ? <>
                <div className="message-listener-detail-head">
                  <div>
                    <h3 title={resolveGroupLabelParts(groupLabelMap, selected.chatId, selected.name).tooltip}>
                      {renderGroupLabel(resolveGroupLabelParts(groupLabelMap, selected.chatId, selected.name))}
                    </h3>
                    <p>{selectedDescription}</p>
                  </div>
                  <div className="message-listener-detail-actions">
                    <span className={`message-listener-mode ${selectedMode}`}>{tr(MODE_LABEL_KEY[selectedMode])}</span>
                    {customDirty ? <span className="message-listener-unsaved">{tr('listeners.unsavedChanges')}</span> : null}
                    {selectedMode === 'custom' ? <button type="button" className="primary" disabled={isSelectedSaving || !customEdit} onClick={() => void saveCustom()}>{isSelectedSaving ? '...' : tr('roles.save')}</button> : null}
                  </div>
                </div>
                <div className="message-listener-detail-body">
                  <div className="segmented message-listener-mode-picker">
                    <button className={selectedMode === 'inherit' ? 'active' : ''} disabled={isSelectedSaving} onClick={() => void setMode(selected, 'inherit')}>{tr('listeners.pickInherit')}</button>
                    <button className={selectedMode === 'disabled' ? 'active' : ''} disabled={isSelectedSaving} onClick={() => void setMode(selected, 'disabled')}>{tr('listeners.pickDisabled')}</button>
                    <button className={selectedMode === 'custom' ? 'active' : ''} disabled={isSelectedSaving} onClick={() => void setMode(selected, 'custom')}>{tr('listeners.pickCustom')}</button>
                  </div>
                  {selectedMode === 'inherit' ? <div className="message-listener-inherit-summary">
                    <div className="message-listener-summary-icon">◎</div>
                    <div>
                      <strong>{tr(savedGlobal.enabled ? 'listeners.inheritOn' : 'listeners.inheritOff')}</strong>
                      <p>{savedGlobal.enabled
                        ? tr('listeners.inheritSummary', {
                          reply: tr(savedGlobal.replyPolicy?.mode === 'none' ? 'listeners.replyNone' : savedGlobal.replyPolicy?.mode === 'chat' ? 'listeners.replyChat' : 'listeners.replyThread'),
                          keywords: [
                            ...(savedGlobal.contentPolicy?.includeKeywords?.length
                              ? [tr('listeners.keywords', { keywords: savedGlobal.contentPolicy.includeKeywords.join(tr('listeners.listSeparator')) })]
                              : []),
                            ...(savedGlobal.contentPolicy?.excludeKeywords?.length
                              ? [tr('listeners.excludeKeywords', { keywords: savedGlobal.contentPolicy.excludeKeywords.join(tr('listeners.listSeparator')) })]
                              : []),
                          ].join(' · ') || tr('listeners.noKeywords'),
                        })
                        : tr('listeners.inheritOffHint')}</p>
                      <button type="button" className="message-listener-link" onClick={() => setTab('global')}>{tr(savedGlobal.enabled ? 'listeners.viewGlobal' : 'listeners.enableGlobal')} →</button>
                    </div>
                  </div> : null}
                  {selectedMode === 'disabled' ? <div className="message-listener-disabled-summary"><strong>{tr('listeners.disabledTitle')}</strong><p>{tr('listeners.disabledHint')}</p></div> : null}
                  {selectedMode === 'custom' && customEdit ? <div className="message-listener-custom-form">{editor('group', customEdit.draft, setCustomDraft)}</div> : null}
                </div>
              </> : null}
            </div>
          </div>
        )}
      </section>
      <section id="message-listener-panel-global" role="tabpanel" aria-labelledby="message-listener-tab-global" className="message-listener-panel message-listener-global" hidden={tab !== 'global'}>
        <div className="message-listener-panel-head">
          <p>{tr('listeners.globalHint', { count: modeCounts.inherit })}</p>
          <div className="message-listener-panel-actions">
            {globalDirty ? <span className="message-listener-unsaved">{tr('listeners.unsavedChanges')}</span> : null}
            <button type="button" className="primary" disabled={globalSaving} onClick={() => void saveGlobal()}>{globalSaving ? '...' : tr('roles.save')}</button>
          </div>
        </div>
        <div className="message-listener-panel-body">
          <label className="roles-listener-field message-listener-sample"><span className="roles-field-label">{tr('listeners.sampleChat')}</span><select disabled={listenerGroups.length === 0} value={sampleChatId ?? ''} onChange={event => selectSampleChat(event.currentTarget.value)}><option value="" disabled>{tr(listenerGroups.length === 0 ? 'listeners.sampleChatNone' : 'listeners.sampleChatPick')}</option>{listenerGroups.map(group => <option key={group.chatId} value={group.chatId}>{group.name ?? group.chatId}</option>)}</select></label>
          <div className="message-listener-global-form">{editor('global', global, setGlobal)}</div>
        </div>
      </section>
    </>;
  };

  if (loading) return <LoadingState label={tr('common.loading')} />;
  return (
    <section className="page roles-page message-listener-page bot-defaults-page">
      <div className="page-heading"><div><p className="eyebrow">{tr('nav.group.workforce')}</p><h1>{tr('nav.messageListeners')}</h1></div></div>
      <div className="roles-layout">
        <aside className="bd-roster message-listener-bot-roster">
          <form id="bd-filters" onSubmit={event => event.preventDefault()}>
            <input type="search" value={botQuery} onChange={event => setBotQuery(event.currentTarget.value)} placeholder={tr('listeners.searchBots')} aria-label={tr('listeners.searchBotsLabel')} />
          </form>
          <div className="bd-roster-meta"><span>{tr('listeners.botCount', { count: visibleBots.length })}</span></div>
          <div className="bd-roster-list">{visibleBots.map(bot => (
          <div key={bot.larkAppId} className={`bd-roster-item ${botId === bot.larkAppId ? 'on' : ''}`} role="button" tabIndex={0} onClick={() => void selectBot(bot.larkAppId)} onKeyDown={event => {
            if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); void selectBot(bot.larkAppId); }
          }}>
            <Html html={botAvatarHtml({ name: bot.botName, larkAppId: bot.larkAppId, avatarUrl: bot.botAvatarUrl, size: 'sm' })} />
            <div className="bd-roster-tx"><b>{bot.botName}</b><span>{bot.larkAppId}</span></div>
          </div>
          ))}</div>
        </aside>
        <div className="roles-editor-panel message-listener-workspace">{workspace()}</div>
      </div>
    </section>
  );
}

export function renderMessageListenersPage(root: HTMLElement): PageDisposer { return mountReactPage(root, <MessageListenersPage />); }
