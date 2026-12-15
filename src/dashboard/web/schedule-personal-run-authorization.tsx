import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import type { SchedulePersonalRunAuthorizationView } from '../../core/schedule-personal-run-authorization.js';
import type { createDashboardTranslator } from './i18n.js';
import { requestJson, DashboardRequestError } from './dashboard-api.js';
import { controlCsrfHeaders } from './control-csrf.js';

interface AuthorizationTask {
  id: string;
  larkAppId?: string;
  name?: string;
  prompt?: string;
  personalRunAuthorizationTaskKey?: string;
}
function authorizationResponse(body: any): SchedulePersonalRunAuthorizationView {
  const value = body?.authorization;
  if (body?.ok !== true || !value || typeof value.enabled !== 'boolean'
    || typeof value.taskKey !== 'string' || !(value.revision === null || typeof value.revision === 'string')
    || typeof value.canEnable !== 'boolean' || typeof value.canDisable !== 'boolean') throw new Error('invalid_authorization_response');
  return value;
}

// An accepted request survives the editor being closed and remounted. Keep
// its pending state outside the form, and reconcile every mounted view when
// it settles, including a view opened while the response was in flight.
const idleRequest = { pending: false, revision: 0 };
const requests = new Map<string, typeof idleRequest>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function authorizationUrl(schedule: Pick<AuthorizationTask, 'id' | 'larkAppId'>) {
  return `/api/bots/${encodeURIComponent(schedule.larkAppId ?? '')}/schedules/${encodeURIComponent(schedule.id)}/personal-run-authorization`;
}
function useAuthorizationRequest(schedule: Pick<AuthorizationTask, 'id' | 'larkAppId'> | null) {
  const url = schedule ? authorizationUrl(schedule) : '';
  return useSyncExternalStore(subscribe, () => requests.get(url) ?? idleRequest);
}
function setRequestPending(url: string, pending: boolean) {
  const previous = requests.get(url) ?? idleRequest;
  requests.set(url, { pending, revision: previous.revision + (pending ? 0 : 1) });
  for (const listener of listeners) listener();
}
export function useSchedulePersonalRunAuthorizationPending(schedule: Pick<AuthorizationTask, 'id' | 'larkAppId'> | null) {
  return useAuthorizationRequest(schedule).pending;
}

export function SchedulePersonalRunAuthorizationPanel(props: {
  open: boolean;
  schedule: AuthorizationTask;
  mode?: 'mixed' | 'revoke-only';
  unsavedChanges?: boolean;
  saving?: boolean;
  tr: ReturnType<typeof createDashboardTranslator>;
}) {
  const { open, schedule, tr } = props;
  const titleId = useId();
  const url = authorizationUrl(schedule);
  const request = useAuthorizationRequest(schedule);
  const [authorization, setAuthorization] = useState<SchedulePersonalRunAuthorizationView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const epoch = useRef(0);

  useEffect(() => {
    const generation = ++epoch.current;
    if (!open) return;
    const controller = new AbortController();
    setLoading(true); setError(null); setAuthorization(null);
    // The platform sends POST through its authenticated tunnel. GET can use
    // its direct LAN shortcut, where the person's header cannot be trusted.
    void requestJson(url + '/status', { method: 'POST', body: '{}', headers: controlCsrfHeaders(),
      signal: controller.signal, cache: 'no-store' }).then(body => {
      const value = authorizationResponse(body);
      if (epoch.current === generation) setAuthorization(value);
    }).catch(() => {
      if (epoch.current === generation && !controller.signal.aborted) setError(tr('schedules.personalAuth.readFailed'));
    }).finally(() => { if (epoch.current === generation) setLoading(false); });
    return () => { ++epoch.current; controller.abort(); };
  }, [open, url, schedule.personalRunAuthorizationTaskKey, refresh, request.revision, tr]);

  const stale = Boolean(authorization && authorization.taskKey !== schedule.personalRunAuthorizationTaskKey);
  const busy = request.pending || props.saving === true;
  async function change(enabled: boolean) {
    if (!open || !authorization || loading || props.saving || requests.get(url)?.pending
      || (enabled && (props.mode === 'revoke-only' || props.unsavedChanges || stale || !authorization.canEnable))
      || (!enabled && !authorization.canDisable)) return;
    const generation = epoch.current;
    setRequestPending(url, true); setError(null);
    try {
      const value = authorizationResponse(await requestJson(url, { method: 'PUT', headers: controlCsrfHeaders(),
        body: JSON.stringify({ enabled, taskKey: authorization.taskKey, revision: authorization.revision }) }));
      if (epoch.current === generation) setAuthorization(value);
    } catch (cause) {
      const rejected = cause instanceof DashboardRequestError && cause.status >= 400 && cause.status < 500;
      if (epoch.current === generation) {
        setAuthorization(null);
        setError(tr(rejected ? 'schedules.personalAuth.rejected' : 'schedules.personalAuth.uncertain'));
      }
    } finally {
      // Every settled request triggers a status query, including a lost
      // response after commit. Never retry consent automatically.
      setRequestPending(url, false);
    }
  }

  return <section className="schedule-personal-auth-panel" aria-labelledby={titleId}>
      <h3 id={titleId}>{tr('schedules.personalAuth.identityTitle')}</h3>
      {props.mode === 'revoke-only' ? <p>{tr('schedules.personalAuth.revokeOnlyHelp')}</p> : <>
        <p>{tr('schedules.personalAuth.help')}</p>
        <p>{tr('schedules.personalAuth.loginHelp')}</p>
        <p>{tr('schedules.personalAuth.editHelp')}</p>
        {props.unsavedChanges && <p role="note">{tr('schedules.personalAuth.saveFirst')}</p>}
      </>}
      <p role="status" aria-live="polite" data-auth-enabled={authorization ? String(authorization.enabled) : undefined}>
        {loading ? tr('schedules.personalAuth.loading') : authorization
          ? tr(authorization.enabled ? 'schedules.personalAuth.enabled' : 'schedules.personalAuth.disabled') : ''}
      </p>
      {stale && <p role="alert">{tr('schedules.personalAuth.stale')}</p>}
      {authorization?.reason && !stale && <p>{tr(`schedules.personalAuth.reason.${authorization.reason}`)}</p>}
      {error && <p role="alert">{error}</p>}
      <div className="schedule-personal-auth-actions">
        <button type="button" data-action="personal-auth-refresh" disabled={loading || busy} onClick={() => setRefresh(n => n + 1)}>{tr('schedules.personalAuth.refresh')}</button>
        {authorization?.enabled
          ? <button type="button" data-action="personal-auth-revoke" disabled={loading || busy || !authorization.canDisable} onClick={() => void change(false)}>{tr('schedules.personalAuth.revoke')}</button>
          : props.mode !== 'revoke-only' && <button type="button" data-action="personal-auth-enable"
              disabled={loading || busy || props.unsavedChanges || stale || !authorization?.canEnable}
              onClick={() => void change(true)}>{tr('schedules.personalAuth.enable')}</button>}
      </div>
  </section>;
}
