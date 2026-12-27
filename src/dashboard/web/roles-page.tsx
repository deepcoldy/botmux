import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { DropdownMenu, dropdownLabel, Html, LoadingState, RefreshIconButton } from './dashboard-components.js';
import { isRoleInjectMode } from '../../core/role-inject-mode.js';
import {
  filterListenerTargets,
  listenerTargetStateFor,
} from './listener-filters.js';
import { useT } from './react-hooks.js';
import { normalizeMessageListenerReplyMode } from '../../services/message-listener-reply-policy.js';
import { mountReactPage, type PageDisposer } from './react-mount.js';
import { GroupDefaultModelsRow } from './group-default-models.js';
import { GroupProfileStatus } from './group-profile-status.js';
import {
  buildGroupLabelMap,
  formatDisambiguatedGroupLabel,
  resolveGroupLabelParts,
  type GroupLabelParts,
} from './group-disambiguation.js';
import { renderGroupLabel } from './group-label.js';
import {
  applyRoleProfile,
  botInChatCount,
  botRoleCount,
  byteLength,
  deleteProfileEntry,
  deleteRole,
  entryForBot,
  filterRoleGroups,
  sortRoleGroups,
  filterRoleProfiles,
  formatListenerPreviewTime,
  hashChatId,
  hashBotId,
  isValidProfileId,
  loadGroups,
  loadProfileEntries,
  loadProfileEntry,
  loadProfiles,
  loadRole,
  loadRoleProfileContext,
  MAX_MESSAGE_LISTENER_PROMPT_BYTES,
  MAX_ROLE_BYTES,
  MESSAGE_LISTENER_WARN_BYTES,
  MAX_MESSAGE_LISTENER_PREVIEW_LIMIT,
  roleKey,
  roleInjectOptions,
  ROLE_WARN_BYTES,
  saveInjectMode,
  saveDispatchCompletionEnabled,
  saveReplyPrivately,
  saveProfileEntry,
  saveRole,
  type DashboardBot,
  type GroupInfo,
  type GroupMemberDisplay,
  type MessageListenerData,
  type MessageListenerPreviewItem,
  type MessageListenerPreviewResponse,
  type MessageListenerRunPreviewResult,
  type MessageListenerRunPreviewState,
  type RoleCompositionMode,
  type RoleData,
  type RoleInjectMode,
  type RoleSavePayload,
  type RoleProfileApplyResult,
  type RoleProfileContext,
  type RoleProfileEntry,
  type RoleProfileSummary,
} from './roles.js';
import { confirm } from './confirm-modal.js';
import { setLeaveGuard } from './leave-guard.js';
import {
  createScopedApplyController,
  runProfileApplyBatch,
  shouldRollbackOptimisticToggle,
  type ScopedApplyController,
} from './roles-async-guard.js';
import { botAvatarHtml, loadNameMaps } from './ui.js';

type RolesTab = 'groups' | 'profiles';
type ListenerTargetTab = 'members' | 'bots';
type SenderTypeOption = 'user' | 'bot';
type Translator = ReturnType<typeof useT>;

export const LISTENER_MESSAGE_TYPES = ['text', 'post', 'image', 'interactive', 'merge_forward'] as const;

/** Keywords accept comma (ASCII/CJK) or newline separators. */
function parseListenerKeywords(text: string): string[] {
  return [...new Set(text.split(/[,，\n]/).map(part => part.trim()).filter(Boolean))];
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export type FlashState = { text: string; isError?: boolean; id: number } | null;
type ApplyStatus =
  | { kind: 'idle' }
  | { kind: 'text'; text: string }
  | { kind: 'results'; preview: boolean; results: RoleProfileApplyResult[] };
export type ListenerPreviewStatus =
  | { kind: 'idle' }
  | { kind: 'loading'; mode: 'preview' | 'run' | 'preflight' }
  | { kind: 'result'; response: MessageListenerPreviewResponse; mode: 'preview' | 'run' | 'preflight'; retryStatus?: () => void }
  | { kind: 'error'; text: string };

const DEFAULT_LISTENER: MessageListenerData = {
  enabled: false,
  prompt: '',
  senderPolicy: {
    mode: 'include_only',
    includeSenderTypes: ['user'],
    excludeSelf: true,
  },
  messagePolicy: {
    includeMsgTypes: [...LISTENER_MESSAGE_TYPES],
    scope: 'top_level',
  },
};

export function cloneListener(listener: MessageListenerData | null | undefined): MessageListenerData {
  // Mirror the backend storage default: persisted configs OMIT `mode` when it
  // equals 'all_except_excluded' (see message-listener-store sanitize +
  // bot-registry normalize), so an ABSENT mode means all_except_excluded, NOT
  // include_only. DEFAULT_LISTENER sets 'include_only' explicitly, so a
  // brand-new (unsaved) listener still starts on the allow-list. Treating an
  // absent mode as include_only here is what made the toggle snap back to
  // "listen to selected only" after saving "listen to all".
  const mode = listener?.senderPolicy?.mode === 'include_only' ? 'include_only' : 'all_except_excluded';
  return {
    enabled: listener?.enabled === true,
    autoCloseAfterCompletion: listener?.autoCloseAfterCompletion === true,
    name: listener?.name ?? '',
    replyCardTitle: listener?.replyCardTitle ?? '',
    workingDir: listener?.workingDir ?? '',
    prompt: listener?.prompt ?? '',
    senderPolicy: {
      mode,
      includeSenderOpenIds: [...(listener?.senderPolicy?.includeSenderOpenIds ?? [])],
      excludeSenderOpenIds: [...(listener?.senderPolicy?.excludeSenderOpenIds ?? [])],
      ...(listener?.senderPolicy?.excludeSenderKinds ? { excludeSenderKinds: { ...listener.senderPolicy.excludeSenderKinds } } : {}),
      includeSenderTypes: [...(listener?.senderPolicy?.includeSenderTypes ?? DEFAULT_LISTENER.senderPolicy?.includeSenderTypes ?? [])],
      excludeSenderTypes: [...(listener?.senderPolicy?.excludeSenderTypes ?? [])],
      excludeSelf: listener?.senderPolicy?.excludeSelf !== false,
    },
    messagePolicy: {
      includeMsgTypes: [...(listener?.messagePolicy?.includeMsgTypes ?? DEFAULT_LISTENER.messagePolicy?.includeMsgTypes ?? [])],
      scope: 'top_level',
    },
    replyPolicy: { mode: normalizeMessageListenerReplyMode(listener?.replyPolicy?.mode), sessionMode: 'per_message' },
    ...(listener?.preflight ? { preflight: { ...listener.preflight } } : {}),
    ...(listener?.contentPolicy ? {
      contentPolicy: {
        ...(listener.contentPolicy.includeKeywords ? { includeKeywords: [...listener.contentPolicy.includeKeywords] } : {}),
        ...(listener.contentPolicy.excludeKeywords ? { excludeKeywords: [...listener.contentPolicy.excludeKeywords] } : {}),
        ...(listener.contentPolicy.includeMentionedOpenIds ? { includeMentionedOpenIds: [...listener.contentPolicy.includeMentionedOpenIds] } : {}),
        ...(listener.contentPolicy.matchMode ? { matchMode: listener.contentPolicy.matchMode } : {}),
        ...(listener.contentPolicy.resolveDocumentTitles === true ? { resolveDocumentTitles: true } : {}),
      },
    } : {}),
  };
}

function groupHasAnyRoleOrListener(group: GroupInfo): boolean {
  return group.memberBots.some(bot => bot.inChat && (bot.hasRole || bot.hasMessageListener));
}

function memberDisplayName(member: GroupMemberDisplay | undefined, openId: string): string {
  return member?.name || openId;
}

function listenerRunPreviewStateClass(state: MessageListenerRunPreviewState | undefined, ok: boolean): string {
  if (!ok || state === 'failed') return 'error';
  if (state === 'replied' || state === 'completed') return 'ok';
  if (state === 'running') return 'running';
  return 'triggered';
}

function useAliveRef() {
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  return alive;
}

function useTimers() {
  const timers = useRef<Set<number>>(new Set());
  useEffect(() => () => {
    for (const timer of timers.current) window.clearTimeout(timer);
    timers.current.clear();
  }, []);

  return useCallback((fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      timers.current.delete(id);
      fn();
    }, ms);
    timers.current.add(id);
    return id;
  }, []);
}

function BotAvatar(props: { bot: { botName?: string; larkAppId?: string; botAvatarUrl?: string } }) {
  return (
    <Html html={botAvatarHtml({
      name: props.bot.botName,
      larkAppId: props.bot.larkAppId,
      avatarUrl: props.bot.botAvatarUrl,
      size: 'sm',
    })} />
  );
}

export function RolesPage(props: { tab: RolesTab }) {
  const tr = useT();
  const injectOptions = roleInjectOptions(tr);
  const alive = useAliveRef();
  const scheduleTimer = useTimers();
  const [groups, setGroups] = useState<GroupInfo[]>([]);
  const [allBots, setAllBots] = useState<DashboardBot[]>([]);
  const [profiles, setProfiles] = useState<RoleProfileSummary[]>([]);
  const [roleContext, setRoleContext] = useState<RoleProfileContext>({
    entriesByProfile: new Map(),
    effectiveRolesByBot: new Map(),
  });
  const [roleContextLoaded, setRoleContextLoaded] = useState(false);
  const [loadingTree, setLoadingTree] = useState(true);
  const [profileListLoading, setProfileListLoading] = useState(true);
  const [groupsFilter, setGroupsFilter] = useState('');
  const [profileFilter, setProfileFilter] = useState('');
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const [selectedBotId, setSelectedBotId] = useState<string | null>(null);
  const [selectedRole, setSelectedRole] = useState<RoleData | null>(null);
  const [roleReadFailed, setRoleReadFailed] = useState(false);
  const [editingContent, setEditingContent] = useState('');
  const [editingCompositionMode, setEditingCompositionMode] = useState<RoleCompositionMode | null>(null);
  const [editingInjectMode, setEditingInjectMode] = useState<RoleInjectMode>('every');
  const [editingDispatchCompletionEnabled, setEditingDispatchCompletionEnabled] = useState(false);
  const [privateReplySaving, setPrivateReplySaving] = useState(false);
  const [editingPrivateReplyNotice, setEditingPrivateReplyNotice] = useState('');
  const [roleSaving, setRoleSaving] = useState(false);
  const [roleDeleting, setRoleDeleting] = useState(false);
  const [injectSaving, setInjectSaving] = useState(false);
  const [dispatchCompletionSaving, setDispatchCompletionSaving] = useState(false);
  const [roleFlash, setRoleFlash] = useState<FlashState>(null);
  const [injectFlash, setInjectFlash] = useState<FlashState>(null);
  const [dispatchCompletionFlash, setDispatchCompletionFlash] = useState<FlashState>(null);
  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(null);
  const [selectedProfileBotId, setSelectedProfileBotId] = useState<string | null>(null);
  const [profileEntries, setProfileEntries] = useState<RoleProfileEntry[]>([]);
  const [profileEditingContent, setProfileEditingContent] = useState('');
  const [profileSavedContent, setProfileSavedContent] = useState('');
  const [selectedApplyGroupId, setSelectedApplyGroupId] = useState<string | null>(null);
  const [applyForce, setApplyForce] = useState(false);
  const [selectedApplyBotIds, setSelectedApplyBotIds] = useState<Set<string>>(() => new Set());
  const [profileSaving, setProfileSaving] = useState(false);
  const [profileDeleting, setProfileDeleting] = useState(false);
  const [profileFlash, setProfileFlash] = useState<FlashState>(null);
  const [applyStatus, setApplyStatus] = useState<ApplyStatus>({ kind: 'idle' });
  const [applyPending, setApplyPending] = useState<'preview' | 'apply' | null>(null);
  const applyControllerRef = useRef<ScopedApplyController | null>(null);
  if (!applyControllerRef.current) {
    applyControllerRef.current = createScopedApplyController();
  }
  const selectSerial = useRef(0);
  const loadedRole = useRef<{ key: string; serial: number } | null>(null);
  const roleSaveSerial = useRef<number | null>(null);
  const fullSaveRetrySerial = useRef<number | null>(null);
  // Reads and complete write lifecycles are ordered per group+bot. A re-selection
  // while a write is pending reads only after that write and its reconciliation finish.
  const roleOperationChains = useRef(new Map<string, Promise<unknown>>());
  // Writes to different targets may overlap; only the newest global snapshot may commit.
  const roleGlobalRefreshSerial = useRef(0);
  const roleContextRefreshSerial = useRef(0);
  const injectEditSerial = useRef(0);
  const dispatchEditSerial = useRef(0);
  const confirmedInjectModeRef = useRef<RoleInjectMode>('every');
  const confirmedDispatchCompletionRef = useRef(false);
  const profilesRef = useRef(profiles);
  profilesRef.current = profiles;
  const profileSelectSerial = useRef(0);
  // Async save continuations close over the render that started the save, so
  // they cannot see a later A->B->A navigation through state alone. Mirror the
  // latest selection and editor baseline for reconciliation decisions.
  const profileSelectionRef = useRef({ profileId: null as string | null, botId: null as string | null });
  profileSelectionRef.current = { profileId: selectedProfileId, botId: selectedProfileBotId };
  // Per-row explicit user-edit counters for the profile textarea. Unlike string
  // equality against the baseline, these survive an edit that happens to revert
  // to the old text (a real user action must not be treated as "no edit") and
  // attribute edits to the row they were made on (including the window where a
  // return GET is still pending but the new row is already selected).
  const profileRowEditRevRef = useRef(new Map<string, number>());
  // Row key whose committed content is currently bound to the textarea. The
  // selection moves before its GET resolves, so this distinguishes "editor is
  // showing this row" from "selection already moved but content is stale".
  const profileEditorRowRef = useRef<string | null>(null);
  // Per-row mutation epoch: a delete bumps the epoch so an in-flight save for
  // that row loses reconciliation and cannot resurrect the deleted entry.
  const profileRowEpochRef = useRef(new Map<string, number>());
  // Monotonic generation for profile entries-list requests so an old response
  // (e.g. a save's) cannot overwrite a newer delete/refresh result.
  const profileEntriesGenRef = useRef(0);
  const profileRowKey = (profileId: string, botId: string) => `${profileId}/${botId}`;
  const profileIdInputRef = useRef<HTMLInputElement | null>(null);
  const discardConfirmRef = useRef<AbortController | null>(null);
  useEffect(() => () => {
    discardConfirmRef.current?.abort();
    applyControllerRef.current?.invalidate();
  }, []);

  const selectedGroup = selectedGroupId ? groups.find(group => group.chatId === selectedGroupId) : undefined;
  const selectedBot = selectedGroup && selectedBotId
    ? selectedGroup.memberBots.find(bot => bot.larkAppId === selectedBotId)
    : undefined;
  const selectedProfileBot = selectedProfileBotId
    ? allBots.find(bot => bot.larkAppId === selectedProfileBotId)
    : undefined;
  const selectedProfileEntry = entryForBot(profileEntries, selectedProfileBotId);
  const selectedApplyGroup = selectedApplyGroupId
    ? groups.find(group => group.chatId === selectedApplyGroupId)
    : undefined;
  const effectiveApplyGroupId = selectedApplyGroupId ?? groups[0]?.chatId ?? null;
  const selectedApplyBots = selectedApplyGroup?.memberBots.filter(bot => bot.inChat) ?? [];
  const selectedApplyBotKey = selectedApplyBots.map(bot => bot.larkAppId).join('\u0000');
  const profileEntryKey = profileEntries.map(entry => entry.larkAppId).sort().join('\u0000');

  const filteredGroups = useMemo(
    () => filterRoleGroups(sortRoleGroups(groups), groupsFilter),
    [groups, groupsFilter],
  );
  const filteredProfiles = useMemo(
    () => filterRoleProfiles(profiles, profileFilter),
    [profiles, profileFilter],
  );
  const roleByteLen = byteLength(editingContent);
  const profileByteLen = byteLength(profileEditingContent);
  const isProfiles = props.tab === 'profiles';
  const roleDirty = Boolean(
    selectedRole && (
      editingContent !== (selectedRole.content ?? '')
      || editingCompositionMode !== (selectedRole.compositionMode ?? null)
      || (selectedRole.replyPrivately === true && editingPrivateReplyNotice.trim() !== (selectedRole.privateReplyNotice ?? ''))
    ),
  );
  const profileDirty = Boolean(
    selectedProfileId && selectedProfileBotId && profileEditingContent !== profileSavedContent,
  );
  const hasUnsavedChanges = isProfiles ? profileDirty : roleDirty;

  useEffect(() => {
    if (!hasUnsavedChanges) return;
    const cleanup = setLeaveGuard(() => ({
      title: tr('workspaceAgents.discardTitle'),
      message: tr('workspaceAgents.discard'),
      confirmLabel: tr('workspaceAgents.discardConfirm'),
    }));
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    const hasWindowEvents = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
    if (hasWindowEvents) window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      cleanup();
      if (hasWindowEvents) window.removeEventListener?.('beforeunload', onBeforeUnload);
    };
  }, [hasUnsavedChanges, tr]);

  async function confirmDiscardUnsaved(): Promise<boolean> {
    if (discardConfirmRef.current) return false;
    const controller = new AbortController();
    discardConfirmRef.current = controller;
    try {
      const ok = await confirm({
        title: tr('workspaceAgents.discardTitle'),
        message: tr('workspaceAgents.discard'),
        confirmLabel: tr('workspaceAgents.discardConfirm'),
        danger: true,
        signal: controller.signal,
      });
      return ok && alive.current && !controller.signal.aborted;
    } finally {
      if (discardConfirmRef.current === controller) discardConfirmRef.current = null;
    }
  }

  const flash = useCallback((setter: Dispatch<SetStateAction<FlashState>>, text: string, isError = false) => {
    if (!alive.current) return;
    const id = Date.now() + Math.random();
    setter({ text, isError, id });
    scheduleTimer(() => {
      if (!alive.current) return;
      setter(current => current?.id === id ? null : current);
    }, isError ? 3000 : 2000);
  }, [alive, scheduleTimer]);

  const syncApplyScope = useCallback((profileId: string | null, groupId: string | null) => {
    if (applyControllerRef.current?.setScope({ profileId, groupId })) {
      setApplyPending(null);
      setApplyStatus({ kind: 'idle' });
    }
  }, []);

  const refreshRoleContext = useCallback(async (nextGroups: GroupInfo[], nextProfiles: RoleProfileSummary[]) => {
    const serial = ++roleContextRefreshSerial.current;
    try {
      const context = await loadRoleProfileContext(nextGroups, nextProfiles);
      if (!alive.current || serial !== roleContextRefreshSerial.current) return;
      setRoleContext(context);
      setRoleContextLoaded(true);
    } catch {
      if (!alive.current || serial !== roleContextRefreshSerial.current) return;
      setRoleContext({ entriesByProfile: new Map(), effectiveRolesByBot: new Map() });
      setRoleContextLoaded(true);
    }
  }, [alive]);

  const refreshGroups = useCallback(async () => {
    const snapshot = await loadGroups();
    if (!alive.current) return snapshot;
    setGroups(snapshot.groups);
    setAllBots(snapshot.bots);
    return snapshot;
  }, [alive]);

  const refreshProfiles = useCallback(async () => {
    const nextProfiles = await loadProfiles();
    if (!alive.current) return nextProfiles;
    setProfiles(nextProfiles);
    return nextProfiles;
  }, [alive]);

  // Queue the complete operation, not just its network request. In particular, a
  // write's global refresh and editor commit finish before the next same-target
  // read/write starts. A rejected operation does not poison the target's queue.
  function enqueueRoleOperation<T>(groupId: string, botId: string, task: () => Promise<T>): Promise<T> {
    const key = JSON.stringify([groupId, botId]);
    const previous = roleOperationChains.current.get(key) ?? Promise.resolve();
    const result = previous.then(() => task());
    const tail = result.catch(() => undefined);
    roleOperationChains.current.set(key, tail);
    void tail.then(() => {
      if (roleOperationChains.current.get(key) === tail) roleOperationChains.current.delete(key);
    });
    return result;
  }

  // Writes to different targets can finish out of order. Commit only the newest
  // groups/context snapshot so an older, slower response cannot restore stale badges.
  async function refreshRoleGlobalState(): Promise<void> {
    const serial = ++roleGlobalRefreshSerial.current;
    try {
      const snapshot = await loadGroups();
      if (!alive.current || serial !== roleGlobalRefreshSerial.current) return;
      setGroups(snapshot.groups);
      setAllBots(snapshot.bots);
      await refreshRoleContext(snapshot.groups, profilesRef.current);
    } catch {
      // A refresh failure does not change the already-confirmed write result.
    }
  }

  const loadInitial = useCallback(async () => {
    setLoadingTree(true);
    setProfileListLoading(true);
    setRoleContextLoaded(false);
    try {
      const snapshot = await refreshGroups();
      if (!alive.current) return;
      const nextProfiles = await refreshProfiles();
      if (!alive.current) return;
      await loadNameMaps();
      if (!alive.current) return;

      const requestedChatId = hashChatId();
      const requestedBotId = hashBotId();
      const initialExpanded = new Set(snapshot.groups.filter(groupHasAnyRoleOrListener).map(group => group.chatId));
      if (requestedChatId && snapshot.groups.some(group => group.chatId === requestedChatId)) {
        initialExpanded.add(requestedChatId);
      }
      setExpandedGroups(initialExpanded);
      if (props.tab === 'profiles') {
        setSelectedApplyGroupId(current => {
          if (current) return current;
          if (requestedChatId && snapshot.groups.some(group => group.chatId === requestedChatId)) return requestedChatId;
          return snapshot.groups[0]?.chatId ?? null;
        });
      } else {
        setSelectedApplyGroupId(current => current ?? snapshot.groups[0]?.chatId ?? null);
        const requestedGroup = requestedChatId
          ? snapshot.groups.find(group => group.chatId === requestedChatId)
          : undefined;
        if (requestedGroup) {
          setSelectedGroupId(requestedGroup.chatId);
          const requestedBot = requestedBotId
            ? requestedGroup.memberBots.find(bot => bot.inChat && bot.larkAppId === requestedBotId)
            : undefined;
          if (requestedBot) void handleSelectBot(requestedGroup.chatId, requestedBot.larkAppId, { skipDirtyCheck: true });
        }
      }
      setLoadingTree(false);
      setProfileListLoading(false);
      void refreshRoleContext(snapshot.groups, nextProfiles);
    } catch {
      if (!alive.current) return;
      setLoadingTree(false);
      setProfileListLoading(false);
      setRoleContextLoaded(true);
    }
  }, [alive, props.tab, refreshGroups, refreshProfiles, refreshRoleContext]);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  useEffect(() => {
    if (selectedApplyGroupId || groups.length === 0) return;
    setSelectedApplyGroupId(groups[0].chatId);
  }, [groups, selectedApplyGroupId]);

  useEffect(() => {
    syncApplyScope(selectedProfileId, effectiveApplyGroupId);
  }, [selectedProfileId, effectiveApplyGroupId, syncApplyScope]);

  useEffect(() => {
    const defaults = new Set(
      selectedApplyBots
        .filter(bot => !!entryForBot(profileEntries, bot.larkAppId))
        .map(bot => bot.larkAppId),
    );
    setSelectedApplyBotIds(defaults);
    setApplyStatus({ kind: 'idle' });
  }, [profileEntryKey, selectedApplyBotKey]); // Re-default only when available bots/entries change.

  async function handleSelectBot(groupId: string, botId: string, opts?: { skipDirtyCheck?: boolean }): Promise<void> {
    if (!opts?.skipDirtyCheck && roleDirty && !await confirmDiscardUnsaved()) return;
    const serial = ++selectSerial.current;
    fullSaveRetrySerial.current = null;
    setSelectedGroupId(groupId);
    setSelectedBotId(botId);
    setRoleFlash(null);
    setRoleDeleting(false);
    setInjectSaving(false);
    setPrivateReplySaving(false);
    setDispatchCompletionSaving(false);
    setInjectFlash(null);
    setDispatchCompletionFlash(null);
    setSelectedRole(null);
    setRoleReadFailed(false);
    try {
      const role = await enqueueRoleOperation(groupId, botId, () => loadRole(botId, groupId));
      if (!alive.current || serial !== selectSerial.current) return;
      loadedRole.current = { key: roleKey(botId, groupId), serial };
      const loadedInjectMode: RoleInjectMode = isRoleInjectMode(role.injectMode) ? role.injectMode : 'every';
      const loadedDispatchCompletion = role.dispatchCompletionEnabled === true;
      confirmedInjectModeRef.current = loadedInjectMode;
      confirmedDispatchCompletionRef.current = loadedDispatchCompletion;
      setSelectedRole(role);
      setEditingContent(role.content ?? '');
      setEditingCompositionMode(role.compositionMode ?? null);
      setEditingPrivateReplyNotice(role.privateReplyNotice ?? '');
      setEditingInjectMode(loadedInjectMode);
      setEditingDispatchCompletionEnabled(loadedDispatchCompletion);
    } catch {
      if (alive.current && serial === selectSerial.current) setRoleReadFailed(true);
    }
  }

  async function handleGroupRefresh(): Promise<void> {
    if (roleDirty && !await confirmDiscardUnsaved()) return;
    const detail = roleSaveSerial.current === null && selectedGroupId && selectedBotId
      ? handleSelectBot(selectedGroupId, selectedBotId, { skipDirtyCheck: true })
      : undefined;
    await Promise.all([detail, refreshRoleGlobalState()]);
  }

  async function handleSaveRole(): Promise<void> {
    const groupId = selectedGroupId;
    const botId = selectedBotId;
    const serial = selectSerial.current;
    if (!groupId || !botId || !selectedRole || roleDeleting || roleSaveSerial.current !== null
      || loadedRole.current?.serial !== serial || loadedRole.current.key !== roleKey(botId, groupId)) return;

    const content = editingContent.trim();
    if (!content || roleByteLen > MAX_ROLE_BYTES) return;
    const mode = selectedRole.compositionMode && editingCompositionMode !== selectedRole.compositionMode
      ? editingCompositionMode
      : null;
    const payload: RoleSavePayload = mode && content === selectedRole.content && fullSaveRetrySerial.current !== serial
      ? { compositionMode: mode }
      : {
        content: editingContent,
        injectMode: editingInjectMode,
        dispatchCompletionEnabled: editingDispatchCompletionEnabled,
        ...(mode && { compositionMode: mode }),
      };
    const injectEditAtSave = injectEditSerial.current;
    const dispatchEditAtSave = dispatchEditSerial.current;
    roleSaveSerial.current = serial;
    setRoleSaving(true);
    await enqueueRoleOperation(groupId, botId, async () => {
      try {
        const ok = await saveRole(botId, groupId, payload).catch(() => false);
        if (!alive.current || serial !== selectSerial.current) return;
        // 读回属于本次写入，不重新加入同一目标队列。
        const role = await loadRole(botId, groupId).catch(() => null);
        if (!alive.current || serial !== selectSerial.current) return;
        if ('content' in payload) {
          // 完整保存未确认前，保留本次正文和设置的提交意图供重试。
          fullSaveRetrySerial.current = serial;
          if (injectEditSerial.current === injectEditAtSave) setEditingInjectMode(payload.injectMode);
          if (dispatchEditSerial.current === dispatchEditAtSave) setEditingDispatchCompletionEnabled(payload.dispatchCompletionEnabled);
        }
        if (!role) {
          flash(setRoleFlash, tr('roles.saveUnconfirmed'), true);
          return;
        }
        setSelectedRole(role);
        if (isRoleInjectMode(role.injectMode)) confirmedInjectModeRef.current = role.injectMode;
        if (typeof role.dispatchCompletionEnabled === 'boolean') {
          confirmedDispatchCompletionRef.current = role.dispatchCompletionEnabled;
        }
        const settingsMatch = !('content' in payload) || (
          role.injectMode === payload.injectMode
          && role.dispatchCompletionEnabled === payload.dispatchCompletionEnabled
        );
        const contentMatches = role.content === content;
        if (!ok || !contentMatches || (mode && role.compositionMode !== mode) || !settingsMatch) {
          const reason = tr(ok ? 'roles.saveUnconfirmed' : 'roles.saveFailed');
          const storedMode = role.compositionMode === 'append' ? 'roles.compositionAppend'
            : role.compositionMode === null ? 'roles.compositionUnavailable' : 'roles.compositionReplace';
          const stored = tr('roles.saveReadbackState', {
            mode: tr(storedMode),
            bytes: byteLength(role.content ?? ''),
            text: tr(contentMatches ? 'roles.readbackSameText' : 'roles.readbackDifferentText'),
          });
          flash(setRoleFlash, reason + ' ' + stored, true);
          return;
        }
        fullSaveRetrySerial.current = null;
        setEditingContent(content);
        setEditingCompositionMode(role.compositionMode ?? null);
        flash(setRoleFlash, tr('roles.saved'));
      } finally {
        roleSaveSerial.current = null;
        if (alive.current) setRoleSaving(false);
        // 列表与匹配结果继续复用已有刷新序号，不阻塞其它目标的保存。
        if (alive.current) await refreshRoleGlobalState();
      }
    });
  }

  async function handleDeleteRole(): Promise<void> {
    const groupId = selectedGroupId;
    const botId = selectedBotId;
    if (!groupId || !botId || !selectedRole) return;
    const serial = selectSerial.current;
    if (!await confirm({ title: tr('roles.deleteTitle'), message: tr('roles.confirmDelete'), danger: true })) return;
    if (!alive.current) return;
    setRoleDeleting(true);
    try {
      await enqueueRoleOperation(groupId, botId, async () => {
        const ok = await deleteRole(botId, groupId).catch(() => false);
        if (!alive.current) return;
        if (!ok) {
          if (serial === selectSerial.current) flash(setRoleFlash, tr('roles.deleteFailed'), true);
          return;
        }
        await refreshRoleGlobalState();
        if (!alive.current || serial !== selectSerial.current) return;
        confirmedInjectModeRef.current = 'every';
        confirmedDispatchCompletionRef.current = false;
        setSelectedGroupId(null);
        setSelectedBotId(null);
        setSelectedRole(null);
        setEditingContent('');
        setEditingCompositionMode(null);
        setEditingPrivateReplyNotice('');
        setEditingInjectMode('every');
        setEditingDispatchCompletionEnabled(false);
      });
    } finally {
      if (alive.current && serial === selectSerial.current) setRoleDeleting(false);
    }
  }

  async function handleInjectModeChange(mode: RoleInjectMode): Promise<void> {
    const groupId = selectedGroupId;
    const botId = selectedBotId;
    if (!groupId || !botId || !selectedRole || roleDeleting) return;
    const serial = selectSerial.current;
    const editSerial = ++injectEditSerial.current;
    setEditingInjectMode(mode);
    setInjectSaving(true);
    try {
      await enqueueRoleOperation(groupId, botId, async () => {
        const ok = await saveInjectMode(botId, groupId, mode).catch(() => false);
        if (!alive.current || serial !== selectSerial.current) return;
        if (ok) {
          confirmedInjectModeRef.current = mode;
        } else if (shouldRollbackOptimisticToggle(ok, editSerial, injectEditSerial.current)) {
          setEditingInjectMode(confirmedInjectModeRef.current);
        }
        flash(setInjectFlash, ok ? tr('roles.saved') : tr('roles.saveFailed'), !ok);
      });
    } finally {
      if (alive.current && serial === selectSerial.current && editSerial === injectEditSerial.current) {
        setInjectSaving(false);
      }
    }
  }

  async function handleReplyPrivatelyChange(settings: { replyPrivately?: boolean; privateReplyNotice?: string }): Promise<void> {
    const groupId = selectedGroupId;
    const botId = selectedBotId;
    if (!groupId || !botId || roleDeleting) return;
    const serial = selectSerial.current;
    setPrivateReplySaving(true);
    try {
      await enqueueRoleOperation(groupId, botId, async () => {
        const ok = await saveReplyPrivately(botId, groupId, settings);
        if (!alive.current || serial !== selectSerial.current) return;
        if (ok) {
          // This readback stays inside the target queue: a later DELETE cannot
          // finish first and then be overwritten by this older role snapshot.
          const role = await loadRole(botId, groupId).catch(() => null);
          if (!alive.current || serial !== selectSerial.current) return;
          if (!role) {
            setSelectedRole(previous => previous ? { ...previous, ...settings } : previous);
            flash(setRoleFlash, tr('roles.savedRefreshFailed'), true);
            return;
          }
          setSelectedRole(role);
        }
        flash(setRoleFlash, ok ? tr('roles.saved') : tr('roles.saveFailed'), !ok);
      });
    } catch {
      if (alive.current && serial === selectSerial.current) flash(setRoleFlash, tr('roles.saveFailed'), true);
    } finally {
      if (alive.current && serial === selectSerial.current) setPrivateReplySaving(false);
    }
  }

  async function handleDispatchCompletionEnabledChange(enabled: boolean): Promise<void> {
    const groupId = selectedGroupId;
    const botId = selectedBotId;
    if (!groupId || !botId || !selectedRole || roleDeleting) return;
    const serial = selectSerial.current;
    const editSerial = ++dispatchEditSerial.current;
    setEditingDispatchCompletionEnabled(enabled);
    setDispatchCompletionSaving(true);
    try {
      await enqueueRoleOperation(groupId, botId, async () => {
        const ok = await saveDispatchCompletionEnabled(botId, groupId, enabled).catch(() => false);
        if (!alive.current || serial !== selectSerial.current) return;
        if (ok) {
          confirmedDispatchCompletionRef.current = enabled;
        } else if (shouldRollbackOptimisticToggle(ok, editSerial, dispatchEditSerial.current)) {
          setEditingDispatchCompletionEnabled(confirmedDispatchCompletionRef.current);
        }
        flash(setDispatchCompletionFlash, ok ? tr('roles.saved') : tr('roles.saveFailed'), !ok);
      });
    } finally {
      if (alive.current && serial === selectSerial.current && editSerial === dispatchEditSerial.current) {
        setDispatchCompletionSaving(false);
      }
    }
  }

  // Load the profile entries list and commit only if this is the newest request.
  // Save/delete/select/refresh all funnel through this so an older response can
  // never overwrite a newer result (e.g. a save's entries landing after delete).
  const refreshProfileEntriesGuarded = async (profileId: string): Promise<void> => {
    // A late request for a profile the user has already left must not bump the
    // global generation: doing so would invalidate the active profile's
    // in-flight load. Re-check synchronously before taking a generation slot.
    if (profileSelectionRef.current.profileId !== profileId) return;
    const gen = ++profileEntriesGenRef.current;
    const entries = await loadProfileEntries(profileId);
    if (!alive.current || gen !== profileEntriesGenRef.current) return;
    // A profile switch during the await owns the list now; never let this
    // response (possibly for the previous profile) clobber the active one.
    if (profileSelectionRef.current.profileId !== profileId) return;
    setProfileEntries(entries);
  };

  async function handleSelectProfile(profileId: string): Promise<void> {
    const clean = profileId.trim();
    if (!isValidProfileId(clean)) return;
    if (profileDirty && !await confirmDiscardUnsaved()) return;
    const serial = ++profileSelectSerial.current;
    const nextApplyGroupId = selectedApplyGroupId ?? groups[0]?.chatId ?? null;
    syncApplyScope(clean, nextApplyGroupId);
    setSelectedProfileId(clean);
    setSelectedProfileBotId(null);
    profileSelectionRef.current = { profileId: clean, botId: null };
    setProfileEditingContent('');
    setProfileSavedContent('');
    profileEditorRowRef.current = null;
    setApplyStatus({ kind: 'idle' });
    setSelectedApplyGroupId(current => current ?? groups[0]?.chatId ?? null);
    // Must share the entries generation so a save's older entries response
    // cannot overwrite this reselect's list (same-profile or cross-profile).
    try {
      await refreshProfileEntriesGuarded(clean);
    } catch {
      return;
    }
    if (!alive.current || serial !== profileSelectSerial.current) return;
    setProfileFlash(null);
  }

  async function handleSelectProfileBot(botId: string): Promise<void> {
    if (!selectedProfileId) return;
    if (profileDirty && !await confirmDiscardUnsaved()) return;
    const serial = ++profileSelectSerial.current;
    setSelectedProfileBotId(botId);
    profileSelectionRef.current = { profileId: selectedProfileId, botId };
    const entry = await loadProfileEntry(selectedProfileId, botId);
    if (!alive.current || serial !== profileSelectSerial.current) return;
    const content = entry.content ?? '';
    setProfileEditingContent(content);
    setProfileSavedContent(content);
    profileEditorRowRef.current = profileRowKey(selectedProfileId, botId);
    await refreshProfileEntriesGuarded(selectedProfileId);
    if (!alive.current || serial !== profileSelectSerial.current) return;
    setProfileFlash(null);
  }

  async function handleProfileRefresh(): Promise<void> {
    const snapshot = await refreshGroups();
    if (!alive.current) return;
    const nextProfiles = await refreshProfiles();
    if (!alive.current) return;
    if (selectedProfileId) {
      await refreshProfileEntriesGuarded(selectedProfileId);
    }
    void refreshRoleContext(snapshot.groups, nextProfiles);
  }

  async function handleOpenProfile(): Promise<void> {
    const input = profileIdInputRef.current;
    const profileId = input?.value.trim() ?? '';
    if (!profileId) return;
    if (!isValidProfileId(profileId)) {
      input?.setCustomValidity(tr('roles.profileIdInvalid'));
      input?.reportValidity();
      return;
    }
    input?.setCustomValidity('');
    await handleSelectProfile(profileId);
    if (!alive.current) return;
    if (!location.hash.startsWith('#/roles/profile')) {
      location.hash = '#/roles/profile';
    }
  }

  async function handleSaveProfileEntry(): Promise<void> {
    const profileId = selectedProfileId;
    const botId = selectedProfileBotId;
    if (!profileId || !botId) return;
    const key = profileRowKey(profileId, botId);
    const savedContent = profileEditingContent;
    const editRevAtStart = profileRowEditRevRef.current.get(key) ?? 0;
    const epochAtStart = profileRowEpochRef.current.get(key) ?? 0;
    setProfileSaving(true);
    try {
      const ok = await saveProfileEntry(profileId, botId, savedContent).catch(() => false);
      if (!alive.current) return;
      // A delete (or newer row epoch) supersedes this save: never resurrect.
      if ((profileRowEpochRef.current.get(key) ?? 0) !== epochAtStart) return;
      // Reconcile the editor only when the user is currently viewing this row
      // (covers staying and A->B->A; a different active row is left untouched).
      const current = profileSelectionRef.current;
      if (ok && current.profileId === profileId && current.botId === botId) {
        // This reconciliation is authoritative for the row: invalidate any GET
        // (including a same-row reselect) still in flight so its older read
        // cannot land afterwards and overwrite the committed result.
        profileSelectSerial.current += 1;
        const editedAfterStart = (profileRowEditRevRef.current.get(key) ?? 0) > editRevAtStart;
        if (profileEditorRowRef.current === key) {
          // Textarea is bound to this row's committed content. Move the baseline
          // to the committed value; adopt it only if the user made no edit after
          // starting the save (an explicit revert counts as an edit and is kept).
          setProfileSavedContent(savedContent);
          if (!editedAfterStart) setProfileEditingContent(savedContent);
        } else {
          // Selection is this row but its GET has not committed yet, so the
          // textarea still shows the previous row's content.
          if (editedAfterStart) {
            // The user already typed a draft for this row during the loading
            // window: keep it (the edit revision attributes it to this row) and
            // anchor the baseline to the committed value so it stays dirty.
            setProfileSavedContent(savedContent);
            profileEditorRowRef.current = key;
          } else {
            // No edit for this row yet: the visible text is the previous row's
            // discarded draft, so adopt the authoritative saved content.
            setProfileEditingContent(savedContent);
            setProfileSavedContent(savedContent);
            profileEditorRowRef.current = key;
          }
        }
      }
      // Refresh the profile list/entries only while the same profile is open;
      // entries commit is generation-guarded against delete/refresh reordering.
      if (profileSelectionRef.current.profileId === profileId) {
        try {
          const nextProfiles = await refreshProfiles();
          if (!alive.current) return;
          // The profile may have changed during the profile-list await; do not
          // issue a stale entries request that could invalidate the new profile's
          // in-flight generation.
          if (profileSelectionRef.current.profileId !== profileId) return;
          await refreshProfileEntriesGuarded(profileId);
          if (!alive.current) return;
          if (profileSelectionRef.current.profileId !== profileId) return;
          void refreshRoleContext(groups, nextProfiles);
        } catch {
          if (!alive.current || profileSelectionRef.current.profileId !== profileId) return;
        }
        flash(setProfileFlash, ok ? tr('roles.saved') : tr('roles.saveFailed'), !ok);
      }
    } finally {
      if (alive.current) setProfileSaving(false);
    }
  }

  async function handleDeleteProfileEntry(): Promise<void> {
    if (!selectedProfileId || !selectedProfileBotId) return;
    if (!await confirm({ title: tr('roles.deleteProfileEntryTitle'), message: tr('roles.confirmDeleteProfileEntry'), danger: true })) return;
    if (!alive.current) return;
    const profileId = selectedProfileId;
    const botId = selectedProfileBotId;
    setProfileDeleting(true);
    try {
      const deletedOk = await deleteProfileEntry(profileId, botId).catch(() => false);
      if (!alive.current) return;
      if (!deletedOk) {
        // Delete failed: keep the draft/baseline and any in-flight save eligible
        // to reconcile, so we never end up blank-and-clean while the row exists.
        flash(setProfileFlash, tr('roles.deleteFailed'), true);
        return;
      }
      // Invalidate any in-flight save for this row so its late success response
      // cannot reconcile the deleted entry back into the editor.
      const deletedKey = profileRowKey(profileId, botId);
      profileRowEpochRef.current.set(deletedKey, (profileRowEpochRef.current.get(deletedKey) ?? 0) + 1);
      setProfileEditingContent('');
      setProfileSavedContent('');
      profileEditorRowRef.current = null;
      try {
        const nextProfiles = await refreshProfiles();
        if (!alive.current) return;
        if (profileSelectionRef.current.profileId !== profileId) return;
        await refreshProfileEntriesGuarded(profileId);
        if (!alive.current) return;
        void refreshRoleContext(groups, nextProfiles);
      } catch {
        // Refresh failure does not undo the confirmed delete.
      }
    } finally {
      if (alive.current) setProfileDeleting(false);
    }
  }

  function toggleApplyBot(botId: string, checked: boolean): void {
    setSelectedApplyBotIds(prev => {
      const next = new Set(prev);
      if (checked) next.add(botId);
      else next.delete(botId);
      return next;
    });
  }

  async function runProfileApply(preview: boolean): Promise<void> {
    const profileId = selectedProfileId;
    if (!profileId) return;
    const groupId = selectedApplyGroupId ?? groups[0]?.chatId;
    if (!groupId) return;
    const selected = [...selectedApplyBotIds];
    if (selected.length === 0) {
      if (!applyControllerRef.current?.isInFlight()) {
        setApplyStatus({ kind: 'text', text: tr('roles.applyPickBots') });
      }
      return;
    }
    const lease = applyControllerRef.current?.begin({ profileId, groupId });
    if (!lease) return;
    setApplyPending(preview ? 'preview' : 'apply');
    setApplyStatus({ kind: 'text', text: '...' });
    try {
      const results = await runProfileApplyBatch(selected, larkAppId => applyRoleProfile({
        profileId,
        chatId: groupId,
        larkAppId,
        force: applyForce,
        preview,
      }));
      if (!alive.current || !lease.isCurrent()) return;
      setApplyStatus({ kind: 'results', preview, results });
      if (!preview) {
        try {
          const snapshot = await refreshGroups();
          if (!alive.current || !lease.isCurrent()) return;
          void refreshRoleContext(snapshot.groups, profilesRef.current);
        } catch {
          // Refresh failure must not hide or break the already-rendered batch apply results.
        }
      }
    } finally {
      if (lease.release() && alive.current) {
        setApplyPending(null);
      }
    }
  }

  const groupLabelMap = useMemo(() => buildGroupLabelMap(groups), [groups]);
  const savingCurrentRole = roleSaving && roleSaveSerial.current === selectSerial.current;
  const roleSaveDisabled = roleSaving || roleDeleting || roleByteLen > MAX_ROLE_BYTES || editingContent.trim().length === 0;
  const profileSaveDisabled = profileSaving || profileByteLen > MAX_ROLE_BYTES || profileEditingContent.trim().length === 0;
  const tabs = (
    <nav className="roles-subnav insight-tabs" role="tablist" aria-label={tr('roles.title')}>
      <a href="#/roles" className={`itab${isProfiles ? '' : ' on'}`} role="tab" aria-selected={!isProfiles}>{tr('roles.tabGroups')}</a>
      <a href="#/roles/profile" className={`itab${isProfiles ? ' on' : ''}`} role="tab" aria-selected={isProfiles}>{tr('roles.tabProfiles')}</a>
    </nav>
  );

  return (
    <section className="page roles-page">
      <div className="page-heading roles-heading">
        <div>
          <p className="eyebrow">{tr('nav.roles')}</p>
          <h1>{tr('roles.title')}</h1>
        </div>
        <div className="page-heading-actions">{tabs}</div>
      </div>

      <div id="roles-by-group-view" className="roles-layout" hidden={isProfiles}>
        <div className="roles-tree-panel">
          <div className="roles-tree-header dashboard-toolbar">
            <input type="search" id="roles-search" placeholder={tr('roles.search')} value={groupsFilter} onChange={ev => setGroupsFilter(ev.target.value)} />
            <RefreshIconButton id="roles-refresh" label={tr('roles.refresh')} onClick={() => void handleGroupRefresh()} />
          </div>
          <div id="roles-tree" className="roles-tree">
            {loadingTree ? <LoadingState label={tr('common.loading')} /> : (
              <GroupsTree
                groups={filteredGroups}
                groupLabelMap={groupLabelMap}
                profiles={profiles}
                context={roleContext}
                contextLoaded={roleContextLoaded}
                expandedGroups={expandedGroups}
                selectedGroupId={selectedGroupId}
                selectedBotId={selectedBotId}
                tr={tr}
                onToggleGroup={groupId => setExpandedGroups(prev => toggleSet(prev, groupId))}
                onSelectBot={(groupId, botId) => void handleSelectBot(groupId, botId)}
              />
            )}
          </div>
        </div>
        <div className="roles-editor-panel">
          {!selectedGroupId || !selectedBotId ? (
            <div id="roles-editor-empty" className="roles-editor-empty">{tr('roles.selectHint')}</div>
          ) : !selectedRole ? (
            <div className="roles-editor-empty" role="status">
              {roleReadFailed ? <>{tr('roles.readFailed')} <button type="button" onClick={() => void handleSelectBot(selectedGroupId, selectedBotId)}>{tr('roles.refresh')}</button></> : tr('common.loading')}
            </div>
          ) : (
            <div id="roles-editor-form" className="roles-editor-form">
              <div className="roles-editor-head">
                <div>
                  <div className="roles-editor-breadcrumb">
                    <span id="roles-editor-group-name">
                      {formatDisambiguatedGroupLabel(groupLabelMap, selectedGroupId, selectedGroup?.name)}
                    </span>
                    <span className="roles-breadcrumb-sep">›</span>
                    <span id="roles-editor-bot-name">{selectedBot?.botName ?? selectedBotId}</span>
                  </div>
                  <div className="roles-editor-meta">
                    <span id="roles-editor-chat-id" className="roles-editor-meta-line">{selectedGroupId}  ·  {selectedBotId}</span>
                  </div>
                </div>
                <div className="roles-editor-actions roles-editor-head-actions">
                  <button
                    type="button"
                    id="roles-delete"
                    className="danger"
                    style={{ display: selectedRole?.hasRole ? '' : 'none' }}
                    disabled={roleDeleting}
                    onClick={() => void handleDeleteRole()}
                  >
                    {roleDeleting ? '...' : tr('roles.delete')}
                  </button>
                  <button
                    type="button"
                    id="roles-save"
                    className="primary"
                    disabled={roleSaveDisabled}
                    onClick={() => void handleSaveRole()}
                  >
                    {savingCurrentRole ? '...' : tr('roles.save')}
                  </button>
                </div>
              </div>
              <div className="roles-editor-inject">
                <span className="roles-field-label">{tr('roles.injectModeLabel')}</span>
                <DropdownMenu<RoleInjectMode>
                  id="roles-editor-inject-mode"
                  className="roles-inline-menu"
                  ariaLabel={tr('roles.injectModeLabel')}
                  disabled={injectSaving || roleDeleting}
                  label={dropdownLabel(injectOptions, editingInjectMode)}
                  value={editingInjectMode}
                  options={injectOptions}
                  onChange={mode => void handleInjectModeChange(mode)}
                />
                <span className="roles-editor-inject-hint">{tr('roles.injectModeHint')}</span>
                <Flash flash={injectFlash} />
              </div>
              <div className="roles-editor-inject">
                <span className="roles-field-label">{tr('roles.dispatchCompletionLabel')}</span>
                <label className="filter-toggle roles-listener-enabled">
                  <input
                    id="roles-editor-dispatch-completion-enabled"
                    type="checkbox"
                    checked={editingDispatchCompletionEnabled}
                    disabled={dispatchCompletionSaving || roleDeleting}
                    onChange={event => void handleDispatchCompletionEnabledChange(event.currentTarget.checked)}
                  />
                  <span className="filter-toggle-switch" aria-hidden="true"></span>
                  <span className="filter-toggle-label">{tr('roles.dispatchCompletionEnabled')}</span>
                </label>
                <span className="roles-editor-inject-hint">{tr('roles.dispatchCompletionHint')}</span>
                <Flash flash={dispatchCompletionFlash} />
              </div>
              <div className="roles-editor-inject">
                <label className="filter-toggle roles-listener-enabled">
                  <input id="roles-editor-reply-privately" type="checkbox"
                    checked={selectedRole?.replyPrivately === true} disabled={privateReplySaving || roleDeleting}
                    onChange={event => void handleReplyPrivatelyChange({ replyPrivately: event.currentTarget.checked })} />
                  <span className="filter-toggle-switch" aria-hidden="true"></span>
                  <span className="filter-toggle-label">{tr('roles.replyPrivately')}</span>
                </label>
                <span className="roles-editor-inject-hint">{tr('roles.replyPrivatelyHint')}</span>
                <div className="roles-private-reply-notice">
                  <label className="roles-field-label" htmlFor="roles-editor-private-reply-notice">{tr('roles.privateReplyNotice')}</label>
                  <input id="roles-editor-private-reply-notice" type="text" maxLength={500}
                    value={editingPrivateReplyNotice}
                    placeholder={tr('roles.privateReplyNoticePlaceholder')}
                    disabled={privateReplySaving || roleDeleting || selectedRole?.replyPrivately !== true}
                    onChange={event => setEditingPrivateReplyNotice(event.currentTarget.value)}
                    onBlur={() => {
                      const notice = editingPrivateReplyNotice.trim();
                      if (notice !== (selectedRole?.privateReplyNotice ?? '')) {
                        void handleReplyPrivatelyChange({ privateReplyNotice: notice });
                      }
                    }} />
                  <span className="roles-editor-inject-hint">{tr('roles.privateReplyNoticeHint')}</span>
                </div>
              </div>
              {selectedBot && <section className="roles-editor-models" aria-label="群级模型与思考强度">
                <GroupDefaultModelsRow
                  key={`${selectedGroupId}:${selectedBotId}`}
                  chatId={selectedGroupId} appId={selectedBotId} botName={selectedBot.botName}
                  cliId={selectedBot.agentCliId} botModel={selectedBot.agentModel}
                  botEffort={selectedBot.agentReasoningEffort} botServiceTier={selectedBot.agentServiceTier}
                  models={selectedBot.defaultModels}
                  disabled={!selectedBot.inChat} onSaved={refreshGroups}
                />
                <small>仅对该群新建话题生效；留空继承 Agent 配置。</small>
              </section>}
              <div className="roles-editor-inject">
                <span className="roles-field-label">{tr('roles.compositionModeLabel')}</span>
                <DropdownMenu
                  id="roles-editor-composition-mode"
                  className="roles-inline-menu"
                  ariaLabel={tr('roles.compositionModeLabel')}
                  disabled={!selectedRole.compositionMode || roleDeleting || savingCurrentRole}
                  label={tr(editingCompositionMode === 'append' ? 'roles.compositionAppend'
                    : editingCompositionMode === 'replace' ? 'roles.compositionReplace' : 'roles.compositionUnavailable')}
                  value={editingCompositionMode ?? ''}
                  options={[
                    { value: 'replace', label: tr('roles.compositionReplace') },
                    { value: 'append', label: tr('roles.compositionAppend') },
                  ]}
                  onChange={mode => setEditingCompositionMode(mode === 'append' ? 'append' : 'replace')}
                />
                {selectedRole.compositionMode === undefined && <span className="roles-editor-inject-hint">{tr('roles.compositionUpgrade')}</span>}
                {selectedRole.compositionMode === null && <span className="roles-editor-inject-hint">{tr('roles.compositionUnknown')}</span>}
              </div>
              <textarea
                id="roles-editor-textarea"
                placeholder={tr('roles.editorPlaceholder')}
                rows={14}
                disabled={roleDeleting || savingCurrentRole}
                value={editingContent}
                onChange={ev => setEditingContent(ev.target.value)}
              />
              <div className="roles-editor-footer">
                <span id="roles-editor-bytecount" className={byteCountClass(roleByteLen)}>{roleByteLen} / {MAX_ROLE_BYTES} bytes</span>
                {selectedRole.effectiveTruncated && <span className="roles-editor-inject-hint">{tr('roles.effectiveTruncated')}</span>}
                <Flash flash={roleFlash} />
              </div>
              <RolePreview content={editingContent} tr={tr} id="roles-preview" />
            </div>
          )}
        </div>
      </div>

      <div id="roles-profiles-view" className="roles-layout roles-profiles-layout" hidden={!isProfiles}>
        <div className="roles-tree-panel">
          <div className="roles-tree-header roles-profile-create dashboard-toolbar">
            <input
              type="text"
              id="roles-profile-id"
              placeholder={tr('roles.profileIdPlaceholder')}
              maxLength={64}
              ref={profileIdInputRef}
              onChange={ev => ev.currentTarget.setCustomValidity('')}
            />
            <button type="button" id="roles-profile-select" onClick={() => void handleOpenProfile()}>{tr('roles.openProfile')}</button>
          </div>
          <div className="roles-tree-header dashboard-toolbar">
            <input type="search" id="roles-profile-search" placeholder={tr('roles.profileSearch')} value={profileFilter} onChange={ev => setProfileFilter(ev.target.value)} />
            <RefreshIconButton id="roles-profile-refresh" label={tr('roles.refresh')} onClick={() => void handleProfileRefresh()} />
          </div>
          <div id="roles-profile-list" className="roles-tree">
            {profileListLoading ? <LoadingState label={tr('common.loading')} /> : (
              <ProfileList
                profiles={filteredProfiles}
                selectedProfileId={selectedProfileId}
                tr={tr}
                onSelect={profileId => void handleSelectProfile(profileId)}
              />
            )}
          </div>
        </div>
        <div className="roles-editor-panel">
          {!selectedProfileId ? (
            <div id="roles-profile-empty" className="roles-editor-empty">{tr('roles.profileSelectHint')}</div>
          ) : (
            <div id="roles-profile-detail" className="roles-editor-form roles-profile-detail">
              <div className="roles-profile-title">
                <div>
                  <div className="roles-editor-breadcrumb">
                    <span>{selectedProfileId}</span>
                    {selectedProfileBot ? (
                      <>
                        <span className="roles-breadcrumb-sep">›</span>
                        <span>{selectedProfileBot.botName ?? selectedProfileBot.larkAppId}</span>
                      </>
                    ) : null}
                  </div>
                  <div className="roles-editor-meta-line">{tr('roles.profileRuntimeHint')}</div>
                </div>
              </div>
              <div className="roles-profile-grid">
                <div className="roles-profile-bots">
                  <div className="roles-profile-section-title">{tr('roles.profileBots')}</div>
                  <div className="roles-profile-bot-list">
                    {allBots.map(bot => {
                      const hasEntry = !!entryForBot(profileEntries, bot.larkAppId);
                      const selected = selectedProfileBotId === bot.larkAppId;
                      return (
                        <div
                          className={`roles-bot-row roles-profile-bot-row ${selected ? 'selected' : ''}`}
                          data-profile-bot-id={bot.larkAppId}
                          key={bot.larkAppId}
                          onClick={() => void handleSelectProfileBot(bot.larkAppId)}
                        >
                          <BotAvatar bot={bot} />
                          <div className="roles-bot-info">
                            <div className="roles-bot-name">{bot.botName ?? bot.larkAppId}</div>
                            <div className="roles-bot-id">{bot.larkAppId}</div>
                          </div>
                          <span className={`roles-badge ${hasEntry ? 'has-role' : 'no-role'}`}>{hasEntry ? tr('roles.configured') : tr('roles.unconfigured')}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>
                <div className="roles-profile-editor">
                  {selectedProfileBotId ? (
                    <>
                      <div className="roles-profile-editor-head">
                        <span id="roles-profile-bytecount" className={byteCountClass(profileByteLen)}>{profileByteLen} / {MAX_ROLE_BYTES} bytes</span>
                        <div className="roles-editor-actions roles-editor-head-actions">
                          <button
                            type="button"
                            id="roles-profile-delete"
                            className="danger"
                            style={{ display: selectedProfileEntry ? '' : 'none' }}
                            disabled={profileDeleting}
                            onClick={() => void handleDeleteProfileEntry()}
                          >
                            {profileDeleting ? '...' : tr('roles.delete')}
                          </button>
                          <button
                            type="button"
                            id="roles-profile-save"
                            className="primary"
                            disabled={profileSaveDisabled}
                            onClick={() => void handleSaveProfileEntry()}
                          >
                            {profileSaving ? '...' : tr('roles.saveEntry')}
                          </button>
                        </div>
                      </div>
                      <textarea
                        id="roles-profile-textarea"
                        placeholder={tr('roles.profileEditorPlaceholder')}
                        rows={12}
                        value={profileEditingContent}
                        onChange={ev => {
                          if (selectedProfileId && selectedProfileBotId) {
                            const editKey = profileRowKey(selectedProfileId, selectedProfileBotId);
                            profileRowEditRevRef.current.set(editKey, (profileRowEditRevRef.current.get(editKey) ?? 0) + 1);
                          }
                          setProfileEditingContent(ev.target.value);
                        }}
                      />
                      <div className="roles-editor-footer">
                        <Flash flash={profileFlash} />
                      </div>
                      <RolePreview content={profileEditingContent} tr={tr} id="roles-profile-preview" />
                    </>
                  ) : (
                    <div className="roles-editor-empty roles-profile-inline-empty">{tr('roles.profileBotSelectHint')}</div>
                  )}
                </div>
              </div>
              <div className="roles-profile-apply">
                <div className="roles-profile-section-title">{tr('roles.applyToGroup')}</div>
                <div className="roles-profile-apply-controls">
                  <DropdownMenu
                    id="roles-profile-apply-group"
                    className="roles-apply-group-menu"
                    ariaLabel={tr('roles.applyToGroup')}
                    disabled={groups.length === 0}
                    label={selectedApplyGroupId
                      ? renderGroupLabel(resolveGroupLabelParts(groupLabelMap, selectedApplyGroupId, selectedApplyGroup?.name))
                      : tr('roles.noChats')}
                    value={selectedApplyGroupId ?? ''}
                    options={groups.map(group => ({
                      value: group.chatId,
                      label: formatDisambiguatedGroupLabel(groupLabelMap, group.chatId, group.name),
                    }))}
                    onChange={groupId => {
                      syncApplyScope(selectedProfileId, groupId);
                      setSelectedApplyGroupId(groupId);
                    }}
                  />
                  <label className="roles-profile-force">
                    <input type="checkbox" id="roles-profile-apply-force" checked={applyForce} onChange={ev => setApplyForce(ev.target.checked)} /> {tr('roles.applyForce')}
                  </label>
                </div>
                <div id="roles-profile-apply-bots">
                  {!selectedApplyGroup || selectedApplyBots.length === 0 ? (
                    <div className="roles-empty">{tr('roles.noChats')}</div>
                  ) : selectedApplyBots.map(bot => {
                    const hasEntry = !!entryForBot(profileEntries, bot.larkAppId);
                    return (
                      <label className="checkbox-row roles-profile-apply-bot" key={bot.larkAppId}>
                        <input
                          type="checkbox"
                          name="profile-apply-bot"
                          value={bot.larkAppId}
                          checked={selectedApplyBotIds.has(bot.larkAppId)}
                          onChange={ev => toggleApplyBot(bot.larkAppId, ev.target.checked)}
                        />
                        <span>{bot.botName ?? bot.larkAppId}</span>
                        <small>{hasEntry ? tr('roles.configured') : tr('roles.profileMissing')}</small>
                      </label>
                    );
                  })}
                </div>
                <div className="roles-editor-actions">
                  <button
                    type="button"
                    id="roles-profile-preview-apply"
                    disabled={applyPending !== null}
                    onClick={() => void runProfileApply(true)}
                  >
                    {applyPending === 'preview' ? '...' : tr('roles.previewApply')}
                  </button>
                  <button
                    type="button"
                    id="roles-profile-apply"
                    className="primary"
                    disabled={applyPending !== null}
                    onClick={() => void runProfileApply(false)}
                  >
                    {applyPending === 'apply' ? '...' : tr('roles.applyProfile')}
                  </button>
                </div>
                <div id="roles-profile-apply-status" className="roles-profile-status">
                  <ApplyStatusView status={applyStatus} bots={allBots} tr={tr} />
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

function toggleSet(prev: Set<string>, value: string): Set<string> {
  const next = new Set(prev);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return next;
}

function byteCountClass(len: number): string {
  return `roles-bytecount ${len > ROLE_WARN_BYTES ? 'warn' : ''} ${len > MAX_ROLE_BYTES ? 'over' : ''}`;
}

function listenerByteCountClass(len: number): string {
  return `roles-bytecount ${len > MESSAGE_LISTENER_WARN_BYTES ? 'warn' : ''} ${len > MAX_MESSAGE_LISTENER_PROMPT_BYTES ? 'over' : ''}`;
}

function Flash(props: { flash: FlashState }) {
  if (!props.flash) return null;
  return (
    <span className={`roles-saved-flash ${props.flash.isError ? 'roles-save-error' : ''}`}>
      {' '}{props.flash.text}
    </span>
  );
}

function GroupsTree(props: {
  groups: GroupInfo[];
  groupLabelMap: ReadonlyMap<string, GroupLabelParts>;
  profiles: RoleProfileSummary[];
  context: RoleProfileContext;
  contextLoaded: boolean;
  expandedGroups: Set<string>;
  selectedGroupId: string | null;
  selectedBotId: string | null;
  tr: Translator;
  onToggleGroup(groupId: string): void;
  onSelectBot(groupId: string, botId: string): void;
}) {
  const { tr } = props;
  if (props.groups.length === 0) return <div className="roles-empty">{tr('roles.noChats')}</div>;
  return (
    <>
      {props.groups.map(group => {
        const expanded = props.expandedGroups.has(group.chatId);
        const inChatBots = group.memberBots.filter(bot => bot.inChat);
        const roleCount = botRoleCount(group);
        const totalInChat = botInChatCount(group);
        return (
          <div className="roles-group-section" key={group.chatId}>
            <div
              className={`roles-group-row ${expanded ? 'expanded' : ''} ${props.selectedGroupId === group.chatId && !props.selectedBotId ? 'selected' : ''}`}
              data-group-id={group.chatId}
              onClick={() => props.onToggleGroup(group.chatId)}
            >
              <span className="roles-group-arrow">{expanded ? '▾' : '▸'}</span>
              <span className="roles-group-icon" aria-hidden="true">
                <svg viewBox="0 0 16 16"><circle cx="5.6" cy="5.8" r="2.4" /><path d="M1.8 13.2c.5-2.4 2-3.6 3.8-3.6s3.3 1.2 3.8 3.6" /><circle cx="11" cy="6.8" r="1.9" /><path d="M9.8 12.6c.4-1.7 1.5-2.6 2.8-2.6 1 0 1.9.5 2.4 1.6" /></svg>
              </span>
              <div className="roles-group-info">
                <div
                  className="roles-group-name"
                  title={resolveGroupLabelParts(props.groupLabelMap, group.chatId, group.name).tooltip}
                >
                  {renderGroupLabel(resolveGroupLabelParts(props.groupLabelMap, group.chatId, group.name))}
                </div>
                <div className="roles-group-meta">{roleCount}/{totalInChat} {tr('roles.botsWithRoles')}</div>
                <GroupProfileStatus
                  className="roles-profile-match"
                  memberBots={group.memberBots}
                  profiles={props.profiles}
                  entriesByProfile={props.context.entriesByProfile}
                  loaded={props.contextLoaded}
                  roleOf={larkAppId => props.context.effectiveRolesByBot.get(roleKey(larkAppId, group.chatId))}
                  tr={tr}
                />
              </div>
              <span className="roles-group-chevron"></span>
            </div>
            <div className="roles-bot-list">
              {expanded ? inChatBots.map(bot => {
                const selected = props.selectedGroupId === group.chatId && props.selectedBotId === bot.larkAppId;
                return (
                  <div
                    className={`roles-bot-row ${selected ? 'selected' : ''}`}
                    data-group-id={group.chatId}
                    data-bot-id={bot.larkAppId}
                    key={bot.larkAppId}
                    onClick={ev => {
                      ev.stopPropagation();
                      props.onSelectBot(group.chatId, bot.larkAppId);
                    }}
                  >
                    <span className="roles-bot-indent"></span>
                    <BotAvatar bot={bot} />
                    <div className="roles-bot-info">
                      <div className="roles-bot-name">{bot.botName}</div>
                      <div className="roles-bot-id">{bot.larkAppId}</div>
                    </div>
                    <div className="roles-bot-badges">
                      <span className={`roles-badge ${bot.hasRole ? 'has-role' : 'no-role'}`}>
                        {bot.hasRole ? tr('roles.configured') : tr('roles.unconfigured')}
                      </span>
                      {bot.hasMessageListener ? (
                        <span className="roles-badge has-listener">{tr('roles.listenerBadge')}</span>
                      ) : null}
                    </div>
                  </div>
                );
              }) : null}
            </div>
          </div>
        );
      })}
    </>
  );
}

export function MessageListenerEditor(props: {
  listener: MessageListenerData;
  members: GroupMemberDisplay[];
  memberById: Map<string, GroupMemberDisplay>;
  promptByteLen: number;
  loading: boolean;
  membersLoading: boolean;
  flash: FlashState;
  previewLimit: number;
  previewStatus: ListenerPreviewStatus;
  previewScope?: string;
  tr: Translator;
  onPatch(patch: Partial<MessageListenerData>): void;
  onSenderPolicyPatch(patch: NonNullable<MessageListenerData['senderPolicy']>): void;
  onMessagePolicyPatch(patch: NonNullable<MessageListenerData['messagePolicy']>): void;
  onContentPolicyPatch(patch: NonNullable<MessageListenerData['contentPolicy']>): void;
  onToggleSenderType(type: SenderTypeOption, checked: boolean): void;
  onToggleMsgType(msgType: string, checked: boolean): void;
  onSetTargetPolicy(openId: string, listening: boolean): void;
  onSetTargetsPolicy(openIds: string[], listening: boolean): void;
  onSetSenderMode(mode: 'include_only' | 'all_except_excluded'): void;
  onPreview(): void;
  onRunPreview(): void;
  onPreflightPreview?(): void;
  onPreviewLimitChange(limit: number): void;
}) {
  const { listener, tr } = props;
  const [targetTab, setTargetTab] = useState<ListenerTargetTab>('members');
  const [targetQuery, setTargetQuery] = useState('');
  const [selectedTargetIds, setSelectedTargetIds] = useState<Set<string>>(() => new Set());
  // Keyword input is free text (comma/newline separated); keep the raw text
  // local so typing is not disrupted, and re-sync from the persisted list only
  // when a DIFFERENT listener loads. During normal typing the parsed list
  // equals what we just patched upward, so the inequality check never resets.
  const [keywordsText, setKeywordsText] = useState(() => (listener.contentPolicy?.includeKeywords ?? []).join('\n'));
  const policyKeywords = listener.contentPolicy?.includeKeywords ?? [];
  const [excludeKeywordsText, setExcludeKeywordsText] = useState(() => (listener.contentPolicy?.excludeKeywords ?? []).join('\n'));
  const policyExcludeKeywords = listener.contentPolicy?.excludeKeywords ?? [];
  const identityKeywords = listener.contentPolicy?.includeMentionedOpenIds ?? [];
  useEffect(() => {
    if (!sameStringList(parseListenerKeywords(keywordsText), policyKeywords)) {
      setKeywordsText(policyKeywords.join('\n'));
    }
    // Sync is keyed on the persisted list identity only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [policyKeywords]);
  useEffect(() => {
    if (!sameStringList(parseListenerKeywords(excludeKeywordsText), policyExcludeKeywords)) {
      setExcludeKeywordsText(policyExcludeKeywords.join('\n'));
    }
    // Sync is keyed on the persisted list identity only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [policyExcludeKeywords]);
  const senderTypes = new Set(listener.senderPolicy?.includeSenderTypes ?? []);
  const msgTypes = new Set(listener.messagePolicy?.includeMsgTypes ?? []);
  const senderMode: 'include_only' | 'all_except_excluded' =
    listener.senderPolicy?.mode === 'all_except_excluded' ? 'all_except_excluded' : 'include_only';
  const includeIds = new Set(listener.senderPolicy?.includeSenderOpenIds ?? []);
  const excludeIds = new Set(listener.senderPolicy?.excludeSenderOpenIds ?? []);
  // Show any configured open_id not present in the live member roster (e.g. a
  // left member, or a bot only known by open_id) so the operator can still see
  // and clear it. Which list matters depends on the active mode.
  const configuredUnknownMembers = [
    ...[...(senderMode === 'all_except_excluded' ? excludeIds : includeIds)]
      .filter(openId => !props.memberById.has(openId)),
  ];
  const members = [
    ...props.members.filter(member => member.memberType !== 'bot'),
    ...configuredUnknownMembers.map(openId => ({ openId, name: openId, memberType: 'unknown' as const })),
  ];
  const bots = props.members.filter(member => member.memberType === 'bot');
  const activeTargets = targetTab === 'bots' ? bots : members;
  const filteredTargets = filterListenerTargets(activeTargets, targetQuery);
  const filteredTargetIds = filteredTargets.map(target => target.openId);
  const selectedVisibleIds = filteredTargetIds.filter(id => selectedTargetIds.has(id));
  const allVisibleSelected = filteredTargetIds.length > 0 && selectedVisibleIds.length === filteredTargetIds.length;
  const selectedIds = [...selectedTargetIds].filter(id => activeTargets.some(target => target.openId === id));
  const bulkTargetIds = selectedIds.length > 0 ? selectedIds : filteredTargetIds;
  const bulkState = listenerTargetStateFor({
    mode: senderMode,
    include: [...includeIds],
    exclude: [...excludeIds],
    targetIds: bulkTargetIds,
  });

  useEffect(() => {
    setTargetQuery('');
    setSelectedTargetIds(new Set());
  }, [targetTab]);

  useEffect(() => {
    const activeIds = new Set(activeTargets.map(target => target.openId));
    setSelectedTargetIds(prev => {
      const next = new Set([...prev].filter(id => activeIds.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [activeTargets]);

  const toggleTargetSelection = (openId: string, checked: boolean): void => {
    setSelectedTargetIds(prev => {
      const next = new Set(prev);
      if (checked) next.add(openId);
      else next.delete(openId);
      return next;
    });
  };

  const toggleAllVisible = (): void => {
    setSelectedTargetIds(prev => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const id of filteredTargetIds) next.delete(id);
      } else {
        for (const id of filteredTargetIds) next.add(id);
      }
      return next;
    });
  };

  const applyBulkState = (listening: boolean): void => {
    if (bulkTargetIds.length === 0) return;
    props.onSetTargetsPolicy(bulkTargetIds, listening);
  };

  return (
    <div className="roles-listener-editor">
      {props.loading ? <LoadingState label={tr('common.loading')} /> : null}
      <label className="filter-toggle roles-listener-enabled">
        <input
          type="checkbox"
          checked={listener.enabled}
          onChange={ev => props.onPatch({ enabled: ev.currentTarget.checked })}
        />
        <span className="filter-toggle-switch" aria-hidden="true"></span>
        <span className="filter-toggle-label">{tr('roles.listenerEnabled')}</span>
      </label>
      <p className="roles-listener-scope-help">{tr('roles.listenerScopeHelp')}</p>
      <div className="roles-listener-grid">
        <label className="roles-listener-field">
          <span className="roles-field-label">{tr('roles.listenerName')}</span>
          <input
            type="text"
            value={listener.name ?? ''}
            placeholder={tr('roles.listenerNamePlaceholder')}
            onChange={ev => props.onPatch({ name: ev.currentTarget.value })}
          />
        </label>
        {listener.replyPolicy?.mode !== 'none' ? <label className="roles-listener-field">
          <span className="roles-field-label">{tr('roles.listenerReplyCardTitle')}</span>
          <input
            type="text"
            value={listener.replyCardTitle ?? ''}
            placeholder={tr('roles.listenerReplyCardTitlePlaceholder')}
            onChange={ev => props.onPatch({ replyCardTitle: ev.currentTarget.value })}
          />
        </label> : null}
        <label className="roles-listener-field">
          <span className="roles-field-label">{tr('roles.listenerWorkingDir')}</span>
          <input
            type="text"
            value={listener.workingDir ?? ''}
            placeholder={tr('roles.listenerWorkingDirPlaceholder')}
            onChange={ev => props.onPatch({ workingDir: ev.currentTarget.value })}
          />
        </label>
      </div>
      <label className="roles-listener-field">
        <span><input type="checkbox" checked={listener.autoCloseAfterCompletion === true}
          onChange={ev => props.onPatch({ autoCloseAfterCompletion: ev.currentTarget.checked })} />
          {tr('roles.listenerAutoClose')}</span>
        <small>{tr('roles.listenerAutoCloseHelp')}</small>
      </label>
      <div className="roles-listener-reply-placement">
        <label className="roles-listener-field" style={{ maxWidth: 320 }}>
          <span className="roles-field-label">{tr('roles.listenerReplyPlacement')}</span>
          <select
            value={normalizeMessageListenerReplyMode(listener.replyPolicy?.mode)}
            onChange={ev => props.onPatch({ replyPolicy: { mode: normalizeMessageListenerReplyMode(ev.currentTarget.value), sessionMode: 'per_message' } })}
          >
            <option value="thread">{tr('roles.listenerReplyPlacementThread')}</option>
            <option value="chat">{tr('roles.listenerReplyPlacementChat')}</option>
            <option value="none">{tr('roles.listenerReplyPlacementNone')}</option>
          </select>
        </label>
        <small className="roles-listener-reply-placement-help">{tr(listener.replyPolicy?.mode === 'none' ? 'roles.listenerReplyPlacementNoneHelp' : 'roles.listenerReplyPlacementHelp')}</small>
      </div>
      <div className="roles-listener-policy-row">
        <div className="roles-listener-policy">
          <div className="roles-field-label">{tr('roles.listenerSenderTypes')}</div>
          <label className="roles-listener-chip">
            <input
              type="checkbox"
              checked={senderTypes.has('user')}
              onChange={ev => props.onToggleSenderType('user', ev.currentTarget.checked)}
            />
            <span>{tr('roles.listenerSenderUser')}</span>
          </label>
          <label className="roles-listener-chip">
            <input
              type="checkbox"
              checked={senderTypes.has('bot')}
              onChange={ev => props.onToggleSenderType('bot', ev.currentTarget.checked)}
            />
            <span>{tr('roles.listenerSenderBot')}</span>
          </label>
        </div>
        <div className="roles-listener-policy">
          <div className="roles-field-label">{tr('roles.listenerMessageTypes')}</div>
          {LISTENER_MESSAGE_TYPES.map(msgType => (
            <label className="roles-listener-chip" key={msgType}>
              <input
                type="checkbox"
                checked={msgTypes.has(msgType)}
                onChange={ev => props.onToggleMsgType(msgType, ev.currentTarget.checked)}
              />
              <span>{msgType}</span>
            </label>
          ))}
        </div>
        <label className="roles-listener-checkbox">
          <input
            type="checkbox"
            checked={listener.senderPolicy?.excludeSelf !== false}
            onChange={ev => props.onSenderPolicyPatch({ excludeSelf: ev.currentTarget.checked })}
          />
          <span>{tr('roles.listenerExcludeSelf')}</span>
        </label>
      </div>
      <div className="roles-listener-policy-row">
        <div className="roles-listener-policy">
          <div className="roles-field-label">{tr('roles.listenerSenderMode')}</div>
          <div className="roles-listener-target-tabs segmented" role="tablist" aria-label={tr('roles.listenerSenderMode')}>
            <button
              type="button"
              className={senderMode === 'include_only' ? 'active' : ''}
              aria-pressed={senderMode === 'include_only'}
              onClick={() => props.onSetSenderMode('include_only')}
            >
              {tr('roles.listenerSenderModeInclude')}
            </button>
            <button
              type="button"
              className={senderMode === 'all_except_excluded' ? 'active' : ''}
              aria-pressed={senderMode === 'all_except_excluded'}
              onClick={() => props.onSetSenderMode('all_except_excluded')}
            >
              {tr('roles.listenerSenderModeAllExcept')}
            </button>
          </div>
          <small className="roles-listener-scope-help">
            {senderMode === 'all_except_excluded'
              ? tr('roles.listenerSenderModeAllExceptHelp')
              : tr('roles.listenerSenderModeIncludeHelp')}
          </small>
        </div>
      </div>
      <div className="roles-listener-content-policy">
        <div className="roles-field-label">{tr('roles.listenerContentPolicy')}</div>
        <label className="roles-listener-field">
          <span className="roles-field-label">{tr('roles.listenerKeywords')}</span>
          <textarea
            rows={2}
            value={keywordsText}
            aria-label={tr('roles.listenerKeywords')}
            placeholder={tr('roles.listenerKeywordsPlaceholder')}
            onChange={ev => {
              setKeywordsText(ev.currentTarget.value);
              props.onContentPolicyPatch({ includeKeywords: parseListenerKeywords(ev.currentTarget.value) });
            }}
          />
        </label>
        <label className="roles-listener-field">
          <span className="roles-field-label">{tr('roles.listenerExcludeKeywords')}</span>
          <textarea
            rows={2}
            value={excludeKeywordsText}
            aria-label={tr('roles.listenerExcludeKeywords')}
            placeholder={tr('roles.listenerExcludeKeywordsPlaceholder')}
            onChange={ev => {
              setExcludeKeywordsText(ev.currentTarget.value);
              props.onContentPolicyPatch({ excludeKeywords: parseListenerKeywords(ev.currentTarget.value) });
            }}
          />
          <small className="roles-listener-scope-help">{tr('roles.listenerExcludeKeywordsHelp')}</small>
        </label>
        <label className="roles-listener-field">
          <span className="roles-field-label">{tr('roles.listenerIdentityKeywords')}</span>
          <select
            aria-label={tr('roles.listenerAddIdentityKeyword')}
            value=""
            disabled={props.membersLoading}
            onChange={ev => {
              const openId = ev.currentTarget.value;
              if (!props.membersLoading && props.members.some(member => member.openId === openId && member.memberType !== 'bot')) {
                props.onContentPolicyPatch({ includeMentionedOpenIds: [...new Set([...identityKeywords, openId])] });
              }
            }}
          >
            <option value="" disabled>{tr('roles.listenerAddIdentityKeyword')}</option>
            {props.members.filter(member => member.memberType !== 'bot' && !identityKeywords.includes(member.openId)).map(member => (
              <option key={member.openId} value={member.openId}>{member.name}</option>
            ))}
          </select>
        </label>
        <div className="roles-listener-identity-keywords">
          {identityKeywords.map(openId => {
            const name = props.memberById.get(openId)?.name ?? openId;
            return (
              <button
                type="button"
                className="roles-listener-identity-keyword"
                key={openId}
                title={openId}
                aria-label={tr('roles.listenerRemoveIdentityKeyword', { name })}
                onClick={() => {
                  const remaining = identityKeywords.filter(value => value !== openId);
                  props.onContentPolicyPatch({ includeMentionedOpenIds: remaining.length ? remaining : undefined });
                }}
              >
                <span>@{name}</span><span aria-hidden="true"> ×</span>
              </button>
            );
          })}
        </div>
        <small className="roles-listener-scope-help">{tr('roles.listenerIdentityKeywordsHelp')}</small>
        <div className="roles-listener-policy-row">
          <label className="roles-listener-field" style={{ minWidth: 180 }}>
            <span className="roles-field-label">{tr('roles.listenerMatchMode')}</span>
            <select
              value={listener.contentPolicy?.matchMode === 'all' ? 'all' : 'any'}
              onChange={ev => props.onContentPolicyPatch({ matchMode: ev.currentTarget.value === 'all' ? 'all' : 'any' })}
            >
              <option value="any">{tr('roles.listenerMatchModeAny')}</option>
              <option value="all">{tr('roles.listenerMatchModeAll')}</option>
            </select>
          </label>
          <label className="roles-listener-field" style={{ minWidth: 220 }}>
            <span className="roles-field-label">{tr('roles.listenerResolveDocumentTitles')}</span>
            <input
              type="checkbox"
              checked={listener.contentPolicy?.resolveDocumentTitles === true}
              disabled={policyKeywords.length === 0}
              // Preserve the currently rendered keyword list in this patch.
              // The keyword textarea and this checkbox are separate React
              // events; carrying only the boolean here could race a pending
              // keyword update and replace contentPolicy with an object that
              // has no includeKeywords, which then clears the textarea.
              onChange={ev => props.onContentPolicyPatch({
                includeKeywords: [...policyKeywords],
                resolveDocumentTitles: ev.currentTarget.checked,
              })}
            />
          </label>
        </div>
        <small className="roles-listener-scope-help">{tr('roles.listenerContentPolicyHelp')}</small>
      </div>
      {props.onPreflightPreview && (
        <div className="roles-listener-preview-panel">
          <div className="roles-profile-section-title">{tr('listeners.preflightTitle')}</div>
          <label className="roles-listener-sender-type">
            <input
              type="checkbox"
              checked={listener.preflight?.enabled === true}
              onChange={ev => props.onPatch({ preflight: { enabled: ev.currentTarget.checked, prompt: listener.preflight?.prompt ?? '' } })}
            />
            {tr('listeners.preflightEnabled')}
          </label>
          <small className="roles-listener-scope-help">{tr('listeners.preflightHelp')}</small>
          {listener.preflight?.enabled && (
            <label className="roles-listener-field">
              <span className="roles-field-label">{tr('listeners.preflightPrompt')}</span>
              <textarea
                placeholder={tr('listeners.preflightPlaceholder')}
                rows={5}
                value={listener.preflight.prompt}
                onChange={ev => props.onPatch({ preflight: { enabled: true, prompt: ev.currentTarget.value } })}
              />
            </label>
          )}
        </div>
      )}
      <label className="roles-listener-field">
        <span className="roles-field-label">{tr('roles.listenerPrompt')}</span>
        <textarea
          id="roles-listener-prompt"
          placeholder={tr('roles.listenerPromptPlaceholder')}
          rows={9}
          value={listener.prompt}
          onChange={ev => props.onPatch({ prompt: ev.currentTarget.value })}
        />
      </label>
      <div className="roles-editor-footer">
        <span id="roles-listener-bytecount" className={listenerByteCountClass(props.promptByteLen)}>
          {props.promptByteLen} / {MAX_MESSAGE_LISTENER_PROMPT_BYTES} bytes
        </span>
        <Flash flash={props.flash} />
      </div>
      <div className="roles-listener-preview-panel" data-listener-preview-scope={props.previewScope}>
        <div className="roles-listener-preview-head">
          <div>
            <div className="roles-profile-section-title">{tr('roles.listenerPreviewTitle')}</div>
            <small>{tr('roles.listenerPreviewHint')}</small>
          </div>
          <div className="roles-listener-preview-actions">
            <label>
              <span>{tr('roles.listenerPreviewCount')}</span>
              <select
                value={props.previewLimit}
                onChange={ev => props.onPreviewLimitChange(Number(ev.currentTarget.value))}
              >
                {Array.from({ length: MAX_MESSAGE_LISTENER_PREVIEW_LIMIT }, (_, index) => index + 1).map(count => (
                  <option value={count} key={count}>{count}</option>
                ))}
              </select>
            </label>
            <button
              type="button"
              onClick={props.onPreview}
              disabled={props.previewStatus.kind === 'loading'}
            >
              {props.previewStatus.kind === 'loading' && props.previewStatus.mode === 'preview' ? '...' : tr('roles.listenerPreviewButton')}
            </button>
            {props.onPreflightPreview && listener.preflight?.enabled && (
              <button type="button" onClick={props.onPreflightPreview} disabled={props.previewStatus.kind === 'loading'}>
                {props.previewStatus.kind === 'loading' && props.previewStatus.mode === 'preflight' ? '...' : tr('listeners.preflightPreview')}
              </button>
            )}
            <button
              type="button"
              className="primary"
              onClick={props.onRunPreview}
              disabled={props.previewStatus.kind === 'loading'}
            >
              {props.previewStatus.kind === 'loading' && props.previewStatus.mode === 'run' ? '...' : tr('roles.listenerRunPreviewButton')}
            </button>
          </div>
        </div>
        <ListenerPreviewResult status={props.previewStatus} tr={tr} />
      </div>
      <div className="roles-listener-members">
        <div className="roles-listener-members-head">
          <div className="roles-profile-section-title">{tr('roles.listenerFilters')}</div>
          <small>{props.membersLoading ? tr('common.loading') : tr('roles.listenerMembersHint')}</small>
        </div>
        <div className="roles-listener-target-tabs segmented" role="tablist" aria-label={tr('roles.listenerFilters')}>
          <button
            type="button"
            className={targetTab === 'members' ? 'active' : ''}
            aria-pressed={targetTab === 'members'}
            onClick={() => setTargetTab('members')}
          >
            {tr('roles.listenerMembers')}
          </button>
          <button
            type="button"
            className={targetTab === 'bots' ? 'active' : ''}
            aria-pressed={targetTab === 'bots'}
            onClick={() => setTargetTab('bots')}
          >
            {tr('roles.listenerBots')}
          </button>
        </div>
        <div className="roles-listener-filter-toolbar">
          <input
            type="search"
            value={targetQuery}
            placeholder={tr('roles.listenerSearchPlaceholder')}
            onChange={ev => setTargetQuery(ev.currentTarget.value)}
          />
          {targetQuery ? (
            <button type="button" className="roles-listener-clear-search" onClick={() => setTargetQuery('')} aria-label={tr('roles.listenerClearSearch')}>
              ×
            </button>
          ) : null}
          <button
            type="button"
            className="roles-listener-select-all"
            disabled={filteredTargetIds.length === 0}
            onClick={toggleAllVisible}
          >
            {tr(allVisibleSelected ? 'roles.listenerClearVisible' : 'roles.listenerSelectVisible', { count: filteredTargetIds.length })}
          </button>
        </div>
        <div className="roles-listener-bulkbar">
          <span>
            {selectedIds.length > 0
              ? tr('roles.listenerSelectedCount', { count: selectedIds.length })
              : tr('roles.listenerFilteredCount', { count: filteredTargetIds.length })}
            {bulkState === 'mixed' ? ` · ${tr('roles.listenerMixedMode')}` : ''}
          </span>
          <div className="roles-listener-member-actions" role="group" aria-label={tr('roles.listenerBulkActions')}>
            <button
              type="button"
              className={bulkState === 'listen' ? 'active' : ''}
              aria-pressed={bulkState === 'listen'}
              disabled={bulkTargetIds.length === 0}
              onClick={() => applyBulkState(true)}
            >
              {tr('roles.listenerTargetListen')}
            </button>
            <button
              type="button"
              className={bulkState === 'ignore' ? 'active' : ''}
              aria-pressed={bulkState === 'ignore'}
              disabled={bulkTargetIds.length === 0}
              onClick={() => applyBulkState(false)}
            >
              {tr('roles.listenerTargetIgnore')}
            </button>
          </div>
        </div>
        <div className="roles-listener-member-list">
          {filteredTargets.length === 0 ? (
            <div className="roles-empty">{tr(targetTab === 'bots' ? 'roles.listenerBotsEmpty' : 'roles.listenerMembersEmpty')}</div>
          ) : filteredTargets.map(member => {
            const targetState = listenerTargetStateFor({
              mode: senderMode,
              include: [...includeIds],
              exclude: [...excludeIds],
              targetIds: [member.openId],
            });
            return (
              <div className="roles-listener-member" key={member.openId}>
                <label className="roles-listener-member-select" aria-label={memberDisplayName(member, member.openId)}>
                  <input
                    type="checkbox"
                    checked={selectedTargetIds.has(member.openId)}
                    onChange={ev => toggleTargetSelection(member.openId, ev.currentTarget.checked)}
                  />
                </label>
                <div className="roles-listener-member-main">
                  <strong>{memberDisplayName(member, member.openId)}</strong>
                  <span>{member.openId}</span>
                </div>
                <div className="roles-listener-member-actions" role="group" aria-label={memberDisplayName(member, member.openId)}>
                  <button
                    type="button"
                    className={targetState === 'listen' ? 'active' : ''}
                    aria-pressed={targetState === 'listen'}
                    onClick={() => props.onSetTargetPolicy(member.openId, true)}
                  >
                    {tr('roles.listenerTargetListen')}
                  </button>
                  <button
                    type="button"
                    className={targetState === 'ignore' ? 'active' : ''}
                    aria-pressed={targetState === 'ignore'}
                    onClick={() => props.onSetTargetPolicy(member.openId, false)}
                  >
                    {tr('roles.listenerTargetIgnore')}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function RolePreview(props: { id: string; content: string; tr: Translator }) {
  return (
    <div id={props.id} className="roles-preview">
      {props.content.trim() ? (
        <>
          <strong>{props.tr('roles.preview')}</strong>
          <pre>{props.content}</pre>
        </>
      ) : (
        <small>{props.tr('roles.previewEmpty')}</small>
      )}
    </div>
  );
}

function ListenerPreviewResult(props: { status: ListenerPreviewStatus; tr: Translator }) {
  const { status, tr } = props;
  if (status.kind === 'idle') return <div className="roles-listener-preview-empty">{tr('roles.listenerPreviewEmpty')}</div>;
  if (status.kind === 'loading') return <LoadingState label={tr('common.loading')} />;
  if (status.kind === 'error') return <div className="roles-listener-preview-error">{status.text}</div>;
  if (status.mode === 'preflight') {
    const verdict = status.response.preflight;
    return <div className="roles-listener-preview-summary" role="status">
      {verdict
        ? tr('listeners.preflightResult', { decision: tr(`listeners.preflightDecision.${verdict.decision}`), ms: verdict.elapsedMs })
        : tr('roles.listenerPreviewNoMatches')}
    </div>;
  }
  const matches = status.response.matches ?? [];
  const results = status.response.results ?? [];
  const stateCounts = results.reduce((acc, result) => {
    const state = !result.ok ? 'failed' : result.state ?? 'triggered';
    acc[state] = (acc[state] ?? 0) + 1;
    return acc;
  }, {} as Record<MessageListenerRunPreviewState, number>);
  return (
    <div className="roles-listener-preview-results">
      <div className="roles-listener-preview-summary">
        {status.mode === 'run'
          ? tr('roles.listenerRunPreviewSummary', {
              count: matches.length,
              triggered: stateCounts.triggered ?? 0,
              running: stateCounts.running ?? 0,
              replied: stateCounts.replied ?? 0,
              completed: stateCounts.completed ?? 0,
              failed: stateCounts.failed ?? 0,
            })
          : tr('roles.listenerPreviewSummary', { count: matches.length })}
      </div>
      {status.retryStatus ? (
        <div className="roles-listener-preview-error" role="status">
          {tr('roles.listenerRunStatusUnread')}{' '}
          <button type="button" onClick={status.retryStatus}>{tr('roles.listenerRunStatusRetry')}</button>
        </div>
      ) : null}
      {matches.length === 0 ? (
        <div className="roles-listener-preview-empty">{tr('roles.listenerPreviewNoMatches')}</div>
      ) : (
        <div className="roles-listener-preview-list">
          {matches.map(item => (
            <ListenerPreviewItem
              item={item}
              result={status.response.results?.find(result => result.messageId === item.messageId)}
              tr={tr}
              key={item.messageId}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function ListenerPreviewItem(props: {
  item: MessageListenerPreviewItem;
  result?: MessageListenerRunPreviewResult;
  tr: Translator;
}) {
  const text = props.item.messageText.length > 300
    ? `${props.item.messageText.slice(0, 300)}...`
    : props.item.messageText;
  const senderLabel = props.item.senderName || props.item.senderOpenId || props.item.senderType;
  const sentAt = formatListenerPreviewTime(props.item.createTime);
  return (
    <div className="roles-listener-preview-item">
      <div className="roles-listener-preview-meta">
        <span>{props.item.msgType}</span>
        <span>{props.item.senderType}</span>
        {props.item.senderOpenId ? <span>{props.item.senderOpenId}</span> : null}
        <span>{props.item.messageId}</span>
        {props.result ? (
          <span className={listenerRunPreviewStateClass(props.result.state, props.result.ok)}>
            {props.tr(`roles.listenerRunPreviewState.${!props.result.ok ? 'failed' : props.result.state ?? 'triggered'}`)}
          </span>
        ) : null}
      </div>
      {props.result?.sessionId || props.result?.replyMessageId || props.result?.error ? (
        <div className="roles-listener-preview-run-detail">
          {props.result.sessionId ? <span>{props.result.sessionId}</span> : null}
          {props.result.replyMessageId ? <span>{props.result.replyMessageId}</span> : null}
          {props.result.error ? <strong>{props.result.error}</strong> : null}
        </div>
      ) : null}
      <div className="roles-listener-preview-sender">
        <span>{props.tr('roles.listenerPreviewSender')}</span>
        <strong>{senderLabel}</strong>
      </div>
      {sentAt ? (
        <div className="roles-listener-preview-time">
          <span>{props.tr('roles.listenerPreviewTime')}</span>
          <strong>{sentAt}</strong>
        </div>
      ) : null}
      {props.item.messageTitle ? (
        <div className="roles-listener-preview-title">
          <span>{props.tr('roles.listenerPreviewMessageTitle')}</span>
          <strong>{props.item.messageTitle}</strong>
        </div>
      ) : null}
      <div className="roles-listener-preview-content-label">{props.tr('roles.listenerPreviewContent')}</div>
      <pre>{text}</pre>
    </div>
  );
}

function ProfileList(props: {
  profiles: RoleProfileSummary[];
  selectedProfileId: string | null;
  tr: Translator;
  onSelect(profileId: string): void;
}) {
  const { tr } = props;
  if (props.profiles.length === 0) return <div className="roles-empty">{tr('roles.profileEmpty')}</div>;
  return (
    <>
      {props.profiles.map(profile => {
        const selected = props.selectedProfileId === profile.profileId;
        const hasAnyLocal = (profile.botEntries ?? []).some(entry => entry.hasEntry);
        return (
          <div
            className={`roles-profile-row ${selected ? 'selected' : ''}`}
            data-profile-id={profile.profileId}
            key={profile.profileId}
            onClick={() => props.onSelect(profile.profileId)}
          >
            <div className="roles-profile-row-main">
              <div className="roles-profile-name">{profile.profileId}</div>
              <div className="roles-group-meta">{profile.entryCount} {tr('roles.profileEntries')}</div>
            </div>
            <span className={`roles-badge ${hasAnyLocal ? 'has-role' : 'no-role'}`}>
              {hasAnyLocal ? tr('roles.configured') : tr('roles.profileMissing')}
            </span>
          </div>
        );
      })}
    </>
  );
}

function ApplyStatusView(props: {
  status: ApplyStatus;
  bots: DashboardBot[];
  tr: Translator;
}) {
  const { status, bots, tr } = props;
  if (status.kind === 'idle') return null;
  if (status.kind === 'text') return <>{status.text}</>;
  return (
    <>
      {status.results.map(result => {
        const bot = bots.find(b => b.larkAppId === result.larkAppId);
        const label = bot?.botName ?? result.larkAppId;
        const outcome = result.ok
          ? (status.preview ? (result.wouldRefuse ? tr('roles.applyWouldRefuse') : tr('roles.applyPreviewOk')) : tr('roles.applyOk'))
          : `${tr('roles.applyFailed')}: ${String(result.error ?? `HTTP ${result.status}`)}`;
        return <div key={result.larkAppId}>{label}: {outcome}</div>;
      })}
    </>
  );
}

export function renderRolesPage(root: HTMLElement): PageDisposer {
  return mountReactPage(root, <RolesPage tab="groups" />);
}

export function renderRoleProfilesPage(root: HTMLElement): PageDisposer {
  return mountReactPage(root, <RolesPage tab="profiles" />);
}
