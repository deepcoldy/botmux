import { useEffect, useRef, useState } from 'react';
import { GRANT_DURATION_OPTIONS } from '../../services/grant-policy.js';
import type { GlobalTalkGrantItem } from '../../services/global-talk-grant.js';
import { sendJson } from './dashboard-api.js';
import { toast } from './toast.js';

type Tr = (key: string, values?: Record<string, string | number>) => string;

const QUOTA_OPTIONS = ['unlimited', '1', '3', '5', '10', '20', '50', '100', '1000'] as const;
const DURATION_LABEL_KEYS = [
  'grantAdmin.duration1h',
  'grantAdmin.duration8h',
  'grantAdmin.duration24h',
  'grantAdmin.duration7d',
] as const;

const OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{1,128}$/;

function formatQuotaSummary(item: GlobalTalkGrantItem, tr: Tr): string {
  if (!item.quota) return tr('grantAdmin.unlimited');
  return tr('globalGrants.quotaUsed', { used: item.quota.used, limit: item.quota.limit });
}

function formatExpirySummary(item: GlobalTalkGrantItem, tr: Tr): string {
  if (typeof item.expiresAt !== 'number') return tr('grantAdmin.permanent');
  return tr('globalGrants.expiresAt', { time: new Date(item.expiresAt).toLocaleString() });
}

/**
 * Bot 默认配置 · 安全页：全局对话授权（globalGrants，talk-only）管理。
 *
 * 与群成员抽屉的「全局（所有群）」共用 `/api/bots/:appId/grants/global`；
 * 仅管理对话权，绝不触碰 allowedUsers（管理/操作权）。
 */
export function GlobalGrantsEditor(props: {
  larkAppId: string;
  tr: Tr;
}) {
  const { larkAppId, tr } = props;
  const [items, setItems] = useState<GlobalTalkGrantItem[] | null>(null);
  // null = 无错误；'stale-daemon' = 旧 daemon 无此接口（按空名单兼容）；其它 = 可重试故障。
  const [loadError, setLoadError] = useState<null | 'daemon' | 'failed'>(null);
  const [draft, setDraft] = useState('');
  const [quotaOption, setQuotaOption] = useState<string>('unlimited');
  const [durationOption, setDurationOption] = useState<string>('permanent');
  const [busy, setBusy] = useState(false);
  const [active, setActive] = useState(false);
  const seqRef = useRef(0);

  async function refresh(seq: number): Promise<boolean> {
    try {
      const res = await sendJson('GET', `/api/bots/${encodeURIComponent(larkAppId)}/grants/global`);
      if (seq !== seqRef.current) return false;
      if (res.ok && Array.isArray(res.body?.items)) {
        setItems(res.body.items as GlobalTalkGrantItem[]);
        setLoadError(null);
        return true;
      }
      // 404 = 旧 daemon 没有该路由：兼容为空名单，不报错；其它状态保留未知态并给重试。
      if (res.status === 404) {
        setItems([]);
        setLoadError('daemon');
        return true;
      }
      setLoadError('failed');
      toast(`${tr('globalGrants.loadFailed')}: ${res.body?.error ?? res.status}`, { kind: 'error' });
      return false;
    } catch (err) {
      if (seq !== seqRef.current) return false;
      setLoadError('failed');
      toast(`Network error: ${err instanceof Error ? err.message : String(err)}`, { kind: 'error' });
      return false;
    }
  }

  function retryLoad(): void {
    const seq = ++seqRef.current;
    setItems(null);
    setLoadError(null);
    void refresh(seq);
  }

  useEffect(() => {
    if (!active) return;
    const seq = ++seqRef.current;
    setItems(null);
    setLoadError(null);
    void refresh(seq);
    return () => { seqRef.current++; };
  }, [active, larkAppId]);

  async function submitGrant(): Promise<void> {
    if (busy) return;
    const parts = [...new Set(draft.split(/[,\s]+/).map(s => s.trim()).filter(Boolean))];
    if (parts.length === 0) return;
    const invalid = parts.filter(id => !OPEN_ID_RE.test(id));
    if (invalid.length > 0) {
      toast(tr('globalGrants.invalidOpenIds', { ids: invalid.slice(0, 3).join(', ') }), { kind: 'warning' });
      return;
    }
    setBusy(true);
    try {
      const res = await sendJson(
        'POST',
        `/api/bots/${encodeURIComponent(larkAppId)}/grants/global`,
        {
          operation: 'grant',
          receiverLarkAppId: larkAppId,
          subjectOpenIds: parts,
          quota: quotaOption,
          durationMs: durationOption,
        },
      );
      const partial: string[] = !res.ok && Array.isArray(res.body?.partial)
        ? res.body.partial.map((s: { subjectOpenId?: unknown }) => String(s.subjectOpenId ?? ''))
        : [];
      if (res.ok && res.body?.ok) {
        setDraft('');
        const seq = ++seqRef.current;
        await refresh(seq);
        toast(tr('grantAdmin.grantGlobalOk', { count: parts.length }), { kind: 'success' });
      } else if (partial.length > 0) {
        // 部分主体已持久化：清空输入并刷新权威名单，明确告知部分成功（避免管理员误以为全失败而重复授权）。
        setDraft('');
        const seq = ++seqRef.current;
        await refresh(seq);
        toast(tr('globalGrants.partialSuccess', { count: partial.length }), { kind: 'warning' });
      } else if (res.body?.error === 'receiver_cannot_be_subject') {
        toast(tr('grantAdmin.selfNotGrantable'), { kind: 'warning' });
      } else if (res.body?.error === 'anchor_required') {
        toast(tr('grantAdmin.anchorRequired'), { kind: 'warning' });
      } else if (res.body?.error === 'would_open_bot') {
        toast(tr('grantAdmin.wouldOpenBot'), { kind: 'warning' });
      } else {
        toast(`${tr('grantAdmin.grantFailed')}: ${res.body?.error ?? res.status}`, { kind: 'error' });
      }
    } catch (err) {
      toast(`Network error: ${err instanceof Error ? err.message : String(err)}`, { kind: 'error' });
    } finally {
      setBusy(false);
    }
  }

  async function revokeOne(openId: string): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      const res = await sendJson(
        'POST',
        `/api/bots/${encodeURIComponent(larkAppId)}/grants/global`,
        {
          operation: 'revoke',
          receiverLarkAppId: larkAppId,
          subjectOpenIds: [openId],
        },
      );
      if (res.ok && res.body?.ok) {
        setItems(cur => (cur ?? []).filter(item => item.openId !== openId));
        toast(tr('grantAdmin.revokeGlobalOk'), { kind: 'success' });
      } else if (res.body?.error === 'would_open_bot') {
        toast(tr('grantAdmin.wouldOpenBot'), { kind: 'warning' });
      } else {
        toast(`${tr('grantAdmin.revokeGlobalFailed')}: ${res.body?.error ?? res.status}`, { kind: 'error' });
      }
    } catch (err) {
      toast(`Network error: ${err instanceof Error ? err.message : String(err)}`, { kind: 'error' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="bd-section" data-global-grants-editor>
      <details data-global-grants-toggle onToggle={ev => setActive(ev.currentTarget.open)}>
        <summary><h3 className="bd-section-title">{tr('globalGrants.sectionTitle')}</h3></summary>
        <p><small>{tr('globalGrants.sectionHelp')}</small></p>
        {active && items === null && loadError === 'failed' ? (
          <div className="hint-warn" data-global-grants-load-error>
            <p>{tr('globalGrants.loadFailed')}</p>
            <button type="button" data-action="global-grants-retry" onClick={retryLoad}>
              {tr('globalGrants.retry')}
            </button>
          </div>
        ) : active && items === null ? (
          <p className="empty">{tr('globalGrants.loading')}</p>
        ) : active && items !== null ? (
          <>
            {loadError === 'failed' ? (
              <p className="hint-warn" data-global-grants-stale-warning>
                {tr('globalGrants.loadFailed')}
                {' '}
                <button type="button" className="btn-link" data-action="global-grants-retry" onClick={retryLoad}>
                  {tr('globalGrants.retry')}
                </button>
              </p>
            ) : null}
            {items.length === 0 ? (
              <p className="empty">
                {loadError === 'daemon' ? tr('grantAdmin.globalDaemonTooOld') : tr('globalGrants.empty')}
              </p>
            ) : (
              <ul className="bd-blocked-list" data-global-grants-list>
                {items.map(item => (
                  <li key={item.openId} data-global-grant-entry={item.openId}>
                    <span>
                      <code>{item.openId}</code>
                      {' · '}
                      <small>{formatQuotaSummary(item, tr)} · {formatExpirySummary(item, tr)}</small>
                    </span>
                    <button
                      type="button"
                      data-action="revoke-global-entry"
                      disabled={busy}
                      onClick={() => void revokeOne(item.openId)}
                    >{tr('globalGrants.revoke')}</button>
                  </li>
                ))}
              </ul>
            )}
            <div className="bd-blocked-add">
              <input
                type="text"
                data-action="global-grant-input"
                value={draft}
                disabled={busy}
                placeholder={tr('globalGrants.addPlaceholder')}
                onChange={ev => setDraft(ev.currentTarget.value)}
                onKeyDown={ev => {
                  if (ev.key === 'Enter') {
                    ev.preventDefault();
                    void submitGrant();
                  }
                }}
              />
            </div>
            <div className="g-member-access-controls">
              <label>
                {tr('grantAdmin.quota')}{' '}
                <select
                  data-action="global-quota-select"
                  value={quotaOption}
                  disabled={busy}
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
                  data-action="global-duration-select"
                  value={durationOption}
                  disabled={busy}
                  onChange={ev => setDurationOption(ev.currentTarget.value)}
                >
                  <option value="permanent">{tr('grantAdmin.permanent')}</option>
                  {GRANT_DURATION_OPTIONS.map((ms, index) => (
                    <option key={ms} value={String(ms)}>{tr(DURATION_LABEL_KEYS[index] ?? 'grantAdmin.duration1h')}</option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="primary"
                data-action="grant-global-submit"
                disabled={busy || !draft.trim()}
                onClick={() => void submitGrant()}
              >{tr('globalGrants.addSubmit')}</button>
            </div>
          </>
        ) : null}
      </details>
    </section>
  );
}
