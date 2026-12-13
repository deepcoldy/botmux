import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type {
  DingtalkConfigPatchDto, DingtalkConfigViewDto, DingtalkConnectionDto,
  DingtalkLogsDto, DingtalkLogSource,
} from '../../im/dingtalk/contract/dashboard-dto.js';
import { BotProfileLayout } from './bot-profile-ui.js';
import { confirm } from './confirm-modal.js';
import { Html, LoadingState } from './dashboard-components.js';
import { dingtalkErrorCode, dingtalkStore, type DingtalkStore } from './dingtalk-store.js';
import { setLeaveGuard } from './leave-guard.js';
import { useT } from './react-hooks.js';
import { botAvatarHtml } from './ui.js';

export function dingtalkStatusKey(connection: Pick<DingtalkConnectionDto, 'connection' | 'gateway'>): string {
  return `dingtalk.connection.${connection.gateway === 'unknown' ? 'unknown' : connection.connection}`;
}

export function dingtalkConnectionLabel(
  connection: Pick<DingtalkConnectionDto, 'configuration' | 'label'>,
  tr: (key: string) => string,
): string {
  return connection.configuration === 'invalid' ? tr('dingtalk.invalidLabel') : connection.label;
}

export function dingtalkErrorText(code: string, tr: (key: string) => string): string {
  const key = `dingtalk.error.${code}`;
  const text = tr(key);
  return text === key ? tr('dingtalk.error.dingtalk_request_failed') : text;
}

/** Lifecycle failure reasons are a closed wire enum (DingtalkLifecycleReason
 *  plus CLI parse/spawn fallbacks); translate the stable code instead of
 *  rendering the backend's fixed Chinese sentence in every locale. */
export function dingtalkFailureText(reason: string | undefined, tr: (key: string) => string): string {
  const key = `dingtalk.failure.${reason ?? 'unknown'}`;
  const text = tr(key);
  return text === key ? tr('dingtalk.failure.unknown') : text;
}

/** Whitelisted runtime failure codes from the gateway record; unknown codes
 *  stay visible as diagnostics rather than being silently dropped. */
export function dingtalkRuntimeReasonText(reason: string | undefined, tr: (key: string) => string): string {
  if (!reason) return '';
  const key = `dingtalk.runtimeReason.${reason}`;
  const text = tr(key);
  return text === key ? reason : text;
}

/** Build a strict writable projection, never spread the read DTO back into PATCH. */
export function dingtalkConfigPatch(config: DingtalkConfigViewDto, users: string): DingtalkConfigPatchDto {
  return {
    revision: config.revision, displayName: config.displayName,
    cli: config.cli, backend: config.backend, model: config.model,
    workingDirectory: config.workingDirectory, groupSessionMode: config.groupSessionMode,
    hideLocalAddresses: config.hideLocalAddresses,
    allowedUsers: [...new Set(users.split(/\r?\n/).map(value => value.trim()).filter(Boolean))],
  };
}

export function DingtalkBotDefaultsCard({ connection, client = dingtalkStore }: {
  connection: DingtalkConnectionDto;
  client?: DingtalkStore;
}) {
  const tr = useT();
  const access = useSyncExternalStore(client.subscribe, client.snapshot, client.snapshot);
  const [config, setConfig] = useState<DingtalkConfigViewDto>();
  const [users, setUsers] = useState('');
  const [baseline, setBaseline] = useState<{ config: DingtalkConfigViewDto; users: string }>();
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);
  const sequence = useRef(0);
  const savingRef = useRef(false);
  const reloadConfirmRef = useRef<AbortController | null>(null);
  const [logs, setLogs] = useState<DingtalkLogsDto>();
  const [logSource, setLogSource] = useState<DingtalkLogSource>('gateway');
  const [logLines, setLogLines] = useState(100);
  const [logsBusy, setLogsBusy] = useState(false);
  const [logsError, setLogsError] = useState<string>();
  const logSequence = useRef(0);

  useEffect(() => () => { reloadConfirmRef.current?.abort(); }, []);

  useEffect(() => {
    const seq = ++sequence.current;
    const current = () => seq === sequence.current && client.snapshot().enabled && client.snapshot().epoch === access.epoch;
    setConfig(undefined);
    setUsers('');
    setBaseline(undefined);
    setError(undefined);
    setSaved(false);
    setSaving(false);
    savingRef.current = false;
    setLogs(undefined);
    setLogsError(undefined);
    setLogsBusy(false);
    logSequence.current++;
    if (access.enabled && connection.configuration === 'ready') {
      void client.config(connection.id).then(result => {
        if (!current()) return;
        const initialUsers = result.allowedUsers.join('\n');
        setConfig(result);
        setUsers(initialUsers);
        setBaseline({ config: result, users: initialUsers });
      }).catch(reason => {
        if (current()) setError(dingtalkErrorCode(reason));
      });
    }
    return () => { sequence.current++; logSequence.current++; };
  }, [client, connection.id, connection.configuration, access.enabled, access.epoch, reload]);

  const row = access.connections.find(item => item.id === connection.id) ?? connection;
  const readonly = row.notice === 'sandbox_readonly';
  const dirty = Boolean(
    access.enabled && !readonly && config && baseline && (
      config.displayName !== baseline.config.displayName
      || config.model !== baseline.config.model
      || config.workingDirectory !== baseline.config.workingDirectory
      || config.cli !== baseline.config.cli
      || config.backend !== baseline.config.backend
      || config.groupSessionMode !== baseline.config.groupSessionMode
      || config.hideLocalAddresses !== baseline.config.hideLocalAddresses
      || users !== baseline.users
    ),
  );

  useEffect(() => {
    if (!dirty) return;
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
  }, [dirty, tr]);

  if (!access.enabled) return null;
  const pending = access.pending.has(row.id) || !!row.operation;
  const save = async () => {
    if (!config || savingRef.current || readonly) return;
    const seq = sequence.current;
    const current = () => seq === sequence.current && client.snapshot().enabled && client.snapshot().epoch === access.epoch;
    const patch = dingtalkConfigPatch(config, users);
    if (config.admins.some(id => !patch.allowedUsers!.includes(id))) {
      setError('dingtalk_admins_required');
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setSaved(false);
    setError(undefined);
    try {
      const result = await client.patch(row.id, patch);
      if (!current()) return;
      const savedUsers = result.allowedUsers.join('\n');
      setConfig(result);
      setUsers(savedUsers);
      setBaseline({ config: result, users: savedUsers });
      setSaved(true);
    } catch (reason) {
      if (current()) setError(dingtalkErrorCode(reason));
    } finally {
      if (current()) {
        savingRef.current = false;
        setSaving(false);
      }
    }
  };
  const readLogs = async () => {
    const seq = ++logSequence.current;
    const current = () => seq === logSequence.current && client.snapshot().enabled && client.snapshot().epoch === access.epoch;
    setLogsBusy(true);
    setLogsError(undefined);
    setLogs(undefined);
    try {
      const result = await client.logs(row.id, logSource, logLines);
      if (current()) setLogs(result);
    } catch (reason) {
      if (current()) setLogsError(dingtalkErrorCode(reason));
    } finally {
      if (current()) setLogsBusy(false);
    }
  };
  const update = <K extends keyof DingtalkConfigViewDto>(key: K, value: DingtalkConfigViewDto[K]) => {
    setConfig(current => current ? { ...current, [key]: value } : current);
    setSaved(false);
  };
  const reloadConfig = () => {
    if (!dirty) {
      setReload(value => value + 1);
      return;
    }
    if (reloadConfirmRef.current) return;
    const controller = new AbortController();
    reloadConfirmRef.current = controller;
    void confirm({
      title: tr('workspaceAgents.discardTitle'),
      message: tr('workspaceAgents.discard'),
      confirmLabel: tr('workspaceAgents.discardConfirm'),
      danger: true,
      signal: controller.signal,
    }).then(ok => {
      if (reloadConfirmRef.current === controller) reloadConfirmRef.current = null;
      if (ok && !controller.signal.aborted) setReload(value => value + 1);
    });
  };
  const displayLabel = dingtalkConnectionLabel(row, tr);
  return (
    <BotProfileLayout
      id={`dingtalk:${row.id}`}
      avatar={<Html html={botAvatarHtml({ name: displayLabel })} />}
      identity={<div className="bd-profile-id">
        <strong data-bot-name>{displayLabel}</strong>
        <div>{tr('provider.dingtalk')} · <code>{row.clientIdHint}</code></div>
        <span className={`tag ${row.connection === 'connected' ? 'tag-ok' : ''}`} data-dingtalk-status={row.connection}>
          {tr(dingtalkStatusKey(row))}
        </span>
      </div>}
      tabs={null}
    >
      <div className="bd-body dingtalk-profile">
        <p className="hint-warn">{tr('dingtalk.singleInstance')}</p>
        <section className="bd-tile" aria-label={tr('dingtalk.status')}>
          <h3>{tr('dingtalk.status')}</h3>
          <dl className="dingtalk-facts">
            <dt>{tr('dingtalk.gateway')}</dt><dd>{tr(`dingtalk.gateway.${row.gateway}`)}</dd>
            <dt>{tr('dingtalk.ownership')}</dt><dd>{tr(`dingtalk.ownership.${row.ownership}`)}</dd>
            <dt>{tr('dingtalk.restart')}</dt><dd data-dingtalk-restart={row.restartState}>{tr(`dingtalk.restart.${row.restartState}`)}</dd>
          </dl>
          {row.configuration === 'invalid' ? <p role="alert">{tr('dingtalk.invalid')}</p> : null}
          {row.notice ? <p className="hint-warn">{tr(`dingtalk.notice.${row.notice}`)}</p> : null}
          {row.notRunning ? <p>{tr(`dingtalk.notRunning.${row.notRunning.cause}`)} {row.notRunning.exitCode != null ? `(${row.notRunning.exitCode})` : ''}</p> : null}
          {row.operation ? <p role="status" data-dingtalk-operation={row.operation.state}>
            {tr(`dingtalk.action.${row.operation.action}`)} · {tr(`dingtalk.operation.${row.operation.state}`)}
          </p> : null}
          {row.lastFailure ? <p role="alert">{tr('dingtalk.lastFailure')}: {dingtalkFailureText(row.lastFailure.reason, tr)}</p> : null}
          {row.lastRuntimeReason ? <p>{tr('dingtalk.runtimeReason')}: {dingtalkRuntimeReasonText(row.lastRuntimeReason, tr)}</p> : null}
          {row.message ? <p>{row.message}</p> : null}
          {access.error ? <p role="alert">{dingtalkErrorText(access.error, tr)}</p> : null}
          <div className="actions">
            {(['start', 'stop', 'restart'] as const).map(action => (
              <button type="button" key={action} data-dingtalk-action={action}
                disabled={pending || !!access.error || readonly || !(action === 'start' ? row.canStart : action === 'stop' ? row.canStop : row.canRestart)}
                onClick={() => void client.action(row.id, action)}>{tr(`dingtalk.action.${action}`)}</button>
            ))}
            <button type="button" onClick={() => void client.refresh()}>{tr('dingtalk.refresh')}</button>
          </div>
        </section>
        <section className="bd-tile" aria-label={tr('dingtalk.config')}>
          <h3>{tr('dingtalk.config')}</h3>
          {row.configuration === 'ready' && !config && !error ? <LoadingState label={tr('common.loading')} /> : null}
          {config ? <form onSubmit={event => { event.preventDefault(); void save(); }}>
            <fieldset disabled={saving || readonly}>
              {(['displayName', 'model', 'workingDirectory'] as const).map(key => (
                <div className="bd-row" key={key}><label><span>{tr(`dingtalk.field.${key}`)}</span>
                  <input type="text" name={key} value={config[key]} onChange={event => update(key, event.currentTarget.value)} />
                </label></div>
              ))}
              <div className="bd-row"><label><span>{tr('dingtalk.field.cli')}</span>
                <select name="cli" value={config.cli} onChange={event => update('cli', event.currentTarget.value)}>
                  {config.availableClis.map(cli => <option key={cli} value={cli}>{cli}</option>)}
                </select>
              </label></div>
              <div className="bd-row"><label><span>{tr('dingtalk.field.backend')}</span>
                <select name="backend" value={config.backend} onChange={event => update('backend', event.currentTarget.value as 'pty' | 'tmux')}>
                  {config.availableBackends.map(backend => <option key={backend} value={backend}>{backend}</option>)}
                </select>
              </label></div>
              <div className="bd-row"><label><span>{tr('dingtalk.field.groupSessionMode')}</span>
                <select name="groupSessionMode" value={config.groupSessionMode} onChange={event => update('groupSessionMode', event.currentTarget.value as 'per_user' | 'shared')}>
                  <option value="per_user">{tr('dingtalk.mode.per_user')}</option>
                  <option value="shared">{tr('dingtalk.mode.shared')}</option>
                </select>
              </label></div>
              <div className="bd-row"><label><span>{tr('dingtalk.field.hideLocalAddresses')}</span>
                <input type="checkbox" name="hideLocalAddresses" checked={config.hideLocalAddresses}
                  onChange={event => update('hideLocalAddresses', event.currentTarget.checked)} />
              </label></div>
              <div className="bd-row"><label><span>{tr('dingtalk.field.allowedUsers')}</span>
                <textarea name="allowedUsers" rows={4} value={users} onChange={event => { setUsers(event.currentTarget.value); setSaved(false); }} />
              </label></div>
              <p>{tr('dingtalk.admins')}: {config.admins.join(', ')}</p>
              <p className="bd-section-note">{tr('dingtalk.restartHelp')}</p>
              <button type="submit" className="primary" data-dingtalk-save>{tr('dingtalk.save')}</button>
            </fieldset>
            <dl className="dingtalk-facts">
              <dt>{tr('dingtalk.credential')}</dt><dd>{tr(`dingtalk.credential.${config.credentialSource}`)} {config.secretEnvName ?? ''}</dd>
              <dt>Corp ID / Robot Code</dt><dd>{config.corpIdHint} / {config.robotCodeHint}</dd>
              <dt>{tr('dingtalk.corePort')}</dt><dd>{config.managedCorePort}</dd>
            </dl>
          </form> : null}
          {saved ? <p role="status">{tr('dingtalk.saved')}</p> : null}
          {error ? <p role="alert">{dingtalkErrorText(error, tr)}</p> : null}
          {row.configuration === 'ready' ? <button type="button" disabled={saving} onClick={reloadConfig}>{tr('dingtalk.reloadConfig')}</button> : null}
        </section>
        <section className="bd-tile" aria-label={tr('dingtalk.logs')}>
          <h3>{tr('dingtalk.logs')}</h3>
          <div className="actions">
            <label>{tr('dingtalk.logSource')} <select name="logSource" value={logSource} onChange={event => {
              logSequence.current++; setLogs(undefined); setLogsError(undefined); setLogsBusy(false);
              setLogSource(event.currentTarget.value as DingtalkLogSource);
            }}>
              <option value="gateway">{tr('dingtalk.gateway')}</option><option value="core">{tr('dingtalk.core')}</option>
            </select></label>
            <label>{tr('dingtalk.logLines')} <input type="number" name="logLines" min={1} max={2000} value={logLines}
              onChange={event => {
                logSequence.current++; setLogs(undefined); setLogsError(undefined); setLogsBusy(false);
                setLogLines(Math.max(1, Math.min(2000, Number(event.currentTarget.value) || 100)));
              }} /></label>
            <button type="button" disabled={logsBusy} data-dingtalk-read-logs onClick={() => void readLogs()}>{tr('dingtalk.readLogs')}</button>
          </div>
          {logsError ? <p role="alert">{dingtalkErrorText(logsError, tr)}</p> : null}
          {logs?.sandboxHint ? <p>{tr('dingtalk.notice.sandbox_readonly')}</p> : null}
          {logs ? (['out', 'err'] as const).map(stream => <div key={stream}>
            <h4>{stream === 'out' ? 'stdout' : 'stderr'} · {tr(`dingtalk.log.${logs.streams[stream].status}`)}</h4>
            {logs.streams[stream].truncated ? <p>{tr('dingtalk.log.truncated')}</p> : null}
            <pre className="dingtalk-log">{logs.streams[stream].text}</pre>
          </div>) : null}
        </section>
      </div>
    </BotProfileLayout>
  );
}
