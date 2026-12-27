import { useEffect, useMemo, useRef, useState } from 'react';
import { GRANT_DURATION_OPTIONS } from '../../services/grant-policy.js';
import type { GroupChat, GroupMemberBot } from './groups-api.js';
import { loadGroupMemberDisplays, type GroupMemberDisplay } from './roles.js';
import {
  globalGrantCommittedSubjects,
  globalGrantPartialSuccesses,
  isGlobalGrantEndpointMissing,
  parseGlobalGrantItems,
} from './global-grants-ui.js';
import {
  buildOptimisticChatGrantMeta,
  describeChatGrantExpiry,
  describeChatGrantQuota,
  detectGrantMetaLocale,
  getGrantMetaCopy,
  grantBadgeStyle,
  parseChatGrantMeta,
  type ChatGrantMeta,
  type GrantMetaLocale,
} from './member-access-grant-meta.js';
import { toast } from './toast.js';

type Tr = (key: string, values?: Record<string, string | number>) => string;

const MAX_SUBJECTS = 50;
const READBACK_BATCH = 50;
const NAMES_IN_TOAST = 3;

const QUOTA_OPTIONS = ['1', '3', '5', '10', '20', '50', '100', '1000', 'unlimited'] as const;

type BlockedState = { raw: string[]; resolved: string[] };
type GlobalGrantLoadResult =
  | { status: 'ok'; ids: Set<string> }
  | { status: 'unsupported' | 'error' };

/**
 * 群成员精确授权 / 整群授权 / 黑名单的 per-bot 管理面。
 *
 * open_id 是 app-scoped：成员列表（members-display）、精确授权、黑名单全部以
 * 当前选中的在群 bot 为视角，切 bot 必须整体重取，禁止跨 bot 复用 ou_。
 */
export function MemberAccessSection(props: {
  chat: GroupChat;
  members: GroupMemberBot[];
  disabled?: boolean;
  tr: Tr;
}) {
  const { chat, members, tr } = props;
  const disabled = props.disabled === true || members.length === 0;
  const [appId, setAppId] = useState(members[0]?.larkAppId ?? '');
  const [displays, setDisplays] = useState<GroupMemberDisplay[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [granted, setGranted] = useState<Map<string, ChatGrantMeta>>(() => new Map());
  const [globalGranted, setGlobalGranted] = useState<Set<string>>(() => new Set());
  const [globalReadState, setGlobalReadState] = useState<'loading' | 'ok' | 'unsupported' | 'error'>('loading');
  const [blocked, setBlocked] = useState<BlockedState>({ raw: [], resolved: [] });
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [scopeOption, setScopeOption] = useState<'chat' | 'global'>('chat');
  const [quotaOption, setQuotaOption] = useState<string>('3');
  const [durationOption, setDurationOption] = useState<string>(String(GRANT_DURATION_OPTIONS[0]));
  const [busy, setBusy] = useState(false);
  const [revokingChatOpenId, setRevokingChatOpenId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const locale = detectGrantMetaLocale(tr);
  const metaCopy = getGrantMetaCopy(locale);
  // 挂载即加载：群管理抽屉在「成员权限」页签首次打开时才挂载本组件，
  // 所以打开抽屉本身不会打 members-display / 黑名单 / readback 请求。
  const seqRef = useRef(0);
  const loadIdentityRef = useRef('');
  // Independent generation for every global read/write+refresh operation. It
  // prevents an older bot's slow response from replacing the selected bot's rows.
  const globalSeqRef = useRef(0);
  // Data-version for the grant/blocked slices loaded by loadAll. Any successful
  // local write (chat grant, global grant/revoke, block/unblock) advances it so an
  // in-flight full-retry snapshot fetched before the write cannot overwrite the
  // newer local state (Kimi P2 review 6496302731 #3).
  const dataVersionRef = useRef(0);

  useEffect(() => {
    if (!members.some(member => member.larkAppId === appId)) {
      setAppId(members[0]?.larkAppId ?? '');
    }
  }, [members, appId]);

  useEffect(() => {
    const identity = `${appId}\n${chat.chatId}`;
    if (!appId) {
      loadIdentityRef.current = '';
      setDisplays(null);
      setGranted(new Map());
      setGlobalGranted(new Set());
      setGlobalReadState('loading');
      setBlocked({ raw: [], resolved: [] });
      setSelected(new Set());
      setRevokingChatOpenId(null);
      return;
    }
    const identityChanged = loadIdentityRef.current !== identity;
    loadIdentityRef.current = identity;
    const seq = ++seqRef.current;
    if (identityChanged) {
      setDisplays(null);
      setGranted(new Map());
      setGlobalGranted(new Set());
      setBlocked({ raw: [], resolved: [] });
      setSelected(new Set());
      setSearch('');
      setBusy(false);
      setRevokingChatOpenId(null);
    }
    // Retry keeps the last known grants visible until a new authoritative read succeeds.
    setLoadError(false);
    setGlobalReadState('loading');
    void loadAll(seq, appId);

    async function loadAll(seq: number, currentAppId: string): Promise<void> {
      // 代际必须在任何 await 之前分配：否则 members/blocked 请求窗口内发起的写会先
      // 推进 globalSeq，随后这里再自增会把较新的成功写响应误判为过期（Kimi P2 #2）。
      const dataVersion = dataVersionRef.current;
      const globalGeneration = ++globalSeqRef.current;
      try {
        const [memberList, blockedState] = await Promise.all([
          loadGroupMemberDisplays(currentAppId, chat.chatId),
          loadBlocked(currentAppId),
        ]);
        if (seq !== seqRef.current) return;
        setDisplays(memberList);
        // blocked 快照只在没有更新的写落地时才允许覆盖。
        if (dataVersion === dataVersionRef.current) setBlocked(blockedState);
        const [active, activeGlobal] = await Promise.all([
          readbackGranted(currentAppId, chat.chatId, memberList),
          loadGlobalGranted(currentAppId),
        ]);
        if (seq !== seqRef.current) return;
        // granted/global 同样要过数据版本与 global 代际，防止预写快照回盖新写。
        if (dataVersion === dataVersionRef.current && globalGeneration === globalSeqRef.current) {
          setGranted(active);
          if (activeGlobal.status === 'ok') setGlobalGranted(activeGlobal.ids);
          setGlobalReadState(activeGlobal.status);
        }
      } catch {
        if (seq !== seqRef.current) return;
        setLoadError(true);
      }
    }
    return () => {
      seqRef.current++;
      globalSeqRef.current++;
    };
  }, [appId, chat.chatId, loadAttempt]);

  const hasExpiringChatGrant = useMemo(() => {
    for (const meta of granted.values()) {
      if (meta.expiresAt !== undefined) return true;
    }
    return false;
  }, [granted]);

  useEffect(() => {
    if (!hasExpiringChatGrant) return;
    setNowMs(Date.now());
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 30_000);
    return () => clearInterval(timer);
  }, [hasExpiringChatGrant]);

  const blockedSet = useMemo(() => new Set(blocked.resolved), [blocked]);

  const filtered = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    const list = displays ?? [];
    const matched = keyword
      ? list.filter(member => member.name.toLowerCase().includes(keyword) || member.openId.toLowerCase().includes(keyword))
      : list;
    return {
      users: matched.filter(member => member.memberType !== 'bot'),
      bots: matched.filter(member => member.memberType === 'bot'),
    };
  }, [displays, search]);

  // 机器人视角下的 bot 自身：后端拒绝给自己授权（receiver_cannot_be_subject），
  // 所以这一行不可勾选。
  const selfOpenIds = useMemo(
    () => new Set((displays ?? []).filter(member => member.self === true).map(member => member.openId)),
    [displays],
  );

  function toggleMember(openId: string, checked: boolean): void {
    if (disabled || busy) return;
    if (checked && selfOpenIds.has(openId)) return;
    setSelected(cur => {
      const next = new Set(cur);
      if (checked) next.add(openId);
      else next.delete(openId);
      return next;
    });
  }

  async function refreshGlobalGrants(currentAppId: string): Promise<void> {
    const operationSeq = seqRef.current;
    const generation = ++globalSeqRef.current;
    const result = await loadGlobalGranted(currentAppId);
    if (operationSeq !== seqRef.current || generation !== globalSeqRef.current) return;
    // Errors retain the optimistic/last-known set; only a valid response replaces it.
    if (result.status === 'ok') setGlobalGranted(result.ids);
    setGlobalReadState(result.status);
  }

  async function grantSelected(): Promise<void> {
    if (disabled || busy) return;
    const ids = [...selected];
    if (ids.length === 0) return;
    if (ids.length > MAX_SUBJECTS) {
      toast(tr('grantAdmin.tooMany'), { kind: 'warning' });
      return;
    }
    const operationSeq = seqRef.current;
    let globalGeneration: number | undefined;
    setBusy(true);
    try {
      if (scopeOption === 'global') {
        const currentAppId = appId;
        globalGeneration = ++globalSeqRef.current;
        const r = await fetch(`/api/bots/${encodeURIComponent(currentAppId)}/grants/global`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            operation: 'grant',
            receiverLarkAppId: appId,
            subjectOpenIds: ids,
            quota: quotaOption,
            durationMs: durationOption,
          }),
        });
        const body = await r.json().catch(() => ({}));
        if (operationSeq !== seqRef.current || globalGeneration !== globalSeqRef.current) return;
        if (r.ok && body.ok) {
          const committed = globalGrantCommittedSubjects(body, new Set(ids));
          const subjectIds = committed.map(row => row.subjectOpenId);
          setGlobalGranted(cur => new Set([...cur, ...subjectIds]));
          dataVersionRef.current++;
          setSelected(new Set());
          toast(tr('grantAdmin.grantGlobalOk', { count: subjectIds.length || ids.length }), { kind: 'success' });
          return;
        }
        const partial = globalGrantPartialSuccesses(body, new Set(ids));
        if (partial.length > 0) {
          const partialIds = partial.map(row => row.subjectOpenId);
          setGlobalGranted(cur => new Set([...cur, ...partialIds]));
          dataVersionRef.current++;
          unselect(partialIds);
        }
        // Reconcile every uncertain failure in the background, not only explicit partial.
        void refreshGlobalGrants(currentAppId);
        if (partial.length > 0) {
          const partialIds = partial.map(row => row.subjectOpenId);
          toast(tr('grantAdmin.grantGlobalPartial', {
            succeeded: partialIds.length,
            remaining: ids.length - partialIds.length,
          }), { kind: 'warning' });
          return;
        }
        const invalid: string[] = Array.isArray(body.invalidSubjectOpenIds)
          ? body.invalidSubjectOpenIds.map((id: unknown) => String(id))
          : [];
        if (body.error === 'receiver_cannot_be_subject') {
          unselect(invalid);
          toast(tr('grantAdmin.selfNotGrantable'), { kind: 'warning' });
          return;
        }
        if (body.error === 'receiver_owner_missing') {
          toast(tr('grantAdmin.receiverOwnerMissing'), { kind: 'warning' });
          return;
        }
        if (isGlobalGrantEndpointMissing(r.status, body)) {
          toast(tr('grantAdmin.globalDaemonTooOld'), { kind: 'warning' });
          return;
        }
        toast(`${tr('grantAdmin.grantFailed')}: ${body.error ?? r.status}`, { kind: 'error' });
        return;
      }

      const r = await fetch(`/api/bots/${encodeURIComponent(appId)}/grants/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          operation: 'grant',
          receiverLarkAppId: appId,
          chatId: chat.chatId,
          subjectOpenIds: ids,
          quota: quotaOption,
          durationMs: durationOption,
        }),
      });
      const body = await r.json().catch(() => ({}));
      if (operationSeq !== seqRef.current) return;
      if (r.ok && body.ok) {
        const now = Date.now();
        const fallbackMeta = buildOptimisticChatGrantMeta(quotaOption, durationOption, now);
        const subjects = Array.isArray(body.subjects) ? body.subjects : [];
        const committedEntries: Array<[string, ChatGrantMeta]> = subjects.length > 0
          ? subjects
            .filter((s: any) => typeof s?.subjectOpenId === 'string')
            .map((s: any) => {
              const parsed = parseChatGrantMeta(s);
              const hasServerMeta = parsed.quota !== undefined || parsed.expiresAt !== undefined;
              return [String(s.subjectOpenId), hasServerMeta ? parsed : fallbackMeta] as [string, ChatGrantMeta];
            })
          : ids.map(id => [id, fallbackMeta] as [string, ChatGrantMeta]);
        setGranted(cur => {
          const next = new Map(cur);
          for (const [id, meta] of committedEntries) next.set(id, meta);
          return next;
        });
        setNowMs(now);
        dataVersionRef.current++;
        setSelected(new Set());
        toast(tr('grantAdmin.grantOk', { count: committedEntries.length || ids.length }), { kind: 'success' });
        return;
      }
      // 整批先按同一份 live 成员快照校验，任何一人不通过就整批不写；
      // 把被拒的人点名并取消勾选，剩下的人可以直接再点一次授权。
      const invalid: string[] = Array.isArray(body.invalidSubjectOpenIds)
        ? body.invalidSubjectOpenIds.map((id: unknown) => String(id))
        : [];
      const rejected = invalid.length > 0 ? invalid : ids;
      // 旧 daemon 只查机器人名单，真人必然被它判成「不在群」：这时说「已离群」
      // 就是误报，改为提示 daemon 版本过旧。被拒的全是机器人时仍按离群处理。
      if (r.status === 409 && body.error === 'subject_not_current_chat_bot' && rejected.some(id => !isBotRow(id))) {
        toast(tr('grantAdmin.daemonTooOld'), { kind: 'warning' });
        return;
      }
      // 成员确实已离群（receiver 视角的 live 群成员 / 机器人名单都不含）。
      if (r.status === 409 && (body.error === 'subject_not_current_chat_member' || body.error === 'subject_not_current_chat_bot')) {
        unselect(rejected);
        toast(tr('grantAdmin.notInChat', { count: rejected.length, names: memberNames(rejected) }), { kind: 'warning' });
        return;
      }
      if (body.error === 'receiver_cannot_be_subject') {
        unselect(invalid);
        toast(tr('grantAdmin.selfNotGrantable'), { kind: 'warning' });
        return;
      }
      // 飞书成员接口暂不可用：无法确认是否在群，按 fail-closed 不授权，不是「不在群」。
      if (body.error === 'live_membership_unavailable') {
        toast(tr('grantAdmin.membershipUnavailable'), { kind: 'error' });
        return;
      }
      // 群太大、成员名单读不到底：无法排除任何人，重试也不会变，不说「稍后重试」。
      if (body.error === 'live_membership_too_large') {
        toast(tr('grantAdmin.membershipTooLarge'), { kind: 'error' });
        return;
      }
      toast(`${tr('grantAdmin.grantFailed')}: ${body.error ?? r.status}`, { kind: 'error' });
    } catch (err) {
      if (globalGeneration !== undefined) {
        if (operationSeq !== seqRef.current || globalGeneration !== globalSeqRef.current) return;
        void refreshGlobalGrants(appId);
      }
      toast(`Network error: ${err instanceof Error ? err.message : String(err)}`, { kind: 'error' });
    } finally {
      if (operationSeq === seqRef.current) setBusy(false);
    }
  }

  async function revokeRowChat(openId: string): Promise<void> {
    if (disabled || busy) return;
    const operationSeq = seqRef.current;
    const currentAppId = appId;
    const currentChatId = chat.chatId;
    setBusy(true);
    setRevokingChatOpenId(openId);
    try {
      const r = await fetch(`/api/bots/${encodeURIComponent(currentAppId)}/grants/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          operation: 'revoke',
          receiverLarkAppId: currentAppId,
          chatId: currentChatId,
          subjectOpenIds: [openId],
        }),
      });
      const body = await r.json().catch(() => ({}));
      if (operationSeq !== seqRef.current) return;
      if (r.ok && body.ok) {
        setGranted(cur => {
          if (!cur.has(openId)) return cur;
          const next = new Map(cur);
          next.delete(openId);
          return next;
        });
        dataVersionRef.current++;
        toast(metaCopy.revokeChatOk, { kind: 'success' });
      } else {
        const detail = body.message || body.error || r.status;
        toast(`${metaCopy.revokeChatFailed}: ${detail}`, { kind: 'error' });
      }
    } catch (err) {
      if (operationSeq !== seqRef.current) return;
      toast(`${metaCopy.revokeChatFailed}: ${err instanceof Error ? err.message : String(err)}`, { kind: 'error' });
    } finally {
      if (operationSeq === seqRef.current) {
        setRevokingChatOpenId(null);
        setBusy(false);
      }
    }
  }

  async function revokeRowGlobal(openId: string): Promise<void> {
    if (disabled || busy) return;
    const operationSeq = seqRef.current;
    const generation = ++globalSeqRef.current;
    const currentAppId = appId;
    setBusy(true);
    try {
      const r = await fetch(`/api/bots/${encodeURIComponent(currentAppId)}/grants/global`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          operation: 'revoke',
          receiverLarkAppId: currentAppId,
          subjectOpenIds: [openId],
        }),
      });
      const body = await r.json().catch(() => ({}));
      if (operationSeq !== seqRef.current || generation !== globalSeqRef.current) return;
      if (r.ok && body.ok) {
        setGlobalGranted(cur => {
          const next = new Set(cur);
          next.delete(openId);
          return next;
        });
        dataVersionRef.current++;
        void refreshGlobalGrants(currentAppId);
        toast(tr('grantAdmin.revokeGlobalOk'), { kind: 'success' });
      } else {
        void refreshGlobalGrants(currentAppId);
        if (body.error === 'would_open_bot') {
          toast(tr('grantAdmin.wouldOpenBot'), { kind: 'warning' });
        } else {
          toast(`${tr('grantAdmin.revokeGlobalFailed')}: ${body.error ?? r.status}`, { kind: 'error' });
        }
      }
    } catch (err) {
      if (operationSeq !== seqRef.current || generation !== globalSeqRef.current) return;
      void refreshGlobalGrants(currentAppId);
      toast(`Network error: ${err instanceof Error ? err.message : String(err)}`, { kind: 'error' });
    } finally {
      if (operationSeq === seqRef.current) setBusy(false);
    }
  }

  function unselect(openIds: string[]): void {
    if (openIds.length === 0) return;
    setSelected(cur => new Set([...cur].filter(id => !openIds.includes(id))));
  }

  function isBotRow(openId: string): boolean {
    return (displays ?? []).some(member => member.openId === openId && member.memberType === 'bot');
  }

  function memberNames(openIds: string[]): string {
    const byId = new Map((displays ?? []).map(member => [member.openId, member.name || member.openId]));
    const names = openIds.slice(0, NAMES_IN_TOAST).map(id => byId.get(id) ?? id);
    return openIds.length > NAMES_IN_TOAST ? `${names.join('、')}…` : names.join('、');
  }

  async function setWholeGroup(grant: boolean): Promise<void> {
    if (disabled || busy) return;
    setBusy(true);
    try {
      const r = await fetch(`/api/bots/${encodeURIComponent(appId)}/chat-group-grant`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: chat.chatId, granted: grant }),
      });
      const body = await r.json().catch(() => ({}));
      if (r.ok && body.ok) {
        toast(grant ? tr('grantAdmin.wholeGrantOk') : tr('grantAdmin.wholeRevokeOk'), { kind: 'success' });
      } else {
        toast(`${tr('grantAdmin.wholeFailed')}: ${body.error ?? r.status}`, { kind: 'error' });
      }
    } catch (err) {
      toast(`Network error: ${err instanceof Error ? err.message : String(err)}`, { kind: 'error' });
    } finally {
      setBusy(false);
    }
  }

  async function setRowBlocked(openId: string, block: boolean): Promise<void> {
    if (disabled || busy) return;
    setBusy(true);
    try {
      if (block) {
        // 封禁仍走「GET 现有原始条目再全量 PUT」，避免并发编辑互相覆盖。
        const current = await loadBlocked(appId);
        const entries = current.raw.includes(openId) ? current.raw : [...current.raw, openId];
        const r = await fetch(`/api/bots/${encodeURIComponent(appId)}/blocked-users`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ entries }),
        });
        await handleBlockedWrite(r, block);
        return;
      }
      // 解除按 open_id 定向：后端会把邮箱 / on_ / 手机形态的别名条目一并
      // 反查剔除，前端不再依赖 raw 里恰好存在 ou_ 直值。
      const r = await fetch(`/api/bots/${encodeURIComponent(appId)}/blocked-users`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ removeOpenIds: [openId] }),
      });
      await handleBlockedWrite(r, block);
    } catch (err) {
      toast(`Network error: ${err instanceof Error ? err.message : String(err)}`, { kind: 'error' });
    } finally {
      setBusy(false);
    }
  }

  async function handleBlockedWrite(r: Response, block: boolean): Promise<void> {
    const body = await r.json().catch(() => ({}));
    if (r.ok && body.ok) {
      setBlocked({ raw: body.raw ?? [], resolved: body.resolved ?? [] });
      dataVersionRef.current++;
      toast(block ? tr('blocked.rowBlockOk') : tr('blocked.rowUnblockOk'), { kind: 'success' });
    } else if (r.status === 409 || body.error === 'cannot_block_admin') {
      toast(tr('blocked.conflict'), { kind: 'warning' });
    } else if (r.status === 422 || body.error === 'empty_resolved') {
      toast(tr('blocked.emptyResolved'), { kind: 'warning' });
    } else {
      toast(`${tr('blocked.saveFailed')}: ${body.error ?? r.status}`, { kind: 'error' });
    }
  }

  if (members.length === 0) {
    return (
      <section className="g-member-access" data-member-access>
        <p className="empty">{tr('grantAdmin.noBot')}</p>
      </section>
    );
  }

  return (
    <section className="g-member-access" data-member-access>
      <p className="g-panel-help">{tr('grantAdmin.sectionHelp')}</p>
      <label className="checkbox-row">
        <strong>{tr('grantAdmin.botSwitcher')}</strong>
        <select
          data-action="bot-switch"
          value={appId}
          disabled={props.disabled === true || busy}
          onChange={ev => setAppId(ev.currentTarget.value)}
        >
          {members.map(member => (
            <option key={member.larkAppId} value={member.larkAppId}>
              {`${member.botName ?? member.larkAppId} (${member.larkAppId})`}
            </option>
          ))}
        </select>
      </label>

      {loadError ? (
        <p className="hint-warn-inline" role="alert">
          {tr('grantAdmin.loadFailed')}{' '}
          <button type="button" disabled={busy} onClick={() => setLoadAttempt(n => n + 1)}>{tr('grantAdmin.retryLoad')}</button>
        </p>
      ) : null}
      {globalReadState === 'unsupported' || globalReadState === 'error' ? (
        <p className="hint-warn-inline" role="alert" data-global-read-error={globalReadState}>
          {tr(globalReadState === 'unsupported' ? 'grantAdmin.globalDaemonTooOld' : 'grantAdmin.globalLoadFailed')}{' '}
          <button type="button" disabled={busy} onClick={() => setLoadAttempt(n => n + 1)}>{tr('grantAdmin.retryLoad')}</button>
        </p>
      ) : null}
      {displays === null && !loadError ? <p className="empty">{tr('grantAdmin.loading')}</p> : null}

      {displays !== null ? (
      <>
        <input
          type="search"
          data-action="member-search"
          placeholder={tr('grantAdmin.search')}
          value={search}
          disabled={disabled || busy}
          onChange={ev => setSearch(ev.currentTarget.value)}
        />
        <p><small>{tr('grantAdmin.selected', { count: selected.size })}</small></p>

        {(['users', 'bots'] as const).map(group => {
          const rows = filtered[group];
          return (
            <div className="g-member-access-group" key={group} data-member-group={group}>
              <strong>{tr(group === 'users' ? 'grantAdmin.groupUsers' : 'grantAdmin.groupBots')} ({rows.length})</strong>
              {rows.length === 0 ? <p className="empty">—</p> : rows.map(member => (
                <MemberRow
                  key={member.openId}
                  member={member}
                  checked={selected.has(member.openId)}
                  granted={granted.has(member.openId)}
                  grantMeta={granted.get(member.openId)}
                  globalGranted={globalGranted.has(member.openId)}
                  blocked={blockedSet.has(member.openId)}
                  disabled={disabled || busy}
                  revokingChat={revokingChatOpenId === member.openId}
                  nowMs={nowMs}
                  locale={locale}
                  tr={tr}
                  onToggle={toggleMember}
                  onSetBlocked={setRowBlocked}
                  onRevokeChat={revokeRowChat}
                  onRevokeGlobal={revokeRowGlobal}
                />
              ))}
            </div>
          );
        })}

        <div className="g-member-access-controls">
          <label>
            {tr('grantAdmin.scope')}{' '}
            <select
              data-action="scope-select"
              value={scopeOption}
              disabled={disabled || busy}
              onChange={ev => setScopeOption(ev.currentTarget.value === 'global' ? 'global' : 'chat')}
            >
              <option value="chat">{tr('grantAdmin.scopeChat')}</option>
              <option value="global">{tr('grantAdmin.scopeGlobal')}</option>
            </select>
          </label>
          <label>
            {tr('grantAdmin.quota')}{' '}
            <select
              data-action="quota-select"
              value={quotaOption}
              disabled={disabled || busy}
              onChange={ev => setQuotaOption(ev.currentTarget.value)}
            >
              {QUOTA_OPTIONS.map(value => (
                <option key={value} value={value}>
                  {value === 'unlimited' ? tr('grantAdmin.unlimited') : value}
                </option>
              ))}
            </select>
          </label>
          <label>
            {tr('grantAdmin.duration')}{' '}
            <select
              data-action="duration-select"
              value={durationOption}
              disabled={disabled || busy}
              onChange={ev => setDurationOption(ev.currentTarget.value)}
            >
              {GRANT_DURATION_OPTIONS.map((ms, index) => (
                <option key={ms} value={String(ms)}>{tr(DURATION_LABEL_KEYS[index] ?? 'grantAdmin.duration1h')}</option>
              ))}
              <option value="permanent">{tr('grantAdmin.permanent')}</option>
            </select>
          </label>
          <button
            type="button"
            className="primary"
            data-action="grant-selected"
            disabled={disabled || busy || selected.size === 0}
            onClick={() => void grantSelected()}
          >{tr('grantAdmin.grantSelected')}</button>
        </div>

        <div className="g-member-access-whole">
          <p><small>{tr('grantAdmin.wholeHelp')}</small></p>
          <button
            type="button"
            data-action="whole-grant"
            disabled={disabled || busy}
            onClick={() => void setWholeGroup(true)}
          >{tr('grantAdmin.wholeGrant')}</button>
          <button
            type="button"
            data-action="whole-revoke"
            disabled={disabled || busy}
            onClick={() => void setWholeGroup(false)}
          >{tr('grantAdmin.wholeRevoke')}</button>
        </div>
      </>
    ) : null}
    </section>
  );
}

const DURATION_LABEL_KEYS = [
  'grantAdmin.duration1h',
  'grantAdmin.duration8h',
  'grantAdmin.duration24h',
  'grantAdmin.duration7d',
] as const;

function MemberRow(props: {
  member: GroupMemberDisplay;
  checked: boolean;
  granted: boolean;
  grantMeta?: ChatGrantMeta;
  globalGranted: boolean;
  blocked: boolean;
  disabled: boolean;
  revokingChat: boolean;
  nowMs: number;
  locale: GrantMetaLocale;
  tr: Tr;
  onToggle(openId: string, checked: boolean): void;
  onSetBlocked(openId: string, block: boolean): void;
  onRevokeChat(openId: string): void;
  onRevokeGlobal(openId: string): void;
}) {
  const { member, tr } = props;
  const isSelf = member.self === true;
  const copy = getGrantMetaCopy(props.locale);
  const quotaBadge = props.granted ? describeChatGrantQuota(props.grantMeta?.quota, props.locale) : null;
  const expiryBadge = props.granted ? describeChatGrantExpiry(props.grantMeta?.expiresAt, props.nowMs, props.locale) : null;
  // 群管理抽屉把 .checkbox-row 里的原生复选框隐藏且不接收点击（整颗胶囊才是点击
  // 目标），所以这一行必须是 <label>，点胶囊才会勾选；行内的封禁/撤销按钮属于交互
  // 子元素，点它不会连带勾选。
  return (
    <label className="checkbox-row" data-member-row={member.openId}>
      <input
        type="checkbox"
        data-action="member-select"
        value={member.openId}
        checked={props.checked}
        disabled={props.disabled || isSelf}
        onChange={ev => props.onToggle(member.openId, ev.currentTarget.checked)}
      />
      <span className="checkbox-row-main">
        <strong>{member.name || member.openId}</strong>
        {member.name ? <small>({member.openId})</small> : null}
        {isSelf ? <small> · {tr('grantAdmin.selfTag')}</small> : null}
        {props.globalGranted ? <small className="hint-ok"> · {tr('grantAdmin.globalGrantedTag')}</small> : null}
        {props.granted ? <small className="hint-ok"> · {tr('grantAdmin.grantedTag')}</small> : null}
        {quotaBadge ? (
          <small
            data-grant-quota
            data-grant-quota-tone={quotaBadge.tone}
            style={grantBadgeStyle(quotaBadge.tone)}
          >
            {quotaBadge.label}
          </small>
        ) : null}
        {expiryBadge ? (
          <small
            data-grant-expiry
            data-grant-expiry-tone={expiryBadge.tone}
            title={expiryBadge.title}
            style={grantBadgeStyle(expiryBadge.tone)}
          >
            {expiryBadge.label}
          </small>
        ) : null}
        {props.blocked ? <small className="hint-warn-inline"> · {tr('blocked.rowBlockedTag')}</small> : null}
      </span>
      {props.granted ? (
        <button
          type="button"
          data-action="row-revoke-chat"
          aria-busy={props.revokingChat || undefined}
          disabled={props.disabled}
          onClick={() => void props.onRevokeChat(member.openId)}
        >{props.revokingChat ? copy.revokingChat : copy.revokeChat}</button>
      ) : null}
      {props.globalGranted ? (
        <button
          type="button"
          data-action="row-revoke-global"
          disabled={props.disabled}
          onClick={() => void props.onRevokeGlobal(member.openId)}
        >{tr('grantAdmin.revokeGlobal')}</button>
      ) : null}
      {props.blocked ? (
        <button
          type="button"
          data-action="row-unblock"
          disabled={props.disabled}
          onClick={() => void props.onSetBlocked(member.openId, false)}
        >{tr('blocked.rowUnblock')}</button>
      ) : (
        <button
          type="button"
          data-action="row-block"
          disabled={props.disabled}
          onClick={() => void props.onSetBlocked(member.openId, true)}
        >{tr('blocked.rowBlock')}</button>
      )}
    </label>
  );
}

async function loadBlocked(appId: string): Promise<BlockedState> {
  const r = await fetch(`/api/bots/${encodeURIComponent(appId)}/blocked-users`, { method: 'GET' });
  const body = await r.json().catch(() => ({}));
  if (!r.ok || body.ok === false) throw new Error(body.error ?? `blocked_users_${r.status}`);
  return {
    raw: Array.isArray(body.raw) ? body.raw.filter((x: unknown) => typeof x === 'string') : [],
    resolved: Array.isArray(body.resolved) ? body.resolved.filter((x: unknown) => typeof x === 'string') : [],
  };
}

// Readback is explicitly bounded by the service (MAX 50 subjects/request);
// batch accordingly and merge the active grants with their quota/expiry metadata.
async function readbackGranted(
  appId: string,
  chatId: string,
  members: GroupMemberDisplay[],
): Promise<Map<string, ChatGrantMeta>> {
  const ids = members.map(member => member.openId);
  const active = new Map<string, ChatGrantMeta>();
  for (let start = 0; start < ids.length; start += READBACK_BATCH) {
    const batch = ids.slice(start, start + READBACK_BATCH);
    const r = await fetch(`/api/bots/${encodeURIComponent(appId)}/grants/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        operation: 'readback',
        receiverLarkAppId: appId,
        chatId,
        subjectOpenIds: batch,
      }),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok || !body.ok || !Array.isArray(body.subjects)) continue;
    for (const subject of body.subjects) {
      if (subject?.chatGrantActive === true) {
        active.set(String(subject.subjectOpenId), parseChatGrantMeta(subject));
      }
    }
  }
  return active;
}

async function loadGlobalGranted(appId: string): Promise<GlobalGrantLoadResult> {
  try {
    const r = await fetch(`/api/bots/${encodeURIComponent(appId)}/grants/global`, { method: 'GET' });
    const body = await r.json().catch(() => ({}));
    if (isGlobalGrantEndpointMissing(r.status, body)) return { status: 'unsupported' };
    const items = parseGlobalGrantItems(body);
    if (!r.ok || items === undefined) return { status: 'error' };
    return { status: 'ok', ids: new Set(items.map(item => item.openId)) };
  } catch {
    return { status: 'error' };
  }
}
