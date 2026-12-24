import { useEffect, useMemo, useRef, useState } from 'react';
import { GRANT_DURATION_OPTIONS } from '../../services/grant-policy.js';
import type { GroupChat, GroupMemberBot } from './groups-api.js';
import { loadGroupMemberDisplays, type GroupMemberDisplay } from './roles.js';
import { toast } from './toast.js';

type Tr = (key: string, values?: Record<string, string | number>) => string;

const MAX_SUBJECTS = 50;
const READBACK_BATCH = 50;
const NAMES_IN_TOAST = 3;

const QUOTA_OPTIONS = ['1', '3', '5', '10', '20', '50', '100', '1000', 'unlimited'] as const;

type BlockedState = { raw: string[]; resolved: string[] };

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
  const [granted, setGranted] = useState<Set<string>>(() => new Set());
  const [globalGranted, setGlobalGranted] = useState<Set<string>>(() => new Set());
  // null=正常；'daemon'=404 旧 daemon（按空兼容）；'failed'=临时故障（保留上次名单 + 重试）。
  const [globalLoadError, setGlobalLoadError] = useState<null | 'daemon' | 'failed'>(null);
  const [blocked, setBlocked] = useState<BlockedState>({ raw: [], resolved: [] });
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [scopeOption, setScopeOption] = useState<'chat' | 'global'>('chat');
  const [quotaOption, setQuotaOption] = useState<string>('3');
  const [durationOption, setDurationOption] = useState<string>(String(GRANT_DURATION_OPTIONS[0]));
  const [busy, setBusy] = useState(false);
  // 挂载即加载：群管理抽屉在「成员权限」页签首次打开时才挂载本组件，
  // 所以打开抽屉本身不会打 members-display / 黑名单 / readback 请求。
  const seqRef = useRef(0);
  // global 操作的两代际：
  // - targetSeqRef：仅在 appId/chatId 切换或卸载（effect cleanup）时递增，写/读都捕获，
  //   用于阻止旧 Bot 的慢响应跨目标落地。
  // - readSeqRef：读操作（手动/partial 刷新）成为最新一代、或写成功落地时递增，
  //   用于让先于写发起的旧 GET 不得回写覆盖新结果。
  const targetSeqRef = useRef(0);
  const readSeqRef = useRef(0);

  useEffect(() => {
    if (!members.some(member => member.larkAppId === appId)) {
      setAppId(members[0]?.larkAppId ?? '');
    }
  }, [members, appId]);

  useEffect(() => {
    if (!appId) {
      setDisplays(null);
      setGranted(new Set());
      setGlobalGranted(new Set());
      setGlobalLoadError(null);
      setBlocked({ raw: [], resolved: [] });
      setSelected(new Set());
      return;
    }
    const seq = ++seqRef.current;
    // cleanup 已在切换前递增 targetSeq；这里捕获本次目标代际与读版本。
    const targetGen = targetSeqRef.current;
    const readGen = readSeqRef.current;
    setDisplays(null);
    setLoadError(false);
    setGranted(new Set());
    setGlobalGranted(new Set());
    setGlobalLoadError(null);
    setBlocked({ raw: [], resolved: [] });
    setSelected(new Set());
    setSearch('');
    void loadAll(seq, targetGen, readGen, appId);

    async function loadAll(seq: number, targetGen: number, readGen: number, currentAppId: string): Promise<void> {
      try {
        const [memberList, blockedState] = await Promise.all([
          loadGroupMemberDisplays(currentAppId, chat.chatId),
          loadBlocked(currentAppId),
        ]);
        if (seq !== seqRef.current) return;
        setDisplays(memberList);
        setBlocked(blockedState);
        const [active, activeGlobal] = await Promise.all([
          readbackGranted(currentAppId, chat.chatId, memberList),
          loadGlobalGranted(currentAppId),
        ]);
        if (seq !== seqRef.current) return;
        // global 读必须同时仍是同一目标、且读版本未被更新的重试/写推进，否则丢弃。
        if (targetGen !== targetSeqRef.current || readGen !== readSeqRef.current) return;
        setGranted(active);
        if (activeGlobal.ok) {
          setGlobalGranted(activeGlobal.ids);
          setGlobalLoadError(null);
        } else if (activeGlobal.status === 404) {
          setGlobalGranted(new Set());
          setGlobalLoadError('daemon');
        } else {
          // 读取故障：保留上一次 globalGranted（首次为清空的 Set），提示可重试，不伪装成空名单。
          setGlobalLoadError('failed');
        }
      } catch {
        if (seq !== seqRef.current) return;
        setLoadError(true);
      }
    }
    return () => {
      seqRef.current++;
      targetSeqRef.current++;
    };
  }, [appId, chat.chatId, loadAttempt]);

  /** 写操作开始：捕获目标代际（不推进读版本，避免误杀同目标并发重试）。 */
  function beginGlobalWrite(): { targetGen: number; targetApp: string } | null {
    if (!appId) return null;
    return { targetGen: targetSeqRef.current, targetApp: appId };
  }

  /** await 后确认写响应仍属于当前目标（切 Bot/chat/卸载会推进 targetSeq）。 */
  function globalWriteCurrent(handle: { targetGen: number; targetApp: string }): boolean {
    return handle.targetGen === targetSeqRef.current && handle.targetApp === appId;
  }

  /** 写成功落地后推进读版本，使任何先于写发起的旧 GET 不得回写。 */
  function invalidateStaleGlobalReads(): void {
    readSeqRef.current++;
  }

  async function retryGlobalGrants(): Promise<void> {
    if (!appId) return;
    const targetGen = targetSeqRef.current;
    const readGen = ++readSeqRef.current;
    const targetApp = appId;
    const result = await loadGlobalGranted(targetApp);
    // 目标切换或已有更新的读/写代际都丢弃本响应。
    if (targetGen !== targetSeqRef.current || readGen !== readSeqRef.current) return;
    if (result.ok) {
      setGlobalGranted(result.ids);
      setGlobalLoadError(null);
    } else if (result.status === 404) {
      setGlobalLoadError('daemon');
    } else {
      setGlobalLoadError('failed');
    }
  }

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

  async function grantSelected(): Promise<void> {
    if (disabled || busy) return;
    const ids = [...selected];
    if (ids.length === 0) return;
    if (ids.length > MAX_SUBJECTS) {
      toast(tr('grantAdmin.tooMany'), { kind: 'warning' });
      return;
    }
    setBusy(true);
    try {
      if (scopeOption === 'global') {
        const write = beginGlobalWrite();
        if (!write) return;
        const r = await fetch(`/api/bots/${encodeURIComponent(appId)}/grants/global`, {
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
        // 慢写返回时若已切 Bot/chat，整笔结果（含 partial 刷新）都不得落地。
        if (!globalWriteCurrent(write)) return;
        if (r.ok && body.ok) {
          const subjectIds = (body.subjects ?? []).map((s: any) => String(s.subjectOpenId));
          setGlobalGranted(cur => new Set([...cur, ...subjectIds]));
          setSelected(new Set());
          // 写已落地：推进读版本，作废先于本写发起、可能返回旧快照的 GET。
          invalidateStaleGlobalReads();
          toast(tr('grantAdmin.grantGlobalOk', { count: subjectIds.length || ids.length }), { kind: 'success' });
          return;
        }
        // 批量部分成功：partial 里是已持久化的主体。应用标记、取消其勾选并刷新权威名单，
        // 失败主体保持选中，避免管理员误以为整批失败而重复授权。
        const partialIds: string[] = Array.isArray(body.partial)
          ? body.partial.map((s: any) => String(s.subjectOpenId ?? ''))
          : [];
        if (partialIds.length > 0) {
          setGlobalGranted(cur => new Set([...cur, ...partialIds]));
          unselect(partialIds);
          void retryGlobalGrants();
          toast(tr('globalGrants.partialSuccess', { count: partialIds.length }), { kind: 'warning' });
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
        if (body.error === 'anchor_required') {
          toast(tr('grantAdmin.anchorRequired'), { kind: 'warning' });
          return;
        }
        if (body.error === 'would_open_bot') {
          toast(tr('grantAdmin.wouldOpenBot'), { kind: 'warning' });
          return;
        }
        if (r.status === 404) {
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
      if (r.ok && body.ok) {
        const subjectIds = (body.subjects ?? []).map((s: any) => String(s.subjectOpenId));
        setGranted(cur => new Set([...cur, ...subjectIds]));
        setSelected(new Set());
        toast(tr('grantAdmin.grantOk', { count: subjectIds.length || ids.length }), { kind: 'success' });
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
      toast(`Network error: ${err instanceof Error ? err.message : String(err)}`, { kind: 'error' });
    } finally {
      setBusy(false);
    }
  }

  async function revokeRowGlobal(openId: string): Promise<void> {
    if (disabled || busy) return;
    setBusy(true);
    const write = beginGlobalWrite();
    try {
      const r = await fetch(`/api/bots/${encodeURIComponent(appId)}/grants/global`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          operation: 'revoke',
          receiverLarkAppId: appId,
          subjectOpenIds: [openId],
        }),
      });
      const body = await r.json().catch(() => ({}));
      if (!write || !globalWriteCurrent(write)) return;
      if (r.ok && body.ok) {
        setGlobalGranted(cur => {
          const next = new Set(cur);
          next.delete(openId);
          return next;
        });
        invalidateStaleGlobalReads();
        toast(tr('grantAdmin.revokeGlobalOk'), { kind: 'success' });
      } else if (body.error === 'would_open_bot') {
        toast(tr('grantAdmin.wouldOpenBot'), { kind: 'warning' });
      } else {
        toast(`${tr('grantAdmin.revokeGlobalFailed')}: ${body.error ?? r.status}`, { kind: 'error' });
      }
    } catch (err) {
      toast(`Network error: ${err instanceof Error ? err.message : String(err)}`, { kind: 'error' });
    } finally {
      setBusy(false);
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

        {globalLoadError === 'failed' ? (
          <p className="hint-warn" data-global-load-error>
            {tr('globalGrants.loadFailed')}
            {' '}
            <button type="button" className="btn-link" data-action="global-retry" onClick={() => void retryGlobalGrants()}>
              {tr('globalGrants.retry')}
            </button>
          </p>
        ) : globalLoadError === 'daemon' ? (
          <p className="hint-warn" data-global-load-daemon>{tr('grantAdmin.globalDaemonTooOld')}</p>
        ) : null}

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
                  globalGranted={globalGranted.has(member.openId)}
                  blocked={blockedSet.has(member.openId)}
                  disabled={disabled || busy}
                  tr={tr}
                  onToggle={toggleMember}
                  onSetBlocked={setRowBlocked}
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
  globalGranted: boolean;
  blocked: boolean;
  disabled: boolean;
  tr: Tr;
  onToggle(openId: string, checked: boolean): void;
  onSetBlocked(openId: string, block: boolean): void;
  onRevokeGlobal(openId: string): void;
}) {
  const { member, tr } = props;
  const isSelf = member.self === true;
  // 群管理抽屉把 .checkbox-row 里的原生复选框隐藏且不接收点击（整颗胶囊才是点击
  // 目标），所以这一行必须是 <label>，点胶囊才会勾选；行内的封禁按钮属于交互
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
        {props.blocked ? <small className="hint-warn-inline"> · {tr('blocked.rowBlockedTag')}</small> : null}
      </span>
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
// batch accordingly and merge the active ids.
async function readbackGranted(
  appId: string,
  chatId: string,
  members: GroupMemberDisplay[],
): Promise<Set<string>> {
  const ids = members.map(member => member.openId);
  const active = new Set<string>();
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
      if (subject?.chatGrantActive === true) active.add(String(subject.subjectOpenId));
    }
  }
  return active;
}

type GlobalLoadResult =
  | { ok: true; ids: Set<string> }
  | { ok: false; status: number };

async function loadGlobalGranted(appId: string): Promise<GlobalLoadResult> {
  try {
    const r = await fetch(`/api/bots/${encodeURIComponent(appId)}/grants/global`, { method: 'GET' });
    if (r.status === 404) return { ok: false, status: 404 };
    if (!r.ok) return { ok: false, status: r.status };
    const body = await r.json().catch(() => ({}));
    if (!body?.ok || !Array.isArray(body.items)) return { ok: false, status: r.status };
    return {
      ok: true,
      ids: new Set(
        body.items
          .map((item: any) => (typeof item?.openId === 'string' ? item.openId : ''))
          .filter(Boolean),
      ),
    };
  } catch {
    return { ok: false, status: 0 };
  }
}
