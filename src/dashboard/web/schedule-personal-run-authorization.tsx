import { useEffect, useId, useRef, useState } from 'react';
import type { SchedulePersonalRunAuthorizationView } from '../../core/schedule-personal-run-authorization.js';
import type { createDashboardTranslator } from './i18n.js';
import { requestJson, DashboardRequestError } from './dashboard-api.js';
import { controlCsrfHeaders } from './control-csrf.js';
import { ModalDialog } from './modal-dialog.js';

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

export function SchedulePersonalRunAuthorizationDialog(props: {
  open: boolean;
  schedule: AuthorizationTask;
  tr: ReturnType<typeof createDashboardTranslator>;
  onClose(): void;
  onConfirmed?(): void;
}) {
  const { open, schedule, tr } = props;
  const titleId = useId();
  const url = `/api/bots/${encodeURIComponent(schedule.larkAppId ?? '')}/schedules/${encodeURIComponent(schedule.id)}/personal-run-authorization`;
  const [authorization, setAuthorization] = useState<SchedulePersonalRunAuthorizationView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [, renderPending] = useState(0);
  const epoch = useRef(0);
  const pending = useRef(new Set<string>());
  const latest = useRef({ open, url, onConfirmed: props.onConfirmed });
  latest.current = { open, url, onConfirmed: props.onConfirmed };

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
  }, [open, url, schedule.personalRunAuthorizationTaskKey, refresh, tr]);

  const stale = Boolean(authorization && authorization.taskKey !== schedule.personalRunAuthorizationTaskKey);
  const busy = pending.current.has(url);
  async function change(enabled: boolean) {
    if (!authorization || loading || pending.current.has(url) || (enabled && (stale || !authorization.canEnable))
      || (!enabled && !authorization.canDisable)) return;
    const generation = epoch.current;
    pending.current.add(url); renderPending(n => n + 1); setError(null);
    try {
      const value = authorizationResponse(await requestJson(url, { method: 'PUT', headers: controlCsrfHeaders(),
        body: JSON.stringify({ enabled, taskKey: authorization.taskKey, revision: authorization.revision }) }));
      if (epoch.current === generation) setAuthorization(value);
      latest.current.onConfirmed?.();
      // Re-read after revocation to resolve the logged-in person's ability to
      // grant again; a host manager can revoke without a human actor lookup.
      if (!enabled && latest.current.open && latest.current.url === url) setRefresh(n => n + 1);
    } catch (cause) {
      const rejected = cause instanceof DashboardRequestError && cause.status >= 400 && cause.status < 500;
      if (epoch.current === generation) {
        setAuthorization(null);
        setError(tr(rejected ? 'schedules.personalAuth.rejected' : 'schedules.personalAuth.uncertain'));
      }
      // An interrupted response may follow a committed write. Reconcile by
      // reading; never retry consent automatically.
      if (latest.current.open && latest.current.url === url) setRefresh(n => n + 1);
    } finally {
      pending.current.delete(url); renderPending(n => n + 1);
      if (epoch.current !== generation && latest.current.open && latest.current.url === url) setRefresh(n => n + 1);
    }
  }

  return <ModalDialog open={open} onRequestClose={props.onClose}
    className="schedule-personal-auth-dialog" aria-labelledby={titleId}>
    <div className="schedule-personal-auth-content">
      <h2 id={titleId}>{tr('schedules.personalAuth.title')}</h2>
      <strong className="schedule-personal-auth-name">{schedule.name || schedule.id}</strong>
      <p className="schedule-personal-auth-prompt">{schedule.prompt}</p>
      <p>{tr('schedules.personalAuth.help')}</p>
      <p>{tr('schedules.personalAuth.loginHelp')}</p>
      <p>{tr('schedules.personalAuth.editHelp')}</p>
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
          : <button type="button" data-action="personal-auth-enable" disabled={loading || busy || stale || !authorization?.canEnable} onClick={() => void change(true)}>{tr('schedules.personalAuth.enable')}</button>}
        <button type="button" data-action="personal-auth-close" onClick={props.onClose}>{tr('schedules.personalAuth.close')}</button>
      </div>
    </div>
  </ModalDialog>;
}
