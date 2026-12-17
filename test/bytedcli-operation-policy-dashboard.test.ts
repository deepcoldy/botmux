import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TriggerUserAuthSection } from '../src/dashboard/web/bot-defaults-page.js';
import { botDefaultsPayload } from '../src/dashboard/bot-payload.js';
import { capabilitiesOf, larkUserNative, parseTriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';
import { BYTEDCLI_AUDITED_RELEASE, BYTEDCLI_OPERATION_CATALOG_VERSION, BYTEDCLI_OPERATION_CATALOG } from '../src/core/bytedcli-operation-catalog.js';
import { BYTEDCLI_OPERATION_POLICY_SCHEMA, parseBytedcliOperationPolicy, projectBytedcliOperationPolicyStatus } from '../src/core/bytedcli-operation-policy-config.js';
import { BytedcliBroker } from '../src/core/bytedcli-broker.js';
import { createBytedcliHostOperationPolicyReader } from '../src/core/bytedcli-host-operation-policy.js';
import { bytedcliTrustedHostLayout } from '../src/core/bytedcli-host-layout.js';
import { startIpcServer, setLarkAppId, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { __testOnly_resetBotRegistry, getBot, loadBotConfigs, registerBot } from '../src/bot-registry.js';
import { readPluginRegistry, removeInstalledPlugin, upsertInstalledPlugin } from '../src/services/plugin-registry-store.js';
import { parsePluginBytedcliOperationPresets, readPluginBytedcliOperationPresets } from '../src/core/plugins/bytedcli-operation-presets.js';
import { globalConfigPath, invalidateGlobalConfigCache, readGlobalConfig } from '../src/global-config.js';
import { pluginRegistryPath } from '../src/core/plugins/paths.js';
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const config = (rules: Record<string, string>) => ({ schema: BYTEDCLI_OPERATION_POLICY_SCHEMA, cliVersion: BYTEDCLI_AUDITED_RELEASE, catalogVersion: BYTEDCLI_OPERATION_CATALOG_VERSION, rules });
const full = parseTriggerUserAuthConfig({ enabled: true, capabilities: ['bytecloud','lark-user','meego'], bytecloudExecution: 'read-machine-write-actor',
  credentialSource: { default:'auto', bytecloud:'local' }, delegateOnMention:false, allowOwnerActor:true, gitCommitIdentity:true,
  dispatchOnly:{tools:['bytedcli'],targetAppIds:['cli_target'],chatIds:['oc_target']}, bytedcliOperationPolicy:config({'codebase.mr.list':'machine','codebase.mr.close':'deny'}) })!;
function summary(bot=full, rules:Record<string,string>={'codebase.mr.list':'actor','codebase.repo.list':'deny'}) {
  const global = parseBytedcliOperationPolicy(config(rules))!;
  return projectBytedcliOperationPolicyStatus({ revision:'fake-revision', policy:global }, bot.bytedcliOperationPolicy, bot.enabled);
}
afterEach(()=>{vi.unstubAllGlobals();});
async function panel(initial:any, status:any, presets:any={presets:[],issues:[]}, failure=false, commitGate?:Promise<void>) {
  let server=initial;
  const requests:any[]=[], reads:string[]=[];
  vi.stubGlobal('fetch',async(_url:any,init:any)=>{
    if(init?.method==='PUT'){
      const body=JSON.parse(init.body),raw=body.triggerUserAuth;requests.push(raw??body);
      if(raw)parseTriggerUserAuthConfig(raw);
      if(raw && failure)return {ok:false,json:async()=>({ok:false,error:"save_failed"})};
      if(raw){await commitGate;server=raw;}
      if(body.bytedcliOperationPreset){
        if(failure)return {ok:false,json:async()=>({ok:false,error:'bytedcli_operation_preset_changed'})};
        const selected=presets.presets.find((row:any)=>row.pluginId===body.bytedcliOperationPreset.pluginId&&row.id===body.bytedcliOperationPreset.presetId);
        return {ok:true,json:async()=>({ok:true,triggerUserAuth:{...initial,bytedcliOperationPolicy:selected.policy}})};
      }
    }
    if(init?.method!=='PUT')reads.push(String(_url));
    return {ok:true,json:async()=>({ok:true,bytedcliOperationPolicy:typeof status==='function'?status(server):status,bytedcliOperationPresets:presets})};
  });
  function Harness(){const [bot,setBot]=React.useState<any>({larkAppId:'cli_dashboard_policy',triggerUserAuth:initial});return React.createElement(TriggerUserAuthSection,{bot,patchBot:(_id,patch)=>setBot((old:any)=>({...old,...patch}))});}
  let renderer!:TestRenderer.ReactTestRenderer;await act(async()=>{renderer=TestRenderer.create(React.createElement(Harness));});
  const control=(action:string)=>renderer.root.findByProps({'data-action':action});
  const search=async(value:string)=>{await act(async()=>control('bytedcli-policy-search').props.onChange({currentTarget:{value}}));};
  const visible=()=>renderer.root.findAllByType('select')
    .map(select=>String(select.props['data-action']??'')).filter(action=>action.startsWith('bytedcli-policy-'))
    .map(action=>action.slice('bytedcli-policy-'.length));
  return {requests,reads,renderer,control,search,visible,close:async()=>{await act(async()=>renderer.unmount());}};
}
it('starts with 20 commands and reveals each next batch without changing stored rules',async()=>{
 const p=await panel(full,summary());try{
  const all=BYTEDCLI_OPERATION_CATALOG.filter(row=>row.effect==='read'||row.effect==='write').map(row=>row.id);
  expect(p.visible()).toEqual(all.slice(0,20));
  await act(async()=>p.control('bytedcli-policy-show-more').props.onClick());
  expect(p.visible()).toEqual(all.slice(0,40));
  while(p.renderer.root.findAllByProps({'data-action':'bytedcli-policy-show-more'}).length){
   await act(async()=>p.control('bytedcli-policy-show-more').props.onClick());
  }
  expect(p.visible()).toEqual(all);
  await p.search('codebase');
  await p.search('');
  expect(p.visible()).toEqual(all.slice(0,20));
  await act(async()=>p.control('bytedcli-policy-show-more').props.onClick());
  await act(async()=>p.control('bytedcli-policy-filter-machine').props.onClick());
  expect(p.visible()).toEqual(['codebase.mr.list']);
  await act(async()=>p.control('bytedcli-policy-filter-all').props.onClick());
  expect(p.visible()).toEqual(all.slice(0,20));
  expect(p.requests).toEqual([]);
 }finally{await p.close();}
});
it('edits native parameters and classification through the existing form, then deletion restores defaults',async()=>{
 const p=await panel(full,(bot:any)=>summary(bot));try{
  await p.search('codebase repo list');
  await act(async()=>p.control('bytedcli-builtin-edit-codebase.repo.list').props.onClick());
  expect(p.control('bytedcli-rule-command').props.value).toBe('codebase repo list');
  expect(p.control('bytedcli-rule-parameters').props.checked).toBe(true);
  await act(async()=>p.control('bytedcli-parameter-flag-add').props.onClick());
  await act(async()=>p.control('bytedcli-parameter-flag-0-name').props.onChange({currentTarget:{value:'--include-archived'}}));
  await act(async()=>p.control('bytedcli-parameter-flag-0-type').props.onChange({currentTarget:{value:'boolean'}}));
  await act(async()=>p.control('bytedcli-rule-effect').props.onChange({currentTarget:{value:'read'}}));
  await act(async()=>p.control('bytedcli-rule-form').props.onSubmit({preventDefault(){}}));
  expect(p.requests.at(-1).bytedcliOperationPolicy.customCommands).toEqual([{path:['codebase','repo','list'],rule:'actor',
   parameters:{flags:[{name:'--include-archived',type:'boolean'}],positionals:[]},effect:'read'}]);
  expect(p.visible()).toEqual(['custom.codebase.repo.list','codebase.repo.list']);
  await act(async()=>p.control('bytedcli-custom-delete-codebase repo list').props.onClick());
  expect(p.visible()).toEqual(['codebase.repo.list']);
  expect(p.requests.at(-1).bytedcliOperationPolicy.customCommands).toBeUndefined();
 }finally{await p.close();}
});
it('keeps an original native deny visible and clears it without deleting the custom declaration',async()=>{
 const customCommands=[{path:['codebase','repo','list'],rule:'actor',parameters:{flags:[],positionals:[]},effect:'read'}];
 const initial=parseTriggerUserAuthConfig({...full,bytedcliOperationPolicy:{...config({'codebase.repo.list':'deny'}),customCommands}})!;
 const p=await panel(initial,(bot:any)=>summary(bot,{'codebase.mr.list':'actor'}));try{
  await p.search('codebase repo list');
  expect(p.visible()).toEqual(['custom.codebase.repo.list','codebase.repo.list']);
  expect(p.control('bytedcli-policy-custom.codebase.repo.list').props.value).toBe('actor');
  expect(p.control('bytedcli-policy-codebase.repo.list').props.value).toBe('deny');
  expect(p.control('bytedcli-effective-custom.codebase.repo.list').props['data-enabled']).toBe(false);
  await act(async()=>p.control('bytedcli-policy-codebase.repo.list').props.onChange({currentTarget:{value:''}}));
  expect(p.requests.at(-1).bytedcliOperationPolicy.rules).toEqual({});
  expect(p.requests.at(-1).bytedcliOperationPolicy.customCommands).toEqual(customCommands);
 }finally{await p.close();}
});
it('preserves identity-only native effects through edit and save unless unknown is explicitly selected',async()=>{
 const customCommands=[{path:['codebase','repo','list'],rule:'actor'}];
 const initial=parseTriggerUserAuthConfig({...full,bytedcliOperationPolicy:{...config({}),customCommands}})!;
 const p=await panel(initial,(bot:any)=>summary(bot,{'codebase.mr.list':'actor'}));try{
  await p.search('codebase repo list');
  expect(p.control('bytedcli-effect-custom.codebase.repo.list').props['data-effect']).toBe('read');
  await act(async()=>p.control('bytedcli-custom-edit-codebase repo list').props.onClick());
  expect(p.control('bytedcli-rule-effect').props.value).toBe('undeclared');
  expect(p.control('bytedcli-rule-preview').props['data-effect']).toBe('read');
  await act(async()=>p.control('bytedcli-rule-identity').props.onChange({currentTarget:{value:'machine'}}));
  expect(p.control('bytedcli-rule-save').props.disabled).toBe(false);
  await act(async()=>p.control('bytedcli-rule-form').props.onSubmit({preventDefault(){}}));
  const saved=p.requests.at(-1).bytedcliOperationPolicy;
  expect(saved.customCommands).toEqual([{path:['codebase','repo','list'],rule:'machine'}]);
  expect(parseBytedcliOperationPolicy(saved).customCommands[0]).not.toHaveProperty('effect');

  await act(async()=>p.control('bytedcli-custom-edit-codebase repo list').props.onClick());
  await act(async()=>p.control('bytedcli-rule-effect').props.onChange({currentTarget:{value:'unknown'}}));
  await act(async()=>p.control('bytedcli-rule-form').props.onSubmit({preventDefault(){}}));
  expect(p.requests.at(-1).bytedcliOperationPolicy.customCommands).toEqual([{path:['codebase','repo','list'],rule:'machine',effect:'unknown'}]);
 }finally{await p.close();}
});
it('keeps an identity-only draft and inherited preview when saving fails',async()=>{
 const customCommands=[{path:['codebase','repo','list'],rule:'actor'}];
 const initial=parseTriggerUserAuthConfig({...full,bytedcliOperationPolicy:{...config({}),customCommands}})!;
 const p=await panel(initial,(bot:any)=>summary(bot,{'codebase.mr.list':'actor'}),{presets:[],issues:[]},true);try{
  await p.search('codebase repo list');
  await act(async()=>p.control('bytedcli-custom-edit-codebase repo list').props.onClick());
  await act(async()=>p.control('bytedcli-rule-identity').props.onChange({currentTarget:{value:'machine'}}));
  await act(async()=>p.control('bytedcli-rule-form').props.onSubmit({preventDefault(){}}));
  expect(p.control('bytedcli-rule-error')).toBeTruthy();
  expect(p.control('bytedcli-rule-effect').props.value).toBe('undeclared');
  expect(p.control('bytedcli-rule-preview').props['data-effect']).toBe('read');
  expect(initial.bytedcliOperationPolicy.customCommands[0]).not.toHaveProperty('effect');
 }finally{await p.close();}
});
it('edits managed API command parameters and identity without changing its final operation',async()=>{
 const p=await panel(full,(bot:any)=>summary(bot));try{
  await p.search('selfdo.auth.me');
  await act(async()=>p.control('bytedcli-builtin-edit-skill-api.selfdo.auth.me').props.onClick());
  expect(p.control('bytedcli-rule-command').props.value).toBe('skill-api selfdo.auth.me');
  expect(p.control('bytedcli-rule-parameters').props.checked).toBe(true);
  expect(p.control('bytedcli-parameter-flag-0-name').props.value).toBe('--request');
  await act(async()=>p.control('bytedcli-rule-effect').props.onChange({currentTarget:{value:'read'}}));
  await act(async()=>p.control('bytedcli-rule-form').props.onSubmit({preventDefault(){}}));
  expect(p.requests.at(-1).bytedcliOperationPolicy.customCommands[0]).toMatchObject({path:['skill-api','selfdo.auth.me'],rule:'actor',effect:'read'});
  await p.search('selfdo.auth.me');expect(p.visible()).toEqual(['custom.skill-api.selfdo.auth.me']);
 }finally{await p.close();}
});
it('searches the full catalog and custom commands, combines identity filters and preserves hidden rules on edits',async()=>{
 const customCommands=[{path:['new-service','inspect'],rule:'machine'}];
 const initial=parseTriggerUserAuthConfig({...full,bytedcliOperationPolicy:{...full.bytedcliOperationPolicy,customCommands}})!;
 const p=await panel(initial,summary(initial));try{
  expect(p.visible()).not.toContain('codebase.mr.list');
  await p.search('  BYTEDCLI  CODEBASE MR LIST  ');
  expect(p.visible()).toEqual(['codebase.mr.list']);
  expect(p.control('bytedcli-policy-codebase.mr.list').props.value).toBe('machine');
  await act(async()=>p.control('bytedcli-policy-codebase.mr.list').props.onChange({currentTarget:{value:'actor'}}));
  expect(p.requests[0].bytedcliOperationPolicy).toEqual({...initial.bytedcliOperationPolicy,rules:{'codebase.mr.list':'actor','codebase.mr.close':'deny'}});
  await act(async()=>p.control('bytedcli-policy-filter-machine').props.onClick());
  expect(p.visible()).toEqual([]);
  expect(p.control('bytedcli-policy-empty')).toBeDefined();
  await p.search('NEW-SERVICE inspect');
  expect(p.visible()).toEqual(['custom.new-service.inspect']);
  await act(async()=>p.control('bytedcli-policy-filter-all').props.onClick());
  await p.search('codebase.mr.close');
  expect(p.visible()).toEqual(['codebase.mr.close']);
  await p.search('manual_check');
  expect(p.visible()).toEqual(['api-test.rpc-call.picko-troubleshoot','api-test.rpc-call.picko-troubleshoot-ticket']);
  await p.search('no-such-command');
  expect(p.visible()).toEqual([]);
  expect(p.renderer.root.findAllByProps({'data-action':'bytedcli-policy-show-more'})).toHaveLength(0);
 }finally{await p.close();}
});
it('keeps host Git pushes personal while allowing an explicit administrator denial',async()=>{
 const p=await panel(full,summary());try{
  const push=p.control('bytedcli-policy-git.push');
  expect(push.findAllByType('option').map(o=>o.props.value)).toEqual(['','actor','deny']);
  expect(p.control('bytedcli-effective-git.push').props['data-identity']).toBe('actor');
  await act(async()=>push.props.onChange({currentTarget:{value:'deny'}}));
  expect(p.requests.at(-1).bytedcliOperationPolicy.rules['git.push']).toBe('deny');
  expect(p.control('bytedcli-effective-git.push').props['data-enabled']).toBe(false);
 }finally{await p.close();}
});
it('command controls expose true effect and the global floor; writes expose explicit machine exceptions',async()=>{
 const p=await panel(full,summary());try{
  await p.search('codebase');
  const read=p.control('bytedcli-policy-codebase.mr.list');expect(read.props.value).toBe('machine');
  expect(p.control('bytedcli-effective-codebase.mr.list').props['data-identity']).toBe('actor');
  expect(p.control('bytedcli-effective-codebase.repo.list').props['data-enabled']).toBe(false);
  const write=p.control('bytedcli-policy-codebase.mr.close');expect(write.findAllByType('option').map(o=>o.props.value)).toEqual(['','machine','actor','deny']);
  expect(p.control('bytedcli-effect-codebase.mr.close').props['data-effect']).toBe('write');
  await act(async()=>write.props.onChange({currentTarget:{value:'machine'}}));
  expect(p.requests.at(-1).bytedcliOperationPolicy).toEqual(config({'codebase.mr.list':'machine','codebase.mr.close':'machine'}));
  expect(p.control('bytedcli-effective-codebase.mr.close').props['data-identity']).toBe('machine');
  expect(p.renderer.root.findAllByProps({'data-action':'bytedcli-machine-exception-codebase.mr.close'})).toHaveLength(1);
  await act(async()=>read.props.onChange({currentTarget:{value:'actor'}}));
  expect(p.requests.at(-1)).toMatchObject({...full,bytedcliOperationPolicy:config({'codebase.mr.list':'actor','codebase.mr.close':'machine'})});
  await act(async()=>p.control('bytedcli-policy-codebase.mr.close').props.onChange({currentTarget:{value:''}}));
  expect(p.requests.at(-1).bytedcliOperationPolicy.rules).toEqual({'codebase.mr.list':'actor'});
  await act(async()=>p.control('trigger-user-auth-source-default').props.onChange({currentTarget:{value:'platform'}}));
  expect(p.requests.at(-1).bytedcliOperationPolicy.rules).toEqual({'codebase.mr.list':'actor'});
  await act(async()=>p.control('bytedcli-policy-clear').props.onClick());expect(p.requests.at(-1).bytedcliOperationPolicy).toBeNull();
 }finally{await p.close();}
});
it('identity tabs filter explicit Bot rules and filtered edits preserve hidden rules',async()=>{
 const initial={...full,bytedcliOperationPolicy:config({...full.bytedcliOperationPolicy!.rules,'codebase.mr.files':'actor'})};
 const p=await panel(initial,summary(initial));
 const visible=()=>p.renderer.root.findAllByType('select')
  .map(select=>String(select.props['data-action']??'')).filter(action=>action.startsWith('bytedcli-policy-'))
  .map(action=>action.slice('bytedcli-policy-'.length));
 const text=(node:any):string=>typeof node==='string'?node:(node.children??[]).map(text).join('');
 try{
  const all=p.control('bytedcli-policy-filter-all');expect(all.props['aria-selected']).toBe(true);
  const total=BYTEDCLI_OPERATION_CATALOG.filter(row=>row.effect==='read'||row.effect==='write').length;
  expect(visible()).toHaveLength(20);expect(text(all)).toContain(`(${total})`);
  await act(async()=>p.control('bytedcli-policy-filter-machine').props.onClick());
  expect(visible()).toEqual(['codebase.mr.list']);expect(text(p.control('bytedcli-policy-filter-machine'))).toContain('(1)');
  expect(p.control('bytedcli-effective-codebase.mr.list').props['data-identity']).toBe('actor');
  await act(async()=>p.control('bytedcli-policy-filter-actor').props.onClick());
  expect(visible()).toEqual(['codebase.mr.files']);expect(p.requests).toEqual([]);
  await act(async()=>p.control('bytedcli-policy-codebase.mr.files').props.onChange({currentTarget:{value:'machine'}}));
  expect(p.requests).toHaveLength(1);
  expect(p.requests[0].bytedcliOperationPolicy).toEqual(config({...initial.bytedcliOperationPolicy.rules,'codebase.mr.files':'machine'}));
  expect(visible()).toEqual([]);expect(p.control('bytedcli-policy-empty')).toBeDefined();
  expect(text(p.control('bytedcli-policy-filter-actor'))).toContain('(0)');
  await act(async()=>p.control('bytedcli-policy-filter-machine').props.onClick());
  expect(visible().sort()).toEqual(['codebase.mr.files','codebase.mr.list']);
  expect(text(p.control('bytedcli-policy-filter-machine'))).toContain('(2)');
  await act(async()=>p.control('bytedcli-policy-filter-all').props.onClick());
  expect(visible()).toHaveLength(20);
  await p.search('codebase');
  expect(visible()).toContain('codebase.mr.close');expect(visible()).toContain('codebase.repo.list');
 }finally{await p.close();}
});
it('creates an undeclared command even with a fully configured catalog and preserves identity settings', async()=>{
 const allRules=Object.fromEntries(BYTEDCLI_OPERATION_CATALOG.filter(row=>row.effect==='read'||row.effect==='write').map(row=>[row.id,'actor']));
 const initial=parseTriggerUserAuthConfig({...full,bytedcliOperationPolicy:config(allRules)})!;
 const p=await panel(initial,summary(initial));try{
  await act(async()=>p.control('bytedcli-rule-add').props.onClick());
  expect(p.control('bytedcli-rule-save').props.disabled).toBe(true);
  await act(async()=>p.control('bytedcli-rule-command').props.onChange({currentTarget:{value:'bytedcli new-service inspect'}}));
  expect(p.control('bytedcli-rule-identity').props.value).toBe('actor');
  await act(async()=>p.control('bytedcli-rule-identity').props.onChange({currentTarget:{value:'machine'}}));
  expect(p.control('bytedcli-rule-preview').props['data-effect']).toBe('unknown');
  expect(p.control('bytedcli-rule-preview').props['data-identity']).toBe('machine');
  await act(async()=>p.control('bytedcli-rule-form').props.onSubmit({preventDefault(){}}));
  expect(p.requests).toHaveLength(1);
  expect(parseTriggerUserAuthConfig(p.requests[0])).toEqual({...initial,bytedcliOperationPolicy:{...config(allRules),customCommands:[{path:['new-service','inspect'],rule:'machine',effect:'unknown'}]}});
  expect(p.renderer.root.findAllByProps({'data-action':'bytedcli-rule-form'})).toHaveLength(0);
  expect(p.control('bytedcli-custom-row-new-service inspect').props['data-identity']).toBe('machine');
  expect(p.control('bytedcli-custom-row-new-service inspect').type).toBe('tr');
  expect(p.control('bytedcli-custom-row-new-service inspect').parent!.type).toBe('tbody');
 }finally{await p.close();}
});
it('edits parameter declarations and conditional effects and preserves them through inline identity changes',async()=>{
 const command={path:['new-service','inspect'],rule:'machine',parameters:{flags:[{name:'--id',type:'integer',required:true,min:1,max:100}],positionals:[]},effect:'read'};
 const initial=parseTriggerUserAuthConfig({...full,bytedcliOperationPolicy:{...config({}),customCommands:[command]}})!;
 const p=await panel(initial,(bot:any)=>summary(bot,{}));try{
  expect(p.control('bytedcli-effect-custom.new-service.inspect').props['data-effect']).toBe('read');
  await act(async()=>p.control('bytedcli-policy-custom.new-service.inspect').props.onChange({currentTarget:{value:'actor'}}));
  expect(p.requests.at(-1).bytedcliOperationPolicy.customCommands).toEqual([{...command,rule:'actor'}]);
  await act(async()=>p.control('bytedcli-custom-edit-new-service inspect').props.onClick());
  expect(p.control('bytedcli-parameter-flag-0-name').props.value).toBe('--id');
  await act(async()=>p.control('bytedcli-parameter-flag-add').props.onClick());
  await act(async()=>p.control('bytedcli-parameter-flag-1-name').props.onChange({currentTarget:{value:'--check-only'}}));
  await act(async()=>p.control('bytedcli-parameter-flag-1-type').props.onChange({currentTarget:{value:'boolean'}}));
  await act(async()=>p.control('bytedcli-rule-effect').props.onChange({currentTarget:{value:'conditional'}}));
  await act(async()=>p.control('bytedcli-effect-condition-0-flag').props.onChange({currentTarget:{value:'--check-only'}}));
  await act(async()=>p.control('bytedcli-effect-condition-0-equals').props.onChange({currentTarget:{value:'true'}}));
  await act(async()=>p.control('bytedcli-rule-form').props.onSubmit({preventDefault(){}}));
  const saved=p.requests.at(-1).bytedcliOperationPolicy.customCommands[0];
  expect(saved).toMatchObject({rule:'actor',parameters:{flags:[...command.parameters.flags,{name:'--check-only',type:'boolean'}],positionals:[]},effect:{default:'write',rules:[{flag:'--check-only',equals:'true',effect:'read'}]}});
  expect(p.control('bytedcli-effect-custom.new-service.inspect').props['data-effect']).toBe('conditional');
 }finally{await p.close();}
});
it('custom and built-in commands share the table, explicit identity filters and row editing',async()=>{
 const customCommands=[{path:['new-service','inspect'],rule:'machine'},{path:['new-service','lookup'],rule:'actor'}];
 const initial=parseTriggerUserAuthConfig({...full,bytedcliOperationPolicy:{...config(full.bytedcliOperationPolicy!.rules),customCommands}})!;
 const global=parseBytedcliOperationPolicy({...config({}),customCommands:[{path:['new-service','inspect'],rule:'actor'},{path:['host-service','get'],rule:'deny'}]});
 const status=(bot:any)=>projectBytedcliOperationPolicyStatus({revision:'unified',policy:global},bot.bytedcliOperationPolicy,true);
 const p=await panel(initial,status);
 const visible=()=>p.renderer.root.findAllByType('select').map(select=>select.props['data-action']).filter(action=>String(action).startsWith('bytedcli-policy-'));
 const text=(node:any):string=>typeof node==='string'?node:(node.children??[]).map(text).join('');
 try{
  const table=p.renderer.root.findAllByType('table');expect(table).toHaveLength(1);
  expect(table[0]!.findAllByProps({'data-action':'bytedcli-custom-row-new-service inspect'})).toHaveLength(1);
  expect(p.renderer.root.findAllByProps({'data-action':'bytedcli-custom-list'})).toHaveLength(0);
  const total=BYTEDCLI_OPERATION_CATALOG.filter(row=>row.effect==='read'||row.effect==='write').length;
  expect(text(p.control('bytedcli-policy-filter-all'))).toContain(`(${total+3})`);
  expect(p.control('bytedcli-custom-row-new-service inspect').props['data-identity']).toBe('actor');
  expect(p.control('bytedcli-custom-row-host-service get').props['data-enabled']).toBe(false);
  await act(async()=>p.control('bytedcli-policy-filter-machine').props.onClick());
  expect(visible().sort()).toEqual(['bytedcli-policy-codebase.mr.list','bytedcli-policy-custom.new-service.inspect']);
  expect(text(p.control('bytedcli-policy-filter-machine'))).toContain('(2)');
  await act(async()=>p.control('bytedcli-policy-custom.new-service.inspect').props.onChange({currentTarget:{value:'actor'}}));
  expect(p.requests.at(-1).bytedcliOperationPolicy).toEqual({...initial.bytedcliOperationPolicy,customCommands:customCommands.map(row=>({...row,rule:'actor'}))});
  expect(visible()).toEqual(['bytedcli-policy-codebase.mr.list']);
  await act(async()=>p.control('bytedcli-policy-filter-actor').props.onClick());
  expect(visible().sort()).toEqual(['bytedcli-policy-custom.new-service.inspect','bytedcli-policy-custom.new-service.lookup']);
  expect(text(p.control('bytedcli-policy-filter-actor'))).toContain('(2)');
  await act(async()=>p.control('bytedcli-custom-edit-new-service inspect').props.onClick());
  expect(p.control('bytedcli-rule-command').props.value).toBe('new-service inspect');
  await act(async()=>p.control('bytedcli-rule-cancel').props.onClick());
  await act(async()=>p.control('bytedcli-custom-delete-new-service inspect').props.onClick());
  expect(p.requests.at(-1).bytedcliOperationPolicy.customCommands).toEqual([{path:['new-service','lookup'],rule:'actor'}]);
  await act(async()=>p.control('bytedcli-policy-filter-all').props.onClick());
  expect(p.control('bytedcli-custom-row-new-service inspect')).toBeDefined();
  expect(p.control('bytedcli-policy-custom.new-service.inspect').props.value).toBe('');
  expect(p.control('bytedcli-custom-row-new-service inspect').props['data-identity']).toBe('actor');
 }finally{await p.close();}
});
it('custom path validation blocks catalog ancestors, control commands and duplicates while cancelling keeps storage unchanged',async()=>{
 const initial={...full,bytedcliOperationPolicy:{...config(full.bytedcliOperationPolicy!.rules),customCommands:[{path:['new-service','inspect'],rule:'actor'}]}};
 const p=await panel(initial,summary(initial));try{
  await act(async()=>p.control('bytedcli-rule-add').props.onClick());
  for(const value of ['codebase mr','new-service login','new-service *','new-service inspect']){
   await act(async()=>p.control('bytedcli-rule-command').props.onChange({currentTarget:{value}}));
   expect(p.control('bytedcli-rule-save').props.disabled).toBe(true);
   expect(p.control('bytedcli-rule-validation').props.role).toBe('alert');
   await act(async()=>p.control('bytedcli-rule-form').props.onSubmit({preventDefault(){}}));
  }
  await act(async()=>p.control('bytedcli-rule-command').props.onChange({currentTarget:{value:'new-service future'}}));
  expect(p.control('bytedcli-rule-save').props.disabled).toBe(false);
  await act(async()=>p.control('bytedcli-rule-cancel').props.onClick());expect(p.requests).toEqual([]);
 }finally{await p.close();}
});
it('edits custom paths and deletes Bot rules while showing inherited global restrictions',async()=>{
 const global=parseBytedcliOperationPolicy({...config({}),customCommands:[{path:['new-service'],rule:'actor'}]});
 const initial={...full,bytedcliOperationPolicy:{...config(full.bytedcliOperationPolicy!.rules),customCommands:[{path:['new-service','inspect'],rule:'machine'}]}};
 const status=(bot:any)=>projectBytedcliOperationPolicyStatus({revision:'custom',policy:global},bot.bytedcliOperationPolicy,true);
 const p=await panel(initial,status);try{
  expect(p.control('bytedcli-custom-row-new-service inspect').props['data-identity']).toBe('actor');
  await act(async()=>p.control('bytedcli-custom-edit-new-service inspect').props.onClick());
  expect(p.control('bytedcli-rule-command').props.value).toBe('new-service inspect');
  // Identity-only rows keep their undeclared effect on open, so saving an
  // unchanged form is disabled; changing the path still resets to unknown.
  expect(p.control('bytedcli-rule-save').props.disabled).toBe(true);
  await act(async()=>p.control('bytedcli-rule-command').props.onChange({currentTarget:{value:'new-service future'}}));
  await act(async()=>p.control('bytedcli-rule-form').props.onSubmit({preventDefault(){}}));
  expect(p.requests.at(-1).bytedcliOperationPolicy.customCommands).toEqual([{path:['new-service','future'],rule:'machine',effect:'unknown'}]);
  expect(p.control('bytedcli-custom-row-new-service future').props['data-identity']).toBe('actor');
  await act(async()=>p.control('bytedcli-custom-delete-new-service future').props.onClick());
  expect(p.requests.at(-1).bytedcliOperationPolicy).toEqual(config(full.bytedcliOperationPolicy!.rules));
  expect(p.control('bytedcli-custom-row-new-service').props['data-identity']).toBe('actor');
  expect(p.renderer.root.findAllByProps({'data-action':'bytedcli-custom-delete-new-service'})).toHaveLength(0);
 }finally{await p.close();}
});
it('failed custom saves roll back and retain the draft', async()=>{
 const p=await panel(full,summary(),undefined,true);try{
  await act(async()=>p.control('bytedcli-rule-add').props.onClick());
  await act(async()=>p.control('bytedcli-rule-command').props.onChange({currentTarget:{value:'new-service inspect'}}));
  await act(async()=>p.control('bytedcli-rule-identity').props.onChange({currentTarget:{value:'deny'}}));
  await act(async()=>p.control('bytedcli-rule-form').props.onSubmit({preventDefault(){}}));
  expect(p.requests).toHaveLength(1);
  expect(p.renderer.root.findAllByProps({'data-action':'bytedcli-custom-row-new-service inspect'})).toHaveLength(0);
  expect(p.control('bytedcli-rule-command').props.value).toBe('new-service inspect');expect(p.control('bytedcli-rule-identity').props.value).toBe('deny');
  expect(p.control('bytedcli-rule-error').props.role).toBe('alert');expect(p.control('bytedcli-rule-save').props.disabled).toBe(false);
 }finally{await p.close();}
});
it('old hosts block custom creation while still allowing built-in rule editing',async()=>{
 const status={...summary(),customCommandsSupported:undefined};
 const p=await panel(full,status);try{
  await p.search('codebase');
  expect(p.control('bytedcli-rule-add').props.disabled).toBe(true);
  await act(async()=>p.control('bytedcli-rule-add').props.onClick());expect(p.renderer.root.findAllByProps({'data-action':'bytedcli-rule-form'})).toHaveLength(0);
  await act(async()=>p.control('bytedcli-policy-codebase.mr.close').props.onChange({currentTarget:{value:'actor'}}));
  expect(p.requests).toHaveLength(1);
 }finally{await p.close();}
});
it('built-in edits and identity mode changes retain custom commands; failed deletion rolls back',async()=>{
 const customCommands=[{path:['new-service','inspect'],rule:'machine'}];
 const initial={...full,bytedcliOperationPolicy:{...config(full.bytedcliOperationPolicy!.rules),customCommands}};
 const p=await panel(initial,summary(initial));try{
  await p.search('codebase');
  await act(async()=>p.control('bytedcli-policy-codebase.mr.close').props.onChange({currentTarget:{value:'actor'}}));
  expect(p.requests.at(-1).bytedcliOperationPolicy.customCommands).toEqual(customCommands);
  await act(async()=>p.control('cli-identity-mode-machine').props.onClick());expect(p.requests.at(-1).bytedcliOperationPolicy.customCommands).toEqual(customCommands);
  await act(async()=>p.control('cli-identity-mode-mixed').props.onClick());
  await p.search('');expect(p.control('bytedcli-custom-row-new-service inspect')).toBeDefined();
 }finally{await p.close();}
 const failed=await panel(initial,summary(initial),undefined,true);try{
  await act(async()=>failed.control('bytedcli-custom-delete-new-service inspect').props.onClick());
  expect(failed.control('bytedcli-custom-row-new-service inspect')).toBeDefined();expect(failed.control('bytedcli-rule-error').props.role).toBe('alert');
 }finally{await failed.close();}
});
it.each([
 {label:'missing policy',initial:undefined,mode:'machine'},
 {label:'disabled policy with saved mixed rules',initial:{...full,enabled:false},mode:'machine'},
 {label:'missing enabled with mixed rules',initial:{...full,enabled:undefined},mode:'machine'},
 {label:'legacy sender policy',initial:{enabled:true,tools:['bytedcli']},mode:'actor'},
 {label:'explicit sender policy with saved rules',initial:{...full,bytecloudExecution:'trigger-user'},mode:'actor'},
 {label:'mixed enum without ByteCloud',initial:{...full,capabilities:['lark-user']},mode:'actor'},
])('renders the effective $mode mode without saving or exposing dormant rules ($label)',async({initial,mode})=>{
 const p=await panel(initial,summary());try{
  expect(p.control(`cli-identity-mode-${mode}`).props['aria-checked']).toBe(true);
  expect(p.renderer.root.findAllByProps({'data-action':'bytedcli-policy-table'})).toHaveLength(0);
  expect(p.renderer.root.findAllByProps({'data-action':'bytedcli-policy-plugin-preset'})).toHaveLength(0);
  expect(p.requests).toEqual([]);if(mode==='machine')expect(p.reads).toEqual([]);
  if(initial?.tools && !initial?.capabilities)expect(p.renderer.root.findAllByProps({'data-action':'trigger-user-auth-lark-user-native-note'})).toHaveLength(0);
 }finally{await p.close();}
});
it('switching between three modes preserves command rules and hidden identity settings',async()=>{
 const p=await panel(full,summary());try{
  expect(p.control('cli-identity-mode-mixed').props['aria-checked']).toBe(true);
  await act(async()=>p.control('cli-identity-mode-machine').props.onClick());
  expect(p.requests.at(-1)).toEqual({...full,enabled:false});
  expect(p.renderer.root.findAllByProps({'data-action':'bytedcli-policy-table'})).toHaveLength(0);
  await act(async()=>p.control('cli-identity-mode-actor').props.onClick());
  expect(p.requests.at(-1)).toMatchObject({...full,bytecloudExecution:'trigger-user'});
  expect(p.renderer.root.findAllByProps({'data-action':'bytedcli-policy-table'})).toHaveLength(0);
  await act(async()=>p.control('cli-identity-mode-mixed').props.onClick());
  expect(p.requests.at(-1)).toMatchObject(full);
  expect(p.control('bytedcli-policy-state').props['data-state']).toBe('ready');
  await p.search('codebase');
  expect(p.control('bytedcli-policy-codebase.mr.list').props.value).toBe('machine');
 }finally{await p.close();}
});
it('choosing mixed mode adds required ByteCloud without changing other capabilities',async()=>{
 const p=await panel({...full,capabilities:['lark-user']},summary());try{
  await act(async()=>p.control('cli-identity-mode-mixed').props.onClick());
  expect(p.requests.at(-1)).toMatchObject({...full,capabilities:['lark-user','bytecloud']});
  expect(p.control('bytedcli-policy-state').props['data-state']).toBe('ready');
  expect(p.control('trigger-user-auth-capability-bytecloud').props.disabled).toBe(true);
  await act(async()=>p.control('trigger-user-auth-capability-bytecloud').props.onChange({currentTarget:{checked:false}}));
  expect(p.requests).toHaveLength(1);
 }finally{await p.close();}
});
it('editing sender capabilities cannot silently reactivate an old mixed enum',async()=>{
 const p=await panel({...full,capabilities:['lark-user']},summary());try{
  await act(async()=>p.control('trigger-user-auth-capability-bytecloud').props.onChange({currentTarget:{checked:true}}));
  expect(p.requests.at(-1)).toMatchObject({enabled:true,bytecloudExecution:'trigger-user',capabilities:['lark-user','bytecloud'],bytedcliOperationPolicy:full.bytedcliOperationPolicy});
  expect(p.control('cli-identity-mode-actor').props['aria-checked']).toBe(true);
  expect(p.renderer.root.findAllByProps({'data-action':'bytedcli-policy-table'})).toHaveLength(0);
 }finally{await p.close();}
});
it.each([
 {tools:['lark-cli'],capabilities:['lark-user'],mixedCapabilities:['lark-user','bytecloud'],mixedNative:false},
 {tools:['bytedcli'],capabilities:['bytecloud','meego'],mixedCapabilities:['bytecloud','meego'],mixedNative:false},
 {tools:[],capabilities:[],mixedCapabilities:['bytecloud'],mixedNative:true},
])('legacy tools $tools keep scope and Lark behavior until ByteCloud is explicitly added',async({tools,capabilities,mixedCapabilities,mixedNative})=>{
 const initial=botDefaultsPayload({larkAppId:'cli_dashboard_policy'} as any,{triggerUserAuth:{...full,capabilities:undefined,tools,bytecloudExecution:'trigger-user'}} as any).triggerUserAuth;
 const p=await panel(initial,summary());try{
  for(const cap of ['lark-user','bytecloud','meego'])expect(p.control(`trigger-user-auth-capability-${cap}`).props.checked).toBe(capabilities.includes(cap));
  await act(async()=>p.control('trigger-user-auth-source-default').props.onChange({currentTarget:{value:'platform'}}));
  expect([...capabilitiesOf(parseTriggerUserAuthConfig(p.requests.at(-1)))]).toEqual(capabilities);
  expect(larkUserNative(parseTriggerUserAuthConfig(p.requests.at(-1)))).toBe(false);
  await act(async()=>p.control('cli-identity-mode-machine').props.onClick());
  await act(async()=>p.control('cli-identity-mode-actor').props.onClick());
  expect([...capabilitiesOf(parseTriggerUserAuthConfig(p.requests.at(-1)))]).toEqual(capabilities);
  expect(larkUserNative(parseTriggerUserAuthConfig(p.requests.at(-1)))).toBe(false);
  expect(p.requests.at(-1).bytedcliOperationPolicy).toEqual(full.bytedcliOperationPolicy);
  await act(async()=>p.control('cli-identity-mode-mixed').props.onClick());
  expect([...capabilitiesOf(parseTriggerUserAuthConfig(p.requests.at(-1)))]).toEqual(mixedCapabilities);
  expect(larkUserNative(parseTriggerUserAuthConfig(p.requests.at(-1)))).toBe(mixedNative);
 }finally{await p.close();}
});
it('mixed mode refreshes host rules after the policy save has committed',async()=>{
 let commit!:()=>void;const gate=new Promise<void>(resolve=>{commit=resolve;});
 const p=await panel({...full,bytecloudExecution:'trigger-user'},(saved:any)=>saved.bytecloudExecution==='read-machine-write-actor'?summary(saved):undefined,undefined,false,gate);
 try{
  await act(async()=>p.control('cli-identity-mode-mixed').props.onClick());
  expect(p.control('cli-identity-mode-mixed').props['aria-checked']).toBe(true);
  await p.search('codebase');
  expect(p.control('bytedcli-policy-codebase.mr.list').props.disabled).toBe(true);
  await act(async()=>commit());
  expect(p.control('bytedcli-policy-state').props['data-state']).toBe('ready');
  expect(p.control('bytedcli-policy-codebase.mr.list').props.disabled).toBe(false);
  expect(p.control('bytedcli-effective-codebase.mr.list').props['data-identity']).toBe('actor');
 }finally{commit();await p.close();}
});
it('failed mode changes roll back to machine with all saved rules hidden',async()=>{
 const p=await panel({...full,enabled:false},summary(),undefined,true);try{
  await act(async()=>p.control('cli-identity-mode-mixed').props.onClick());
  expect(p.control('cli-identity-mode-machine').props['aria-checked']).toBe(true);
  expect(p.renderer.root.findAllByProps({'data-action':'bytedcli-policy-table'})).toHaveLength(0);
  expect(p.requests.at(-1)).toMatchObject(full);
 }finally{await p.close();}
});
it.each([{label:'old daemon',status:undefined},{label:'v1 daemon',status:{...summary(),schema:'botmux.bytedcli-operation-policy-status.v1'}},{label:'unknown catalog',status:{...summary(),catalogVersion:'old'}},{label:'invalid global',status:{...summary(),global:{state:'invalid',revision:'invalid',errorCode:'operation_policy_invalid'}}}])('unavailable or invalid host state blocks rule saves but permits emergency disable ($label)',async ({status})=>{
 const p=await panel(full,status);try{
  await p.search('codebase');
  const select=p.control('bytedcli-policy-codebase.mr.list');expect(select.props.disabled).toBe(true);
  expect(p.control('bytedcli-rule-add').props.disabled).toBe(true);
  await act(async()=>p.control('bytedcli-rule-add').props.onClick());
  expect(p.renderer.root.findAllByProps({'data-action':'bytedcli-rule-form'})).toHaveLength(0);
  await act(async()=>select.props.onChange({currentTarget:{value:'deny'}}));expect(p.requests).toEqual([]);
  await act(async()=>p.control('bytedcli-policy-clear').props.onClick());expect(p.requests).toEqual([]);
  await act(async()=>p.control('cli-identity-mode-machine').props.onClick());expect(p.requests.at(-1).enabled).toBe(false);
  expect(p.control('cli-identity-mode-machine').props['aria-checked']).toBe(true);
  expect(p.renderer.root.findAllByProps({'data-action':'bytedcli-policy-table'})).toHaveLength(0);
 }finally{await p.close();}
});
let ipc:IpcServerHandle, root:string, botsFile:string, policyFile:string;
const previousBotsConfig=process.env.BOTS_CONFIG;
beforeAll(async()=>{
 root=mkdtempSync(join(tmpdir(),'dashboard-policy-'));botsFile=join(root,'bots.json');process.env.BOTS_CONFIG=botsFile;
 writeFileSync(botsFile,JSON.stringify([{larkAppId:'cli_dashboard_policy',larkAppSecret:'fake',cliId:'codex',triggerUserAuth:full}]));
 __testOnly_resetBotRegistry();loadBotConfigs().forEach(registerBot);setLarkAppId('cli_dashboard_policy');
 const base=bytedcliTrustedHostLayout();const privateRoot=join(root,'trusted-private');
 ipc=await startIpcServer({port:0,host:'127.0.0.1',bytedcliHostLayout:Object.freeze({...base,privateRoot,auditRoot:join(privateRoot,'audit')})});
 policyFile=join(privateRoot,'policy','operation-policy.json');
});
afterAll(async()=>{await ipc?.close();setLarkAppId('');__testOnly_resetBotRegistry();rmSync(root,{recursive:true,force:true});if(previousBotsConfig===undefined)delete process.env.BOTS_CONFIG;else process.env.BOTS_CONFIG=previousBotsConfig;});
const get=async()=>await (await fetch(`http://127.0.0.1:${ipc.port}/api/bot-trigger-user-auth-status`)).json();
const put=async(value:any)=>fetch(`http://127.0.0.1:${ipc.port}/api/bot-trigger-user-auth`,{method:'PUT',body:JSON.stringify({triggerUserAuth:value})});
it('status getters leave actor-all and unselected ByteCloud inert while dormant strict preview reads the fixed root',async()=>{
 const privateRoot=join(root,'getter-private'),reader=createBytedcliHostOperationPolicyReader(privateRoot);let reads=0;
 const broker=new BytedcliBroker({operationPolicy:()=>{reads++;return reader();},authority:async()=>{throw new Error('no authority from status');},
  executor:{execute:async()=>{throw new Error('no execution from status');},retireSession:async()=>{},close:async()=>{}}});
 try{
  expect(broker.operationPolicyStatus({...full,bytecloudExecution:'trigger-user'})).toBeUndefined();
  expect(broker.operationPolicyStatus({...full,capabilities:['lark-user']})).toBeUndefined();
  expect(broker.operationPolicyStatus()).toBeUndefined();expect(reads).toBe(0);expect(existsSync(privateRoot)).toBe(false);
  expect(broker.operationPolicyStatus({...full,enabled:false})).toMatchObject({active:false,global:{state:'default'}});
  expect(reads).toBe(1);expect(existsSync(join(privateRoot,'policy'))).toBe(true);
 }finally{await broker.close();}
});
it('legacy HTTP status does not initialize host policy files; selected dormant strict mode offers inactive preview',async()=>{
 const cfg=getBot('cli_dashboard_policy').config,original=cfg.triggerUserAuth;
 try{
  cfg.triggerUserAuth={...full,bytecloudExecution:'trigger-user'};
  expect((await get()).bytedcliOperationPolicy).toBeUndefined();expect(existsSync(join(root,'trusted-private'))).toBe(false);
  cfg.triggerUserAuth={...full,capabilities:['lark-user']};
  expect((await get()).bytedcliOperationPolicy).toBeUndefined();expect(existsSync(join(root,'trusted-private'))).toBe(false);
  cfg.triggerUserAuth={...full,enabled:false};
  expect((await get()).bytedcliOperationPolicy).toMatchObject({active:false,global:{state:'default'}});
 }finally{cfg.triggerUserAuth=original;}
});
it('status shares the trusted runtime root, projects restrictions and sanitizes invalid host configuration',async()=>{
 const first=(await get()).bytedcliOperationPolicy;expect(first).toMatchObject({schema:'botmux.bytedcli-operation-policy-status.v2',global:{state:'default'},botRules:{'codebase.mr.close':'deny'}});
 writeFileSync(policyFile,JSON.stringify(config({'codebase.mr.list':'actor','codebase.repo.list':'deny'})),{mode:0o600});
 const second=(await get()).bytedcliOperationPolicy;expect(second.global.revision).not.toBe(first.global.revision);
 expect(second.effectiveEntries.find((r:any)=>r.operationId==='codebase.mr.list')).toMatchObject({effect:'read',enabled:true,identity:'actor'});
 expect(second.effectiveEntries.find((r:any)=>r.operationId==='codebase.repo.list')).toMatchObject({enabled:false});
 writeFileSync(policyFile,JSON.stringify({error:root,token:'private-error-token'}));
 const invalid=(await get()).bytedcliOperationPolicy;expect(invalid.global).toMatchObject({state:'invalid',errorCode:'operation_policy_invalid'});expect(invalid.effectiveEntries).toEqual([]);
 const serialized=JSON.stringify(invalid);expect(serialized).not.toContain(root);expect(serialized).not.toContain('private-error-token');
 expect((await put({enabled:false})).status).toBe(200);
 const next=policyFile+'.next';writeFileSync(next,JSON.stringify(config({})),{mode:0o600});renameSync(next,policyFile);expect((await get()).bytedcliOperationPolicy).toMatchObject({active:false,global:{state:'valid'}});
});
it('actual old-client updates retain rules; explicit null clears, and invalid policy updates are atomic',async()=>{
 const stored=()=>JSON.parse(readFileSync(botsFile,'utf8'))[0].triggerUserAuth;
 expect((await put({enabled:false,bytedcliOperationPolicy:full.bytedcliOperationPolicy})).status).toBe(200);
 expect((await put({gitCommitIdentity:false})).status).toBe(200);expect(stored().bytedcliOperationPolicy).toEqual(full.bytedcliOperationPolicy);
 for(const bad of [config({'unknown.read':'actor'}),{...config({}),catalogVersion:'bad'},{...config({'codebase.mr.close':'machine'}),schema:'botmux.bytedcli-operation-policy.v1'}]){
  const before=readFileSync(botsFile,'utf8');expect((await put({bytedcliOperationPolicy:bad})).status).toBe(400);expect(readFileSync(botsFile,'utf8')).toBe(before);
 }
 expect((await put({bytedcliOperationPolicy:null})).status).toBe(200);expect(stored()).not.toHaveProperty('bytedcliOperationPolicy');expect(stored()).toMatchObject({enabled:false,allowOwnerActor:true,dispatchOnly:full.dispatchOnly});
});
it('real HTTP custom create/edit/delete persists atomically and old clients preserve definitions',async()=>{
 const before=readFileSync(botsFile,'utf8'),cfg=getBot('cli_dashboard_policy').config,previous=cfg.triggerUserAuth;
 const customCommands=[{path:['new-service','inspect'],rule:'machine'}];
 const definition={...config({'codebase.mr.list':'actor'}),customCommands};
 const stored=()=>JSON.parse(readFileSync(botsFile,'utf8'))[0].triggerUserAuth;
 try{
  expect((await put({bytedcliOperationPolicy:definition})).status).toBe(200);
  expect(stored().bytedcliOperationPolicy).toEqual(definition);
  expect((await get()).bytedcliOperationPolicy).toMatchObject({customCommandsSupported:true,botCustomCommands:customCommands});
  expect((await put({gitCommitIdentity:false})).status).toBe(200);expect(stored().bytedcliOperationPolicy).toEqual(definition);
  const persisted=readFileSync(botsFile,'utf8');
  for(const custom of [[...customCommands,...customCommands],[{path:['auth','login'],rule:'machine'}],[{path:['codebase','mr'],rule:'machine'}]]){
   expect((await put({bytedcliOperationPolicy:{...definition,customCommands:custom}})).status).toBe(400);expect(readFileSync(botsFile,'utf8')).toBe(persisted);
  }
  const changed={...definition,customCommands:[{path:['new-service','future'],rule:'deny'}]};
  expect((await put({bytedcliOperationPolicy:changed})).status).toBe(200);expect(stored().bytedcliOperationPolicy).toEqual(changed);
  expect((await put({bytedcliOperationPolicy:{...changed,customCommands:[]}})).status).toBe(200);
  expect(stored().bytedcliOperationPolicy).toEqual(config({'codebase.mr.list':'actor'}));
 }finally{writeFileSync(botsFile,before);cfg.triggerUserAuth=previous;}
});

it('writes saved by the real HTTP route keep machine effect and migrate valid legacy rules atomically',async()=>{
 expect((await put({bytedcliOperationPolicy:config({'codebase.mr.close':'machine'})})).status).toBe(200);
 const machine=(await get()).bytedcliOperationPolicy;
 expect(machine.effectiveEntries.find((row:any)=>row.operationId==='codebase.mr.close')).toMatchObject({effect:'write',identity:'machine',enabled:true});
 const legacy={...config({'codebase.mr.close':'actor','codebase.mr.list':'machine'}),schema:'botmux.bytedcli-operation-policy.v1',catalogVersion:'2026-11-26.1'};
 expect((await put({bytedcliOperationPolicy:legacy})).status).toBe(200);
 expect(JSON.parse(readFileSync(botsFile,'utf8'))[0].triggerUserAuth.bytedcliOperationPolicy).toEqual(config(legacy.rules));
});
it('global actor floors remain visible when a write row saves machine',async()=>{
 const p=await panel(full,summary(full,{'codebase.mr.close':'actor'}));try{
  await p.search('codebase');
  await act(async()=>p.control('bytedcli-policy-codebase.mr.close').props.onChange({currentTarget:{value:'machine'}}));
  expect(p.requests.at(-1).bytedcliOperationPolicy.rules['codebase.mr.close']).toBe('machine');
  expect(p.control('bytedcli-effective-codebase.mr.close').props['data-identity']).toBe('actor');
  expect(p.renderer.root.findAllByProps({'data-action':'bytedcli-machine-exception-codebase.mr.close'})).toHaveLength(0);
 }finally{await p.close();}
});
const supportDeclaration=()=>parsePluginBytedcliOperationPresets({schema:'botmux.bytedcli-operation-presets.v1',presets:[{id:'support',title:'Shared support',description:'Reviewed shared commands',policy:config({'codebase.mr.close':'machine','codebase.mr.list':'actor'})}]});
function installSupportPreset(){
 const now=new Date().toISOString();upsertInstalledPlugin({id:'support',packageName:'botmux-plugin-support',version:'1.0.0',source:{type:'local',spec:root},manifest:{schemaVersion:1,id:'support'},contributions:{bytedcliOperationPresets:supportDeclaration()},installedAt:now,updatedAt:now});
 return readPluginBytedcliOperationPresets({plugins:['support']},{});
}
it('renders external plugin presets, applies only a source reference and keeps global floors visible',async()=>{
 const presets=installSupportPreset(),row=presets.presets[0]!;
 const p=await panel(full,summary(full,{'codebase.mr.close':'actor'}),presets);
 try{
  await p.search('codebase');
  const buttons=p.renderer.root.findAllByProps({'data-action':'bytedcli-policy-plugin-preset'});expect(buttons).toHaveLength(1);
  await act(async()=>buttons[0]!.props.onClick());
  expect(p.requests).toEqual([{bytedcliOperationPreset:{pluginId:'support',presetId:'support',revision:row.revision}}]);
  expect(p.control('bytedcli-policy-codebase.mr.close').props.value).toBe('machine');
  expect(p.control('bytedcli-effective-codebase.mr.close').props['data-identity']).toBe('actor');
  expect(p.control('bytedcli-policy-codebase.mr.list').props.value).toBe('actor');
 }finally{await p.close();removeInstalledPlugin('support');}
});
it('has no built-in business preset when no enabled plugin contributes one',async()=>{
 const p=await panel(full,summary());try{
  expect(p.renderer.root.findAllByProps({'data-action':'bytedcli-policy-plugin-preset'})).toHaveLength(0);
  expect(p.renderer.root.findAllByProps({'data-action':'bytedcli-policy-mix-preset'})).toHaveLength(0);
 }finally{await p.close();}
});
it('a stale preset application keeps the current rules and does not retry the write',async()=>{
 const presets=installSupportPreset(),p=await panel(full,summary(),presets,true);
 try{
  await p.search('codebase');
  await act(async()=>p.control('bytedcli-policy-plugin-preset').props.onClick());
  expect(p.requests).toHaveLength(1);expect(p.control('bytedcli-policy-codebase.mr.close').props.value).toBe('deny');
 }finally{await p.close();removeInstalledPlugin('support');}
});
it('HTTP applies an installed bound preset from the latest disk settings and rejects stale or removed sources',async()=>{
 const cfg=getBot('cli_dashboard_policy').config,original=cfg.triggerUserAuth,originalPlugins=cfg.plugins;
 const before=readFileSync(botsFile,'utf8');installSupportPreset();cfg.plugins=['support'];
 try{
  const disk=JSON.parse(before);disk[0].plugins=['support'];disk[0].triggerUserAuth={...full,allowSpeakerSwitch:true};writeFileSync(botsFile,JSON.stringify(disk));
  const status=await get();expect(status.bytedcliOperationPresets.presets).toHaveLength(1);const row=status.bytedcliOperationPresets.presets[0];
  const ref={pluginId:row.pluginId,presetId:row.id,revision:row.revision};
  const apply=(body:any)=>fetch(`http://127.0.0.1:${ipc.port}/api/bot-trigger-user-auth`,{method:'PUT',body:JSON.stringify(body)});
  const response=await apply({bytedcliOperationPreset:ref});expect(response.status).toBe(200);
  const saved=(await response.json()).triggerUserAuth;expect(saved).toMatchObject({credentialSource:full.credentialSource,capabilities:full.capabilities,dispatchOnly:full.dispatchOnly,allowSpeakerSwitch:true});
  expect(saved.bytedcliOperationPolicy).toEqual(config({'codebase.mr.close':'machine','codebase.mr.list':'actor'}));
  const persisted=readFileSync(botsFile,'utf8');
  expect((await apply({bytedcliOperationPreset:{...ref,revision:'sha256:'+'a'.repeat(43)}})).status).toBe(409);
  expect((await apply({bytedcliOperationPreset:ref,triggerUserAuth:full})).status).toBe(400);
  const record=readPluginRegistry().plugins.support!;upsertInstalledPlugin({...record,version:'1.0.1'});
  expect((await apply({bytedcliOperationPreset:ref})).status).toBe(409);
  removeInstalledPlugin('support');expect((await apply({bytedcliOperationPreset:ref})).status).toBe(409);
  expect(readFileSync(botsFile,'utf8')).toBe(persisted);
 }finally{writeFileSync(botsFile,before);cfg.triggerUserAuth=original;cfg.plugins=originalPlugins;removeInstalledPlugin('support');}
});
it('HTTP discovery and application use fresh global and bot bindings after another process disables a plugin',async()=>{
 const cfg=getBot('cli_dashboard_policy').config,originalAuth=cfg.triggerUserAuth,originalPlugins=cfg.plugins;
 const before=readFileSync(botsFile,'utf8'),globalPath=globalConfigPath(),previousGlobal=existsSync(globalPath)?readFileSync(globalPath,'utf8'):undefined;
 installSupportPreset();
 try{
  const disk=JSON.parse(before);disk[0].plugins=[];disk[0].triggerUserAuth=full;writeFileSync(botsFile,JSON.stringify(disk));cfg.triggerUserAuth=full;cfg.plugins=['support'];
  writeFileSync(globalPath,JSON.stringify({plugins:['support']}));invalidateGlobalConfigCache();expect(readGlobalConfig().plugins).toEqual(['support']);
  const row=(await get()).bytedcliOperationPresets.presets[0],ref={pluginId:row.pluginId,presetId:row.id,revision:row.revision};
  writeFileSync(globalPath,JSON.stringify({plugins:[]}));
  const response=await fetch(`http://127.0.0.1:${ipc.port}/api/bot-trigger-user-auth`,{method:'PUT',body:JSON.stringify({bytedcliOperationPreset:ref})});
  expect(response.status).toBe(409);expect((await get()).bytedcliOperationPresets.presets).toEqual([]);
  expect(JSON.parse(readFileSync(botsFile,'utf8'))[0].triggerUserAuth.bytedcliOperationPolicy).toEqual(full.bytedcliOperationPolicy);
 }finally{
  writeFileSync(botsFile,before);cfg.triggerUserAuth=originalAuth;cfg.plugins=originalPlugins;removeInstalledPlugin('support');
  if(previousGlobal===undefined)rmSync(globalPath,{force:true});else writeFileSync(globalPath,previousGlobal);invalidateGlobalConfigCache();
 }
});
it('HTTP keeps manual policy status and healthy presets available when unrelated MCP metadata is corrupt',async()=>{
 const cfg=getBot('cli_dashboard_policy').config,originalAuth=cfg.triggerUserAuth;
 const before=readFileSync(botsFile,'utf8');installSupportPreset();const registryFile=pluginRegistryPath(),registryBytes=readFileSync(registryFile,'utf8');
 try{
  const disk=JSON.parse(before);disk[0].plugins=['support'];disk[0].triggerUserAuth=full;writeFileSync(botsFile,JSON.stringify(disk));cfg.triggerUserAuth=full;
  const registry=JSON.parse(registryBytes);registry.plugins.broken={...registry.plugins.support,id:'broken',manifest:{schemaVersion:1,id:'broken'},contributions:{mcp:{token:'private-mcp-secret'}}};
  writeFileSync(registryFile,JSON.stringify(registry));
  const response=await fetch(`http://127.0.0.1:${ipc.port}/api/bot-trigger-user-auth-status`);expect(response.status).toBe(200);
  const status=await response.json();expect(status.bytedcliOperationPolicy.schema).toBe('botmux.bytedcli-operation-policy-status.v2');
  expect(status.bytedcliOperationPresets.presets.map((row:any)=>row.pluginId)).toEqual(['support']);expect(JSON.stringify(status)).not.toContain('private-mcp-secret');
  expect((await put({bytedcliOperationPolicy:config({'codebase.mr.list':'actor'})})).status).toBe(200);
 }finally{writeFileSync(registryFile,registryBytes);removeInstalledPlugin('support');writeFileSync(botsFile,before);cfg.triggerUserAuth=originalAuth;}
});

it('same-path RPC rules have distinct visible and accessible identities and save only the named rule', async()=>{
 const ids=['api-test.rpc-call.picko-troubleshoot-ticket','api-test.rpc-call.picko-size-ticket'];
 const initial=parseTriggerUserAuthConfig({...full,allowSpeakerSwitch:false,bytedcliOperationPolicy:config({...full.bytedcliOperationPolicy!.rules,[ids[0]!]: 'actor',[ids[1]!]: 'actor'})})!;
 const p=await panel(initial,summary(initial,{[ids[0]!]: 'actor'}));
 const text=(node:any):string=>typeof node==='string'?node:(node.children??[]).map(text).join(' ');
 try {
  await p.search('api-test rpc-call');
  const controls=ids.map(id=>{
   const named=p.renderer.root.findAllByType('select').filter(select=>String(select.props['aria-label']??'').includes(id));
   expect(named).toHaveLength(1);
   return named[0]!;
  });
  expect(controls[0]!.props['aria-label']).not.toBe(controls[1]!.props['aria-label']);
  for(const [index,control] of controls.entries()){
   const row=control.parent!.parent!;
   expect(row.findAllByType('code').map(code=>text(code))).toContain(ids[index]);
   expect(text(row)).toContain(index===0?'ecom.market.udc_dump/PickoTroubleShoot/manual_check':'ecom.market.udc_dump/Debug/picko_size');
   expect(text(row)).toContain('permission ticket required (write)');
   const description=p.renderer.root.findByProps({id:control.props['aria-describedby']});
   expect(text(description)).toContain(index===0?'manual_check':'picko_size');
  }
  await act(async()=>controls[1]!.props.onChange({currentTarget:{value:'machine'}}));
  expect(p.requests.at(-1).bytedcliOperationPolicy.rules).toEqual({...initial.bytedcliOperationPolicy!.rules,[ids[1]!]: 'machine'});
  expect(parseTriggerUserAuthConfig(p.requests.at(-1))).toEqual({...initial,bytedcliOperationPolicy:config({...initial.bytedcliOperationPolicy!.rules,[ids[1]!]: 'machine'})});
  expect(controls[0]!.props.value).toBe('actor');
  expect(controls[1]!.props.value).toBe('machine');
 }finally{await p.close();}
});
it('core-only synthetic bots retain manual status without requiring a bots.json file',async()=>{
 const previous={BOTMUX_CORE_ONLY:process.env.BOTMUX_CORE_ONLY,BOTMUX_API_ONLY_BOT:process.env.BOTMUX_API_ONLY_BOT,BOTS_CONFIG:process.env.BOTS_CONFIG};
 try{
  process.env.BOTMUX_CORE_ONLY='1';process.env.BOTMUX_API_ONLY_BOT='local_riff';delete process.env.BOTS_CONFIG;
  __testOnly_resetBotRegistry();loadBotConfigs().forEach(registerBot);setLarkAppId('local_riff');
  const response=await fetch(`http://127.0.0.1:${ipc.port}/api/bot-trigger-user-auth-status`);expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ok:true,bytedcliOperationPresets:{presets:[]}});
 }finally{
  for(const [key,value] of Object.entries(previous))if(value===undefined)delete process.env[key];else process.env[key]=value;
  __testOnly_resetBotRegistry();loadBotConfigs().forEach(registerBot);setLarkAppId('cli_dashboard_policy');
 }
});
