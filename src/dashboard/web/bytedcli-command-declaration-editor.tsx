import {useEffect,useState} from 'react';
import {parseBytedcliCommandDeclaration,type BytedcliCommandParameter,type BytedcliCustomCommandRule} from '../../core/bytedcli-command-declaration.js';
import {useT} from './react-hooks.js';

type ParameterDraft = {name:string;type:BytedcliCommandParameter['type'];required:boolean;choices:string;min:string;max:string};
const parameterDraft = (p?:BytedcliCommandParameter):ParameterDraft => ({name:p?.name??'',type:p?.type??'string',required:p?.required??false,
  choices:p?.choices?.some(value=>value.includes(',')||value.startsWith('['))?JSON.stringify(p.choices):p?.choices?.join(', ')??'',
  min:p?.min===undefined?'':String(p.min),max:p?.max===undefined?'':String(p.max)});
const parameterValue = (p:ParameterDraft):BytedcliCommandParameter => ({name:p.name,type:p.type,...(p.required?{required:true}:{}),
  ...(p.choices.trim()?{choices:p.choices.trim().startsWith('[')?JSON.parse(p.choices):p.choices.split(',').map(s=>s.trim())}:{}),
  ...(p.min!==''?{min:Number(p.min)}:{}),...(p.max!==''?{max:Number(p.max)}:{})});
export type BytedcliDeclarationFields = Pick<BytedcliCustomCommandRule,'parameters'|'effect'>;

/** Draft strings survive validation/save failures; only parsed declarations leave this form. */
export function BytedcliCommandDeclarationEditor(props:{path?:readonly string[];initial?:BytedcliCustomCommandRule;disabled:boolean;supported:boolean;
  onChange(value:BytedcliDeclarationFields|undefined):void}) {
  const tr=useT(), initialEffect=props.initial?.effect;
  const [enabled,setEnabled]=useState(!!props.initial?.parameters);
  const [flags,setFlags]=useState(()=>props.initial?.parameters?.flags.map(parameterDraft)??[]);
  const [positionals,setPositionals]=useState(()=>props.initial?.parameters?.positionals.map(parameterDraft)??[]);
  const [mode,setMode]=useState<'undeclared'|'unknown'|'read'|'write'|'conditional'>(typeof initialEffect==='object'?'conditional':initialEffect??(props.initial?'undeclared':'unknown'));
  const [defaultEffect,setDefaultEffect]=useState<'read'|'write'>(typeof initialEffect==='object'?initialEffect.default:'write');
  const [conditions,setConditions]=useState(()=>typeof initialEffect==='object'?initialEffect.rules.map(r=>({...r})):[{flag:'',equals:'true',effect:'read' as 'read'|'write'}]);
  const locked=props.disabled||!props.supported;
  let valid=true, fields:BytedcliDeclarationFields|undefined;
  try {
    const parsed=parseBytedcliCommandDeclaration({path:props.path??['manual-command'],rule:'actor',
      ...(enabled?{parameters:{flags:flags.map(parameterValue),positionals:positionals.map(parameterValue)}}:{}),
      // Preserve an existing identity-only declaration unless the administrator
      // explicitly selects a classification. Parameterized undeclared effects
      // remain unknown during execution; explicit unknown always sets the floor.
      ...(mode==='undeclared'?{}:mode==='unknown'?{effect:'unknown' as const}:{effect:mode==='conditional'?{default:defaultEffect,rules:conditions}:mode})});
    fields={...(parsed.parameters?{parameters:parsed.parameters}:{}),...(parsed.effect!==undefined?{effect:parsed.effect}:{})};
  } catch {valid=false;}
  const signature=JSON.stringify(fields??null);
  useEffect(()=>{props.onChange(fields);},[signature]);
  function update(kind:'flag'|'positional',index:number,patch:Partial<ParameterDraft>) {
    const set=kind==='flag'?setFlags:setPositionals;
    set(rows=>rows.map((row,i)=>i===index?{...row,...patch}:row));
  }
  function parameters(kind:'flag'|'positional',rows:ParameterDraft[]) {
    const set=kind==='flag'?setFlags:setPositionals;
    return <div className="bd-command-parameters">
      <p className="bd-section-note">{tr(`botDefaults.bytedcliParameters.${kind}`)}</p>
      {rows.map((row,index)=>{
        const action=`bytedcli-parameter-${kind}-${index}`;
        return <div className="bd-command-parameter-row" key={index}>
          <label>{tr('botDefaults.bytedcliParameters.name')}<input data-action={`${action}-name`} value={row.name} disabled={locked}
            maxLength={66} placeholder={kind==='flag'?'--id':'resource'} onChange={e=>update(kind,index,{name:e.currentTarget.value})}/></label>
          <label>{tr('botDefaults.bytedcliParameters.type')}<select data-action={`${action}-type`} value={row.type} disabled={locked}
            onChange={e=>update(kind,index,{type:e.currentTarget.value as ParameterDraft['type'],min:'',max:'',choices:''})}>
            {(['string','integer','number',...(kind==='flag'?['boolean']:[])] as const).map(type=><option key={type} value={type}>{tr(`botDefaults.bytedcliParameters.type.${type}`)}</option>)}
          </select></label>
          <label className="bd-command-checkbox"><input type="checkbox" data-action={`${action}-required`} checked={row.required} disabled={locked}
            onChange={e=>update(kind,index,{required:e.currentTarget.checked})}/>{tr('botDefaults.bytedcliParameters.required')}</label>
          <label>{tr('botDefaults.bytedcliParameters.choices')}<input data-action={`${action}-choices`} value={row.choices} disabled={locked}
            maxLength={4096} placeholder={row.type==='boolean'?'true, false':row.type==='string'?'fast, safe':'1, 2'} onChange={e=>update(kind,index,{choices:e.currentTarget.value})}/></label>
          {row.type==='integer'||row.type==='number'?<>
            <label>{tr('botDefaults.bytedcliParameters.min')}<input type="number" step={row.type==='integer'?1:'any'} data-action={`${action}-min`} value={row.min} disabled={locked}
              onChange={e=>update(kind,index,{min:e.currentTarget.value})}/></label>
            <label>{tr('botDefaults.bytedcliParameters.max')}<input type="number" step={row.type==='integer'?1:'any'} data-action={`${action}-max`} value={row.max} disabled={locked}
              onChange={e=>update(kind,index,{max:e.currentTarget.value})}/></label>
          </>:null}
          <button type="button" data-action={`${action}-remove`} disabled={locked} onClick={()=>set(rows=>rows.filter((_,i)=>i!==index))}>{tr('botDefaults.bytedcliParameters.remove')}</button>
        </div>;
      })}
      <button type="button" data-action={`bytedcli-parameter-${kind}-add`} disabled={locked||rows.length>=(kind==='flag'?64:16)}
        onClick={()=>set(rows=>[...rows,parameterDraft()])}>{tr(`botDefaults.bytedcliParameters.add.${kind}`)}</button>
    </div>;
  }
  return <div className="bd-command-declaration-editor">
    <label>{tr('botDefaults.bytedcliParameters.effect')}<select data-action="bytedcli-rule-effect" value={mode} disabled={locked}
      onChange={e=>{const value=e.currentTarget.value as typeof mode;setMode(value);if(value!=='unknown'&&value!=='undeclared')setEnabled(true);}}>
      {(['undeclared','unknown','read','write','conditional'] as const).map(effect=><option key={effect} value={effect}>{tr(`botDefaults.bytedcliPolicyEffect.${effect}`)}</option>)}
    </select></label>
    <label className="bd-command-checkbox"><input type="checkbox" data-action="bytedcli-rule-parameters" checked={enabled}
      disabled={locked||mode!=='unknown'&&mode!=='undeclared'} onChange={e=>setEnabled(e.currentTarget.checked)}/>{tr('botDefaults.bytedcliParameters.enabled')}</label>
    {!props.supported?<p className="bd-section-note">{tr('botDefaults.bytedcliParameters.unsupported')}</p>:null}
    {enabled?<>
      <p className="bd-section-note">{tr('botDefaults.bytedcliParameters.help')}</p>
      {parameters('flag',flags)}{parameters('positional',positionals)}
    </>:null}
    {mode==='conditional'?<div className="bd-command-effect-conditions">
      <label>{tr('botDefaults.bytedcliParameters.defaultEffect')}<select data-action="bytedcli-effect-default" value={defaultEffect} disabled={locked}
        onChange={e=>setDefaultEffect(e.currentTarget.value as 'read'|'write')}>
        {(['write','read'] as const).map(effect=><option key={effect} value={effect}>{tr(`botDefaults.bytedcliPolicyEffect.${effect}`)}</option>)}
      </select></label>
      {conditions.map((condition,index)=><div className="bd-command-parameter-row" key={index}>
        <label>{tr('botDefaults.bytedcliParameters.conditionFlag')}<select data-action={`bytedcli-effect-condition-${index}-flag`} value={condition.flag} disabled={locked}
          onChange={e=>{const value=e.currentTarget.value;setConditions(rows=>rows.map((r,i)=>i===index?{...r,flag:value}:r));}}>
          <option value="">{tr('botDefaults.bytedcliParameters.selectFlag')}</option>
          {flags.filter(f=>f.name).map((f,i)=><option key={i} value={f.name}>{f.name}</option>)}
        </select></label>
        <label>{tr('botDefaults.bytedcliParameters.equals')}<input data-action={`bytedcli-effect-condition-${index}-equals`} value={condition.equals} disabled={locked}
          maxLength={4096} onChange={e=>{const value=e.currentTarget.value;setConditions(rows=>rows.map((r,i)=>i===index?{...r,equals:value}:r));}}/></label>
        <label>{tr('botDefaults.bytedcliParameters.effect')}<select data-action={`bytedcli-effect-condition-${index}-effect`} value={condition.effect} disabled={locked}
          onChange={e=>{const value=e.currentTarget.value as 'read'|'write';setConditions(rows=>rows.map((r,i)=>i===index?{...r,effect:value}:r));}}>
          {(['read','write'] as const).map(effect=><option key={effect} value={effect}>{tr(`botDefaults.bytedcliPolicyEffect.${effect}`)}</option>)}
        </select></label>
        <button type="button" disabled={locked||conditions.length===1} onClick={()=>setConditions(rows=>rows.filter((_,i)=>i!==index))}>{tr('botDefaults.bytedcliParameters.remove')}</button>
      </div>)}
      <button type="button" disabled={locked||conditions.length>=32} onClick={()=>setConditions(rows=>[...rows,{flag:'',equals:'true',effect:'read'}])}>{tr('botDefaults.bytedcliParameters.addCondition')}</button>
    </div>:null}
    {!valid?<p role="alert" data-action="bytedcli-declaration-validation">{tr('botDefaults.bytedcliParameters.invalid')}</p>:null}
  </div>;
}
