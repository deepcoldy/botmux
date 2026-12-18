import {cliAvailabilityStatus} from './cli-availability.js';
import {cliSearchTerms,type BotDefaultsRow,type CliOption} from './bot-defaults.js';
import type {ReactNode,ComponentProps} from 'react';
import {DropdownField,ModelPickerField} from './field-controls.js';
import {InfoTip} from './dashboard-components.js';
import {useT} from './react-hooks.js';
import type {StatusMessage} from './bot-defaults-save.js';
export function BotProfileLayout(props:{id?:string;avatar:ReactNode;identity:ReactNode;description?:ReactNode;summary?:ReactNode;tabs?:ReactNode;children:ReactNode}){
 // 无导航（如钉钉资料页 tabs=null）时不渲染吸顶 chrome：空 chrome 会留下一条 2px 的描边残条。
 const hasTabs = props.tabs != null;
 return <article className={`bd-card bd-profile${hasTabs?'':' bd-profile-no-nav'}`} data-appid={props.id}><div className="bd-profile-overview"><header className="bd-profile-head">{props.avatar}<div className="bd-profile-main">{props.identity}{props.description}</div></header>{props.summary}</div>{hasTabs?<div className="bd-profile-chrome">{props.tabs}</div>:null}{props.children}</article>;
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
export function BotProfileIdentityFields(props:{name:string;cli:string;meta?:ReactNode;canRename?:boolean;editing:boolean;draft:string;busy:boolean;onEdit(value:boolean):void;onDraft(value:string):void;onSave():void;identity?:ReactNode;status:StatusMessage;children?:ReactNode}){
 const tr=useT();return <div className="bd-profile-id">{!props.editing?<div className="bd-profile-title-row" data-name-row><div className="bd-profile-title-content"><strong data-bot-name>{props.name}</strong>{props.cli?<span className="mate-role bd-profile-cli-tag">{props.cli}</span>:null}{props.meta?<span className="bd-profile-meta bd-meta">{props.meta}</span>:null}</div>{props.canRename!==false?<button type="button" className="bd-name-edit" data-action="edit-bot-name" title={tr('botDefaults.renameTitle')} aria-label={tr('botDefaults.renameTitle')} onClick={()=>props.onEdit(true)}><svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M11.5 2.5l2 2L6 12l-2.5.5L4 10z"/></svg></button>:null}</div>:<span className="bd-name-editor" data-name-editor><input type="text" className="bd-name-input" data-input="botRename" maxLength={64} value={props.draft} disabled={props.busy} autoFocus onChange={event=>props.onDraft(event.currentTarget.value)} onKeyDown={event=>{if(event.key==='Enter'){event.preventDefault();props.onSave();}else if(event.key==='Escape')props.onEdit(false);}}/><button type="button" className="primary" data-action="save-bot-name" disabled={props.busy} onClick={props.onSave}>{tr('botDefaults.renameSave')}</button><button type="button" data-action="cancel-bot-name" disabled={props.busy} onClick={()=>props.onEdit(false)}>{tr('botDefaults.renameCancel')}</button></span>}{props.identity?<div className="bd-profile-appid-row">{props.identity}</div>:null}<small className={`oncall-status bd-name-status${props.status?(props.status.ok?' hint-ok':' hint-warn-inline'):''}`} data-name-status>{props.status?.text??''}</small>{props.children}</div>;
}
export function BotFieldTitle(props:{children:ReactNode;help?:ReactNode}){return <span className="bd-field-title"><span className="bd-field-title-text">{props.children}</span>{props.help?<InfoTip className="bd-info-tip" label={typeof props.help==='string'?props.help:undefined}>{props.help}</InfoTip>:null}</span>;}
export function BotCliField(props:{value:string;disabled?:boolean;options:ComponentProps<typeof DropdownField<string>>['options'];onChange(value:string):void;hint?:ReactNode}){const tr=useT();return <div className="bd-row"><div className="bd-field"><span>{tr('botDefaults.agentCli')}</span><DropdownField dataInput="agentCliId" ariaLabel={tr('botDefaults.agentCli')} value={props.value} disabled={props.disabled} options={props.options} searchable onChange={props.onChange} notifyOnReselect/>{props.hint}</div></div>;}
export function BotModelField(props:ComponentProps<typeof ModelPickerField>){const tr=useT();return <div className="bd-row"><label><BotFieldTitle help={tr('botDefaults.agentHelp')}>{tr('botDefaults.agentModel')}</BotFieldTitle><ModelPickerField {...props}/></label></div>;}
export function BotSettingActions(props:{action:string;label:string;busy:boolean;onSave():void;status?:StatusMessage;section?:boolean;statusAttr?:string}){return <div className={`actions${props.section?' bd-section-actions':''}`}><button type="button" className="primary" data-action={props.action} disabled={props.busy} onClick={props.onSave}>{props.label}</button>{props.status!==undefined?<BotSettingStatus status={props.status} attr={props.statusAttr}/>:null}</div>;}
export function BotSettingStatus(props:{status:StatusMessage;attr?:string}){return <span key={props.status?.text??''} role="status" aria-live="polite" className={`oncall-status${props.status?(props.status.ok?' hint-ok':' hint-warn-inline'):''}`} {...(props.attr?{[props.attr]:''}:{})}>{props.status?.text??''}</span>;}
export function BotSettingSection(props:{title:string;children:ReactNode}){return <section className="bd-section"><h3 className="bd-section-title">{props.title}</h3>{props.children}</section>;}

export function BotAgentSettings(props:{cli:ComponentProps<typeof BotCliField>;model:ComponentProps<typeof BotModelField>;actions:ComponentProps<typeof BotSettingActions>}){const tr=useT();return <BotSettingSection title={tr('botDefaults.sectionAgent')}><BotCliField {...props.cli}/><BotModelField {...props.model}/><BotSettingActions {...props.actions}/></BotSettingSection>;}

export function botCliDisplayOptions(options:readonly CliOption[],currentId:string,status:ReturnType<typeof cliAvailabilityStatus>,alternativeExecutable:boolean,tr:(key:string,values?:Record<string,string|number>)=>string){return [...options].sort((a,b)=>a.label.localeCompare(b.label,'en',{sensitivity:'base'})).map(option=>({value:option.id,searchTerms:cliSearchTerms(option),label:(option.id===currentId?status:cliAvailabilityStatus(option))==='unavailable'&&!(option.id==='codex'&&alternativeExecutable)?tr('botDefaults.agentMissingOption',{label:option.label,command:option.command??option.id}):`${option.label}（${option.id}）`}));}
