import { useEffect, useState } from 'react';
import type { EntryAgent } from '../../core/entry-agent.js';
import { fetchAgents } from './agents-api.js';
import { cliSearchTerms, fetchCliOptions, type CliOption } from './bot-defaults.js';
import { sendJson } from './dashboard-api.js';
import { DropdownField, type DropdownFieldOption } from './field-controls.js';
import { useT } from './react-hooks.js';

export function entryAgentKey(agent?: EntryAgent | null): string {
  if (!agent) return '';
  return agent.kind === 'cli' ? 'cli:' + agent.selectionKey : 'template:' + agent.agentId;
}

type TemplateOption = { id: string; name: string; cli: string };

export function EntryAgentField(props: {
  dataInput: string;
  label: string;
  value?: EntryAgent | null;
  disabled?: boolean;
  menuClassName?: string;
  cliOptions?: CliOption[];
  onChange(agent: EntryAgent | null): void;
}) {
  const tr = useT();
  const [clis, setClis] = useState<CliOption[]>([]);
  const [templates, setTemplates] = useState<TemplateOption[]>([]);
  const [templateStatus, setTemplateStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  useEffect(() => {
    if (props.cliOptions) return;
    let active = true;
    void fetchCliOptions().then(result => { if (active) setClis(result.options); });
    return () => { active = false; };
  }, [props.cliOptions]);
  useEffect(() => {
    let active = true;
    void fetchAgents().then(({ agents }) => {
      if (!active) return;
      setTemplates(agents.flatMap(profile => profile.exec ? [{ id: profile.id, name: profile.name, cli: profile.exec.cliId }] : []));
      setTemplateStatus('ready');
    }).catch(() => { if (active) setTemplateStatus('error'); });
    return () => { active = false; };
  }, []);
  const options: DropdownFieldOption<string>[] = [
    { value: '', label: tr('entryAgent.inherit') },
    ...(props.cliOptions ?? clis).map(cli => ({ value: 'cli:' + cli.id, label: cli.label, searchTerms: cliSearchTerms(cli) })),
    ...templates.map(agent => ({ value: 'template:' + agent.id, label: tr('entryAgent.template', { name: agent.name }), hint: agent.cli, searchTerms: [agent.name, agent.cli] })),
  ];
  const value = entryAgentKey(props.value);
  if (props.value && !options.some(option => option.value === value)) {
    const name = props.value.kind === 'cli' ? props.value.selectionKey : props.value.agentId;
    const label = props.value.kind === 'template' && templateStatus === 'ready' ? tr('entryAgent.missing', { name }) : name;
    options.push({ value, label, disabled: true });
  }
  return <div className="bd-field">
    <span>{props.label}</span>
    <DropdownField dataInput={props.dataInput} value={value} ariaLabel={props.label} options={options}
      searchable className={props.menuClassName} disabled={props.disabled} onChange={key => {
        if (!key) props.onChange(null);
        else if (key.startsWith('cli:')) props.onChange({ kind: 'cli', selectionKey: key.slice(4) });
        else props.onChange({ kind: 'template', agentId: key.slice(9) });
      }} />
    <small>{tr('entryAgent.help')}</small>
    {templateStatus === 'error' && <small role="status">{tr('entryAgent.templatesFailed')}</small>}
  </div>;
}

export function FeishuMentionAgentRow(props: { appId: string; cliOptions: CliOption[] }) {
  const tr = useT();
  const [draft, setDraft] = useState<EntryAgent | null>(null);
  const [persisted, setPersisted] = useState<EntryAgent | null>(null);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [reload, setReload] = useState(0);
  const url = '/api/bots/' + encodeURIComponent(props.appId) + '/feishu-mention-agent';
  useEffect(() => {
    let active = true;
    setReady(false);
    setStatus('');
    void sendJson('GET', url).then(result => {
      if (!active) return;
      if (!result.ok) throw new Error(result.body?.error || 'HTTP ' + result.status);
      setDraft(result.body.agent);
      setPersisted(result.body.agent);
      setReady(true);
    }).catch(error => { if (active) setStatus(String(error)); });
    return () => { active = false; };
  }, [url, reload]);
  async function save() {
    setStatus('');
    setBusy(true);
    try {
      const result = await sendJson('PUT', url, { agent: draft });
      if (!result.ok) throw new Error(result.body?.error || 'HTTP ' + result.status);
      setDraft(result.body.agent);
      setPersisted(result.body.agent);
      setStatus(tr('roles.saved'));
    } catch (error) {
      setStatus(String(error));
    } finally { setBusy(false); }
  }
  return <div className="bd-row">
    <div className="bd-field">
      <EntryAgentField label={tr('entryAgent.feishu')} dataInput="feishuMentionAgent" cliOptions={props.cliOptions}
        value={draft} onChange={value => { setDraft(value); setStatus(''); }} disabled={!ready || busy} />
      <button type="button" className="primary" disabled={!ready || busy || entryAgentKey(persisted) === entryAgentKey(draft)}
        onClick={() => void save()}>{tr('roles.save')}</button>
      {!ready && status && <button type="button" onClick={() => setReload(value => value + 1)}>{tr('listeners.retry')}</button>}
      <span role="status">{status}</span>
    </div>
  </div>;
}
