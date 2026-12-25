import { useEffect, useRef, useState } from 'react';
import { GRANT_DURATION_OPTIONS } from '../../services/grant-policy.js';
import type { GlobalTalkGrantItem } from '../../services/global-talk-grant.js';
import { sendJson } from './dashboard-api.js';
import {
  globalGrantCommittedSubjects,
  globalGrantPartialSuccesses,
  isGlobalGrantEndpointMissing,
  mergeGlobalGrantPartial,
  parseGlobalGrantItems,
} from './global-grants-ui.js';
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
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [quotaOption, setQuotaOption] = useState<string>('unlimited');
  const [durationOption, setDurationOption] = useState<string>('permanent');
  const [busy, setBusy] = useState(false);
  const [active, setActive] = useState(false);
  const seqRef = useRef(0);
  const itemsAppIdRef = useRef(larkAppId);
  const writeSeqRef = useRef(0);
  const currentAppIdRef = useRef(larkAppId);
  currentAppIdRef.current = larkAppId;

  function writeIsCurrent(generation: number, appId: string): boolean {
    return generation === writeSeqRef.current && appId === currentAppIdRef.current;
  }

  async function refresh(seq: number): Promise<boolean> {
    try {
      const res = await sendJson('GET', `/api/bots/${encodeURIComponent(larkAppId)}/grants/global`);
      if (seq !== seqRef.current) return false;
      const items = parseGlobalGrantItems(res.body);
      if (res.ok && items !== undefined) {
        setItems(items);
        setLoadError(null);
        return true;
      }
      const unsupported = isGlobalGrantEndpointMissing(res.status, res.body);
      const message = unsupported
        ? tr('grantAdmin.globalDaemonTooOld')
        : `${tr('globalGrants.loadFailed')}: ${res.body?.error ?? (res.ok ? 'invalid_response' : res.status)}`;
      // Unknown is not empty: preserve the last known rows and their revoke UI.
      setLoadError(message);
      toast(message, { kind: unsupported ? 'warning' : 'error' });
      return false;
    } catch (err) {
      if (seq !== seqRef.current) return false;
      const message = `Network error: ${err instanceof Error ? err.message : String(err)}`;
      setLoadError(message);
      toast(message, { kind: 'error' });
      return false;
    }
  }

  useEffect(() => {
    if (!active) {
      setBusy(false);
      return;
    }
    if (itemsAppIdRef.current !== larkAppId) {
      itemsAppIdRef.current = larkAppId;
      setItems(null);
      setBusy(false);
    }
    const seq = ++seqRef.current;
    setLoadError(null);
    void refresh(seq);
    return () => {
      seqRef.current++;
      writeSeqRef.current++;
    };
  }, [active, larkAppId]);

  function retryLoad(): void {
    setLoadError(null);
    void refresh(++seqRef.current);
  }

  async function submitGrant(): Promise<void> {
    if (busy) return;
    const parts = [...new Set(draft.split(/[,\s]+/).map(s => s.trim()).filter(Boolean))];
    if (parts.length === 0) return;
    const invalid = parts.filter(id => !OPEN_ID_RE.test(id));
    if (invalid.length > 0) {
      toast(tr('globalGrants.invalidOpenIds', { ids: invalid.slice(0, 3).join(', ') }), { kind: 'warning' });
      return;
    }
    const writeGeneration = ++writeSeqRef.current;
    const writeAppId = larkAppId;
    setBusy(true);
    try {
      const res = await sendJson(
        'POST',
        `/api/bots/${encodeURIComponent(writeAppId)}/grants/global`,
        {
          operation: 'grant',
          receiverLarkAppId: writeAppId,
          subjectOpenIds: parts,
          quota: quotaOption,
          durationMs: durationOption,
        },
      );
      if (!writeIsCurrent(writeGeneration, writeAppId)) return;
      if (res.ok && res.body?.ok) {
        const committed = globalGrantCommittedSubjects(res.body, new Set(parts));
        if (committed.length > 0) setItems(cur => mergeGlobalGrantPartial(cur ?? [], committed));
        setDraft('');
        // Readback reconciles in the background; it must not hold busy or suppress feedback.
        void refresh(++seqRef.current);
        toast(tr('grantAdmin.grantGlobalOk', { count: parts.length }), { kind: 'success' });
      } else {
        const partial = globalGrantPartialSuccesses(res.body, new Set(parts));
        if (partial.length > 0) {
          const succeeded = new Set(partial.map(row => row.subjectOpenId));
          // Never offer an already-committed subject for a silent quota/expiry retry.
          setDraft(cur => cur.split(/[,\s]+/).map(s => s.trim())
            .filter(id => id && !succeeded.has(id)).join('\n'));
          setItems(cur => mergeGlobalGrantPartial(cur ?? [], partial));
        }
        // Even without partial, the write may have committed before a thrown/network error.
        void refresh(++seqRef.current);
        if (partial.length > 0) {
          toast(tr('grantAdmin.grantGlobalPartial', {
            succeeded: partial.length,
            remaining: parts.length - partial.length,
          }), { kind: 'warning' });
        } else if (res.body?.error === 'receiver_cannot_be_subject') {
          toast(tr('grantAdmin.selfNotGrantable'), { kind: 'warning' });
        } else if (res.body?.error === 'receiver_owner_missing') {
          toast(tr('grantAdmin.receiverOwnerMissing'), { kind: 'warning' });
        } else {
          toast(`${tr('grantAdmin.grantFailed')}: ${res.body?.error ?? res.status}`, { kind: 'error' });
        }
      }
    } catch (err) {
      if (!writeIsCurrent(writeGeneration, writeAppId)) return;
      void refresh(++seqRef.current);
      toast(`Network error: ${err instanceof Error ? err.message : String(err)}`, { kind: 'error' });
    } finally {
      if (writeIsCurrent(writeGeneration, writeAppId)) setBusy(false);
    }
  }

  async function revokeOne(openId: string): Promise<void> {
    if (busy) return;
    const writeGeneration = ++writeSeqRef.current;
    const writeAppId = larkAppId;
    setBusy(true);
    try {
      const res = await sendJson(
        'POST',
        `/api/bots/${encodeURIComponent(writeAppId)}/grants/global`,
        {
          operation: 'revoke',
          receiverLarkAppId: writeAppId,
          subjectOpenIds: [openId],
        },
      );
      if (!writeIsCurrent(writeGeneration, writeAppId)) return;
      if (res.ok && res.body?.ok) {
        setItems(cur => (cur ?? []).filter(item => item.openId !== openId));
        void refresh(++seqRef.current);
        toast(tr('grantAdmin.revokeGlobalOk'), { kind: 'success' });
      } else if (res.body?.error === 'would_open_bot') {
        toast(tr('grantAdmin.wouldOpenBot'), { kind: 'warning' });
      } else {
        toast(`${tr('grantAdmin.revokeGlobalFailed')}: ${res.body?.error ?? res.status}`, { kind: 'error' });
      }
    } catch (err) {
      if (!writeIsCurrent(writeGeneration, writeAppId)) return;
      void refresh(++seqRef.current);
      toast(`Network error: ${err instanceof Error ? err.message : String(err)}`, { kind: 'error' });
    } finally {
      if (writeIsCurrent(writeGeneration, writeAppId)) setBusy(false);
    }
  }

  return (
    <section className="bd-section" data-global-grants-editor>
      <details data-global-grants-toggle onToggle={ev => setActive(ev.currentTarget.open)}>
        <summary><h3 className="bd-section-title">{tr('globalGrants.sectionTitle')}</h3></summary>
        <p><small>{tr('globalGrants.sectionHelp')}</small></p>
        {active && loadError ? (
          <p className="hint-warn-inline" role="alert" data-global-grants-error>
            {loadError}{' '}
            <button type="button" disabled={busy} onClick={retryLoad}>{tr('grantAdmin.retryLoad')}</button>
          </p>
        ) : null}
        {active && items === null && !loadError ? (
          <p className="empty">{tr('globalGrants.loading')}</p>
        ) : active && items !== null ? (
          <>
            {items.length === 0 ? <p className="empty">{tr('globalGrants.empty')}</p> : (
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
