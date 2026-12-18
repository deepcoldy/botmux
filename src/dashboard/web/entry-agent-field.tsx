import type { AgentAlias } from '../../core/agent-template-selector.js';
import { copyText } from './clipboard.js';
import { useEffect, useState } from 'react';
import type { EntryAgent, EntryAgentChoice, WeightedEntryCandidate } from '../../core/entry-agent.js';
import { fetchAgents, type AgentsSnapshot } from './agents-api.js';
import { cliSearchTerms, fetchCliOptions, type CliOption } from './bot-defaults.js';
import { sendJson } from './dashboard-api.js';
import { DropdownField, type DropdownFieldOption } from './field-controls.js';
import { useT } from './react-hooks.js';

export function entryAgentKey(agent?: EntryAgent | null): string {
  if (!agent) return '';
  if (agent.kind === 'weighted') return JSON.stringify(agent);
  return agent.kind === 'cli' ? 'cli:' + agent.selectionKey : 'template:' + agent.agentId;
}

function choiceFromKey(key: string): EntryAgentChoice {
  return key.startsWith('cli:')
    ? { kind: 'cli', selectionKey: key.slice(4) }
    : { kind: 'template', agentId: key.slice(9) };
}

type AgentOption = DropdownFieldOption<string>;
type WeightedRule = Extract<EntryAgent, { kind: 'weighted' }>;

function CandidateList(props: {
  id: string;
  candidates: WeightedEntryCandidate[];
  options: AgentOption[];
  menuClassName?: string;
  disabled?: boolean;
  onChange(next: WeightedEntryCandidate[]): void;
}) {
  const tr = useT();
  const { candidates, options } = props;
  const keys = new Set(candidates.map(item => entryAgentKey(item.agent)));
  const available = options.filter(option => !option.disabled && !keys.has(option.value));
  const total = candidates.reduce((sum, item) => sum + item.weight, 0);
  return <div className="entry-agent-candidates">
    {candidates.map(({ agent, weight }, index) => {
      const key = entryAgentKey(agent);
      const update = (candidate: WeightedEntryCandidate) =>
        props.onChange(candidates.map((item, i) => i === index ? candidate : item));
      return <div className="entry-agent-candidate" key={key}>
        <DropdownField dataInput={props.id + '-agent-' + index} value={key} ariaLabel={tr('entryAgent.candidate')}
          options={options.filter(option => option.value === key || (!option.disabled && !keys.has(option.value)))}
          searchable className={props.menuClassName} disabled={props.disabled}
          onChange={value => update({ agent: choiceFromKey(value), weight })} />
        <label>{tr('entryAgent.weight')}
          <input type="number" min={1} step={1} value={weight || ''} disabled={props.disabled}
            onChange={event => update({ agent, weight: Number(event.currentTarget.value) })} />
        </label>
        <small>{total > 0 && weight > 0 ? (100 * weight / total).toLocaleString(undefined, { maximumFractionDigits: 1 }) + '%' : '—'}</small>
        <button type="button" disabled={props.disabled} onClick={() => props.onChange(candidates.filter((_, i) => i !== index))}>
          {tr('entryAgent.remove')}
        </button>
      </div>;
    })}
    <DropdownField dataInput={props.id + '-add'} value="" ariaLabel={tr('entryAgent.addCandidate')}
      options={[{ value: '', label: tr('entryAgent.addCandidate'), disabled: true }, ...available]}
      className={props.menuClassName} searchable disabled={props.disabled || available.length === 0}
      onChange={key => props.onChange([...candidates, { agent: choiceFromKey(key), weight: 1 }])} />
  </div>;
}
type TemplateOption = { id: string; name: string; cli: string; model?: string };

function AliasEditor(props: {
  aliases: AgentAlias[]; templates: TemplateOption[]; ready: boolean; disabled?: boolean;
  path?: string; onPathChange?(path: string): void; onChange(aliases: AgentAlias[]): void;
}) {
  const tr = useT();
  const fieldPath = props.path || 'botmux.agent';
  return <fieldset className="entry-agent-pool" disabled={props.disabled}>
    <legend>{tr('entryAgent.aliases')}</legend>
    {props.onPathChange && props.aliases.length > 0 && <label>{tr('entryAgent.aliasPath')}
      <input value={props.path ?? ''} placeholder="botmux.agent" onChange={e => props.onPathChange?.(e.target.value)} />
    </label>}
    {props.aliases.map((item, index) => {
      const update = (patch: Partial<AgentAlias>) => props.onChange(props.aliases.map((old, i) => i === index ? { ...old, ...patch } : old));
      const example = props.onPathChange
        ? JSON.stringify(fieldPath.replace(/^\$\./, '').split('.').reduceRight<unknown>((v, key) => ({ [key]: v }), item.alias))
        : '/agent_' + item.alias + ' ' + tr('entryAgent.task');
      return <div key={index} className="entry-agent-pool">
        <label>{tr('entryAgent.alias')} <input value={item.alias} placeholder="gemini" maxLength={32}
          onChange={e => update({ alias: e.target.value })} /></label>
        <select aria-label={tr('entryAgent.candidate')} value={item.agentId} onChange={e => update({ agentId: e.target.value })}>
          <option value="" disabled>{tr('entryAgent.candidate')}</option>
          {item.agentId && !props.templates.some(t => t.id === item.agentId) && <option value={item.agentId} disabled>
            {props.ready ? tr('entryAgent.missing', { name: item.agentId }) : item.agentId}</option>}
          {props.templates.map(t => <option key={t.id} value={t.id}>{t.name} · {t.cli}{t.model && ' / ' + t.model}</option>)}
        </select>
        <button type="button" onClick={() => props.onChange(props.aliases.filter((_, i) => i !== index))}>{tr('entryAgent.remove')}</button>
        {item.alias && <div><code>{example}</code> <button type="button" onClick={e => void copyText(example, tr('sessions.copy'), e.currentTarget)}>{tr('sessions.copy')}</button></div>}
      </div>;
    })}
    <button type="button" onClick={() => props.onChange([...props.aliases, { alias: '', agentId: '' }])}>{tr('entryAgent.addAlias')}</button>
  </fieldset>;
}

export function EntryAgentField(props: {
  dataInput: string;
  label: string;
  value?: EntryAgent | null;
  disabled?: boolean;
  menuClassName?: string;
  cliOptions?: CliOption[];
  /** Page-owned agents read. Null propagates its failure without a duplicate GET. */
  agentsSnapshot?: AgentsSnapshot | null;
  aliases?: AgentAlias[]; onAliasesChange?(value: AgentAlias[]): void;
  aliasPath?: string; onAliasPathChange?(value: string): void;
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
    if (props.agentsSnapshot !== undefined) {
      const agents = props.agentsSnapshot?.agents;
      setTemplates(agents ? agents.flatMap(profile => profile.exec ? [{ id: profile.id, name: profile.name, cli: profile.exec.cliId, model: profile.exec.model }] : []) : []);
      setTemplateStatus(agents ? 'ready' : 'error');
      return;
    }
    let active = true;
    void fetchAgents().then(({ agents }) => {
      if (!active) return;
      setTemplates(agents.flatMap(profile => profile.exec ? [{ id: profile.id, name: profile.name, cli: profile.exec.cliId, model: profile.exec.model }] : []));
      setTemplateStatus('ready');
    }).catch(() => { if (active) setTemplateStatus('error'); });
    return () => { active = false; };
  }, [props.agentsSnapshot]);
  const options: AgentOption[] = [
    ...(props.cliOptions ?? clis).map(cli => ({ value: 'cli:' + cli.id, label: cli.label, searchTerms: cliSearchTerms(cli) })),
    ...templates.map(agent => ({ value: 'template:' + agent.id, label: tr('entryAgent.template', { name: agent.name }), hint: agent.cli, searchTerms: [agent.name, agent.cli] })),
  ];
  const rule = props.value;
  const groups = rule?.kind === 'weighted' ? rule.groups ?? [] : [];
  const selected = rule?.kind === 'weighted'
    ? [...rule.candidates, ...groups.flatMap(group => group.candidates)].map(item => item.agent)
    : rule ? [rule] : [];
  for (const agent of selected) {
    const value = entryAgentKey(agent);
    if (options.some(option => option.value === value)) continue;
    const name = agent.kind === 'cli' ? agent.selectionKey : agent.agentId;
    const label = agent.kind === 'template' && templateStatus === 'ready' ? tr('entryAgent.missing', { name }) : name;
    options.push({ value, label, disabled: true });
  }
  const listProps = { options, menuClassName: props.menuClassName, disabled: props.disabled };
  function changeGroups(groups: NonNullable<WeightedRule['groups']>) {
    if (rule?.kind === 'weighted') props.onChange({ ...rule, groups: groups.length ? groups : undefined });
  }
  return <div className="bd-field entry-agent-field">
    <span>{props.label}</span>
    <DropdownField dataInput={props.dataInput} value={rule?.kind === 'weighted' ? 'weighted' : entryAgentKey(rule)}
      ariaLabel={props.label} options={[
        { value: '', label: tr('entryAgent.inherit') },
        { value: 'weighted', label: tr('entryAgent.weighted') },
        ...options,
      ]} searchable className={props.menuClassName} disabled={props.disabled} onChange={key => {
        if (key === 'weighted') props.onChange({ kind: 'weighted', candidates: rule && rule.kind !== 'weighted' ? [{ agent: rule, weight: 1 }] : [] });
        else props.onChange(key ? choiceFromKey(key) : null);
      }} />
    {rule?.kind === 'weighted' && <>
      <fieldset className="entry-agent-pool">
        <legend>{tr('entryAgent.defaultPool')}</legend>
        <CandidateList {...listProps} id={props.dataInput + '-default'} candidates={rule.candidates}
          onChange={candidates => props.onChange({ ...rule, candidates })} />
        {!rule.candidates.length && <small>{tr('entryAgent.defaultPoolEmpty')}</small>}
      </fieldset>
      {groups.map((group, index) => {
        const updateGroup = (patch: Partial<typeof group>) => changeGroups(groups.map((item, i) => i === index ? { ...item, ...patch } : item));
        return <fieldset className="entry-agent-pool" key={index}>
          <legend>{tr('entryAgent.groupPool')}</legend>
          <div className="entry-agent-group-id">
            <label>{tr('entryAgent.chatId')}
              <input type="text" placeholder="oc_…" value={group.chatId} disabled={props.disabled}
                onChange={event => updateGroup({ chatId: event.currentTarget.value })} />
            </label>
            <button type="button" disabled={props.disabled} onClick={() => changeGroups(groups.filter((_, i) => i !== index))}>
              {tr('entryAgent.removeGroup')}
            </button>
          </div>
          <CandidateList {...listProps} id={props.dataInput + '-group-' + index} candidates={group.candidates}
            onChange={candidates => updateGroup({ candidates })} />
        </fieldset>;
      })}
      <button type="button" className="entry-agent-add-group" disabled={props.disabled}
        onClick={() => changeGroups([...groups, { chatId: '', candidates: [] }])}>{tr('entryAgent.addGroup')}</button>
    </>}
    <small>{tr('entryAgent.help')}</small>
    {props.onAliasesChange && <AliasEditor aliases={props.aliases ?? []} templates={templates} ready={templateStatus === 'ready'}
      disabled={props.disabled} path={props.aliasPath} onPathChange={props.onAliasPathChange} onChange={props.onAliasesChange} />}
    {templateStatus === 'error' && <small role="status">{tr('entryAgent.templatesFailed')}</small>}
  </div>;
}

export function FeishuMentionAgentRow(props: { appId: string; cliOptions: CliOption[]; agentsSnapshot?: AgentsSnapshot | null }) {
  const tr = useT();
  const [draft, setDraft] = useState<EntryAgent | null>(null);
  const [persisted, setPersisted] = useState<EntryAgent | null>(null);
  const [aliases, setAliases] = useState<AgentAlias[]>([]);
  const [savedAliases, setSavedAliases] = useState<AgentAlias[]>([]);
  const aliasesChanged = JSON.stringify(aliases) !== JSON.stringify(savedAliases);
  const agentChanged = entryAgentKey(persisted) !== entryAgentKey(draft);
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
      setAliases(result.body.aliases ?? []);
      setSavedAliases(result.body.aliases ?? []);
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
      const result = await sendJson('PUT', url, { ...(agentChanged ? { agent: draft } : {}), ...(aliasesChanged ? { aliases } : {}) });
      if (!result.ok) throw new Error(result.body?.error || 'HTTP ' + result.status);
      setAliases(result.body.aliases ?? []);
      setSavedAliases(result.body.aliases ?? []);
      setDraft(result.body.agent);
      setPersisted(result.body.agent);
      setStatus(tr('roles.saved'));
    } catch (error) {
      setStatus(String(error));
    } finally { setBusy(false); }
  }
  return <div className="bd-row">
    <div className="bd-field">
      <EntryAgentField label={tr('entryAgent.feishu')} dataInput="feishuMentionAgent" cliOptions={props.cliOptions} agentsSnapshot={props.agentsSnapshot}
        aliases={aliases} onAliasesChange={setAliases} value={draft} onChange={value => { setDraft(value); setStatus(''); }} disabled={!ready || busy} />
      <button type="button" className="primary" disabled={!ready || busy || (!agentChanged && !aliasesChanged)}
        onClick={() => void save()}>{tr('roles.save')}</button>
      {!ready && status && <button type="button" onClick={() => setReload(value => value + 1)}>{tr('listeners.retry')}</button>}
      <span role="status">{status}</span>
    </div>
  </div>;
}
