import {cliAvailabilityStatus} from './cli-availability.js';
import {cliSearchTerms,type BotDefaultsRow,type CliOption} from './bot-defaults.js';
import type {ReactNode,ComponentProps} from 'react';
import {DropdownField,ModelPickerField} from './field-controls.js';
import {InfoTip} from './dashboard-components.js';
import {useT} from './react-hooks.js';
import type {StatusMessage} from './bot-defaults-save.js';
export function BotProfileLayout(props: {
  id?: string;
  compact?: boolean;
  avatar: ReactNode;
  identity: ReactNode;
  pageTop?: { backButton: ReactNode; topActions: ReactNode };
  description?: ReactNode;
  summary?: ReactNode;
  tabs?: ReactNode;
  children: ReactNode;
}) {
  const hasTabs = props.tabs != null;
  return <article className={`bd-card bd-profile${hasTabs ? '' : ' bd-profile-no-nav'}`} data-appid={props.id}>
    <div className="bd-profile-overview">
      {props.pageTop ? <header className="bd-profile-head bd-page-top">
        <div className="bd-page-top-left">
          {props.pageTop.backButton}
          <div className="bd-avatar-slot">{props.avatar}</div>
          <div className="bd-profile-main">
            {props.identity}
            <div className="bd-page-sub">{props.summary}</div>
          </div>
        </div>
        <div className="bd-page-top-actions">{props.pageTop.topActions}</div>
      </header> : <header className="bd-profile-head">
        {props.avatar}
        <div className="bd-profile-main">
          {props.identity}
          {!props.compact && props.description}
          {props.summary}
        </div>
      </header>}
      {!props.pageTop && props.compact && props.description}
    </div>
    {hasTabs && <div className="bd-profile-chrome">{props.tabs}</div>}
    {props.children}
  </article>;
}
export function StartupBlockedNotice(props:{block:NonNullable<BotDefaultsRow['startupBlocked']>;className?:string}){
 const tr=useT();
 const className=['bd-startup-blocked',props.className].filter(Boolean).join(' ');
 if(props.block.reason==='retired_cli'){
  return <div className={className} role="alert" data-startup-blocked>
    <strong>{tr('botDefaults.retiredCliTitle',{cliId:props.block.cliId})}</strong>
    <span>{tr('botDefaults.retiredCliHelp',{cliId:props.block.cliId,replacement:props.block.replacement})}</span>
  </div>;
 }
 return <div className={className} role="alert" data-startup-blocked>
  <strong>{tr('botDefaults.startupBlockedTitle')}</strong>
  <span>{tr('botDefaults.startupBlockedHelp',{cycle:props.block.cycle.join(' → ')})}</span>
 </div>;
}
export function BotProfileIdentityFields(props: {
  name: string;
  cli: string;
  meta?: ReactNode;
  botSelector?: ReactNode;
  canRename?: boolean;
  editing: boolean;
  draft: string;
  busy: boolean;
  onEdit(value: boolean): void;
  onDraft(value: string): void;
  onSave(): void;
  identity?: ReactNode;
  inlineIdentity?: boolean;
  status: StatusMessage;
  children?: ReactNode;
}) {
  const tr = useT();
  return <div className="bd-profile-id">
    {!props.editing ? <div className="bd-profile-title-row" data-name-row>
      <div className="bd-profile-title-content">
        <strong data-bot-name>{props.name}</strong>
        {props.botSelector}
        {props.cli && <span className="mate-role bd-profile-cli-tag">{props.cli}</span>}
        {props.meta && <span className="bd-profile-meta bd-meta">{props.meta}</span>}
        {props.inlineIdentity && props.identity && <span className="bd-profile-appid-row">{props.identity}</span>}
      </div>
      {props.canRename !== false && <button type="button" className="bd-name-edit" data-action="edit-bot-name"
        title={tr('botDefaults.renameTitle')} aria-label={tr('botDefaults.renameTitle')} onClick={() => props.onEdit(true)}>
        {tr('botDefaults.renameAction')}
      </button>}
    </div> : <span className="bd-name-editor" data-name-editor>
      <input type="text" className="bd-name-input" data-input="botRename" maxLength={64} value={props.draft}
        disabled={props.busy} autoFocus onChange={event => props.onDraft(event.currentTarget.value)}
        onKeyDown={event => {
          if (event.key === 'Enter') {
            event.preventDefault();
            props.onSave();
          } else if (event.key === 'Escape') props.onEdit(false);
        }} />
      <button type="button" className="primary" data-action="save-bot-name" disabled={props.busy} onClick={props.onSave}>
        {tr('botDefaults.renameSave')}
      </button>
      <button type="button" data-action="cancel-bot-name" disabled={props.busy} onClick={() => props.onEdit(false)}>
        {tr('botDefaults.renameCancel')}
      </button>
    </span>}
    {props.editing && props.botSelector}
    {(!props.inlineIdentity || props.editing) && props.identity && <div className="bd-profile-appid-row">{props.identity}</div>}
    <small className={`oncall-status bd-name-status${props.status ? props.status.ok ? ' hint-ok' : ' hint-warn-inline' : ''}`}
      data-name-status>{props.status?.text ?? ''}</small>
    {props.children}
  </div>;
}
export function BotFieldTitle(props:{children:ReactNode;help?:ReactNode}){return <span className="bd-field-title"><span className="bd-field-title-text">{props.children}</span>{props.help?<InfoTip className="bd-info-tip" label={typeof props.help==='string'?props.help:undefined}>{props.help}</InfoTip>:null}</span>;}
export function BotCliField(props: {
  value: string;
  disabled?: boolean;
  options: ComponentProps<typeof DropdownField<string>>['options'];
  onChange(value: string): void;
  hint?: ReactNode;
}) {
  const tr = useT();
  return <div className="bd-row bd-setting-row">
    <div className="bd-setting-meta">
      <BotFieldTitle>{tr('botDefaults.agentCli')}</BotFieldTitle>
      {props.hint}
    </div>
    <div className="bd-setting-ctrl">
      <DropdownField dataInput="agentCliId" ariaLabel={tr('botDefaults.agentCli')} value={props.value}
        disabled={props.disabled} options={props.options} searchable onChange={props.onChange} notifyOnReselect />
    </div>
  </div>;
}

export function BotModelField(props: ComponentProps<typeof ModelPickerField>) {
  const tr = useT();
  return <div className="bd-row bd-setting-row">
    <label>
      <span className="bd-setting-meta">
        <BotFieldTitle help={tr('botDefaults.agentHelp')}>{tr('botDefaults.agentModel')}</BotFieldTitle>
      </span>
      <span className="bd-setting-ctrl"><ModelPickerField {...props} /></span>
    </label>
  </div>;
}
export function BotSettingActions(props:{action:string;label:string;busy:boolean;onSave():void;status?:StatusMessage;section?:boolean;statusAttr?:string;dirty?:boolean}){return <div className={`actions${props.section?' bd-section-actions':''}`}><button type="button" className="primary" data-action={props.action} data-state={props.dirty===false?'clean':undefined} disabled={props.busy} onClick={props.onSave}>{props.label}</button>{props.status!==undefined?<BotSettingStatus status={props.status} attr={props.statusAttr}/>:null}</div>;}
export function BotSettingStatus(props:{status:StatusMessage;attr?:string}){return <span key={props.status?.text??''} role="status" aria-live="polite" className={`oncall-status${props.status?(props.status.ok?' hint-ok':' hint-warn-inline'):''}`} {...(props.attr?{[props.attr]:''}:{})}>{props.status?.text??''}</span>;}
export function BotSettingSection(props: { title: ReactNode; children: ReactNode }) {
  return (
    <section className="bd-section">
      <h3 className="bd-section-title">{props.title}</h3>
      <div className="bd-group-card">{props.children}</div>
    </section>
  );
}

export function BotAgentSettings(props:{cli:ComponentProps<typeof BotCliField>;model:ComponentProps<typeof BotModelField>;actions:ComponentProps<typeof BotSettingActions>}){const tr=useT();return <BotSettingSection title={tr('botDefaults.sectionAgent')}><BotCliField {...props.cli}/><BotModelField {...props.model}/><BotSettingActions {...props.actions}/></BotSettingSection>;}

export function botCliDisplayOptions(options:readonly CliOption[],currentId:string,status:ReturnType<typeof cliAvailabilityStatus>,alternativeExecutable:boolean,tr:(key:string,values?:Record<string,string|number>)=>string){return [...options].sort((a,b)=>a.label.localeCompare(b.label,'en',{sensitivity:'base'})).map(option=>({value:option.id,searchTerms:cliSearchTerms(option),label:(option.id===currentId?status:cliAvailabilityStatus(option))==='unavailable'&&!(option.id==='codex'&&alternativeExecutable)?tr('botDefaults.agentMissingOption',{label:option.label,command:option.command??option.id}):`${option.label}（${option.id}）`}));}
