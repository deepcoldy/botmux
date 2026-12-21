import { useEffect, useMemo, useRef, useState } from 'react';
import type { BytedcliCommandRegistry } from '../../core/bytedcli-config-types.js';
import { sendJson } from './dashboard-api.js';
import { controlCsrfHeaders } from './control-csrf.js';
import { hashQueryParam } from './dashboard-routes.js';
import { setLeaveGuard } from './leave-guard.js';
import { mountReactPage, type PageDisposer } from './react-mount.js';
import { useT } from './react-hooks.js';
import { bytedcliConfigCommands, parseBytedcliConfigDraft, updateBytedcliConfigCommand,
  type BytedcliConfigCommand, type BytedcliConfigSnapshot, type BytedcliConfigSource } from './bytedcli-config-model.js';
import './bytedcli-config.css';

const format = (value: unknown) => JSON.stringify(value, null, 2);
type Validation = { draft: string; changes: Array<{ kind: string; id: string; detail: string }> };

function CommandDetails({ command, openVersion, disabled, onChange, onDelete, onClose }: {
  command: BytedcliConfigCommand; openVersion: number; disabled: boolean;
  onChange(value: Record<string, unknown>): void; onDelete(): void; onClose(): void;
}) {
  const tr = useT();
  const [json, setJson] = useState(() => format(command.value));
  const [flagDrafts, setFlagDrafts] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const panel = useRef<HTMLElement>(null);
  useEffect(() => { setJson(format(command.value)); setError(''); }, [command.value]);
  useEffect(() => {
    panel.current?.scrollIntoView({ behavior: 'instant', block: 'start', inline: 'nearest' });
    panel.current?.focus({ preventScroll: true });
  }, [command.key, openVersion]);
  const flags = command.source === 'business' && command.value.flags && typeof command.value.flags === 'object'
    ? Object.entries(command.value.flags as Record<string, unknown>) : [];
  const change = (patch: Record<string, unknown>) => onChange(command.source === 'custom' && !Object.hasOwn(patch, 'id')
    ? { ...command.value, declaration: { ...(command.value.declaration as Record<string, unknown>), ...patch } }
    : { ...command.value, ...patch });
  return <section ref={panel} tabIndex={-1} className="bytedcli-config-details" aria-label={tr('bytedcliConfig.edit')}>
    <div className="bytedcli-config-heading"><h3>{command.path.join(' ') || command.id}</h3>
      <button type="button" onClick={onClose} disabled={disabled}>{tr('bytedcliConfig.close')}</button></div>
    <div className="bytedcli-config-fields">
      <label>{tr('bytedcliConfig.id')}<input value={command.id} disabled={disabled}
        onChange={event => change({ id: event.currentTarget.value })} /></label>
      {command.source !== 'apis' ? <label>{tr('bytedcliConfig.path')}<input value={command.path.join(' ')} disabled={disabled}
        onChange={event => change({ path: event.currentTarget.value.trim().split(/\s+/).filter(Boolean) })} /></label> : null}
      <label>{tr('bytedcliConfig.effect')}<select aria-label={tr('bytedcliConfig.effect')} value={command.effect} disabled={disabled}
        onChange={event => {
          const effect = event.currentTarget.value;
          // Managed APIs require definition.effect === request.effect; sync both
          // or the next host validation rejects the otherwise-edited draft.
          const request = command.value.request;
          if (command.source === 'apis' && request && typeof request === 'object' && !Array.isArray(request)) {
            change({ effect, request: { ...(request as Record<string, unknown>), effect } });
          } else {
            change({ effect });
          }
        }}>
        {(command.source === 'grammar' ? ['read', 'write', 'auth', 'help'] : command.source === 'custom'
          ? ['read', 'write', 'unknown', ...(command.effect === 'conditional' ? ['conditional'] : [])] : ['read', 'write']).map(effect =>
          <option key={effect} value={effect} disabled={effect === 'conditional'}>{tr(`bytedcliConfig.effect.${effect}`)}</option>)}
      </select></label>
    </div>
    {typeof command.value.condition === 'string' ? <label>{tr('bytedcliConfig.condition')}<input value={command.value.condition}
      disabled={disabled} onChange={event => change({ condition: event.currentTarget.value })} /></label> : null}
    {flags.length ? <div className="bytedcli-config-parameters"><h4>{tr('bytedcliConfig.parameters')}</h4>
      {flags.map(([name, raw]) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return <p key={name}><code>{name}</code> · {String(raw)}</p>;
        const schema = raw as Record<string, unknown>;
        if (schema.type !== 'string' && !Array.isArray(schema.enum)) return <p key={name}><code>{name}</code> · {String(schema.type ?? '')}</p>;
        return <label key={name}><code>{name}</code><span>{tr('bytedcliConfig.choices')}</span>
          <input aria-label={`${name}: ${tr('bytedcliConfig.choices')}`} disabled={disabled}
            value={flagDrafts[name] ?? (Array.isArray(schema.enum) ? schema.enum.join(', ') : '')} placeholder={tr('bytedcliConfig.freeString')}
            onChange={event => {
              const nextText = event.currentTarget.value;
              setFlagDrafts(old => ({ ...old, [name]: nextText }));
              const next: Record<string, unknown> = { ...schema, type: 'string' };
              const values = nextText.split(',').map(value => value.trim()).filter(Boolean);
              if (values.length) next.enum = values; else delete next.enum;
              change({ flags: { ...(command.value.flags as Record<string, unknown>), [name]: next } });
            }} />
        </label>;
      })}
    </div> : null}
    <details><summary>{tr('bytedcliConfig.advancedCommand')}</summary>
      <label>{tr('bytedcliConfig.commandJson')}<textarea className="bytedcli-config-json" value={json} spellCheck={false}
        disabled={disabled} onChange={event => { setJson(event.currentTarget.value); setError(''); }} /></label>
      {error ? <p role="alert">{error}</p> : null}
      <button type="button" disabled={disabled || json === format(command.value)} onClick={() => {
        try {
          const value = JSON.parse(json);
          if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.id !== 'string') throw Error();
          onChange(value); setError(''); setFlagDrafts({});
        } catch { setError(tr('bytedcliConfig.invalidCommand')); }
      }}>{tr('bytedcliConfig.applyCommand')}</button>
    </details>
    <button type="button" className="danger" disabled={disabled} onClick={onDelete}>{tr('bytedcliConfig.delete')}</button>
  </section>;
}

export function BytedcliConfigPage() {
  const tr = useT();
  const [snapshot, setSnapshot] = useState<BytedcliConfigSnapshot>();
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [validation, setValidation] = useState<Validation>();
  const [query, setQuery] = useState(() => hashQueryParam('command') ?? '');
  const [source, setSource] = useState<BytedcliConfigSource | ''>('');
  const [limit, setLimit] = useState(50);
  const [selected, setSelected] = useState<string>();
  const [openVersion, setOpenVersion] = useState(0);
  const [rollback, setRollback] = useState<string>();
  const importInput = useRef<HTMLInputElement>(null);
  const addButton = useRef<HTMLButtonElement>(null), editTrigger = useRef<HTMLButtonElement | null>(null);
  const restoreEditorFocus = useRef(false);
  const alive = useRef(true), submitting = useRef(false);
  const registry = useMemo(() => parseBytedcliConfigDraft(draft), [draft]);
  const dirty = !!snapshot && (registry ? JSON.stringify(registry) !== JSON.stringify(snapshot.registry) : draft !== format(snapshot.registry));
  const rows = useMemo(() => registry ? bytedcliConfigCommands(registry) : [], [registry]);
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const filtered = rows.filter(row => (!source || row.source === source)
    && terms.every(term => `${row.id} ${row.path.join(' ')}`.toLowerCase().includes(term)));
  const command = rows.find(row => row.key === selected);
  function openCommand(key: string, trigger: HTMLButtonElement | null): void {
    editTrigger.current = trigger; restoreEditorFocus.current = false;
    setSelected(key); setOpenVersion(value => value + 1);
  }
  function closeCommand(): void {
    restoreEditorFocus.current = true; setSelected(undefined);
  }
  useEffect(() => {
    if (selected !== undefined || !restoreEditorFocus.current) return;
    restoreEditorFocus.current = false;
    const target = editTrigger.current?.isConnected ? editTrigger.current : addButton.current;
    target?.focus();
  }, [selected]);
  const updateDraft = (value: string) => { setDraft(value); setValidation(undefined); setNotice(''); setError(''); setRollback(undefined); };
  const accept = (value: BytedcliConfigSnapshot) => {
    if (!value?.registry || typeof value.revision !== 'string' || !Array.isArray(value.history)) throw Error('invalid_response');
    setSnapshot(value); setDraft(format(value.registry)); setValidation(undefined); setSelected(undefined); setRollback(undefined);
  };
  function failure(status: number, body: any): void {
    setValidation(undefined);
    const csrfRejected = body?.error === 'control_csrf_invalid' || body?.error === 'control_origin_forbidden';
    if (status === 403 && csrfRejected) {
      // The CSRF ticket expired or the page was cached before the token was
      // injected. Keep the draft and snapshot; a reload re-mints the ticket.
      setError(tr('bytedcliConfig.csrfExpired'));
    } else if (status === 401 || status === 403) {
      setSnapshot(undefined); setDraft(''); setSelected(undefined); setError(tr('bytedcliConfig.forbidden'));
    } else if (status === 409 || body?.error === 'config_changed') setError(tr('bytedcliConfig.changed'));
    else {
      const details = Array.isArray(body?.details) ? body.details.map((detail: unknown) => typeof detail === 'string' ? detail : JSON.stringify(detail)).join('\n') : '';
      setError([tr('bytedcliConfig.failed'), typeof body?.error === 'string' ? body.error : '', details].filter(Boolean).join('\n'));
    }
  }
  async function reload(preserveDraft = dirty): Promise<void> {
    if (submitting.current) return;
    submitting.current = true; setBusy(true); setError(''); setNotice('');
    try {
      const response = await sendJson('GET', '/api/bytedcli-config');
      if (!alive.current) return;
      if (!response.ok) return failure(response.status, response.body);
      if (preserveDraft) {
        if (!response.body?.registry || typeof response.body.revision !== 'string' || !Array.isArray(response.body.history)) throw Error();
        setSnapshot(response.body); setValidation(undefined); setNotice(tr('bytedcliConfig.refreshedDraft'));
      } else accept(response.body);
    } catch { if (alive.current) setError(tr('bytedcliConfig.failed')); }
    finally { submitting.current = false; if (alive.current) setBusy(false); }
  }
  useEffect(() => { alive.current = true; void reload(false); return () => { alive.current = false; }; }, []);
  useEffect(() => setLeaveGuard(() => dirty ? { title: tr('bytedcliConfig.leaveTitle'), message: tr('bytedcliConfig.leaveMessage') } : null), [dirty, tr]);
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => { if (dirty) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);
  async function mutate(action: 'validate' | 'save' | 'rollback'): Promise<void> {
    if (submitting.current || !snapshot || (action !== 'rollback' && !registry)) return;
    if (action === 'save' && (!dirty || validation?.draft !== draft)) return;
    submitting.current = true; setBusy(true); setError(''); setNotice('');
    try {
      const response = await sendJson(action === 'save' ? 'PUT' : 'POST',
        `/api/bytedcli-config${action === 'save' ? '' : `/${action}`}`,
        action === 'rollback' ? { revision: rollback, expectedRevision: snapshot.revision }
          : { registry, ...(action === 'save' ? { expectedRevision: snapshot.revision } : {}) },
        controlCsrfHeaders());
      if (!alive.current) return;
      if (!response.ok) return failure(response.status, response.body);
      if (action === 'validate') {
        if (response.body?.valid !== true || !Array.isArray(response.body.changes)) throw Error();
        setValidation({ draft, changes: response.body.changes });
      } else { accept(response.body); setNotice(tr(action === 'save' ? 'bytedcliConfig.saved' : 'bytedcliConfig.restored')); }
    } catch { if (alive.current) { setValidation(undefined); setError(tr('bytedcliConfig.failed')); } }
    finally { submitting.current = false; if (alive.current) setBusy(false); }
  }
  async function importFile(file?: File): Promise<void> {
    if (!file || busy || submitting.current || !snapshot) return;
    if (file.size > 4 * 1024 * 1024) { setError(tr('bytedcliConfig.importTooLarge')); return; }
    submitting.current = true; setBusy(true);
    try { const text = await file.text(); if (alive.current) { updateDraft(text); setSelected(undefined); } }
    catch { if (alive.current) setError(tr('bytedcliConfig.failed')); }
    finally { submitting.current = false; if (alive.current) setBusy(false); }
  }
  const setRegistry = (value: BytedcliCommandRegistry) => updateDraft(format(value));
  function addCommand(): void {
    if (!registry || busy) return;
    const next = structuredClone(registry) as any;
    const target = source || 'business';
    const value = target === 'apis' ? { id: 'new.api', effect: 'read', realm: 'bytecloud', input: { type: 'object', properties: {}, additionalProperties: false }, request: {}, invocations: [] }
      : target === 'custom' ? { id: 'custom.new-command', declaration: { path: ['new-command'], rule: 'actor', effect: 'unknown' } }
      : target === 'grammar' ? { id: 'new.command', path: ['new-command'], aliases: [], effect: 'read', flags: [] }
        : { id: 'new.command', path: ['new-command'], aliases: [], effect: 'read', execution: 'isolated-native', flags: {}, required: [], positional: [], condition: 'Configured command', inputFlags: [] };
    const commands = target === 'grammar' ? next.grammar.entries : next[target] ?? (next[target] = []);
    commands.push(value); setRegistry(next); setQuery(''); openCommand(`${target}:${commands.length - 1}`, addButton.current);
  }
  return <section className="bytedcli-config-page">
    <div className="bytedcli-config-heading"><div><h2>{tr('bytedcliConfig.title')}</h2><p className="muted">{tr('bytedcliConfig.subtitle')}</p></div>
      <button type="button" disabled={busy} onClick={() => void reload()}>{tr('bytedcliConfig.refresh')}</button></div>
    <aside className="bytedcli-config-scope" role="note" aria-label={tr('bytedcliConfig.scope')}>
      <strong>{tr('bytedcliConfig.scopeTitle')}</strong><p>{tr('bytedcliConfig.scopeDetail')}</p>
    </aside>
    {error ? <p className="bytedcli-config-error" role="alert">{error}</p> : null}
    {notice ? <p role="status">{notice}</p> : null}
    {!snapshot && busy ? <p role="status">{tr('bytedcliConfig.loading')}</p> : null}
    {snapshot ? <>
      <div className="bytedcli-config-version"><span>{tr('bytedcliConfig.revision')}: <code>{snapshot.revision}</code></span>
        <span>CLI {snapshot.registry.cliVersion} · {snapshot.registry.catalogVersion}</span>
        <span>{tr('bytedcliConfig.migration')}: {snapshot.migration?.state ?? '—'}</span>
        <span role="status">{tr(dirty ? 'bytedcliConfig.dirty' : 'bytedcliConfig.clean')}</span></div>
      <div className="bytedcli-config-toolbar">
        <button type="button" disabled={busy} onClick={() => importInput.current?.click()}>{tr('bytedcliConfig.import')}</button>
        <input type="file" accept="application/json,.json" hidden ref={importInput} aria-label={tr('bytedcliConfig.import')}
          onChange={event => { void importFile(event.currentTarget.files?.[0]); event.currentTarget.value = ''; }} />
        <button type="button" disabled={busy || !registry} onClick={() => {
          const url = URL.createObjectURL(new Blob([format(registry)], { type: 'application/json' }));
          const anchor = document.createElement('a'); anchor.href = url; anchor.download = 'bytedcli-command-registry.json'; anchor.click();
          window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        }}>{tr('bytedcliConfig.export')}</button>
        <button type="button" disabled={busy || !registry} onClick={() => void mutate('validate')}>{tr('bytedcliConfig.validate')}</button>
        <button type="button" className="primary" disabled={busy || !dirty || validation?.draft !== draft || !registry}
          onClick={() => void mutate('save')}>{tr('bytedcliConfig.save')}</button>
        <a href="#/bot-defaults">{tr('bytedcliConfig.identity')}</a>
      </div>
      {registry ? <label className="bytedcli-config-unmatched">{tr('bytedcliConfig.unmatched')}<select aria-label={tr('bytedcliConfig.unmatched')} value={registry.unmatched.identity} disabled={busy}
        onChange={event => setRegistry({ ...registry, unmatched: { effect: 'unknown', identity: event.currentTarget.value as 'actor' | 'deny' } })}>
        {(['actor', 'deny'] as const).map(identity => <option key={identity} value={identity}>{tr(`bytedcliConfig.identity.${identity}`)}</option>)}
      </select></label> : <p role="alert">{tr('bytedcliConfig.invalidJson')}</p>}
      <div className="bytedcli-config-filters"><label>{tr('bytedcliConfig.search')}<input type="search" value={query}
        placeholder={tr('bytedcliConfig.searchPlaceholder')} onChange={event => { setQuery(event.currentTarget.value); setLimit(50); }} /></label>
        <label>{tr('bytedcliConfig.source')}<select aria-label={tr('bytedcliConfig.source')} value={source} onChange={event => { setSource(event.currentTarget.value as BytedcliConfigSource | ''); setLimit(50); }}>
          <option value="">{tr('bytedcliConfig.source.all')}</option>
          {(['grammar', 'business', 'apis', 'custom'] as const).map(value => <option key={value} value={value}>{tr(`bytedcliConfig.source.${value}`)}</option>)}
        </select></label><button ref={addButton} type="button" disabled={busy || !registry} onClick={addCommand}>{tr('bytedcliConfig.add')}</button></div>
      <div className="bytedcli-config-table"><table><thead><tr>
        {['command', 'source', 'effect', 'execution', 'edit'].map(column => <th key={column}>{tr(`bytedcliConfig.${column}`)}</th>)}
      </tr></thead><tbody>{filtered.slice(0, limit).map(row => <tr key={row.key} data-source={row.source} data-command-id={row.id}>
        <td><code>{row.path.length ? `bytedcli ${row.path.join(' ')}` : row.id}</code></td>
        <td>{tr(`bytedcliConfig.source.${row.source}`)}{typeof row.value.botAppId === 'string' ? <small className="muted">{row.value.botAppId}</small> : null}</td><td>{tr(`bytedcliConfig.effect.${row.effect}`)}</td>
        <td>{tr(`bytedcliConfig.execution.${row.execution}`)}</td>
        <td><button type="button" disabled={busy} aria-expanded={selected === row.key} aria-label={`${tr('bytedcliConfig.edit')}: ${row.id}`}
          onClick={event => openCommand(row.key, event.currentTarget)}>{tr('bytedcliConfig.edit')}</button></td>
      </tr>)}{!filtered.length ? <tr><td colSpan={5}>{tr('bytedcliConfig.empty')}</td></tr> : null}</tbody></table></div>
      <div className="bytedcli-config-toolbar"><span>{tr('bytedcliConfig.count', { shown: Math.min(limit, filtered.length), total: filtered.length })}</span>
        {limit < filtered.length ? <button type="button" onClick={() => setLimit(value => value + 50)}>{tr('bytedcliConfig.more')}</button> : null}</div>
      {command && registry ? <CommandDetails key={command.key} command={command} openVersion={openVersion} disabled={busy}
        onClose={closeCommand} onChange={value => setRegistry(updateBytedcliConfigCommand(registry, command, value))}
        onDelete={() => { setRegistry(updateBytedcliConfigCommand(registry, command, undefined)); closeCommand(); }} /> : null}
      <details className="bytedcli-config-advanced"><summary>{tr('bytedcliConfig.advanced')}</summary>
        <p className="muted">{tr('bytedcliConfig.advancedHelp')}</p>
        <label>{tr('bytedcliConfig.json')}<textarea className="bytedcli-config-json" value={draft} spellCheck={false} disabled={busy}
          onChange={event => { updateDraft(event.currentTarget.value); setSelected(undefined); }} /></label>
      </details>
      {validation ? <section className="bytedcli-config-diff" aria-label={tr('bytedcliConfig.diff')}><h3>{tr('bytedcliConfig.diff')}</h3>
        <p role="status">{tr('bytedcliConfig.valid')}</p>
        {validation.changes.length ? <ul>{validation.changes.map((change, index) => <li key={index}>
          <code>{change.id}</code> · {change.kind}: {change.detail}
        </li>)}</ul> : <p>{tr('bytedcliConfig.noChanges')}</p>}
      </section> : null}
      <section className="bytedcli-config-history"><h3>{tr('bytedcliConfig.history')}</h3>
        {snapshot.history.map(entry => {
          const activeStoreRevision = snapshot.storeRevision ?? snapshot.revision;
          const isActive = entry.revision === activeStoreRevision;
          return (
            <div className="bytedcli-config-history-row" key={entry.revision}>
              <code>{entry.revision}</code>{entry.createdAt ? <time dateTime={entry.createdAt}>{entry.createdAt}</time> : null}
              {entry.valid === false ? <span>{tr('bytedcliConfig.invalidHistory')}</span> : null}
              {isActive ? <span>{tr('bytedcliConfig.current')}</span>
                : <button type="button" disabled={busy || entry.valid === false} aria-label={`${tr('bytedcliConfig.rollback')}: ${entry.revision}`}
                  onClick={() => setRollback(entry.revision)}>{tr('bytedcliConfig.rollback')}</button>}
            </div>
          );
        })}
        {rollback ? <div className="bytedcli-config-rollback"><p>{tr('bytedcliConfig.rollbackConfirm')} <code>{rollback}</code></p>
          <div className="bytedcli-config-toolbar"><button type="button" disabled={busy} onClick={() => void mutate('rollback')}>{tr('bytedcliConfig.confirmRollback')}</button>
            <button type="button" disabled={busy} onClick={() => setRollback(undefined)}>{tr('bytedcliConfig.cancel')}</button></div>
        </div> : null}
      </section>
    </> : null}
  </section>;
}

export function renderBytedcliConfigPage(root: HTMLElement): PageDisposer {
  return mountReactPage(root, <BytedcliConfigPage />);
}
