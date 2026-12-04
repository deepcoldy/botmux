import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { detectSandboxContext, type SandboxContext } from '../../cli/sandbox-host-hint.js';
import { fleetStatePath } from '../../core/fleet-runtime.js';
import { readFleetState } from '../../core/fleet-state-store.js';
import {
  fleetProcessIdentityRuntime, inspectFleetProcess, inspectSupervisorState, type FleetProcessIdentityRuntime,
} from '../../core/fleet-process-identity.js';
import type { FleetState } from '../../core/fleet-supervisor-policy.js';
import { readDingtalkDesiredStates } from '../../im/dingtalk/config/fleet-desired-state.js';
import { readDingtalkConfiguration } from '../../im/dingtalk/config/store.js';
import { inspectDingtalkRuntime, readDingtalkRuntime } from '../../im/dingtalk/config/runtime.js';
import {
  acquireDingtalkOperationLease, attachDingtalkOperationLeaseChild, dingtalkOperationLeasePath,
  observeDingtalkOperationLease, releaseDingtalkOperationLease, updateDingtalkOperationLease,
} from '../../im/dingtalk/config/operation-lease.js';
import { readDingtalkPrivateText } from '../../im/dingtalk/config/discovery.js';
import { dingtalkRestartSettingsFingerprint } from '../../im/dingtalk/contract/runtime-config.js';
import { dingtalkFleetMemberName } from '../../im/dingtalk/contract/fleet-member.js';
import type { DingtalkConnectionAction, DingtalkConnectionDto, DingtalkOperationDto } from '../../im/dingtalk/contract/dashboard-dto.js';
import { deriveDingtalkConnectionState, unknownDingtalkState, type DingtalkConnectionFacts, type DingtalkEvidence } from './connection-state.js';
import { dingtalkError, dingtalkRegistry } from './config.js';
import { runDingtalkLifecycleCli, type DingtalkLifecycleHooks, type DingtalkLifecycleOutcome } from './lifecycle-cli.js';

export interface DingtalkDashboardManagerOptions {
  root?: string;
  sandbox?: () => SandboxContext;
  runtime?: FleetProcessIdentityRuntime;
  /** null means absent; undefined means unreadable/corrupt. */
  fleet?: () => FleetState | null | undefined;
  now?: () => number;
  runLifecycle?: (action:DingtalkConnectionAction,id:string,hooks:DingtalkLifecycleHooks,root:string)=>Promise<DingtalkLifecycleOutcome>;
}
interface Failure extends NonNullable<DingtalkConnectionDto['lastFailure']> {
  fingerprint?: string;
  configFingerprint?: string;
}
function fingerprint(row:DingtalkConnectionDto):string {
  const {operation:_operation,lastFailure:_failure,...state}=row;
  return JSON.stringify(state);
}
function configFingerprint(row:DingtalkConnectionDto):string {
  return JSON.stringify({
    label:row.label,clientIdHint:row.clientIdHint,
    allowedUserCount:row.allowedUserCount,adminCount:row.adminCount,configuration:row.configuration,
  });
}
function fleetSnapshot():FleetState|null|undefined {
  try {
    if(!lstatSync(fleetStatePath()).isFile())return undefined;
    return readFleetState(fleetStatePath())??undefined;
  } catch(error) {return (error as NodeJS.ErrnoException).code==='ENOENT'?null:undefined;}
}
/** Observe lock ownership without acquiring, repairing or unlinking anything. */
function lockEvidence(botRoot:string,root:string,runtime:FleetProcessIdentityRuntime):DingtalkEvidence {
  try {
    const raw=readDingtalkPrivateText(join(botRoot,'gateway.lock'),root);
    if(raw===undefined)return 'stale';
    let value=JSON.parse(raw);
    if(typeof value==='number')value={pid:value};
    if(!value||!Number.isSafeInteger(value.pid)||value.pid<=1)return 'unverifiable';
    if(typeof value.procStart!=='string'||!value.procStart)return runtime.pidExists(value.pid)?'unverifiable':'stale';
    const proof=typeof value.bootId==='string'&&value.bootId?`${value.bootId}:${value.procStart}`:value.procStart;
    return inspectFleetProcess(value.pid,proof,undefined,()=>true,runtime).status;
  } catch {return 'unverifiable';}
}

export class DingtalkDashboardManager {
  private readonly operations=new Map<string,DingtalkOperationDto>();
  private readonly failures=new Map<string,Failure>();
  constructor(private readonly options:DingtalkDashboardManagerOptions={}) {}
  private context():SandboxContext {return (this.options.sandbox??detectSandboxContext)();}
  private now():number {return (this.options.now??Date.now)();}
  private rows():DingtalkConnectionDto[] {
    const {root,entries}=dingtalkRegistry(this.options.root);
    if(!entries.length)return [];
    const sandbox=this.context(), processes=this.options.runtime??fleetProcessIdentityRuntime;
    let desired:ReturnType<typeof readDingtalkDesiredStates>|undefined;
    try {desired=readDingtalkDesiredStates(root);}catch{/* invalid intent stays unknown */}
    // Hidden PID namespaces never touch host process inspectors (even stale files).
    const fleet=sandbox.hostProcessesHidden?undefined:(this.options.fleet??fleetSnapshot)();
    const supervisor:DingtalkConnectionFacts['supervisor']=sandbox.hostProcessesHidden?'unverifiable'
      :fleet===undefined?'unverifiable':fleet===null?'down'
        :(()=>{const s=inspectSupervisorState(fleet,processes).status;return s==='exact'?'live':s==='stale'?'down':'unverifiable';})();
    return entries.map(entry=>{
      let config;
      try {config=readDingtalkConfiguration(entry.file,root).config;}catch{/* keep an invalid row */}
      let row:DingtalkConnectionDto={
        id:entry.id,label:config?.displayName??'DingTalk',
        clientIdHint:config?`…${config.clientId.slice(-6)}`:'—',
        allowedUserCount:config?.allowedUsers.length??0,adminCount:config?.admins.length??0,
        configuration:config?'ready':'invalid',...unknownDingtalkState(),
      };
      if(config && sandbox.hostProcessesHidden)row={...row,...unknownDingtalkState('sandbox_readonly')};
      else if(config) {
        let runtime:DingtalkConnectionFacts['runtime'];
        try {
          const record=readDingtalkRuntime(join(entry.botRoot,'runtime.json'),root);
          runtime={status:'ok',record,process:record?inspectDingtalkRuntime(record,processes).status:'stale'};
        } catch {runtime={status:'unavailable'};}
        const memberRow=fleet?.procs.find(p=>p.name===dingtalkFleetMemberName(entry.id));
        const member=memberRow?{
          row:memberRow,process:memberRow.pid<=1?'stale' as const
            :!memberRow.processStart?(processes.pidExists(memberRow.pid)?'unverifiable' as const:'stale' as const)
              :inspectFleetProcess(memberRow.pid,memberRow.processStart,undefined,
                command=>/(?:^|\s)dingtalk(?:\s|$)/.test(command),processes).status,
        }:undefined;
        const needLock=!sandbox.inSandbox && supervisor!=='unverifiable' && member?.process!=='exact'
          && member?.process!=='unverifiable' && runtime.status==='ok' && runtime.process==='stale';
        row={...row,...deriveDingtalkConnectionState({
          id:entry.id,sandbox,supervisor,member,runtime,
          lock:needLock?lockEvidence(entry.botRoot,root,processes):'unverifiable',
          desired:desired?{status:'ok',value:desired[entry.id]?.desired}:{status:'unavailable'},
          settingsFingerprint:dingtalkRestartSettingsFingerprint(config),
        })};
      }
      if(sandbox.inSandbox)row={...row,notice:'sandbox_readonly',canStart:false,canStop:false,canRestart:false};
      const failure=this.failures.get(entry.id);
      if(failure){
        if(failure.fingerprint===undefined){
          if((failure.reason==='fleet_down' && row.notRunning?.cause==='fleet_down')
            || (failure.configFingerprint!==undefined && failure.configFingerprint!==configFingerprint(row))){
            this.failures.delete(entry.id);
          }else{
            failure.fingerprint=fingerprint(row);
          }
        }else if(failure.fingerprint!==fingerprint(row)){
          this.failures.delete(entry.id);
        }
      }
      const shown=this.failures.get(entry.id);
      if(shown){const {fingerprint:_fingerprint,configFingerprint:_cfg,...view}=shown;row.lastFailure=view;}
      const operation=this.operations.get(entry.id);
      if(operation){
        row={...row,operation:{...operation},canStart:false,canStop:false,canRestart:false};
      }else if(!sandbox.hostProcessesHidden){
        const observed=observeDingtalkOperationLease(dingtalkOperationLeasePath(entry.botRoot),root,processes);
        if(observed.status==='active'){
          row={...row,operation:{...observed.operation},canStart:false,canStop:false,canRestart:false};
        }else if(observed.status==='unverifiable'){
          const fallbackOp=observed.record?{
            action:observed.record.action,startedAt:observed.record.startedAt,
            state:'unconfirmed' as const,timedOutAt:observed.record.timedOutAt??observed.record.startedAt,
          }:undefined;
          row={
            ...row,
            ...(fallbackOp?{operation:fallbackOp}:{notice:row.notice??'evidence_unavailable'}),
            canStart:false,canStop:false,canRestart:false,
          };
        }
      }
      return row;
    });
  }
  list():DingtalkConnectionDto[] {return this.rows();}
  connection(id:string):DingtalkConnectionDto|undefined {return this.rows().find(row=>row.id===id);}
  /** Synchronous admission before any await/spawn: concurrent HTTP calls cannot
   * both start. Timeouts update the marker; only the child lifetime settles it. */
  begin(action:DingtalkConnectionAction,id:string):DingtalkConnectionDto {
    if(this.context().inSandbox)return dingtalkError(409,'dingtalk_host_required');
    if(this.operations.has(id))return dingtalkError(409,'dingtalk_operation_in_progress');
    const registry=dingtalkRegistry(this.options.root);
    const entry=registry.entries.find(item=>item.id===id);
    const row=this.connection(id);
    if(!row||!entry)return dingtalkError(404,'dingtalk_connection_not_found');
    if(row.configuration!=='ready')return dingtalkError(409,'dingtalk_configuration_invalid');
    const root=registry.root, processes=this.options.runtime??fleetProcessIdentityRuntime;
    const leaseFile=dingtalkOperationLeasePath(entry.botRoot);
    const existingLease=observeDingtalkOperationLease(leaseFile,root,processes);
    if(row.operation||existingLease.status==='active'||existingLease.status==='unverifiable'){
      return dingtalkError(409,'dingtalk_operation_in_progress');
    }
    const allowed=action==='start'?row.canStart:action==='stop'?row.canStop:row.canRestart;
    if(!allowed)return dingtalkError(409,'dingtalk_gateway_not_owned_or_unknown');
    const startedAt=this.now();
    let leaseId:string;
    try {
      const acquired=acquireDingtalkOperationLease({file:leaseFile,root,configId:id,action,startedAt,runtime:processes});
      if(!acquired.acquired)return dingtalkError(409,'dingtalk_operation_in_progress');
      leaseId=acquired.record.leaseId;
    }catch{
      return dingtalkError(409,'dingtalk_operation_in_progress');
    }
    const beforeConfig=configFingerprint(row);
    const op:DingtalkOperationDto={action,startedAt,state:'running'};
    this.operations.set(id,op);this.failures.delete(id);
    const hooks:DingtalkLifecycleHooks={
      onSpawn:pid=>{
        if(this.operations.get(id)!==op)return;
        let bound=false;
        try {bound=attachDingtalkOperationLeaseChild(leaseFile,leaseId,pid,root,processes,this.now());}
        catch {bound=false;}
        if(!bound){
          op.state='unconfirmed';op.timedOutAt??=this.now();
        }
      },
      onUnconfirmed:()=>{
        if(this.operations.get(id)===op){
          op.state='unconfirmed';op.timedOutAt??=this.now();
          try {
            updateDingtalkOperationLease(leaseFile,leaseId,current=>({
              ...current,state:'unconfirmed',timedOutAt:op.timedOutAt,
            }),root);
          } catch { /* keep in-memory slot and existing lease intact */ }
        }
      },
    };
    const settled=(async()=>{
      let outcome:DingtalkLifecycleOutcome;
      try {
        outcome=await (this.options.runLifecycle
          ?this.options.runLifecycle(action,id,hooks,root)
          :runDingtalkLifecycleCli(action,id,hooks,{root}));
      }catch{outcome={ok:false,reason:'cli_failed',message:'生命周期命令未确认。'};}
      if(this.operations.get(id)!==op)return;
      this.operations.delete(id);
      releaseDingtalkOperationLease(leaseFile,leaseId,root);
      if(!outcome.ok){
        if(outcome.reason==='fleet_down' && action!=='restart')return;
        let current:DingtalkConnectionDto|undefined;
        try {current=this.connection(id);}catch{/* preserve failure until readable */}
        if(outcome.reason==='fleet_down' && current?.notRunning?.cause==='fleet_down')return;
        this.failures.set(id,{action,reason:outcome.reason??'cli_failed',
          message:'生命周期操作未确认，请检查宿主日志。',at:this.now(),
          fingerprint:current?fingerprint(current):undefined,configFingerprint:beforeConfig});
      }
    })();
    // Unexpected observer faults must not turn an unconfirmed command into a
    // retryable slot. Keep the marker; no automatic retry or process signal.
    void settled.catch(()=>hooks.onUnconfirmed());
    const {lastFailure:_cleared,...cleanRow}=row;
    return {...cleanRow,operation:{...op},canStart:false,canStop:false,canRestart:false};
  }
}
