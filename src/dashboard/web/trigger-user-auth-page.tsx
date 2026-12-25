import { useCallback, useEffect, useRef, useState } from 'react';
import { useT } from './react-hooks.js';
import { mountReactPage, type PageDisposer } from './react-mount.js';
import { requestJson, DashboardRequestError } from './dashboard-api.js';
import { controlCsrfHeaders } from './control-csrf.js';
import { confirm } from './confirm-modal.js';
import { hashQueryParam, setHashQueryParam } from './dashboard-routes.js';
import type { AuthorizationRoster, AuthorizationRosterUser } from '../../services/trigger-user-auth-users.js';
import type { TriggerUserToolStatus } from '../../services/trigger-user-auth-status.js';
import type { RevokePlatformAuthorizationResult } from '../../services/platform-authorization-users.js';
import type { RevokeTriggerUserAuthResult } from '../../services/revoke-trigger-user-auth.js';

interface BotOption { larkAppId: string; botName?: string }
type RosterResponse = AuthorizationRoster & { ok: true; platformCredentialsUrl?: string };
type Notice = { kind: 'success' | 'warning' | 'error'; text: string } | null;

export function matchesAuthStatusFilter(user: AuthorizationRosterUser, filter: string): boolean {
  if (filter === 'all') return true;
  if (user.tools.bytedcli.state === filter || user.tools['lark-cli'].state === filter) return true;
  return user.coverage === 'local-stores' && user.tools['user-token'].state === filter;
}

function AuthState({ tool }: { tool: TriggerUserToolStatus }) {
  const tr = useT();
  const recorded = tool.state === 'authorized' && tool.basis === 'file-present';
  const expiry = tool.expiresAt || tool.refreshExpiresAt;
  return <div className="auth-person-state">
    <span className={`auth-state is-${tool.state}`}>{tr(recorded ? 'authUsers.recorded' : `authUsers.state.${tool.state}`)}</span>
    {tool.consentBasis ? <small>{tr(`authUsers.consent.${tool.consentBasis}`)}</small> : null}
    {tool.authorizedAt ? <small>{tr('authUsers.authorizedAt', { time: new Date(tool.authorizedAt).toLocaleString() })}</small> : null}
    {tool.lastUsedAt ? <small>{tr('authUsers.lastUsedAt', { time: new Date(tool.lastUsedAt).toLocaleString() })}</small> : null}
    {expiry ? <small>{tr('authUsers.expires', { time: Number.isNaN(Date.parse(expiry)) ? expiry : new Date(expiry).toLocaleString() })}</small> : null}
  </div>;
}

export function TriggerUserAuthPage() {
  const tr = useT();
  const [bots, setBots] = useState<BotOption[]>([]);
  const [appId, setAppId] = useState('');
  const [roster, setRoster] = useState<RosterResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [writing, setWriting] = useState(false);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [limit, setLimit] = useState(25);
  const alive = useRef(true), scope = useRef(0), readSerial = useRef(0);
  const activeApp = useRef(''), operation = useRef(false);
  const readAbort = useRef<AbortController | null>(null), confirmationAbort = useRef<AbortController | null>(null);

  const load = useCallback(async (target: string): Promise<RosterResponse | null> => {
    const serial = ++readSerial.current, currentScope = scope.current;
    readAbort.current?.abort();
    const controller = new AbortController(); readAbort.current = controller;
    setLoading(true); setError(null);
    try {
      const result = await requestJson<RosterResponse>(`/api/bots/${encodeURIComponent(target)}/trigger-user-auth/users`, {
        signal: controller.signal, cache: 'no-store',
      });
      if (!result.ok || !['local-stores', 'platform-authorizations'].includes(result.coverage) || !Array.isArray(result.users) || !result.summary) throw new Error('invalid_roster');
      if (!alive.current || serial !== readSerial.current || currentScope !== scope.current) return null;
      setRoster(result); return result;
    } catch (error) {
      if (alive.current && serial === readSerial.current && currentScope === scope.current) setError(error instanceof DashboardRequestError ? String(error.body?.error || 'authorization_inventory_unavailable') : 'authorization_inventory_unavailable');
      return null;
    } finally {
      if (alive.current && serial === readSerial.current && currentScope === scope.current) setLoading(false);
    }
  }, []);

  function selectBot(target: string) {
    scope.current++; activeApp.current = target;
    confirmationAbort.current?.abort(); readAbort.current?.abort();
    setAppId(target); setRoster(null); setNotice(null); setQuery(''); setFilter('all'); setLimit(25);
    void load(target);
    setHashQueryParam('bot', target);
  }

  useEffect(() => {
    alive.current = true;
    void requestJson<{ bots: BotOption[] }>('/api/bots').then(result => {
      if (!alive.current) return;
      const choices = (Array.isArray(result.bots) ? result.bots : []).filter(bot => /^cli_[A-Za-z0-9_-]+$/.test(bot.larkAppId));
      setBots(choices);
      const preferred = hashQueryParam('bot');
      const first = choices.find(bot => bot.larkAppId === preferred) ?? choices[0];
      if (first) selectBot(first.larkAppId); else setLoading(false);
    }).catch(() => { if (alive.current) { setError('authorization_inventory_unavailable'); setLoading(false); } });
    return () => { alive.current = false; scope.current++; readAbort.current?.abort(); confirmationAbort.current?.abort(); };
  }, []);

  async function revoke(user: AuthorizationRosterUser) {
    if (operation.current) return;
    operation.current = true;
    const target = activeApp.current, currentScope = scope.current;
    const controller = new AbortController(); confirmationAbort.current = controller;
    const platform = user.coverage === 'platform-authorizations';
    const id = platform ? user.unionId : user.openId;
    setBusy(id); setNotice(null);
    try {
      const accepted = await confirm({
        title: tr('authUsers.revokeTitle'), danger: true, confirmLabel: tr('authUsers.revoke'), signal: controller.signal,
        message: tr(platform ? 'authUsers.platformRevokeConfirm' : 'authUsers.revokeConfirm', {
          user: user.userName || id, openId: id,
          bot: bots.find(bot => bot.larkAppId === target)?.botName || target,
        }),
      });
      // The confirmation belongs to its original Bot and person even if the
      // selection changed, the dialog was delayed, or the page was unmounted.
      if (!accepted || !alive.current || scope.current !== currentScope || activeApp.current !== target) return;
      setWriting(true);
      ++readSerial.current; readAbort.current?.abort();
      const result = await requestJson<RevokeTriggerUserAuthResult | RevokePlatformAuthorizationResult>(`/api/bots/${encodeURIComponent(target)}/trigger-user-auth/users/${encodeURIComponent(id)}`, {
        method: 'DELETE', headers: controlCsrfHeaders(),
      });
      if (!result.ok) throw new Error('invalid_revoke_result');
      if (platform ? !('unionId' in result && result.unionId === id && result.scope === 'machine' && result.revoked === true)
        : !('openId' in result && result.openId === id && result.removed && result.remoteLogout)) throw new Error('invalid_revoke_result');
      if (!alive.current || scope.current !== currentScope) return;
      const fresh = await load(target);
      if (!alive.current || scope.current !== currentScope) return;
      if (platform && 'unionId' in result) {
        const incomplete = result.cacheInvalidated !== true;
        setNotice({ kind: !fresh || incomplete ? 'warning' : 'success', text: tr(!fresh ? 'authUsers.revokeRefreshFailed'
          : incomplete ? 'authUsers.platformRevokeIncomplete' : 'authUsers.platformRevoked') });
      } else if ('openId' in result && user.coverage === 'local-stores') {
        const cleanupIncomplete = (['bytedcli', 'larkCli', 'userToken'] as const).some(key => user.stores[key] && !result.removed[key]);
        const remoteIncomplete = Object.values(result.remoteLogout).includes('failed');
        setNotice({ kind: !fresh || cleanupIncomplete || remoteIncomplete ? 'warning' : 'success',
          text: tr(!fresh ? 'authUsers.revokeRefreshFailed' : cleanupIncomplete ? 'authUsers.revokeIncomplete'
            : remoteIncomplete ? 'authUsers.revokeRemoteFailed' : 'authUsers.revoked') });
      }
    } catch {
      if (alive.current && scope.current === currentScope) setNotice({ kind: 'error', text: tr('authUsers.revokeFailed') });
    } finally {
      operation.current = false;
      if (alive.current) { setBusy(null); setWriting(false); }
    }
  }

  const filtered = (roster?.users ?? []).filter(user => {
    const matchesName = `${user.userName || ''} ${user.openId || ''} ${'unionId' in user ? user.unionId : ''}`.toLowerCase().includes(query.trim().toLowerCase());
    return matchesName && matchesAuthStatusFilter(user, filter);
  });
  const errorText: Record<string, string> = { platform_authorization_api_unavailable: 'authUsers.platformNotDeployed', platform_machine_unbound: 'authUsers.platformUnbound', platform_machine_authority_rejected: 'authUsers.platformRejected', platform_authorization_changed: 'authUsers.changed' };
  const stats = ['total', 'bytedcliAuthorized', 'bytedcliUnknown', 'larkAuthorized'] as const;
  return <section className="page auth-users-page">
    <header className="auth-users-header"><div><h1>{tr('authUsers.title')}</h1><p>{tr('authUsers.subtitle')}</p></div>
      <button type="button" data-auth-refresh onClick={() => void load(appId)} disabled={!appId || loading || writing}>{tr(loading ? 'authUsers.loading' : 'authUsers.refresh')}</button>
    </header>
    <div className="auth-users-toolbar">
      <label>{tr('authUsers.bot')}<select data-auth-bot-select value={appId} disabled={writing} onChange={event => selectBot(event.target.value)}>
        {bots.map(bot => <option key={bot.larkAppId} value={bot.larkAppId}>{bot.botName || bot.larkAppId}</option>)}
      </select></label>
      <label className="auth-users-search">{tr('authUsers.search')}<input type="search" value={query} placeholder={tr('authUsers.searchPlaceholder')} onChange={event => { setQuery(event.target.value); setLimit(25); }} /></label>
      <label>{tr('authUsers.filter')}<select data-auth-filter value={filter} onChange={event => { setFilter(event.target.value); setLimit(25); }}>
        {['all', 'authorized', 'needs-login', 'unknown', 'revoked'].map(state => <option key={state} value={state}>{tr(state === 'all' ? 'authUsers.all' : `authUsers.state.${state}`)}</option>)}
      </select></label>
    </div>
    {roster ? <div className="auth-users-scope"><p>{tr(roster.coverage === 'platform-authorizations' ? 'authUsers.platformScope' : 'authUsers.scope')}</p><p>{tr(roster.coverage === 'platform-authorizations' ? 'authUsers.platformBasis' : 'authUsers.basis')}</p>
      {roster.platformCredentialsUrl ? <a href={roster.platformCredentialsUrl} target="_blank" rel="noreferrer">{tr('authUsers.platform')}</a> : null}
    </div> : null}
    {notice ? <p role="status" className={`auth-users-notice is-${notice.kind}`} data-auth-notice={notice.kind}>{notice.text}</p> : null}
    {error ? <p role="alert" data-auth-load-error={error} className="auth-users-notice is-error">{tr(errorText[error] || 'authUsers.loadFailed')}</p> : null}
    {roster ? <>
      <div className="auth-users-stats">{stats.map(key => <article key={key}><span>{tr(`authUsers.stat.${key}`)}</span><strong data-auth-stat={key}>{String(roster.summary[key])}</strong></article>)}</div>
      {roster.summary.unattributed > 0 ? <p className="auth-users-unattributed">{tr('authUsers.unattributedNote', { count: roster.summary.unattributed })}</p> : null}
      <div className="auth-users-table-wrap"><table className="auth-users-table"><thead><tr>
        <th>{tr('authUsers.person')}</th><th>bytedcli</th><th>lark-cli</th>{roster.coverage === 'local-stores' ? <th>{tr('authUsers.userToken')}</th> : null}<th>{tr('authUsers.actions')}</th>
      </tr></thead><tbody>{filtered.slice(0, limit).map(user => <tr key={'unionId' in user ? user.unionId : user.openId}>
        <td><strong>{user.userName || tr('authUsers.unnamed')}</strong><code>{'unionId' in user ? user.unionId : user.openId}</code>{user.association === 'unattributed' ? <small>{tr('authUsers.unattributed')}</small> : null}</td>
        <td data-label="bytedcli"><AuthState tool={user.tools.bytedcli} /></td><td data-label="lark-cli"><AuthState tool={user.tools['lark-cli']} /></td>{user.coverage === 'local-stores' ? <td data-label={tr('authUsers.userToken')}><AuthState tool={user.tools['user-token']} /></td> : null}
        <td><button type="button" className="auth-users-revoke" data-revoke-user={'unionId' in user ? user.unionId : user.openId} disabled={busy !== null} onClick={() => revoke(user)}>{tr(busy === ('unionId' in user ? user.unionId : user.openId) ? 'authUsers.revoking' : 'authUsers.revoke')}</button></td>
      </tr>)}</tbody></table></div>
      {filtered.length === 0 ? <p className="auth-users-empty">{tr('authUsers.empty')}</p> : null}
      {filtered.length > limit ? <button type="button" onClick={() => setLimit(value => value + 25)}>{tr('authUsers.showMore')}</button> : null}
    </> : !loading && !error ? <p>{tr('authUsers.noBots')}</p> : null}
  </section>;
}

export function renderTriggerUserAuthPage(root: HTMLElement): PageDisposer {
  return mountReactPage(root, <TriggerUserAuthPage />);
}
